package app.meteorclaimer.moon.core

import kotlin.math.abs

data class ParsedMoonScreen(
    val balance: Double?,
    val rate: Double?,
    val fillPercent: Double?,
    val nextHarvestSeconds: Int?,
    val ready: Boolean,
    val blockedByWaf: Boolean,
    val needsUnlock: Boolean,
    val needsSetup: Boolean,
    val needsInit: Boolean,
    val modalState: String?,
    val readable: Boolean,
)

data class ClaimVerdict(
    val state: String, // "verified" | "pending" (HOT only) | "failed" | "unknown"
    val how: String? = null,
    val claimed: Double? = null,
    val balance: Double? = null,
    val nextClaimAtMs: Long? = null,
    val reason: String? = null,
)

object MoonScreenParser {
    private val BALANCE_RE = Regex("My\\s+\\$?MOON\\s+Balance\\s*:\\s*(\\d[\\d,]*(?:\\s*\\.\\s*\\d+)?)", RegexOption.IGNORE_CASE)
    private val RATE_RE = Regex("(\\d[\\d,]*(?:\\.\\d+)?)\\s*\\$?MOON\\s*/\\s*Hour", RegexOption.IGNORE_CASE)
    private val FILL_RE = Regex("\\b(\\d{1,3}(?:\\.\\d+)?)\\s*%")
    private val NEXT_RE = Regex("Next\\s+Harvest\\s*:\\s*((?:\\d+\\s*:\\s*)?\\d+\\s*:\\s*\\d{2})", RegexOption.IGNORE_CASE)
    private val HARVEST_LINE_RE = Regex("(?:^|\\r?\\n)\\s*Harvest\\s*(?:\\r?\\n|$)", RegexOption.IGNORE_CASE)

    private val WAF_RE = Regex("Sorry,\\s+you\\s+have\\s+been\\s+blocked|Attention\\s+Required!\\s*\\|\\s*Cloudflare", RegexOption.IGNORE_CASE)
    private val UNLOCK_PW_RE = Regex("Enter Password", RegexOption.IGNORE_CASE)
    private val UNLOCK_BTN_RE = Regex("\\bUnlock\\b", RegexOption.IGNORE_CASE)
    private val SETUP_RE = Regex(
        "Create a Password|Create New Wallet|Import Existing Wallet|Import an existing wallet|Find my account|Select import method",
        RegexOption.IGNORE_CASE,
    )
    private val INIT_RE = Regex("Initialize|Start\\s+Harvesting|Start\\s+Mining|Claim\\s+Free\\s+Tinker", RegexOption.IGNORE_CASE)

    fun secondsOf(raw: String?): Int? {
        if (raw.isNullOrBlank()) return null
        val parts = raw.trim().replace(Regex("\\s+"), "").split(":").map { it.toIntOrNull() }
        if (parts.any { it == null }) return null
        return when (parts.size) {
            2 -> parts[0]!! * 60 + parts[1]!!
            3 -> parts[0]!! * 3600 + parts[1]!! * 60 + parts[2]!!
            else -> null
        }
    }

    private fun parseAmount(str: String?): Double? {
        if (str.isNullOrBlank()) return null
        return str.replace(Regex("[\\s,]"), "").toDoubleOrNull()
    }

    fun parseMoonScreen(raw: String?): ParsedMoonScreen {
        val text = (raw ?: "").replace('\u00a0', ' ')

        val balance = parseAmount(BALANCE_RE.find(text)?.groupValues?.get(1))
        val rate = parseAmount(RATE_RE.find(text)?.groupValues?.get(1))
        val rawPct = FILL_RE.find(text)?.groupValues?.get(1)?.toDoubleOrNull()
        val fillPercent = if (rawPct != null && rawPct in 0.0..100.0) rawPct else null
        val nextHarvestSeconds = secondsOf(NEXT_RE.find(text)?.groupValues?.get(1))

        val ready = HARVEST_LINE_RE.containsMatchIn(text) && nextHarvestSeconds == null
        val blockedByWaf = WAF_RE.containsMatchIn(text)
        val needsUnlock = UNLOCK_PW_RE.containsMatchIn(text) && UNLOCK_BTN_RE.containsMatchIn(text)
        val needsSetup = SETUP_RE.containsMatchIn(text)

        val modalState = when {
            text.contains("Click to reveal prize", ignoreCase = true) -> "ready_to_reveal"
            text.contains("Click to continue", ignoreCase = true) -> "opened"
            text.contains("Share on X", ignoreCase = true) -> "summary"
            else -> null
        }

        val readable = balance != null ||
            rate != null ||
            fillPercent != null ||
            nextHarvestSeconds != null ||
            ready ||
            modalState != null

        val needsInit = !readable && !blockedByWaf && !needsUnlock && !needsSetup && INIT_RE.containsMatchIn(text)

        return ParsedMoonScreen(
            balance = balance,
            rate = rate,
            fillPercent = fillPercent,
            nextHarvestSeconds = nextHarvestSeconds,
            ready = ready,
            blockedByWaf = blockedByWaf,
            needsUnlock = needsUnlock,
            needsSetup = needsSetup,
            needsInit = needsInit,
            modalState = modalState,
            readable = readable,
        )
    }

    fun judgeRpcClaim(before: VaultStatus?, after: VaultStatus?): ClaimVerdict? {
        if (before == null || after == null || !before.initialized || !after.initialized) return null
        if (after.lastHarvestedAtMs > before.lastHarvestedAtMs) {
            val delta = NearMoonMath.round8(after.balanceMoon - before.balanceMoon)
            return ClaimVerdict(
                state = "verified",
                how = "rpc_timestamp",
                claimed = if (delta >= 0.0) delta else null,
                balance = after.balanceMoon,
                nextClaimAtMs = after.nextClaimAtMs,
            )
        }
        val gained = NearMoonMath.round8(after.balanceMoon - before.balanceMoon)
        if (gained > 0.0) {
            return ClaimVerdict(
                state = "verified",
                how = "rpc_balance",
                claimed = gained,
                balance = after.balanceMoon,
                nextClaimAtMs = after.nextClaimAtMs,
            )
        }
        return ClaimVerdict(
            state = "failed",
            how = "unchanged",
            balance = after.balanceMoon,
            nextClaimAtMs = after.nextClaimAtMs,
            reason = "on-chain harvest state did not advance after claiming",
        )
    }

    private fun believableMax(before: ParsedMoonScreen?, after: ParsedMoonScreen?): Double {
        val rate = before?.rate ?: 0.0
        if (rate > 0.0) {
            val hours = if ((after?.nextHarvestSeconds ?: 0) > 0) after!!.nextHarvestSeconds!! / 3600.0 + 0.5 else 48.0
            return rate * hours * 1.5 + 0.01
        }
        return if ((before?.balance ?: 0.0) > 0.0) Double.POSITIVE_INFINITY else 0.0
    }

    fun judgeClaim(
        beforeScreen: ParsedMoonScreen?,
        afterScreen: ParsedMoonScreen?,
        beforeRpc: VaultStatus?,
        afterRpc: VaultStatus?,
        nowMs: Long = System.currentTimeMillis(),
    ): ClaimVerdict {
        val rpcVerdict = if (beforeRpc != null && afterRpc != null) judgeRpcClaim(beforeRpc, afterRpc) else null
        if (rpcVerdict?.state == "verified") return rpcVerdict

        // A node that lags behind still describes the previous cycle, which ended in the past.
        val fallbackNextAt = afterRpc?.nextClaimAtMs?.takeIf { it > nowMs }
            ?: afterScreen?.nextHarvestSeconds?.let { nowMs + it * 1000L }

        if (beforeScreen?.balance != null && afterScreen?.balance != null) {
            val gained = NearMoonMath.round8(afterScreen.balance - beforeScreen.balance)
            if (gained > 0.0 && gained <= believableMax(beforeScreen, afterScreen)) {
                return ClaimVerdict(
                    state = "verified",
                    how = "screen_balance",
                    claimed = gained,
                    balance = afterScreen.balance,
                    nextClaimAtMs = fallbackNextAt,
                )
            }
        }

        val timerRestarted = afterScreen?.nextHarvestSeconds != null && (
            beforeScreen?.ready == true ||
                (beforeScreen?.nextHarvestSeconds != null && afterScreen.nextHarvestSeconds >= beforeScreen.nextHarvestSeconds + 30)
            )
        if (timerRestarted) {
            return ClaimVerdict(
                state = "verified",
                how = "screen_timer",
                claimed = null,
                balance = afterScreen?.balance ?: afterRpc?.balanceMoon,
                nextClaimAtMs = fallbackNextAt,
            )
        }

        val fillDropped = (beforeScreen?.fillPercent ?: 0.0) >= 90.0 &&
            afterScreen?.fillPercent != null &&
            afterScreen.fillPercent < 25.0
        if (fillDropped) {
            return ClaimVerdict(
                state = "verified",
                how = "screen_fill",
                claimed = null,
                balance = afterScreen?.balance ?: afterRpc?.balanceMoon,
                nextClaimAtMs = fallbackNextAt,
            )
        }

        if (rpcVerdict?.state == "failed") {
            return rpcVerdict
        }

        if (afterScreen == null || !afterScreen.readable) {
            return ClaimVerdict(
                state = "unknown",
                reason = "the Harvest Moon screen could not be read after claiming",
                balance = afterRpc?.balanceMoon,
            )
        }

        if (afterScreen.ready) {
            return ClaimVerdict(
                state = "failed",
                reason = "the Harvest button is still active after claiming",
                balance = afterScreen.balance,
            )
        }

        if (beforeScreen?.readable == true && afterScreen.nextHarvestSeconds != null && abs(afterScreen.nextHarvestSeconds) >= 0) {
            return ClaimVerdict(
                state = "failed",
                reason = "nothing changed on the Harvest Moon screen after claiming",
                balance = afterScreen.balance,
            )
        }

        return ClaimVerdict(
            state = "unknown",
            reason = "not enough on the Harvest Moon screen to verify",
            balance = afterScreen.balance,
        )
    }
}

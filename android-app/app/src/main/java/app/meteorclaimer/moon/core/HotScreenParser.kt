package app.meteorclaimer.moon.core

import kotlin.math.round

data class ParsedHotScreen(
    val inStorage: Double?,
    val balance: Double?,
    val filled: Boolean,
    val minutesToFill: Int?,
    val rate: Double?,
    val queued: Boolean,
    val hasCheckNews: Boolean,
    val hasClaimHot: Boolean,
    val hasContinueWithHot: Boolean,
    val needsSetup: Boolean,
    val readable: Boolean,
)

object HotScreenParser {
    private const val AMOUNT_PATTERN = "(\\d[\\d,]*(?:[ \\t\\r\\n]*\\.[ \\t\\r\\n]*\\d+)?)"

    private val IN_STORAGE_RE = Regex("In\\s+storage\\s*:?\\s*$AMOUNT_PATTERN", RegexOption.IGNORE_CASE)
    private val HOT_BALANCE_RE = Regex("HOT\\s+Balance\\s*:?\\s*$AMOUNT_PATTERN", RegexOption.IGNORE_CASE)
    private val RATE_RE = Regex("(\\d+(?:\\.\\d+)?)\\s*HOT\\s*/\\s*hour", RegexOption.IGNORE_CASE)
    private val BOTH_MIN_RE = Regex("(?:(\\d+)\\s*h\\s*)?(\\d+)\\s*m\\s+to\\s+fill", RegexOption.IGNORE_CASE)
    private val HOURS_ONLY_RE = Regex("(\\d+)\\s*h\\s+to\\s+fill", RegexOption.IGNORE_CASE)
    private val FILLED_RE = Regex("\\bFilled\\b")

    // While a claim is under way HOT's status line reads "Claiming…" (a single U+2026, until the on-chain transaction
    // lands) or, in older builds, "Claiming in queue, wait please...".
    private val QUEUED_RE = Regex("\\bClaiming\\s+in\\s+queue|\\bClaiming\\s*(?:\\u2026|\\.\\.\\.)", RegexOption.IGNORE_CASE)
    private val CHECK_NEWS_RE = Regex("\\bCheck\\s+NEWS\\b", RegexOption.IGNORE_CASE)
    private val CLAIM_HOT_RE = Regex("\\bClaim\\s+HOT\\b", RegexOption.IGNORE_CASE)
    private val CONTINUE_HOT_RE = Regex("Continue\\s+with\\s+HOT", RegexOption.IGNORE_CASE)
    private val SETUP_RE = Regex(
        "Create\\s+(?:new\\s+)?(?:wallet|account)|Import\\s+(?:existing\\s+)?account|Add\\s+account|Welcome\\s+to\\s+HOT\\s+Wallet|Import\\s+with\\s+HOT\\s+Wallet\\s+QR|Seed\\s+or\\s+private\\s+key|Select\\s+account\\s+to\\s+log\\s+in",
        RegexOption.IGNORE_CASE,
    )

    private fun parseAmount(str: String?): Double? {
        if (str.isNullOrBlank()) return null
        return str.replace(Regex("[\\s,]"), "").toDoubleOrNull()
    }

    fun minutesToFill(text: String): Int? {
        val both = BOTH_MIN_RE.find(text)
        if (both != null) {
            val h = both.groupValues[1].toIntOrNull() ?: 0
            val m = both.groupValues[2].toIntOrNull() ?: return null
            return h * 60 + m
        }
        val hours = HOURS_ONLY_RE.find(text)
        return hours?.groupValues?.get(1)?.toIntOrNull()?.times(60)
    }

    fun parseHotScreen(raw: String?): ParsedHotScreen {
        val text = (raw ?: "").replace('\u00a0', ' ')
        val inStorage = parseAmount(IN_STORAGE_RE.find(text)?.groupValues?.get(1))
        val balance = parseAmount(HOT_BALANCE_RE.find(text)?.groupValues?.get(1))
        val filled = FILLED_RE.containsMatchIn(text)
        val mins = minutesToFill(text)
        val rate = RATE_RE.find(text)?.groupValues?.get(1)?.toDoubleOrNull()
        val queued = QUEUED_RE.containsMatchIn(text)
        val hasCheckNews = CHECK_NEWS_RE.containsMatchIn(text)
        val hasClaimHot = CLAIM_HOT_RE.containsMatchIn(text)
        val hasContinueWithHot = CONTINUE_HOT_RE.containsMatchIn(text)

        val readable = inStorage != null || balance != null || filled || mins != null
        val needsSetup = !readable && SETUP_RE.containsMatchIn(text)

        return ParsedHotScreen(
            inStorage = inStorage,
            balance = balance,
            filled = filled,
            minutesToFill = mins,
            rate = rate,
            queued = queued,
            hasCheckNews = hasCheckNews,
            hasClaimHot = hasClaimHot,
            hasContinueWithHot = hasContinueWithHot,
            needsSetup = needsSetup,
            readable = readable,
        )
    }

    private fun round6(v: Double): Double = round(v * 1e6) / 1e6

    private fun believableMax(before: ParsedHotScreen?, after: ParsedHotScreen?): Double {
        if ((before?.inStorage ?: 0.0) > 0.0) {
            return before!!.inStorage!! * 1.5 + 0.01
        }
        if ((before?.rate ?: 0.0) > 0.0 && after?.minutesToFill != null) {
            return before!!.rate!! * (after.minutesToFill / 60.0 + 0.5) * 1.5 + 0.01
        }
        return if ((before?.balance ?: 0.0) > 0.0) Double.POSITIVE_INFINITY else 0.0
    }

    /**
     * Decides how a HOT claim went.
     *
     * HOT credits the claim on its own servers first and settles it on NEAR afterwards, sometimes minutes later. So the
     * chain can prove that a claim worked, but a chain that has not moved yet proves nothing: only the HOT screen can
     * say that a claim failed.
     */
    fun judgeClaim(
        beforeScreen: ParsedHotScreen?,
        afterScreen: ParsedHotScreen?,
        beforeRpc: VaultStatus?,
        afterRpc: VaultStatus?,
        nowMs: Long = System.currentTimeMillis(),
    ): ClaimVerdict {
        val rpcVerdict = if (beforeRpc != null && afterRpc != null) {
            MoonScreenParser.judgeRpcClaim(beforeRpc, afterRpc)
        } else {
            null
        }
        if (rpcVerdict?.state == "verified") return rpcVerdict

        // Until the transaction settles the chain still describes the previous cycle, which ended in the past.
        val fallbackNextAt = afterRpc?.nextClaimAtMs?.takeIf { it > nowMs }
            ?: afterScreen?.minutesToFill?.let { nowMs + it * 60_000L }

        if (afterScreen == null || !afterScreen.readable) {
            if (afterScreen?.queued == true) return pendingVerdict(afterRpc?.balanceMoon)
            return ClaimVerdict(
                state = "unknown",
                reason = "the HOT screen could not be read after claiming",
                balance = afterRpc?.balanceMoon,
            )
        }

        val balance = afterScreen.balance
        val inStorage = beforeScreen?.inStorage?.takeIf { it > 0.0 }

        if (beforeScreen?.balance != null && balance != null) {
            val gained = round6(balance - beforeScreen.balance)
            if (gained > 0.0 && gained <= believableMax(beforeScreen, afterScreen)) {
                return ClaimVerdict(
                    state = "verified",
                    how = "balance",
                    claimed = gained,
                    balance = balance,
                    nextClaimAtMs = fallbackNextAt,
                )
            }
        }

        val restarted = afterScreen.minutesToFill != null && !afterScreen.filled && (
            beforeScreen?.filled == true ||
                (beforeScreen?.minutesToFill != null && afterScreen.minutesToFill >= beforeScreen.minutesToFill + 5)
            )
        if (restarted) {
            return ClaimVerdict(
                state = "verified",
                how = "timer",
                claimed = inStorage,
                balance = balance ?: afterRpc?.balanceMoon,
                nextClaimAtMs = fallbackNextAt,
            )
        }

        if (afterScreen.queued) return pendingVerdict(balance ?: afterRpc?.balanceMoon)

        if (afterScreen.filled) {
            return ClaimVerdict(
                state = "failed",
                reason = "the HOT storage is still full after claiming",
                balance = balance ?: afterRpc?.balanceMoon,
            )
        }

        if (beforeScreen?.readable == true && afterScreen.minutesToFill != null && beforeScreen.minutesToFill != null) {
            return ClaimVerdict(
                state = "failed",
                reason = "nothing changed on the HOT screen after claiming",
                balance = balance ?: afterRpc?.balanceMoon,
            )
        }

        return ClaimVerdict(
            state = "unknown",
            reason = "not enough on the HOT screen to verify",
            balance = balance ?: afterRpc?.balanceMoon,
        )
    }

    private fun pendingVerdict(balance: Double?) = ClaimVerdict(
        state = "pending",
        reason = "HOT is still processing the claim",
        balance = balance,
    )
}

package app.meteorclaimer.moon.core

import java.math.BigDecimal
import java.math.BigInteger
import java.math.RoundingMode
import kotlin.math.max
import kotlin.math.min
import kotlin.math.round

object NearMoonMath {
    const val MOON_DECIMALS = 8
    const val HOT_DECIMALS = 6
    const val DEFAULT_CONTRACT_ID = "aa-harvest-moon.near"
    const val HOT_CONTRACT_ID = "game.hot.tg"
    const val METEOR_HARVEST_URL = "https://wallet.meteorwallet.app/wallet/harvest_moon/harvest"
    const val METEOR_IMPORT_URL = "https://wallet.meteorwallet.app/add_wallet/import_wallet"
    const val HOT_APP_URL = "https://tgapp.herewallet.app/hot"
    const val HOT_IMPORT_URL = "https://tgapp.herewallet.app/auth/import"
    const val HOT_IMPORT_KEY_URL = "https://tgapp.herewallet.app/auth/import/key"

    val DEFAULT_RPCS = listOf(
        "https://free.rpc.fastnear.com",
        "https://near.drpc.org",
        "https://rpc.mainnet.near.org", // slow: about 3 s per call, so it goes last
    )

    val DEFAULT_HOT_ASSETS = listOf(
        HotAssetSpec(0, 5_000L),
        HotAssetSpec(1, 7_500L),
        HotAssetSpec(2, 10_000L),
        HotAssetSpec(3, 12_500L),
        HotAssetSpec(4, 15_000L),
        HotAssetSpec(5, 25_000L),
        HotAssetSpec(10, 10L),
        HotAssetSpec(11, 12L),
        HotAssetSpec(12, 15L),
        HotAssetSpec(13, 18L),
        HotAssetSpec(14, 20L),
        HotAssetSpec(15, 25L),
        HotAssetSpec(19, 50L),
        HotAssetSpec(99, 1L),
        HotAssetSpec(20, 7_200_000_000_000L),
        HotAssetSpec(21, 10_800_000_000_000L),
        HotAssetSpec(22, 14_400_000_000_000L),
        HotAssetSpec(23, 21_600_000_000_000L),
        HotAssetSpec(24, 43_200_000_000_000L),
        HotAssetSpec(25, 86_400_000_000_000L),
    )

    val DEFAULT_VAULT_LEVELS = listOf(
        VaultLevelSpec(1, 7_200_000_000_000L),
        VaultLevelSpec(2, 10_800_000_000_000L),
        VaultLevelSpec(3, 14_400_000_000_000L),
        VaultLevelSpec(4, 21_600_000_000_000L),
        VaultLevelSpec(5, 28_800_000_000_000L),
        VaultLevelSpec(6, 43_200_000_000_000L),
        VaultLevelSpec(7, 57_600_000_000_000L),
        VaultLevelSpec(8, 72_000_000_000_000L),
        VaultLevelSpec(9, 86_400_000_000_000L),
        VaultLevelSpec(10, 172_800_000_000_000L),
    )

    private val NEAR_ID_RE = Regex("^(?:[a-z0-9_-]+(?:\\.[a-z0-9_-]+)*\\.(?:near|tg)|[0-9a-f]{64})$")
    private val SEED_WORD_RE = Regex("^[a-z]{2,12}$", RegexOption.IGNORE_CASE)
    private val PRIVATE_KEY_RE = Regex("^(?:ed25519:|secp256k1:)?[1-9A-HJ-NP-Za-km-z]{40,120}$")
    private val HEX_KEY_RE = Regex("^(?:0x)?[0-9a-fA-F]{64}$")
    private val SEED_WORD_COUNTS = setOf(12, 15, 18, 21, 24)
    private val HTTPS_URL_RE = Regex(
        "^https://([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?::(\\d{1,5}))?(/[^\\s#]*)?$",
        RegexOption.IGNORE_CASE,
    )
    private val IPV4_RE = Regex("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$")
    private val NS_PER_MS = BigInteger.valueOf(1_000_000L)
    private val MOON_UNIT = BigDecimal.TEN.pow(MOON_DECIMALS)

    private val REDACT_ED25519_RE = Regex("ed25519:[1-9A-HJ-NP-Za-km-z]{20,120}")
    private val REDACT_HEX_KEY_RE = Regex("0x[0-9a-fA-F]{64}")
    private val REDACT_BEARER_RE = Regex("Bearer\\s+[A-Za-z0-9._~+/=-]{8,}", RegexOption.IGNORE_CASE)
    private val REDACT_PHRASE_RE = Regex("\\b(?:[a-z]{2,12}\\s+){11,23}[a-z]{2,12}\\b")

    fun normalizeNearAccountId(raw: String?): String = (raw ?: "").trim().lowercase()

    fun isValidNearAccountId(raw: String?): Boolean {
        val norm = normalizeNearAccountId(raw)
        return norm.length in 2..64 && NEAR_ID_RE.matches(norm)
    }

    fun isValidSecretCredential(secret: String?): Boolean {
        val trimmed = (secret ?: "").trim()
        if (trimmed.isEmpty() || trimmed.toByteArray(Charsets.UTF_8).size > 512) return false
        val words = trimmed.split(Regex("\\s+"))
        if (words.size in SEED_WORD_COUNTS) {
            return words.all { SEED_WORD_RE.matches(it) }
        }
        return PRIVATE_KEY_RE.matches(trimmed) || HEX_KEY_RE.matches(trimmed)
    }

    fun isSeedPhrase(secret: String?): Boolean {
        val words = (secret ?: "").trim().split(Regex("\\s+"))
        return words.size in SEED_WORD_COUNTS && words.all { SEED_WORD_RE.matches(it) }
    }

    fun normalizeSecretCredential(
        secret: String?,
        protocol: String = WalletAccount.PROTOCOL_MOON,
    ): String {
        val trimmed = (secret ?: "").trim()
        if (trimmed.isEmpty()) return ""
        if (isSeedPhrase(trimmed)) {
            return trimmed.split(Regex("\\s+")).joinToString(" ")
        }
        if (HEX_KEY_RE.matches(trimmed)) {
            val hex = trimmed.removePrefix("0x").removePrefix("0X").lowercase()
            return if (protocol == WalletAccount.PROTOCOL_HOT) "0x$hex" else hex
        }
        if (trimmed.startsWith("ed25519:", ignoreCase = true)) {
            return "ed25519:" + trimmed.substringAfter(':')
        }
        if (trimmed.startsWith("secp256k1:", ignoreCase = true)) {
            return "secp256k1:" + trimmed.substringAfter(':')
        }
        return "ed25519:$trimmed"
    }

    fun validatePublicHttpsUrl(rawUrl: String?): String? {
        val raw = (rawUrl ?: "").trim()
        if (raw.isEmpty()) return ""
        if (raw.length > 256 || raw.contains('@') || raw.contains('\\')) return null
        val match = HTTPS_URL_RE.matchEntire(raw) ?: return null
        val host = match.groupValues[1].lowercase()
        val portStr = match.groupValues[2]
        if (portStr.isNotEmpty()) {
            val port = portStr.toIntOrNull() ?: return null
            if (port !in 1..65535) return null
        }
        if (isBlockedHost(host)) return null
        return raw.trimEnd('/')
    }

    private fun isBlockedHost(host: String): Boolean {
        if (host.isEmpty() ||
            host == "localhost" ||
            host.endsWith(".localhost") ||
            host.endsWith(".local") ||
            host.endsWith(".internal") ||
            host.endsWith(".arpa")
        ) {
            return true
        }
        if (host.all { it.isDigit() } || host.startsWith("0x")) return true
        val ipv4 = IPV4_RE.matchEntire(host) ?: return false
        val octets = ipv4.groupValues.drop(1).mapNotNull { it.toIntOrNull() }
        if (octets.size != 4 || octets.any { it > 255 }) return true
        val (a, b) = octets
        if (a == 0 || a == 10 || a == 127) return true
        if (a == 169 && b == 254) return true
        if (a == 172 && b in 16..31) return true
        if (a == 192 && (b == 168 || b == 0)) return true
        if (a == 100 && b in 64..127) return true
        if (a == 198 && (b == 18 || b == 19)) return true
        if (a >= 224) return true
        return false
    }

    fun rawMoonToNumber(raw: String?): Double {
        if (raw.isNullOrBlank()) return 0.0
        val clean = raw.trim().substringBefore('.')
        return try {
            BigDecimal(BigInteger(clean)).divide(MOON_UNIT, MOON_DECIMALS, RoundingMode.HALF_UP).toDouble()
        } catch (_: Exception) {
            0.0
        }
    }

    fun round8(n: Double): Double = round(n * 1e8) / 1e8

    fun computeVaultStatus(
        info: AccountInfoRaw?,
        vaultLevels: List<VaultLevelSpec> = DEFAULT_VAULT_LEVELS,
        nowMs: Long = System.currentTimeMillis(),
    ): VaultStatus {
        if (info == null) {
            return VaultStatus(
                initialized = false,
                balanceMoon = 0.0,
                productionPerHourMoon = 0.0,
                vaultLevel = 0,
                labLevel = 0,
                capacityMs = 0L,
                lastHarvestedAtMs = 0L,
                nextClaimAtMs = 0L,
                remainingMs = 0L,
                fillPercent = 0.0,
                estimatedInStorageMoon = 0.0,
                isReady = false,
            )
        }

        val levels = if (vaultLevels.isNotEmpty()) vaultLevels else DEFAULT_VAULT_LEVELS
        val level = max(1, info.vaultLevel)
        val levelSpec = levels.firstOrNull { it.level == level } ?: levels.first()

        val lastHarvestedNs = parseBigInt(info.lastHarvestedAtNs)
        val capacityNs = BigInteger.valueOf(levelSpec.capacityNs)
        val nextClaimNs = lastHarvestedNs.add(capacityNs)

        val lastHarvestedAtMs = lastHarvestedNs.divide(NS_PER_MS).toLong()
        val capacityMs = capacityNs.divide(NS_PER_MS).toLong()
        val nextClaimAtMs = nextClaimNs.divide(NS_PER_MS).toLong()

        val elapsedMs = max(0L, nowMs - lastHarvestedAtMs)
        val cappedElapsedMs = if (capacityMs > 0L) min(elapsedMs, capacityMs) else elapsedMs
        val remainingMs = max(0L, nextClaimAtMs - nowMs)
        val fillPercent = if (capacityMs > 0L) {
            min(100.0, round((cappedElapsedMs.toDouble() / capacityMs.toDouble()) * 10_000.0) / 100.0)
        } else {
            100.0
        }

        val balanceMoon = rawMoonToNumber(info.tokenBalanceRaw)
        val productionPerHourMoon = rawMoonToNumber(info.productionPerHourRaw)
        val estimatedInStorageMoon = round8(productionPerHourMoon * (cappedElapsedMs.toDouble() / 3_600_000.0))

        return VaultStatus(
            initialized = true,
            balanceMoon = balanceMoon,
            productionPerHourMoon = productionPerHourMoon,
            vaultLevel = level,
            labLevel = max(1, info.labLevel),
            capacityMs = capacityMs,
            lastHarvestedAtMs = lastHarvestedAtMs,
            nextClaimAtMs = nextClaimAtMs,
            remainingMs = remainingMs,
            fillPercent = fillPercent,
            estimatedInStorageMoon = estimatedInStorageMoon,
            isReady = remainingMs == 0L,
        )
    }

    fun computeHotVaultStatus(
        user: HotUserRaw?,
        assets: List<HotAssetSpec> = DEFAULT_HOT_ASSETS,
        nowMs: Long = System.currentTimeMillis(),
    ): VaultStatus {
        if (user == null) {
            return VaultStatus(
                initialized = false,
                balanceMoon = 0.0,
                productionPerHourMoon = 0.0,
                vaultLevel = 0,
                labLevel = 0,
                capacityMs = 0L,
                lastHarvestedAtMs = 0L,
                nextClaimAtMs = 0L,
                remainingMs = 0L,
                fillPercent = 0.0,
                estimatedInStorageMoon = 0.0,
                isReady = false,
            )
        }

        val assetList = if (assets.isNotEmpty()) assets else DEFAULT_HOT_ASSETS
        val fireVal = assetList.firstOrNull { it.id == user.firespace }?.value
            ?: DEFAULT_HOT_ASSETS.firstOrNull { it.id == user.firespace }?.value
            ?: 5_000L
        val boostVal = assetList.firstOrNull { it.id == user.boost }?.value
            ?: DEFAULT_HOT_ASSETS.firstOrNull { it.id == user.boost }?.value
            ?: 10L
        val storageNs = assetList.firstOrNull { it.id == user.storage }?.value
            ?: DEFAULT_HOT_ASSETS.firstOrNull { it.id == user.storage }?.value
            ?: 7_200_000_000_000L

        val lastHarvestedAtMs = user.lastClaimNs / 1_000_000L
        val capacityMs = storageNs / 1_000_000L
        val nextClaimAtMs = lastHarvestedAtMs + capacityMs

        val elapsedMs = max(0L, nowMs - lastHarvestedAtMs)
        val cappedElapsedMs = if (capacityMs > 0L) min(elapsedMs, capacityMs) else elapsedMs
        val remainingMs = max(0L, nextClaimAtMs - nowMs)
        val fillPercent = if (capacityMs > 0L) {
            min(100.0, round((cappedElapsedMs.toDouble() / capacityMs.toDouble()) * 10_000.0) / 100.0)
        } else {
            100.0
        }

        val balanceHot = round8(user.balanceRaw.toDouble() / 1_000_000.0)
        val ratePerHourHot = round8((fireVal.toDouble() * (boostVal.toDouble() / 10.0)) / 1_000_000.0)
        val estInStorage = round8(ratePerHourHot * (cappedElapsedMs.toDouble() / 3_600_000.0))

        return VaultStatus(
            initialized = true,
            balanceMoon = balanceHot,
            productionPerHourMoon = ratePerHourHot,
            vaultLevel = max(1, user.storage - 19),
            labLevel = max(1, user.firespace + 1),
            capacityMs = capacityMs,
            lastHarvestedAtMs = lastHarvestedAtMs,
            nextClaimAtMs = nextClaimAtMs,
            remainingMs = remainingMs,
            fillPercent = fillPercent,
            estimatedInStorageMoon = estInStorage,
            isReady = remainingMs == 0L,
        )
    }

    private fun parseBigInt(raw: String?): BigInteger {
        val clean = (raw ?: "0").trim().substringBefore('.')
        return try {
            BigInteger(clean)
        } catch (_: Exception) {
            BigInteger.ZERO
        }
    }

    fun redactSecrets(input: String?): String {
        var text = input ?: ""
        text = REDACT_ED25519_RE.replace(text, "ed25519:[REDACTED]")
        text = REDACT_HEX_KEY_RE.replace(text, "0x[REDACTED]")
        text = REDACT_BEARER_RE.replace(text, "Bearer [REDACTED]")
        text = REDACT_PHRASE_RE.replace(text, "[REDACTED_PHRASE]")
        return text
    }
}

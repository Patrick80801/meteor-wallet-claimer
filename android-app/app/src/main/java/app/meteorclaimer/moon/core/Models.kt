package app.meteorclaimer.moon.core

data class WalletAccount(
    val id: String,
    val name: String,
    val accountId: String,
    val protocol: String = PROTOCOL_MOON, // "moon" | "hot"
    val autoClaimEnabled: Boolean = false,
    val authMode: String = AUTH_NONE, // "none" | "key" | "session"
    val encryptedSecret: String? = null,
    val encryptedPassword: String? = null,
    val keyShredded: Boolean = false,
    /** Which of the wallet's WebView profiles is in use. Raising it starts over in an empty one (WebViewProfileHelper). */
    val profileGen: Int = 0,
    val lastBalanceMoon: Double = 0.0,
    val lastRatePerHour: Double = 0.0,
    val lastVaultLevel: Int = 0,
    val lastLabLevel: Int = 0,
    val lastCapacityMs: Long = 0L,
    val lastHarvestedAtMs: Long = 0L,
    val lastNextClaimAtMs: Long = 0L,
    val scheduledClaimAtMs: Long = 0L,
    val lastCheckedAtMs: Long = 0L,
    val initialized: Boolean = false,
    val lastOutcome: String? = null,
) {
    val tokenSymbol: String
        get() = if (protocol == PROTOCOL_HOT) "HOT" else "MOON"

    companion object {
        const val AUTH_NONE = "none"
        const val AUTH_KEY = "key"
        const val AUTH_SESSION = "session"
        const val PROTOCOL_MOON = "moon"
        const val PROTOCOL_HOT = "hot"
    }
}

data class HotAssetSpec(
    val id: Int,
    val value: Long,
)

data class HotUserRaw(
    val balanceRaw: Long,
    val lastClaimNs: Long,
    val firespace: Int,
    val boost: Int,
    val storage: Int,
)

data class VaultLevelSpec(
    val level: Int,
    val capacityNs: Long,
)

data class AccountInfoRaw(
    val tokenBalanceRaw: String,
    val lastHarvestedAtNs: String,
    val productionPerHourRaw: String,
    val vaultLevel: Int,
    val labLevel: Int,
)

data class VaultStatus(
    val initialized: Boolean,
    val balanceMoon: Double,
    val productionPerHourMoon: Double,
    val vaultLevel: Int,
    val labLevel: Int,
    val capacityMs: Long,
    val lastHarvestedAtMs: Long,
    val nextClaimAtMs: Long,
    val remainingMs: Long,
    val fillPercent: Double,
    val estimatedInStorageMoon: Double,
    val isReady: Boolean,
)

data class ClaimRecord(
    val id: String,
    val walletId: String,
    val accountId: String,
    val walletName: String,
    val protocol: String = WalletAccount.PROTOCOL_MOON,
    val claimedMoon: Double?,
    val balanceMoon: Double?,
    val harvestedAtMs: Long,
    val how: String,
)

data class AppSettings(
    val rpcUrl: String = "",
    val watcherEnabled: Boolean = true,
    val jitterMinSec: Int = 95,
    val jitterMaxSec: Int = 1680,
    val quietHoursEnabled: Boolean = false,
    val quietStartHour: Int = 1,
    val quietEndHour: Int = 6,
    val screenShieldEnabled: Boolean = true,
    val biometricLockEnabled: Boolean = true,
)

data class EngineLogEntry(
    val atMs: Long,
    val source: String,
    val level: String, // "info" | "success" | "warn" | "error"
    val message: String,
)

data class SecurityPosture(
    val keystoreLevel: String,
    val apkSignatureValid: Boolean,
    val certSha256Short: String,
    val debuggerAttached: Boolean,
    val rootDetected: Boolean,
    val deviceSecure: Boolean,
    val screenShieldEnabled: Boolean,
    val biometricLockEnabled: Boolean,
    val shreddedWakeVaults: Int,
)

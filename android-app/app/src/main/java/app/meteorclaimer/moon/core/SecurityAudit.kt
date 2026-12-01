package app.meteorclaimer.moon.core

import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.os.Build
import android.os.Debug
import java.io.File
import java.net.URI
import java.security.MessageDigest

object SecurityAudit {
    // Release keystore X.509 certificate SHA-256 fingerprint (lowercase hex, no colons)
    const val EXPECTED_CERT_SHA256 = "65401133610d218a381007c22a0b33610937fa191160cb0bfac4d2ce2ef0024c"

    private val ROOT_PATHS = arrayOf(
        "/system/bin/su",
        "/system/xbin/su",
        "/sbin/su",
        "/data/local/bin/su",
        "/data/local/xbin/su",
        "/system/app/Superuser.apk",
    )

    fun isAllowedMeteorUrl(rawUrl: String?): Boolean {
        val raw = rawUrl?.trim().orEmpty()
        if (raw.isEmpty() || raw.length > 512) return false
        return try {
            val uri = URI(raw)
            val scheme = uri.scheme?.lowercase() ?: return false
            if (scheme != "https") return false
            if (!uri.rawUserInfo.isNullOrEmpty()) return false
            val port = uri.port
            if (port != -1 && port != 443) return false
            val host = uri.host?.lowercase() ?: return false
            host == "wallet.meteorwallet.app" || host.endsWith(".meteorwallet.app")
        } catch (_: Exception) {
            false
        }
    }

    fun isAllowedHotUrl(rawUrl: String?): Boolean {
        val raw = rawUrl?.trim().orEmpty()
        if (raw.isEmpty() || raw.length > 512) return false
        return try {
            val uri = URI(raw)
            val scheme = uri.scheme?.lowercase() ?: return false
            if (scheme != "https") return false
            if (!uri.rawUserInfo.isNullOrEmpty()) return false
            val port = uri.port
            if (port != -1 && port != 443) return false
            val host = uri.host?.lowercase() ?: return false
            host == "tgapp.herewallet.app" ||
                host == "my.herewallet.app" ||
                host.endsWith(".herewallet.app") ||
                host.endsWith(".hot-labs.org")
        } catch (_: Exception) {
            false
        }
    }

    fun isAllowedVaultUrl(protocol: String, rawUrl: String?): Boolean =
        if (protocol == WalletAccount.PROTOCOL_HOT) isAllowedHotUrl(rawUrl) else isAllowedMeteorUrl(rawUrl)

    @Volatile
    private var cachedCertSha256: String? = null

    @Volatile
    private var certSha256Checked: Boolean = false

    @Volatile
    private var cachedRootPresent: Boolean? = null

    fun isDebuggerAttached(): Boolean = Debug.isDebuggerConnected() || Debug.waitingForDebugger()

    fun isRootIndicatorPresent(): Boolean {
        cachedRootPresent?.let { return it }
        val tags = Build.TAGS
        val detected = (tags != null && tags.contains("test-keys")) || ROOT_PATHS.any { path ->
            runCatching { File(path).exists() }.getOrDefault(false)
        }
        cachedRootPresent = detected
        return detected
    }

    @Suppress("DEPRECATION")
    fun getApkCertSha256(context: Context): String? {
        if (certSha256Checked) return cachedCertSha256
        val resolved = try {
            val pm = context.packageManager
            val pkg = context.packageName
            val certBytes: ByteArray? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                val info = pm.getPackageInfo(pkg, PackageManager.GET_SIGNING_CERTIFICATES)
                val signers = info.signingInfo?.apkContentsSigners
                signers?.firstOrNull()?.toByteArray()
            } else {
                val info = pm.getPackageInfo(pkg, PackageManager.GET_SIGNATURES)
                info.signatures?.firstOrNull()?.toByteArray()
            }
            if (certBytes == null) null else {
                val digest = MessageDigest.getInstance("SHA-256").digest(certBytes)
                digest.joinToString("") { "%02x".format(it) }
            }
        } catch (_: Exception) {
            null
        }
        cachedCertSha256 = resolved
        certSha256Checked = true
        return resolved
    }

    fun isApkSignatureValid(context: Context): Boolean {
        val isDebuggable = (context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
        val actual = getApkCertSha256(context) ?: return false
        if (isDebuggable) return true
        return MessageDigest.isEqual(
            actual.lowercase().toByteArray(Charsets.US_ASCII),
            EXPECTED_CERT_SHA256.toByteArray(Charsets.US_ASCII),
        )
    }

    fun isSafeForVaultCrypto(context: Context): Boolean = !isDebuggerAttached() && isApkSignatureValid(context)

    fun formatShortFingerprint(hex: String?): String {
        val clean = (hex ?: "").lowercase()
        if (clean.length < 12) return "unverified"
        val first = "${clean.substring(0, 2)}:${clean.substring(2, 4)}"
        val last = "${clean.substring(clean.length - 4, clean.length - 2)}:${clean.substring(clean.length - 2)}"
        return "$first…$last"
    }
}

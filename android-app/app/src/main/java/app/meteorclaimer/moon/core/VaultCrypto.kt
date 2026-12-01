package app.meteorclaimer.moon.core

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec

class VaultCrypto(context: Context) {
    private val appContext = context.applicationContext
    private val legacyPrefs = appContext.getSharedPreferences(LEGACY_SEED_PREFS, Context.MODE_PRIVATE)

    @Volatile
    private var cachedAesKeyV2: SecretKey? = null

    @Volatile
    private var cachedAesKeyV1: SecretKey? = null

    @Volatile
    private var cachedHmacKey: SecretKey? = null

    @Volatile
    private var cachedHardwareLevel: String? = null

    private fun getCachedKey(alias: String): SecretKey? = when (alias) {
        KEY_ALIAS_V2 -> cachedAesKeyV2
        KEY_ALIAS_V1 -> cachedAesKeyV1
        else -> null
    }

    private fun putCachedKey(alias: String, key: SecretKey) {
        when (alias) {
            KEY_ALIAS_V2 -> cachedAesKeyV2 = key
            KEY_ALIAS_V1 -> cachedAesKeyV1 = key
        }
    }

    @Synchronized
    private fun getOrCreateAesKey(alias: String, preferStrongBox: Boolean): SecretKey {
        getCachedKey(alias)?.let { return it }
        val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = ks.getKey(alias, null) as? SecretKey
        if (existing != null) {
            putCachedKey(alias, existing)
            return existing
        }

        val useStrongBox = preferStrongBox &&
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.P &&
            appContext.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)

        val created = if (useStrongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            try {
                generateAesKey(alias, strongBox = true)
            } catch (_: Exception) {
                // Fall back to TEE-backed AndroidKeyStore if StrongBox quota or availability fails
                generateAesKey(alias, strongBox = false)
            }
        } else {
            generateAesKey(alias, strongBox = false)
        }
        putCachedKey(alias, created)
        return created
    }

    @Synchronized
    private fun getExistingAesKey(alias: String): SecretKey? {
        getCachedKey(alias)?.let { return it }
        val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = ks.getKey(alias, null) as? SecretKey ?: return null
        putCachedKey(alias, existing)
        return existing
    }

    private fun generateAesKey(alias: String, strongBox: Boolean): SecretKey {
        val builder = KeyGenParameterSpec.Builder(
            alias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)

        if (strongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            builder.setIsStrongBoxBacked(true)
        }

        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        generator.init(builder.build())
        return generator.generateKey()
    }

    @Synchronized
    private fun getOrCreateHmacKey(): SecretKey {
        cachedHmacKey?.let { return it }
        val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = ks.getKey(HMAC_KEY_ALIAS, null) as? SecretKey
        if (existing != null) {
            cachedHmacKey = existing
            return existing
        }

        val useStrongBox = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P &&
            appContext.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)

        val created = if (useStrongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            try {
                generateHmacKey(strongBox = true)
            } catch (_: Exception) {
                // Fall back to TEE-backed AndroidKeyStore HMAC key
                generateHmacKey(strongBox = false)
            }
        } else {
            generateHmacKey(strongBox = false)
        }
        cachedHmacKey = created
        return created
    }

    private fun generateHmacKey(strongBox: Boolean): SecretKey {
        val builder = KeyGenParameterSpec.Builder(
            HMAC_KEY_ALIAS,
            KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY,
        )
        if (strongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            builder.setIsStrongBoxBacked(true)
        }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_HMAC_SHA256, ANDROID_KEYSTORE)
        generator.init(builder.build())
        return generator.generateKey()
    }

    fun getHardwareLevel(): String {
        cachedHardwareLevel?.let { return it }
        val level = try {
            val key = getOrCreateAesKey(KEY_ALIAS_V2, preferStrongBox = true)
            val factory = SecretKeyFactory.getInstance(key.algorithm, ANDROID_KEYSTORE)
            val info = factory.getKeySpec(key, KeyInfo::class.java) as KeyInfo
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                when (info.securityLevel) {
                    KeyProperties.SECURITY_LEVEL_STRONGBOX -> "StrongBox HSM"
                    KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT -> "Hardware TEE"
                    KeyProperties.SECURITY_LEVEL_SOFTWARE -> "Software Keystore"
                    else -> "Hardware Keystore"
                }
            } else {
                @Suppress("DEPRECATION")
                if (info.isInsideSecureHardware) "Hardware TEE" else "Software Keystore"
            }
        } catch (_: Exception) {
            "Android Keystore"
        }
        cachedHardwareLevel = level
        return level
    }

    fun buildAad(
        walletId: String,
        accountId: String,
        protocol: String = WalletAccount.PROTOCOL_MOON,
    ): String = if (protocol == WalletAccount.PROTOCOL_MOON) {
        "meteor:android:v1:${walletId.trim()}:${accountId.trim().lowercase()}"
    } else {
        "eclipse:android:v1:${protocol.trim()}:${walletId.trim()}:${accountId.trim().lowercase()}"
    }

    fun encrypt(plaintext: String, aad: String = ""): String? {
        if (!SecurityAudit.isSafeForVaultCrypto(appContext)) return null
        return try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateAesKey(KEY_ALIAS_V2, preferStrongBox = true))
            if (aad.isNotEmpty()) {
                cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
            }
            val iv = cipher.iv
            val ciphertext = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
            val ivB64 = Base64.encodeToString(iv, Base64.NO_WRAP)
            val ctB64 = Base64.encodeToString(ciphertext, Base64.NO_WRAP)
            "$PREFIX_V2$ivB64:$ctB64"
        } catch (_: Exception) {
            null
        }
    }

    fun decrypt(payload: String?, aad: String = ""): String? {
        if (!SecurityAudit.isSafeForVaultCrypto(appContext)) return null
        return try {
            val raw = payload ?: return null
            val (alias, encoded) = when {
                raw.startsWith(PREFIX_V2) -> KEY_ALIAS_V2 to raw.removePrefix(PREFIX_V2)
                raw.startsWith(PREFIX_V1) -> KEY_ALIAS_V1 to raw.removePrefix(PREFIX_V1)
                else -> return null
            }
            val parts = encoded.split(':')
            if (parts.size != 2) return null
            val iv = Base64.decode(parts[0], Base64.NO_WRAP)
            val ct = Base64.decode(parts[1], Base64.NO_WRAP)
            if (iv.size != GCM_IV_LEN) return null

            val key = getExistingAesKey(alias) ?: return null

            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
            if (aad.isNotEmpty()) {
                cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
            }
            String(cipher.doFinal(ct), Charsets.UTF_8)
        } catch (_: Exception) {
            null
        }
    }

    private fun hardwareHmac(input: ByteArray): ByteArray {
        val key = getOrCreateHmacKey()
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(key)
        return mac.doFinal(input)
    }

    fun deriveWalletPassword(walletId: String): String {
        val digest = hardwareHmac("meteor-wallet-session:$walletId".toByteArray(Charsets.UTF_8))
        val encoded = Base64.encodeToString(digest, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
        return "Mm1!${encoded.take(16)}"
    }

    fun computeIntegrityTag(domain: String, payload: String): String {
        val msg = "$domain\u0000$payload".toByteArray(Charsets.UTF_8)
        return hardwareHmac(msg).joinToString("") { "%02x".format(it) }
    }

    fun verifyIntegrityTag(domain: String, payload: String, expectedHex: String): Boolean {
        val expectedClean = expectedHex.trim().lowercase()
        if (expectedClean.length != 64) return false
        return try {
            val actual = computeIntegrityTag(domain, payload).toByteArray(Charsets.US_ASCII)
            val expected = expectedClean.toByteArray(Charsets.US_ASCII)
            MessageDigest.isEqual(actual, expected)
        } catch (_: Exception) {
            false
        }
    }

    @Synchronized
    fun destroyAllKeys() {
        cachedAesKeyV2 = null
        cachedAesKeyV1 = null
        cachedHmacKey = null
        cachedHardwareLevel = null
        runCatching {
            val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            for (alias in listOf(KEY_ALIAS_V2, KEY_ALIAS_V1, HMAC_KEY_ALIAS)) {
                if (ks.containsAlias(alias)) ks.deleteEntry(alias)
            }
        }
        runCatching { legacyPrefs.edit().clear().commit() }
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS_V1 = "meteor_vault_aes_v1"
        private const val KEY_ALIAS_V2 = "meteor_vault_aes_v2"
        private const val HMAC_KEY_ALIAS = "meteor_vault_hmac_v1"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val PREFIX_V1 = "gcm:"
        private const val PREFIX_V2 = "gcm2:"
        private const val GCM_IV_LEN = 12
        private const val GCM_TAG_BITS = 128
        private const val LEGACY_SEED_PREFS = "meteor_vault_seed_prefs"
    }
}

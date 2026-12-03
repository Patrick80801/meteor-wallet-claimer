package app.meteorclaimer.moon.core

import android.content.Context
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.max

class AppStore(
    context: Context,
    private val crypto: VaultCrypto,
) {
    private val filesDir = context.applicationContext.filesDir
    private val lock = Any()
    private val fileWriteLock = Any()
    private val listeners = CopyOnWriteArraySet<() -> Unit>()

    private val walletsFile = File(filesDir, "wallets.json")
    private val claimsFile = File(filesDir, "claims.json")
    private val settingsFile = File(filesDir, "settings.json")
    private val logsFile = File(filesDir, "engine_logs.json")

    private val persistScope = CoroutineScope(
        SupervisorJob() + Executors.newSingleThreadExecutor { r ->
            Thread(r, "MeteorStoreWriter").apply { isDaemon = true }
        }.asCoroutineDispatcher(),
    )

    private var walletsCache: List<WalletAccount>? = null
    private var claimsCache: List<ClaimRecord>? = null
    private var settingsCache: AppSettings? = null
    private var logsCache: List<EngineLogEntry>? = null

    private val dirtyWallets = AtomicBoolean(false)
    private val dirtyClaims = AtomicBoolean(false)
    private val dirtySettings = AtomicBoolean(false)
    private val dirtyLogs = AtomicBoolean(false)
    private val flushQueued = AtomicBoolean(false)

    @Volatile
    private var warnedTamperedWallets = false

    @Volatile
    private var warnedTamperedSettings = false

    fun addListener(listener: () -> Unit) {
        listeners.add(listener)
    }

    fun removeListener(listener: () -> Unit) {
        listeners.remove(listener)
    }

    private fun notifyChanged() {
        for (l in listeners) {
            try {
                l()
            } catch (_: Exception) {
            }
        }
    }

    private fun scheduleDiskFlush() {
        if (!flushQueued.compareAndSet(false, true)) return
        persistScope.launch {
            try {
                do {
                    flushQueued.set(false)
                    flushDirtyNow()
                } while (dirtyWallets.get() || dirtyClaims.get() || dirtySettings.get() || dirtyLogs.get())
            } finally {
                flushQueued.set(false)
                if (dirtyWallets.get() || dirtyClaims.get() || dirtySettings.get() || dirtyLogs.get()) {
                    scheduleDiskFlush()
                }
            }
        }
    }

    private fun flushDirtyNow() {
        if (dirtyWallets.compareAndSet(true, false)) {
            val snapshot = synchronized(lock) { walletsCache }
            if (snapshot != null) {
                val payload = serializeWallets(snapshot).toString()
                val wrapped = wrapAuthenticated(DOMAIN_WALLETS, payload)
                synchronized(fileWriteLock) {
                    writeAtomic(walletsFile, wrapped)
                }
            }
        }
        if (dirtySettings.compareAndSet(true, false)) {
            val snapshot = synchronized(lock) { settingsCache }
            if (snapshot != null) {
                val payload = serializeSettings(snapshot).toString()
                val wrapped = wrapAuthenticated(DOMAIN_SETTINGS, payload)
                synchronized(fileWriteLock) {
                    writeAtomic(settingsFile, wrapped)
                }
            }
        }
        if (dirtyClaims.compareAndSet(true, false)) {
            val snapshot = synchronized(lock) { claimsCache }
            if (snapshot != null) {
                val payload = serializeClaims(snapshot).toString()
                synchronized(fileWriteLock) {
                    writeAtomic(claimsFile, payload)
                }
            }
        }
        if (dirtyLogs.compareAndSet(true, false)) {
            val snapshot = synchronized(lock) { logsCache }
            if (snapshot != null) {
                val payload = serializeLogs(snapshot).toString()
                synchronized(fileWriteLock) {
                    writeAtomic(logsFile, payload)
                }
            }
        }
    }

    private fun enforceOwnerOnlyPerms(file: File) {
        file.setReadable(false, false)
        file.setReadable(true, true)
        file.setWritable(false, false)
        file.setWritable(true, true)
    }

    private fun writeAtomic(file: File, text: String) {
        val parent = file.parentFile ?: filesDir
        if (!parent.exists()) parent.mkdirs()
        val tmp = File(parent, ".${file.name}.tmp")
        FileOutputStream(tmp).use { out ->
            out.write(text.toByteArray(Charsets.UTF_8))
            out.flush()
            out.fd.sync()
        }
        enforceOwnerOnlyPerms(tmp)
        if (file.exists() && !tmp.renameTo(file)) {
            FileOutputStream(file).use { out ->
                out.write(text.toByteArray(Charsets.UTF_8))
                out.flush()
                out.fd.sync()
            }
            shredFile(tmp)
        } else if (!file.exists()) {
            tmp.renameTo(file)
        }
        if (file.exists()) enforceOwnerOnlyPerms(file)
    }

    private fun shredFile(file: File) {
        if (!file.exists()) return
        runCatching {
            val size = max(4096L, file.length()).coerceAtMost(262_144L).toInt()
            FileOutputStream(file, false).use { out ->
                out.write(ByteArray(size))
                out.flush()
                out.fd.sync()
            }
        }
        runCatching { file.delete() }
    }

    private fun serializeWallets(wallets: List<WalletAccount>): JSONArray {
        val arr = JSONArray()
        for (w in wallets) {
            arr.put(
                JSONObject().apply {
                    put("id", w.id)
                    put("name", w.name)
                    put("accountId", w.accountId)
                    put("protocol", w.protocol)
                    put("autoClaimEnabled", w.autoClaimEnabled)
                    put("authMode", w.authMode)
                    put("encryptedSecret", w.encryptedSecret ?: "")
                    put("encryptedPassword", w.encryptedPassword ?: "")
                    put("keyShredded", w.keyShredded)
                    put("profileGen", w.profileGen)
                    put("lastBalanceMoon", w.lastBalanceMoon)
                    put("lastRatePerHour", w.lastRatePerHour)
                    put("lastVaultLevel", w.lastVaultLevel)
                    put("lastLabLevel", w.lastLabLevel)
                    put("lastCapacityMs", w.lastCapacityMs)
                    put("lastHarvestedAtMs", w.lastHarvestedAtMs)
                    put("lastNextClaimAtMs", w.lastNextClaimAtMs)
                    put("scheduledClaimAtMs", w.scheduledClaimAtMs)
                    put("lastCheckedAtMs", w.lastCheckedAtMs)
                    put("initialized", w.initialized)
                    put("lastOutcome", w.lastOutcome ?: "")
                },
            )
        }
        return arr
    }

    private fun serializeSettings(settings: AppSettings): JSONObject = JSONObject().apply {
        put("rpcUrl", settings.rpcUrl)
        put("watcherEnabled", settings.watcherEnabled)
        put("jitterMinSec", settings.jitterMinSec)
        put("jitterMaxSec", settings.jitterMaxSec)
        put("quietHoursEnabled", settings.quietHoursEnabled)
        put("quietStartHour", settings.quietStartHour)
        put("quietEndHour", settings.quietEndHour)
        put("screenShieldEnabled", settings.screenShieldEnabled)
        put("biometricLockEnabled", settings.biometricLockEnabled)
    }

    private fun serializeClaims(claims: List<ClaimRecord>): JSONArray {
        val arr = JSONArray()
        for (c in claims) {
            arr.put(
                JSONObject().apply {
                    put("id", c.id)
                    put("walletId", c.walletId)
                    put("accountId", c.accountId)
                    put("walletName", c.walletName)
                    put("protocol", c.protocol)
                    put("claimedMoon", c.claimedMoon ?: JSONObject.NULL)
                    put("balanceMoon", c.balanceMoon ?: JSONObject.NULL)
                    put("harvestedAtMs", c.harvestedAtMs)
                    put("how", c.how)
                },
            )
        }
        return arr
    }

    private fun serializeLogs(logs: List<EngineLogEntry>): JSONArray {
        val arr = JSONArray()
        for (e in logs) {
            arr.put(
                JSONObject().apply {
                    put("atMs", e.atMs)
                    put("source", e.source)
                    put("level", e.level)
                    put("message", e.message)
                },
            )
        }
        return arr
    }

    private fun wrapAuthenticated(domain: String, payload: String): String {
        val mac = runCatching { crypto.computeIntegrityTag(domain, payload) }.getOrDefault("")
        return JSONObject().apply {
            put("v", 2)
            put("mac", mac)
            put("payload", payload)
        }.toString()
    }

    private fun unwrapAuthenticated(raw: String, domain: String): Pair<String?, Boolean> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null to false
        if (trimmed.startsWith("[")) {
            return trimmed to false
        }
        val env = JSONObject(trimmed)
        if (!env.has("v") || !env.has("payload")) {
            return trimmed to false
        }
        if (env.optInt("v", 0) != 2) {
            return null to true
        }
        val payload = env.optString("payload", "")
        val mac = env.optString("mac", "")
        val valid = mac.isNotEmpty() && crypto.verifyIntegrityTag(domain, payload, mac)
        return payload to !valid
    }

    private fun loadWalletsFromDisk(): Pair<List<WalletAccount>, Boolean> {
        if (!walletsFile.exists()) return emptyList<WalletAccount>() to false
        return try {
            val raw = synchronized(fileWriteLock) { walletsFile.readText(Charsets.UTF_8) }
            val (payload, badMac) = unwrapAuthenticated(raw, DOMAIN_WALLETS)
            if (payload.isNullOrBlank()) return emptyList<WalletAccount>() to badMac
            val arr = JSONArray(payload)
            val parsed = buildList {
                for (i in 0 until arr.length()) {
                    val o = arr.getJSONObject(i)
                    add(
                        WalletAccount(
                            id = o.getString("id"),
                            name = o.optString("name", o.optString("accountId")),
                            accountId = o.getString("accountId"),
                            protocol = o.optString("protocol", WalletAccount.PROTOCOL_MOON).ifBlank { WalletAccount.PROTOCOL_MOON },
                            autoClaimEnabled = if (badMac) false else o.optBoolean("autoClaimEnabled", false),
                            authMode = if (badMac) WalletAccount.AUTH_NONE else o.optString("authMode", WalletAccount.AUTH_NONE),
                            encryptedSecret = if (badMac) null else o.optString("encryptedSecret", "").ifEmpty { null },
                            encryptedPassword = if (badMac) null else o.optString("encryptedPassword", "").ifEmpty { null },
                            keyShredded = if (badMac) false else o.optBoolean("keyShredded", false),
                            profileGen = o.optInt("profileGen", 0),
                            lastBalanceMoon = o.optDouble("lastBalanceMoon", 0.0),
                            lastRatePerHour = o.optDouble("lastRatePerHour", 0.0),
                            lastVaultLevel = o.optInt("lastVaultLevel", 0),
                            lastLabLevel = o.optInt("lastLabLevel", 0),
                            lastCapacityMs = o.optLong("lastCapacityMs", 0L),
                            lastHarvestedAtMs = o.optLong("lastHarvestedAtMs", 0L),
                            lastNextClaimAtMs = o.optLong("lastNextClaimAtMs", 0L),
                            scheduledClaimAtMs = if (badMac) 0L else o.optLong("scheduledClaimAtMs", 0L),
                            lastCheckedAtMs = o.optLong("lastCheckedAtMs", 0L),
                            initialized = o.optBoolean("initialized", false),
                            lastOutcome = if (badMac) "Integrity check failed — secrets disabled" else o.optString("lastOutcome", "").ifEmpty { null },
                        ),
                    )
                }
            }
            parsed to badMac
        } catch (_: Exception) {
            emptyList<WalletAccount>() to false
        }
    }

    fun getWallets(): List<WalletAccount> {
        synchronized(lock) {
            walletsCache?.let { return it }
        }
        val (loaded, tampered) = loadWalletsFromDisk()
        val result = synchronized(lock) {
            walletsCache ?: loaded.also { walletsCache = it }
        }
        if (tampered && !warnedTamperedWallets) {
            warnedTamperedWallets = true
            appendLog("Security", "Tampered wallets.json HMAC detected — auto-claim secrets disabled", "error")
        }
        return result
    }

    /** Adds or removes wallets in one step, so that what a running check saves at the same moment isn't lost. */
    fun changeWallets(change: (List<WalletAccount>) -> List<WalletAccount>) {
        val current = getWallets()
        synchronized(lock) {
            walletsCache = change(walletsCache ?: current)
            warnedTamperedWallets = false
        }
        dirtyWallets.set(true)
        scheduleDiskFlush()
        notifyChanged()
    }

    fun updateWallet(walletId: String, transform: (WalletAccount) -> WalletAccount): WalletAccount? {
        val current = getWallets()
        var updated: WalletAccount? = null
        synchronized(lock) {
            val base = (walletsCache ?: current).toMutableList()
            val idx = base.indexOfFirst { it.id == walletId }
            if (idx >= 0) {
                updated = transform(base[idx])
                base[idx] = updated!!
                walletsCache = base
            }
        }
        if (updated != null) {
            dirtyWallets.set(true)
            scheduleDiskFlush()
            notifyChanged()
        }
        return updated
    }

    private fun loadClaimsFromDisk(): List<ClaimRecord> {
        if (!claimsFile.exists()) return emptyList()
        return try {
            val raw = synchronized(fileWriteLock) { claimsFile.readText(Charsets.UTF_8) }
            val arr = JSONArray(raw)
            buildList {
                for (i in 0 until arr.length()) {
                    val o = arr.getJSONObject(i)
                    add(
                        ClaimRecord(
                            id = o.getString("id"),
                            walletId = o.getString("walletId"),
                            accountId = o.getString("accountId"),
                            walletName = o.getString("walletName"),
                            protocol = o.optString("protocol", WalletAccount.PROTOCOL_MOON).ifBlank { WalletAccount.PROTOCOL_MOON },
                            claimedMoon = if (o.isNull("claimedMoon")) null else o.optDouble("claimedMoon"),
                            balanceMoon = if (o.isNull("balanceMoon")) null else o.optDouble("balanceMoon"),
                            harvestedAtMs = o.getLong("harvestedAtMs"),
                            how = o.optString("how", "rpc_sync"),
                        ),
                    )
                }
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    fun getClaims(): List<ClaimRecord> {
        synchronized(lock) {
            claimsCache?.let { return it }
        }
        val loaded = loadClaimsFromDisk()
        return synchronized(lock) {
            claimsCache ?: loaded.also { claimsCache = it }
        }
    }

    fun recordClaim(claim: ClaimRecord) {
        val existing = getClaims()
        var added = false
        synchronized(lock) {
            val current = (claimsCache ?: existing).toMutableList()
            val duplicate = current.any {
                it.protocol == claim.protocol && it.accountId == claim.accountId && it.harvestedAtMs == claim.harvestedAtMs
            }
            if (!duplicate) {
                current.add(0, claim)
                claimsCache = current.take(100)
                added = true
            }
        }
        if (added) {
            dirtyClaims.set(true)
            scheduleDiskFlush()
            notifyChanged()
        }
    }

    private fun loadSettingsFromDisk(): Pair<AppSettings, Boolean> {
        if (!settingsFile.exists()) return AppSettings() to false
        return try {
            val raw = synchronized(fileWriteLock) { settingsFile.readText(Charsets.UTF_8) }
            val (payload, badMac) = unwrapAuthenticated(raw, DOMAIN_SETTINGS)
            if (badMac || payload.isNullOrBlank()) {
                return AppSettings(
                    rpcUrl = "",
                    watcherEnabled = false,
                    screenShieldEnabled = true,
                    biometricLockEnabled = true,
                ) to badMac
            }
            val o = JSONObject(payload)
            AppSettings(
                rpcUrl = o.optString("rpcUrl", ""),
                watcherEnabled = o.optBoolean("watcherEnabled", true),
                jitterMinSec = o.optInt("jitterMinSec", 95),
                jitterMaxSec = o.optInt("jitterMaxSec", 1680),
                quietHoursEnabled = o.optBoolean("quietHoursEnabled", false),
                quietStartHour = o.optInt("quietStartHour", 1),
                quietEndHour = o.optInt("quietEndHour", 6),
                screenShieldEnabled = o.optBoolean("screenShieldEnabled", true),
                biometricLockEnabled = o.optBoolean("biometricLockEnabled", true),
            ) to false
        } catch (_: Exception) {
            AppSettings() to false
        }
    }

    fun getSettings(): AppSettings {
        synchronized(lock) {
            settingsCache?.let { return it }
        }
        val (loaded, tampered) = loadSettingsFromDisk()
        val result = synchronized(lock) {
            settingsCache ?: loaded.also { settingsCache = it }
        }
        if (tampered && !warnedTamperedSettings) {
            warnedTamperedSettings = true
            appendLog("Security", "Tampered settings.json HMAC detected — reset custom RPC & enforced vault lock", "error")
        }
        return result
    }

    fun saveSettings(settings: AppSettings) {
        synchronized(lock) {
            settingsCache = settings
            warnedTamperedSettings = false
        }
        dirtySettings.set(true)
        scheduleDiskFlush()
        notifyChanged()
    }

    private fun loadLogsFromDisk(): List<EngineLogEntry> {
        if (!logsFile.exists()) return emptyList()
        return try {
            val raw = synchronized(fileWriteLock) { logsFile.readText(Charsets.UTF_8) }
            val arr = JSONArray(raw)
            buildList {
                for (i in 0 until arr.length()) {
                    val o = arr.getJSONObject(i)
                    add(
                        EngineLogEntry(
                            atMs = o.getLong("atMs"),
                            source = o.getString("source"),
                            level = o.optString("level", "info"),
                            message = o.getString("message"),
                        ),
                    )
                }
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    fun getLogs(): List<EngineLogEntry> {
        synchronized(lock) {
            logsCache?.let { return it }
        }
        val loaded = loadLogsFromDisk()
        return synchronized(lock) {
            logsCache ?: loaded.also { logsCache = it }
        }
    }

    fun appendLog(source: String, message: String, level: String = "info") {
        val cleanMsg = NearMoonMath.redactSecrets(message)
        val existing = getLogs()
        synchronized(lock) {
            val current = (logsCache ?: existing).toMutableList()
            current.add(0, EngineLogEntry(System.currentTimeMillis(), source, level, cleanMsg))
            logsCache = current.take(80)
        }
        dirtyLogs.set(true)
        scheduleDiskFlush()
        notifyChanged()
    }

    fun clearLogs() {
        synchronized(lock) {
            logsCache = emptyList()
        }
        dirtyLogs.set(true)
        scheduleDiskFlush()
        notifyChanged()
    }

    fun panicShredAll() {
        dirtyWallets.set(false)
        dirtyClaims.set(false)
        dirtySettings.set(false)
        dirtyLogs.set(false)
        synchronized(lock) {
            walletsCache = emptyList()
            claimsCache = emptyList()
            settingsCache = AppSettings()
            logsCache = emptyList()
            warnedTamperedWallets = false
            warnedTamperedSettings = false
        }
        synchronized(fileWriteLock) {
            shredFile(walletsFile)
            shredFile(claimsFile)
            shredFile(settingsFile)
            shredFile(logsFile)
            File(filesDir, ".wallets.json.tmp").let { shredFile(it) }
            File(filesDir, ".settings.json.tmp").let { shredFile(it) }
            File(filesDir, ".claims.json.tmp").let { shredFile(it) }
            File(filesDir, ".engine_logs.json.tmp").let { shredFile(it) }
            crypto.destroyAllKeys()
        }
        notifyChanged()
    }

    companion object {
        private const val DOMAIN_WALLETS = "meteor:store:wallets:v2"
        private const val DOMAIN_SETTINGS = "meteor:store:settings:v2"
    }
}

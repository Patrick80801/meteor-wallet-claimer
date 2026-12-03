package app.meteorclaimer.moon.core

import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import javax.net.ssl.HttpsURLConnection
import kotlin.math.max

class NearRpcClient {
    private var cachedLevels: List<VaultLevelSpec>? = null
    private var cachedLevelsAtMs: Long = 0L
    private var cachedHotAssets: List<HotAssetSpec>? = null
    private var cachedHotAssetsAtMs: Long = 0L

    private fun rpcEndpoints(customRpcUrl: String?): List<String> {
        val safeCustom = NearMoonMath.validatePublicHttpsUrl(customRpcUrl)
        val list = buildList {
            if (!safeCustom.isNullOrEmpty()) add(safeCustom)
            addAll(NearMoonMath.DEFAULT_RPCS)
        }
        return list.distinct()
    }

    suspend fun callView(
        methodName: String,
        argsJson: JSONObject = JSONObject(),
        customRpcUrl: String? = null,
        contractId: String = NearMoonMath.DEFAULT_CONTRACT_ID,
    ): String? = withContext(Dispatchers.IO) {
        val argsB64 = Base64.encodeToString(argsJson.toString().toByteArray(Charsets.UTF_8), Base64.NO_WRAP)
        val payload = JSONObject().apply {
            put("jsonrpc", "2.0")
            put("id", "1")
            put("method", "query")
            put(
                "params",
                JSONObject().apply {
                    put("request_type", "call_function")
                    put("finality", "final")
                    put("account_id", contractId)
                    put("method_name", methodName)
                    put("args_base64", argsB64)
                },
            )
        }.toString()

        var lastErr: Exception? = null
        for (rpc in rpcEndpoints(customRpcUrl)) {
            ensureActive() // nobody is waiting for the answer any more
            var conn: HttpURLConnection? = null
            try {
                conn = (URL(rpc).openConnection() as HttpsURLConnection).apply {
                    requestMethod = "POST"
                    connectTimeout = 8000
                    readTimeout = 8000
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json")
                }
                conn.outputStream.use { it.write(payload.toByteArray(Charsets.UTF_8)) }

                val code = conn.responseCode
                if (code !in 200..299) {
                    throw IllegalStateException("HTTP $code from $rpc")
                }
                val body = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                val root = JSONObject(body)
                if (root.has("error")) {
                    val errText = root.opt("error")?.toString().orEmpty()
                    if (Regex("wasm|execution|panic|does not exist", RegexOption.IGNORE_CASE).containsMatchIn(errText)) {
                        throw ContractException(errText)
                    }
                    throw IllegalStateException(errText)
                }
                val resultObj = root.optJSONObject("result") ?: throw IllegalStateException("Missing result")
                if (resultObj.has("error")) {
                    throw ContractException(resultObj.optString("error"))
                }
                val bytesArr = resultObj.optJSONArray("result") ?: throw IllegalStateException("Unexpected RPC payload")
                val bytes = ByteArray(bytesArr.length()) { idx -> bytesArr.getInt(idx).toByte() }
                val text = String(bytes, Charsets.UTF_8)
                return@withContext text.ifEmpty { null }
            } catch (ce: ContractException) {
                throw ce
            } catch (ex: Exception) {
                lastErr = ex
            } finally {
                conn?.disconnect()
            }
        }
        throw lastErr ?: IllegalStateException("All NEAR RPC nodes failed")
    }

    suspend fun fetchVaultLevels(customRpcUrl: String? = null): List<VaultLevelSpec> {
        val now = System.currentTimeMillis()
        val cached = cachedLevels
        if (cached != null && now - cachedLevelsAtMs < LEVELS_CACHE_TTL_MS) {
            return cached
        }
        return try {
            val raw = callView("get_vault_levels", JSONObject(), customRpcUrl) ?: return NearMoonMath.DEFAULT_VAULT_LEVELS
            val arr = JSONArray(raw)
            val parsed = buildList {
                for (i in 0 until arr.length()) {
                    val item = arr.getJSONObject(i)
                    val level = item.optInt("level", 0)
                    val capNs = item.optString("vault_storage_capacity_in_nanoseconds", "0")
                        .substringBefore('.').toLongOrNull() ?: 0L
                    if (level > 0 && capNs > 0L) {
                        add(VaultLevelSpec(level, capNs))
                    }
                }
            }
            if (parsed.isNotEmpty()) {
                cachedLevels = parsed
                cachedLevelsAtMs = now
                parsed
            } else {
                cached ?: NearMoonMath.DEFAULT_VAULT_LEVELS
            }
        } catch (_: Exception) {
            cached ?: NearMoonMath.DEFAULT_VAULT_LEVELS
        }
    }

    suspend fun fetchAccountInfo(accountId: String, customRpcUrl: String? = null): AccountInfoRaw? {
        if (accountId.isBlank()) return null
        return try {
            val raw = callView("view_account_info", JSONObject().put("account_id", accountId), customRpcUrl)
            if (raw.isNullOrBlank() || raw == "null") return null
            val o = JSONObject(raw)
            AccountInfoRaw(
                tokenBalanceRaw = o.optString("token_balance", "0"),
                lastHarvestedAtNs = o.optString("last_harvested_at", "0"),
                productionPerHourRaw = o.optString("production_per_hour", "0"),
                vaultLevel = o.optInt("vault_level", 1),
                labLevel = o.optInt("lab_level", 1),
            )
        } catch (ce: ContractException) {
            if (ce.message?.contains("does not exist", ignoreCase = true) == true) null else throw ce
        }
    }

    suspend fun fetchHotAssets(customRpcUrl: String? = null): List<HotAssetSpec> {
        val now = System.currentTimeMillis()
        val cached = cachedHotAssets
        if (cached != null && now - cachedHotAssetsAtMs < LEVELS_CACHE_TTL_MS) {
            return cached
        }
        return try {
            val raw = callView("get_assets", JSONObject(), customRpcUrl, NearMoonMath.HOT_CONTRACT_ID)
                ?: return NearMoonMath.DEFAULT_HOT_ASSETS
            val arr = JSONArray(raw)
            val parsed = buildList {
                for (i in 0 until arr.length()) {
                    val item = arr.getJSONObject(i)
                    val id = item.optInt("id", -1)
                    val value = item.optLong("value", 0L)
                    if (id >= 0 && value > 0L) {
                        add(HotAssetSpec(id, value))
                    }
                }
            }
            if (parsed.isNotEmpty()) {
                cachedHotAssets = parsed
                cachedHotAssetsAtMs = now
                parsed
            } else {
                cached ?: NearMoonMath.DEFAULT_HOT_ASSETS
            }
        } catch (_: Exception) {
            cached ?: NearMoonMath.DEFAULT_HOT_ASSETS
        }
    }

    suspend fun fetchHotUser(accountId: String, customRpcUrl: String? = null): HotUserRaw? {
        if (accountId.isBlank()) return null
        return try {
            val raw = callView(
                methodName = "get_user",
                argsJson = JSONObject().put("account_id", accountId),
                customRpcUrl = customRpcUrl,
                contractId = NearMoonMath.HOT_CONTRACT_ID,
            )
            if (raw.isNullOrBlank() || raw == "null") return null
            val o = JSONObject(raw)
            HotUserRaw(
                balanceRaw = o.optLong("balance", 0L),
                lastClaimNs = o.optLong("last_claim", 0L),
                firespace = o.optInt("firespace", 0),
                boost = o.optInt("boost", 10),
                storage = o.optInt("storage", 20),
            )
        } catch (ce: ContractException) {
            if (ce.message?.contains("does not exist", ignoreCase = true) == true) null else throw ce
        }
    }

    suspend fun fetchVaultStatus(
        accountId: String,
        protocol: String = WalletAccount.PROTOCOL_MOON,
        customRpcUrl: String? = null,
        nowMs: Long = System.currentTimeMillis(),
    ): VaultStatus {
        return if (protocol == WalletAccount.PROTOCOL_HOT) {
            val user = fetchHotUser(accountId, customRpcUrl)
            val assets = fetchHotAssets(customRpcUrl)
            NearMoonMath.computeHotVaultStatus(user, assets, nowMs)
        } else {
            val info = fetchAccountInfo(accountId, customRpcUrl)
            val levels = fetchVaultLevels(customRpcUrl)
            NearMoonMath.computeVaultStatus(info, levels, nowMs)
        }
    }

    suspend fun syncWallet(
        store: AppStore,
        wallet: WalletAccount,
        settings: AppSettings,
        nowMs: Long = System.currentTimeMillis(),
    ): WalletAccount =
        saveStatus(store, wallet, settings, fetchVaultStatus(wallet.accountId, wallet.protocol, settings.rpcUrl, nowMs), nowMs)

    /** Saves what the chain says about a wallet, along with a claim that it shows for the first time. */
    fun saveStatus(
        store: AppStore,
        wallet: WalletAccount,
        settings: AppSettings,
        status: VaultStatus,
        nowMs: Long = System.currentTimeMillis(),
    ): WalletAccount {
        val isNewClaim = status.initialized && wallet.lastHarvestedAtMs > 0L && status.lastHarvestedAtMs > wallet.lastHarvestedAtMs
        if (isNewClaim) {
            val delta = max(0.0, NearMoonMath.round8(status.balanceMoon - wallet.lastBalanceMoon))
            store.recordClaim(
                ClaimRecord(
                    id = UUID.randomUUID().toString(),
                    walletId = wallet.id,
                    accountId = wallet.accountId,
                    walletName = wallet.name,
                    protocol = wallet.protocol,
                    claimedMoon = delta,
                    balanceMoon = status.balanceMoon,
                    harvestedAtMs = status.lastHarvestedAtMs,
                    how = "rpc_sync",
                ),
            )
        }

        val updated = store.updateWallet(wallet.id) { cur ->
            if (status.initialized) {
                val nextSchedule = when {
                    !cur.autoClaimEnabled -> 0L
                    // A key that couldn't be imported yet is tried again soon, and not only when the next claim is due.
                    cur.authMode == WalletAccount.AUTH_KEY && !cur.keyShredded && cur.scheduledClaimAtMs > 0L -> cur.scheduledClaimAtMs
                    status.isReady && cur.scheduledClaimAtMs > nowMs -> cur.scheduledClaimAtMs
                    status.isReady -> cur.scheduledClaimAtMs.takeIf { it > 0L } ?: nowMs
                    cur.scheduledClaimAtMs > status.nextClaimAtMs -> cur.scheduledClaimAtMs
                    else -> Jitter.nextClaimWithJitter(
                        baseReadyAtMs = status.nextClaimAtMs,
                        minSec = settings.jitterMinSec,
                        maxSec = settings.jitterMaxSec,
                        capacityMs = status.capacityMs,
                        quietHoursEnabled = settings.quietHoursEnabled,
                        quietStartHour = settings.quietStartHour,
                        quietEndHour = settings.quietEndHour,
                    )
                }
                cur.copy(
                    initialized = true,
                    lastBalanceMoon = status.balanceMoon,
                    lastRatePerHour = status.productionPerHourMoon,
                    lastVaultLevel = status.vaultLevel,
                    lastLabLevel = status.labLevel,
                    lastCapacityMs = status.capacityMs,
                    lastHarvestedAtMs = status.lastHarvestedAtMs,
                    lastNextClaimAtMs = status.nextClaimAtMs,
                    scheduledClaimAtMs = nextSchedule,
                    lastCheckedAtMs = nowMs,
                    // The last check may have left a warning about this claim. If 24/7 is off, it says why, so that has to stay.
                    lastOutcome = if (isNewClaim && cur.autoClaimEnabled) "Claim confirmed on NEAR" else cur.lastOutcome,
                )
            } else {
                cur.copy(
                    initialized = false,
                    lastCheckedAtMs = nowMs,
                )
            }
        }
        return updated ?: wallet
    }

    private class ContractException(msg: String) : IllegalStateException(msg)

    companion object {
        private const val LEVELS_CACHE_TTL_MS = 3_600_000L
    }
}

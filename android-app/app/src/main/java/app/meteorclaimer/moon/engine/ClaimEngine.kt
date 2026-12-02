package app.meteorclaimer.moon.engine

import android.annotation.SuppressLint
import android.content.Context
import android.net.Uri
import android.net.http.SslError
import android.os.PowerManager
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import app.meteorclaimer.moon.core.AppSettings
import app.meteorclaimer.moon.core.AppStore
import app.meteorclaimer.moon.core.ClaimRecord
import app.meteorclaimer.moon.core.HotScreenParser
import app.meteorclaimer.moon.core.Jitter
import app.meteorclaimer.moon.core.MoonScreenParser
import app.meteorclaimer.moon.core.NearMoonMath
import app.meteorclaimer.moon.core.NearRpcClient
import app.meteorclaimer.moon.core.ParsedHotScreen
import app.meteorclaimer.moon.core.ParsedMoonScreen
import app.meteorclaimer.moon.core.SecurityAudit
import app.meteorclaimer.moon.core.VaultCrypto
import app.meteorclaimer.moon.core.VaultStatus
import app.meteorclaimer.moon.core.WalletAccount
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import java.lang.ref.WeakReference
import java.util.UUID
import kotlin.coroutines.resume
import kotlin.coroutines.suspendCoroutine
import kotlin.math.roundToLong

data class EngineCheckOutcome(
    val status: String, // "claimed" | "skipped_cooling" | "failed" | "blocked" | "needs_login"
    val claimedMoon: Double? = null,
    val message: String,
    val browserUsed: Boolean = false,
)

class ClaimEngine(
    private val appContext: Context,
    private val store: AppStore,
    private val crypto: VaultCrypto,
    private val rpc: NearRpcClient,
) {
    private val claimMutex = Mutex()

    /** True while a wallet check or claim holds the engine. In-app updates wait for it to finish. */
    fun isClaimInProgress(): Boolean = claimMutex.isLocked

    @Volatile
    private var hostContainerRef: WeakReference<FrameLayout>? = null

    fun attachHost(host: FrameLayout) {
        hostContainerRef = WeakReference(host)
    }

    fun detachHost(host: FrameLayout) {
        if (hostContainerRef?.get() === host) {
            hostContainerRef = null
        }
    }

    data class JsStepResult(
        val state: String,
        val url: String,
        val detectedAccountId: String?,
        val screenText: String,
        val detail: String,
    )

    suspend fun runDueWallets(
        forceAll: Boolean = false,
        onClaimSuccess: ((WalletAccount, Double?, Double?) -> Unit)? = null,
        onManualAttentionNeeded: ((WalletAccount, String) -> Unit)? = null,
    ): Int {
        val wallets = store.getWallets().filter { it.autoClaimEnabled }
        if (wallets.isEmpty()) return 0

        var claimsDone = 0
        var prevUsedBrowser = false

        for (w in wallets) {
            val fresh = store.getWallets().firstOrNull { it.id == w.id } ?: continue
            if (!fresh.autoClaimEnabled) continue
            if (!forceAll && fresh.scheduledClaimAtMs > 0L && System.currentTimeMillis() < fresh.scheduledClaimAtMs) {
                continue
            }
            if (prevUsedBrowser) {
                val gap = Jitter.staggerGapMs()
                store.appendLog("Scheduler", "Staggering next wallet by ${gap / 1000}s")
                delay(gap)
            }
            val outcome = runWalletCheck(
                walletId = fresh.id,
                force = forceAll,
                onClaimSuccess = onClaimSuccess,
                onManualAttentionNeeded = onManualAttentionNeeded,
            )
            prevUsedBrowser = outcome.browserUsed
            if (outcome.status == "claimed") claimsDone += 1
        }
        return claimsDone
    }

    suspend fun runWalletCheck(
        walletId: String,
        force: Boolean = false,
        provisionOnly: Boolean = false,
        onClaimSuccess: ((WalletAccount, Double?, Double?) -> Unit)? = null,
        onManualAttentionNeeded: ((WalletAccount, String) -> Unit)? = null,
    ): EngineCheckOutcome = claimMutex.withLock {
        val wallet = store.getWallets().firstOrNull { it.id == walletId }
            ?: return@withLock EngineCheckOutcome("failed", message = "Wallet not found")
        val settings = store.getSettings()
        val nowMs = System.currentTimeMillis()

        // Stage 1: Zero-WebView on-chain NEAR RPC pre-check
        var beforeRpc: VaultStatus? = null
        if (wallet.accountId.isNotBlank()) {
            try {
                beforeRpc = rpc.fetchVaultStatus(wallet.accountId, wallet.protocol, settings.rpcUrl, nowMs)
                rpc.syncWallet(store, wallet, settings, nowMs)
                if (!provisionOnly && !force && beforeRpc.initialized && !beforeRpc.isReady) {
                    val scheduled = Jitter.nextClaimWithJitter(
                        baseReadyAtMs = beforeRpc.nextClaimAtMs,
                        minSec = settings.jitterMinSec,
                        maxSec = settings.jitterMaxSec,
                        capacityMs = beforeRpc.capacityMs,
                        quietHoursEnabled = settings.quietHoursEnabled,
                        quietStartHour = settings.quietStartHour,
                        quietEndHour = settings.quietEndHour,
                    )
                    val offsetMin = ((scheduled - beforeRpc.nextClaimAtMs) / 60_000.0).roundToLong()
                    store.updateWallet(wallet.id) {
                        it.copy(scheduledClaimAtMs = scheduled, lastOutcome = "Vault ${beforeRpc.fillPercent.toInt()}% (+${offsetMin}m jitter)")
                    }
                    store.appendLog(wallet.name, "Vault ${beforeRpc.fillPercent}% full — skipped WebView (+${offsetMin}m jitter)")
                    return@withLock EngineCheckOutcome("skipped_cooling", message = "Vault filling (${beforeRpc.fillPercent}%)")
                }
            } catch (ex: Exception) {
                store.appendLog(wallet.name, "RPC pre-check failed (${ex.message}); continuing to WebView", "warn")
            }
        }

        if (wallet.authMode == WalletAccount.AUTH_NONE) {
            val msg = "Enable 24/7 with an encrypted key or Vault Browser login first"
            store.updateWallet(wallet.id) { it.copy(autoClaimEnabled = false, lastOutcome = msg) }
            return@withLock EngineCheckOutcome("needs_login", message = msg)
        }

        if (!SecurityAudit.isSafeForVaultCrypto(appContext)) {
            val msg = "Security block: debugger or untrusted APK signature detected"
            store.appendLog("Security", msg, "error")
            return@withLock EngineCheckOutcome("blocked", message = msg)
        }

        val aad = crypto.buildAad(wallet.id, wallet.accountId, wallet.protocol)
        val decryptedSecret = if (wallet.authMode == WalletAccount.AUTH_KEY && !wallet.keyShredded) {
            crypto.decrypt(wallet.encryptedSecret, aad)
                ?.let { NearMoonMath.normalizeSecretCredential(it, wallet.protocol) }
                ?.ifEmpty { null }
        } else {
            null
        }
        val password = wallet.encryptedPassword?.let { crypto.decrypt(it, aad) }
            ?: if (wallet.authMode == WalletAccount.AUTH_KEY) crypto.deriveWalletPassword(wallet.id) else null

        if (wallet.authMode == WalletAccount.AUTH_KEY && !wallet.keyShredded && decryptedSecret.isNullOrBlank()) {
            val msg = "Saved vault key could not be unlocked; re-enable 24/7"
            store.updateWallet(wallet.id) { it.copy(lastOutcome = msg) }
            store.appendLog(wallet.name, msg, "error")
            return@withLock EngineCheckOutcome("needs_login", message = msg)
        }

        if (!force && !provisionOnly) {
            delay(Jitter.naturalRandomMs(1800L, 6500L))
        }

        val protoLabel = if (wallet.protocol == WalletAccount.PROTOCOL_HOT) "HOT Wallet" else "Harvest Moon"
        store.appendLog(
            wallet.name,
            if (provisionOnly) "Sealing key into isolated on-device $protoLabel profile..." else "Starting on-device $protoLabel check...",
        )

        val pm = appContext.getSystemService(Context.POWER_SERVICE) as PowerManager
        val wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "MeteorClaimer:ClaimRun")
        wakeLock.setReferenceCounted(false)
        wakeLock.acquire(215_000L)

        var webView: WebView? = null
        try {
            val timeoutMs = if (wallet.protocol == WalletAccount.PROTOCOL_HOT) 205_000L else 165_000L
            return@withLock withTimeout(timeoutMs) {
                webView = createHeadlessWebView(wallet.id, wallet.protocol)
                val wv = webView!!
                if (wallet.protocol == WalletAccount.PROTOCOL_HOT) {
                    executeHotBrowserFlow(
                        wv = wv,
                        wallet = wallet,
                        settings = settings,
                        beforeRpc = beforeRpc,
                        secret = decryptedSecret,
                        force = force,
                        provisionOnly = provisionOnly,
                        onClaimSuccess = onClaimSuccess,
                        onManualAttentionNeeded = onManualAttentionNeeded,
                    )
                } else {
                    executeBrowserFlow(
                        wv = wv,
                        wallet = wallet,
                        settings = settings,
                        beforeRpc = beforeRpc,
                        password = password,
                        secret = decryptedSecret,
                        provisionOnly = provisionOnly,
                        onClaimSuccess = onClaimSuccess,
                        onManualAttentionNeeded = onManualAttentionNeeded,
                    )
                }
            }
        } catch (ex: Exception) {
            val safe = NearMoonMath.redactSecrets(ex.message ?: "Unknown WebView error")
            val retryAt = Jitter.retryAtWithJitter(10)
            store.updateWallet(wallet.id) { it.copy(scheduledClaimAtMs = retryAt, lastOutcome = "Error: ${safe.take(70)}") }
            store.appendLog(wallet.name, "Check error: ${safe.take(100)}", "error")
            EngineCheckOutcome("failed", message = safe, browserUsed = true)
        } finally {
            withContext(Dispatchers.Main) {
                try {
                    (webView?.parent as? ViewGroup)?.removeView(webView)
                    webView?.stopLoading()
                    webView?.loadUrl("about:blank")
                    webView?.clearHistory()
                    webView?.onPause()
                    webView?.destroy()
                } catch (_: Exception) {
                }
            }
            if (wakeLock.isHeld) {
                try {
                    wakeLock.release()
                } catch (_: Exception) {
                }
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private suspend fun createHeadlessWebView(walletId: String, protocol: String): WebView = withContext(Dispatchers.Main) {
        val host = hostContainerRef?.get()?.takeIf { it.isAttachedToWindow }
        val wvContext = host?.context ?: appContext
        val widthPx = 412
        val heightPx = 860

        WebView(wvContext).apply {
            WebViewProfileHelper.applyWalletProfile(this, walletId)
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                allowFileAccess = false
                allowContentAccess = false
                @Suppress("DEPRECATION")
                saveFormData = false
                javaScriptCanOpenWindowsAutomatically = false
                setSupportMultipleWindows(false)
                useWideViewPort = false
                loadWithOverviewMode = false
                cacheMode = WebSettings.LOAD_DEFAULT
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            }
            CookieManager.getInstance().setAcceptCookie(true)
            CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
            webChromeClient = object : WebChromeClient() {
                override fun onConsoleMessage(cm: ConsoleMessage): Boolean {
                    if (cm.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                        val safeMsg = NearMoonMath.redactSecrets(cm.message()).take(160)
                        Log.w("EclipseEngine", "[$protocol:${cm.lineNumber()}] $safeMsg")
                    }
                    return true
                }
            }
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    return !SecurityAudit.isAllowedVaultUrl(protocol, request?.url?.toString())
                }

                override fun onReceivedSslError(view: WebView?, handler: SslErrorHandler?, error: SslError?) {
                    handler?.cancel()
                }

                override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
                    Log.w("EclipseEngine", "Headless WebView render process gone (didCrash=${detail?.didCrash()})")
                    return true
                }
            }
            if (host != null) {
                host.addView(this, FrameLayout.LayoutParams(widthPx, heightPx))
            }
            measure(
                View.MeasureSpec.makeMeasureSpec(widthPx, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(heightPx, View.MeasureSpec.EXACTLY),
            )
            layout(0, 0, widthPx, heightPx)
            dispatchWindowVisibilityChanged(View.VISIBLE)
            onResume()
            resumeTimers()
        }
    }

    private suspend fun loadPage(wv: WebView, url: String) = withContext(Dispatchers.Main) {
        wv.loadUrl(url)
    }

    private suspend fun evalJs(wv: WebView, script: String): String = withContext(Dispatchers.Main) {
        suspendCoroutine { cont ->
            wv.evaluateJavascript(script) { raw ->
                val unquoted = try {
                    if (raw == null || raw == "null") "{}" else JSONObject("{\"v\":$raw}").getString("v")
                } catch (_: Exception) {
                    raw ?: "{}"
                }
                cont.resume(unquoted)
            }
        }
    }

    private fun JSONObject.optCleanString(key: String): String? {
        if (isNull(key)) return null
        val v = optString(key, "").trim()
        return if (v.isEmpty() || v.equals("null", ignoreCase = true)) null else v
    }

    private suspend fun stepDom(
        wv: WebView,
        password: String?,
        secret: String?,
        accountId: String,
        allowImport: Boolean,
    ): JsStepResult {
        val currentUrl = withContext(Dispatchers.Main) { wv.url }
        val urlAllowed = SecurityAudit.isAllowedMeteorUrl(currentUrl)
        val parsedUri = currentUrl?.let { runCatching { Uri.parse(it) }.getOrNull() }
        val onImportPath = urlAllowed && parsedUri?.path?.startsWith("/add_wallet") == true
        val safePassword = if (urlAllowed) password else null
        val safeSecret = if (urlAllowed && allowImport && onImportPath) secret else null

        val isSeed = NearMoonMath.isSeedPhrase(safeSecret)
        val script = MeteorAutomationJs.buildStepScript(
            password = safePassword,
            secret = safeSecret,
            accountId = accountId,
            isSeedPhrase = isSeed,
            allowImport = allowImport && urlAllowed,
        )
        val raw = evalJs(wv, script)
        return try {
            val o = JSONObject(raw)
            JsStepResult(
                state = o.optString("state", "loading"),
                url = o.optString("url", ""),
                detectedAccountId = o.optCleanString("detectedAccountId"),
                screenText = o.optString("screenText", ""),
                detail = o.optString("detail", ""),
            )
        } catch (_: Exception) {
            JsStepResult("loading", "", null, "", "")
        }
    }

    private suspend fun stepHotDom(
        wv: WebView,
        secret: String?,
        accountId: String,
        allowImport: Boolean,
        expectInitialized: Boolean = false,
        expectReady: Boolean = false,
    ): JsStepResult {
        val currentUrl = withContext(Dispatchers.Main) { wv.url }
        val urlAllowed = SecurityAudit.isAllowedHotUrl(currentUrl)
        val parsedUri = currentUrl?.let { runCatching { Uri.parse(it) }.getOrNull() }
        val onImportPath = urlAllowed && parsedUri?.path?.startsWith("/auth") == true
        val safeSecret = if (urlAllowed && allowImport && onImportPath) secret else null

        val script = HotAutomationJs.buildStepScript(
            secret = safeSecret,
            accountId = accountId,
            allowImport = allowImport && urlAllowed,
            expectInitialized = expectInitialized,
            expectReady = expectReady,
        )
        val raw = evalJs(wv, script)
        return try {
            val o = JSONObject(raw)
            JsStepResult(
                state = o.optString("state", "loading"),
                url = o.optString("url", ""),
                detectedAccountId = o.optCleanString("detectedAccountId"),
                screenText = o.optString("screenText", ""),
                detail = o.optString("detail", ""),
            )
        } catch (_: Exception) {
            JsStepResult("loading", "", null, "", "")
        }
    }

    private suspend fun executeHotBrowserFlow(
        wv: WebView,
        wallet: WalletAccount,
        settings: AppSettings,
        beforeRpc: VaultStatus?,
        secret: String?,
        force: Boolean,
        provisionOnly: Boolean,
        onClaimSuccess: ((WalletAccount, Double?, Double?) -> Unit)?,
        onManualAttentionNeeded: ((WalletAccount, String) -> Unit)?,
    ): EngineCheckOutcome {
        val allowImport = wallet.authMode == WalletAccount.AUTH_KEY && !wallet.keyShredded && !secret.isNullOrBlank()
        val startUrl = if (allowImport) NearMoonMath.HOT_IMPORT_KEY_URL else NearMoonMath.HOT_APP_URL
        loadPage(wv, startUrl)

        var currentWallet = wallet
        var redirectedToImport = startUrl == NearMoonMath.HOT_IMPORT_KEY_URL
        var importLoops = 0
        var beforeScreen: ParsedHotScreen? = null
        var readyStep: JsStepResult? = null
        var lastState = "loading"
        var lastLoggedState = ""
        var onHomeSinceMs = 0L
        var lastHotNavAtMs = 0L

        val expectInitialized = beforeRpc?.initialized == true
        val expectReady = beforeRpc?.isReady == true

        val fastStates = setOf(
            "loading", "wallet_booting", "import_loading", "clicked_import_existing", "secret_filled",
            "terms_accepted", "accepted_terms_modal", "find_clicked", "secret_wait", "switching_mpc_tab",
            "account_picked", "pick_account_wait", "import_finishing", "on_wallet_home",
            "wallet_loading_hot", "checked_news", "clicked_continue_hot",
        )
        val hotReadyStates = setOf(
            "wallet_loading_hot", "checked_news",
            "claim_ready", "claim_ready_partial", "claim_cooling", "claiming_wait",
        )
        val walletStates = hotReadyStates + "on_wallet_home"
        val silentStates = setOf("needs_setup", "blocked_origin")

        val navDeadline = System.currentTimeMillis() + 125_000L
        while (System.currentTimeMillis() < navDeadline) {
            delay(if (lastState in fastStates) Jitter.naturalRandomMs(750L, 1200L) else Jitter.naturalRandomMs(1250L, 2100L))
            val step = stepHotDom(
                wv = wv,
                secret = secret,
                accountId = currentWallet.accountId,
                allowImport = allowImport,
                expectInitialized = expectInitialized,
                expectReady = expectReady,
            )
            lastState = step.state

            if (step.state != "on_wallet_home") {
                onHomeSinceMs = 0L
            } else if (onHomeSinceMs == 0L) {
                onHomeSinceMs = System.currentTimeMillis()
            }

            if (step.state != lastLoggedState && step.state !in silentStates && step.detail.isNotBlank()) {
                lastLoggedState = step.state
                store.appendLog(currentWallet.name, step.detail)
                if (provisionOnly) {
                    store.updateWallet(currentWallet.id) { it.copy(lastOutcome = step.detail.take(80)) }
                }
            }

            if (step.state == "blocked_origin") {
                val url = step.url
                if (url.isEmpty() || url == "about:blank") continue
                if (!SecurityAudit.isAllowedHotUrl(url)) {
                    val msg = "Blocked unexpected redirect off tgapp.herewallet.app"
                    store.appendLog(currentWallet.name, msg, "error")
                    return EngineCheckOutcome("blocked", message = msg, browserUsed = true)
                }
                continue
            }

            if (step.state == "import_failed" || step.state == "import_wrong_account") {
                val msg = step.detail.ifBlank { "Could not import wallet into HOT Wallet" }
                wipeAndResetAuth(currentWallet, msg)
                store.appendLog(currentWallet.name, msg, "error")
                onManualAttentionNeeded?.invoke(currentWallet, msg)
                return EngineCheckOutcome("needs_login", message = msg, browserUsed = true)
            }

            if (step.state == "needs_setup") {
                if (allowImport && !redirectedToImport && importLoops < 2) {
                    redirectedToImport = true
                    importLoops += 1
                    store.appendLog(currentWallet.name, "Importing HOT wallet into isolated on-device WebView...")
                    loadPage(wv, NearMoonMath.HOT_IMPORT_KEY_URL)
                    delay(1200L)
                    continue
                }
                val msg = "Not signed in — tap Enable 24/7"
                wipeAndResetAuth(currentWallet, msg)
                store.appendLog(currentWallet.name, "HOT session not signed in — 24/7 disabled", "warn")
                onManualAttentionNeeded?.invoke(currentWallet, "Sign in via HOT Vault Browser to enable 24/7")
                return EngineCheckOutcome("needs_login", message = "HOT session not signed in — 24/7 disabled", browserUsed = true)
            }

            if (step.state in walletStates) {
                val detected = step.detectedAccountId
                if (detected != null && !detected.equals(currentWallet.accountId, ignoreCase = true)) {
                    val msg = "Key belongs to $detected, expected ${currentWallet.accountId}"
                    wipeAndResetAuth(currentWallet, msg)
                    store.appendLog(currentWallet.name, msg, "error")
                    onManualAttentionNeeded?.invoke(currentWallet, msg)
                    return EngineCheckOutcome("needs_login", message = msg, browserUsed = true)
                }

                val sessionCommitted = step.state in hotReadyStates ||
                    (step.state == "on_wallet_home" && onHomeSinceMs > 0L && System.currentTimeMillis() - onHomeSinceMs > 3000L)
                if (sessionCommitted) {
                    if (currentWallet.authMode == WalletAccount.AUTH_KEY && !currentWallet.keyShredded) {
                        delay(800L)
                        withContext(Dispatchers.Main) {
                            CookieManager.getInstance().flush()
                        }
                        currentWallet = shredKeyIfImported(currentWallet)
                    }

                    if (provisionOnly && beforeRpc?.isReady != true) {
                        val baseReady = beforeRpc?.takeIf { it.initialized && it.nextClaimAtMs > System.currentTimeMillis() }?.nextClaimAtMs
                            ?: Jitter.retryAtWithJitter(15)
                        val nextAt = Jitter.nextClaimWithJitter(
                            baseReadyAtMs = baseReady,
                            minSec = settings.jitterMinSec,
                            maxSec = settings.jitterMaxSec,
                            capacityMs = beforeRpc?.capacityMs,
                            quietHoursEnabled = settings.quietHoursEnabled,
                            quietStartHour = settings.quietStartHour,
                            quietEndHour = settings.quietEndHour,
                        )
                        store.updateWallet(currentWallet.id) {
                            it.copy(scheduledClaimAtMs = nextAt, lastOutcome = "HOT key verified & shredded · 24/7 armed")
                        }
                        ClaimScheduler.scheduleNextAlarm(appContext, store)
                        return EngineCheckOutcome("skipped_cooling", message = "HOT key verified & shredded · 24/7 armed", browserUsed = true)
                    }
                }
            }

            if (step.state == "on_wallet_home") {
                val nowNav = System.currentTimeMillis()
                if (onHomeSinceMs > 0L && nowNav - onHomeSinceMs > 28_000L && nowNav - lastHotNavAtMs > 28_000L) {
                    lastHotNavAtMs = nowNav
                    loadPage(wv, NearMoonMath.HOT_APP_URL)
                }
                delay(900L)
                continue
            }

            if (step.state == "wallet_booting" || step.state == "accepted_terms_modal" || step.state == "checked_news" || step.state == "wallet_loading_hot" || step.state == "import_loading") {
                continue
            }

            if (step.state == "claim_ready" || (step.state == "claim_ready_partial" && (force || beforeRpc?.isReady == true))) {
                beforeScreen = HotScreenParser.parseHotScreen(step.screenText)
                readyStep = step
                break
            }

            if (step.state == "claim_cooling" || step.state == "claim_ready_partial") {
                val screen = HotScreenParser.parseHotScreen(step.screenText)
                val baseReady = beforeRpc?.takeIf { it.initialized && it.nextClaimAtMs > System.currentTimeMillis() }?.nextClaimAtMs
                    ?: screen.minutesToFill?.let { System.currentTimeMillis() + it * 60_000L }
                    ?: Jitter.retryAtWithJitter(15)
                val nextAt = Jitter.nextClaimWithJitter(
                    baseReadyAtMs = baseReady,
                    minSec = settings.jitterMinSec,
                    maxSec = settings.jitterMaxSec,
                    capacityMs = beforeRpc?.capacityMs,
                    quietHoursEnabled = settings.quietHoursEnabled,
                    quietStartHour = settings.quietStartHour,
                    quietEndHour = settings.quietEndHour,
                )
                store.updateWallet(currentWallet.id) { it.copy(scheduledClaimAtMs = nextAt, lastOutcome = "HOT storage filling") }
                store.appendLog(currentWallet.name, "HOT storage still filling; scheduled next jittered check")
                return EngineCheckOutcome("skipped_cooling", message = "HOT storage filling", browserUsed = true)
            }
        }

        if (readyStep == null) {
            val msg = "Timed out loading HOT Storage ($lastState)"
            store.updateWallet(currentWallet.id) { it.copy(scheduledClaimAtMs = Jitter.retryAtWithJitter(10), lastOutcome = msg) }
            store.appendLog(currentWallet.name, msg, "warn")
            return EngineCheckOutcome("failed", message = msg, browserUsed = true)
        }

        // Human pause before tapping Claim HOT
        delay(Jitter.naturalRandomMs(1400L, 4100L))
        val clickJson = evalJs(wv, HotAutomationJs.buildClickClaimScript())
        val clicked = try { JSONObject(clickJson).optBoolean("clicked", false) } catch (_: Exception) { false }
        if (!clicked) {
            val msg = "Could not click Claim HOT button"
            store.updateWallet(currentWallet.id) { it.copy(scheduledClaimAtMs = Jitter.retryAtWithJitter(10), lastOutcome = msg) }
            store.appendLog(currentWallet.name, msg, "warn")
            return EngineCheckOutcome("failed", message = msg, browserUsed = true)
        }

        store.appendLog(currentWallet.name, "Claim HOT tapped — handling fee modal & on-chain settlement...")

        // Settle NeedGas ("Continue with HOT"), queue wait, and game.hot.tg RPC advancement
        var afterRpc: VaultStatus? = null
        var lastScreenText = ""
        val settleDeadline = System.currentTimeMillis() + 65_000L
        while (System.currentTimeMillis() < settleDeadline) {
            delay(Jitter.naturalRandomMs(2100L, 4000L))
            val step = stepHotDom(wv, secret = null, accountId = currentWallet.accountId, allowImport = false)
            lastScreenText = step.screenText
            if (step.state == "clicked_continue_hot") {
                store.appendLog(currentWallet.name, "Confirmed HOT gas fee popup (Continue with HOT)")
                continue
            }

            if (currentWallet.accountId.isNotBlank()) {
                afterRpc = runCatching {
                    rpc.fetchVaultStatus(currentWallet.accountId, WalletAccount.PROTOCOL_HOT, settings.rpcUrl)
                }.getOrNull()
                if (beforeRpc?.initialized == true && afterRpc?.initialized == true && afterRpc.lastHarvestedAtMs > beforeRpc.lastHarvestedAtMs) {
                    break
                }
            }

            val curParsed = HotScreenParser.parseHotScreen(lastScreenText)
            if (curParsed.readable && !curParsed.queued && !curParsed.filled && curParsed.minutesToFill != null) {
                val prevMins = beforeScreen?.minutesToFill
                if (beforeScreen?.filled == true || (prevMins != null && curParsed.minutesToFill >= prevMins + 5)) {
                    break
                }
            }
        }

        if (currentWallet.accountId.isNotBlank() && (afterRpc == null || (beforeRpc != null && afterRpc.lastHarvestedAtMs == beforeRpc.lastHarvestedAtMs))) {
            afterRpc = runCatching {
                rpc.fetchVaultStatus(currentWallet.accountId, WalletAccount.PROTOCOL_HOT, settings.rpcUrl)
            }.getOrNull() ?: afterRpc
        }

        val afterScreen = HotScreenParser.parseHotScreen(lastScreenText)
        val verdict = HotScreenParser.judgeClaim(beforeScreen, afterScreen, beforeRpc, afterRpc)
        val capMs = afterRpc?.capacityMs ?: beforeRpc?.capacityMs

        return when (verdict.state) {
            "verified" -> {
                val baseReady = verdict.nextClaimAtMs ?: System.currentTimeMillis() + (capMs ?: 7_200_000L)
                val nextAt = Jitter.nextClaimWithJitter(
                    baseReadyAtMs = baseReady,
                    minSec = settings.jitterMinSec,
                    maxSec = settings.jitterMaxSec,
                    capacityMs = capMs,
                    quietHoursEnabled = settings.quietHoursEnabled,
                    quietStartHour = settings.quietStartHour,
                    quietEndHour = settings.quietEndHour,
                )
                val gainStr = verdict.claimed?.let { "+${String.format("%.4f", it)} HOT" } ?: "Claimed HOT"
                val latestWallet = store.updateWallet(currentWallet.id) { cur ->
                    cur.copy(
                        initialized = true,
                        lastBalanceMoon = afterRpc?.balanceMoon ?: verdict.balance ?: cur.lastBalanceMoon,
                        lastHarvestedAtMs = afterRpc?.lastHarvestedAtMs ?: System.currentTimeMillis(),
                        lastNextClaimAtMs = afterRpc?.nextClaimAtMs ?: baseReady,
                        lastCapacityMs = afterRpc?.capacityMs ?: cur.lastCapacityMs,
                        scheduledClaimAtMs = nextAt,
                        lastCheckedAtMs = System.currentTimeMillis(),
                        lastOutcome = "$gainStr verified (${verdict.how})",
                    )
                } ?: currentWallet
                store.recordClaim(
                    ClaimRecord(
                        id = UUID.randomUUID().toString(),
                        walletId = currentWallet.id,
                        accountId = currentWallet.accountId,
                        walletName = currentWallet.name,
                        protocol = WalletAccount.PROTOCOL_HOT,
                        claimedMoon = verdict.claimed,
                        balanceMoon = verdict.balance ?: afterRpc?.balanceMoon,
                        harvestedAtMs = afterRpc?.lastHarvestedAtMs ?: System.currentTimeMillis(),
                        how = verdict.how ?: "webview",
                    ),
                )
                store.appendLog(currentWallet.name, "HOT claim verified: $gainStr (${verdict.how})", "success")
                onClaimSuccess?.invoke(latestWallet, verdict.claimed, verdict.balance ?: afterRpc?.balanceMoon)
                EngineCheckOutcome("claimed", verdict.claimed, gainStr, browserUsed = true)
            }

            "pending" -> {
                val retryAt = Jitter.retryAtWithJitter(6)
                val reason = verdict.reason ?: "HOT claim queued — rechecking shortly"
                store.updateWallet(currentWallet.id) { it.copy(scheduledClaimAtMs = retryAt, lastOutcome = reason) }
                store.appendLog(currentWallet.name, reason, "info")
                EngineCheckOutcome("skipped_cooling", message = reason, browserUsed = true)
            }

            "failed" -> {
                val retryAt = Jitter.retryAtWithJitter(10)
                val reason = verdict.reason ?: "HOT storage state unchanged"
                store.updateWallet(currentWallet.id) { it.copy(scheduledClaimAtMs = retryAt, lastOutcome = reason) }
                store.appendLog(currentWallet.name, "HOT claim failed: $reason", "warn")
                EngineCheckOutcome("failed", message = reason, browserUsed = true)
            }

            else -> {
                val nextAt = Jitter.retryAtWithJitter(15)
                val reason = verdict.reason ?: "Unverified HOT screen state"
                store.updateWallet(currentWallet.id) { it.copy(scheduledClaimAtMs = nextAt, lastOutcome = reason) }
                store.appendLog(currentWallet.name, "HOT claim uncertain: $reason", "info")
                EngineCheckOutcome("failed", message = reason, browserUsed = true)
            }
        }
    }

    private suspend fun wipeAndResetAuth(wallet: WalletAccount, reason: String) {
        withContext(Dispatchers.Main) {
            WebViewProfileHelper.deleteWalletProfile(wallet.id)
        }
        store.updateWallet(wallet.id) { cur ->
            cur.copy(
                autoClaimEnabled = false,
                authMode = WalletAccount.AUTH_NONE,
                encryptedSecret = null,
                encryptedPassword = null,
                keyShredded = false,
                scheduledClaimAtMs = 0L,
                lastOutcome = reason,
            )
        }
        ClaimScheduler.scheduleNextAlarm(appContext, store)
    }

    private fun shredKeyIfImported(wallet: WalletAccount): WalletAccount {
        val latest = store.getWallets().firstOrNull { it.id == wallet.id } ?: wallet
        if (latest.authMode == WalletAccount.AUTH_KEY && (!latest.keyShredded || !latest.encryptedSecret.isNullOrEmpty())) {
            val updated = store.updateWallet(wallet.id) { cur ->
                cur.copy(
                    encryptedSecret = null,
                    keyShredded = true,
                    lastOutcome = "Key sealed & raw ciphertext shredded",
                )
            }
            store.appendLog(latest.name, "Key imported into isolated vault & raw key ciphertext shredded", "success")
            return updated ?: latest
        }
        return latest
    }

    private suspend fun executeBrowserFlow(
        wv: WebView,
        wallet: WalletAccount,
        settings: AppSettings,
        beforeRpc: VaultStatus?,
        password: String?,
        secret: String?,
        provisionOnly: Boolean,
        onClaimSuccess: ((WalletAccount, Double?, Double?) -> Unit)?,
        onManualAttentionNeeded: ((WalletAccount, String) -> Unit)?,
    ): EngineCheckOutcome {
        val allowImport = wallet.authMode == WalletAccount.AUTH_KEY && !wallet.keyShredded && !secret.isNullOrBlank()
        val startUrl = if (allowImport) NearMoonMath.METEOR_IMPORT_URL else NearMoonMath.METEOR_HARVEST_URL
        loadPage(wv, startUrl)

        var currentWallet = wallet
        var redirectedToImport = startUrl == NearMoonMath.METEOR_IMPORT_URL
        var importLoops = 0
        var beforeScreen: ParsedMoonScreen? = null
        var readyStep: JsStepResult? = null
        var lastState = "loading"
        var lastLoggedState = ""
        var onHomeSinceMs = 0L
        var lastHarvestNavAtMs = 0L

        val fastStates = setOf(
            "loading", "import_loading", "clicked_import_existing", "password_filled",
            "password_submitted", "method_selecting", "method_chosen", "secret_filled",
            "find_clicked", "secret_wait", "account_picked", "pick_account_wait",
            "import_finishing", "on_wallet_home", "wallet_loading_moon",
        )
        val walletStates = setOf(
            "on_wallet_home", "wallet_loading_moon", "harvest_ready", "harvest_cooling", "needs_init",
        )
        val silentStates = setOf("needs_setup", "blocked_origin")

        val navDeadline = System.currentTimeMillis() + 105_000L
        while (System.currentTimeMillis() < navDeadline) {
            delay(if (lastState in fastStates) Jitter.naturalRandomMs(750L, 1150L) else Jitter.naturalRandomMs(1200L, 2100L))
            val step = stepDom(wv, password, secret, currentWallet.accountId, allowImport)
            lastState = step.state

            if (step.state != "on_wallet_home") {
                onHomeSinceMs = 0L
            } else if (onHomeSinceMs == 0L) {
                onHomeSinceMs = System.currentTimeMillis()
            }

            if (step.state != lastLoggedState && step.state !in silentStates && step.detail.isNotBlank()) {
                lastLoggedState = step.state
                store.appendLog(currentWallet.name, step.detail)
                if (provisionOnly) {
                    store.updateWallet(currentWallet.id) { it.copy(lastOutcome = step.detail.take(80)) }
                }
            }

            if (step.state == "blocked_origin") {
                val url = step.url
                if (url.isEmpty() || url == "about:blank") continue
                if (!SecurityAudit.isAllowedMeteorUrl(url)) {
                    val msg = "Blocked unexpected redirect off wallet.meteorwallet.app"
                    store.appendLog(currentWallet.name, msg, "error")
                    return EngineCheckOutcome("blocked", message = msg, browserUsed = true)
                }
                continue
            }

            if (step.state == "blocked_waf") {
                val msg = "Meteor blocked this network IP; open Vault Browser or switch Wi-Fi/mobile data"
                store.updateWallet(currentWallet.id) { it.copy(scheduledClaimAtMs = Jitter.retryAtWithJitter(20), lastOutcome = msg) }
                store.appendLog(currentWallet.name, msg, "warn")
                onManualAttentionNeeded?.invoke(currentWallet, msg)
                return EngineCheckOutcome("blocked", message = msg, browserUsed = true)
            }

            if (step.state == "import_failed" || step.state == "import_wrong_account" || step.state == "unlock_rejected") {
                val msg = step.detail.ifBlank { "Could not import wallet into Meteor" }
                wipeAndResetAuth(currentWallet, msg)
                store.appendLog(currentWallet.name, msg, "error")
                onManualAttentionNeeded?.invoke(currentWallet, msg)
                return EngineCheckOutcome("needs_login", message = msg, browserUsed = true)
            }

            if (step.state == "needs_setup") {
                if (allowImport && !redirectedToImport && importLoops < 2) {
                    redirectedToImport = true
                    importLoops += 1
                    store.appendLog(currentWallet.name, "Importing wallet into isolated on-device WebView...")
                    loadPage(wv, NearMoonMath.METEOR_IMPORT_URL)
                    delay(1200L)
                    continue
                }
                val msg = "Not signed in — tap Enable 24/7"
                wipeAndResetAuth(currentWallet, msg)
                store.appendLog(currentWallet.name, "Session not signed in — 24/7 disabled", "warn")
                onManualAttentionNeeded?.invoke(currentWallet, "Sign in via Vault Browser to enable 24/7")
                return EngineCheckOutcome("needs_login", message = "Session not signed in — 24/7 disabled", browserUsed = true)
            }

            if (step.state == "unlock_needed_no_password") {
                val msg = "Session locked — unlock in Vault Browser"
                wipeAndResetAuth(currentWallet, msg)
                store.appendLog(currentWallet.name, msg, "warn")
                onManualAttentionNeeded?.invoke(currentWallet, msg)
                return EngineCheckOutcome("needs_login", message = msg, browserUsed = true)
            }

            // Account-mismatch defense + import-once key shredding whenever on a /wallet route
            if (step.state in walletStates) {
                val detected = step.detectedAccountId
                if (detected != null && !detected.equals(currentWallet.accountId, ignoreCase = true)) {
                    val msg = "Key belongs to $detected, expected ${currentWallet.accountId}"
                    wipeAndResetAuth(currentWallet, msg)
                    store.appendLog(currentWallet.name, msg, "error")
                    onManualAttentionNeeded?.invoke(currentWallet, msg)
                    return EngineCheckOutcome("needs_login", message = msg, browserUsed = true)
                }

                if (detected != null) {
                    if (currentWallet.authMode == WalletAccount.AUTH_KEY && !currentWallet.keyShredded) {
                        delay(700L)
                        withContext(Dispatchers.Main) {
                            CookieManager.getInstance().flush()
                        }
                        currentWallet = shredKeyIfImported(currentWallet)
                    }

                    if (provisionOnly && beforeRpc?.isReady != true) {
                        val baseReady = beforeRpc?.takeIf { it.initialized && it.nextClaimAtMs > System.currentTimeMillis() }?.nextClaimAtMs
                            ?: Jitter.retryAtWithJitter(15)
                        val nextAt = Jitter.nextClaimWithJitter(
                            baseReadyAtMs = baseReady,
                            minSec = settings.jitterMinSec,
                            maxSec = settings.jitterMaxSec,
                            capacityMs = beforeRpc?.capacityMs,
                            quietHoursEnabled = settings.quietHoursEnabled,
                            quietStartHour = settings.quietStartHour,
                            quietEndHour = settings.quietEndHour,
                        )
                        store.updateWallet(currentWallet.id) {
                            it.copy(scheduledClaimAtMs = nextAt, lastOutcome = "Key verified & shredded · 24/7 armed")
                        }
                        ClaimScheduler.scheduleNextAlarm(appContext, store)
                        return EngineCheckOutcome("skipped_cooling", message = "Key verified & shredded · 24/7 armed", browserUsed = true)
                    }
                }
            }

            if (step.state == "on_wallet_home") {
                val nowNav = System.currentTimeMillis()
                if (onHomeSinceMs > 0L && nowNav - onHomeSinceMs > 22_000L && nowNav - lastHarvestNavAtMs > 22_000L) {
                    lastHarvestNavAtMs = nowNav
                    loadPage(wv, NearMoonMath.METEOR_HARVEST_URL)
                }
                delay(900L)
                continue
            }

            if (step.state == "import_loading" || step.state == "wallet_loading_moon") {
                continue
            }

            if (step.state == "needs_init") {
                val msg = "Harvest Moon not initialized for this wallet yet"
                store.updateWallet(currentWallet.id) { it.copy(scheduledClaimAtMs = Jitter.retryAtWithJitter(60), lastOutcome = msg) }
                store.appendLog(currentWallet.name, msg, "warn")
                return EngineCheckOutcome("failed", message = msg, browserUsed = true)
            }

            if (step.state == "harvest_ready") {
                beforeScreen = MoonScreenParser.parseMoonScreen(step.screenText)
                readyStep = step
                break
            }

            if (step.state == "harvest_cooling") {
                val screen = MoonScreenParser.parseMoonScreen(step.screenText)
                val baseReady = beforeRpc?.takeIf { it.initialized && it.nextClaimAtMs > System.currentTimeMillis() }?.nextClaimAtMs
                    ?: screen.nextHarvestSeconds?.let { System.currentTimeMillis() + it * 1000L }
                    ?: Jitter.retryAtWithJitter(15)
                val nextAt = Jitter.nextClaimWithJitter(
                    baseReadyAtMs = baseReady,
                    minSec = settings.jitterMinSec,
                    maxSec = settings.jitterMaxSec,
                    capacityMs = beforeRpc?.capacityMs,
                    quietHoursEnabled = settings.quietHoursEnabled,
                    quietStartHour = settings.quietStartHour,
                    quietEndHour = settings.quietEndHour,
                )
                store.updateWallet(currentWallet.id) { it.copy(scheduledClaimAtMs = nextAt, lastOutcome = "Vault still cooling") }
                store.appendLog(currentWallet.name, "Harvest button cooling; scheduled next jittered check")
                return EngineCheckOutcome("skipped_cooling", message = "Vault cooling", browserUsed = true)
            }
        }

        if (readyStep == null) {
            val msg = "Timed out loading Harvest Moon ($lastState)"
            store.updateWallet(currentWallet.id) { it.copy(scheduledClaimAtMs = Jitter.retryAtWithJitter(10), lastOutcome = msg) }
            store.appendLog(currentWallet.name, msg, "warn")
            return EngineCheckOutcome("failed", message = msg, browserUsed = true)
        }

        // Human pause before tapping Harvest
        delay(Jitter.naturalRandomMs(1400L, 4100L))
        val clickJson = evalJs(wv, MeteorAutomationJs.buildClickHarvestScript())
        val clicked = try { JSONObject(clickJson).optBoolean("clicked", false) } catch (_: Exception) { false }
        if (!clicked) {
            val msg = "Could not click Harvest button"
            store.updateWallet(currentWallet.id) { it.copy(scheduledClaimAtMs = Jitter.retryAtWithJitter(10), lastOutcome = msg) }
            store.appendLog(currentWallet.name, msg, "warn")
            return EngineCheckOutcome("failed", message = msg, browserUsed = true)
        }

        store.appendLog(currentWallet.name, "Harvest tapped — settling reward modal & on-chain state...")

        // Settle modals + verify on-chain RPC timestamp advancement
        var afterRpc: VaultStatus? = null
        var lastScreenText = ""
        val settleDeadline = System.currentTimeMillis() + 45_000L
        while (System.currentTimeMillis() < settleDeadline) {
            delay(Jitter.naturalRandomMs(1900L, 3800L))
            val step = stepDom(wv, password, secret, currentWallet.accountId, allowImport = false)
            lastScreenText = step.screenText

            if (currentWallet.accountId.isNotBlank()) {
                afterRpc = runCatching {
                    rpc.fetchVaultStatus(currentWallet.accountId, WalletAccount.PROTOCOL_MOON, settings.rpcUrl)
                }.getOrNull()
                if (beforeRpc?.initialized == true && afterRpc?.initialized == true && afterRpc.lastHarvestedAtMs > beforeRpc.lastHarvestedAtMs) {
                    delay(1200L)
                    stepDom(wv, password, secret, currentWallet.accountId, allowImport = false)
                    break
                }
            }

            val curParsed = MoonScreenParser.parseMoonScreen(lastScreenText)
            if (curParsed.modalState == null && curParsed.nextHarvestSeconds != null) {
                break
            }
        }

        if (currentWallet.accountId.isNotBlank() && (afterRpc == null || (beforeRpc != null && afterRpc.lastHarvestedAtMs == beforeRpc.lastHarvestedAtMs))) {
            afterRpc = runCatching {
                rpc.fetchVaultStatus(currentWallet.accountId, WalletAccount.PROTOCOL_MOON, settings.rpcUrl)
            }.getOrNull() ?: afterRpc
        }

        val afterScreen = MoonScreenParser.parseMoonScreen(lastScreenText)
        val verdict = MoonScreenParser.judgeClaim(beforeScreen, afterScreen, beforeRpc, afterRpc)
        val capMs = afterRpc?.capacityMs ?: beforeRpc?.capacityMs

        return when (verdict.state) {
            "verified" -> {
                val baseReady = verdict.nextClaimAtMs ?: System.currentTimeMillis() + (capMs ?: 7_200_000L)
                val nextAt = Jitter.nextClaimWithJitter(
                    baseReadyAtMs = baseReady,
                    minSec = settings.jitterMinSec,
                    maxSec = settings.jitterMaxSec,
                    capacityMs = capMs,
                    quietHoursEnabled = settings.quietHoursEnabled,
                    quietStartHour = settings.quietStartHour,
                    quietEndHour = settings.quietEndHour,
                )
                val gainStr = verdict.claimed?.let { "+${String.format("%.4f", it)} MOON" } ?: "Claimed"
                val latestWallet = store.updateWallet(currentWallet.id) { cur ->
                    cur.copy(
                        initialized = true,
                        lastBalanceMoon = afterRpc?.balanceMoon ?: verdict.balance ?: cur.lastBalanceMoon,
                        lastHarvestedAtMs = afterRpc?.lastHarvestedAtMs ?: System.currentTimeMillis(),
                        lastNextClaimAtMs = afterRpc?.nextClaimAtMs ?: baseReady,
                        lastCapacityMs = afterRpc?.capacityMs ?: cur.lastCapacityMs,
                        scheduledClaimAtMs = nextAt,
                        lastCheckedAtMs = System.currentTimeMillis(),
                        lastOutcome = "$gainStr verified (${verdict.how})",
                    )
                } ?: currentWallet
                store.recordClaim(
                    ClaimRecord(
                        id = UUID.randomUUID().toString(),
                        walletId = currentWallet.id,
                        accountId = currentWallet.accountId,
                        walletName = currentWallet.name,
                        claimedMoon = verdict.claimed,
                        balanceMoon = verdict.balance ?: afterRpc?.balanceMoon,
                        harvestedAtMs = afterRpc?.lastHarvestedAtMs ?: System.currentTimeMillis(),
                        how = verdict.how ?: "webview",
                    ),
                )
                store.appendLog(currentWallet.name, "Harvest verified: $gainStr (${verdict.how})", "success")
                onClaimSuccess?.invoke(latestWallet, verdict.claimed, verdict.balance ?: afterRpc?.balanceMoon)
                EngineCheckOutcome("claimed", verdict.claimed, gainStr, browserUsed = true)
            }

            "failed" -> {
                val retryAt = Jitter.retryAtWithJitter(10)
                val reason = verdict.reason ?: "Harvest state unchanged"
                store.updateWallet(currentWallet.id) { it.copy(scheduledClaimAtMs = retryAt, lastOutcome = reason) }
                store.appendLog(currentWallet.name, "Claim failed: $reason", "warn")
                EngineCheckOutcome("failed", message = reason, browserUsed = true)
            }

            else -> {
                val nextAt = Jitter.retryAtWithJitter(15)
                val reason = verdict.reason ?: "Unverified screen state"
                store.updateWallet(currentWallet.id) { it.copy(scheduledClaimAtMs = nextAt, lastOutcome = reason) }
                store.appendLog(currentWallet.name, "Claim uncertain: $reason", "info")
                EngineCheckOutcome("failed", message = reason, browserUsed = true)
            }
        }
    }
}

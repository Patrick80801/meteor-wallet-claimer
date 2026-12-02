package app.meteorclaimer.moon.ui

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlarmManager
import android.app.KeyguardManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.util.Log
import android.util.TypedValue
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.descendants
import app.meteorclaimer.moon.R
import app.meteorclaimer.moon.core.NearMoonMath
import app.meteorclaimer.moon.core.SecurityAudit
import app.meteorclaimer.moon.core.ServiceLocator
import app.meteorclaimer.moon.core.WalletAccount
import app.meteorclaimer.moon.engine.ClaimForegroundService
import app.meteorclaimer.moon.engine.ClaimScheduler
import app.meteorclaimer.moon.engine.HotAutomationJs
import app.meteorclaimer.moon.engine.MeteorAutomationJs
import app.meteorclaimer.moon.engine.WebViewProfileHelper
import app.meteorclaimer.moon.update.AppUpdater
import app.meteorclaimer.moon.update.UpdateHost
import kotlin.math.roundToInt
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicBoolean

class MainActivity : ComponentActivity(), UpdateHost {
    private lateinit var engineWebViewHost: FrameLayout
    private lateinit var uiWebViewContainer: FrameLayout
    private lateinit var bootSplash: View
    private lateinit var overlayContainer: LinearLayout
    private lateinit var overlayTopBar: LinearLayout
    private lateinit var vbTitle: TextView
    private lateinit var vbSubtitle: TextView
    private lateinit var vbReloadBtn: Button
    private lateinit var vbHarvestBtn: Button
    private lateinit var vbDoneBtn: Button
    private lateinit var vbProgress: ProgressBar
    private lateinit var vaultWebViewContainer: FrameLayout
    private lateinit var lockShieldOverlay: LinearLayout
    private lateinit var lockUnlockBtn: Button
    private lateinit var bridge: AndroidBridge

    private var uiWebView: WebView? = null
    private var vaultWebView: WebView? = null

    private var activeBrowserWalletId: String? = null
    private var enableSessionOnClose: Boolean = false
    private var lastTopDp: Float = 0f
    private var lastBottomDp: Float = 0f

    private var backgroundedAtMs: Long = 0L
    private var isVaultLocked: Boolean = false
    private var suppressNextBackgroundLock: Boolean = false
    private var pendingCredSuccess: (() -> Unit)? = null
    private var pendingCredError: ((String) -> Unit)? = null

    private val sessionPollHandler = Handler(Looper.getMainLooper())
    private val sessionPollRunnable = object : Runnable {
        override fun run() {
            if (overlayContainer.visibility == View.VISIBLE && vaultWebView != null) {
                pollVaultSessionOnce()
                sessionPollHandler.postDelayed(this, SESSION_POLL_MS)
            }
        }
    }

    private val ioScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val statePushScheduled = AtomicBoolean(false)
    private val storeListener = { pushStateToUi() }
    private val updateListener: () -> Unit = { pushStateToUi() }

    /** Set when a notification asks for the update sheet; opened once the UI page has loaded. */
    private var pendingOpenUpdateSheet = false
    private var uiPageReady = false

    /** Last "covered by a native overlay" state sent to the page; null until the page has heard it. */
    private var uiCoveredSent: Boolean? = null

    /** Every native label with its sp size, to re-apply when the font or display size changes. */
    private var nativeLabels: List<Pair<TextView, Float>> = emptyList()

    private val notifLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        pushStateToUi()
    }

    private val credentialLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val okCb = pendingCredSuccess
        val errCb = pendingCredError
        pendingCredSuccess = null
        pendingCredError = null
        if (result.resultCode == Activity.RESULT_OK) {
            okCb?.invoke()
        } else {
            errCb?.invoke("Authentication canceled")
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            // boot_splash draws the identical 160dp disc, so drop the system splash without its fade-out dip.
            splashScreen.setOnExitAnimationListener { view -> view.remove() }
        }
        // Enforce FLAG_SECURE before inflating views; async settings check refines if explicitly disabled
        applyScreenShield(true)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.decorView.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
        setContentView(R.layout.activity_main)
        nativeLabels = findViewById<ViewGroup>(R.id.root_container).descendants
            .filterIsInstance<TextView>().map { it to spSizeOf(it) }.toList()

        ServiceLocator.init(applicationContext)
        ClaimForegroundService.ensureChannels(applicationContext) // includes the "App updates" channel

        engineWebViewHost = findViewById(R.id.engine_webview_host)
        ServiceLocator.engine.attachHost(engineWebViewHost)
        uiWebViewContainer = findViewById(R.id.ui_webview_container)
        bootSplash = findViewById(R.id.boot_splash)
        overlayContainer = findViewById(R.id.vault_browser_overlay)
        overlayTopBar = findViewById(R.id.vault_browser_topbar)
        vbTitle = findViewById(R.id.vb_title)
        vbSubtitle = findViewById(R.id.vb_subtitle)
        vbReloadBtn = findViewById(R.id.vb_reload_btn)
        vbHarvestBtn = findViewById(R.id.vb_harvest_btn)
        vbDoneBtn = findViewById(R.id.vb_done_btn)
        vbProgress = findViewById(R.id.vb_progress)
        vaultWebViewContainer = findViewById(R.id.vault_webview_container)
        lockShieldOverlay = findViewById(R.id.lock_shield_overlay)
        lockUnlockBtn = findViewById(R.id.lock_unlock_btn)

        bridge = AndroidBridge(this, ::pushStateToUi)
        setupVaultBrowserControls()
        setupLockOverlayControls()
        setupInsets()
        setupBackNavigation()

        ServiceLocator.store.addListener(storeListener)
        AppUpdater.addListener(updateListener)
        handleUpdateIntent(intent)

        // Defer WebView creation until after Frame #1 renders so startup cannot block or timeout
        uiWebViewContainer.post { ensureUiWebView() }

        // Pre-warm RAM caches & hardware checks off main thread so subsequent taps take < 1 ms
        ioScope.launch {
            val settings = ServiceLocator.store.getSettings()
            val wallets = ServiceLocator.store.getWallets()
            ServiceLocator.store.getClaims()
            ServiceLocator.store.getLogs()
            ServiceLocator.crypto.getHardwareLevel()
            SecurityAudit.isApkSignatureValid(applicationContext)
            SecurityAudit.isRootIndicatorPresent()

            val hasAutoWallets = wallets.any { it.autoClaimEnabled }

            runOnUiThread {
                applyScreenShield(settings.screenShieldEnabled)
                if (settings.biometricLockEnabled && DeviceAuthHelper.isDeviceSecure(this@MainActivity) && hasAutoWallets) {
                    showLockOverlay(triggerAuth = true)
                }
            }

            if (settings.watcherEnabled && hasAutoWallets) {
                runCatching {
                    ClaimForegroundService.start(applicationContext, ClaimForegroundService.ACTION_START)
                }
            }
            bridge.resumePendingProvisioningIfNeeded()
        }
    }

    fun applyScreenShield(enabled: Boolean) {
        runOnUiThread {
            if (enabled) {
                window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
            } else {
                window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
            }
        }
    }

    fun markSystemPromptLaunched() {
        suppressNextBackgroundLock = true
    }

    @Suppress("DEPRECATION")
    fun launchConfirmDeviceCredential(
        title: String,
        subtitle: String,
        onSuccess: () -> Unit,
        onError: (String) -> Unit,
    ) {
        val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        val intent = km?.createConfirmDeviceCredentialIntent(title, subtitle)
        if (intent == null) {
            onError("Device PIN/pattern is not configured")
            return
        }
        pendingCredSuccess = onSuccess
        pendingCredError = onError
        markSystemPromptLaunched()
        runCatching {
            credentialLauncher.launch(intent)
        }.onFailure {
            pendingCredSuccess = null
            pendingCredError = null
            onError("Could not launch lock verification")
        }
    }

    private fun setupLockOverlayControls() {
        lockUnlockBtn.setOnClickListener {
            triggerUnlockPrompt()
        }
    }

    private fun showLockOverlay(triggerAuth: Boolean) {
        if (!DeviceAuthHelper.isDeviceSecure(this)) return
        isVaultLocked = true
        lockShieldOverlay.visibility = View.VISIBLE
        syncUiCovered()
        if (triggerAuth) {
            triggerUnlockPrompt()
        }
    }

    fun lockVaultManually() {
        runOnUiThread {
            if (!DeviceAuthHelper.isDeviceSecure(this)) {
                notifyUiToast("Set a device PIN or biometric in Android Settings first", isError = true)
                return@runOnUiThread
            }
            showLockOverlay(triggerAuth = true)
        }
    }

    private fun triggerUnlockPrompt() {
        DeviceAuthHelper.authenticate(
            activity = this,
            title = "Unlock Eclipse Vault",
            subtitle = "Verify identity to view vaults and settings",
            onSuccess = {
                isVaultLocked = false
                lockShieldOverlay.visibility = View.GONE
                syncUiCovered()
                pushStateToUi()
            },
            onError = {
                // Keep lock overlay visible until user unlocks cleanly
            },
        )
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun ensureUiWebView() {
        if (isFinishing || isDestroyed || uiWebView != null) return

        val wv = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            setBackgroundColor(0xFF05060B.toInt())
            filterTouchesWhenObscured = true
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false
            // The UI draws its own pull-to-refresh; native glow/stretch would fight it.
            overScrollMode = View.OVER_SCROLL_NEVER
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = false
                allowContentAccess = false
                @Suppress("DEPRECATION")
                saveFormData = false
                javaScriptCanOpenWindowsAutomatically = false
                setSupportMultipleWindows(false)
                useWideViewPort = true
                loadWithOverviewMode = true
                safeBrowsingEnabled = false
                // Follow Android's font size. Set explicitly so onConfigurationChanged can update it.
                textZoom = textZoomFor(resources.configuration)
                // WebView raises sizes under 8px before it zooms them, which breaks the caps in styles.css.
                minimumFontSize = 1
            }
            addJavascriptInterface(bridge, "AndroidBridge")
            webChromeClient = object : WebChromeClient() {
                override fun onConsoleMessage(cm: ConsoleMessage): Boolean {
                    Log.i("MeteorUI", "[JS:${cm.lineNumber()}] ${cm.message()}")
                    return super.onConsoleMessage(cm)
                }
            }
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val u = request?.url
                    return !(u?.scheme == "https" && u.host == "appassets.local")
                }

                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                    val uri = request.url
                    if (uri.scheme == "https" && uri.host == "appassets.local") {
                        val rawPath = uri.path.orEmpty().removePrefix("/")
                        val cleanRelPath = if (rawPath == "ui" || rawPath == "ui/") {
                            "index.html"
                        } else {
                            rawPath.removePrefix("ui/")
                        }
                        if (cleanRelPath.isEmpty() || cleanRelPath.contains("..") || cleanRelPath.contains("\\")) {
                            return WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", emptyMap(), "".byteInputStream())
                        }
                        val mime = when {
                            cleanRelPath.endsWith(".html") -> "text/html"
                            cleanRelPath.endsWith(".css") -> "text/css"
                            cleanRelPath.endsWith(".js") -> "application/javascript"
                            cleanRelPath.endsWith(".svg") -> "image/svg+xml"
                            cleanRelPath.endsWith(".woff2") -> "font/woff2"
                            cleanRelPath.endsWith(".woff") -> "font/woff"
                            cleanRelPath.endsWith(".png") -> "image/png"
                            cleanRelPath.endsWith(".txt") -> "text/plain"
                            else -> "application/octet-stream"
                        }
                        return try {
                            WebResourceResponse(mime, "UTF-8", assets.open("ui/$cleanRelPath"))
                        } catch (_: Exception) {
                            WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", emptyMap(), "".byteInputStream())
                        }
                    }
                    return null
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    Log.i("MeteorUI", "UI ready: $url")
                    uiPageReady = true
                    pushTextZoomToUi()
                    pushInsetsToUi()
                    pushStateToUi()
                    openUpdateSheetIfRequested()
                    syncUiCovered(force = true)
                    if (bootSplash.visibility == View.VISIBLE) {
                        bootSplash.animate()
                            .alpha(0f)
                            .setDuration(160)
                            .withEndAction { bootSplash.visibility = View.GONE }
                            .start()
                    }
                }

                override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
                    Log.w("MeteorUI", "UI WebView render process gone (didCrash=${detail?.didCrash()}); recovering")
                    destroyUiWebView()
                    uiWebViewContainer.post { ensureUiWebView() }
                    return true
                }
            }
        }

        uiWebView = wv
        uiWebViewContainer.removeAllViews()
        uiWebViewContainer.addView(wv)
        wv.loadUrl("https://appassets.local/ui/index.html")
    }

    private fun destroyUiWebView() {
        val current = uiWebView ?: return
        uiWebView = null
        uiPageReady = false
        uiCoveredSent = null
        uiWebViewContainer.removeView(current)
        runCatching {
            current.stopLoading()
            current.destroy()
        }
    }

    private fun setupVaultBrowserControls() {
        vbReloadBtn.setOnClickListener {
            performHaptic("light")
            vaultWebView?.reload()
        }

        vbHarvestBtn.setOnClickListener {
            performHaptic("light")
            val wid = activeBrowserWalletId
            val w = wid?.let { id -> ServiceLocator.store.getWallets().firstOrNull { it.id == id } }
            val script = if (w?.protocol == WalletAccount.PROTOCOL_HOT) {
                HotAutomationJs.buildClickClaimScript()
            } else {
                MeteorAutomationJs.buildClickHarvestScript()
            }
            vaultWebView?.evaluateJavascript(script, null)
        }

        vbDoneBtn.setOnClickListener {
            performHaptic("medium")
            saveSessionAndCloseOverlay()
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createVaultWebView(wallet: WalletAccount): WebView {
        val wv = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            setBackgroundColor(0xFF070A10.toInt())
            filterTouchesWhenObscured = true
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
                useWideViewPort = true
                loadWithOverviewMode = false
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            }
        }
        WebViewProfileHelper.applyWalletProfile(wv, wallet.id)
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true)

        val protoName = if (wallet.protocol == WalletAccount.PROTOCOL_HOT) "HOT Wallet" else "Meteor"
        wv.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                vbProgress.progress = newProgress
                vbProgress.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
            }
        }
        wv.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val url = request?.url?.toString()
                if (!SecurityAudit.isAllowedVaultUrl(wallet.protocol, url)) {
                    vbSubtitle.text = "Blocked link outside $protoName"
                    vbSubtitle.setTextColor(0xFFFB7185.toInt())
                    return true
                }
                return false
            }

            override fun onReceivedSslError(view: WebView?, handler: SslErrorHandler?, error: SslError?) {
                handler?.cancel()
                if (SecurityAudit.isAllowedVaultUrl(wallet.protocol, error?.url)) {
                    vbSubtitle.text = "Blocked untrusted TLS certificate"
                    vbSubtitle.setTextColor(0xFFFB7185.toInt())
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                pollVaultSessionOnce()
            }

            override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
                Log.w("MeteorUI", "Vault Browser render process gone; closing overlay")
                closeVaultBrowserOverlay()
                return true
            }
        }
        return wv
    }

    private fun setupInsets() {
        val root = findViewById<View>(R.id.root_container)
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val statusTopPx = insets.getInsets(WindowInsetsCompat.Type.statusBars()).top
            val navBottomPx = insets.getInsets(WindowInsetsCompat.Type.navigationBars() or WindowInsetsCompat.Type.ime()).bottom
            val density = resources.displayMetrics.density.coerceAtLeast(1f)
            lastTopDp = statusTopPx / density
            lastBottomDp = navBottomPx / density

            overlayTopBar.setPadding(
                overlayTopBar.paddingLeft,
                statusTopPx + (10 * density).toInt(),
                overlayTopBar.paddingRight,
                (10 * density).toInt(),
            )
            uiWebView?.post {
                uiWebView?.evaluateJavascript(
                    "window.__setAndroidInsets && window.__setAndroidInsets($lastTopDp, $lastBottomDp);",
                    null,
                )
            }
            insets
        }
    }

    private fun pushInsetsToUi() {
        val wv = uiWebView ?: return
        val density = resources.displayMetrics.density.coerceAtLeast(1f)
        val rootInsets = ViewCompat.getRootWindowInsets(findViewById(R.id.root_container))
        val topDp = if (rootInsets != null) rootInsets.getInsets(WindowInsetsCompat.Type.statusBars()).top / density else lastTopDp
        val bottomDp = if (rootInsets != null) rootInsets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom / density else lastBottomDp
        wv.evaluateJavascript("window.__setAndroidInsets && window.__setAndroidInsets($topDp, $bottomDp);", null)
    }

    /**
     * Called whenever a native overlay (the lock screen or the wallet sign-in browser) opens or closes.
     * While one covers the page, the page stops its timers and animations. Sends the page only changes
     * unless [force] is set.
     */
    private fun syncUiCovered(force: Boolean = false) {
        val locked = lockShieldOverlay.visibility == View.VISIBLE
        val covered = locked || overlayContainer.visibility == View.VISIBLE
        // Screen readers still read views that are only drawn over, such as the wallets behind the lock.
        hideFromScreenReaders(uiWebViewContainer, covered)
        hideFromScreenReaders(overlayContainer, locked)
        val wv = uiWebView ?: return
        if (!uiPageReady) return
        if (!force && covered == uiCoveredSent) return
        uiCoveredSent = covered
        wv.evaluateJavascript("window.__setUiCovered && window.__setUiCovered($covered);", null)
    }

    private fun hideFromScreenReaders(view: View, hide: Boolean) {
        view.importantForAccessibility =
            if (hide) View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS else View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
    }

    private fun textZoomFor(config: Configuration): Int = (config.fontScale * 100f).roundToInt().coerceIn(50, 300)

    /** The page caps its top bar, dial and dock text by this, since those have no room to grow. */
    private fun pushTextZoomToUi() {
        val wv = uiWebView ?: return
        if (!uiPageReady) return
        wv.evaluateJavascript("window.__setTextZoom && window.__setTextZoom(${wv.settings.textZoom / 100.0});", null)
    }

    private fun spSizeOf(label: TextView): Float {
        val metrics = resources.displayMetrics
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            // Android 14+ scales large text less, so dividing by one factor doesn't give the sp back.
            return TypedValue.deriveDimension(TypedValue.COMPLEX_UNIT_SP, label.textSize, metrics)
        }
        @Suppress("DEPRECATION")
        return label.textSize / metrics.scaledDensity
    }

    private fun setupBackNavigation() {
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (lockShieldOverlay.visibility == View.VISIBLE) {
                        // The unlock prompt handles its own back press. Back on the lock screen itself
                        // leaves the app, as on any other first screen; Unlock stays one tap away.
                        moveTaskToBack(true)
                        return
                    }
                    if (overlayContainer.visibility == View.VISIBLE) {
                        val vwv = vaultWebView
                        if (vwv != null && vwv.canGoBack()) {
                            vwv.goBack()
                        } else {
                            saveSessionAndCloseOverlay()
                        }
                    } else {
                        val wv = uiWebView
                        if (wv != null) {
                            wv.evaluateJavascript("(window.__closeAnyOpenSheet && window.__closeAnyOpenSheet()) ? '1' : '0'") { res ->
                                if (res != "\"1\"") {
                                    isEnabled = false
                                    onBackPressedDispatcher.onBackPressed()
                                    isEnabled = true
                                }
                            }
                        } else {
                            isEnabled = false
                            onBackPressedDispatcher.onBackPressed()
                            isEnabled = true
                        }
                    }
                }
            },
        )
    }

    private data class VerifiedSessionInfo(
        val loggedIn: Boolean,
        val accountId: String?,
        val allAccounts: Set<String>,
    )

    private fun parseSessionResult(raw: String?): VerifiedSessionInfo {
        return try {
            val json = if (raw == null || raw == "null") "{}" else JSONObject("{\"v\":$raw}").getString("v")
            val obj = JSONObject(json)
            val loggedIn = obj.optBoolean("loggedIn", false)
            val rawAccount = if (obj.isNull("accountId")) "" else obj.optString("accountId", "").trim().lowercase()
            val accountId = if (rawAccount.isEmpty() || rawAccount == "null") null else rawAccount
            val arr = obj.optJSONArray("allAccounts")
            val set = buildSet {
                if (arr != null) {
                    for (i in 0 until arr.length()) {
                        if (arr.isNull(i)) continue
                        val s = arr.optString(i, "").trim().lowercase()
                        if (s.isNotEmpty() && s != "null") add(s)
                    }
                }
            }
            VerifiedSessionInfo(loggedIn = loggedIn, accountId = accountId, allAccounts = set)
        } catch (_: Exception) {
            VerifiedSessionInfo(loggedIn = false, accountId = null, allAccounts = emptySet())
        }
    }

    private fun isSessionMatchingWallet(wallet: WalletAccount, res: VerifiedSessionInfo): Boolean {
        if (!res.loggedIn) return false
        val expected = wallet.accountId.lowercase()
        if (res.accountId == expected || res.allAccounts.contains(expected)) return true
        // HOT Wallet stores encrypted session immediately before account-prefixed cache keys appear
        return wallet.protocol == WalletAccount.PROTOCOL_HOT && res.accountId == null && res.allAccounts.isEmpty()
    }

    private fun verifyScriptFor(wallet: WalletAccount): String =
        if (wallet.protocol == WalletAccount.PROTOCOL_HOT) {
            HotAutomationJs.buildVerifySessionScript()
        } else {
            MeteorAutomationJs.buildVerifySessionScript()
        }

    private fun pollVaultSessionOnce() {
        val wv = vaultWebView ?: return
        val wid = activeBrowserWalletId ?: return
        val wallet = ServiceLocator.store.getWallets().firstOrNull { it.id == wid } ?: return
        val expected = wallet.accountId.lowercase()

        wv.evaluateJavascript(verifyScriptFor(wallet)) { raw ->
            if (activeBrowserWalletId != wid || vaultWebView == null) return@evaluateJavascript
            val res = parseSessionResult(raw)
            val matching = isSessionMatchingWallet(wallet, res)
            when {
                matching -> {
                    vbSubtitle.text = "✓ Signed in · $expected"
                    vbSubtitle.setTextColor(0xFF34D399.toInt())
                    vbHarvestBtn.text = if (wallet.protocol == WalletAccount.PROTOCOL_HOT) "Claim HOT" else "Harvest"
                    vbHarvestBtn.visibility = View.VISIBLE
                    vbDoneBtn.text = "Save 24/7 & Close"
                    vbDoneBtn.setBackgroundResource(R.drawable.bg_pill_pearl)
                    vbDoneBtn.setTextColor(0xFF07090D.toInt())
                }
                res.loggedIn -> {
                    vbSubtitle.text = "⚠ Signed into ${res.accountId ?: "other"} (need $expected)"
                    vbSubtitle.setTextColor(0xFFFBBF24.toInt())
                    vbHarvestBtn.visibility = View.GONE
                    vbDoneBtn.text = "Cancel"
                    vbDoneBtn.setBackgroundResource(R.drawable.bg_pill_glass)
                    vbDoneBtn.setTextColor(0xFFF6F8FC.toInt())
                }
                else -> {
                    vbSubtitle.text = "Sign in to $expected to enable 24/7"
                    vbSubtitle.setTextColor(0xFF8FA2BE.toInt())
                    vbHarvestBtn.visibility = View.GONE
                    vbDoneBtn.text = "Cancel"
                    vbDoneBtn.setBackgroundResource(R.drawable.bg_pill_glass)
                    vbDoneBtn.setTextColor(0xFFF6F8FC.toInt())
                }
            }
        }
    }

    fun openVaultBrowserOverlay(wallet: WalletAccount, enableOnSave: Boolean) {
        closeVaultBrowserOverlay()
        activeBrowserWalletId = wallet.id
        enableSessionOnClose = enableOnSave
        vbTitle.text = "${wallet.name} · ${wallet.tokenSymbol}"
        vbSubtitle.text = "Sign in to ${wallet.accountId} to enable 24/7"
        vbSubtitle.setTextColor(0xFF8FA2BE.toInt())
        vbHarvestBtn.text = if (wallet.protocol == WalletAccount.PROTOCOL_HOT) "Claim HOT" else "Harvest"
        vbHarvestBtn.visibility = View.GONE
        vbDoneBtn.text = "Cancel"
        vbDoneBtn.setBackgroundResource(R.drawable.bg_pill_glass)
        vbDoneBtn.setTextColor(0xFFF6F8FC.toInt())
        vbProgress.progress = 0
        vbProgress.visibility = View.VISIBLE

        val wv = createVaultWebView(wallet)
        vaultWebView = wv
        vaultWebViewContainer.removeAllViews()
        vaultWebViewContainer.addView(wv)
        overlayContainer.alpha = 0f
        overlayContainer.translationY = 48f
        overlayContainer.visibility = View.VISIBLE
        overlayContainer.animate().alpha(1f).translationY(0f).setDuration(200).start()
        syncUiCovered()

        val isHot = wallet.protocol == WalletAccount.PROTOCOL_HOT
        val url = if (enableOnSave && wallet.authMode == WalletAccount.AUTH_NONE) {
            if (isHot) NearMoonMath.HOT_IMPORT_URL else NearMoonMath.METEOR_IMPORT_URL
        } else {
            if (isHot) NearMoonMath.HOT_APP_URL else NearMoonMath.METEOR_HARVEST_URL
        }
        wv.loadUrl(url)
        sessionPollHandler.removeCallbacks(sessionPollRunnable)
        sessionPollHandler.postDelayed(sessionPollRunnable, SESSION_POLL_MS)
    }

    private fun saveSessionAndCloseOverlay() {
        sessionPollHandler.removeCallbacks(sessionPollRunnable)
        val walletId = activeBrowserWalletId
        val wv = vaultWebView
        val wasEnablingSession = enableSessionOnClose
        if (walletId == null || wv == null) {
            closeVaultBrowserOverlay()
            return
        }

        val currentWallet = ServiceLocator.store.getWallets().firstOrNull { it.id == walletId }
        val verifyScript = currentWallet?.let { verifyScriptFor(it) } ?: MeteorAutomationJs.buildVerifySessionScript()

        wv.evaluateJavascript(verifyScript) { raw ->
            val res = parseSessionResult(raw)
            val store = ServiceLocator.store
            val w = store.getWallets().firstOrNull { it.id == walletId }
            var toastMsg: String? = null
            var toastErr = false

            if (w != null) {
                val matching = isSessionMatchingWallet(w, res)
                val protoLabel = if (w.protocol == WalletAccount.PROTOCOL_HOT) "HOT Wallet" else "Meteor"
                when {
                    matching && (wasEnablingSession || w.authMode == WalletAccount.AUTH_NONE) -> {
                        store.updateWallet(walletId) { cur ->
                            cur.copy(
                                autoClaimEnabled = true,
                                authMode = WalletAccount.AUTH_SESSION,
                                encryptedSecret = null,
                                encryptedPassword = null,
                                keyShredded = false,
                                lastOutcome = "Interactive $protoLabel session verified",
                            )
                        }
                        val s = store.getSettings()
                        if (!s.watcherEnabled) store.saveSettings(s.copy(watcherEnabled = true))
                        ClaimScheduler.scheduleNextAlarm(applicationContext, store)
                        runCatching { ClaimForegroundService.start(applicationContext, ClaimForegroundService.ACTION_START) }
                        store.appendLog(w.name, "Enabled 24/7 after verifying signed-in $protoLabel session", "success")
                        toastMsg = "Saved ${w.name} 24/7 session"
                    }
                    res.loggedIn && !matching -> {
                        val msg = "Signed into ${res.accountId ?: "another account"} instead of ${w.accountId} — 24/7 not enabled"
                        if (w.authMode == WalletAccount.AUTH_NONE) {
                            WebViewProfileHelper.deleteWalletProfile(walletId)
                        }
                        store.appendLog(w.name, msg, "warn")
                        toastMsg = msg
                        toastErr = true
                    }
                    !res.loggedIn && w.authMode == WalletAccount.AUTH_NONE -> {
                        // Wipe any partial or empty localStorage profile so unauthenticated tabs stay clean
                        WebViewProfileHelper.deleteWalletProfile(walletId)
                        store.updateWallet(walletId) { cur ->
                            cur.copy(
                                autoClaimEnabled = false,
                                authMode = WalletAccount.AUTH_NONE,
                                encryptedSecret = null,
                                encryptedPassword = null,
                                keyShredded = false,
                            )
                        }
                        if (wasEnablingSession) {
                            toastMsg = "Sign-in not completed — 24/7 remains off"
                        }
                    }
                }
            }

            closeVaultBrowserOverlay()
            pushStateToUi()
            toastMsg?.let { msg ->
                notifyUiToast(msg, isError = toastErr)
            }
        }
    }

    private fun closeVaultBrowserOverlay() {
        sessionPollHandler.removeCallbacks(sessionPollRunnable)
        activeBrowserWalletId = null
        enableSessionOnClose = false
        overlayContainer.visibility = View.GONE
        syncUiCovered()
        vbProgress.visibility = View.GONE
        val vwv = vaultWebView ?: return
        vaultWebView = null
        vaultWebViewContainer.removeView(vwv)
        runCatching {
            vwv.stopLoading()
            vwv.destroy()
        }
    }

    private fun pushStateToUi() {
        if (!::bridge.isInitialized) return
        if (!statePushScheduled.compareAndSet(false, true)) return
        ioScope.launch {
            delay(16L)
            statePushScheduled.set(false)
            val json = runCatching { bridge.buildStateJson() }.getOrNull() ?: return@launch
            runOnUiThread {
                val wv = uiWebView ?: return@runOnUiThread
                wv.evaluateJavascript("window.__onNativeStateUpdated && window.__onNativeStateUpdated($json);", null)
            }
        }
    }

    fun notifyUiToast(message: String, isError: Boolean) {
        runOnUiThread {
            val wv = uiWebView
            if (wv != null && overlayContainer.visibility != View.VISIBLE) {
                wv.evaluateJavascript(
                    "window.__showNativeToast && window.__showNativeToast(${JSONObject.quote(message)}, $isError);",
                    null,
                )
            } else {
                Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
            }
        }
    }

    fun scrubClipboardIfSensitive(force: Boolean = false) {
        runCatching {
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            val clipText = cm.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.text?.toString()
            val shouldScrub = force || (!clipText.isNullOrBlank() && NearMoonMath.isValidSecretCredential(clipText))
            if (shouldScrub) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    cm.clearPrimaryClip()
                }
                cm.setPrimaryClip(ClipData.newPlainText("", ""))
            }
        }
    }

    @SuppressLint("BatteryLife")
    fun requestBatteryOptimizationExemption() {
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        if (!pm.isIgnoringBatteryOptimizations(packageName)) {
            markSystemPromptLaunched()
            runCatching {
                startActivity(
                    Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                        data = Uri.parse("package:$packageName")
                    },
                )
            }
        }
    }

    fun requestPostNotificationsPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            markSystemPromptLaunched()
            notifLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    fun requestExactAlarmsPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val am = getSystemService(Context.ALARM_SERVICE) as AlarmManager
            if (!am.canScheduleExactAlarms()) {
                markSystemPromptLaunched()
                runCatching {
                    startActivity(
                        Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM).apply {
                            data = Uri.parse("package:$packageName")
                        },
                    )
                }
            }
        }
    }

    fun openDeviceSecuritySettings() {
        markSystemPromptLaunched()
        runCatching {
            startActivity(Intent(Settings.ACTION_SECURITY_SETTINGS))
        }
    }

    // ───────────── In-app updates (UpdateHost) ─────────────

    override fun launchSystemScreen(intent: Intent) {
        runOnUiThread {
            markSystemPromptLaunched()
            runCatching { startActivity(intent) }.onFailure {
                suppressNextBackgroundLock = false
                notifyUiToast("Couldn't open that screen on this device", isError = true)
            }
        }
    }

    override fun showUpdateToast(message: String, isError: Boolean) = notifyUiToast(message, isError)

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleUpdateIntent(intent)
    }

    /** A tap on the "update available" notification opens the update sheet. */
    private fun handleUpdateIntent(intent: Intent?) {
        if (intent?.getBooleanExtra(AppUpdater.EXTRA_OPEN_UPDATE, false) != true) return
        intent.removeExtra(AppUpdater.EXTRA_OPEN_UPDATE)
        pendingOpenUpdateSheet = true
        openUpdateSheetIfRequested()
    }

    private fun openUpdateSheetIfRequested() {
        if (!pendingOpenUpdateSheet || !uiPageReady) return
        val wv = uiWebView ?: return
        pendingOpenUpdateSheet = false
        wv.evaluateJavascript("window.__openUpdateSheet && window.__openUpdateSheet();", null)
    }

    fun copyText(text: String) {
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        cm.setPrimaryClip(ClipData.newPlainText("NEAR Account", text))
    }

    fun readClipboardPlainText(): String {
        return runCatching {
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.primaryClip
                ?.takeIf { it.itemCount > 0 }
                ?.getItemAt(0)
                ?.coerceToText(this)
                ?.toString()
                ?.trim()
                ?.take(512)
                .orEmpty()
        }.getOrDefault("")
    }

    fun performHaptic(style: String) {
        val code = when (style) {
            "medium" -> HapticFeedbackConstants.CONTEXT_CLICK
            else -> HapticFeedbackConstants.CLOCK_TICK
        }
        (uiWebView ?: window.decorView).performHapticFeedback(code)
    }

    /**
     * Font size, display size, locale and fold/resize changes are handled here instead of restarting
     * the activity (see configChanges in the manifest), so the page keeps its tab, open sheet and typed
     * input, and a wallet sign-in isn't cut off.
     */
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        // WebViews and labels take the font scale only once, when they're created.
        val zoom = textZoomFor(newConfig)
        uiWebView?.settings?.textZoom = zoom
        vaultWebView?.settings?.textZoom = zoom
        pushTextZoomToUi()
        nativeLabels.forEach { (label, sp) -> label.textSize = sp }
        // The page gets its insets in dp, which change with the display size.
        ViewCompat.requestApplyInsets(findViewById(R.id.root_container))
    }

    override fun onResume() {
        super.onResume()
        uiWebView?.onResume()
        // onPause stops the sign-in overlay's status poll; restart it if the overlay is still open.
        if (overlayContainer.visibility == View.VISIBLE && vaultWebView != null) {
            sessionPollHandler.removeCallbacks(sessionPollRunnable)
            sessionPollHandler.post(sessionPollRunnable)
        }
        scrubClipboardIfSensitive(force = false)

        if (suppressNextBackgroundLock) {
            suppressNextBackgroundLock = false
        } else if (
            !isVaultLocked &&
            ServiceLocator.store.getSettings().biometricLockEnabled &&
            backgroundedAtMs > 0L &&
            System.currentTimeMillis() - backgroundedAtMs >= LOCK_GRACE_MS &&
            DeviceAuthHelper.isDeviceSecure(this)
        ) {
            showLockOverlay(triggerAuth = true)
        }
        backgroundedAtMs = 0L
        AppUpdater.attachHost(this)
        AppUpdater.onHostResumed(this)
        pushStateToUi()
    }

    override fun onPause() {
        AppUpdater.detachHost(this)
        backgroundedAtMs = System.currentTimeMillis()
        sessionPollHandler.removeCallbacks(sessionPollRunnable)
        uiWebView?.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        ioScope.cancel()
        ServiceLocator.store.removeListener(storeListener)
        AppUpdater.removeListener(updateListener)
        AppUpdater.detachHost(this)
        ServiceLocator.engine.detachHost(engineWebViewHost)
        closeVaultBrowserOverlay()
        destroyUiWebView()
        super.onDestroy()
    }

    companion object {
        private const val SESSION_POLL_MS = 1200L
        private const val LOCK_GRACE_MS = 15_000L
    }
}

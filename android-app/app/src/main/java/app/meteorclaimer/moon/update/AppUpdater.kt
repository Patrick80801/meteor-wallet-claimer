package app.meteorclaimer.moon.update

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.PendingIntentCompat
import androidx.core.content.pm.PackageInfoCompat
import app.meteorclaimer.moon.BuildConfig
import app.meteorclaimer.moon.R
import app.meteorclaimer.moon.core.ServiceLocator
import app.meteorclaimer.moon.engine.ClaimEngine
import app.meteorclaimer.moon.ui.MainActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.lang.ref.WeakReference
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean

/** What the updater needs from the visible screen. MainActivity provides it while it is resumed. */
interface UpdateHost {
    /** Opens an Android screen (Settings, the installer's confirm dialog, a browser) over Eclipse. */
    fun launchSystemScreen(intent: Intent)
    fun showUpdateToast(message: String, isError: Boolean)
}

private class UpdateException(message: String) : Exception(message)

/**
 * In-app updates from the project's GitHub releases.
 *
 *  check   GET /repos/{UPDATE_REPO}/releases (ETag-cached) and keep the newest stable release with an APK.
 *  update  download over HTTPS while hashing → SHA-256 must equal GitHub's digest → the APK's package
 *          name, version code and signing certificate must match the installed app → wait for any
 *          running claim → PackageInstaller session. Android 12+ may install it without another dialog;
 *          otherwise Android shows its own confirm screen. The new version reports back via BootReceiver.
 *
 * Nothing from the network is executed or rendered as HTML: the WebView only receives plain JSON.
 */
object AppUpdater {
    private const val TAG = "EclipseUpdate"

    const val ACTION_INSTALL_STATUS = "app.meteorclaimer.moon.action.UPDATE_INSTALL_STATUS"
    const val EXTRA_OPEN_UPDATE = "app.meteorclaimer.moon.extra.OPEN_UPDATE"
    const val CHANNEL_UPDATES = "eclipse_updates"
    private const val NOTIF_UPDATE_ID = 3001

    private const val FOREGROUND_INTERVAL_MS = 4 * 60 * 60_000L
    private const val BACKGROUND_INTERVAL_MS = 12 * 60 * 60_000L
    private const val MANUAL_MIN_INTERVAL_MS = 8_000L
    private const val MAX_FEED_BYTES = 2 * 1024 * 1024
    private const val MAX_APK_BYTES = 150L * 1024 * 1024
    /** How long "installing" may go without any word from PackageInstaller before the user can retry. */
    private const val INSTALL_STALL_MS = 3 * 60_000L

    private const val PREFS = "eclipse_updates"
    private const val KEY_LAST_CHECK = "last_check_ms"
    private const val KEY_ETAG = "feed_etag"
    private const val KEY_LATEST = "latest_release"
    private const val KEY_NOTIFIED = "notified_version"
    private const val KEY_DISMISSED = "dismissed_version"
    private const val KEY_INSTALLING = "installing_version"
    private const val KEY_INSTALLING_FROM = "installing_from"
    private const val KEY_JUST_UPDATED_FROM = "just_updated_from"

    enum class Reason { MANUAL, FOREGROUND, BACKGROUND }

    // UI statuses: idle · checking · needs_permission · downloading · verifying · waiting · installing · confirming · error
    @Volatile private var phase = "idle"
    @Volatile private var progress = 0f
    @Volatile private var errorMessage = ""
    @Volatile private var checking = false
    @Volatile private var manualCheckWaiting = false
    @Volatile private var awaitingPermission = false
    @Volatile private var pendingConfirm: Intent? = null
    @Volatile private var stallWatch: Job? = null
    @Volatile private var hostRef: WeakReference<UpdateHost>? = null

    private val checkInFlight = AtomicBoolean(false)
    private val pipelineBusy = AtomicBoolean(false)
    private val listeners = CopyOnWriteArrayList<() -> Unit>()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /** Debug builds (".debug" package, debug key) can never take a release APK, so they skip updates. */
    val enabled: Boolean get() = !BuildConfig.DEBUG && BuildConfig.UPDATE_REPO.isNotBlank()

    // ───────────── Wiring ─────────────

    fun addListener(listener: () -> Unit) {
        listeners.addIfAbsent(listener)
    }

    fun removeListener(listener: () -> Unit) {
        listeners.remove(listener)
    }

    private fun notifyListeners() {
        for (l in listeners) runCatching { l() }
    }

    fun attachHost(host: UpdateHost) {
        hostRef = WeakReference(host)
    }

    fun detachHost(host: UpdateHost) {
        if (hostRef?.get() === host) hostRef = null
    }

    private fun host(): UpdateHost? = hostRef?.get()

    // ───────────── State for the UI ─────────────

    fun stateJson(ctx: Context): JSONObject {
        val p = prefs(ctx)
        val available = availableRelease(ctx)
        return JSONObject().apply {
            put("enabled", enabled)
            put("currentVersion", BuildConfig.VERSION_NAME)
            put("status", if (phase == "idle" && checking) "checking" else phase)
            put("progress", progress.toDouble())
            put("error", errorMessage)
            put("lastCheckedAtMs", p.getLong(KEY_LAST_CHECK, 0L))
            put("dismissedVersion", p.getString(KEY_DISMISSED, "").orEmpty())
            put("justUpdatedFrom", p.getString(KEY_JUST_UPDATED_FROM, "").orEmpty())
            put("canInstall", canInstallPackages(ctx))
            put(
                "available",
                available?.let { r ->
                    JSONObject().apply {
                        put("version", r.version)
                        put("title", r.title)
                        put("notes", r.notes)
                        put("publishedAtMs", r.publishedAtMs)
                        put("sizeBytes", r.apkSize)
                        put("hasChecksum", r.apkSha256 != null)
                    }
                } ?: JSONObject.NULL,
            )
        }
    }

    // ───────────── Checking ─────────────

    /** Checks GitHub for a newer release. Foreground/background checks are rate-limited; manual ones report back. */
    fun checkNow(ctx: Context, reason: Reason) {
        if (!enabled) return
        val appCtx = ctx.applicationContext
        val p = prefs(appCtx)
        val sinceLast = System.currentTimeMillis() - p.getLong(KEY_LAST_CHECK, 0L)
        val minGap = when (reason) {
            Reason.MANUAL -> MANUAL_MIN_INTERVAL_MS
            Reason.FOREGROUND -> FOREGROUND_INTERVAL_MS
            Reason.BACKGROUND -> BACKGROUND_INTERVAL_MS
        }
        if (sinceLast in 0 until minGap) {
            if (reason == Reason.MANUAL) reportManualResult(appCtx, failure = null)
            return
        }
        if (reason == Reason.MANUAL) {
            // Reported when the check finishes, even if an automatic check is the one already running.
            manualCheckWaiting = true
            checking = true
            if (phase == "error" && !pipelineBusy.get()) {
                phase = "idle"
                errorMessage = ""
            }
            notifyListeners()
        }
        if (!checkInFlight.compareAndSet(false, true)) return
        scope.launch {
            var failure: String? = null
            try {
                failure = fetchFeed(appCtx)
                if (failure == null) {
                    p.edit().putLong(KEY_LAST_CHECK, System.currentTimeMillis()).apply()
                    val available = availableRelease(appCtx)
                    if (available != null && reason == Reason.BACKGROUND && host() == null) {
                        maybeNotifyAvailable(appCtx, available)
                    }
                }
            } catch (e: Exception) {
                Log.i(TAG, "Update check failed: ${e.javaClass.simpleName}")
                failure = "Couldn't reach GitHub. Check your connection."
            } finally {
                checking = false
                checkInFlight.set(false)
                if (manualCheckWaiting) {
                    manualCheckWaiting = false
                    reportManualResult(appCtx, failure)
                }
                notifyListeners()
            }
        }
    }

    private fun reportManualResult(ctx: Context, failure: String?) {
        val h = host() ?: return
        val available = availableRelease(ctx)
        when {
            failure != null -> h.showUpdateToast(failure, true)
            available != null -> h.showUpdateToast("Eclipse ${available.version} is available", false)
            else -> h.showUpdateToast("You're on the latest version", false)
        }
    }

    /** Returns null on success (200 or 304), else a user-facing reason. Network errors throw. */
    private fun fetchFeed(ctx: Context): String? {
        val p = prefs(ctx)
        val conn = openHttps("https://api.github.com/repos/${BuildConfig.UPDATE_REPO}/releases?per_page=20").apply {
            setRequestProperty("Accept", "application/vnd.github+json")
            setRequestProperty("X-GitHub-Api-Version", "2022-11-28")
            val etag = p.getString(KEY_ETAG, "").orEmpty()
            if (etag.isNotEmpty() && p.contains(KEY_LATEST)) setRequestProperty("If-None-Match", etag)
        }
        try {
            return when (val code = conn.responseCode) {
                HttpURLConnection.HTTP_NOT_MODIFIED -> null
                HttpURLConnection.HTTP_OK -> {
                    val body = conn.inputStream.use { readCapped(it, MAX_FEED_BYTES) }
                    val latest = UpdateLogic.pickLatestRelease(body)
                    p.edit()
                        .putString(KEY_ETAG, conn.getHeaderField("ETag").orEmpty())
                        .putString(KEY_LATEST, latest?.toJson()?.toString().orEmpty())
                        .apply()
                    null
                }
                403, 429 -> "GitHub is limiting update checks right now. Try again later."
                404 -> "The update feed wasn't found."
                else -> "GitHub returned an error ($code)."
            }
        } finally {
            conn.disconnect()
        }
    }

    // ───────────── Updating ─────────────

    /** Starts download → verify → install for the available release. Returns a user-facing error, or null. */
    fun startUpdate(ctx: Context): String? {
        val appCtx = ctx.applicationContext
        if (!enabled) return "In-app updates are turned off in this build."
        val release = availableRelease(appCtx) ?: return "You're already on the latest version."
        if (pipelineBusy.get()) {
            if (phase == "confirming") relaunchConfirm()
            return null
        }
        if (!canInstallPackages(appCtx)) {
            val h = host() ?: return "Open Eclipse to finish updating."
            awaitingPermission = true
            errorMessage = ""
            phase = "needs_permission"
            notifyListeners()
            h.launchSystemScreen(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${appCtx.packageName}")))
            return null
        }
        runPipeline(appCtx, release)
        return null
    }

    /** MainActivity.onResume, after attachHost: resumes an update that was waiting on the install permission. */
    fun onHostResumed(ctx: Context) {
        val appCtx = ctx.applicationContext
        if (awaitingPermission) {
            awaitingPermission = false
            val release = availableRelease(appCtx)
            if (release != null && canInstallPackages(appCtx)) {
                runPipeline(appCtx, release)
            } else {
                phase = "idle"
                notifyListeners()
                if (release != null) {
                    host()?.showUpdateToast("Turn on \"Allow from this source\" so Eclipse can update itself", true)
                }
            }
        } else if (!pipelineBusy.get()) {
            File(appCtx.cacheDir, UPDATES_DIR).deleteRecursively()
        }
        checkNow(appCtx, Reason.FOREGROUND)
    }

    private fun runPipeline(ctx: Context, release: ReleaseInfo) {
        if (!pipelineBusy.compareAndSet(false, true)) return
        errorMessage = ""
        progress = 0f
        phase = "downloading"
        notifyListeners()
        scope.launch {
            var apk: File? = null
            try {
                apk = download(ctx, release)
                phase = "verifying"
                notifyListeners()
                verifyApk(ctx, apk)
                waitForClaimsToFinish(ctx)
                phase = "installing"
                notifyListeners()
                prefs(ctx).edit()
                    .putString(KEY_INSTALLING, release.version)
                    .putString(KEY_INSTALLING_FROM, BuildConfig.VERSION_NAME)
                    .commit()
                commitInstall(ctx, apk)
                Log.i(TAG, "Install session committed for ${release.version}")
                watchForStall()
            } catch (e: UpdateException) {
                Log.w(TAG, "Update stopped: ${e.message}")
                clearInstalling(ctx)
                fail(e.message ?: "Update failed.")
            } catch (e: Exception) {
                Log.w(TAG, "Update failed", e)
                clearInstalling(ctx)
                fail(if (e is IOException) "Download interrupted. Check your connection and try again." else "Update failed. Try again.")
            } finally {
                // The install session holds its own copy of the bytes by now.
                apk?.delete()
            }
        }
    }

    private fun download(ctx: Context, release: ReleaseInfo): File {
        val dir = File(ctx.cacheDir, UPDATES_DIR)
        dir.deleteRecursively()
        if (!dir.mkdirs() && !dir.isDirectory) throw UpdateException("Couldn't make room for the update.")
        val part = File(dir, "eclipse-${release.version}.part")
        val conn = openHttps(release.apkUrl).apply { setRequestProperty("Accept", "application/octet-stream") }
        try {
            val code = conn.responseCode
            if (code != HttpURLConnection.HTTP_OK) throw UpdateException("Download failed (HTTP $code). Try again.")
            if (conn.url.protocol != "https") throw UpdateException("Refused a download that wasn't HTTPS.")
            val expected = if (release.apkSize > 0) release.apkSize else conn.contentLengthLong
            if (expected > MAX_APK_BYTES) throw UpdateException("The update file is unexpectedly large.")

            val sha = MessageDigest.getInstance("SHA-256")
            var total = 0L
            var lastPushAt = 0L
            conn.inputStream.use { input ->
                FileOutputStream(part).use { out ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        total += n
                        if (total > MAX_APK_BYTES) throw UpdateException("The update file is unexpectedly large.")
                        sha.update(buf, 0, n)
                        out.write(buf, 0, n)
                        val now = SystemClock.elapsedRealtime()
                        if (expected > 0 && now - lastPushAt >= 150L) {
                            lastPushAt = now
                            progress = (total.toFloat() / expected).coerceIn(0f, 0.99f)
                            notifyListeners()
                        }
                    }
                    out.fd.sync()
                }
            }
            if (release.apkSize > 0 && total != release.apkSize) throw UpdateException("The download was incomplete. Try again.")
            val expectedSha = release.apkSha256
            val actualSha = hex(sha.digest())
            if (expectedSha != null && !MessageDigest.isEqual(actualSha.toByteArray(), expectedSha.toByteArray())) {
                throw UpdateException("The download didn't match GitHub's checksum, so it was discarded. Try again.")
            }
            progress = 1f
            notifyListeners()
            val apk = File(dir, "eclipse-${release.version}.apk")
            if (!part.renameTo(apk)) throw UpdateException("Couldn't save the update.")
            return apk
        } finally {
            conn.disconnect()
            part.delete()
        }
    }

    /** The APK must be this app, newer, and signed by the key the installed app was signed with. */
    private fun verifyApk(ctx: Context, apk: File) {
        val pm = ctx.packageManager
        val archive = archiveInfo(pm, apk.path) ?: throw UpdateException("The download isn't a valid Android app.")
        if (archive.packageName != ctx.packageName) {
            throw UpdateException("The download is for a different app, so it was blocked.")
        }
        if (PackageInfoCompat.getLongVersionCode(archive) <= BuildConfig.VERSION_CODE.toLong()) {
            throw UpdateException("The download isn't newer than the installed version.")
        }
        val installed = signersOf(installedInfo(pm, ctx.packageName))
        val incoming = signersOf(archive)
        val sameKey = installed.current.isNotEmpty() &&
            (incoming.current == installed.current || incoming.lineage.containsAll(installed.current))
        if (!sameKey) {
            throw UpdateException("The update isn't signed with Eclipse's release key, so it was blocked.")
        }
    }

    /** Replacing the app stops its process, so let an in-flight claim finish first (bounded wait). */
    private suspend fun waitForClaimsToFinish(ctx: Context) {
        ServiceLocator.init(ctx)
        val engine = ServiceLocator.engine
        if (!engine.isClaimInProgress()) return
        phase = "waiting"
        notifyListeners()
        withTimeoutOrNull(ClaimEngine.LONGEST_CHECK_MS) {
            while (engine.isClaimInProgress()) delay(1_500L)
        }
    }

    private fun commitInstall(ctx: Context, apk: File) {
        val installer = ctx.packageManager.packageInstaller
        for (stale in installer.mySessions) runCatching { installer.abandonSession(stale.sessionId) }
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(ctx.packageName)
            setSize(apk.length())
            setInstallReason(PackageManager.INSTALL_REASON_USER)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                // Lets Android 12+ skip its confirm dialog for an app updating itself, where the OS allows it.
                setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
            }
        }
        val sessionId = installer.createSession(params)
        try {
            installer.openSession(sessionId).use { session ->
                FileInputStream(apk).use { input ->
                    session.openWrite("eclipse.apk", 0, apk.length()).use { out ->
                        input.copyTo(out, 64 * 1024)
                        session.fsync(out)
                    }
                }
                // Explicit + mutable: PackageInstaller fills in the status extras.
                val status = Intent(ctx, UpdateInstallReceiver::class.java).setAction(ACTION_INSTALL_STATUS)
                val pi = PendingIntentCompat.getBroadcast(ctx, sessionId, status, PendingIntent.FLAG_UPDATE_CURRENT, true)
                    ?: throw UpdateException("Couldn't start the installer.")
                session.commit(pi.intentSender)
            }
        } catch (e: Exception) {
            runCatching { installer.abandonSession(sessionId) }
            throw e
        }
    }

    /** PackageInstaller's verdict for our session, delivered through UpdateInstallReceiver. */
    fun onInstallStatus(ctx: Context, status: Int, message: String?, confirm: Intent?) {
        val appCtx = ctx.applicationContext
        Log.i(TAG, "Install status $status ${message.orEmpty()}")
        stallWatch?.cancel()
        when (status) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                if (confirm == null) {
                    clearInstalling(appCtx)
                    fail("Android didn't open its install screen. Try again.")
                    return
                }
                confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                pendingConfirm = confirm
                phase = "confirming"
                notifyListeners()
                val h = host()
                if (h != null) h.launchSystemScreen(confirm) else postConfirmNotification(appCtx, confirm)
            }
            PackageInstaller.STATUS_SUCCESS -> {
                // Rarely seen: Android stops Eclipse to replace it, and the new version reports in via BootReceiver.
                pendingConfirm = null
                pipelineBusy.set(false)
                phase = "idle"
                notifyListeners()
            }
            PackageInstaller.STATUS_FAILURE_ABORTED -> {
                clearInstalling(appCtx)
                pendingConfirm = null
                pipelineBusy.set(false)
                phase = "idle"
                notifyListeners()
                host()?.showUpdateToast("Update canceled", false)
            }
            else -> {
                clearInstalling(appCtx)
                fail(installFailureMessage(status))
            }
        }
    }

    /**
     * A committed session normally reports back within seconds (or Android kills Eclipse to replace
     * it). If nothing arrives, e.g. a Play Protect prompt went away unanswered, offer "Try again"
     * rather than showing "Installing…" forever. The next attempt abandons the stuck session.
     */
    private fun watchForStall() {
        stallWatch?.cancel()
        stallWatch = scope.launch {
            delay(INSTALL_STALL_MS)
            if (phase == "installing") {
                Log.w(TAG, "No install result after ${INSTALL_STALL_MS / 1000}s")
                fail("Android hasn't finished installing. If Play Protect asked about Eclipse, answer it, or try again.")
            }
        }
    }

    /** Re-opens Android's confirm screen if the user left it without answering. */
    fun relaunchConfirm() {
        val intent = pendingConfirm ?: return
        host()?.launchSystemScreen(intent)
    }

    /** Runs inside the NEW version (BootReceiver, MY_PACKAGE_REPLACED). */
    fun onPackageReplaced(ctx: Context) {
        val appCtx = ctx.applicationContext
        File(appCtx.cacheDir, UPDATES_DIR).deleteRecursively()
        val p = prefs(appCtx)
        val target = p.getString(KEY_INSTALLING, "").orEmpty()
        if (target.isEmpty()) return
        val from = p.getString(KEY_INSTALLING_FROM, "").orEmpty()
        clearInstalling(appCtx)
        if (UpdateLogic.compareVersions(BuildConfig.VERSION_NAME, target) < 0) return
        p.edit()
            .putString(KEY_JUST_UPDATED_FROM, from)
            .remove(KEY_NOTIFIED)
            .remove(KEY_DISMISSED)
            .apply()
        postNotification(appCtx, "Eclipse updated to ${BuildConfig.VERSION_NAME}", "Tap to open Eclipse", openUpdate = false)
    }

    fun acknowledgeJustUpdated(ctx: Context) {
        prefs(ctx).edit().remove(KEY_JUST_UPDATED_FROM).apply()
        cancelNotification(ctx)
        notifyListeners()
    }

    /** "Later": hide the banner and skip notifications for this version. */
    fun dismiss(ctx: Context, version: String) {
        val v = UpdateLogic.normalizedVersion(version) ?: return
        prefs(ctx).edit().putString(KEY_DISMISSED, v).apply()
        cancelNotification(ctx)
        notifyListeners()
    }

    /** The release page on GitHub, for manual download if the in-app path fails. */
    fun releasePageIntent(ctx: Context): Intent? {
        if (!enabled) return null
        val page = cachedLatest(ctx)?.pageUrl?.takeIf { UpdateLogic.isGithubHttpsUrl(it) }
            ?: "https://github.com/${BuildConfig.UPDATE_REPO}/releases/latest"
        return Intent(Intent.ACTION_VIEW, Uri.parse(page)).addCategory(Intent.CATEGORY_BROWSABLE)
    }

    // ───────────── Notifications ─────────────

    fun ensureChannel(ctx: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = ctx.getSystemService(NotificationManager::class.java) ?: return
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_UPDATES, "App updates", NotificationManager.IMPORTANCE_DEFAULT).apply {
                description = "New Eclipse versions, verified and installed inside the app"
            },
        )
    }

    private fun maybeNotifyAvailable(ctx: Context, r: ReleaseInfo) {
        val p = prefs(ctx)
        if (p.getString(KEY_NOTIFIED, "") == r.version || p.getString(KEY_DISMISSED, "") == r.version) return
        postNotification(ctx, "Eclipse ${r.version} is available", "Tap to see what's new and update in the app", openUpdate = true)
        p.edit().putString(KEY_NOTIFIED, r.version).apply()
    }

    private fun postNotification(ctx: Context, title: String, text: String, openUpdate: Boolean) {
        ensureChannel(ctx)
        val open = Intent(ctx, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra(EXTRA_OPEN_UPDATE, openUpdate)
        val pi = PendingIntent.getActivity(ctx, 30, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        notify(ctx, title, text, pi)
    }

    private fun postConfirmNotification(ctx: Context, confirm: Intent) {
        ensureChannel(ctx)
        val pi = PendingIntent.getActivity(ctx, 31, confirm, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        notify(ctx, "Finish updating Eclipse", "Tap to confirm the update", pi)
    }

    private fun notify(ctx: Context, title: String, text: String, pi: PendingIntent) {
        val n = NotificationCompat.Builder(ctx, CHANNEL_UPDATES)
            .setSmallIcon(R.drawable.ic_moon_notif)
            .setContentTitle(title)
            .setContentText(text)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()
        runCatching { ctx.getSystemService(NotificationManager::class.java)?.notify(NOTIF_UPDATE_ID, n) }
    }

    private fun cancelNotification(ctx: Context) {
        runCatching { ctx.getSystemService(NotificationManager::class.java)?.cancel(NOTIF_UPDATE_ID) }
    }

    // ───────────── Helpers ─────────────

    private const val UPDATES_DIR = "updates"

    private class Signers(val current: Set<String>, val lineage: Set<String>)

    @Suppress("DEPRECATION")
    private val SIGNER_FLAGS: Int = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        // GET_SIGNATURES as well: Android 9 only collects an archive's certificates when it is set.
        PackageManager.GET_SIGNING_CERTIFICATES or PackageManager.GET_SIGNATURES
    } else {
        PackageManager.GET_SIGNATURES
    }

    private fun archiveInfo(pm: PackageManager, path: String): PackageInfo? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageArchiveInfo(path, PackageManager.PackageInfoFlags.of(SIGNER_FLAGS.toLong()))
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageArchiveInfo(path, SIGNER_FLAGS)
        }

    private fun installedInfo(pm: PackageManager, pkg: String): PackageInfo =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageInfo(pkg, PackageManager.PackageInfoFlags.of(SIGNER_FLAGS.toLong()))
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageInfo(pkg, SIGNER_FLAGS)
        }

    @Suppress("DEPRECATION")
    private fun signersOf(info: PackageInfo): Signers {
        val si = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.signingInfo else null
        if (si != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            return if (si.hasMultipleSigners()) {
                val all = si.apkContentsSigners.orEmpty().map(::certSha256).toSet()
                Signers(all, all)
            } else {
                // Oldest certificate first, current one last (key rotation lineage).
                val history = si.signingCertificateHistory.orEmpty().map(::certSha256)
                Signers(setOfNotNull(history.lastOrNull()), history.toSet())
            }
        }
        val legacy = info.signatures.orEmpty().map(::certSha256).toSet()
        return Signers(legacy, legacy)
    }

    private fun certSha256(sig: Signature): String = hex(MessageDigest.getInstance("SHA-256").digest(sig.toByteArray()))

    private fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }

    private fun installFailureMessage(status: Int): String = when (status) {
        PackageInstaller.STATUS_FAILURE_BLOCKED -> "Android blocked the update (device policy)."
        PackageInstaller.STATUS_FAILURE_CONFLICT -> "Android refused the update: it conflicts with the installed app."
        PackageInstaller.STATUS_FAILURE_INCOMPATIBLE -> "This update isn't compatible with your device."
        PackageInstaller.STATUS_FAILURE_INVALID -> "Android rejected the update file."
        PackageInstaller.STATUS_FAILURE_STORAGE -> "Not enough storage to install the update."
        else -> "Android couldn't install the update."
    }

    private fun fail(message: String) {
        errorMessage = message
        phase = "error"
        progress = 0f
        pendingConfirm = null
        pipelineBusy.set(false)
        notifyListeners()
    }

    private fun clearInstalling(ctx: Context) {
        prefs(ctx).edit().remove(KEY_INSTALLING).remove(KEY_INSTALLING_FROM).apply()
    }

    /** Parsed form of KEY_LATEST, reused until the stored JSON changes (stateJson runs on every UI push). */
    @Volatile private var latestCache: Pair<String, ReleaseInfo?>? = null

    private fun cachedLatest(ctx: Context): ReleaseInfo? {
        val raw = prefs(ctx).getString(KEY_LATEST, null).orEmpty()
        latestCache?.let { (key, value) -> if (key == raw) return value }
        val parsed = if (raw.isEmpty()) null else runCatching { ReleaseInfo.fromJson(JSONObject(raw)) }.getOrNull()
        latestCache = raw to parsed
        return parsed
    }

    private fun availableRelease(ctx: Context): ReleaseInfo? =
        if (!enabled) null else cachedLatest(ctx)?.takeIf { UpdateLogic.isNewer(it.version, BuildConfig.VERSION_NAME) }

    private fun canInstallPackages(ctx: Context): Boolean =
        runCatching { ctx.packageManager.canRequestPackageInstalls() }.getOrDefault(false)

    private fun prefs(ctx: Context): SharedPreferences =
        ctx.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun openHttps(url: String): HttpURLConnection {
        val u = URL(url)
        if (u.protocol != "https") throw UpdateException("Refused a non-HTTPS address.")
        return (u.openConnection() as HttpURLConnection).apply {
            connectTimeout = 15_000
            readTimeout = 30_000
            instanceFollowRedirects = true // never follows https → http
            useCaches = false
            setRequestProperty("User-Agent", "Eclipse-Android/${BuildConfig.VERSION_NAME}")
        }
    }

    private fun readCapped(input: InputStream, max: Int): String {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(16 * 1024)
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            if (out.size() + n > max) throw IOException("Update feed too large")
            out.write(buf, 0, n)
        }
        return out.toString(Charsets.UTF_8.name())
    }
}

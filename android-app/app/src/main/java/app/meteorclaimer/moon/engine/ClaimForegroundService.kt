package app.meteorclaimer.moon.engine

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import app.meteorclaimer.moon.R
import app.meteorclaimer.moon.core.Jitter
import app.meteorclaimer.moon.core.ServiceLocator
import app.meteorclaimer.moon.core.WalletAccount
import app.meteorclaimer.moon.ui.MainActivity
import app.meteorclaimer.moon.update.AppUpdater
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean

class ClaimForegroundService : Service() {
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var periodicJob: Job? = null

    override fun onCreate() {
        super.onCreate()
        ServiceLocator.init(applicationContext)
        ensureChannels(applicationContext)
        isRunning.set(true)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            val s = ServiceLocator.store.getSettings()
            ServiceLocator.store.saveSettings(s.copy(watcherEnabled = false))
            ClaimScheduler.cancelAlarms(applicationContext)
            ServiceLocator.store.appendLog("Watcher", "Stopped background watcher service")
            stopForegroundCompat()
            stopSelf()
            return START_NOT_STICKY
        }

        val notif = buildWatcherNotification()
        val fgsType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
        } else {
            0
        }
        ServiceCompat.startForeground(this, NOTIF_WATCHER_ID, notif, fgsType)
        isRunning.set(true)

        startPeriodicLoopIfNeeded()

        when (intent?.action) {
            ACTION_SYNC_NOW -> serviceScope.launch {
                syncAllAndRunDue(forceAll = false)
            }
            ACTION_RUN_DUE -> serviceScope.launch {
                syncAllAndRunDue(forceAll = false)
            }
            ACTION_TRIGGER_WALLET -> {
                val wid = intent.getStringExtra(EXTRA_WALLET_ID)
                if (!wid.isNullOrBlank()) {
                    serviceScope.launch {
                        ServiceLocator.engine.runWalletCheck(
                            walletId = wid,
                            force = true,
                            onClaimSuccess = ::notifyClaimSuccess,
                            onManualAttentionNeeded = { wallet, reason -> notifyAttention(applicationContext, wallet, reason) },
                        )
                        refreshWatcherNotification()
                        ClaimScheduler.scheduleNextAlarm(applicationContext, ServiceLocator.store)
                    }
                }
            }
            else -> serviceScope.launch {
                ClaimScheduler.scheduleNextAlarm(applicationContext, ServiceLocator.store)
            }
        }

        return START_STICKY
    }

    private fun startPeriodicLoopIfNeeded() {
        if (periodicJob?.isActive == true) return
        periodicJob = serviceScope.launch {
            while (isActive) {
                if (ServiceLocator.store.getSettings().watcherEnabled) {
                    syncAllAndRunDue(forceAll = false)
                }
                // Rate-limited inside (twice a day at most); posts a notification when a new version is out.
                AppUpdater.checkNow(applicationContext, AppUpdater.Reason.BACKGROUND)
                val sleepMs = 15 * 60_000L + Jitter.naturalRandomMs(0L, 180_000L)
                delay(sleepMs)
            }
        }
    }

    private suspend fun syncAllAndRunDue(forceAll: Boolean) {
        val store = ServiceLocator.store
        val settings = store.getSettings()
        if (!settings.watcherEnabled && !forceAll) return

        val wallets = store.getWallets()
        for (w in wallets) {
            runCatching { ServiceLocator.rpc.syncWallet(store, w, settings) }
        }
        ServiceLocator.engine.runDueWallets(
            forceAll = forceAll,
            onClaimSuccess = ::notifyClaimSuccess,
            onManualAttentionNeeded = { wallet, reason -> notifyAttention(applicationContext, wallet, reason) },
        )
        ClaimScheduler.scheduleNextAlarm(applicationContext, store)
        refreshWatcherNotification()
    }

    private fun buildWatcherNotification(): Notification {
        val store = ServiceLocator.store
        val enabled = store.getWallets().filter { it.autoClaimEnabled }
        val nextWallet = enabled
            .filter { it.scheduledClaimAtMs > 0L }
            .minByOrNull { it.scheduledClaimAtMs }

        val fmt = SimpleDateFormat("HH:mm", Locale.getDefault())
        val content = when {
            enabled.isEmpty() -> "No auto-claim wallets active"
            nextWallet == null -> "Monitoring ${enabled.size} wallet(s)"
            else -> "Next: ${nextWallet.name} at ${fmt.format(Date(nextWallet.scheduledClaimAtMs))} (${enabled.size} active)"
        }

        val openPi = PendingIntent.getActivity(
            this,
            1,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val syncPi = PendingIntent.getService(
            this,
            2,
            Intent(this, ClaimForegroundService::class.java).setAction(ACTION_SYNC_NOW),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stopPi = PendingIntent.getService(
            this,
            3,
            Intent(this, ClaimForegroundService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        return NotificationCompat.Builder(this, CHANNEL_WATCHER)
            .setSmallIcon(R.drawable.ic_moon_notif)
            .setContentTitle("Eclipse 24/7 Watcher")
            .setContentText(content)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(openPi)
            .addAction(0, "Sync Now", syncPi)
            .addAction(0, "Stop", stopPi)
            .build()
    }

    private fun refreshWatcherNotification() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.notify(NOTIF_WATCHER_ID, buildWatcherNotification())
    }

    private fun notifyClaimSuccess(wallet: WalletAccount, claimed: Double?, balance: Double?) {
        val nm = getSystemService(NotificationManager::class.java)
        val sym = wallet.tokenSymbol
        val amount = claimed?.let { "+${String.format(Locale.US, "%.4f", it)} $sym" } ?: "Claimed"
        val balStr = balance?.let { " · Bal ${String.format(Locale.US, "%.2f", it)}" } ?: ""
        val openPi = PendingIntent.getActivity(
            this,
            10,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notif = NotificationCompat.Builder(this, CHANNEL_EVENTS)
            .setSmallIcon(R.drawable.ic_moon_notif)
            .setContentTitle("${wallet.name}: $amount")
            .setContentText("Auto-claimed on-device (${wallet.accountId})$balStr")
            .setAutoCancel(true)
            .setContentIntent(openPi)
            .build()
        nm.notify(NOTIF_EVENT_BASE + wallet.id.hashCode().and(0x0FFF), notif)
    }

    private fun stopForegroundCompat() {
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    }

    override fun onDestroy() {
        isRunning.set(false)
        periodicJob?.cancel()
        serviceScope.cancel()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        const val CHANNEL_WATCHER = "meteor_watcher_channel"
        const val CHANNEL_EVENTS = "meteor_harvest_channel"
        const val NOTIF_WATCHER_ID = 1001
        private const val NOTIF_EVENT_BASE = 2000
        private const val NOTIF_ALERT_BASE = 7000

        const val ACTION_START = "app.meteorclaimer.moon.action.START"
        const val ACTION_SYNC_NOW = "app.meteorclaimer.moon.action.SYNC_NOW"
        const val ACTION_RUN_DUE = "app.meteorclaimer.moon.action.RUN_DUE"
        const val ACTION_TRIGGER_WALLET = "app.meteorclaimer.moon.action.TRIGGER_WALLET"
        const val ACTION_STOP = "app.meteorclaimer.moon.action.STOP"
        const val EXTRA_WALLET_ID = "wallet_id"

        val isRunning = AtomicBoolean(false)

        fun ensureChannels(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val nm = context.getSystemService(NotificationManager::class.java)
            val watcher = NotificationChannel(
                CHANNEL_WATCHER,
                "Auto-Claim Watcher",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "Persistent status for scheduled Harvest Moon auto-claims"
                setShowBadge(false)
            }
            val events = NotificationChannel(
                CHANNEL_EVENTS,
                "Harvest & Vault Alerts",
                NotificationManager.IMPORTANCE_DEFAULT,
            ).apply {
                description = "Notifications when MOON is harvested or wallet login is needed"
            }
            nm.createNotificationChannel(watcher)
            nm.createNotificationChannel(events)
            AppUpdater.ensureChannel(context)
        }

        fun notifyAttention(context: Context, wallet: WalletAccount, reason: String) {
            val nm = context.getSystemService(NotificationManager::class.java)
            val openPi = PendingIntent.getActivity(
                context,
                11,
                Intent(context, MainActivity::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val notif = NotificationCompat.Builder(context, CHANNEL_EVENTS)
                .setSmallIcon(R.drawable.ic_moon_notif)
                .setContentTitle("${wallet.name} needs attention")
                .setContentText(reason)
                .setStyle(NotificationCompat.BigTextStyle().bigText(reason)) // says what to do, and needs more than one line
                .setAutoCancel(true)
                .setContentIntent(openPi)
                .build()
            nm.notify(NOTIF_ALERT_BASE + wallet.id.hashCode().and(0x0FFF), notif)
        }

        fun start(context: Context, action: String = ACTION_START, walletId: String? = null) {
            val appCtx = context.applicationContext
            if (action == ACTION_STOP) {
                appCtx.stopService(Intent(appCtx, ClaimForegroundService::class.java))
                isRunning.set(false)
                return
            }
            val intent = Intent(appCtx, ClaimForegroundService::class.java).setAction(action)
            if (walletId != null) intent.putExtra(EXTRA_WALLET_ID, walletId)
            ContextCompat.startForegroundService(appCtx, intent)
        }
    }
}

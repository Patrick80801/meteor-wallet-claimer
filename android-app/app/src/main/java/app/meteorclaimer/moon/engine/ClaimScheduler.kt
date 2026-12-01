package app.meteorclaimer.moon.engine

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import app.meteorclaimer.moon.core.AppStore

object ClaimScheduler {
    private const val ALARM_REQUEST_CODE = 4201

    fun scheduleNextAlarm(context: Context, store: AppStore) {
        val appCtx = context.applicationContext
        val am = appCtx.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        val intent = Intent(appCtx, ClaimAlarmReceiver::class.java)
        val pi = PendingIntent.getBroadcast(
            appCtx,
            ALARM_REQUEST_CODE,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val settings = store.getSettings()
        val enabledWallets = store.getWallets().filter { it.autoClaimEnabled }
        if (!settings.watcherEnabled || enabledWallets.isEmpty()) {
            am.cancel(pi)
            return
        }

        val now = System.currentTimeMillis()
        val earliest = enabledWallets
            .map { if (it.scheduledClaimAtMs > 0L) it.scheduledClaimAtMs else now + 60_000L }
            .minOrNull() ?: return

        val triggerAt = maxOf(now + 15_000L, earliest)
        try {
            val canExact = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) am.canScheduleExactAlarms() else true
            if (canExact) {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi)
            } else {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi)
            }
        } catch (_: SecurityException) {
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi)
        }
    }

    fun cancelAlarms(context: Context) {
        val appCtx = context.applicationContext
        val am = appCtx.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        val pi = PendingIntent.getBroadcast(
            appCtx,
            ALARM_REQUEST_CODE,
            Intent(appCtx, ClaimAlarmReceiver::class.java),
            PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
        )
        if (pi != null) am.cancel(pi)
    }
}

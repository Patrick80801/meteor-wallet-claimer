package app.meteorclaimer.moon.engine

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import app.meteorclaimer.moon.core.ServiceLocator

class ClaimAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        ServiceLocator.init(context)
        val settings = ServiceLocator.store.getSettings()
        if (!settings.watcherEnabled) return
        val hasEnabled = ServiceLocator.store.getWallets().any { it.autoClaimEnabled }
        if (!hasEnabled) return
        ClaimForegroundService.start(context, ClaimForegroundService.ACTION_RUN_DUE)
    }
}

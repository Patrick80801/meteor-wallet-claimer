package app.meteorclaimer.moon.engine

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import app.meteorclaimer.moon.core.ServiceLocator

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        if (action != Intent.ACTION_BOOT_COMPLETED && action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        ServiceLocator.init(context)
        val settings = ServiceLocator.store.getSettings()
        val hasEnabled = ServiceLocator.store.getWallets().any { it.autoClaimEnabled }
        if (settings.watcherEnabled && hasEnabled) {
            ServiceLocator.store.appendLog("Boot", "Device booted — resuming Harvest Moon watcher")
            ClaimForegroundService.start(context, ClaimForegroundService.ACTION_START)
        }
    }
}

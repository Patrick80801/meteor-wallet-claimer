package app.meteorclaimer.moon.engine

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import app.meteorclaimer.moon.core.ServiceLocator
import app.meteorclaimer.moon.update.AppUpdater

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        if (action != Intent.ACTION_BOOT_COMPLETED && action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        ServiceLocator.init(context)
        if (action == Intent.ACTION_MY_PACKAGE_REPLACED) {
            // Runs in the new version: confirms an in-app update and tells the user it landed.
            runCatching { AppUpdater.onPackageReplaced(context) }
        }
        val settings = ServiceLocator.store.getSettings()
        val hasEnabled = ServiceLocator.store.getWallets().any { it.autoClaimEnabled }
        if (settings.watcherEnabled && hasEnabled) {
            val reason = if (action == Intent.ACTION_MY_PACKAGE_REPLACED) "App updated" else "Device booted"
            ServiceLocator.store.appendLog("Boot", "$reason — resuming Harvest Moon watcher")
            ClaimForegroundService.start(context, ClaimForegroundService.ACTION_START)
        }
    }
}

package app.meteorclaimer.moon.engine

import android.content.Context
import android.util.Log
import android.webkit.CookieManager
import android.webkit.WebStorage
import android.webkit.WebView
import androidx.annotation.MainThread
import androidx.core.content.edit
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import app.meteorclaimer.moon.core.WalletAccount

/**
 * Gives every wallet its own WebView profile, so that each one has its own Meteor or HOT sign-in.
 *
 * Android won't delete a profile that has been opened since the app started, and by the time a wallet is removed or starts
 * over it nearly always has been. So a wallet starts over by moving to the next generation, which is a new, empty profile.
 * The old profile is emptied at once and deleted the next time the app starts.
 */
object WebViewProfileHelper {
    private const val TAG = "EclipseProfiles"
    private const val PREFIX = "wallet_"
    private const val PREFS = "webview_profiles"
    private const val KEY_TO_DELETE = "delete_at_next_start"
    private const val KEY_UNMARKED_DELETED = "unmarked_deleted"

    fun isMultiProfileSupported(): Boolean =
        WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)

    fun profileName(walletId: String, generation: Int): String {
        val safe = walletId.replace(Regex("[^a-zA-Z0-9_-]"), "_")
        return if (generation <= 0) "$PREFIX$safe" else "$PREFIX${safe}_g$generation"
    }

    private fun isProfileOf(walletId: String, name: String): Boolean {
        val first = profileName(walletId, 0)
        return name == first || name.startsWith("${first}_g")
    }

    /**
     * Puts [webView] in the wallet's own profile. False means that this phone supports profiles but the wallet's profile
     * didn't open. Don't load a wallet page then: it would sign in to the profile that the rest of the app uses.
     */
    @MainThread
    fun applyWalletProfile(webView: WebView, wallet: WalletAccount): Boolean {
        if (!isMultiProfileSupported()) return true
        return runCatching { WebViewCompat.setProfile(webView, profileName(wallet.id, wallet.profileGen)) }
            .onFailure { Log.w(TAG, "Could not open a wallet profile", it) }
            .isSuccess
    }

    /**
     * Whether there may be a vault in the wallet's profile. A wallet without a sign-in can have one too: Eclipse 2.2.0 left
     * some behind that it said it had wiped. Ask before opening the profile, because that creates it.
     */
    @MainThread
    fun mayHoldVault(wallet: WalletAccount): Boolean =
        wallet.authMode != WalletAccount.AUTH_NONE ||
            !isMultiProfileSupported() || // then all wallets share one profile
            profileName(wallet.id, wallet.profileGen) in allProfileNames()

    /** Saves the cookies of [webView]'s profile right away. Android does that by itself, but only after a while. */
    @MainThread
    fun saveCookies(webView: WebView) {
        runCatching {
            val cookies = if (isMultiProfileSupported()) WebViewCompat.getProfile(webView).cookieManager else CookieManager.getInstance()
            cookies.flush()
        }.onFailure { Log.w(TAG, "Could not save a profile's cookies", it) }
    }

    /**
     * Erases every profile of [wallet] except the one it goes on using. [wallets] is the list after the change, so first
     * remove the wallet or raise its generation, and then call this.
     */
    @MainThread
    fun eraseOldProfiles(context: Context, wallet: WalletAccount, wallets: List<WalletAccount>) {
        if (!isMultiProfileSupported()) {
            // Everything shares one profile on such a phone, so it can only be emptied when nobody else is signed in.
            if (wallets.none { it.id != wallet.id && it.authMode != WalletAccount.AUTH_NONE }) emptyDefaultProfile()
            return
        }
        val inUse = wallets.firstOrNull { it.id == wallet.id }?.let { profileName(it.id, it.profileGen) }
        erase(context, allProfileNames().filter { isProfileOf(wallet.id, it) && it != inUse })
    }

    @MainThread
    fun eraseEverything(context: Context) {
        emptyDefaultProfile()
        if (isMultiProfileSupported()) erase(context, allProfileNames().filter { it.startsWith(PREFIX) })
    }

    /**
     * Run once the app has started: deletes the profiles that were still in use when they should have gone.
     *
     * Eclipse 2.2.0 didn't note those down. So the first time there are wallets to compare with, this also deletes every
     * profile that none of them uses. Never again after that: if the wallet list were lost one day, the profiles would
     * still hold the vaults.
     */
    @MainThread
    fun deleteStaleProfiles(context: Context, wallets: List<WalletAccount>) {
        if (!isMultiProfileSupported()) return
        val alsoUnmarked = wallets.isNotEmpty() && !prefs(context).getBoolean(KEY_UNMARKED_DELETED, false)
        erase(context, staleProfiles(allProfileNames(), markedForDeletion(context), wallets, alsoUnmarked))
        if (alsoUnmarked) prefs(context).edit { putBoolean(KEY_UNMARKED_DELETED, true) }
    }

    internal fun staleProfiles(
        existing: Collection<String>,
        marked: Set<String>,
        wallets: List<WalletAccount>,
        alsoUnmarked: Boolean,
    ): List<String> {
        val inUse = wallets.map { profileName(it.id, it.profileGen) }.toSet()
        return existing.filter { it.startsWith(PREFIX) && it !in inUse && (it in marked || alsoUnmarked) }
    }

    private fun allProfileNames(): List<String> =
        runCatching { ProfileStore.getInstance().allProfileNames }.getOrDefault(emptyList())

    private fun erase(context: Context, names: List<String>) {
        if (names.isEmpty()) return
        val store = ProfileStore.getInstance()
        val stillOpen = names.filterNot { name -> runCatching { store.deleteProfile(name) }.isSuccess }
        for (name in stillOpen) {
            runCatching {
                store.getProfile(name)?.run {
                    webStorage.deleteAllData()
                    cookieManager.removeAllCookies(null)
                }
            }.onFailure { Log.w(TAG, "Could not empty a wallet profile", it) }
        }
        prefs(context).edit(commit = true) {
            putStringSet(KEY_TO_DELETE, markedForDeletion(context) - names.toSet() + stillOpen)
        }
    }

    private fun emptyDefaultProfile() {
        WebStorage.getInstance().deleteAllData()
        CookieManager.getInstance().removeAllCookies(null)
    }

    private fun prefs(context: Context) = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun markedForDeletion(context: Context): Set<String> =
        prefs(context).getStringSet(KEY_TO_DELETE, null).orEmpty().toSet()
}

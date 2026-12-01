package app.meteorclaimer.moon.engine

import android.webkit.WebView
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

object WebViewProfileHelper {
    fun profileNameForWallet(walletId: String): String {
        val safe = walletId.replace(Regex("[^a-zA-Z0-9_-]"), "_")
        return "wallet_$safe"
    }

    fun isMultiProfileSupported(): Boolean =
        WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)

    fun applyWalletProfile(webView: WebView, walletId: String): Boolean {
        return try {
            if (isMultiProfileSupported()) {
                WebViewCompat.setProfile(webView, profileNameForWallet(walletId))
                true
            } else {
                false
            }
        } catch (_: Exception) {
            false
        }
    }

    fun deleteWalletProfile(walletId: String): Boolean {
        return try {
            if (isMultiProfileSupported()) {
                ProfileStore.getInstance().deleteProfile(profileNameForWallet(walletId))
            } else {
                false
            }
        } catch (_: Exception) {
            false
        }
    }
}

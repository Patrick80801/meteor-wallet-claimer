package app.meteorclaimer.moon.ui

import android.app.KeyguardManager
import android.content.Context
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import androidx.core.content.ContextCompat

object DeviceAuthHelper {
    fun isDeviceSecure(context: Context): Boolean {
        val km = context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager ?: return false
        return km.isDeviceSecure
    }

    fun authenticate(
        activity: MainActivity,
        title: String,
        subtitle: String,
        onSuccess: () -> Unit,
        onError: (String) -> Unit,
    ) {
        activity.runOnUiThread {
            if (!isDeviceSecure(activity)) {
                onSuccess()
                return@runOnUiThread
            }
            // Before Android 10 a biometric prompt can't offer the PIN as well, and asking it to crashes the app.
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
                activity.launchConfirmDeviceCredential(title, subtitle, onSuccess, onError)
                return@runOnUiThread
            }

            try {
                val builder = BiometricPrompt.Builder(activity)
                    .setTitle(title)
                    .setSubtitle(subtitle)

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    builder.setAllowedAuthenticators(
                        BiometricManager.Authenticators.BIOMETRIC_STRONG or
                            BiometricManager.Authenticators.DEVICE_CREDENTIAL,
                    )
                } else {
                    @Suppress("DEPRECATION")
                    builder.setDeviceCredentialAllowed(true)
                }

                val prompt = builder.build()
                val callback = object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult?) {
                        activity.onIdentityPromptEnded(passed = true)
                        onSuccess()
                    }

                    override fun onAuthenticationError(errorCode: Int, errString: CharSequence?) {
                        activity.onIdentityPromptEnded(passed = false)
                        if (errorCode == BiometricPrompt.BIOMETRIC_ERROR_NO_BIOMETRICS ||
                            errorCode == BiometricPrompt.BIOMETRIC_ERROR_HW_NOT_PRESENT ||
                            errorCode == BiometricPrompt.BIOMETRIC_ERROR_HW_UNAVAILABLE
                        ) {
                            activity.launchConfirmDeviceCredential(title, subtitle, onSuccess, onError)
                        } else {
                            onError(errString?.toString() ?: "Authentication canceled")
                        }
                    }

                    override fun onAuthenticationFailed() {
                        // System prompt allows user retry automatically
                    }
                }
                activity.markSystemPromptLaunched()
                prompt.authenticate(
                    CancellationSignal(),
                    ContextCompat.getMainExecutor(activity),
                    callback,
                )
            } catch (_: Exception) {
                activity.launchConfirmDeviceCredential(title, subtitle, onSuccess, onError)
            }
        }
    }
}

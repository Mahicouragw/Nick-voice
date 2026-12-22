package com.nick.bridge

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.util.Log
import android.widget.Toast

/**
 * What the Package Installer tells us when it is done.
 *
 * The only job here is to finish the promise made before the install started:
 * if it succeeded, the downloaded APK is now dead weight and is deleted. If the
 * person cancelled, the file stays so the next "Update" tap does not download
 * it again.
 */
class InstallReceiver : BroadcastReceiver() {

    companion object {
        const val ACTION_INSTALL_STATUS = "com.nick.bridge.INSTALL_STATUS"
        private const val TAG = "NickInstall"
    }

    @Suppress("DEPRECATION")
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_INSTALL_STATUS) return

        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE).orEmpty()
        Log.i(TAG, "install status=$status message=$message")
        UpdateLog.add(context, "installer answered: status $status${if (message.isNotBlank()) " — $message" else ""}")

        when (status) {
            PackageInstaller.STATUS_SUCCESS -> {
                Updater.cleanupStale(context)
                toast(context, "Updated. Open Nick Bridge again.")
            }

            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                // some OEM installers want a confirmation screen of their own
                val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
                if (confirm != null) {
                    confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    runCatching { context.startActivity(confirm) }
                }
            }

            PackageInstaller.STATUS_FAILURE_ABORTED -> {
                // user pressed cancel — nothing to clean, nothing to shout about
            }

            else -> toast(context, "Install failed: ${message.ifBlank { "status $status" }}")
        }
    }

    private fun toast(context: Context, text: String) {
        runCatching { Toast.makeText(context, text, Toast.LENGTH_LONG).show() }
    }
}

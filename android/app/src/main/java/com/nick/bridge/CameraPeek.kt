package com.nick.bridge

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import java.util.concurrent.Executors

/**
 * Opening the camera while nobody is looking at the app.
 *
 * Android 9 and later refuse camera access to an app that is in the background,
 * and the agent's whole job is happening while the person is in some other app.
 * The documented way in is a foreground service of type `camera` holding the
 * light on for as long as the lens is open — this one lives for a single frame
 * and then gets out of the way, with a notification that says so.
 *
 * If the platform refuses to start it (some OEMs are stricter than the rules),
 * the caller falls back to capturing directly and reports whatever the camera
 * says. Either way the phone answers with the truth instead of a silent null.
 */
class CameraPeek : Service() {

    companion object {
        private const val NOTIF_ID = 8
        private const val CHANNEL = "nick-camera"
        private const val ACTION_CAPTURE = "com.nick.bridge.CAPTURE"

        @Volatile private var waiting: ((String?, String?) -> Unit)? = null

        /**
         * Ask for one frame. The callback is always called — with the JPEG, or
         * with null and the reason.
         */
        fun request(ctx: Context, callback: (String?, String?) -> Unit) {
            waiting = callback

            val intent = Intent(ctx, CameraPeek::class.java).setAction(ACTION_CAPTURE)
            val started = runCatching {
                ctx.startForegroundService(intent)
                true
            }.getOrDefault(false)

            if (started) return

            // no foreground service: try the lens directly from the background
            Thread {
                val frame = CameraFrame.dataUrl(ctx)
                val why = CameraFrame.error()
                deliver(frame, why)
            }.start()
        }

        /** Cancel a pending answer (a new request replaces the old one). */
        fun cancel() {
            waiting = null
        }

        private fun deliver(frame: String?, error: String?) {
            val callback = waiting
            waiting = null
            callback?.invoke(frame, error)
        }
    }

    private val worker = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            startForeground(NOTIF_ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA)
        } catch (e: Exception) {
            // cannot hold the camera type: answer honestly and get out
            deliver(null, "camera service refused: ${e.message}")
            stopSelf()
            return START_NOT_STICKY
        }

        worker.execute {
            val frame = CameraFrame.dataUrl(this)
            val why = CameraFrame.error()
            main.post {
                deliver(frame, why)
                stopSelf()
            }
        }
        return START_NOT_STICKY
    }

    private fun notification(): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL, "Camera", NotificationManager.IMPORTANCE_LOW),
        )
        return Notification.Builder(this, CHANNEL)
            .setContentTitle("Nick is looking at you")
            .setContentText("One picture, then the camera closes.")
            .setSmallIcon(android.R.drawable.ic_menu_camera)
            .setOngoing(true)
            .build()
    }

    override fun onDestroy() {
        worker.shutdown()
        super.onDestroy()
    }
}

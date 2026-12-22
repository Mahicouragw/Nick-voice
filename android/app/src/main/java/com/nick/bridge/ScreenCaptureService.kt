package com.nick.bridge

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.Image
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.IBinder
import android.util.Base64
import android.util.DisplayMetrics
import java.io.ByteArrayOutputStream

/**
 * The eyes (pixels half). A single VirtualDisplay feeding one ImageReader.
 *
 * This is the fallback path: a game board, a canvas, a video call, or a WebView
 * that exposes no useful nodes. It costs a full frame to a vision model, so the
 * agent only reaches for it when the structure channel comes up empty — that
 * escalation ladder is in docs/ARCHITECTURE.md.
 */
class ScreenCaptureService : Service() {

    companion object {
        @Volatile private var latest: Bitmap? = null
        @Volatile private var running = false

        fun isRunning() = running

        /** Latest frame as a JPEG data URL, downscaled so it fits a prompt budget. */
        fun frameDataUrl(maxWidth: Int = 720, quality: Int = 65): String? {
            val bmp = latest ?: return null
            val scale = minOf(1f, maxWidth.toFloat() / bmp.width)
            val out = Bitmap.createScaledBitmap(bmp, (bmp.width * scale).toInt(), (bmp.height * scale).toInt(), true)
            val bytes = ByteArrayOutputStream()
            out.compress(Bitmap.CompressFormat.JPEG, quality, bytes)
            return "data:image/jpeg;base64," + Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)
        }
    }

    private var projection: MediaProjection? = null
    private var display: VirtualDisplay? = null
    private var reader: ImageReader? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForeground(7, notification())
        if (intent?.action == "STOP") {
            stopSelf()
            return START_NOT_STICKY
        }
        val code = intent?.getIntExtra("code", 0) ?: 0
        val data = intent?.getParcelableExtra<Intent>("data")
        if (projection == null && data != null && code != 0) startProjection(code, data)
        return START_STICKY
    }

    private fun startProjection(code: Int, data: Intent) {
        val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        projection = mpm.getMediaProjection(code, data)
        val metrics = DisplayMetrics()
        val wm = getSystemService(Context.WINDOW_SERVICE) as android.view.WindowManager
        @Suppress("DEPRECATION") wm.defaultDisplay.getRealMetrics(metrics)

        reader = ImageReader.newInstance(metrics.widthPixels, metrics.heightPixels, PixelFormat.RGBA_8888, 2)
        reader?.setOnImageAvailableListener({ r ->
            val image: Image = r.acquireLatestImage() ?: return@setOnImageAvailableListener
            try {
                val plane = image.planes[0]
                val rowStride = plane.rowStride
                val pixelStride = plane.pixelStride
                val padded = rowStride / pixelStride
                val bmp = Bitmap.createBitmap(padded, image.height, Bitmap.Config.ARGB_8888)
                bmp.copyPixelsFromBuffer(plane.buffer)
                latest = Bitmap.createBitmap(bmp, 0, 0, metrics.widthPixels, image.height)
                bmp.recycle()
            } catch (_: Exception) {
            } finally {
                image.close()
            }
        }, null, android.os.Handler(android.os.Looper.getMainLooper()))

        display = projection?.createVirtualDisplay(
            "nick-capture",
            metrics.widthPixels,
            metrics.heightPixels,
            metrics.densityDpi,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            reader?.surface,
            null,
            null,
        )
        running = true
    }

    private fun notification(): Notification {
        val id = "nick-capture"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(NotificationChannel(id, "Screen share", NotificationManager.IMPORTANCE_LOW))
        }
        return Notification.Builder(this, id)
            .setContentTitle("Nick is watching the screen")
            .setContentText("Tap Nick → Stop to end the session.")
            .setSmallIcon(android.R.drawable.ic_menu_view)
            .setOngoing(true)
            .build()
    }

    override fun onDestroy() {
        running = false
        latest = null
        display?.release()
        reader?.close()
        projection?.stop()
        super.onDestroy()
    }
}

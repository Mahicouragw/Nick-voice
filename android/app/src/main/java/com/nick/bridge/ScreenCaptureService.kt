package com.nick.bridge

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.Image
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Base64
import android.util.DisplayMetrics
import java.io.ByteArrayOutputStream

/**
 * The eyes (pixels half). A single VirtualDisplay feeding one ImageReader.
 *
 * This is the fallback path: a game board, a canvas, a video call, or a WebView
 * that exposes no useful nodes. It costs a full frame to a vision model, so the
 * agent only reaches for it when the structure channel comes up empty.
 *
 * Two Android 14 rules used to kill this app here, and both are obeyed now:
 *
 *  1. A service with `foregroundServiceType="mediaProjection"` may only be
 *     started with `startForegroundService`, and may only call `startForeground`
 *     once it actually holds a projection consent. Calling it to deliver a
 *     "STOP" command threw SecurityException inside onStartCommand — that was
 *     the crash when you pressed Disconnect.
 *  2. `MediaProjection.registerCallback` must be called *before*
 *     `createVirtualDisplay`, or the framework throws IllegalStateException.
 *     That was the crash when you pressed Start screen capture.
 *
 * Stopping is now `stopService`, i.e. `onDestroy`, i.e. nothing that can throw.
 */
class ScreenCaptureService : Service() {

    companion object {
        private const val NOTIF_ID = 7
        private const val CHANNEL = "nick-capture"

        @Volatile private var latest: Bitmap? = null
        @Volatile private var running = false
        @Volatile private var lastError: String? = null

        /**
         * The consent result, kept for the life of the process.
         *
         * Android will not let an app grant screen capture to itself, and the
         * consent token dies with the process — so this cannot survive a reboot.
         * Within one run of the app, though, a reconnect re-arms capture without
         * asking again, which is the closest thing to "always on" the platform
         * allows.
         */
        @Volatile private var consent: Intent? = null

        fun isRunning() = running
        fun error(): String? = lastError
        fun hasConsent() = consent != null

        fun rememberConsent(data: Intent) {
            consent = Intent(data)
        }

        fun forgetConsent() {
            consent = null
        }

        /** Start capture from remembered consent. False when there is none yet. */
        fun start(ctx: Context): Boolean {
            val c = consent ?: return false
            val intent = Intent(ctx, ScreenCaptureService::class.java).putExtra("data", Intent(c))
            return try {
                ctx.startForegroundService(intent)
                true
            } catch (e: Exception) {
                lastError = e.message ?: e.javaClass.simpleName
                false
            }
        }

        /** Safe stop: never starts the service, so it can never throw. */
        fun stop(ctx: Context) {
            runCatching { ctx.stopService(Intent(ctx, ScreenCaptureService::class.java)) }
        }

        /** Latest frame as a JPEG data URL, downscaled so it fits a prompt budget. */
        fun frameDataUrl(maxWidth: Int = 720, quality: Int = 65): String? {
            val bmp = latest ?: return null
            return runCatching {
                val scale = minOf(1f, maxWidth.toFloat() / bmp.width)
                val width = (bmp.width * scale).toInt().coerceAtLeast(1)
                val height = (bmp.height * scale).toInt().coerceAtLeast(1)
                val out = Bitmap.createScaledBitmap(bmp, width, height, true)
                val bytes = ByteArrayOutputStream()
                out.compress(Bitmap.CompressFormat.JPEG, quality, bytes)
                if (out !== bmp) out.recycle()
                "data:image/jpeg;base64," + Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)
            }.getOrNull()
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private var projection: MediaProjection? = null
    private var display: VirtualDisplay? = null
    private var reader: ImageReader? = null

    private val projectionCallback = object : MediaProjection.Callback() {
        override fun onStop() {
            // the user ended the share from the status bar — clean up quietly
            teardown()
            stopSelf()
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == "STOP") {
            stopSelf()
            return START_NOT_STICKY
        }

        val data = intent?.getParcelableExtra<Intent>("data") ?: consent
        if (data == null) {
            lastError = "no screen-share permission yet"
            stopSelf()
            return START_NOT_STICKY
        }

        return try {
            // hold the projection type *and* the permission, in that order, or
            // Android 14 refuses the foreground service
            startForeground(NOTIF_ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
            if (projection == null) beginScreenShare(data)
            START_STICKY
        } catch (e: Exception) {
            lastError = e.message ?: e.javaClass.simpleName
            stopSelf()
            START_NOT_STICKY
        }
    }

    private fun beginScreenShare(data: Intent) {
        val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        // a stored consent Intent was produced by a RESULT_OK, so the code is known
        val mp = mpm.getMediaProjection(Activity.RESULT_OK, data)
        if (mp == null) {
            lastError = "the system refused the screen-share token"
            stopSelf()
            return
        }

        // rule 2: callback first, display second
        mp.registerCallback(projectionCallback, main)
        projection = mp

        val metrics = DisplayMetrics()
        @Suppress("DEPRECATION")
        (getSystemService(Context.WINDOW_SERVICE) as android.view.WindowManager).defaultDisplay.getRealMetrics(metrics)

        val width = metrics.widthPixels.takeIf { it > 0 } ?: 1080
        val height = metrics.heightPixels.takeIf { it > 0 } ?: 1920
        val dpi = metrics.densityDpi.takeIf { it > 0 } ?: 320

        val r = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2)
        r.setOnImageAvailableListener({ source ->
            val image: Image? = try {
                source.acquireLatestImage()
            } catch (_: Exception) {
                null
            }
            if (image == null) return@setOnImageAvailableListener
            try {
                val plane = image.planes[0]
                val pixelStride = plane.pixelStride
                val rowStride = plane.rowStride
                val padded = rowStride / pixelStride
                val paddedBitmap = Bitmap.createBitmap(padded, image.height, Bitmap.Config.ARGB_8888)
                paddedBitmap.copyPixelsFromBuffer(plane.buffer)
                val cropped = Bitmap.createBitmap(paddedBitmap, 0, 0, minOf(width, padded), image.height)
                latest = cropped
                if (cropped !== paddedBitmap) paddedBitmap.recycle()
            } catch (_: Exception) {
                // a torn frame is not worth a crash; the next one will do
            } finally {
                image.close()
            }
        }, main)
        reader = r

        display = mp.createVirtualDisplay(
            "nick-capture",
            width,
            height,
            dpi,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            r.surface,
            null,
            null,
        )
        running = display != null
    }

    private fun teardown() {
        running = false
        latest = null
        runCatching { display?.release() }
        runCatching { reader?.close() }
        runCatching { projection?.unregisterCallback(projectionCallback) }
        runCatching { projection?.stop() }
        display = null
        reader = null
        projection = null
    }

    private fun notification(): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL, "Screen share", NotificationManager.IMPORTANCE_LOW),
            )
        }
        return Notification.Builder(this, CHANNEL)
            .setContentTitle("Nick can see your screen")
            .setContentText("Settings → Access to switch it off.")
            .setSmallIcon(android.R.drawable.ic_menu_view)
            .setOngoing(true)
            .build()
    }

    override fun onDestroy() {
        teardown()
        super.onDestroy()
    }
}

package com.nickvoice.screen

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import android.speech.tts.TextToSpeech
import androidx.core.app.NotificationCompat
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import com.nickvoice.MainActivity
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import java.util.Locale

/** User-started, in-memory OCR session. No image or recognized text is saved or uploaded by this service. */
class ScreenSessionService : Service() {
    companion object {
        const val START = "com.nickvoice.screen.START"
        const val STOP = "com.nickvoice.screen.STOP"
        const val READ = "com.nickvoice.screen.READ"
        const val RESULT_CODE = "result_code"
        const val RESULT_DATA = "result_data"
        private const val CHANNEL = "screen_session"
        private const val ID = 704
        private val activeState = MutableStateFlow(false)
        val active: StateFlow<Boolean> = activeState
    }

    private val handler = Handler(Looper.getMainLooper())
    private var projection: MediaProjection? = null
    private var display: VirtualDisplay? = null
    private var reader: ImageReader? = null
    private var recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)
    private var speech: TextToSpeech? = null
    private var speechReady = false
    private var text = ""
    private var textTime = 0L
    private var busy = false
    private var lastFrame = 0L
    private var generation = 0
    private var stopping = false
    private var receiverRegistered = false
    private var captureVisible = true
    private val safetyWatchdog = object : Runnable {
        override fun run() {
            if (stopping) return
            if (isLocked() || !notificationsVisible()) { stopSession(); return }
            handler.postDelayed(this, 5000)
        }
    }
    private val sessionTimeout = Runnable { stopSession() }
    private val lockReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) { stopSession() }
    }
    private val projectionCallback = object : MediaProjection.Callback() {
        override fun onStop() { stopSession() }
        override fun onCapturedContentVisibilityChanged(isVisible: Boolean) {
            captureVisible = isVisible
            if (!isVisible) { generation++; text = ""; textTime = 0L; busy = false; speech?.stop() }
        }
        override fun onCapturedContentResize(width: Int, height: Int) {
            if (Build.VERSION.SDK_INT >= 34 && width > 0 && height > 0 && projection != null && !stopping) resize(width, height)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            STOP -> stopSession()
            READ -> readCurrentText()
            START -> {
                if (projection != null || stopping) return START_NOT_STICKY
                startSession(intent)
            }
            else -> stopSession()
        }
        return START_NOT_STICKY
    }

    private fun startSession(intent: Intent) {
        val data: Intent? = if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(RESULT_DATA, Intent::class.java)
            else @Suppress("DEPRECATION") intent.getParcelableExtra(RESULT_DATA)
        if (data == null || intent.getIntExtra(RESULT_CODE, 0) != android.app.Activity.RESULT_OK || isLocked()) {
            stopSession(); return
        }
        try {
            createChannel()
            if (Build.VERSION.SDK_INT >= 34) startForeground(ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
            else startForeground(ID, notification())
            val manager = getSystemService(MediaProjectionManager::class.java)
            val p = manager.getMediaProjection(android.app.Activity.RESULT_OK, data) ?: run { stopSession(); return }
            projection = p
            p.registerCallback(projectionCallback, handler)
            registerReceiver(lockReceiver, IntentFilter(Intent.ACTION_SCREEN_OFF))
            receiverRegistered = true
            speech = TextToSpeech(this) { speechReady = it == TextToSpeech.SUCCESS }
            @Suppress("DEPRECATION") val metrics = resources.displayMetrics
            val width = metrics.widthPixels.coerceAtLeast(1)
            val height = metrics.heightPixels.coerceAtLeast(1)
            reader = makeReader(width, height)
            display = p.createVirtualDisplay("Nick Voice screen session", width, height, metrics.densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, reader!!.surface, null, handler)
            if (display == null) { stopSession(); return }
            activeState.value = true
            handler.postDelayed(sessionTimeout, 30 * 60 * 1000L)
            handler.postDelayed(safetyWatchdog, 5000)
        } catch (_: Exception) { stopSession() }
    }

    private fun makeReader(width: Int, height: Int): ImageReader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2).apply {
        setOnImageAvailableListener({ source ->
            val image = try { source.acquireLatestImage() } catch (_: Exception) { null } ?: return@setOnImageAvailableListener
            try {
                if (stopping || !captureVisible) return@setOnImageAvailableListener
                if (isLocked() || !notificationsVisible()) { stopSession(); return@setOnImageAvailableListener }
                if (busy || SystemClock.elapsedRealtime() - lastFrame < 3000) return@setOnImageAvailableListener
                lastFrame = SystemClock.elapsedRealtime()
                val plane = image.planes.firstOrNull() ?: return@setOnImageAvailableListener
                val stride = plane.pixelStride
                if (!ScreenTextPolicy.frameAllowed(image.width, image.height, plane.rowStride, stride)) return@setOnImageAvailableListener
                val paddedWidth = plane.rowStride / stride
                val padded = Bitmap.createBitmap(paddedWidth, image.height, Bitmap.Config.ARGB_8888)
                try {
                    padded.copyPixelsFromBuffer(plane.buffer)
                    val bitmap = Bitmap.createBitmap(padded, 0, 0, image.width, image.height)
                    if (bitmap !== padded) padded.recycle()
                    busy = true
                    val token = generation
                    try {
                        recognizer.process(InputImage.fromBitmap(bitmap, 0))
                            .addOnSuccessListener { result -> if (token == generation && !stopping) { text = ScreenTextPolicy.boundedText(result.text); textTime = SystemClock.elapsedRealtime() } }
                            .addOnFailureListener { if (token == generation) text = "" }
                            .addOnCompleteListener { bitmap.recycle(); if (token == generation) busy = false }
                    } catch (_: Exception) { bitmap.recycle(); busy = false }
                } catch (_: Exception) { if (!padded.isRecycled) padded.recycle() }
            } finally { image.close() }
        }, handler)
    }

    private fun resize(width: Int, height: Int) {
        if (width > 8192 || height > 8192 || width.toLong() * height > 8_000_000) { stopSession(); return }
        try {
            generation++; text = ""; textTime = 0L; busy = false
            val next = makeReader(width, height)
            val old = reader
            display?.resize(width, height, resources.displayMetrics.densityDpi)
            display?.surface = next.surface
            reader = next
            old?.close()
        } catch (_: Exception) { stopSession() }
    }

    private fun readCurrentText() {
        if (!activeState.value || isLocked() || !captureVisible || !speechReady) return
        val tts = speech ?: return
        if (tts.isSpeaking) { tts.stop(); return }
        tts.language = Locale.getDefault()
        val result = if (!ScreenTextPolicy.recent(textTime, SystemClock.elapsedRealtime())) "No recent readable text. Wait a moment or choose a screen with text."
            else text.ifBlank { "No readable text was found on the recent screen." }
        tts.speak(result, TextToSpeech.QUEUE_FLUSH, null, "screen_text")
    }

    private fun isLocked(): Boolean = getSystemService(KeyguardManager::class.java).isDeviceLocked

    private fun notificationsVisible(): Boolean {
        val manager = getSystemService(NotificationManager::class.java)
        val channel = manager.getNotificationChannel(CHANNEL) ?: return false
        return manager.areNotificationsEnabled() && channel.importance != NotificationManager.IMPORTANCE_NONE
    }
    private fun createChannel() {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "Screen session", NotificationManager.IMPORTANCE_LOW))
        check(manager.areNotificationsEnabled() && manager.getNotificationChannel(CHANNEL).importance != NotificationManager.IMPORTANCE_NONE)
    }
    private fun notification(): Notification {
        fun action(action: String, request: Int): PendingIntent = PendingIntent.getService(this, request,
            Intent(this, ScreenSessionService::class.java).setAction(action), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val open = PendingIntent.getActivity(this, 703, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_menu_view)
            .setContentTitle("Nick Voice screen session is active")
            .setContentText("On-device text reading. Tap Read text or Stop.")
            .setOngoing(true).setOnlyAlertOnce(true).setLocalOnly(true).setVisibility(NotificationCompat.VISIBILITY_SECRET).setContentIntent(open)
            .addAction(0, "Read text", action(READ, 701))
            .addAction(0, "Stop", action(STOP, 702)).build()
    }

    private fun stopSession() {
        if (stopping) return
        stopping = true
        handler.removeCallbacks(sessionTimeout)
        handler.removeCallbacks(safetyWatchdog)
        activeState.value = false
        generation++
        text = ""; textTime = 0L
        speechReady = false
        speech?.stop(); speech?.shutdown(); speech = null
        if (receiverRegistered) { unregisterReceiver(lockReceiver); receiverRegistered = false }
        display?.release(); display = null
        reader?.close(); reader = null
        projection?.unregisterCallback(projectionCallback)
        projection?.stop(); projection = null
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }
    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        if (Build.VERSION.SDK_INT < 34 && projection != null && !stopping) {
            val metrics = resources.displayMetrics
            resize(metrics.widthPixels, metrics.heightPixels)
        }
    }
    override fun onDestroy() {
        stopSession()
        recognizer.close()
        super.onDestroy()
    }
}

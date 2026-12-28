package com.nick.bridge

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.TextView

/**
 * The button that is always there.
 *
 * Gemini Live is not a screen you go back to; it is a thing you press, wherever you are. This
 * is the same idea with one deliberate difference: **it listens only between the press and the
 * end of the sentence.** No open microphone in a room, no stray television commands — the
 * bubble is silent until a finger touches it, and silent again once the answer is spoken.
 *
 * The work itself happens in `VoiceService`, which already owns the recogniser, the command
 * loop and the voice. The bubble is a switch with a face: 🎤 idle, … listening, ● working,
 * 🔊 speaking.
 */
class BubbleService : Service() {

    private lateinit var wm: WindowManager
    private var bubble: TextView? = null
    private lateinit var params: WindowManager.LayoutParams
    private val main = Handler(Looper.getMainLooper())

    private val paint = object : Runnable {
        override fun run() {
            paintBubble()
            main.postDelayed(this, 700)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        startForeground(NOTIF, notification())
        if (!Settings.canDrawOverlays(this)) {
            // nothing to draw on: say so once instead of dying quietly
            android.widget.Toast
                .makeText(this, "Allow \"display over other apps\" for Nick first", android.widget.Toast.LENGTH_LONG)
                .show()
            stopSelf()
            return
        }
        addBubble()
        main.post(paint)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_HIDE) {
            NickPrefs.setBubble(this, false)
            stopSelf()
            return START_NOT_STICKY
        }
        return START_STICKY
    }

    /* ------------------------------------------------------------------ the face */

    private fun addBubble() {
        val size = (56 * resources.displayMetrics.density).toInt()
        val view = TextView(this).apply {
            text = "🎤"
            textSize = 22f
            gravity = Gravity.CENTER
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.parseColor("#111318"))
                setStroke((2 * resources.displayMetrics.density).toInt(), Color.parseColor("#3f4652"))
            }
            contentDescription = "Talk to Nick"
            elevation = 12f
        }
        params = WindowManager.LayoutParams(
            size,
            size,
            if (Build.VERSION.SDK_INT >= 26) {
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            } else {
                @Suppress("DEPRECATION")
                WindowManager.LayoutParams.TYPE_PHONE
            },
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = resources.displayMetrics.widthPixels - size - (16 * resources.displayMetrics.density).toInt()
            y = resources.displayMetrics.heightPixels / 2
        }

        // drag to move, tap to talk, long-press to put it away
        var downX = 0f
        var downY = 0f
        var startX = 0
        var startY = 0
        var dragged = false
        var downAt = 0L
        view.setOnTouchListener { _, event ->
            when (event.action) {
                MotionEvent.ACTION_DOWN -> {
                    downX = event.rawX
                    downY = event.rawY
                    startX = params.x
                    startY = params.y
                    dragged = false
                    downAt = System.currentTimeMillis()
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = event.rawX - downX
                    val dy = event.rawY - downY
                    if (kotlin.math.abs(dx) > 12 || kotlin.math.abs(dy) > 12) dragged = true
                    params.x = (startX + dx).toInt()
                    params.y = (startY + dy).toInt()
                    runCatching { wm.updateViewLayout(view, params) }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (dragged) {
                        paintBubble()
                    } else if (System.currentTimeMillis() - downAt > 650) {
                        NickPrefs.setBubble(this, false)
                        stopSelf()
                    } else {
                        talk()
                    }
                    true
                }
                else -> false
            }
        }

        bubble = view
        runCatching { wm.addView(view, params) }
    }

    /** one tap: open the microphone for one sentence, then close it again */
    private fun talk() {
        bubble?.performHapticFeedback(android.view.HapticFeedbackConstants.VIRTUAL_KEY)
        if (NickPrefs.url(this) == null) {
            android.widget.Toast.makeText(this, "Connect Nick to the server first", android.widget.Toast.LENGTH_SHORT).show()
            return
        }
        VoiceService.listenOnce(this)
    }

    private fun paintBubble() {
        val view = bubble ?: return
        val (face, colour) = when (VoiceService.state) {
            VoiceService.State.IDLE_WAKE_LISTENING,
            VoiceService.State.STARTING,
            VoiceService.State.COMMAND_CAPTURE_START,
            VoiceService.State.COMMAND_AUDIO_RECEIVED,
            VoiceService.State.EXACT_WAKE_DETECTED,
            VoiceService.State.SPEECH_RECOGNITION -> "…" to "#1f2937"
            VoiceService.State.COMMAND_INTERPRETATION,
            VoiceService.State.ACTION_EXECUTION,
            VoiceService.State.ACKNOWLEDGMENT -> "●" to "#1f2937"
            VoiceService.State.RESULT_CONFIRMATION -> "🔊" to "#111318"
            // the bubble must not say "listening" while the microphone is switched off
            VoiceService.State.MICROPHONE_OFF -> "🔇" to "#111318"
            else -> "🎤" to "#111318"
        }
        if (view.text != face) {
            view.text = face
            view.contentDescription = when (face) {
                "…" -> "Nick is listening"
                "●" -> "Nick is working"
                "🔊" -> "Nick is answering"
                "🔇" -> "Nick's microphone is off"
                else -> "Talk to Nick"
            }
        }
        (view.background as? GradientDrawable)?.setColor(Color.parseColor(colour))
    }

    /* -------------------------------------------------------------- notification */

    private fun notification(): Notification {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 26 && manager.getNotificationChannel(CHANNEL) == null) {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL, "Nick's floating button", NotificationManager.IMPORTANCE_MIN).apply {
                    description = "Keeps the button available over other apps. Nothing is recorded."
                    setShowBadge(false)
                },
            )
        }
        val hide = PendingIntent.getService(
            this, 0,
            Intent(this, BubbleService::class.java).setAction(ACTION_HIDE),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("Nick's button is on screen")
            .setContentText("Tap it to talk. Long-press it to put it away.")
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null, "Put it away", hide).build())
            .build()
    }

    override fun onDestroy() {
        main.removeCallbacksAndMessages(null)
        bubble?.let { runCatching { wm.removeView(it) } }
        bubble = null
        super.onDestroy()
    }

    companion object {
        private const val CHANNEL = "nick_bubble"
        private const val NOTIF = 4312
        private const val ACTION_HIDE = "com.nick.bridge.bubble.HIDE"

        fun show(ctx: Context) {
            val intent = Intent(ctx, BubbleService::class.java)
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(intent) else ctx.startService(intent)
        }

        fun hide(ctx: Context) {
            ctx.stopService(Intent(ctx, BubbleService::class.java))
        }

        fun canShow(ctx: Context): Boolean = Settings.canDrawOverlays(ctx)

        @Suppress("unused")
        private fun unusedView(view: View) = view
    }
}

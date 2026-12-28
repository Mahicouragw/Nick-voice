package com.nick.bridge

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build

/**
 * "Always listen" has to survive the phone, not just the app.
 *
 * Indian phones — Xiaomi, Realme, Oppo, Vivo — kill foreground services far more
 * aggressively than the documentation suggests, and a swipe from the recent-apps list is
 * enough on some of them. Nothing the app can do prevents that; what it can do is come
 * back, which is the difference between "it stopped working" and "it kept working".
 */
object VoiceRestart {

    /** one ping in a few seconds: enough to restart after a kill, invisible otherwise */
    fun schedule(ctx: Context, delayMs: Long = 3_000) {
        if (!NickPrefs.listening(ctx)) return
        val alarm = ctx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
        val pending = PendingIntent.getBroadcast(
            ctx,
            77,
            Intent(ctx, RestartReceiver::class.java).setAction(RestartReceiver.ACTION),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val at = System.currentTimeMillis() + delayMs
        // Android 12 refuses exact alarms without a permission this app should not ask
        // for, so an inexact one is the fallback: a few seconds late is still "it came
        // back", and that is the whole point
        val exact = runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) alarm.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pending)
            else alarm.setExact(AlarmManager.RTC_WAKEUP, at, pending)
        }.isSuccess
        if (!exact) runCatching { alarm.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pending) }
    }

    fun cancel(ctx: Context) {
        val alarm = ctx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
        val pending = PendingIntent.getBroadcast(
            ctx,
            77,
            Intent(ctx, RestartReceiver::class.java).setAction(RestartReceiver.ACTION),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        runCatching { alarm.cancel(pending) }
    }
}

/** The alarm's landing place: start listening again if that is still what was asked. */
class RestartReceiver : BroadcastReceiver() {
    companion object {
        const val ACTION = "com.nick.bridge.voice.RESTART"
    }

    override fun onReceive(context: Context, intent: Intent?) {
        if (!NickPrefs.listening(context)) return
        if (VoiceService.running) return
        /**
         * A restart from an alarm is a background start, and Android 14+ may refuse a
         * microphone foreground service started that way. [VoiceService.start] catches the
         * refusal, records it and clears the intention, so the app never sits claiming to
         * listen with no microphone. Nothing is retried in a loop: a loop of refused starts is
         * a battery drain and a lie at the same time.
         */
        VoiceService.start(context)
    }
}

package com.nick.bridge

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import kotlin.math.PI
import kotlin.math.exp
import kotlin.math.sin

/**
 * The one sound Nick makes — generated, not sampled.
 *
 * The old version played Android's own notification beeps (`TONE_PROP_BEEP2`,
 * `TONE_PROP_PROMPT`). Those are the "ting ting" everybody recognises from a system dialog:
 * two identical pips, once when the name is heard and again when the command is taken, and a
 * third pair when the answer lands. It made Nick sound like an error message.
 *
 * What a person actually needs is *one* soft rising chime at the moment the request is taken,
 * so they know the sentence landed while the answer is still being worked out. That is a
 * short two-note glissando written here as PCM and played through an AudioTrack — nothing
 * sampled, nothing borrowed from the system, no second beep when the work finishes.
 *
 * Everything below is free of assets: the samples are computed at runtime.
 */
object Sounds {

    private const val RATE = 44_100

    /** 0..100, from the app's own setting */
    @Volatile private var volume = 65

    /** one chime at a time — "Nick" followed by a command is still one request */
    @Volatile private var lastChime = 0L

    private var track: AudioTrack? = null

    fun setVolume(percent: Int) {
        volume = percent.coerceIn(0, 100)
    }

    fun release() {
        runCatching { track?.release() }
        track = null
    }

    /** A synthetic two-note chime: A4 then E5, 70 ms each, exponential decay, soft attack. */
    private fun samples(): ShortArray {
        val notes = doubleArrayOf(440.0, 659.25)
        val per = 0.085
        val gap = 0.012
        val totalSec = notes.size * (per + gap)
        val out = ShortArray((RATE * totalSec).toInt())
        var at = 0
        for (freq in notes) {
            val n = (RATE * per).toInt()
            for (i in 0 until n) {
                val t = i.toDouble() / RATE
                // 6 ms attack so it does not click, then a smooth decay
                val attack = (t / 0.006).coerceAtMost(1.0)
                val envelope = attack * exp(-7.0 * t / per)
                // a quiet octave above keeps it from sounding like a test tone
                val wave = sin(2 * PI * freq * t) * 0.85 + sin(4 * PI * freq * t) * 0.15
                val v = (wave * envelope * 0.42 * Short.MAX_VALUE).toInt()
                if (at + i < out.size) out[at + i] = v.coerceIn(-32768, 32767).toShort()
            }
            at += n + (RATE * gap).toInt()
        }
        return out
    }

    private fun play(force: Boolean = false) {
        if (volume <= 0) return
        val now = System.currentTimeMillis()
        if (!force && now - lastChime < 700) return
        lastChime = now
        Thread {
            runCatching {
                val pcm = samples()
                if (track == null) {
                    val made = AudioTrack.Builder()
                        .setAudioAttributes(
                            AudioAttributes.Builder()
                                .setUsage(AudioAttributes.USAGE_ASSISTANT)
                                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                                .build(),
                        )
                        .setAudioFormat(
                            AudioFormat.Builder()
                                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                                .setSampleRate(RATE)
                                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                                .build(),
                        )
                        .setTransferMode(AudioTrack.MODE_STATIC)
                        .setBufferSizeInBytes(pcm.size * 2)
                        .build()
                    track = made
                }
                val t = track ?: return@runCatching
                t.stop()
                t.write(pcm, 0, pcm.size)
                t.setVolume((volume / 100f) * 0.9f)
                t.play()
            }
        }.start()
    }

    /** The only sound: the request was taken. Called once, at the start of the request. */
    fun start() = play()

    /** The name alone is answered by the chime above — never a second pip. */
    fun wake() = Unit

    /** Never a "ting" at the end: the answer is the end. */
    fun done() = Unit

    /** A failure is spoken, not beeped. */
    fun failed() = Unit

    /** For Settings, where the person pressed a button and expects to hear the result. */
    fun preview() = play(force = true)
}

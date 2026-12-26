package com.nick.bridge

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import kotlin.math.PI
import kotlin.math.exp
import kotlin.math.sin

/**
 * One soft "tink" when a request starts — generated here, not borrowed from the phone.
 *
 * The complaint, in order, was: the device's own ting-ting (two notification beeps) — no; a
 * loud two-note chime — no; every tone at all — no; and then, plainly: *the kind Gemini and
 * ChatGPT make before they start, that is what I want, but not the ones on the device.*
 *
 * So this is the quiet one. A single note, 60 ms, exponential decay, a 4 ms attack so it does
 * not click, at half the volume of the old chime — the sound of a device noticing you, not of
 * a microwave finishing. It is computed as PCM at runtime and played through an AudioTrack:
 * not the system's notification tone, and no audio asset from anywhere. It plays once, when a request is taken,
 * and never again during that request.
 */
object Sounds {

    private const val RATE = 44_100

    /** 0..100, from the app's own setting */
    @Volatile private var volume = 45

    /** one tink at a time — a name followed by a command is still one request */
    @Volatile private var lastChime = 0L

    private var track: AudioTrack? = null

    fun setVolume(percent: Int) {
        volume = percent.coerceIn(0, 100)
    }

    fun release() {
        runCatching { track?.release() }
        track = null
    }

    /** A single soft note: E6, 60 ms, decayed — a tap on glass, not a beep. */
    private fun samples(): ShortArray {
        val freq = 1318.5
        val seconds = 0.06
        val n = (RATE * seconds).toInt()
        val out = ShortArray(n)
        for (i in 0 until n) {
            val t = i.toDouble() / RATE
            val attack = (t / 0.004).coerceAtMost(1.0)
            val envelope = attack * exp(-9.0 * t / seconds)
            val wave = sin(2 * PI * freq * t) * 0.8 + sin(4 * PI * freq * t) * 0.2
            out[i] = (wave * envelope * 0.30 * Short.MAX_VALUE).toInt().coerceIn(-32768, 32767).toShort()
        }
        return out
    }

    private fun play(force: Boolean = false) {
        if (volume <= 0) return
        val now = System.currentTimeMillis()
        if (!force && now - lastChime < 900) return
        lastChime = now
        Thread {
            runCatching {
                val pcm = samples()
                if (track == null) {
                    track = AudioTrack.Builder()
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
                }
                val t = track ?: return@runCatching
                t.stop()
                t.write(pcm, 0, pcm.size)
                t.setVolume((volume / 100f) * 0.7f)
                t.play()
            }
        }.start()
    }

    /** The request was taken. The only sound in the app. */
    fun start() = play()

    /** The name alone is not a second request, so it is not a second tink. */
    fun wake() = Unit

    /** Nothing at the end: the answer is the end of the request. */
    fun done() = Unit

    /** A failure is spoken, not beeped. */
    fun failed() = Unit

    /** Settings only: the person pressed a button, so they deserve to hear it once. */
    fun preview() = play(force = true)
}

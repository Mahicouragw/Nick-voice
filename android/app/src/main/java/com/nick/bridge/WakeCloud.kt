package com.nick.bridge

import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Handler
import android.os.Looper
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.sqrt

/**
 * The online wake word, without the phone's speech service chime.
 *
 * The phone's `SpeechRecognizer` plays a short two-tone chime every time it is started. A
 * wake-word loop starts it again after every silent timeout — roughly once a second — and
 * that is the endless "tidin, tidin" the person heard while reading or watching videos.
 * Starting it less often is not a fix; the chime has to stop existing.
 *
 * So the microphone is opened here with `AudioRecord` (no sound at all), the audio is kept
 * on the phone until somebody actually speaks, and only then is a short WAV clip sent to
 * this app's own server, which asks Whisper for the words. The phrase is matched with the
 * same strict [WakeWord.wakeAtFront] rule as everywhere else, and a request said in the
 * same breath ("Nivaro, open YouTube") is passed on with the wake.
 *
 * Rules kept from [WakeEars]:
 *  1. One owner of the microphone: the service pauses this before any command capture,
 *     before it speaks, and before the on-device spotter runs.
 *  2. Never fake listening: [diag] says what is really happening, and an unreachable server
 *     is reported and retried with a pause instead of spinning.
 *  3. Never upload silence: a clip is sent only when the local loudness check sees a voice.
 */
object WakeCloud {
    private const val RATE = 16_000
    private const val FRAME_MS = 100
    private const val FRAME = RATE * FRAME_MS / 1000       // 1600 samples, 100 ms
    private const val PREROLL_FRAMES = 4                   // 400 ms before the voice starts
    private const val SILENCE_FRAMES = 4                   // 400 ms of quiet ends a sentence
    private const val MAX_FRAMES = 35                      // 3.5 s is enough for a wake phrase
    private const val SPEECH_PEAK = 0.02                   // a voice in the same room
    private const val RETRY_MS = 6_000L                    // pause uploads after a server error
    private const val DEBOUNCE_MS = 2_000L

    @Volatile var ready = false
        private set

    /** What the online ears are doing, for the notification and Diagnostics. */
    @Volatile var diag = "not started"
        private set

    /** The last words the server heard, for Diagnostics only. */
    @Volatile var heard = ""
        private set

    private val running = AtomicBoolean(false)
    private val uploading = AtomicBoolean(false)
    @Volatile private var wanted = false
    @Volatile private var thread: Thread? = null
    @Volatile private var onWake: ((String?) -> Unit)? = null
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var lastDetection = 0L
    @Volatile private var pauseUploadUntil = 0L

    /** Is there a server to ask? A saved URL is enough; it need not be connected yet. */
    fun available(ctx: Context): Boolean = !NickPrefs.url(ctx).isNullOrBlank()

    /** Is the capture loop holding the microphone right now? */
    fun engineActive(): Boolean = running.get()

    fun start(ctx: Context, wake: (String?) -> Unit) {
        onWake = wake
        wanted = true
        if (running.get() || thread?.isAlive == true) return
        val app = ctx.applicationContext
        val saved = NickPrefs.url(app)
        if (saved.isNullOrBlank()) {
            diag = "no server saved"
            return
        }
        val base = AgentHttp.base(saved)
        ready = true
        diag = "waiting for the wake word (online)"
        val t = Thread({ loop(app, base, NickPrefs.wakeWord(app)) }, "nick-wake-cloud")
        thread = t
        t.start()
    }

    /** Let go of the microphone. Called before the recogniser, before speech, on a pass. */
    fun pause() {
        wanted = false
        running.set(false)
        val t = thread
        thread = null
        if (t != null && t !== Thread.currentThread()) runCatching { t.join(600) }
        if (ready) diag = "paused"
    }

    fun stop() {
        pause()
        ready = false
        diag = "stopped"
    }

    /* ------------------------------------------------------------------ the loop */

    private fun loop(app: Context, base: String, wake: String) {
        if (running.getAndSet(true)) return
        var backoff = 250L
        try {
            while (running.get() && wanted) {
                val mic = open()
                if (mic == null) {
                    diag = "the microphone would not open"
                    Wake.failed("the online spotter could not open the microphone")
                    Thread.sleep(backoff)
                    backoff = (backoff * 2).coerceAtMost(4_000)
                    continue
                }
                try {
                    Wake.opening("online spotter")
                    mic.startRecording()
                    if (mic.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
                        diag = "the microphone did not start recording"
                        Thread.sleep(backoff)
                        backoff = (backoff * 2).coerceAtMost(4_000)
                        continue
                    }
                    diag = "waiting for the wake word (online)"
                    backoff = 250L

                    val frame = ShortArray(FRAME)
                    val pre = ArrayDeque<ShortArray>()
                    var utterance: MutableList<ShortArray>? = null
                    var silence = 0

                    while (running.get() && wanted) {
                        val n = mic.read(frame, 0, frame.size)
                        if (n <= 0) {
                            diag = "the microphone returned nothing ($n)"
                            Wake.failed("the online spotter heard nothing ($n)")
                            break
                        }
                        Wake.frame()
                        val chunk = frame.copyOf(n)
                        val loud = rms(chunk) >= SPEECH_PEAK

                        if (utterance == null) {
                            pre.addLast(chunk)
                            while (pre.size > PREROLL_FRAMES) pre.removeFirst()
                            if (loud) {
                                utterance = ArrayList(pre)
                                pre.clear()
                                silence = 0
                            }
                        } else {
                            utterance.add(chunk)
                            if (loud) silence = 0 else silence += 1
                            if (silence >= SILENCE_FRAMES || utterance.size >= MAX_FRAMES) {
                                val clip = utterance
                                utterance = null
                                pre.clear()
                                val now = System.currentTimeMillis()
                                if (now >= pauseUploadUntil && now - lastDetection >= DEBOUNCE_MS) {
                                    submit(base, clip, wake)
                                }
                            }
                        }
                    }
                } finally {
                    runCatching { mic.stop() }
                    runCatching { mic.release() }
                }
            }
        } catch (err: Throwable) {
            diag = "online ears stopped: ${(err.message ?: err.javaClass.simpleName).take(60)}"
            Wake.failed("online ears stopped: ${(err.message ?: err.javaClass.simpleName).take(80)}")
        } finally {
            if (!running.get()) diag = "paused"
        }
    }

    /** Send one short clip and look at the words. Only one upload runs at a time. */
    private fun submit(base: String, frames: List<ShortArray>, wake: String) {
        if (!uploading.compareAndSet(false, true)) return
        val wav = wav(frames)
        Thread({
            try {
                val text = AgentHttp.transcribe(base, wav)
                if (!wanted || !running.get()) return@Thread
                if (text == null) {
                    pauseUploadUntil = System.currentTimeMillis() + RETRY_MS
                    diag = "online wake unavailable — tap 🎤 or retry shortly"
                    return@Thread
                }
                if (text.isBlank()) return@Thread
                heard = text.take(60)
                val (front, rest) = WakeWord.wakeAtFront(text, wake)
                if (!front) {
                    diag = "heard: \"${text.take(40)}\""
                    return@Thread
                }
                val now = System.currentTimeMillis()
                if (now - lastDetection < DEBOUNCE_MS) return@Thread
                lastDetection = now
                val command = rest.trim().takeIf { it.isNotEmpty() && !WakeWord.isFiller(it) }
                running.set(false)
                diag = "heard: \"${text.take(60)}\" (online)"
                Wake.heard(text.take(60))
                Wake.detected("$wake (online)")
                main.post { if (wanted) onWake?.invoke(command) }
            } catch (err: Throwable) {
                pauseUploadUntil = System.currentTimeMillis() + RETRY_MS
                diag = "online wake error: ${(err.message ?: err.javaClass.simpleName).take(50)}"
            } finally {
                uploading.set(false)
            }
        }, "nick-wake-upload").start()
    }

    private fun rms(samples: ShortArray): Double {
        if (samples.isEmpty()) return 0.0
        var sum = 0.0
        for (s in samples) {
            val v = s.toDouble() / 32768.0
            sum += v * v
        }
        return sqrt(sum / samples.size)
    }

    /** A 44-byte RIFF header and 16-bit mono PCM — what the server's Whisper call takes. */
    private fun wav(frames: List<ShortArray>): ByteArray {
        var samples = 0
        for (f in frames) samples += f.size
        val dataSize = samples * 2
        val out = ByteArray(44 + dataSize)
        fun ascii(off: Int, s: String) { for (i in s.indices) out[off + i] = s[i].code.toByte() }
        fun intLe(off: Int, v: Int) {
            out[off] = (v and 0xFF).toByte()
            out[off + 1] = ((v shr 8) and 0xFF).toByte()
            out[off + 2] = ((v shr 16) and 0xFF).toByte()
            out[off + 3] = ((v shr 24) and 0xFF).toByte()
        }
        fun shortLe(off: Int, v: Int) {
            out[off] = (v and 0xFF).toByte()
            out[off + 1] = ((v shr 8) and 0xFF).toByte()
        }
        ascii(0, "RIFF"); intLe(4, 36 + dataSize); ascii(8, "WAVE")
        ascii(12, "fmt "); intLe(16, 16); shortLe(20, 1); shortLe(22, 1)
        intLe(24, RATE); intLe(28, RATE * 2); shortLe(32, 2); shortLe(34, 16)
        ascii(36, "data"); intLe(40, dataSize)
        var off = 44
        for (f in frames) {
            for (s in f) {
                shortLe(off, s.toInt())
                off += 2
            }
        }
        return out
    }

    private fun open(): AudioRecord? {
        val min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        if (min <= 0) return null
        val size = maxOf(min * 2, FRAME * 2 * 2)
        val record = runCatching {
            AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, size)
        }.getOrNull()
        if (record != null && record.state == AudioRecord.STATE_INITIALIZED) return record
        runCatching { record?.release() }
        return runCatching {
            AudioRecord(MediaRecorder.AudioSource.MIC, RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, size)
        }.getOrNull()?.takeIf { it.state == AudioRecord.STATE_INITIALIZED }
    }
}

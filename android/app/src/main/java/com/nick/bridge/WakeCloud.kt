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
 * Quiet ears: wake word and commands without the phone's speech service.
 *
 * The phone's `SpeechRecognizer` plays a short two-tone chime on every start, takes audio
 * focus (which ducks videos, music and TalkBack) and restarts after every silent timeout.
 * That was the endless "tidin, tidin" and the reason everything else on the phone sounded
 * wrong while Nick was listening.
 *
 * So the microphone is opened here with `AudioRecord` on the plain `MIC` source: no sound,
 * no call-mode audio routing, no focus request. Audio stays on the phone until somebody
 * actually speaks; then a WAV clip goes to this app's server, which asks Whisper for the
 * words. The same path handles a long question or command after the wake word.
 *
 * Rules:
 *  1. One owner of the microphone: the service pauses this before it speaks, before the
 *     on-device spotter runs, and before a command capture.
 *  2. Never fake listening: [diag] says what is really happening.
 *  3. Never upload silence: a clip is sent only when the local loudness check sees a voice.
 */
object WakeCloud {
    private const val RATE = 16_000
    private const val FRAME_MS = 100
    private const val FRAME = RATE * FRAME_MS / 1000       // 1600 samples, 100 ms
    private const val PREROLL_FRAMES = 8                   // 800 ms before the voice starts: the first word is kept
    private const val WAKE_SILENCE_FRAMES = 8              // 0.8 s pause ends a wake sentence
    private const val WAKE_MAX_FRAMES = 80                 // 8 s: wake word plus a short request
    private const val COMMAND_SILENCE_FRAMES = 10          // 1.0 s pause ends a long command — faster answer
    private const val COMMAND_MAX_MS = 30_000L             // a long question still fits
    private const val SPEECH_MIN = 0.008                   // a quiet voice, not only a loud one
    private const val SPEECH_MAX = 0.025                   // never let a loud room raise the gate higher
    private const val NOISE_START = 0.004                  // where the room noise estimate begins
    private const val GUARD_FRAMES = 3                     // 0.3 s at the start of a capture: no speaker tail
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
    private val capturingNow = AtomicBoolean(false)
    private val uploading = AtomicBoolean(false)
    @Volatile private var wanted = false
    @Volatile private var thread: Thread? = null
    @Volatile private var captureThread: Thread? = null
    @Volatile private var onWake: ((String?) -> Unit)? = null
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var lastDetection = 0L
    @Volatile private var pauseUploadUntil = 0L
    /** the server and wake phrase the running loop was opened with */
    @Volatile private var activeKey = ""

    /** Is there a server to ask? A saved URL is enough; it need not be connected yet. */
    fun available(ctx: Context): Boolean = !NickPrefs.url(ctx).isNullOrBlank()

    /** Is the capture loop holding the microphone right now? */
    fun engineActive(): Boolean = running.get() || capturingNow.get()

    /** Is a one-shot command capture running? */
    fun captureActive(): Boolean = capturingNow.get()

    fun start(ctx: Context, wake: (String?) -> Unit) {
        onWake = wake
        val app = ctx.applicationContext
        val saved = NickPrefs.url(app)
        if (saved.isNullOrBlank()) {
            wanted = false
            diag = "no server saved"
            return
        }
        val base = AgentHttp.base(saved)
        val phrase = NickPrefs.wakeWord(app)
        val key = "$base|$phrase"
        val busy = running.get() || thread?.isAlive == true || capturingNow.get()
        if (busy && activeKey == key) {
            wanted = true
            return
        }
        if (busy) {
            // The phrase or the server changed in Settings: reopen with the new rule.
            // Without this the loop kept matching the old phrase while Diagnostics
            // already showed the new one, so the wake word read as completely deaf.
            pause()
            diag = "reopening for the new settings"
        }
        wanted = true
        activeKey = key
        ready = true
        diag = "waiting for the wake word (online)"
        val t = Thread({ loop(app, base, phrase) }, "nick-wake-cloud")
        thread = t
        t.start()
    }

    /** Let go of the microphone. Called before the recogniser, before speech, on a pass. */
    fun pause() {
        wanted = false
        running.set(false)
        capturingNow.set(false)
        val t = thread
        thread = null
        if (t != null && t !== Thread.currentThread()) runCatching { t.join(600) }
        val c = captureThread
        captureThread = null
        if (c != null && c !== Thread.currentThread()) runCatching { c.join(600) }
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
                    Wake.working()
                    backoff = 250L

                    val frame = ShortArray(FRAME)
                    val pre = ArrayDeque<ShortArray>()
                    var utterance: MutableList<ShortArray>? = null
                    var silence = 0
                    // The gate follows the room: a quiet phone hears a normal voice, and a
                    // noisy room does not turn every sound into an upload. A fixed 0.02 was
                    // too high for a short word said at arm's length on some phones.
                    var noise = NOISE_START

                    while (running.get() && wanted) {
                        val n = mic.read(frame, 0, frame.size)
                        if (n <= 0) {
                            diag = "the microphone returned nothing ($n)"
                            Wake.failed("the online spotter heard nothing ($n)")
                            break
                        }
                        Wake.frame()
                        val chunk = frame.copyOf(n)
                        val level = rms(chunk)
                        val gate = (noise * 3.0).coerceIn(SPEECH_MIN, SPEECH_MAX)
                        val loud = level >= gate

                        if (utterance == null) {
                            if (!loud) noise = noise * 0.95 + level * 0.05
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
                            if (silence >= WAKE_SILENCE_FRAMES || utterance.size >= WAKE_MAX_FRAMES) {
                                val clip = utterance
                                utterance = null
                                pre.clear()
                                val now = System.currentTimeMillis()
                                if (now - lastDetection >= DEBOUNCE_MS) {
                                    // Even when the server's speech key is cooling down, send the
                                    // clip: submit() falls back to the on-device model instead.
                                    submit(app, base, clip, wake)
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

    /**
     * Record exactly one utterance for a command or a question, quietly.
     *
     * Ends after 1.5 s of silence or 30 s, whichever comes first, so a long natural question
     * is sent whole instead of being cut to the first few words. The callback receives the
     * transcript, "" when nobody spoke, or null when the server could not be asked.
     */
    fun capture(ctx: Context, maxMs: Long = COMMAND_MAX_MS, onText: (String?) -> Unit) {
        // one microphone owner: the wake loop lets go before this starts
        pause()
        val app = ctx.applicationContext
        val saved = NickPrefs.url(app)
        if (saved.isNullOrBlank()) {
            diag = "no server saved"
            main.post { onText(null) }
            return
        }
        val base = AgentHttp.base(saved)
        ready = true
        diag = "listening for you (online)"
        capturingNow.set(true)
        val cap = maxMs.coerceIn(3_000L, COMMAND_MAX_MS)
        val t = Thread({
            var mic: AudioRecord? = null
            var result: String? = null
            try {
                val rec = open()
                mic = rec
                if (rec == null) {
                    diag = "the microphone would not open"
                    result = null
                    return@Thread
                }
                rec.startRecording()
                if (rec.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
                    diag = "the microphone did not start recording"
                    result = null
                    return@Thread
                }
                Wake.opening("online command")
                Wake.working()
                diag = "listening for your command (online)"
                val maxFrames = (cap / FRAME_MS).toInt().coerceIn(20, (COMMAND_MAX_MS / FRAME_MS).toInt())
                val frame = ShortArray(FRAME)
                val pre = ArrayDeque<ShortArray>()
                val utterance = ArrayList<ShortArray>()
                var started = false
                var silence = 0
                var frames = 0
                var noise = NOISE_START
                var voiceFrames = 0                    // loud frames of the person, not of Nick's prompt
                while (capturingNow.get() && frames < maxFrames) {
                    val n = rec.read(frame, 0, frame.size)
                    if (n <= 0) {
                        diag = "the microphone returned nothing ($n)"
                        break
                    }
                    Wake.frame()
                    frames++
                    val chunk = frame.copyOf(n)
                    val level = rms(chunk)
                    val gate = (noise * 3.0).coerceIn(SPEECH_MIN, SPEECH_MAX)
                    val loud = level >= gate
                    if (!started) {
                        // Keep a ring of the last 800 ms, including the guard frames: if the
                        // person starts talking at once, the first word is still in the buffer
                        // when the trigger fires. The guard itself never starts the clip, so
                        // the tail of Nick's prompt cannot become the command.
                        pre.addLast(chunk)
                        while (pre.size > PREROLL_FRAMES) pre.removeFirst()
                        if (frames <= GUARD_FRAMES) continue
                        if (!loud) noise = noise * 0.95 + level * 0.05
                        if (loud) {
                            started = true
                            voiceFrames = 1
                            utterance.addAll(pre)
                            pre.clear()
                            silence = 0
                        }
                    } else {
                        utterance.add(chunk)
                        if (loud) {
                            silence = 0
                            voiceFrames++
                        } else silence += 1
                        // 0.2 s of real speech at least, before 1.0 s of silence can end it
                        if (silence >= COMMAND_SILENCE_FRAMES && voiceFrames >= 2) break
                    }
                }
                if (!capturingNow.get()) {
                    result = ""
                    return@Thread
                }
                if (!started || utterance.isEmpty()) {
                    diag = "heard no speech"
                    result = ""
                    return@Thread
                }
                val wav = wav(utterance)
                var text: String? = null
                if (System.currentTimeMillis() >= pauseUploadUntil) {
                    // a command is not the wake word: no name hint here, so the words are the
                    // person's sentence and not "Shop ..." from the prompt
                    // Tell the server the language of the conversation (Telugu, Hindi, ...)
                    // so the person's sentence comes back in that language, not guessed English.
                    text = AgentHttp.transcribe(base, wav, "", Voice.sttLang(app))
                }
                var source = "online"
                if (text == null) {
                    // the server's speech key is busy or out of quota: the bundled model
                    // transcribes the sentence on the phone, so the command still runs
                    text = WakeEars.transcribe(app, utterance)
                    source = "on-device"
                    if (text == null) {
                        pauseUploadUntil = System.currentTimeMillis() + RETRY_MS
                        diag = "online command unavailable — tap 🎤 or retry shortly"
                        result = null
                    }
                }
                if (text != null) {
                    heard = text.take(60)
                    diag = if (text.isBlank()) "heard no speech" else "heard ($source): \"${text.take(40)}\""
                    result = text
                }
            } catch (err: Throwable) {
                pauseUploadUntil = System.currentTimeMillis() + RETRY_MS
                diag = "online command error: ${(err.message ?: err.javaClass.simpleName).take(50)}"
                result = null
            } finally {
                runCatching { mic?.stop() }
                runCatching { mic?.release() }
                capturingNow.set(false)
                val answer = result
                main.post { onText(answer) }
            }
        }, "nick-command-upload")
        captureThread = t
        t.start()
    }

    /** Send one short clip and look at the words. Only one upload runs at a time. */
    private fun submit(app: Context, base: String, frames: List<ShortArray>, wake: String) {
        if (!uploading.compareAndSet(false, true)) return
        val wav = wav(frames)
        Thread({
            try {
                var text: String? = null
                if (System.currentTimeMillis() >= pauseUploadUntil) {
                    text = AgentHttp.transcribe(base, wav, wake)
                }
                var local = false
                if (text == null) {
                    // The server's speech key is out of quota or offline: the bundled model
                    // hears the wake word on the phone instead of leaving the app deaf.
                    text = WakeEars.transcribe(app, frames)
                    local = text != null
                    if (!local) {
                        pauseUploadUntil = System.currentTimeMillis() + RETRY_MS
                        diag = "online wake unavailable — tap 🎤 or retry shortly"
                        return@Thread
                    }
                }
                val said = text ?: return@Thread
                if (!wanted || !running.get()) return@Thread
                if (said.isBlank()) return@Thread
                heard = said.take(60)
                // Exact phrase at the front of the sentence, nothing fuzzy: a near word
                // ("chop" for "shop") in a film, a song or a talk with someone else is not a call.
                val (front, rest) = WakeWord.wakeAtFront(said, wake)
                if (!front) {
                    diag = "heard: \"${said.take(40)}\""
                    Wake.rejected("not the phrase: \"${said.take(40)}\"")
                    return@Thread
                }
                val now = System.currentTimeMillis()
                if (now - lastDetection < DEBOUNCE_MS) return@Thread
                lastDetection = now
                val command = rest.trim().takeIf { it.isNotEmpty() && !WakeWord.isFiller(it) }
                running.set(false)
                diag = "heard: \"${said.take(60)}\"" + if (local) " (on-device)" else " (online)"
                Wake.heard(said.take(60))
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

    /**
     * Plain `MIC` on purpose, never `VOICE_RECOGNITION`.
     *
     * On several phones the recognition source switches the audio hardware into voice-call
     * processing, and that ducks or reroutes video sound, music and TalkBack while the mic is
     * open. Plain `MIC` is an ordinary recording and leaves all other audio untouched.
     */
    private fun open(): AudioRecord? {
        val min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        if (min <= 0) return null
        val size = maxOf(min * 2, FRAME * 2 * 2)
        return runCatching {
            AudioRecord(MediaRecorder.AudioSource.MIC, RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, size)
        }.getOrNull()?.takeIf { it.state == AudioRecord.STATE_INITIALIZED }
    }
}

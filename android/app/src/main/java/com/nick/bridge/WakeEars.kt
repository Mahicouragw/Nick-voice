package com.nick.bridge

import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import org.vosk.Model
import org.vosk.Recognizer
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The ears that never go deaf: an on-device wake-word spotter.
 *
 * Everything before this file listened for "Nick" with the phone's speech service —
 * `SpeechRecognizer` — and that is the wrong tool for a word you say fifty times a day:
 *
 *  - it is a *bound service*, and the binder goes stale. Google's engine drops the
 *    connection after a session, and a reused instance then answers every start into the
 *    microphone in six milliseconds with an error, silently, until the app restarts;
 *  - it needs the network for most languages, so a lift, a basement or a train tunnel is
 *    a silent assistant;
 *  - it costs a request per second to Google for the privilege of hearing nothing.
 *
 * This runs a real acoustic model on the phone instead, with the search restricted to the
 * sounds of the wake word ("grammar mode"). It is offline, it has no key, no account and
 * no quota, it cannot go stale because the object is created and destroyed on our own
 * schedule, and it hears the word the moment it is spoken instead of after a sentence.
 *
 * ## Why an acoustic keyword spotter and not openWakeWord
 *
 * openWakeWord is the best-known open engine, and it was the first thing tried. It is a
 * *classifier*: one small model per wake phrase, trained in advance, and it ships fixed
 * phrases — `alexa`, `hey_jarvis`, `hey_mycroft`, `hey_rhasspy`, `weather`, `timer`.
 * There is no `nick` model, and training one needs thousands of recordings of the phrase
 * in many voices. The user's wake word is the whole point, so the engine has to be able to
 * hear *any* word: that is keyword spotting with a restricted grammar, which is exactly
 * what Vosk does (Apache-2.0, offline, Indian-English model, ~36 MB, bundled in the APK).
 *
 * ## The rules this class keeps
 *
 * 1. Never two owners of the microphone: whoever arms this must call [pause] first, and
 *    this pauses itself the instant it hears the word.
 * 2. Never fake listening: [ready]/[diag] say what is actually happening, and a failure to
 *    load the model is reported and falls back to the old path instead of pretending.
 * 3. Never hear itself: the caller pauses this before speaking.
 */
object WakeEars {
    /** Folder inside `assets/` holding the model, and the marker that says which one. */
    private const val ASSET = "model-en-us"
    private const val VERSION = "vosk-small-en-in-0.4"

    private const val RATE = 16_000
    private const val CHUNK = 3_200 // 200 ms of 16 kHz mono, the size Vosk likes best

    /**
     * Grammar mode is the difference between a keyword spotter and a dictation engine.
     *
     * The whole Tamil-Nadu-sized vocabulary of English is replaced by three entries, so
     * the search space is tiny (fast, low battery), unrelated speech is rejected instead of
     * being transcribed, and "nike" is accepted because that is what an Indian-English
     * recogniser returns for "Nick". `[unk]` is mandatory in Vosk's grammar mode: without
     * it any non-grammar audio wedges the search and the recogniser stops answering.
     */
    private val GRAMMAR =
        """["nick", "hey nick", "ok nick", "nike", "nicky", "nik", "nikki", "[unk]"]"""

    /** The last time the word fired here: one "Nick" is one conversation, not two. */
    private var lastDetection = 0L

    @Volatile var ready = false
        private set

    /** What the on-device ears are doing, for the notification and the diagnostics screen. */
    @Volatile var diag = "not started"
        private set

    /** True once a word has been heard, so the diagnostics can prove it works. */
    @Volatile var heard = ""
        private set

    private var model: Model? = null
    private var loading = false
    private var loadError: String? = null

    @Volatile private var thread: Thread? = null

    /**
     * Does the app still want the on-device ears?
     *
     * Loading the model takes a second or two, and the service may have given up on it in
     * the meantime (the six-second fallback). Without this flag the loader finished late
     * and opened the microphone *behind* the recogniser that had taken over — two owners,
     * which is how a microphone goes silent. Microphones are never opened by a thread that
     * was not asked to.
     */
    @Volatile private var wanted = false
    private val running = AtomicBoolean(false)
    @Volatile private var onWake: (() -> Unit)? = null
    private val main = Handler(Looper.getMainLooper())

    /** Is the model on this phone? Checked before anything else so the app can fall back. */
    fun installed(ctx: Context): Boolean =
        runCatching { ctx.assets.list(ASSET)?.isNotEmpty() == true }.getOrDefault(false)

    /**
     * Arm the ears. Safe to call repeatedly: the second call is a no-op while listening.
     *
     * Loading the model copies ~36 MB out of the APK once, which takes a second or two on a
     * phone and happens on a worker thread; until it finishes [diag] says so, and the old
     * path keeps working.
     */
    fun start(ctx: Context, wake: () -> Unit) {
        onWake = wake
        wanted = true
        if (running.get() || thread?.isAlive == true) return
        if (!installed(ctx)) {
            diag = "no model on this build"
            Wake.log("the wake-word model is not in this APK")
            return
        }
        val loaded = model
        if (loaded != null) {
            ready = true
            loop(ctx.applicationContext, loaded)
            return
        }
        if (loading) return
        if (loadError != null) {
            diag = "model failed: $loadError"
            return
        }
        loading = true
        diag = "loading the wake-word model…"
        Wake.log("loading the wake-word model ($VERSION)")
        Thread({
            try {
                val dir = unpack(ctx.applicationContext)
                val m = Model(dir.absolutePath)
                model = m
                ready = true
                loading = false
                diag = "model ready"
                Wake.log("model ready")
                main.post { if (wanted && onWake != null) loop(ctx.applicationContext, m) }
            } catch (err: Throwable) {
                loading = false
                loadError = err.message ?: err.javaClass.simpleName
                diag = "model failed: $loadError"
                Wake.failed("the wake-word model would not load: $loadError")
            }
        }, "nick-wake-load").start()
    }

    /**
     * Let go of the microphone. Called before the recogniser takes it, before Nick speaks,
     * and whenever a command is being carried out.
     */
    fun pause() {
        wanted = false
        running.set(false)
        val t = thread
        thread = null
        if (t != null && t !== Thread.currentThread()) runCatching { t.join(600) }
        if (ready && diag != "paused") diag = "paused"
    }

    /** Pause and give the memory back; the model is reloaded on the next arming. */
    fun stop() {
        pause()
        runCatching { model?.close() }
        model = null
        ready = false
        diag = "stopped"
    }

    /* ------------------------------------------------------------------ the loop */

    private fun loop(ctx: Context, m: Model) {
        if (running.getAndSet(true)) return
        val t = Thread({
            var recognizer: Recognizer? = null
            var record: AudioRecord? = null
            try {
                recognizer = build(m)
                /**
                 * One microphone, opened once, and kept open.
                 *
                 * The old loop let the `finally` block end everything on the first error, so a
                 * single failed read — a call arriving, another app grabbing the input, the
                 * platform revoking the input during an app switch — turned the wake word off
                 * for the rest of the session while the notification still said Listening.
                 * A failed capture is now retried, with a growing pause, until it works or
                 * the person stops listening.
                 */
                var backoff = 250L
                while (running.get()) {
                    val mic = open()
                    if (mic == null) {
                        Wake.failed("the microphone would not open")
                        diag = "the microphone would not open"
                        Thread.sleep(backoff)
                        backoff = (backoff * 2).coerceAtMost(4_000)
                        continue
                    }
                    record = mic
                    Wake.opening("on-device spotter")
                    mic.startRecording()
                    if (mic.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
                        Wake.failed("the microphone did not start recording")
                        diag = "the microphone did not start recording"
                        runCatching { mic.release() }
                        record = null
                        Thread.sleep(backoff)
                        backoff = (backoff * 2).coerceAtMost(4_000)
                        continue
                    }
                    diag = "waiting for the wake word (on-device)"
                    Wake.log("spotter running · waiting for the wake word")
                    backoff = 250L
                    val buffer = ShortArray(CHUNK)
                    var quiet = 0
                    while (running.get()) {
                        val n = mic.read(buffer, 0, buffer.size)
                        if (n <= 0) {
                            // not fatal: a call, a route change, another owner of the input
                            quiet += 1
                            if (quiet == 1) Wake.failed("the microphone returned nothing ($n)")
                            diag = "the microphone returned nothing ($n)"
                            if (quiet > 8) break
                            Thread.sleep(120)
                            continue
                        }
                        quiet = 0
                        Wake.frame()
                        val r = recognizer
                        val said = try {
                            if (r!!.acceptWaveForm(buffer, n)) JSONObject(r.result).optString("text", "")
                            else JSONObject(r.partialResult).optString("partial", "")
                        } catch (err: Throwable) {
                            diag = "spotter: ${err.message}"
                            Wake.failed("spotter: ${err.message}")
                            ""
                        }
                        if (said.isNotBlank()) {
                            heard = said.take(60)
                            Wake.heard(said)
                            if (VoiceService.hasWakeWord(said)) {
                                /**
                                 * A wake word heard twice in one second is one word. Without
                                 * this, a single "Nick" opened two conversations and the second
                                 * one captured Nick's own acknowledgement as the command.
                                 */
                                val now = System.currentTimeMillis()
                                if (now - lastDetection < 1_500) {
                                    Wake.log("duplicate detection ignored")
                                } else {
                                    lastDetection = now
                                    running.set(false)
                                    diag = "heard: \"$heard\""
                                    Wake.detected(said)
                                    main.post { onWake?.invoke() }
                                    return@Thread
                                }
                            }
                        }
                    }
                    runCatching { mic.stop() }
                    runCatching { mic.release() }
                    record = null
                    if (running.get()) {
                        Wake.log("capture ended — reopening the microphone")
                        Thread.sleep(150)
                    }
                }
            } catch (err: Throwable) {
                diag = "ears stopped: ${(err.message ?: err.javaClass.simpleName).take(60)}"
                Wake.failed("ears stopped: ${(err.message ?: err.javaClass.simpleName).take(80)}")
            } finally {
                runCatching { record?.stop() }
                runCatching { record?.release() }
                runCatching { recognizer?.close() }
                if (!running.get() && diag.startsWith("waiting")) diag = "paused"
            }
        }, "nick-wake")
        thread = t
        t.start()
    }

    /** Grammar mode, with a plain recogniser as the fallback if the model refuses it. */
    private fun build(m: Model): Recognizer = try {
        Recognizer(m, RATE.toFloat(), GRAMMAR).apply {
            setWords(false)
            setPartialWords(false)
        }
    } catch (err: Throwable) {
        diag = "grammar mode refused (${err.message}) — listening freely"
        Recognizer(m, RATE.toFloat())
    }

    private fun open(): AudioRecord? {
        val min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        if (min <= 0) return null
        val size = maxOf(min * 2, CHUNK * 2 * 2)
        // VOICE_RECOGNITION asks the platform for the same processing a call gets:
        // echo cancellation and noise suppression, which is what makes a wake word
        // audible over a fan, a road, or a television.
        val record = runCatching {
            AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, size)
        }.getOrNull()
        if (record != null && record.state == AudioRecord.STATE_INITIALIZED) return record
        runCatching { record?.release() }
        return runCatching {
            AudioRecord(MediaRecorder.AudioSource.MIC, RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, size)
        }.getOrNull()?.takeIf { it.state == AudioRecord.STATE_INITIALIZED }
    }

    /* --------------------------------------------------------------- the model files */

    /**
     * Copy the model out of the APK once.
     *
     * Deliberately not `StorageService.unpack`: that helper decides its own target
     * directory names and its own versioning, and a model that is half-copied is
     * indistinguishable from one that is not there. This writes a version marker last, so
     * "the marker exists" means "the copy finished", and a crashed copy is simply redone.
     */
    private fun unpack(ctx: Context): File {
        val into = File(ctx.filesDir, "wake-$VERSION")
        val marker = File(into, "uuid")
        if (marker.isFile && marker.readText().trim() == VERSION) return into
        into.deleteRecursively()
        into.mkdirs()
        copy(ctx, ASSET, into)
        File(into, "uuid").writeText(VERSION + "\n")
        return into
    }

    private fun copy(ctx: Context, from: String, to: File) {
        val names = ctx.assets.list(from).orEmpty()
        for (name in names) {
            val path = "$from/$name"
            val children = ctx.assets.list(path).orEmpty()
            if (children.isEmpty()) {
                ctx.assets.open(path).use { input ->
                    FileOutputStream(File(to, name)).use { output -> input.copyTo(output, 64 * 1024) }
                }
            } else {
                val dir = File(to, name)
                dir.mkdirs()
                copy(ctx, path, dir)
            }
        }
    }
}

package com.nick.bridge

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.Executors

/**
 * Always listening — the part that was a promise and not a feature.
 *
 * Everything so far needed this screen open. The point of an assistant that drives
 * a phone is that it works while you are *in* another app: you say "open YouTube
 * and play lofi" while looking at a chat, and the phone does it.
 *
 * Android forbids a microphone that is not a foreground service, so this is one —
 * visible in the shade, with a Stop button, started from a button in the app and
 * stopped by saying "stop" or by the notification. That is the whole permission
 * model: no hidden listening, nothing that starts itself.
 *
 * The conversation is the same one TalkActivity runs — /api/run, NDJSON, the phone
 * as the device — so nothing here is a second implementation of the agent. What is
 * different is the mouth and ears: the answer is spoken, and the next sentence is
 * heard without a tap.
 */
class VoiceService : Service() {

    /**
     * Where the assistant is, in one word.
     *
     * Every bug that looked like "it stopped listening" was a state that never left — a
     * `busy` that stayed true, a `speaking` that stayed true, a service that was dead
     * while the notification said otherwise. Naming the states makes "it is stuck" a
     * thing that can be read on the diagnostics screen instead of guessed at, and makes
     * the return to listening an explicit edge rather than a side effect.
     */
    /**
     * The lifecycle, named, so that "it went silent" is a state a person can read.
     *
     * Every command ends in WAITING_FOR_NEXT_COMMAND and every window that closes returns
     * to IDLE_LISTENING — there is no path that ends anywhere else except STOPPED by
     * explicit request, or ERROR_RECOVERY, which has an exit of its own.
     */
    enum class State {
        /** the service is up, the microphone is being opened — not yet listening in any sense */
        STARTING,
        /** the microphone is open and waiting for the phrase — the only "listening" there is */
        IDLE_WAKE_LISTENING,
        /** the exact phrase was heard: nothing else opens a conversation */
        EXACT_WAKE_DETECTED,
        /** "అవును, వింటున్నాను." is being spoken, and the microphone is being handed over */
        ACKNOWLEDGMENT,
        /** the command recogniser has been told to listen — no transcript yet */
        COMMAND_CAPTURE_START,
        /** the recogniser reports that audio is arriving; the first word is not lost */
        COMMAND_AUDIO_RECEIVED,
        /** a transcript (partial or final) exists */
        SPEECH_RECOGNITION,
        /** the sentence is being decided: a command, an answer, or nothing */
        COMMAND_INTERPRETATION,
        /** the phone is carrying the command out */
        ACTION_EXECUTION,
        /** the outcome is being spoken, and then the microphone goes back to the phrase */
        RESULT_CONFIRMATION,
        /** the microphone had to be rebuilt; the reason is in the trace */
        RECOVERING,
        /** the microphone is switched off from the Live controls — never shown as listening */
        MICROPHONE_OFF,
        STOPPED,
    }

    companion object {
        const val ACTION_STOP = "com.nick.bridge.voice.STOP"

        /** a press on the floating button: one sentence, no wake word, then quiet again */
        const val ACTION_LISTEN = "com.nick.bridge.voice.LISTEN"
        private const val CHANNEL = "nick_voice"
        private const val NOTIF = 4311

        /**
         * How long the acknowledgement may take before the microphone is handed over anyway.
         *
         * A phone with no voice data installed, or an engine that is wedged, never reports
         * completion — and waiting for it is exactly how a conversation stalls with the person
         * talking into a closed microphone.
         */
        private const val ACK_DEADLINE_MS = 4_000L

        /** How long a command capture may run before it is a failure with a sentence. */
        private const val COMMAND_TIMEOUT_MS = 35_000L

        /** The phrase, the acknowledgement, three tries, then the conversation ends. */
        private const val MAX_CAPTURE_ATTEMPTS = 3

        @Volatile var running = false
            private set

        /**
         * "Why is it deaf" in four numbers. The service writes it; Settings and Diagnostics
         * read it. Without it every report of a silent microphone is a guess.
         */
        @Volatile var stats = "no attempts yet"

        /** the live service, so the phone can poke it without restarting it */
        @Volatile private var instance: VoiceService? = null

        /**
         * "Stop Nick" — stop the voice, not the conversation.
         *
         * The button exists to silence an answer that is already being spoken. It must not
         * send a command, must not stop listening, and must not end the session: muting the
         * mouth is the one thing it is for.
         */
        fun silence() {
            val service = instance ?: return
            service.main.post { service.hush() }
        }

        /** Microphone off / on from the Live controls. Takes effect immediately. */
        fun setMicMuted(ctx: Context, on: Boolean) {
            NickPrefs.setMicMuted(ctx, on)
            instance?.main?.post { instance?.applyMicMute() }
        }

        /** Nick's voice off / on. The ears are untouched by design. */
        fun setVoiceMuted(ctx: Context, on: Boolean) {
            NickPrefs.setVoiceMuted(ctx, on)
            if (on) silence()
        }

        /**
         * "Listen again" — from somewhere else.
         *
         * The microphone does not survive another app taking it, but the phone tells us
         * when the screen changes: every app switch is a fresh chance to re-arm. This is
         * how "it worked in Instagram and then stopped" stops happening — the switch
         * itself is the reminder.
         */
        fun kick(reason: String) {
            val service = instance ?: return
            service.main.post {
                if (!service.keepListening || service.busy) return@post
                service.note(reason)
                service.rebuild()
            }
        }

        /** What the notification says right now, so the shade is not a mystery. */
        @Volatile var status: String = "starting"
            private set

        /** What the microphone is doing, for the diagnostics screen only. */
        @Volatile var diag: String = "no speech yet"
            private set

        /** the current state, readable from the diagnostics screen */
        @Volatile var state: State = State.STOPPED
            private set

        /**
         * Pressed: listen for exactly one sentence.
         *
         * The bubble is the only control that exists over every app, so a press has to mean
         * "I am talking now" without a name and without leaving the microphone open. The
         * service is started if it is not running, and poked if it is.
         */
        fun listenOnce(ctx: Context) {
            val service = instance
            if (service != null) {
                service.main.post { service.beginPress() }
            } else {
                val intent = Intent(ctx, VoiceService::class.java).setAction(ACTION_LISTEN)
                runCatching {
                    if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(intent) else ctx.startService(intent)
                }.onFailure {
                    Wake.failed("the microphone service would not start: ${it.javaClass.simpleName}")
                }
            }
        }

        /**
         * Start listening — and tell the truth if Android refuses.
         *
         * From Android 14 the platform refuses to start a microphone foreground service from
         * the background (a restart after a kill, an alarm, a widget). The call *throws*, and
         * an unhandled throw is a crash loop; a swallowed throw is worse, because the app then
         * believes it is listening while no microphone exists. So the refusal is caught, said
         * out loud in the trace, and the intention is cleared — the next time the person opens
         * Nick it starts for real, from the foreground, as the platform requires.
         */
        fun start(ctx: Context): Boolean {
            val intent = Intent(ctx, VoiceService::class.java)
            val ok = runCatching {
                if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(intent) else ctx.startService(intent)
            }.isSuccess
            if (!ok) {
                Wake.failed("Android refused to start listening in the background — open Nick to start it")
                NickPrefs.setListening(ctx, false)
            }
            return ok
        }

        /**
         * Say one thing, now, from a screen.
         *
         * Used by the settings toggle so the acknowledgement can be heard before it is
         * relied on — a setting you cannot test is a guess.
         */
        fun sayForTest(ctx: Context, text: String) {
            val live = instance?.tts
            if (live != null) {
                runCatching { live.speak(text, TextToSpeech.QUEUE_FLUSH, null, "screen-test") }
                return
            }
            var engine: TextToSpeech? = null
            engine = TextToSpeech(ctx.applicationContext) { code ->
                if (code == TextToSpeech.SUCCESS) {
                    runCatching { engine?.speak(text, TextToSpeech.QUEUE_FLUSH, null, "screen-test") }
                }
            }
            val created = engine
            // an engine that is created and never shut down leaks its service
            Handler(Looper.getMainLooper()).postDelayed({ runCatching { created?.shutdown() } }, 8_000)
        }

        fun stop(ctx: Context) {
            ctx.stopService(Intent(ctx, VoiceService::class.java))
        }

        /**
         * The wake word, and how it is spelled by people who are not typing.
         *
         * "hey nick", "ok nick", "nick", "నిక్", "निक" — and the recogniser will
         * also produce "hey Nick!", "Hey, Nick" and "hey nicks".
         */
        /**
         * The name, strictly.
         *
         * This used to be one regular expression with about thirty spellings of "Nick" and an
         * optional "hey / ok / hi" in front, searched in the first three words of any sentence.
         * Every spelling was added because an Indian-English recogniser returns "sainik" for
         * "Nick" — and every one widened the net, until "hey nick", "ok nick" and a name in the
         * middle of a sentence all woke him, and the phone answered words it was never called by.
         *
         * The decision now lives in [WakeWord]: the name, at the start of the sentence, in any of
         * the scripts Nick speaks, and nothing else.
         */
        fun hasWakeWord(text: String): Boolean = WakeWord.wakeAtFront(text).first

        /** The sentence with the name removed from the front. */
        fun withoutWakeWord(text: String): String {
            val (wake, rest) = WakeWord.wakeAtFront(text)
            if (!wake) return text.trim()
            return rest.trim().trimStart(',', '!', '.', ':', '-').trim()
        }

        /** How long one wake covers the sentences that follow it. */
        /** only the fallback when a preference is unreadable; NickPrefs.awakeMs is the truth */
        private const val AWAKE_MS = 30_000L

        /** "stop", "ఆపు", "रुको" — the kill switch, spoken. */
        fun isStopPhrase(text: String): Boolean {
            val t = text.lowercase(Locale.ROOT)
            return Regex("\\b(stop|stop it|shut up|cancel|never mind|hang up)\\b").containsMatchIn(t) ||
                t.contains("ఆపు") || t.contains("ఆపండి") || t.contains("రుకో") ||
                t.contains("रुको") || t.contains("बंद करो") || t.contains("रद्द")
        }

        fun isYes(text: String): Boolean {
            val t = text.lowercase(Locale.ROOT)
            return Regex("\\b(yes|yeah|yep|ok|okay|do it|go ahead|sure|allow|approve)\\b").containsMatchIn(t) ||
                t.contains("అవును") || t.contains("సరే") || t.contains("చెయ్") || t.contains("చేయి") ||
                t.contains("हाँ") || t.contains("हां") || t.contains("ठीक")
        }

        fun isNo(text: String): Boolean {
            val t = text.lowercase(Locale.ROOT)
            return Regex("\\b(no|nope|don't|do not|cancel|stop|never)\\b").containsMatchIn(t) ||
                t.contains("వద్దు") || t.contains("కాదు") || t.contains("నహీ") || t.contains("मत करो")
        }
    }

    private val io = Executors.newSingleThreadExecutor()

    /**
     * Is the service still running?
     *
     * The same crash as the talk screen, one layer deeper: a recogniser or socket callback can
     * arrive after `onDestroy`, and submitting work to an executor that has been shut down
     * throws on the caller's thread. One flag, one entry point, no exceptions.
     */
    @Volatile private var alive = true

    private fun background(block: () -> Unit) {
        if (!alive || io.isShutdown) return
        runCatching { io.execute(block) }
    }
    private val main = Handler(Looper.getMainLooper())

    /**
     * Keep the server awake while Nick is listening.
     *
     * A free host sleeps after a quarter of an hour and takes the better part of a minute to
     * wake; that minute lands on the *first sentence* somebody says, which is why it feels
     * like the assistant is slow rather than the hosting. One two-byte request every ten
     * minutes — only while the microphone is open — keeps it warm, and a heartbeat that fails
     * is not an error.
     */
    private val heartbeat = object : Runnable {
        override fun run() {
            if (!keepListening) return
            base?.let { b -> background { AgentHttp.warm(b) } }
            main.postDelayed(this, 10 * 60_000L)
        }
    }

    /**
     * What the microphone is being held for.
     *
     * WAKE  — waiting for the phrase. COMMAND — the sentence after it. There is no third mode and
     * never two at once; this flag is what routes every callback, so a transcript cannot be
     * judged as a command while the phone is waiting for the phrase, and the phrase cannot be
     * judged as a command while the person is mid-sentence.
     */
    enum class Mode { WAKE, COMMAND }

    @Volatile private var mode = Mode.WAKE

    /** identifies one wake → acknowledgement → capture → command transaction */
    private var captureToken = 0
    private var captureAttempt = 0
    private var captureStartedAt = 0L
    private var firstFrameAt = 0L
    private var captureTimeout: Runnable? = null

    /** when the recogniser last said "I am listening" — the proof the wake loop is alive */
    @Volatile private var sessionReadyAt = 0L

    /** finish the conversation as soon as Nick has stopped speaking */
    @Volatile private var finishWhenQuiet = false
    private var finishWhy = "done"

    /**
     * What the sentence being spoken is *for*: opening the microphone, or ending the conversation.
     *
     * Both are spoken prompts whose completion matters, and they must not be confused — a "I did
     * not catch that, call me again" that is followed by opening the microphone is a phone that
     * asks for a command and then waits for a phrase, which is the bug this whole release is
     * about. One flag, checked at the handover.
     */
    @Volatile private var handoverEnds = false

    private var recognizer: SpeechRecognizer? = null
    private var tts: TextToSpeech? = null
    private var base: String? = null

    /** a sentence said while the server was asleep, and how long it is still worth running */
    private var localFallback = false

    private var pendingGoal: String? = null
    private var pendingGoalUntil = 0L

    @Volatile private var keepListening = false
    @Volatile private var busy = false
    @Volatile private var speaking = false

    /** When Nick's last spoken prompt ended — the microphone stays quiet for a moment after. */
    @Volatile private var lastSpokenAt = 0L

    /**
     * When speech should certainly be over, computed from how much there is to say.
     *
     * `speaking` used to be set before the engine had accepted anything, and only a
     * callback could clear it. A phone with no voice data installed returns ERROR and
     * never calls back — so `speaking` stayed true, `resume()` never ran, and the
     * microphone was dead until the service was restarted. This is the deadline that
     * makes that impossible: past it, the mouth is assumed shut and the ears reopen.
     */
    @Volatile private var speakingUntil = 0L

    /**
     * True between "the name was heard" and "the command recogniser took the microphone".
     *
     * The acknowledgement is spoken while the command recogniser is already arming, and the
     * speech engine's `onDone` would otherwise re-arm a *second* recogniser on top of the
     * first — cancelling a command the person had already started saying. One arming per wake.
     */
    @Volatile private var ackPending = false

    /** the last time "I did not catch that" was said, so a retry loop cannot repeat it */
    private var lastMissSpoke = 0L

    /**
     * One transcript per listening session.
     *
     * A recogniser that has been cancelled can still deliver the result of the session before it
     * — Android does not promise otherwise — and two results for one sentence means the command
     * runs twice. Reset when a session starts, checked before anything is executed.
     */
    @Volatile private var delivered = false

    /** The last time the acknowledgement was spoken — one per wake, not one per transcript. */
    private var lastAckAt = 0L
    @Volatile private var saidLang = "en-IN"

    /**
     * AUTO means "any of these", not "whatever the tablet is set to".
     *
     * This was the bug behind "I selected Auto and it only understands English": in AUTO the
     * recogniser was opened with `Locale.getDefault()`, which on this person's Lenovo is
     * en-IN. Telugu was never listened for, so the transcript arrived in English, the model
     * answered in English, and the voice spoke English — three symptoms, one wrong tag.
     *
     * Now AUTO is a short list, asked one at a time and remembered: the first language that
     * produces words is pinned for the conversation, and a run of silence moves to the next
     * one. On Android 14+ the recogniser's own language detection is asked for as well.
     */
    private val autoLangs = listOf("te-IN", "en-IN", "hi-IN", "ta-IN", "kn-IN", "ml-IN", "bn-IN", "ur-IN")
    private var autoAt = 0

    /** A request said together with the wake word ("Nivaro, open YouTube"). */
    private var pendingWakeCommand: String? = null

    /** the language that actually produced words this conversation, if any */
    @Volatile private var pinnedLang: String? = null

    /**
     * Press mode.
     *
     * A press sets [pressNow] for exactly one sentence, so that one sentence needs no wake
     * word. There is deliberately no "quiet" flag to go with it: an earlier version stopped
     * listening after a press and never started again, which is the reported "it is listening
     * but it does not hear my command". One name still buys the conversation window; after
     * that the name is needed again.
     */
    @Volatile private var pressNow = false

    /** set when the agent is waiting for a spoken yes/no */
    private var pendingConfirmId: String? = null

    /**
     * A confirmation has a life.
     *
     * Left open, "say yes or no" turns the next unrelated sentence — hours later — into
     * a decision about a phone call. Sixty seconds is long enough to answer and short
     * enough that nothing else can be caught by it.
     */
    private var pendingUntil = 0L

    /** did the last run actually do what was asked? the server's summary says */
    @Volatile private var lastRunOk = false

    /** until this moment, sentences need no wake word (set by saying it) */
    @Volatile private var awakeUntil = 0L

    /** the last time the recogniser said anything at all — the watchdog's one input */
    @Volatile private var lastSign = System.currentTimeMillis()

    /** consecutive failures, so a recogniser that has stopped working is replaced */
    private var failures = 0

    /**
     * When a run must be assumed dead.
     *
     * `busy` is cleared by the server's own "done" event — and if that event never
     * arrives (a cold start that dies, a dropped connection, a proxy that keeps the
     * socket open and says nothing) then `busy` stayed true, `listen()` returned at its
     * first line, and the microphone was shut for the rest of the day. Ninety seconds
     * is longer than any run this app takes and short enough that nothing else can
     * swallow it.
     */
    @Volatile private var busyUntil = 0L

    /**
     * A recogniser that has gone quiet.
     *
     * Android's SpeechRecognizer goes silent in a predictable set of places: after
     * another app takes the microphone, after the screen has been off a while, and —
     * the one everybody notices — when you switch to another app while it is listening.
     * There is no callback for "I have stopped working", so the only honest signal is
     * silence: if nothing has been heard for twenty seconds while we believe we are
     * listening, we are not.
     */
    /**
     * The watchdog: five seconds, four questions, no announcements.
     *
     * It used to call `note("window closed — on-device ears")` and `note("restarting the
     * microphone")` — which is *why* the notification appeared to announce "Listening" over and
     * over: every internal restart rewrote the shade. Now the watchdog repairs things silently
     * (the trace has the reason) and only the real state changes reach the notification.
     */
    private val watchdog = object : Runnable {
        override fun run() {
            if (!keepListening) {
                main.postDelayed(this, 5_000)
                return
            }
            val now = System.currentTimeMillis()

            // 1. a run that never finished
            if (busy && now > busyUntil) {
                busy = false
                busyUntil = 0L
                Wake.stageFailed(Wake.Stage.ACTION_DONE, "the run never reported completion")
                setState(State.RECOVERING)
                finishConversation("run timed out")
            }

            // 2. speech that never finished — including the acknowledgement
            if (speaking && now > speakingUntil) {
                runCatching { tts?.stop() }
                focus(false)
                speaking = false
                lastSpokenAt = System.currentTimeMillis()
                if (ackPending) onAckDone("speech deadline") else listen()
            }

            // 3. waiting for the phrase, and the engine is not hearing anything at all
            if (!busy && !speaking && state == State.IDLE_WAKE_LISTENING) {
                val quietEars = useLocalEars()
                val awake = if (WakeEngine.onDevice(this@VoiceService) && !localFallback) WakeEars.engineActive() else WakeCloud.engineActive()
                val deaf = if (quietEars) {
                    !awake || Wake.silentFor() > 6_000
                } else {
                    val since = if (sessionReadyAt > 0) sessionReadyAt else startAt
                    now - since > 25_000
                }
                if (deaf) {
                    Wake.interrupted(
                        if (quietEars) "no audio for ${Wake.silentFor() / 1000}s"
                        else "the wake word needs the online server",
                    )
                    if (quietEars) {
                        WakeEars.pause()
                        WakeCloud.pause()
                        armLocal()
                    } else {
                        // Never fall back to a SpeechRecognizer loop: its chime and audio
                        // focus request are what disturbed videos, music and TalkBack.
                        note("wake word needs the online server — tap 🎤 to speak")
                    }
                }
            }

            // 4. nothing owns the microphone while the person believes it is listening
            if (!busy && !speaking && !ackPending && !isCapturing() &&
                state != State.IDLE_WAKE_LISTENING && state != State.STOPPED &&
                state != State.MICROPHONE_OFF && state != State.STARTING
            ) {
                Wake.stageFailed(Wake.Stage.RESULT, "the pipeline stalled in ${state.name.lowercase()}")
                finishConversation("stalled")
            }
            main.postDelayed(this, 5_000)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        running = true
        // a running service *is* the intention: this also migrates the phones that were
        // listening before the intention was ever stored
        NickPrefs.setListening(this, true)
        base = NickPrefs.url(this)?.let { AgentHttp.base(it) }
        val foreground = runCatching {
            startForeground(NOTIF, notification(if (NickPrefs.micMuted(this)) "Microphone off" else "Listening"))
        }.isSuccess
        if (!foreground) {
            // the platform said no: there is no microphone, so there is nothing to announce
            Wake.failed("the microphone service was refused by Android (background start)")
            NickPrefs.setListening(this, false)
            stopSelf()
            return
        }
        main.postDelayed(heartbeat, 10 * 60_000L)
        NickLink.start(this)

        tts = TextToSpeech(this) { code ->
            if (code == TextToSpeech.SUCCESS) {
                // Do not pick a language at startup: the remembered language may be stale or
                // the phone may lack that voice, which produced "no English voice" before
                // anyone had said a word. The language is chosen when there is text to say.
                tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(utteranceId: String?) {
                        speaking = true
                        speakingUntil = System.currentTimeMillis() + 15_000
                    }
                    override fun onDone(utteranceId: String?) {
                        speaking = false
                        lastSpokenAt = System.currentTimeMillis()
                        focus(false)
                        /**
                         * This callback is the handover point.
                         *
                         * Until it fires, the microphone belongs to the speaker (capturing now
                         * would record the acknowledgement and either execute Nick's own voice or
                         * end the session before the person started). The moment it fires, the
                         * command capture starts — that is the seam 0.3.40 got wrong.
                         */
                        when {
                            ackPending -> onAckDone("spoken")
                            finishWhenQuiet -> {
                                finishWhenQuiet = false
                                finishConversation(finishWhy)
                            }
                            else -> resume()
                        }
                    }
                    @Deprecated("the platform still calls this one")
                    override fun onError(utteranceId: String?) {
                        speaking = false
                        lastSpokenAt = System.currentTimeMillis()
                        focus(false)
                        Wake.stageFailed(Wake.Stage.ACK_DONE, "the speech engine failed")
                        if (ackPending) onAckDone("speech engine failed") else resume()
                    }
                })
            }
        }

        if (SpeechRecognizer.isRecognitionAvailable(this)) {
            build()
        } else {
            note("no phone speech recogniser — using the online ears")
        }
        keepListening = true
        Sounds.setVolume(NickPrefs.beepVolume(this))
        setState(State.STARTING)
        listen()
        main.postDelayed(watchdog, 6_000)

        // A phone that was in a pocket, a locked screen, a call that ended: the moment
        // the person is back in front of it is the moment to be listening again.
        runCatching {
            registerReceiver(
                object : android.content.BroadcastReceiver() {
                    override fun onReceive(ctx: Context?, intent: Intent?) {
                        if (intent?.action == Intent.ACTION_USER_PRESENT) {
                            main.postDelayed({ if (keepListening && !busy && !speaking) rebuild() }, 900)
                        }
                    }
                },
                android.content.IntentFilter().apply {
                    addAction(Intent.ACTION_USER_PRESENT)
                    addAction(Intent.ACTION_SCREEN_ON)
                },
            )
        }
    }

    /** Swiping the app away must not be the same as switching it off. */
    override fun onTaskRemoved(rootIntent: Intent?) {
        if (NickPrefs.listening(this)) VoiceRestart.schedule(this, 2_000)
        super.onTaskRemoved(rootIntent)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_LISTEN) {
            keepListening = true
            beginPress()
            return START_STICKY
        }
        if (intent?.action == ACTION_STOP) {
            NickPrefs.setListening(this, false)
            VoiceRestart.cancel(this)
            stopSelf()
            return START_NOT_STICKY
        }
        keepListening = true
        listen()
        return START_STICKY
    }

    override fun onDestroy() {
        running = false
        if (instance === this) instance = null
        alive = false
        keepListening = false
        runCatching { recognizer?.setRecognitionListener(null) }
        runCatching { recognizer?.destroy() }
        recognizer = null
        setState(State.STOPPED)
        runCatching { tts?.stop(); tts?.shutdown() }
        Sounds.release()
        WakeEars.stop()
        WakeCloud.stop()
        // the phone killed us, or it was asked to: come back if the person still wants ears
        VoiceRestart.schedule(this, 5_000)
        io.shutdownNow()
        super.onDestroy()
    }

    /* ------------------------------------------------------------- the ears */

    /**
     * cancel() and startListening() in the same tick is ERROR_RECOGNIZER_BUSY on a lot
     * of phones — the recogniser has not finished letting go of the last session. The
     * start is posted one frame later, which is the difference between "it hears me"
     * and "it hears me sometimes".
     */
    /**
     * Who holds the microphone right now.
     *
     * The microphone has exactly one owner. While nobody is talking to Nick, the on-device
     * spotter owns it: offline, no quota, and it cannot go stale. Inside the conversation
     * window — the seconds after the name, when a follow-up needs no name again — the
     * recogniser owns it, because that is what turns speech into a command.
     */
    /**
     * "Be listening" — routed by phase, never guessed.
     *
     * Every old caller (the watchdog, a settings change, a restart after a call) says the same
     * thing, and the answer depends on where the conversation is: an acknowledgement in flight
     * means the command capture is due next, a capture in progress means continue it, and
     * anything else means wait for the phrase. The bug this replaces was a `listen()` that always
     * meant "wait for the phrase", even when a command was owed.
     */
    private fun listen() {
        if (!keepListening) return
        if (NickPrefs.micMuted(this)) {
            setState(State.MICROPHONE_OFF)
            return
        }
        if (busy) return
        if (ackPending) {
            startCommandCapture("listen while an acknowledgement is pending")
            return
        }
        if (isCapturing() && mode == Mode.COMMAND) {
            commandEars()
            return
        }
        if (speaking) return
        startWakeListening("listen")
    }

    /**
     * True when the microphone demonstrably hears, whichever engine owns it.
     *
     * The on-device spotter proves it with audio batches (`Wake.alive`). The phone's recogniser
     * proves it with `onReadyForSpeech`; until that callback the session is *asked* for, not
     * hearing. This is what the notification is allowed to describe as "Listening".
     */
    private fun captureAlive(): Boolean {
        if (WakeEars.engineActive() || WakeCloud.engineActive()) return Wake.alive()
        val ready = sessionReadyAt
        return ready > 0 && System.currentTimeMillis() - ready < 20_000
    }

    /**
     * Quiet ears: the on-device model when it has the phrase, otherwise the online spotter.
     *
     * Both drive AudioRecord, which makes no sound. The phone's SpeechRecognizer plays a
     * chime on every start, so it is never used as a hot wake loop; it is only the fallback
     * when the person switched the quiet ears off.
     */
    private fun useLocalEars(): Boolean =
        NickPrefs.wakeRequired(this) && NickPrefs.localEars(this) &&
            (WakeEngine.onDevice(this) || WakeCloud.available(this)) &&
            !speaking && !busy

    /** Commands can use the same silent online ears as the wake word. */
    private fun cloudCommandAvailable(): Boolean =
        NickPrefs.localEars(this) && WakeCloud.available(this) && !speaking && !busy

    /* -------------------------------------------------------- the one pipeline */

    /**
     * The phrase was heard — by *either* engine — and this is the only door into a conversation.
     *
     * The old code had two doors and three implicit flags, and the reported failure ("it answers,
     * then ignores the command") was the seam between them: the acknowledgement held `speaking`
     * for a second, the command recogniser refused to start while `speaking`, and the completion
     * of the acknowledgement re-armed the *wake* engine instead. The command was never captured,
     * and nothing in the app said so.
     *
     * So a wake is now one explicit transaction with a token: [captureToken] identifies it, and
     * every delayed step checks the token before doing anything. One wake, one acknowledgement,
     * one capture, one command, then back to the phrase.
     */
    private fun onWakeDetected(engine: String, command: String? = null) {
        val now = System.currentTimeMillis()
        if (!keepListening) return
        if (NickPrefs.micMuted(this)) {
            Wake.log("the phrase was heard, but the microphone is switched off")
            return
        }
        if (busy) {
            Wake.log("the phrase was heard while a command is running — ignored, not queued")
            return
        }
        if (now - lastAckAt < 2_500) {
            Wake.log("duplicate wake ignored ($engine)")
            return
        }
        captureToken++
        captureAttempt = 0
        firstFrameAt = 0L
        pressNow = false
        pendingWakeCommand = command?.trim()?.takeIf { it.isNotEmpty() && !WakeWord.isFiller(it) }
        // The language of the request is known before anything is answered: remember it so
        // the acknowledgement and the reply use the same language as the person.
        pendingWakeCommand?.let { said ->
            val heard = Voice.detect(said)
            Voice.remember(this, heard)
            if (Voice.choice(this) == Voice.Choice.AUTO && heard != "en-IN") {
                pinnedLang = heard
                autoAt = 0
            }
        }
        awakeUntil = now + NickPrefs.awakeMs(this)
        Wake.detected("${NickPrefs.wakeWord(this)} ($engine)")
        Wake.stage(Wake.Stage.WAKE, engine)
        setState(State.EXACT_WAKE_DETECTED)
        // one owner at a time: the phrase engine lets go *before* the command engine asks
        WakeEars.pause()
        WakeCloud.pause()
        runCatching { recognizer?.cancel() }
        acknowledgeNow()
    }

    /**
     * "అవును, వింటున్నాను." — once per wake, locally, and the command capture follows it.
     *
     * The handover is what matters. The command recogniser may not run while Nick is speaking
     * (it would transcribe the acknowledgement), and it may not wait forever either (a phone
     * with no voice data never reports completion). So: the acknowledgement's own completion
     * starts the capture, and a deadline starts it anyway if that callback never comes.
     */
    private fun acknowledgeNow() {
        if (ackPending) {
            Wake.log("an acknowledgement is already in flight")
            return
        }
        lastAckAt = System.currentTimeMillis()
        ackPending = true
        handoverEnds = false
        setState(State.ACKNOWLEDGMENT)
        // The name and the request in one breath: do not talk over the person. Run the
        // request straight away, with no "Yes, listening" on top of their sentence.
        if (pendingWakeCommand != null) {
            Wake.log("the name and the request came in one breath — no acknowledgement spoken")
            onAckDone("one breath")
            return
        }
        val said = acknowledgement()
        Wake.acknowledging(said)
        Wake.stage(Wake.Stage.ACK_START, said)
        val token = captureToken
        main.postDelayed({
            if (token != captureToken) return@postDelayed
            if (ackPending) {
                Wake.log("the acknowledgement never reported completion — handing over anyway")
                if (handoverEnds) {
                    handoverEnds = false
                    finishConversation("said goodbye")
                } else {
                    startCommandCapture("ack deadline")
                }
            }
        }, ACK_DEADLINE_MS)
        if (!NickPrefs.speakAck(this) || NickPrefs.voiceMuted(this)) {
            Wake.log("the acknowledgement is muted in Settings — capture starts immediately")
            onAckDone("muted")
            return
        }
        speak(said, langTag())
    }

    /** The acknowledgement is over (spoken, muted, or abandoned). Act on what it was for. */
    private fun onAckDone(why: String) {
        if (!ackPending) return
        ackPending = false
        Wake.stage(Wake.Stage.ACK_DONE, why)
        if (handoverEnds) {
            handoverEnds = false
            finishConversation("said goodbye ($why)")
            return
        }
        val together = pendingWakeCommand
        pendingWakeCommand = null
        if (together != null) {
            // said in one breath: the phrase and the request. Run it instead of asking again.
            Wake.stage(Wake.Stage.INTERPRET, "the phrase and the request in one breath")
            run(together)
            return
        }
        startCommandCapture(why)
    }

    /**
     * COMMAND_CAPTURE_START: the microphone is handed to the command recogniser.
     *
     * Everything that could hold the microphone is released first — the speaker, the spotter, the
     * audio focus — and then a fresh session is asked for. The command timeout is armed here too;
     * if nothing arrives, the conversation ends with "మళ్ళీ చెప్పండి" instead of a phone that
     * waits forever.
     */
    private fun startCommandCapture(why: String) {
        if (!keepListening) return
        if (NickPrefs.micMuted(this)) {
            setState(State.MICROPHONE_OFF)
            return
        }
        if (busy) {
            Wake.log("capture not started: a command is already running")
            return
        }
        ackPending = false
        // the acknowledgement is over; the speaker must be free for the person to talk into
        speaking = false
        speakingUntil = 0L
        runCatching { tts?.stop() }
        focus(false)
        mode = Mode.COMMAND
        captureStartedAt = System.currentTimeMillis()
        firstFrameAt = 0L
        delivered = false
        sessionReadyAt = 0L
        setState(State.COMMAND_CAPTURE_START)
        Wake.stage(Wake.Stage.CAPTURE_START, why)
        val token = captureToken
        captureTimeout?.let { main.removeCallbacks(it) }
        val watchdog = Runnable {
            if (token != captureToken) return@Runnable
            if (!isCapturing()) return@Runnable
            Wake.stageFailed(Wake.Stage.RECOGNITION, "no transcript within ${COMMAND_TIMEOUT_MS / 1000}s")
            captureFailed("nothing heard before the timeout", "timeout")
        }
        captureTimeout = watchdog
        main.postDelayed(watchdog, COMMAND_TIMEOUT_MS)
        // The speaker just said "Yes, listening" (or "Say it again"). Its last 0.3 s still
        // reaches the microphone, and starting the capture in that instant made the clip
        // contain only Nick's own tail: the command was cut after 1.5 s of silence and
        // answered with another "Say it again". Wait until his voice has left the air.
        val wait = (lastSpokenAt + 500L - System.currentTimeMillis()).coerceIn(0L, 600L)
        main.postDelayed({
            if (token == captureToken && mode == Mode.COMMAND && isCapturing()) commandEars()
        }, wait)
    }

    /** When the server's speech-to-text last failed — the phone recogniser is used until then. */
    @Volatile private var cloudDownUntil = 0L

    /** Pick the quiet online ears when possible; the phone recogniser is the fallback. */
    private fun commandEars() {
        if (!keepListening || mode != Mode.COMMAND) return
        if (cloudCommandAvailable() && System.currentTimeMillis() >= cloudDownUntil) {
            if (!WakeCloud.captureActive()) cloudCommand()
            return
        }
        commandRecognizer()
    }

    /** One long, quiet command capture — no chime, no audio focus, no 12 s cut-off. */
    private fun cloudCommand() {
        val token = captureToken
        mode = Mode.COMMAND
        delivered = false
        main.postDelayed({
            if (token != captureToken || mode != Mode.COMMAND) return@postDelayed
            delivered = false
            tries++
            startAt = System.currentTimeMillis()
            setState(State.COMMAND_CAPTURE_START)
            WakeCloud.capture(this, 30_000L) { text ->
                main.post {
                    if (token != captureToken || mode != Mode.COMMAND) return@post
                    if (ackPending) return@post
                    when {
                        text == null -> {
                            // The server's speech key is out of quota or the network is down.
                            // Do not answer the person with "Say it again": ask the phone's own
                            // speech recogniser for this sentence, and remember that the
                            // server ears are down so the next command goes straight there.
                            cloudDownUntil = System.currentTimeMillis() + 20_000
                            Wake.stageFailed(Wake.Stage.RECOGNITION, "the online ears could not hear the command — using the phone recogniser")
                            if (isCapturing() && SpeechRecognizer.isRecognitionAvailable(this)) {
                                commandRecognizer()
                            } else {
                                captureFailed("the online ears could not hear the command", "online failed")
                            }
                        }
                        text.isBlank() -> captureFailed("nothing was recognised", "empty transcript")
                        else -> captureComplete(text)
                    }
                }
            }
        }, 40)
    }

    private fun isCapturing(): Boolean =
        state == State.COMMAND_CAPTURE_START ||
            state == State.COMMAND_AUDIO_RECEIVED ||
            state == State.SPEECH_RECOGNITION

    /**
     * Ask the phone's recogniser for the sentence.
     *
     * The instance is reused while it is healthy (a rebuild costs ~100 ms and the person is
     * already talking) and thrown away after five sessions, which is when Google's engine starts
     * answering every request with ERROR_CLIENT in six milliseconds.
     */
    private fun commandRecognizer() {
        if (!keepListening || mode != Mode.COMMAND) return
        if (recognizer == null || sessions >= 5) {
            if (recognizer != null) Wake.interrupted("recogniser refreshed for the command")
            discarding()
            build()
        }
        val r = recognizer ?: run {
            captureFailed("this phone has no speech recogniser", "no recogniser")
            return
        }
        runCatching { r.cancel() }
        val token = captureToken
        main.postDelayed({
            if (token != captureToken || mode != Mode.COMMAND) return@postDelayed
            delivered = false
            tries++
            sessions++
            startAt = System.currentTimeMillis()
            runCatching { r.startListening(intent(command = true)) }
                .onFailure {
                    Wake.stageFailed(Wake.Stage.CAPTURE_START, it.message ?: "startListening refused")
                    captureFailed("the microphone would not open", "start failed")
                }
        }, 40)
    }

    /**
     * What to do with a transcript that arrived during the capture.
     *
     * Empty, or Nick's own voice, is a failed attempt — not a command and not a reason to go
     * back to the phrase. The person gets a second and third attempt, then a sentence that says
     * the conversation is over.
     */
    private fun captureComplete(text: String) {
        // a prompt is being spoken: this result belongs to a session that is already over
        if (ackPending) {
            Wake.log("a transcript arrived while a prompt was speaking — dropped")
            return
        }
        captureTimeout?.let { main.removeCallbacks(it) }
        if (mode != Mode.COMMAND) {
            wakeHeard(listOf(text))
            return
        }
        if (text.isBlank()) {
            captureFailed("the recogniser returned nothing", "empty transcript")
            return
        }
        if (isOwnAcknowledgement(text)) {
            // the command session caught the tail of the acknowledgement or of the retry
            // prompt. Nothing was said by the person, so do not tell them to say it again:
            // open the microphone again, quietly, up to the normal attempt limit.
            Wake.stageFailed(Wake.Stage.RECOGNITION, "the session heard my own voice")
            captureAttempt++
            if (captureAttempt > MAX_CAPTURE_ATTEMPTS) {
                captureFailed("only my own voice was heard", "own voice")
                return
            }
            startCommandCapture("own voice ignored")
            return
        }
        Wake.stage(Wake.Stage.CAPTURE_END, text)
        setState(State.SPEECH_RECOGNITION)
        Wake.stage(Wake.Stage.RECOGNITION, text)
        Wake.transcript(text)
        if (Voice.choice(this) == Voice.Choice.AUTO) {
            val heardLang = Voice.detect(text)
            // Remember what the person actually used (including English) so the next
            // speech-to-text call is asked for the same language and does not guess.
            Voice.remember(this, heardLang)
            if (heardLang != "en-IN") {
                pinnedLang = heardLang
                autoAt = 0
            }
        }
        interpret(text)
    }

    /**
     * COMMAND_INTERPRETATION — the sentence is decided before anything is executed.
     *
     * Inside the capture the window is open by definition (the person called Nick a second ago),
     * so the judgement is about the *sentence*, not about whether the phrase was said: a filler
     * word, a television line or Nick's own voice is refused, and a request is run once.
     */
    private fun interpret(text: String) {
        setState(State.COMMAND_INTERPRETATION)
        val verdict = WakeWord.judge(
            heard = text,
            pending = pendingConfirmId != null && System.currentTimeMillis() < pendingUntil,
            windowOpen = true,
            pressed = pressNow,
            ownAck = acknowledgements(),
            wake = NickPrefs.wakeWord(this),
        )
        pressNow = false
        when (verdict) {
            is WakeWord.Verdict.Command -> {
                Wake.stage(Wake.Stage.INTERPRET, verdict.reason)
                run(verdict.text)
            }
            is WakeWord.Verdict.Answer -> {
                Wake.stage(Wake.Stage.INTERPRET, verdict.reason)
                val id = pendingConfirmId
                if (id != null) answerPending(id, verdict.yes) else repeatCapture("an answer with no question")
            }
            is WakeWord.Verdict.Wake -> {
                // the phrase again, mid-capture: they are calling again, so answer again — once
                Wake.stage(Wake.Stage.INTERPRET, verdict.reason)
                val command = verdict.command
                if (!command.isNullOrBlank()) run(command) else rearmQuietly("the phrase again")
            }
            is WakeWord.Verdict.Ignore -> {
                Wake.stageFailed(Wake.Stage.INTERPRET, verdict.reason)
                // a greeting, a filler or Nick's own echo is not a failed command; nobody is
                // helped by "Say it again" when they never said a command at all
                val softRetry = verdict.reason.startsWith("agreement") ||
                    verdict.reason.contains("own acknowledgement") ||
                    verdict.reason.contains("nothing heard")
                if (softRetry) rearmQuietly(verdict.reason) else repeatCapture(verdict.reason)
            }
        }
    }

    /**
     * An attempt that produced nothing usable: say "మళ్ళీ చెప్పండి", then open the microphone again.
     *
     * The phrase is not asked for a second time — the person is already talking to Nick — and the
     * retry is bounded, because a phone that keeps asking is a phone that will not stop.
     */
    /**
     * Re-open the microphone without speaking "Say it again."
     *
     * A greeting, a filler, the wake word said a second time, or Nick's own echo is not a
     * failed command — it is no command yet. Saying "Say it again" for those was the loop
     * people heard as a broken app. The attempt count still bounds it.
     */
    private fun rearmQuietly(why: String) {
        captureAttempt++
        Wake.stageFailed(Wake.Stage.FAILURE, "quiet retry $captureAttempt: ${why.take(60)}")
        if (captureAttempt > MAX_CAPTURE_ATTEMPTS) {
            captureFailed("gave up after $MAX_CAPTURE_ATTEMPTS attempts: $why", "attempts")
            return
        }
        startCommandCapture("quiet retry: $why")
    }

    private fun repeatCapture(why: String) {
        captureAttempt++
        Wake.stage(Wake.Stage.FAILURE, "attempt $captureAttempt: ${why.take(60)}")
        if (captureAttempt > MAX_CAPTURE_ATTEMPTS) {
            captureFailed("gave up after $MAX_CAPTURE_ATTEMPTS attempts: $why", "attempts")
            return
        }
        val token = captureToken
        ackPending = true
        handoverEnds = false
        runCatching { recognizer?.cancel() }
        setState(State.ACKNOWLEDGMENT)
        val again = line(
            "Say it again.",
            "మళ్ళీ చెప్పండి.",
            "फिर से कहिए।",
            "மீண்டும் சொல்லுங்கள்.",
            "ಇನ್ನೊಮ್ಮೆ ಹೇಳಿ.",
            "ഒന്നുകൂടി പറയൂ.",
        )
        Wake.stage(Wake.Stage.ACK_START, "retry prompt")
        main.postDelayed({
            if (token != captureToken) return@postDelayed
            if (ackPending) {
                Wake.log("the retry prompt never reported completion — capturing anyway")
                startCommandCapture("retry deadline")
            }
        }, ACK_DEADLINE_MS)
        if (!NickPrefs.speakAck(this) || NickPrefs.voiceMuted(this)) {
            onAckDone("retry, muted")
            return
        }
        speak(again, langTag())
    }

    /** A capture that cannot continue, in words a person can act on. */
    private fun captureFailed(why: String, code: String) {
        Wake.stageFailed(Wake.Stage.FAILURE, why)
        captureTimeout?.let { main.removeCallbacks(it) }
        if (captureAttempt < 1) {
            // first miss: try again quietly, without telling the person "Say it again"
            rearmQuietly(code)
            return
        }
        if (captureAttempt < MAX_CAPTURE_ATTEMPTS - 1) {
            repeatCapture(code)
            return
        }
        val token = captureToken
        ackPending = true
        handoverEnds = true
        setState(State.ACKNOWLEDGMENT)
        val done = line(
            "I did not catch that. Call me again.",
            "అర్థం కాలేదు. మళ్ళీ పిలవండి.",
            "समझ नहीं आया। फिर से बुलाइए।",
            "புரியவில்லை. மீண்டும் அழையுங்கள்.",
            "ಅರ್ಥವಾಗಲಿಲ್ಲ. ಇನ್ನೊಮ್ಮೆ ಕರೆಯಿರಿ.",
            "മനസ്സിലായില്ല. ഒന്നുകൂടി വിളിക്കൂ.",
        )
        main.postDelayed({
            if (token != captureToken) return@postDelayed
            if (ackPending) {
                handoverEnds = false
                finishConversation("gave up")
            }
        }, ACK_DEADLINE_MS)
        if (!NickPrefs.speakAck(this) || NickPrefs.voiceMuted(this)) {
            finishConversation("gave up")
            return
        }
        speak(done, langTag())
    }

    /**
     * RESULT_CONFIRMATION → IDLE_WAKE_LISTENING.
     *
     * The conversation is over, the microphone goes back to the phrase, and the state does not
     * flicker: the next thing the person hears is nothing at all until they call the phrase.
     */
    private fun finishConversation(why: String) {
        captureTimeout?.let { main.removeCallbacks(it) }
        captureToken++
        mode = Mode.WAKE
        ackPending = false
        pressNow = false
        pendingWakeCommand = null
        awakeUntil = 0
        firstFrameAt = 0L
        Wake.stage(Wake.Stage.RESULT, why)
        if (!keepListening) {
            setState(State.STOPPED)
            return
        }
        if (busy) {
            Wake.log("conversation finished while a command is still running")
            return
        }
        startWakeListening(why)
    }

    /**
     * Arm the phrase engine and wait — the only state in which Nick is listening.
     *
     * The state is set *once* here, so the wake loop underneath can restart a hundred times
     * without the notification announcing "Listening" again. That repetition was a complaint in
     * its own right.
     */
    private fun startWakeListening(why: String) {
        if (!keepListening || busy || speaking || NickPrefs.micMuted(this)) return
        if (!NickPrefs.wakeRequired(this)) {
            // No wake word wanted: every sentence is a command, like an open conversation.
            pressNow = true
            startCommandCapture("wake word not required")
            return
        }
        mode = Mode.WAKE
        if (state != State.IDLE_WAKE_LISTENING) {
            setState(State.IDLE_WAKE_LISTENING)
            Wake.log("back to the phrase ($why)")
        }
        if (useLocalEars()) {
            armLocal()
            return
        }
        // No quiet ears: never start the system recogniser in a loop. Its chime and audio
        // focus change disturb every other app; a tap on 🎤 still works for one sentence.
        note("wake word needs the online server — tap 🎤 to speak")
    }

    /**
     * Quiet phrase listening: no system recogniser, so no chime.
     *
     * The bundled model is used when its lexicon actually contains the phrase (see [WakeEngine])
     * — the default "Nivaro" is not in that lexicon, so in practice this is the online spotter:
     * AudioRecord on the phone for loudness, and one short clip sent to the server only when
     * somebody speaks. Any wake word works, in any language, with no sound from the phone.
     */
    private fun armLocal() {
        if (!keepListening || busy || speaking || NickPrefs.micMuted(this)) return
        if (state != State.IDLE_WAKE_LISTENING) setState(State.IDLE_WAKE_LISTENING)
        if (WakeEngine.onDevice(this) && !localFallback) {
            note("waiting for \"${NickPrefs.wakeDisplay(this)}\" (on-device)")
            main.postDelayed({
                if (keepListening && !busy && !speaking && !WakeEars.ready && !localFallback) {
                    localFallback = true
                    Wake.interrupted("the on-device model did not load")
                    note("on-device model unavailable — using the online spotter")
                    armCloud()
                }
            }, 6_000)
            WakeEars.start(this) { onWakeDetected("on-device spotter") }
            return
        }
        armCloud()
    }

    /** Online phrase listening through AudioRecord + the server's speech-to-text. */
    private fun armCloud() {
        if (!keepListening || busy || speaking || NickPrefs.micMuted(this)) return
        if (!WakeCloud.available(this)) {
            note("online wake needs the server — or tap the microphone button")
            return
        }
        if (state != State.IDLE_WAKE_LISTENING) setState(State.IDLE_WAKE_LISTENING)
        note("waiting for \"${NickPrefs.wakeDisplay(this)}\" (online)")
        WakeCloud.start(this) { command -> onWakeDetected("online spotter", command) }
    }

    /**
     * The wake loop on the phone's own speech service.
     *
     * Used when the offline engine cannot hear this phrase. It is the same recogniser the command
     * capture uses, in a different mode, so there is still exactly one microphone owner; the
     * session is short, silent results are cheap, and every restart is counted rather than
     * announced.
     */
    private fun wakeSession(why: String) {
        if (!keepListening || busy || speaking || NickPrefs.micMuted(this) || mode != Mode.WAKE) return
        if (recognizer == null) {
            build()
            if (recognizer == null) return
        }
        if (sessions >= 5) {
            discarding()
            build()
            if (recognizer == null) return
        }
        val r = recognizer ?: return
        runCatching { r.cancel() }
        val token = captureToken
        main.postDelayed({
            if (token != captureToken) return@postDelayed
            if (!keepListening || busy || speaking || mode != Mode.WAKE) return@postDelayed
            delivered = false
            sessionReadyAt = 0L
            tries++
            sessions++
            startAt = System.currentTimeMillis()
            runCatching { r.startListening(intent(command = false)) }.onFailure {
                Wake.stageFailed(Wake.Stage.WAKE, it.message ?: "startListening refused")
                main.postDelayed({ wakeSession("start failed") }, 800)
            }
        }, 120)
    }

    /** A transcript arrived while waiting for the phrase: is it the phrase? */
    private fun wakeHeard(candidates: List<String>) {
        val wake = NickPrefs.wakeWord(this)
        for (candidate in candidates) {
            val (front, rest) = WakeWord.wakeAtFront(candidate, wake)
            if (front) {
                onWakeDetected("phone recogniser", rest)
                return
            }
        }
        val first = candidates.firstOrNull().orEmpty()
        if (first.isNotBlank()) Wake.rejected("not the phrase: \"${first.take(40)}\"")
        // the session ended on speech that was not the phrase; listen again without ceremony
        main.postDelayed({ if (mode == Mode.WAKE) startWakeListening("not the phrase") }, 150)
    }

    /** An error while waiting for the phrase: never says anything, only keeps listening. */
    private fun wakeError(error: Int) {
        lastErr = errorName(error)
        val instant = System.currentTimeMillis() - startAt < 250
        diag = "wake: $lastErr"
        when (error) {
            SpeechRecognizer.ERROR_NO_MATCH,
            SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> {
                quietStreak++
                main.postDelayed({ if (mode == Mode.WAKE) startWakeListening("silence") }, 80)
            }
            SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> {
                setState(State.MICROPHONE_OFF)
                tapToRestore("Nick needs the microphone")
                Wake.stageFailed(Wake.Stage.WAKE, "permission refused")
            }
            SpeechRecognizer.ERROR_AUDIO,
            SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> {
                quietFailure()
                Wake.interrupted(lastErr)
                main.postDelayed({ if (mode == Mode.WAKE) startWakeListening("microphone busy") }, backoff.coerceAtLeast(800))
            }
            SpeechRecognizer.ERROR_CLIENT,
            SpeechRecognizer.ERROR_SERVER_DISCONNECTED -> {
                if (instant) instantFails++ else instantFails = 0
                discarding()
                build()
                if (instantFails >= 2) {
                    instantFails = 0
                    Wake.stageFailed(Wake.Stage.WAKE, "the speech service keeps refusing")
                    tapToRestore("The phone's speech service is not answering")
                }
                main.postDelayed({ if (mode == Mode.WAKE) startWakeListening("connection lost") }, 600)
            }
            else -> {
                quietFailure()
                main.postDelayed({ if (mode == Mode.WAKE) startWakeListening(lastErr) }, 500)
            }
        }
    }

    /**
     * The one fix Android will not let an app perform for itself.
     *
     * From Android 11 a microphone is a "while-in-use" permission: a foreground service
     * that was started from the background is not given the mic, no matter what the
     * manifest says. If Nick comes back after an OEM kill it can find itself in exactly
     * that state — running, on screen in the notification, and unable to hear. Nothing can
     * grant it except a person opening the app, so the notification says so plainly
     * instead of the app silently pretending to listen.
     */
    private fun tapToRestore(title: String) {
        runCatching {
            val open = PendingIntent.getActivity(
                this, 9,
                Intent(this, SettingsActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val n = Notification.Builder(this, CHANNEL)
                .setContentTitle(title)
                .setContentText("Android only gives a microphone to an app you have opened.")
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentIntent(open)
                .setAutoCancel(true)
                .build()
            (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).notify(NOTIF + 1, n)
        }
    }

    /** The one place a state changes: it keeps the notification and the diag honest. */
    private fun setState(next: State) {
        if (state == next) return
        state = next
        note(
            when (next) {
                /**
                 * "Listening" is a claim about a microphone, and a claim needs evidence.
                 *
                 * [Wake.alive] answers "did an audio batch arrive in the last three seconds".
                 * Only when the engine is the phone's recogniser is that not available, so the
                 * claim is then made from the state itself — and never while the microphone is
                 * closed.
                 */
                State.IDLE_WAKE_LISTENING ->
                    if (NickPrefs.micMuted(this)) "Microphone off"
                    else if (captureAlive()) "Listening for \"${NickPrefs.wakeDisplay(this)}\""
                    else "Starting the microphone…"
                State.EXACT_WAKE_DETECTED -> "Heard \"${NickPrefs.wakeDisplay(this)}\""
                State.ACKNOWLEDGMENT -> "Answering…"
                State.COMMAND_CAPTURE_START -> "Listening for your command"
                State.COMMAND_AUDIO_RECEIVED -> "Listening to you"
                State.SPEECH_RECOGNITION -> "Heard you"
                State.COMMAND_INTERPRETATION -> "Working…"
                State.ACTION_EXECUTION -> "Doing it…"
                State.RESULT_CONFIRMATION -> "Done"
                State.RECOVERING -> "Recovering the microphone…"
                State.STARTING -> "Starting the microphone…"
                State.STOPPED -> "Stopped"
                // the shade must never claim to be listening to a microphone that is closed
                State.MICROPHONE_OFF -> "Microphone off"
            },
        )
        // every transition, timestamped, for the panel and for logcat
        Wake.log("state → ${next.name.lowercase()}")
        diag = "${next.name.lowercase()} · $diag".take(120)
        if (NickPrefs.localEars(this)) {
            val engine = when {
                WakeEars.ready || WakeEars.engineActive() -> "on-device · ${WakeEars.diag}"
                WakeCloud.ready || WakeCloud.engineActive() -> "online · ${WakeCloud.diag}"
                else -> ""
            }
            if (engine.isNotEmpty()) stats = "$engine · tries $tries · last $lastErr"
        }
    }

    /**
     * "Carry on" — wherever the conversation actually is.
     *
     * The old `resume()` always re-armed the phrase engine, which is how a command that had been
     * promised (the person had already called Nick) was silently dropped: the acknowledgement
     * finished, `resume()` ran, and the phone went back to waiting for the phrase while the
     * person was saying "open YouTube".
     */
    private fun resume() {
        main.postDelayed({
            if (!keepListening) return@postDelayed
            when {
                ackPending -> startCommandCapture("resume with an acknowledgement pending")
                busy -> Unit
                speaking -> Unit
                isCapturing() -> commandEars()
                else -> startWakeListening("resume")
            }
        }, 250 + backoff)
    }

    /**
     * Stop speaking, right now, and keep listening.
     *
     * `TextToSpeech.stop()` is the only thing that ends a sentence mid-word; the state has to
     * follow in the same breath, or the service sits in SPEAKING_RESPONSE with a microphone it
     * will not open — the "it went quiet after I pressed stop" bug.
     */
    private fun hush() {
        val was = speaking
        speaking = false
        speakingUntil = 0L
        runCatching { tts?.stop() }
        focus(false)
        note(if (was) "stopped speaking — still listening" else "nothing to stop — still listening")
        if (was) {
            if (ackPending) {
                onAckDone("speech stopped")
            } else if (finishWhenQuiet) {
                finishWhenQuiet = false
                finishConversation(finishWhy)
            } else {
                setState(State.RESULT_CONFIRMATION)
                resume()
            }
        }
    }

    /**
     * Make the microphone state true, not just displayed.
     *
     * Off: the recogniser is cancelled and destroyed, the on-device spotter is released, and
     * the state says so — a phone that claims to be listening with a closed microphone is
     * exactly the report this fixes. On: listening is re-armed at once.
     */
    private fun applyMicMute() {
        if (NickPrefs.micMuted(this)) {
            WakeEars.pause()
            WakeCloud.pause()
            discarding()
            setState(State.MICROPHONE_OFF)
            note("microphone off — turn it on in Live")
            return
        }
        pressNow = false
        setState(State.IDLE_WAKE_LISTENING)
        note("microphone on")
        rebuild()
    }

    /**
     * Space out the retries on a microphone that is not answering.
     *
     * A recogniser that fails in a tight loop — no network, no speech service, another
     * app holding the microphone — is worse than one that waits: it burns the battery,
     * trips ERROR_TOO_MANY_REQUESTS, and the phone stays silent anyway. Quiet failures
     * lengthen the gap up to eight seconds and a successful result resets it.
     */
    private var backoff = 0L

    /**
     * A recogniser that cannot hear the language it was given.
     *
     * If the phone is set to Telugu, the recogniser is asked for Telugu — and on phones
     * without a Telugu model (or without the language pack downloaded) every attempt
     * ends with no result at all. Nothing in the callback says "wrong language", so the
     * only signal is a run of empty results, and the cure is to try English, which every
     * Indian phone recognises and which still contains the wake word.
     */
    private var quietStreak = 0
    @Volatile private var englishFallback = false

    /**
     * How the ears die, in numbers, so the diagnostics screen can answer "why".
     *
     * Every Android guide to always-on `SpeechRecognizer` says the same thing and each of
     * them says it for a different reason: the recogniser is a *bound service*, and the
     * binder to it goes stale. Google's engine drops the connection after a session
     * ("Connection to speech recognition service lost"), a different voice-input service
     * being selected strands it on error 11 until the app restarts, and a reused instance
     * then fails every `startListening()` in about six milliseconds — silently, forever.
     * Reusing one recognizer for a day of listening is the bug; replacing it is the fix.
     */
    private var sessions = 0          // listening sessions on the current recogniser
    private var restarts = 0          // recognisers thrown away since the service started
    private var tries = 0             // startListening() calls
    private var startAt = 0L          // when the current startListening() was issued
    private var heardSinceStart = false // has this service ever produced a transcript
    private var instantFails = 0      // errors that arrived before any audio could exist
    private var lastErr = "none"      // the last error, by name
    @Volatile private var usingGoogle = false  // pinned to Speech services by Google

    /** Auto tries the languages in turn: the one that fails is not asked for again. */
    private fun rotateAutoLang() {
        if (Voice.choice(this) == Voice.Choice.AUTO && pinnedLang == null) {
            autoAt = (autoAt + 1) % autoLangs.size
        }
    }

    private fun quietFailure() {
        backoff = if (backoff == 0L) 800 else (backoff * 2).coerceAtMost(8_000)
    }

    private fun alive() {
        backoff = 0
        failures = 0
    }

    /** Throw the recogniser away and build a new one — the only cure for a dead one. */
    /**
     * A press on the bubble: open the ears for one sentence.
     *
     * No wake word is needed for that sentence (the finger is the wake word), and the ears
     * close again by themselves — [quiet] stays set until the next press.
     */
    private fun beginPress() {
        if (!keepListening) return
        if (busy) {
            note("a command is already running")
            return
        }
        pressNow = true
        captureToken++
        captureAttempt = 0
        firstFrameAt = 0L
        awakeUntil = System.currentTimeMillis() + NickPrefs.awakeMs(this)
        // the finger is the permission: no phrase, no acknowledgement, straight to the sentence
        setState(State.EXACT_WAKE_DETECTED)
        Wake.stage(Wake.Stage.WAKE, "the microphone was pressed")
        WakeEars.pause()
        WakeCloud.pause()
        main.postDelayed({
            if (keepListening && pressNow) startCommandCapture("pressed")
        }, 120)
    }

    private fun rebuild() {
        if (!keepListening) return
        if (NickPrefs.micMuted(this)) {
            discarding()
            setState(State.MICROPHONE_OFF)
            return
        }
        discarding()
        listen()
    }

    /** Every sentence Nick may have just said, in the languages he says it. */
    private fun acknowledgements(): List<String> = listOf(
        acknowledgement(),
        "Yes, listening.",
        "Yes, I am listening.",
        "చెప్పండి, వింటున్నాను.",
        "हाँ, सुन रहा हूँ।",
        "Say it again.",
        "మళ్ళీ చెప్పండి.",
    )

    /** Finish the conversation once the mouth is quiet — never talk over the microphone. */
    private fun endAfterSpeech(why: String) {
        if (speaking) {
            finishWhenQuiet = true
            finishWhy = why
            return
        }
        finishConversation(why)
    }

    private fun discarding() {
        runCatching { recognizer?.cancel() }
        runCatching { recognizer?.destroy() }
        recognizer = null
        sessions = 0
        restarts++
        lastSign = System.currentTimeMillis()
    }

    /**
     * Build the recogniser, and pick the right one when the phone picked a broken one.
     *
     * Android 12 shipped "Android System Intelligence" (`AiAiSpeechRecognition`) as a
     * speech-input service that does not actually implement `SpeechRecognizer`: it answers
     * every `startListening()` with ERROR_CLIENT in a few milliseconds. It can become the
     * default on its own after an upgrade. Two instant failures is that signature, and the
     * cure the platform gives us is to name the service we want instead of taking the
     * default — Speech services by Google, which is on essentially every phone that can
     * recognise Indian languages at all.
     */
    private fun build() {
        recognizer = null
        val fresh = runCatching {
            if (usingGoogle) {
                SpeechRecognizer.createSpeechRecognizer(
                    this,
                    android.content.ComponentName(
                        "com.google.android.tts",
                        "com.google.android.apps.speech.tts.googletts.service.GoogleTTSRecognitionService",
                    ),
                )
            } else {
                SpeechRecognizer.createSpeechRecognizer(this)
            }
        }.getOrNull()

        if (fresh == null && !usingGoogle) {
            usingGoogle = true
            build()
            return
        }
        if (fresh == null) {
            note("this phone has no speech recogniser")
            main.postDelayed({ if (keepListening) build() }, 5_000)
            return
        }
        recognizer = fresh
        runCatching { fresh.setRecognitionListener(listener) }
        sessions = 0
        lastSign = System.currentTimeMillis()
        diag = "ears open · restarts $restarts" + if (usingGoogle) " · google" else ""
    }

    private fun errorName(code: Int): String = when (code) {
        1 -> "network"
        2 -> "network timeout"
        3 -> "audio"
        4 -> "server"
        5 -> "client"
        6 -> "speech timeout"
        7 -> "no match"
        8 -> "recogniser busy"
        9 -> "permission"
        10 -> "too many requests"
        11 -> "server disconnected"
        12 -> "language unavailable"
        13 -> "language not supported"
        else -> "error $code"
    }

    /**
     * The request sent to the recogniser, for one of the two modes.
     *
     * WAKE asks for a short, local, multi-candidate reading of the phrase: offline where the
     * phone has an offline model, five alternatives so the engine's own near-misses get a fair
     * hearing, no partials (nothing to show a person) and a fast end.
     *
     * COMMAND asks for the sentence: partials on (so the screen can show what was heard), one
     * result, a longer silence window, and the language rotation that makes Telugu work.
     */
    private fun intent(command: Boolean): Intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, packageName)
        putExtra(
            RecognizerIntent.EXTRA_LANGUAGE_MODEL,
            if (command) RecognizerIntent.LANGUAGE_MODEL_FREE_FORM else RecognizerIntent.LANGUAGE_MODEL_WEB_SEARCH,
        )
        val chosen = Voice.choice(this@VoiceService)
        val auto = command && chosen == Voice.Choice.AUTO && !englishFallback
        val tag = when {
            // The wake word is heard in the person's chosen language, or in the rotation
            // (Telugu first) when Auto is selected — so "Nivaro" in Telugu, Hindi, Tamil,
            // Kannada or English is all heard, and silence moves to the next language.
            !command -> if (chosen != Voice.Choice.AUTO) chosen.tag
                else pinnedLang ?: autoLangs[quietStreak % autoLangs.size]
            englishFallback -> "en-IN"
            auto -> pinnedLang ?: autoLangs[autoAt % autoLangs.size]
            else -> chosen.tag
        }
        putExtra(RecognizerIntent.EXTRA_LANGUAGE, tag)
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, tag)
        if (auto) {
            // API 34+: let the recogniser switch languages itself. String keys on purpose —
            // an older recogniser ignores extras it does not know, and the rotation below
            // still works there.
            putExtra("android.speech.extra.ENABLE_LANGUAGE_DETECTION", true)
            putStringArrayListExtra("android.speech.extra.LANGUAGE_DETECTION_ALLOWED_LANGUAGES", ArrayList(autoLangs))
            putExtra("android.speech.extra.LANGUAGE_SWITCH_ALLOWED", true)
        }
        if (command) {
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            // a sentence, not a syllable: 1.2 s of silence ends it, and the shortest useful
            // utterance is half a second, so "open YouTube" is never cut in half
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 1_200L)
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 1_200L)
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, 500L)
        } else {
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false)
            // every reading the engine has: the phrase is checked against all of them, exactly
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 5)
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 600L)
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 600L)
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, 250L)
            // the wake word is the one place where a round trip to a server is unacceptable
            putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
        }
    }

    private val listener = object : RecognitionListener {
        override fun onReadyForSpeech(params: Bundle?) {
            lastSign = System.currentTimeMillis()
            sessionReadyAt = lastSign
            if (mode == Mode.COMMAND) {
                if (firstFrameAt == 0L) {
                    firstFrameAt = lastSign
                    Wake.stage(Wake.Stage.FIRST_FRAME, "ready")
                }
                if (state == State.COMMAND_CAPTURE_START) setState(State.COMMAND_AUDIO_RECEIVED)
            }
        }

        override fun onBeginningOfSpeech() {
            // barge-in: a person talking has stopped listening to the answer
            if (speaking) {
                speaking = false
                finishWhenQuiet = false
                runCatching { tts?.stop() }
            }
            if (mode == Mode.COMMAND && state != State.COMMAND_AUDIO_RECEIVED) {
                setState(State.COMMAND_AUDIO_RECEIVED)
            }
            Wake.stage(Wake.Stage.FIRST_FRAME, "beginning of speech")
        }

        override fun onRmsChanged(rmsdB: Float) {}
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() {
            if (mode == Mode.COMMAND) Wake.stage(Wake.Stage.CAPTURE_END, "end of speech")
        }

        override fun onEvent(eventType: Int, params: Bundle?) {}

        override fun onPartialResults(partialResults: Bundle?) {
            // a callback from a session that has already been torn down is not a sentence
            if (!keepListening || recognizer == null) return
            lastSign = System.currentTimeMillis()
            if (firstFrameAt == 0L) {
                firstFrameAt = lastSign
                Wake.stage(Wake.Stage.FIRST_FRAME, "partial results")
            }
            if (mode != Mode.COMMAND) return
            val text = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()
            if (!text.isNullOrBlank() && !busy) {
                if (state == State.COMMAND_CAPTURE_START || state == State.COMMAND_AUDIO_RECEIVED) {
                    setState(State.SPEECH_RECOGNITION)
                }
                note("“$text”")
            }
        }

        override fun onResults(results: Bundle?) {
            if (!keepListening || recognizer == null) return
            val candidates = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                ?.map { it.trim() }?.filter { it.isNotEmpty() }.orEmpty()
            lastSign = System.currentTimeMillis()
            sessionReadyAt = lastSign
            heardSinceStart = true
            alive()
            quietStreak = 0
            if (candidates.isNotEmpty()) diag = "heard: ${candidates.first().take(70)}"

            /**
             * WAKE mode: a session that ends has to *continue*, not stop.
             *
             * In this mode the recogniser is the phrase engine, so a result is either the phrase
             * or not the phrase — and either way the next session starts immediately. Returning
             * here without restarting is what would leave the phone deaf after the first thing
             * anybody said.
             */
            if (mode == Mode.WAKE) {
                if (delivered) return
                delivered = true
                wakeHeard(candidates)
                return
            }

            // COMMAND mode: one transcript per conversation, however many callbacks arrive
            if (delivered) {
                Wake.stageFailed(Wake.Stage.RECOGNITION, "a second result for one sentence")
                return
            }
            delivered = true
            if (candidates.isEmpty()) {
                Wake.stageFailed(Wake.Stage.RECOGNITION, "an empty result")
                captureFailed("the recogniser returned nothing", "empty transcript")
                return
            }
            captureComplete(candidates.first())
        }

        override fun onError(error: Int) {
            if (!keepListening || recognizer == null) return
            // an error from a session cancelled on purpose (a retry prompt, a handover) is not
            // a failure of anything: acting on it would be the retry loop that never ends
            if (ackPending) {
                Wake.log("ignoring \"" + errorName(error) + "\" from a session cancelled on purpose")
                return
            }
            lastSign = System.currentTimeMillis()
            lastErr = errorName(error)
            diag = "last: $lastErr" + if (usingGoogle) " · google" else ""
            if (mode == Mode.WAKE) {
                wakeError(error)
                return
            }
            captureError(error)
        }
    }

    /**
     * A capture that ended in an error: the difference between "I did not hear you" and "the
     * microphone is gone".
     */
    private fun captureError(error: Int) {
        val instant = System.currentTimeMillis() - startAt < 250
        Wake.stageFailed(Wake.Stage.RECOGNITION, lastErr)
        when (error) {
            SpeechRecognizer.ERROR_NO_MATCH,
            SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> {
                // In Auto the first language may not be installed on this phone (Telugu is
                // tried first): move to the next one instead of asking for the same
                // missing language on every retry.
                rotateAutoLang()
                captureFailed("nothing was recognised", "no match")
            }
            12, 13 -> {
                rotateAutoLang()
                quietFailure()
                discarding()
                build()
                if (captureAttempt < MAX_CAPTURE_ATTEMPTS - 1) repeatCapture("language unavailable") else captureFailed("this phone cannot recognise that language", "language")
            }
            SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> {
                setState(State.MICROPHONE_OFF)
                tapToRestore("Nick needs the microphone")
            }
            SpeechRecognizer.ERROR_AUDIO, SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> {
                quietFailure()
                discarding()
                build()
                if (captureAttempt < MAX_CAPTURE_ATTEMPTS - 1) repeatCapture("microphone busy") else captureFailed("the microphone was busy", "busy")
            }
            SpeechRecognizer.ERROR_CLIENT -> {
                if (instant) instantFails++ else instantFails = 0
                discarding()
                build()
                if (captureAttempt < MAX_CAPTURE_ATTEMPTS - 1) repeatCapture("the recogniser dropped the session") else captureFailed("the recogniser refused the session", "client")
            }
            else -> {
                if (instant) instantFails++ else instantFails = 0
                if (instantFails >= 2) {
                    instantFails = 0
                    discarding()
                    build()
                    tapToRestore("The phone's speech service is not answering")
                }
                if (captureAttempt < MAX_CAPTURE_ATTEMPTS - 1) repeatCapture(lastErr) else captureFailed(lastErr, "error")
            }
        }
    }

    /* ------------------------------------------------------------- thinking */

    /**
     * The same sentence in the language Nick is speaking.
     *
     * Every spoken string in this service is written once, in all six, and chosen by what the
     * person actually used — English first, because that is the fallback when nothing has been
     * said yet.
     */
    private fun line(en: String, te: String, hi: String, ta: String, kn: String, ml: String): String =
        when (langTag().substringBefore('-')) {
            "te" -> te
            "hi" -> hi
            "ta" -> ta
            "kn" -> kn
            "ml" -> ml
            else -> en
        }

    /** One word, in the language the phone is in. */
    /**
     * Is the conversation still open from the last wake?
     *
     * One name buys a short window of follow-ups — "నిక్, యూట్యూబ్ తెరువు" then "పాట వేయి" —
     * and nothing more. Outside it, a sentence has to begin with the name.
     */
    /** Does this transcript match the sentence Nick himself just said? */
    private fun isOwnAcknowledgement(text: String): Boolean {
        val t = text.lowercase(Locale.ROOT).replace(Regex("[\\p{P}\\s]+"), " ").trim()
        if (t.length > 60 || t.isEmpty()) return false
        val heard = t.split(" ").filter { it.isNotEmpty() }
        // every sentence Nick may have just said: the acknowledgement and the retry prompt,
        // in every language he speaks them in
        for (ack in acknowledgements()) {
            val mine = ack.lowercase(Locale.ROOT).replace(Regex("[\\p{P}\\s]+"), " ").trim()
                .split(" ").filter { it.isNotEmpty() }
            if (mine.isEmpty()) continue
            if (heard == mine) return true
            // The recogniser may drop or mangle a word. The WHOLE prompt must be there (one
            // missing word for a long prompt), never just two words that also happen to
            // occur in a real command like "play it again" for "Say it again."
            val hit = mine.count { heard.contains(it) }
            if (mine.size >= 2 && hit == mine.size && heard.size <= mine.size + 1) return true
            if (mine.size >= 4 && hit >= mine.size - 1 && heard.size <= mine.size + 1) return true
        }
        return false
    }

    private fun acknowledgement(): String = when (langTag().substringBefore('-')) {
        "te" -> "అవును, వింటున్నాను."
        "hi" -> "हाँ, सुन रहा हूँ।"
        "ta" -> "சொல்லுங்க, கேட்கிறேன்."
        "kn" -> "ಹೇಳಿ, ಕೇಳುತ್ತಿದ್ದೇನೆ."
        "ml" -> "പറയൂ, കേൾക്കുന്നു."
        "bn" -> "বলুন, শুনছি।"
        "ur" -> "بولیے، سن رہا ہوں۔"
        // the sentence that was asked for, word for word
        else -> "Yes, listening."
    }

    /** "I heard you, the server is waking up" — in the language of the conversation. */
    private fun oneMoment(): String = when (langTag().substringBefore('-')) {
        "te" -> "ఒక్క క్షణం."
        "hi" -> "एक पल।"
        "ta" -> "ஒரு நிமிடம்."
        "kn" -> "ಒಂದು ಕ್ಷಣ."
        "ml" -> "ഒരു നിമിഷം."
        else -> "One moment."
    }

    /**
     * "yes" or "no" for the action the safety gate is holding.
     *
     * The word has already been identified as an answer by [WakeWord] — this only acts on it, so
     * that a "yes" said to somebody else in the room cannot approve an action. The gate is the
     * combination: a question is open, and the sentence was the answer to it.
     */
    private fun answerPending(id: String, yes: Boolean) {
        val b = base
        pendingConfirmId = null
        if (yes) {
            if (b != null) {
                note("approved")
                background { runCatching { AgentHttp.approve(b, NickLink.session, id, true) } }
            }
            speak(line("Okay, doing it.", "సరే, చేస్తున్నాను.", "ठीक है, कर रहा हूँ।", "சரி, செய்கிறேன்.", "ಸರಿ, ಮಾಡುತ್ತಿದ್ದೇನೆ.", "ശരി, ചെയ്യുന്നു."))
            endAfterSpeech("answered yes")
            return
        }
        if (b != null) {
            note("refused")
            background { runCatching { AgentHttp.approve(b, NickLink.session, id, false) } }
        }
        speak(line("Cancelled.", "రద్దు చేశాను.", "रद्द कर दिया।", "ரத்து செய்தேன்.", "ರದ್ದು ಮಾಡಿದೆ.", "റദ്ദാക്കി."))
        endAfterSpeech("answered no")
    }

    private fun yesOrNo(): String = line(
        "Say yes or no.",
        "అవునా కాదా చెప్పండి.",
        "हाँ या ना कहिए।",
        "ஆம் அல்லது இல்லை என்று சொல்லுங்கள்.",
        "ಹೌದು ಅಥವಾ ಇಲ್ಲ ಎಂದು ಹೇಳಿ.",
        "അതെയോ അല്ലയോ എന്ന് പറയൂ.",
    )

    private fun run(goal: String) {
        val b = base ?: run {
            speak("Set the server first, in Nick Bridge.")
            return
        }
        if (NickLink.session.isNullOrBlank()) {
            /**
             * A free host spins down, and a cold start is thirty to sixty seconds.
             *
             * Until now a sentence said during that minute was *thrown away*: "the phone is
             * not connected yet", no request, no API call at all. To a person that is
             * indistinguishable from an assistant that ignores them — and it is exactly
             * what "it is not calling the API" meant. The sentence is now held and run the
             * moment the socket is up, with the notification saying so, and nothing is
             * spoken over the person.
             */
            if (pendingGoal == null) {
                pendingGoal = goal
                pendingGoalUntil = System.currentTimeMillis() + 15_000
                setState(State.COMMAND_INTERPRETATION)
                note("waking the server for: $goal")
                /**
                 * A cold host takes up to a minute, and silence for a minute is
                 * indistinguishable from a deaf assistant — the reported complaint. One short
                 * sentence says "I heard you, I am waking up", once per request, and never
                 * over a person who is still speaking.
                 */
                main.postDelayed({
                    if (pendingGoal != null && NickLink.session.isNullOrBlank()) speak(oneMoment())
                }, 1_500)
            }
            NickLink.start(this)
            main.postDelayed({ retryPending() }, 1_200)
            return
        }
        busy = true
        busyUntil = System.currentTimeMillis() + 90_000
        Wake.capturing()
        Wake.stage(Wake.Stage.ACTION_START, goal.take(60))
        setState(State.COMMAND_INTERPRETATION)
        // the one sound in the app: a soft tink that the request was taken (no device tones)
        if (NickPrefs.beepStart(this)) Sounds.start()
        saidLang = Voice.tagFor(this, goal)
        Voice.remember(this, saidLang)
        note("working: $goal")
        // from here the sentence is being carried out; the microphone is not needed until the
        // result has been spoken, and the conversation stays open until then
        mode = Mode.COMMAND
        runCatching { recognizer?.cancel() }

        val sessionId = NickLink.session
        background {
            AgentHttp.run(
                base = b,
                session = sessionId,
                goal = goal,
                onEvent = { event -> main.post { handleEvent(event) } },
                onError = { message ->
                    main.post {
                        busy = false
                        busyUntil = 0L
                        setState(State.RECOVERING)
                        Wake.stageFailed(Wake.Stage.ACTION_DONE, message.take(70))
                        note(message.take(60))
                        speak(message)
                        endAfterSpeech("run failed")
                    }
                },
            )
            main.post {
                // the stream is over; if the server never sent "done", this is the finish
                if (busy) {
                    busy = false
                    busyUntil = 0L
                    endAfterSpeech("run finished")
                }
            }
        }
    }

    /**
     * Run the sentence that was waiting for the connection.
     *
     * Deliberately patient: a cold Render instance takes about a minute, and a person who
     * has already said "open YouTube" should not have to say it again because the host was
     * asleep. After a minute the app says so once, in a sentence a person can act on.
     */
    private fun retryPending() {
        val goal = pendingGoal ?: return
        if (!keepListening) {
            pendingGoal = null
            return
        }
        if (busy) return
        if (!NickLink.session.isNullOrBlank()) {
            pendingGoal = null
            note("connected — running: $goal")
            run(goal)
            return
        }
        if (System.currentTimeMillis() > pendingGoalUntil) {
            pendingGoal = null
            // Do not drop the sentence: run it now even if the phone is not paired,
            // so the question is still answered (the server uses its simulator).
            // App actions will not reach the phone until the bridge connects.
            note("running without the phone link")
            run(goal)
            return
        }
        note("still waking the server… (${NickLink.current()})")
        NickLink.start(this)
        main.postDelayed({ retryPending() }, 2_500)
    }

    private fun handleEvent(event: JSONObject) {
        when (event.optString("type")) {
            "assistant" -> {
                val text = event.optString("text").trim()
                // the tag is the server's answer to "which language is this conversation in"
                val tag = event.optString("lang").takeIf { it.isNotBlank() }
                if (text.isNotEmpty()) speak(text, tag)
            }

            "confirm" -> {
                val confirm = event.optJSONObject("confirm") ?: return
                val id = confirm.optString("id")
                if (id.isEmpty()) return
                pendingConfirmId = id
                pendingUntil = System.currentTimeMillis() + 60_000
                val reason = confirm.optString("reason").ifBlank { confirm.optString("detail") }
                speak("$reason ${yesOrNo()}")
            }

            "action", "step" -> {
                setState(State.ACTION_EXECUTION)
                val what = event.optString("text").ifBlank { event.optString("name") }
                Wake.stage(Wake.Stage.ACTION_START, what.take(60))
            }

            "error" -> {
                val text = event.optString("text").trim()
                if (text.isNotEmpty()) speak(text)
            }

            "summary" -> {
                // what the server actually achieved, so the sound never lies
                lastRunOk = event.optJSONObject("data")?.optBoolean("ok", false) ?: false
            }

            "done" -> {
                busy = false
                busyUntil = 0L
                if (NickPrefs.beepDone(this)) {
                }
                Wake.stage(Wake.Stage.ACTION_DONE, "the server finished")
                setState(State.RESULT_CONFIRMATION)
                // the result is being spoken (or already is); the phrase comes back afterwards
                endAfterSpeech("done")
            }
        }
    }

    /* ------------------------------------------------------------- the mouth */

    private fun speak(text: String, tag: String? = null) {
        val said = Voice.speakable(text)
        if (said.isEmpty()) return
        // muted is muted: the notification still shows the answer, the speaker stays off
        if (NickPrefs.voiceMuted(this)) return
        // Nick must never be the thing he hears next: the spotter lets go of the
        // microphone for the length of the answer, and the recogniser never runs then.
        WakeEars.pause()
        WakeCloud.pause()
        // The language of the *answer*: a Telugu question answered in Telugu gets a Telugu
        // voice, and an English one gets English, in the same conversation.
        /**
         * The language of the answer, in one line.
         *
         * The server sends the tag with the sentence because it knows which language the
         * conversation is in; without it the phone reads the letters of the reply, and the
         * phone's own menus are never consulted. A Telugu question cannot come back in an
         * English voice any more, because the voice is picked from the sentence.
         */
        saidLang = Voice.speechTag(this, said, tag)
        Voice.remember(this, saidLang)
        applyLanguage(saidLang)
        // ask for the audio only for as long as the answer takes: a ducked song is fine,
        // a song stopped for a whole conversation is not
        focus(true)
        val engine = tts
        if (engine == null) {
            // no engine at all: say nothing and keep listening, rather than going deaf
            if (ackPending) onAckDone("no voice engine") else resume()
            return
        }
        speaking = true
        setState(State.RESULT_CONFIRMATION)
        // a generous deadline, scaled to the answer: ~120 ms per character plus a second
        speakingUntil = System.currentTimeMillis() + 1_000 + said.length * 120L
        val accepted = runCatching {
            engine.speak(said, TextToSpeech.QUEUE_FLUSH, null, "nick-" + System.currentTimeMillis())
        }.getOrDefault(TextToSpeech.ERROR)
        if (accepted == TextToSpeech.ERROR) {
            speaking = false
            Wake.stageFailed(Wake.Stage.ACK_DONE, "the speech engine refused the sentence")
            when {
                ackPending -> onAckDone("no voice engine")
                finishWhenQuiet -> {
                    finishWhenQuiet = false
                    finishConversation(finishWhy)
                }
                else -> resume()
            }
        }
    }

    /**
     * Audio focus, for the length of one answer.
     *
     * Without it, music keeps playing under the reply and the microphone hears both —
     * the assistant transcribing a song, or its own voice, as the next command. With it,
     * the phone ducks what it was playing, the answer is audible, and the release puts
     * everything back.
     */
    private var focused = false

    /** The conversation's language for the short phrases Nick says himself. */
    private fun langTag(): String = Voice.conversationTag(this)

    /** a real listener, because a null one is a null pointer on some Android versions */
    private val focusListener = android.media.AudioManager.OnAudioFocusChangeListener { }

    private fun focus(on: Boolean) {
        // Deliberately never requests audio focus. Asking Android to duck made videos,
        // music and TalkBack quiet or pause whenever Nick spoke or listened. Nick mixes
        // his short reply over what is playing and leaves every other app at full volume.
        focused = false
        if (on) focused = false
    }

    /**
     * Set the voice for a language tag.
     *
     * There is no system-locale fallback, on purpose: falling back to the phone's default is
     * how a Telugu answer was read out by an English voice. If the language is missing the
     * request still stands — the engine uses the closest voice it has, and
     * [Voice.remember] keeps the conversation honest for the next sentence.
     */
    private fun applyLanguage(tag: String) {
        val engine = tts ?: return
        val wanted = Locale.forLanguageTag(tag)
        if (wanted.language.isBlank()) return
        runCatching {
            val voices = engine.voices.orEmpty()
            val matching = voices.filter { it.locale.language == wanted.language }
            val available = runCatching { engine.isLanguageAvailable(wanted) }
                .getOrDefault(TextToSpeech.LANG_NOT_SUPPORTED)
            val supported = available >= TextToSpeech.LANG_AVAILABLE || matching.isNotEmpty()
            if (!supported) {
                // Never force an unsupported locale into the engine: it leaves the previous
                // voice (English or Hindi) reading this language, which is the "terrible"
                // sound people hear. Keep the last good voice and log the fact.
                Wake.log("no ${wanted.displayLanguage} voice on this phone — keeping the current voice")
                return@runCatching
            }
            val set = runCatching { engine.setLanguage(wanted) }
                .getOrDefault(TextToSpeech.LANG_NOT_SUPPORTED)
            if (set < TextToSpeech.LANG_AVAILABLE && matching.isEmpty()) {
                Wake.log("this phone has no ${wanted.displayLanguage} voice — install it in Settings → Text-to-speech")
                return@runCatching
            }
            /**
             * The best voice the phone already has — no key, no quota, no subscription.
             * Network ("hd"/"wavenet"/"neural") voices sound far better than compact offline
             * ones, so they rank above the offline voice; the exact region ranks above a
             * same-language voice from another country.
             */
            fun score(v: android.speech.tts.Voice): Int {
                var n = v.quality * 10
                val name = v.name.lowercase(Locale.ROOT)
                if (listOf("network", "wavenet", "neural", "hd").any { name.contains(it) }) n += 12
                if (name.contains("compact")) n -= 15
                if (!v.isNetworkConnectionRequired) n += 6
                if (v.locale == wanted) n += 8
                return n
            }
            val best = matching.sortedByDescending { score(it) }
                .firstOrNull { it.locale.country == wanted.country }
                ?: matching.maxByOrNull { score(it) }
            if (best != null) engine.voice = best
            engine.setSpeechRate(NickPrefs.speechRate(this) / 100f)
            engine.setPitch(1.0f)
        }
    }

    /* ---------------------------------------------------------- notification */

    /**
     * The notification is the only window onto the ears while another app is in front.
     *
     * So it carries the numbers, not just a mood: how many times the microphone was
     * started, how many recognisers were thrown away, and the name of the last error. A
     * screenshot of one notification then says exactly why a phone went deaf, instead of
     * "it does not respond".
     */
    private fun note(text: String) {
        /**
         * The same sentence is not news.
         *
         * Every internal restart used to rewrite the shade with the same words, and to a person
         * watching the notification that reads as the assistant announcing "Listening" over and
         * over. A notification is only touched when what it says actually changes.
         */
        if (text == status && running) return
        status = text
        if (running) {
            runCatching {
                (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
                    .notify(NOTIF, notification(text))
            }
        }
    }

    private fun notification(text: String): Notification {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 26 && manager.getNotificationChannel(CHANNEL) == null) {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL, "Nick is listening", NotificationManager.IMPORTANCE_LOW).apply {
                    description = "Shows while Nick can hear you. Nothing is recorded without a command."
                    setShowBadge(false)
                },
            )
        }

        val open = PendingIntent.getActivity(
            this, 0, Intent(this, TalkActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val stop = PendingIntent.getService(
            this, 1,
            Intent(this, VoiceService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

        val builder = if (Build.VERSION.SDK_INT >= 26)
            Notification.Builder(this, CHANNEL) else @Suppress("DEPRECATION") Notification.Builder(this)

        return builder
            .setContentTitle("Nick is listening")
            .setContentText(text)
            /**
             * One line of evidence under the state, readable from any app.
             *
             * This is what settles "it says Listening but nothing happens": pull the shade down
             * while standing in Instagram and it says how many frames the microphone has
             * delivered, how many times the name has fired, and how long the acknowledgement
             * took. A number that does not move is a microphone that is not open — visible
             * without opening Nick's screen or a laptop.
             */
            .setSubText(
                if (stats.startsWith("no attempts")) Wake.summary() + " · " + stats
                else "${Wake.summary()} · $stats",
            )
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setOngoing(true)
            .setContentIntent(open)
            .addAction(
                Notification.Action.Builder(
                    android.graphics.drawable.Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
                    "Stop",
                    stop,
                ).build(),
            )
            .build()
    }
}

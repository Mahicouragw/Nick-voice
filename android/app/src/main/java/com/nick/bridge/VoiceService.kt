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
        IDLE_LISTENING,
        WAKE_WORD_DETECTED,
        ACTIVATION_RESPONSE,
        COMMAND_LISTENING,
        COMMAND_PROCESSING,
        ACTION_EXECUTING,
        SPEAKING_RESPONSE,
        WAITING_FOR_NEXT_COMMAND,
        ERROR_RECOVERY,
        STOPPED,
        /** the microphone is switched off from the Live controls — never shown as listening */
        MICROPHONE_OFF,
    }

    companion object {
        const val ACTION_STOP = "com.nick.bridge.voice.STOP"

        /** a press on the floating button: one sentence, no wake word, then quiet again */
        const val ACTION_LISTEN = "com.nick.bridge.voice.LISTEN"
        private const val CHANNEL = "nick_voice"
        private const val NOTIF = 4311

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
    private val autoLangs = listOf("te-IN", "en-IN", "hi-IN")
    private var autoAt = 0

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
    private val watchdog = object : Runnable {
        override fun run() {
            if (!keepListening) return
            val quietFor = System.currentTimeMillis() - lastSign
            if (busy && System.currentTimeMillis() > busyUntil) {
                // the run never finished: the answer never came, so stop waiting for it
                setState(State.ERROR_RECOVERY)
                busy = false
                lastSign = System.currentTimeMillis()
                resume()
            }
            if (speaking && System.currentTimeMillis() > speakingUntil) {
                // the engine never finished, or never started: stop waiting on it
                note("speech gave no answer — listening again")
                runCatching { tts?.stop() }
                focus(false)
                speaking = false
                resume()
            }
            // The conversation window has closed: nobody is following up, so the
            // recogniser stops being needed and the on-device spotter takes the
            // microphone back. This is the hand-back that keeps battery honest.
            val idle = !busy && !speaking
            val windowClosed = System.currentTimeMillis() > awakeUntil
            if (idle && windowClosed && useLocalEars() && recognizer != null) {
                note("window closed — on-device ears")
                discarding()
                armLocal()
            }
            // Last line of defence against a permanently silent assistant: no recogniser,
            // no spotter, nobody talking — and nothing listening. Re-arm.
            if (!busy && !speaking && recognizer == null && !WakeEars.ready &&
                System.currentTimeMillis() - lastSign > 10_000
            ) {
                note("nothing is listening — re-arming")
                listen()
            }
            if (!busy && !speaking && localFallback && recognizer == null) {
                note("restarting the phone's speech service")
                listenCloud()
            }
            if (!busy && !speaking && quietFor > 20_000 && !useLocalEars()) {
                note("restarting the microphone")
                lastSign = System.currentTimeMillis()
                rebuild()
            }
            /**
             * A microphone that delivers no audio at all is not a quiet room.
             *
             * The spotter reports every batch, so "no batch for six seconds while listening" is
             * a fact rather than a guess: the input was taken by a call, the route changed, the
             * platform revoked it after an app switch. Restarting is cheap and it is the only
             * cure — and the reason is recorded, so the panel says why.
             */
            if (keepListening && useLocalEars() && WakeEars.engineActive() && Wake.silentFor() > 6_000) {
                Wake.interrupted("no audio for ${Wake.silentFor() / 1000}s")
                note("restarting the microphone")
                lastSign = System.currentTimeMillis()
                WakeEars.pause()
                rebuild()
            }
            main.postDelayed(this, 6_000)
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
                applyLanguage(Voice.remembered(this) ?: "en-IN")
                tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(utteranceId: String?) {
                        speaking = true
                        speakingUntil = System.currentTimeMillis() + 15_000
                    }
                    override fun onDone(utteranceId: String?) {
                        speaking = false
                        focus(false)
                        // the wake-word acknowledgement arms its own listener; anything else
                        // hands the microphone back the ordinary way
                        if (!ackPending) resume()
                    }
                    @Deprecated("the platform still calls this one")
                    override fun onError(utteranceId: String?) { speaking = false; focus(false); resume() }
                })
            }
        }

        if (!SpeechRecognizer.isRecognitionAvailable(this)) {
            note("this phone has no speech recogniser")
            stopSelf()
            return
        }
        build()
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
    private fun listen() {
        ackPending = false
        if (!keepListening || busy) return
        if (NickPrefs.micMuted(this)) {
            setState(State.MICROPHONE_OFF)
            return
        }
        if (useLocalEars() && !localFallback) {
            armLocal()
            return
        }
        listenCloud()
    }

    private fun useLocalEars(): Boolean =
        // a person who turned the wake word off wants every sentence treated as a command
        NickPrefs.wakeRequired(this) && NickPrefs.localEars(this) && WakeEars.installed(this) && !speaking && !busy

    /**
     * Arm the spotter and wait. It calls back on the main thread the instant it hears the
     * name, at which point the window opens, the spotter lets go of the microphone, and the
     * recogniser starts — in that order, because two owners is how a microphone goes silent.
     */
    private fun armLocal() {
        if (!keepListening || busy || speaking || NickPrefs.micMuted(this)) return
        setState(State.IDLE_LISTENING)
        note("waiting for the wake word (on-device)")
        /**
         * A model that is loading is not a wake word.
         *
         * If the on-device engine is not ready six seconds after being armed — a missing
         * model, a model that will not load, a microphone that will not open — the phone's
         * own speech service takes the microphone instead. This is the guard that was
         * missing in 0.3.21, where a failed model left the app armed on nothing and every
         * "Nick" went into an empty room.
         */
        main.postDelayed({
            if (keepListening && !busy && !speaking && !WakeEars.ready && !localFallback) {
                localFallback = true
                note("on-device model unavailable — using the phone's speech service")
                listenCloud()
            }
        }, 6_000)
        WakeEars.start(this) { onWakeWord() }
    }

    /**
     * The name was heard — the one place a conversation may open.
     *
     * Everything about this path is deliberate:
     *
     *  - it runs on the main thread, posted by the spotter the instant it fires;
     *  - it does **not** wait for the server, the network, or a model: the acknowledgement is
     *    the phone's own speech engine, already initialised, so "Nick" is answered in well
     *    under a second even in a tunnel;
     *  - it is guarded against a busy run (the person can say the name while Nick works, and
     *    the right answer is to finish the work, not to start a second conversation);
     *  - the spotter lets go of the microphone *before* the command recogniser takes it, so
     *    there is never a moment with two owners.
     */
    private fun onWakeWord() {
        if (!keepListening) return
        if (busy) {
            // heard, but there is nothing to do with it: say so once, do not queue a second run
            note("heard \"Nick\" — finishing the last one first")
            Wake.log("wake word ignored: a run is in progress")
            return
        }
        // A wake during Nick's own sentence is barge-in, not a new conversation.
        if (speaking) {
            speaking = false
            runCatching { tts?.stop() }
            focus(false)
            Wake.log("wake word during speech — interrupting")
        }
        awakeUntil = System.currentTimeMillis() + NickPrefs.awakeMs(this)
        setState(State.WAKE_WORD_DETECTED)
        note("heard \"Nick\" — listening for the command")
        WakeEars.pause()
        acknowledgeNow()
        // the command recogniser takes the microphone 200 ms later: the abstract "tap" of the
        // acknowledgement, and time for the speech engine to be on its way out of the speaker
        main.postDelayed({
            // deliberately *not* gated on `speaking`: the command recogniser may run while the
            // short acknowledgement finishes, which is what makes a command said immediately
            // after the name land instead of being clipped
            if (keepListening && !busy) listen()
        }, 200)
    }

    /**
     * "చెప్పండి, వింటున్నాను." — immediately, locally, every time.
     *
     * No HTTP, no backend, no model: the person said the name, and the confirmation that they
     * were heard is not something to be fetched. If Nick's voice is muted the state and the
     * notification still change, so silence is a chosen setting rather than a failure.
     */
    private fun acknowledgeNow() {
        // the spotter acknowledges the word, and then the transcript of that word arrives:
        // two acknowledgements for one "Nick" is a stutter, and this is the seam
        if (System.currentTimeMillis() - lastAckAt < 3_000) {
            setState(State.ACTIVATION_RESPONSE)
            return
        }
        lastAckAt = System.currentTimeMillis()
        val line = acknowledgement()
        if (!NickPrefs.speakAck(this)) {
            Wake.log("acknowledgement muted in Settings")
            setState(State.ACTIVATION_RESPONSE)
            return
        }
        Wake.acknowledging(line)
        ackPending = true
        setState(State.ACTIVATION_RESPONSE)
        speak(line, Voice.remembered(this) ?: Voice.speechTag(this, line))
    }

    private fun listenCloud() {
        if (!keepListening || busy || NickPrefs.micMuted(this)) return
        // the spotter gives the microphone back before the recogniser asks for it
        WakeEars.pause()
        val r = recognizer ?: run { build(); listenCloud(); return }
        // Google's engine drops its binder after a session; the app that keeps listening
        // for a day has to hand it a fresh recogniser rather than a stale one.
        if (sessions >= 5) {
            discarding()
            listenCloud()
            return
        }
        if (state != State.WAKE_WORD_DETECTED && state != State.WAITING_FOR_NEXT_COMMAND) {
            setState(State.IDLE_LISTENING)
        }
        runCatching { r.cancel() }
        main.postDelayed({
            if (!keepListening || busy || speaking) return@postDelayed
            delivered = false
            tries++
            startAt = System.currentTimeMillis()
            sessions++
            stats = "tries $tries · recognisers $restarts · last ${lastErr}" +
                if (usingGoogle) " · google" else ""
            runCatching { r.startListening(intent()) }
                .onFailure { note("microphone: ${it.message}") }
        }, 80)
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
                 * [Wake.alive] answers "did a batch arrive in the last three seconds". If it did
                 * not, the shade says the microphone is starting or recovering — never that Nick
                 * is listening, because a phone that says that while nothing is being captured is
                 * exactly the report this codebase kept getting.
                 */
                State.IDLE_LISTENING ->
                    if (NickPrefs.micMuted(this)) "Microphone off"
                    else if (Wake.alive()) "Listening"
                    else "Starting the microphone…"
                State.WAKE_WORD_DETECTED -> "Listening — go ahead"
                State.ACTIVATION_RESPONSE -> "Yes?"
                State.COMMAND_LISTENING ->
                    if (Wake.alive()) "Listening" else "Starting the microphone…"
                State.COMMAND_PROCESSING -> "Working…"
                State.ACTION_EXECUTING -> "Doing it…"
                State.SPEAKING_RESPONSE -> "Answering…"
                State.WAITING_FOR_NEXT_COMMAND -> "Listening for the next one"
                State.ERROR_RECOVERY -> "Recovering the microphone…"
                State.STARTING -> "Starting the microphone…"
                State.STOPPED -> "Stopped"
                // the shade must never claim to be listening to a microphone that is closed
                State.MICROPHONE_OFF -> "Microphone off"
            },
        )
        // every transition, timestamped, for the panel and for logcat
        Wake.log("state → ${next.name.lowercase()}")
        diag = "${next.name.lowercase()} · $diag".take(120)
        if (NickPrefs.localEars(this) && WakeEars.installed(this)) {
            stats = (if (WakeEars.ready) "on-device · ${WakeEars.diag}" else "on-device · loading") +
                " · tries $tries · last $lastErr"
        }
    }

    private fun resume() {
        main.postDelayed({ if (keepListening && !busy && !speaking) listen() }, 250 + backoff)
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
            setState(State.WAITING_FOR_NEXT_COMMAND)
            resume()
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
            discarding()
            setState(State.MICROPHONE_OFF)
            note("microphone off — turn it on in Live")
            return
        }
        pressNow = false
        setState(State.IDLE_LISTENING)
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
        pressNow = true
        awakeUntil = System.currentTimeMillis() + NickPrefs.awakeMs(this)
        setState(State.COMMAND_LISTENING)
        note("listening — say it now")
        rebuild()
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

    private fun intent() = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        val chosen = Voice.choice(this@VoiceService)
        val auto = chosen == Voice.Choice.AUTO && !englishFallback
        val tag = when {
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
        putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
        putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 900L)
        putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 900L)
    }

    private val listener = object : RecognitionListener {
        override fun onReadyForSpeech(params: Bundle?) { lastSign = System.currentTimeMillis(); note("listening") }
        override fun onBeginningOfSpeech() {
            // barge-in: a person talking has stopped listening to the answer
            if (speaking) {
                speaking = false
                runCatching { tts?.stop() }
            }
        }
        override fun onRmsChanged(rmsdB: Float) {}
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() {}
        override fun onEvent(eventType: Int, params: Bundle?) {}

        override fun onPartialResults(partialResults: Bundle?) {
            // a callback from a session that has already been torn down is not a sentence
            if (!keepListening || recognizer == null) return
            lastSign = System.currentTimeMillis()
            val text = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()
            if (!text.isNullOrBlank() && !busy) note("“$text”")
        }

        override fun onResults(results: Bundle?) {
            if (!keepListening || recognizer == null) return
            if (delivered) {
                Wake.rejected("a second result for one sentence")
                resume()
                return
            }
            delivered = true
            lastSign = System.currentTimeMillis()
            heardSinceStart = true
            alive()
            quietStreak = 0
            results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.let {
                diag = "heard: ${it.take(70)}"
            }
            val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                ?.firstOrNull()?.trim().orEmpty()
            if (text.isEmpty()) {
                resume()
                return
            }
            /**
             * Nick must never answer himself.
             *
             * The acknowledgement is spoken in the same room as the microphone, so the
             * recogniser can return it as if the person had said it — and then Nick replies to
             * his own "చెప్పండి, వింటున్నాను" and the conversation dies in a loop. Anything
             * that is (nearly) the acknowledgement, and nothing else, is dropped.
             */
            if (isOwnAcknowledgement(text)) {
                Wake.log("ignored my own acknowledgement")
                resume()
                return
            }
            Wake.transcript(text)
            if (Voice.choice(this@VoiceService) == Voice.Choice.AUTO) {
                val heard = Voice.detect(text)
                if (heard != "en-IN") {
                    pinnedLang = heard
                    autoAt = 0
                    note("heard ${Voice.choice(this@VoiceService).label} · $heard")
                }
            }
            handle(text)
        }

        override fun onError(error: Int) {
            if (!keepListening || recognizer == null) return
            val instant = System.currentTimeMillis() - startAt < 250
            lastErr = errorName(error)
            diag = "last: $lastErr" + if (usingGoogle) " · google" else ""
            lastSign = System.currentTimeMillis()
            when (error) {
                SpeechRecognizer.ERROR_NO_MATCH,
                SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> {
                    // not an error in the app's sense: either the room was quiet or the
                    // recogniser has gone deaf, and only the second one needs a rest
                    quietStreak++
                    // nothing recognisable in this language — ask the next one
                    if (Voice.choice(this@VoiceService) == Voice.Choice.AUTO && pinnedLang == null &&
                        !englishFallback && quietStreak % 3 == 0
                    ) {
                        autoAt = (autoAt + 1) % autoLangs.size
                    }
                    diag = "heard nothing · listening in ${pinnedLang ?: autoLangs[autoAt % autoLangs.size]}"
                    /**
                     * An empty capture inside an open conversation is not silence: the person
                     * said something and the recogniser did not get it. Saying so once (and not
                     * once per retry) is the difference between "it is broken" and "say that
                     * again" — and it never happens outside the window, so a quiet room stays
                     * quiet.
                     */
                    val nowMiss = System.currentTimeMillis()
                    if (awakeWindowOpen() && !busy && nowMiss - lastMissSpoke > 8_000) {
                        lastMissSpoke = nowMiss
                        speak(line(
                            "I did not catch that — say it again.",
                            "అర్థం కాలేదు — మళ్ళీ చెప్పండి.",
                            "समझ नहीं आया — फिर से कहिए।",
                            "புரியவில்லை — மீண்டும் சொல்லுங்கள்.",
                            "ಅರ್ಥವಾಗಲಿಲ್ಲ — ಇನ್ನೊಮ್ಮೆ ಹೇಳಿ.",
                            "മനസ്സിലായില്ല — ഒന്നുകൂടി പറയൂ.",
                        ))
                    }
                    if (!heardSinceStart && quietStreak % 4 == 3) main.post { rebuild() }
                    // In Auto the rotation below is already trying every language; forcing
                    // English as well would undo it and leave a Telugu speaker with an
                    // English-only recogniser for the rest of the day.
                    if (quietStreak >= 6 && !englishFallback &&
                        Voice.choice(this@VoiceService) != Voice.Choice.AUTO
                    ) {
                        englishFallback = true
                        note("trying English recognition")
                        rebuild()
                        return
                    }
                    resume()
                }

                // "busy" and "client" both mean the recogniser is in a state it will
                // not leave by itself; a few in a row and it is replaced
                // 8: another app or our own last session still holds the microphone.
                // 5/11: the binder to the speech service is gone. 5 or 11 *instantly*, before
                // any audio could exist, means the recogniser itself is dead — waiting and
                // retrying on it is what makes an app look deaf for hours.
                SpeechRecognizer.ERROR_CLIENT -> {
                    failures++
                    if (instant) {
                        instantFails++
                        // two instant client errors: the default voice-input service on this
                        // phone does not implement SpeechRecognizer (Android System
                        // Intelligence does exactly this). Naming Google's service is the
                        // documented way out, and it costs one restart to find out.
                        if (instantFails >= 2 && !usingGoogle) {
                            usingGoogle = true
                            instantFails = 0
                            note("this phone's voice input does not work — using Google's")
                        }
                        discarding()
                        main.postDelayed({ listen() }, 300)
                    } else {
                        discarding()
                        main.postDelayed({ listen() }, 600)
                    }
                }

                // 11 (API 31+): the speech service dropped the connection. The instance
                // will never recover; a new one will.
                SpeechRecognizer.ERROR_SERVER_DISCONNECTED -> {
                    discarding()
                    main.postDelayed({ listen() }, if (instant) 300 else 900)
                }

                SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> {
                    failures++
                    if (failures >= 3) {
                        failures = 0
                        main.postDelayed({ rebuild() }, 800)
                    } else {
                        main.postDelayed({ resume() }, 600)
                    }
                }

                SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> {
                    // Android 11+ will not hand a microphone to a foreground service that was
                    // started from the background ("while-in-use" permission). It is not a
                    // setting the app can turn on by itself; a tap on the app can.
                    note("microphone permission is off — Settings → Access → Microphone")
                    tapToRestore("Tap to give Nick the microphone")
                    stopSelf()
                }

                // 3: the audio input is being held by something else — a call, a video, a
                // recorder. Wait it out instead of hammering the device.
                SpeechRecognizer.ERROR_AUDIO -> {
                    quietFailure()
                    diag = "microphone busy — waiting ${backoff / 1000}s"
                    main.postDelayed({ listen() }, backoff.coerceAtLeast(1_000))
                }

                SpeechRecognizer.ERROR_TOO_MANY_REQUESTS -> main.postDelayed({ resume() }, 3_000)
                else -> {
                    failures++
                    if (failures >= 3) {
                        failures = 0
                        main.postDelayed({ rebuild() }, 800)
                    } else {
                        resume()
                    }
                }
            }
        }
    }

    /* ------------------------------------------------------------- thinking */

    /**
     * Every sentence the microphone produces goes through here, and through one gate.
     *
     * The old gate was `hasWakeWord`, a regular expression with thirty spellings of the name and
     * an optional "hey / ok" in front, applied to the first three words of any sentence. It also
     * let *everything* through for forty-five seconds after a wake, which is how a television, a
     * conversation across the room, or a plain "yes" became a command.
     *
     * [WakeWord.judge] replaces it: the name must begin the sentence, a filler word is never a
     * request, and inside the window a sentence must still look like something said to a device.
     * Every rejection is recorded with its reason, so "why did it not answer me" has an answer.
     */
    private fun handle(text: String) {
        val now = System.currentTimeMillis()
        val awakened = awakeWindowOpen()

        // stopping is obeyed when the person is talking to Nick — by name, by press, or inside
        // the window. A television saying "stop" is not an instruction.
        if (isStopPhrase(text) && (pressNow || awakened || WakeWord.wakeAtFront(text).first)) {
            speak(line("Stopping.", "ఆపుతున్నాను.", "रुक रहा हूँ।", "நிறுத்துகிறேன்.", "ನಿಲ್ಲಿಸುತ್ತಿದ್ದೇನೆ.", "നിർത്തുന്നു."))
            stopSelf()
            return
        }

        val pending = pendingConfirmId?.takeIf { now < pendingUntil }
        if (pending == null) pendingConfirmId = null

        val verdict = WakeWord.judge(
            heard = text,
            pending = pending != null,
            windowOpen = awakened,
            pressed = pressNow,
            ownAck = listOf(
                acknowledgement(),
                "Yes, listening.",
                "Yes, I am listening.",
                "చెప్పండి, వింటున్నాను.",
                "हाँ, सुन रहा हूँ।",
            ),
        )

        when (verdict) {
            is WakeWord.Verdict.Wake -> {
                pressNow = false
                // the name is the only thing that opens a conversation, so everything about
                // this branch is deliberate: the window, the trace, and one acknowledgement
                awakeUntil = now + NickPrefs.awakeMs(this)
                setState(State.WAKE_WORD_DETECTED)
                Wake.accepted(verdict.reason)
                // the earliest warning the server gets that a sentence is coming
                NickPrefs.url(this)?.let { u -> background { AgentHttp.warm(AgentHttp.base(u)) } }
                val command = verdict.command
                if (command.isNullOrBlank()) {
                    acknowledgeNow()
                    resume()
                    return
                }
                // "Nick, open YouTube" in one breath: the name is never the command, and the
                // request after it is executed as itself
                acknowledgeNow()
                if (busy) {
                    resume()
                    return
                }
                run(command)
            }

            is WakeWord.Verdict.Answer -> {
                if (pending != null) answerPending(pending, verdict.yes) else resume()
            }

            is WakeWord.Verdict.Command -> {
                if (pressNow) pressNow = false
                // a press without a name still buys the conversation window for the follow-ups
                awakeUntil = now + NickPrefs.awakeMs(this)
                Wake.accepted(verdict.reason)
                if (busy) {
                    resume()
                    return
                }
                run(text)
            }

            is WakeWord.Verdict.Ignore -> {
                // heard, but not for Nick: said so in the trace, never out loud, and the
                // microphone goes straight back
                Wake.rejected(verdict.reason)
                resume()
            }
        }
    }

    /**
     * The same sentence in the language Nick is speaking.
     *
     * Every spoken string in this service is written once, in all six, and chosen by what the
     * person actually used — English first, because that is the fallback when nothing has been
     * said yet.
     */
    private fun line(en: String, te: String, hi: String, ta: String, kn: String, ml: String): String =
        when (Voice.remembered(this)?.substringBefore('-')) {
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
        if (t.length > 40) return false
        val mine = acknowledgement().lowercase(Locale.ROOT).replace(Regex("[\\p{P}\\s]+"), " ").trim()
        if (t == mine) return true
        // the recogniser drops or mangles a word: two thirds of the words is the same sentence
        val words = mine.split(" ").filter { it.length > 1 }
        if (words.isEmpty()) return false
        val hit = words.count { t.contains(it) }
        return hit >= 2 || (words.size == 1 && hit == 1)
    }

    private fun awakeWindowOpen(): Boolean =
        !NickPrefs.wakeRequired(this) || System.currentTimeMillis() < awakeUntil

    private fun acknowledgement(): String = when (Voice.remembered(this)?.substringBefore('-')) {
        "te" -> "చెప్పండి, వింటున్నాను."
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
    private fun oneMoment(): String = when (Voice.remembered(this)?.substringBefore('-')) {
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
            return
        }
        if (b != null) {
            note("refused")
            background { runCatching { AgentHttp.approve(b, NickLink.session, id, false) } }
        }
        speak(line("Cancelled.", "రద్దు చేశాను.", "रद्द कर दिया।", "ரத்து செய்தேன்.", "ರದ್ದು ಮಾಡಿದೆ.", "റദ്ദാക്കി."))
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
                pendingGoalUntil = System.currentTimeMillis() + 60_000
                setState(State.COMMAND_PROCESSING)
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
        setState(State.COMMAND_PROCESSING)
        // the one sound in the app: a soft tink that the request was taken (no device tones)
        if (NickPrefs.beepStart(this)) Sounds.start()
        saidLang = Voice.tagFor(this, goal)
        note("working: $goal")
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
                        awakeUntil = System.currentTimeMillis() + NickPrefs.awakeMs(this@VoiceService)
                        setState(State.ERROR_RECOVERY)
                        note(message.take(60))
                        speak(message)
                        resume()
                    }
                },
            )
            main.post {
                if (busy) {
                    busy = false
                    resume()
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
            setState(State.ERROR_RECOVERY)
            note("the server did not wake up")
            speak("The server is still waking up. Say that again in a moment.")
            resume()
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

            "action", "step" -> setState(State.ACTION_EXECUTING)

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
                awakeUntil = System.currentTimeMillis() + NickPrefs.awakeMs(this)
                // completion is a different sound, and only for a completed action
                if (NickPrefs.beepDone(this)) {
                }
                setState(State.WAITING_FOR_NEXT_COMMAND)
                resume()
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
            resume()
            return
        }
        speaking = true
        setState(State.SPEAKING_RESPONSE)
        // a generous deadline, scaled to the answer: ~120 ms per character plus a second
        speakingUntil = System.currentTimeMillis() + 1_000 + said.length * 120L
        val accepted = runCatching {
            engine.speak(said, TextToSpeech.QUEUE_FLUSH, null, "nick-" + System.currentTimeMillis())
        }.getOrDefault(TextToSpeech.ERROR)
        if (accepted == TextToSpeech.ERROR) {
            speaking = false
            resume()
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

    /** a real listener, because a null one is a null pointer on some Android versions */
    private val focusListener = android.media.AudioManager.OnAudioFocusChangeListener { }

    private fun focus(on: Boolean) {
        val am = getSystemService(Context.AUDIO_SERVICE) as? android.media.AudioManager ?: return
        if (on == focused) return
        focused = on
        runCatching {
            if (on) {
                am.requestAudioFocus(
                    focusListener,
                    android.media.AudioManager.STREAM_MUSIC,
                    android.media.AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK,
                )
            } else {
                am.abandonAudioFocus(focusListener)
            }
        }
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
        val available = runCatching { engine.isLanguageAvailable(wanted) }
            .getOrDefault(TextToSpeech.LANG_NOT_SUPPORTED)
        val speech = wanted
        runCatching { engine.language = speech }
        if (available < TextToSpeech.LANG_AVAILABLE) note("no ${wanted.displayLanguage} voice — check Settings → Voice")

        /**
         * The best voice the phone already has — no key, no quota, no subscription.
         *
         * Android ships several voices per language and the difference between them is the
         * difference between a robot and a person: the network ("hd"/"wavenet"/"neural")
         * voices of Speech services by Google are far better than the compact offline ones,
         * and they are free. This picks the highest-quality voice for the language, keeps
         * the offline voice when no network voice exists (so it still talks on a train), and
         * speaks at 95 % — a person's pace, not a radio's.
         */
        runCatching {
            val voices = engine.voices.orEmpty()
            fun score(v: android.speech.tts.Voice): Int {
                var n = v.quality * 10
                val name = v.name.lowercase(Locale.ROOT)
                if (listOf("network", "wavenet", "neural", "hd").any { name.contains(it) }) n += 12
                if (name.contains("compact")) n -= 15
                if (!v.isNetworkConnectionRequired) n += 6
                if (v.locale == speech) n += 8
                return n
            }
            val best = voices
                .filter { it.locale.language == speech.language && !it.isNetworkConnectionRequired }
                .plus(voices.filter { it.locale.language == speech.language && it.isNetworkConnectionRequired })
                .maxByOrNull { score(it) }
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

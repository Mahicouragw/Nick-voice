package com.nick.bridge

import androidx.appcompat.app.AlertDialog
import android.content.Intent
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.graphics.Color
import android.graphics.Typeface
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Spinner
import android.widget.ArrayAdapter
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.Executors

/**
 * Talk to Nick, on the phone, without opening Chrome.
 *
 * The loop is the same one the console runs — /api/run streams NDJSON — but the
 * mouth and ears are here: Android's own recogniser (free, on-device where the
 * phone supports it) and its own voice. The phone is still the device the agent
 * drives; this screen is just the conversation.
 *
 * Deliberately not a chat app: there is no send button. You speak, it acts, it
 * answers out loud, and it keeps listening.
 */
class TalkActivity : AppCompatActivity() {

    private val io = Executors.newSingleThreadExecutor()

    /** the UI thread, for the status sync that reports what the service is really doing */
    private val main = android.os.Handler(android.os.Looper.getMainLooper())

    /**
     * Is this screen still alive?
     *
     * The recogniser and the speech engine both deliver callbacks on the main thread *after*
     * the screen is gone — that is how `onResults` reached `send()` with the executor already
     * shut down, and the phone crashed with a RejectedExecutionException in the middle of a
     * sentence. Any work that needs this screen must ask first.
     */
    @Volatile private var alive = true

    /**
     * Run in the background, or not at all.
     *
     * One place decides, so no future call site can forget: a finished screen does no work,
     * and a rejected task is a shrug instead of a crash.
     */
    private fun background(block: () -> Unit) {
        if (!alive || io.isShutdown) return
        runCatching { io.execute(block) }
    }
    private var recognizer: SpeechRecognizer? = null
    private var tts: TextToSpeech? = null

    private lateinit var status: TextView
    private lateinit var transcript: TextView
    private lateinit var mic: Button

    private val AUTO_LANGS = listOf("te-IN", "en-IN", "hi-IN", "ta-IN", "kn-IN", "ml-IN", "bn-IN", "ur-IN")
    private var autoAt = 0
    @Volatile private var pinnedLang: String? = null

    /** the live bar, shown when live mode is on */
    private lateinit var liveBar: LinearLayout
    private lateinit var liveToggle: Button
    private lateinit var muteButton: Button
    private lateinit var micButton: Button
    private lateinit var liveTalk: Button
    private var live = false

    @Volatile private var wantListening = false
    @Volatile private var busy = false
    private var base: String? = null
    /** the sentence that started the current run, for the language of the answer */
    @Volatile private var saidLang = "en-IN"
    /** true between speak() and the utterance finishing, so the mic can barge in */
    @Volatile private var speaking = false

    private val session: String? get() = NickLink.session

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val scroll = ScrollView(this)
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 72, 48, 72)
        }
        scroll.addView(root)
        setContentView(scroll)

        root.addView(TextView(this).apply {
            text = "Talk to Nick"
            textSize = 22f
            setTypeface(typeface, Typeface.BOLD)
        })
        status = TextView(this).apply {
            text = "starting…"
            textSize = 12f
            setPadding(0, 8, 0, 16)
            /**
             * TalkBack reads a status line when it changes, and only then.
             *
             * POLITE waits its turn instead of interrupting, which is the difference between
             * "listening" being announced once and every partial transcript being read out
             * over the person who is still speaking.
             */
            accessibilityLiveRegion = android.view.View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        root.addView(status)

        // Answering a Telugu question in an English voice is the same as not
        // answering. Auto follows the script of what was just said; the picker is
        // there for romanised speech ("open cheyandi"), which looks like English.
        val langs = Voice.Choice.entries.map { it.label }
        val picker = Spinner(this).apply {
            adapter = ArrayAdapter(this@TalkActivity, android.R.layout.simple_spinner_dropdown_item, langs)
            setSelection(Voice.choice(this@TalkActivity).ordinal, false)
            contentDescription = "Answer language"
            onItemSelectedListener = object : android.widget.AdapterView.OnItemSelectedListener {
                override fun onItemSelected(parent: android.widget.AdapterView<*>?, view: android.view.View?, position: Int, id: Long) {
                    Voice.setChoice(this@TalkActivity, Voice.Choice.entries[position])
                    // the answer's language, not the menu's
                    applyTtsLanguage(Voice.tagFor(this@TalkActivity, transcript.text?.toString() ?: ""))
                }
                override fun onNothingSelected(parent: android.widget.AdapterView<*>?) {}
            }
        }
        root.addView(picker)

        mic = Button(this).apply {
            text = "🎤 Tap and speak"
            isAllCaps = false
            // what the button does is read out, not the emoji that draws it
            contentDescription = "Talk to Nick — tap to speak"
            minHeight = dp(52)
            setOnClickListener { toggleListening() }
        }
        root.addView(mic)

        /**
         * Live mode, on the phone.
         *
         * The bar the person asked for, in the app rather than in the browser: camera and
         * screen as real requests to look, the microphone as a switch, mute as a switch, stop
         * as the way out. Live means one thing only — the loop stays open, so every sentence
         * is a command and nobody has to say "Nick" again between them.
         */
        live = NickPrefs.liveMode(this)
        liveToggle = Button(this).apply {
            isAllCaps = false
            text = if (live) "● Live mode on" else "◎ Live mode"
            contentDescription = if (live) "Live mode on — tap to end" else "Start Live mode"
            minHeight = dp(52)
            setOnClickListener { setLive(!live) }
        }
        root.addView(liveToggle)

        liveBar = LinearLayout(this).apply {
            /**
             * One control per row, and every row tall enough to hit without looking.
             *
             * A row of emoji buttons is unreadable to TalkBack and unpressable with a thumb
             * on a tablet held at arm's length. Vertical, full width, 52dp, a real label and a
             * state description: the accessibility requirement and the usability requirement
             * are the same requirement here.
             */
            orientation = LinearLayout.VERTICAL
            visibility = if (live) android.view.View.VISIBLE else android.view.View.GONE
        }
        fun liveButton(label: String, spoken: String, onClick: () -> Unit): Button =
            Button(this).apply {
                text = label
                contentDescription = spoken
                isAllCaps = false
                textSize = 15f
                minHeight = dp(52)
                gravity = android.view.Gravity.START or android.view.Gravity.CENTER_VERTICAL
                setPadding(dp(12), 0, dp(12), 0)
                setOnClickListener { onClick() }
            }.also { liveBar.addView(it) }

        liveButton("📷 Camera", "Look through the camera and describe what you see") { askToLook(camera = true) }
        liveButton("🖥 Screen", "Look at the screen and describe what is on it") { askToLook(camera = false) }

        val talkButton = liveButton("🎤 Tap to speak", "Speak one sentence to Nick") { dictate() }
        liveTalk = talkButton

        /**
         * The microphone, honestly.
         *
         * This is a real switch: off cancels the recogniser *and* tells the background service
         * to close its microphone, so nothing is listening and nothing claims to be. Nick's
         * voice is a different switch, below, because a person may want to talk to a silent
         * assistant (a room with other people in it) or to hear answers without the
         * microphone being open at all.
         */
        micButton = liveButton(
            if (NickPrefs.micMuted(this)) "🎤 Microphone off" else "🎤 Microphone on",
            if (NickPrefs.micMuted(this)) "Microphone is off — tap to turn it on"
            else "Microphone is on — tap to turn it off",
        ) {
            val off = !NickPrefs.micMuted(this)
            VoiceService.setMicMuted(this, off)
            if (off) {
                wantListening = false
                runCatching { recognizer?.cancel() }
                mic.text = "🎤 Tap and speak"
            } else if (live && NickPrefs.handsFree(this)) {
                // the service re-arms itself; this screen never opens the microphone
                runCatching { VoiceService.start(this) }
            }
            paintMic()
            toast(if (off) "Microphone off — nothing is listening" else "Microphone on")
        }

        muteButton = liveButton(
            if (NickPrefs.voiceMuted(this)) "🔇 Nick's voice off" else "🔊 Nick's voice on",
            if (NickPrefs.voiceMuted(this)) "Nick's voice is off — tap to let him speak"
            else "Nick's voice is on — tap to silence him",
        ) {
            val muted = !NickPrefs.voiceMuted(this)
            VoiceService.setVoiceMuted(this, muted)
            if (muted) {
                runCatching { tts?.stop() }
                speaking = false
            }
            paintMute()
            toast(if (muted) "Nick will stay quiet — the ears are still on" else "Nick can speak again")
        }

        // Stop Nick stops the voice and nothing else. It must never send a command.
        liveButton("⏹ Stop Nick", "Stop Nick speaking, keep listening") { silenceNick() }
        liveButton("🛑 Stop this task", "Stop the task Nick is working on") { stopRun() }
        liveButton("✖ End Live", "End Live mode and stop listening") { setLive(false) }
        root.addView(liveBar)

        root.addView(Button(this).apply {
            text = "Stop Nick"
            contentDescription = "Stop Nick speaking"
            isAllCaps = false
            minHeight = dp(52)
            setOnClickListener { silenceNick() }
        })

        transcript = TextView(this).apply {
            textSize = 14f
            setPadding(0, 24, 0, 24)
            setTextIsSelectable(true)
        }
        root.addView(transcript)

        val url = NickPrefs.url(this)
        base = url?.let { AgentHttp.base(it) }
        // knock once on the way in: a sleeping free host must not answer the first sentence late
        background { AgentHttp.warm(AgentHttp.base(url ?: return@background)) }
        main.postDelayed(sync, 400)
        if (base == null) {
            say("Set the server first — open Nick Bridge and press Connect.")
            status.text = "no server saved"
            return
        }

        tts = TextToSpeech(this) { code ->
            runOnUiThread {
                if (code != TextToSpeech.SUCCESS) {
                    append("(this phone has no text-to-speech — Nick will answer in text only)")
                    return@runOnUiThread
                }
                // No language is chosen at startup: the reply's own language is applied
                // when there is something to say. Choosing en-IN here announced "no English
                // voice" on phones without that voice data, before anyone spoke.
                // the microphone comes back the moment Nick stops talking
                tts?.setOnUtteranceProgressListener(object : android.speech.tts.UtteranceProgressListener() {
                    override fun onStart(utteranceId: String?) { speaking = true }
                    override fun onDone(utteranceId: String?) { speaking = false; resumeAfterSpeaking() }
                    @Deprecated("the platform still calls this one")
                    override fun onError(utteranceId: String?) { speaking = false; resumeAfterSpeaking() }
                })
            }
        }

        if (!SpeechRecognizer.isRecognitionAvailable(this)) {
            status.text = "this phone has no speech recogniser — install Google app / speech services"
            mic.isEnabled = false
            return
        }
    }

    override fun onStart() {
        super.onStart()
        status.text = if (session.isNullOrBlank()) {
            "the phone is not connected to Nick yet — go back and press Connect"
        } else {
            "connected · session ${session?.take(6)}…"
        }
        // One tap = one sentence. Opening this screen must never start a listening loop:
        // every start makes the phone's speech service play its "tidin" chime, and a silent
        // room made that chime repeat forever while the person read or watched videos.
        if (live) {
            /**
             * Live is on: the *service* holds the microphone, from any app.
             *
             * Nothing on this screen opens a recogniser while Live is on. The screen shows the
             * service's state and forwards the buttons to it — because a microphone owned by
             * an activity stops the moment the person opens Instagram, and that is precisely
             * when they want to say the wake word.
             */
            wantListening = false
            mic.text = "… Live — say \"${NickPrefs.wakeDisplay(this)}\""
            if (!VoiceService.running) {
                NickPrefs.setListening(this, true)
                runCatching { VoiceService.start(this) }
            }
            status.text = "live · listening for \"${NickPrefs.wakeDisplay(this)}\" — works in other apps too"
        } else {
            wantListening = false
            stopListening()
            mic.text = "🎤 Tap and speak"
            if (!session.isNullOrBlank()) status.text = "ready · tap 🎤 to speak"
        }
    }

    /**
     * Set the voice for the language of the answer, falling back to the closest
     * thing this phone actually has installed. A missing Telugu voice must not
     * silence Nick — an English voice reading Telugu is odd, silence is broken.
     */
    /**
     * The voice for a language tag — and never `Locale.getDefault()`.
     *
     * That default is the language of the tablet's menus. It was the direct cause of the
     * reported "Telugu speech, English answer": the text was Telugu and the voice was chosen
     * from the settings screen. If the language is missing the request still stands, so the
     * engine uses the closest voice it has rather than a different language entirely.
     */
    private fun applyTtsLanguage(tag: String) {
        val engine = tts ?: return
        val wanted = java.util.Locale.forLanguageTag(tag.ifBlank { Voice.conversationTag(this) })
        if (wanted.language.isBlank()) return
        runCatching {
            val voices = engine.voices.orEmpty()
            val matching = voices.filter { it.locale.language == wanted.language }
            val available = runCatching { engine.isLanguageAvailable(wanted) }.getOrDefault(TextToSpeech.LANG_NOT_SUPPORTED)
            val supported = available >= TextToSpeech.LANG_AVAILABLE || matching.isNotEmpty()
            if (!supported) {
                Wake.log("no ${wanted.displayLanguage} voice on this phone — keeping the current voice")
                return@runCatching
            }
            runCatching { engine.language = wanted }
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

    /** After Nick finishes a sentence, wait for the next tap — never reopen the mic by itself. */
    private fun resumeAfterSpeaking() {
        wantListening = false
        runOnUiThread {
            runCatching { recognizer?.cancel() }
            if (::mic.isInitialized) mic.text = "🎤 Tap and speak"
            if (::liveTalk.isInitialized) liveTalk.text = "🎤 Tap to speak"
        }
    }

    /** Leaving this screen must close its microphone: no listening or chimes in the background. */
    override fun onPause() {
        if (!live) {
            wantListening = false
            runCatching { recognizer?.cancel() }
            runCatching { recognizer?.setRecognitionListener(null) }
            runCatching { recognizer?.destroy() }
            recognizer = null
            if (::mic.isInitialized) mic.text = "🎤 Tap and speak"
        }
        super.onPause()
    }

    override fun onDestroy() {
        // leaving live mode behind must not leave the phone deaf
        if (live) runCatching { VoiceService.start(this) }
        // this screen is over: no more callbacks may reach the executor below
        alive = false
        main.removeCallbacksAndMessages(null)
        wantListening = false
        runCatching { recognizer?.cancel() }
        runCatching { recognizer?.setRecognitionListener(null) }
        runCatching { recognizer?.destroy() }
        recognizer = null
        runCatching { tts?.stop(); tts?.shutdown() }
        io.shutdownNow()
        super.onDestroy()
    }

    /* ----------------------------------------------------------------- speech */

    private fun toggleListening() {
        if (VoiceService.running && !busy) {
            // the service owns the microphone: one press is one sentence, spoken there
            VoiceService.listenOnce(this)
            status.text = "listening — say it now"
            mic.text = "… listening"
            return
        }
        if (busy) {
            toast("Nick is working — press Stop first")
            return
        }
        if (wantListening) {
            stopListening()
        } else {
            startListening()
        }
    }

    private fun startListening() {
        if (recognizer == null) recognizer = buildRecognizer()
        wantListening = true
        mic.text = "⏹ Listening — tap to stop"
        status.text = "listening…"
        runCatching { recognizer?.startListening(intent()) }
            .onFailure { status.text = "microphone: ${it.message}" }
    }

    private fun stopListening() {
        wantListening = false
        // cancel(), not stopListening(): it ends the session at once instead of waiting
        // for a final transcript, so the recogniser is not left open after a press
        runCatching { recognizer?.cancel() }
        if (::mic.isInitialized) mic.text = "🎤 Tap and speak"
        if (!busy) status.text = "idle"
    }

    private fun intent() = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        /**
         * Auto is "any of my languages", never "the tablet's language".
         *
         * This screen kept the old rule — `Locale.getDefault()` — after the service was
         * fixed, and this is the screen the person talks to. On a Lenovo set to English that
         * meant Telugu was never listened for: the transcript came back in English, the model
         * answered in English, and the voice read English. The languages are tried in
         * turn, and the one that produces words is kept for the rest of the conversation.
         */
        val chosen = Voice.choice(this@TalkActivity)
        val auto = chosen == Voice.Choice.AUTO
        // In Auto the conversation's own language is tried first, then the rotation.
        val tag = if (auto) pinnedLang ?: Voice.remembered(this@TalkActivity) ?: AUTO_LANGS[autoAt % AUTO_LANGS.size] else chosen.tag
        putExtra(RecognizerIntent.EXTRA_LANGUAGE, tag)
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, tag)
        if (auto) {
            putExtra("android.speech.extra.ENABLE_LANGUAGE_DETECTION", true)
            putStringArrayListExtra("android.speech.extra.LANGUAGE_DETECTION_ALLOWED_LANGUAGES", ArrayList(AUTO_LANGS))
            putExtra("android.speech.extra.LANGUAGE_SWITCH_ALLOWED", true)
        }
        putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
        putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        // stop guessing when the person stops talking: this is what makes it feel
        // like a conversation instead of a dictation app
        putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 900L)
        putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 900L)
    }

    private fun buildRecognizer(): SpeechRecognizer =
        SpeechRecognizer.createSpeechRecognizer(this).apply {
            setRecognitionListener(object : RecognitionListener {
                override fun onPartialResults(partialResults: Bundle?) {
                    if (!alive || isFinishing || isDestroyed) return
                    if (recognizer == null) return
                    val text = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()
                    if (!text.isNullOrBlank()) status.text = "“$text”"
                }

                override fun onResults(results: Bundle?) {
                    if (!alive || isFinishing || isDestroyed) return
                    if (recognizer == null) return
                    val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                        ?.firstOrNull()?.trim()
                    // the script is the honest signal: Telugu in, Telugu out, from now on
                    if (!text.isNullOrBlank() && Voice.choice(this@TalkActivity) == Voice.Choice.AUTO) {
                        val heard = Voice.detect(text)
                        Voice.remember(this@TalkActivity, heard)
                        if (heard != "en-IN") {
                            pinnedLang = heard
                            autoAt = 0
                        }
                    }
                    if (text.isNullOrEmpty()) {
                        restartIfWanted()
                        return
                    }
                    send(text)
                }

                override fun onError(error: Int) {
                    if (!alive || isFinishing || isDestroyed) return
                    if (recognizer == null) return
                    // silence and noise are normal; being denied is not
                    when (error) {
                        SpeechRecognizer.ERROR_NO_MATCH,
                        SpeechRecognizer.ERROR_SPEECH_TIMEOUT,
                        12, 13 -> {
                            // Nothing understood, or this phone lacks that language: try the
                            // next language on the next tap (Telugu first, then English...).
                            if (Voice.choice(this@TalkActivity) == Voice.Choice.AUTO && pinnedLang == null) {
                                autoAt = (autoAt + 1) % AUTO_LANGS.size
                            }
                            stopListening()
                            status.text = "did not hear you — tap 🎤 to speak"
                        }

                        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> {
                            wantListening = false
                            mic.text = "🎤 Tap and speak"
                            status.text = "microphone permission is off — Settings → Access → Microphone"
                        }

                        SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> {
                            stopListening()
                            status.text = "microphone busy — tap 🎤 to speak"
                        }

                        else -> {
                            stopListening()
                            status.text = "speech error $error — tap 🎤 to try again"
                        }
                    }
                }

                override fun onReadyForSpeech(params: Bundle?) {
                    status.text = "listening… speak"
                }

                override fun onBeginningOfSpeech() {
                    // barge-in: a person who starts talking has stopped listening
                    if (speaking) {
                        speaking = false
                        runCatching { tts?.stop() }
                        status.text = "listening… (cut Nick off)"
                    }
                }
                override fun onRmsChanged(rmsdB: Float) {}
                override fun onBufferReceived(buffer: ByteArray?) {}
                override fun onEndOfSpeech() {}
                override fun onEvent(eventType: Int, params: Bundle?) {}
            })
        }

    /**
     * Ready for the next sentence — by a tap, never by reopening the microphone.
     *
     * This screen used to re-arm its recogniser after every reply and after every silent
     * timeout. Each start made the phone's speech service play its chime, so a quiet room
     * produced an endless "tidin, tidin" and the activity kept holding the microphone in
     * the background. One tap is one sentence; the wake word belongs to the service.
     */
    private fun resumeListening() {
        if (busy || base == null) return
        wantListening = false
        runOnUiThread {
            runCatching { recognizer?.cancel() }
            if (::mic.isInitialized) mic.text = "🎤 Tap and speak"
            if (::liveTalk.isInitialized) liveTalk.text = "🎤 Tap to speak"
            status.text = "ready · tap 🎤 to speak"
        }
    }

    /** Never auto-restart: a repeated start is the chime loop. Stop and wait for a tap. */
    private fun restartIfWanted() {
        stopListening()
    }

    /* -------------------------------------------------------------------- run */

    /** Turn the room on or off: open the loop, or hang it up. */
    private fun setLive(on: Boolean) {
        live = on
        NickPrefs.setLiveMode(this, on)
        liveToggle.text = if (on) "● Live mode on" else "◎ Live mode"
        liveBar.visibility = if (on) android.view.View.VISIBLE else android.view.View.GONE
        if (on) {
            // Entering live is a request to talk, not an instruction to be silent: an old
            // mute left over from a previous session is why the volume "was not coming".
            NickPrefs.setVoiceMuted(this, false)
            NickPrefs.setMicMuted(this, false)
            paintMute()
            paintMic()
            /**
             * One microphone, and it belongs to the *service* — not to this screen.
             *
             * This is the bug that made the wake word fail in every other app. Live mode used
             * to stop `VoiceService` and open this activity's own recogniser, which owns the
             * microphone only while the activity is in front. The moment the person switched
             * to Instagram, Chrome or YouTube the activity went to the background, its
             * recogniser was torn down by the platform, the service was already stopped — and
             * nothing was listening for the wake word at all, while the screen had said Listening.
             *
             * A foreground service with the microphone type is the only owner that survives an
             * app switch. So this screen never opens the microphone in Live mode: it starts
             * the service and becomes a remote control for it.
             */
            NickPrefs.setListening(this, true)
            wantListening = false
            stopListening()
            runCatching { VoiceService.start(this) }
            if (NickPrefs.handsFree(this)) {
                val name = NickPrefs.wakeDisplay(this)
                mic.text = "… Live — say \"$name\""
                status.text = "live · listening for \"$name\" — works in other apps too"
                toast("Live — say \"$name\" from any app, then your command.")
            } else {
                mic.text = "🎤 Tap and speak"
                status.text = "live · press 🎤 to speak · otherwise the ears wait for \"${NickPrefs.wakeDisplay(this)}\""
                toast("Live — press 🎤 when you want to say something")
            }
        } else {
            stopListening()
            NickPrefs.setListening(this, true)
            runCatching { VoiceService.start(this) }
            status.text = "Nick is listening for his name again"
        }
        paintLive()
    }

    /**
     * "What do you see?" — a real request to the agent, not a switch that pretends.
     *
     * The camera button asks the phone for one frame through the accessibility service's own
     * camera verb; the screen button asks for a screenshot. Saying so out loud is the point:
     * a live mode that silently starts a camera is not a feature.
     */
    private fun askToLook(camera: Boolean) {
        if (!live) return
        val goal = if (camera) {
            "look through the camera and tell me in one short sentence what you see"
        } else {
            "look at my screen and tell me in one short sentence what is on it"
        }
        toast(if (camera) "Camera: one frame" else "Screen: one look")
        send(goal)
    }

    /**
     * One press, one sentence.
     *
     * The recogniser stops itself at the end of speech, so there is nothing to hold down and
     * nothing left open. Between presses the microphone is closed — which is what makes live
     * mode quiet enough to sit in a room with.
     */
    private fun dictate() {
        // a closed microphone is not a listening microphone: say which one it is
        if (NickPrefs.micMuted(this)) {
            toast("Microphone is off — turn it on in Live")
            status.text = "microphone off"
            return
        }
        if (busy) {
            toast("Nick is still working — press ⏹ Stop first")
            return
        }
        if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) !=
            android.content.pm.PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(android.Manifest.permission.RECORD_AUDIO), 42)
            return
        }
        // the press confirms itself with a haptic, which is felt and not heard
        runCatching {
            liveTalk.performHapticFeedback(android.view.HapticFeedbackConstants.VIRTUAL_KEY)
        }
        /**
         * One microphone, one owner — and in Live mode the owner is the service.
         *
         * A press here used to start this screen's own recogniser. With the service also
         * listening, that is two claimants on the input: whichever started second gets an
         * error, or silence, and the person sees "listening" with nothing captured. A press
         * now asks the service for exactly one sentence; the button is a doorbell, not a
         * second microphone.
         */
        if (live || VoiceService.running) {
            VoiceService.listenOnce(this)
            wantListening = true
            liveTalk.text = "… listening"
            status.text = "listening — say it now"
            return
        }
        if (recognizer == null) recognizer = buildRecognizer()
        wantListening = true
        liveTalk.text = "… listening"
        status.text = "listening — say it now"
        runCatching { recognizer?.cancel(); recognizer?.startListening(intent()) }
            .onFailure { status.text = "microphone: ${it.message}" }
    }

    private fun send(goal: String) {
        if (!alive || isFinishing || isDestroyed) return
        val base = base ?: return
        if (busy) {
            toast("Nick is still working on the last one")
            return
        }
        busy = true
        stopListening()
        if (NickPrefs.beepStart(this)) Sounds.start()
        mic.text = "… Nick is working"
        append("\nYou: $goal")
        saidLang = Voice.tagFor(this, goal)
        Voice.remember(this, saidLang)
        val sessionId = session

        background {
            AgentHttp.run(
                base = base,
                session = sessionId,
                goal = goal,
                onEvent = { event -> runOnUiThread { handle(event) } },
                onError = { message ->
                    runOnUiThread {
                        busy = false
                        append("! $message")
                        status.text = message
                        mic.text = "🎤 Tap and speak"
                        resumeListening()
                    }
                },
            )
            runOnUiThread {
                if (busy) {
                    busy = false
                    mic.text = "🎤 Tap and speak"
                    resumeListening()
                }
            }
        }
    }

    private fun handle(event: JSONObject) {
        when (event.optString("type")) {
            "assistant" -> {
                val text = event.optString("text").trim()
                if (text.isEmpty()) return
                append("\nNick: $text")
                // the server sends the conversation language with the sentence
                speak(text, event.optString("lang").takeIf { it.isNotBlank() })
            }

            "action" -> {
                val text = event.optString("text").trim()
                if (text.isNotEmpty()) append("  ▸ $text")
            }

            "error" -> {
                val text = event.optString("text").trim()
                if (text.isNotEmpty()) {
                    append("\n! $text")
                    speak("That did not work. $text")
                }
            }

            "confirm" -> {
                val confirm = event.optJSONObject("confirm") ?: return
                askForApproval(
                    id = confirm.optString("id"),
                    reason = confirm.optString("reason"),
                    detail = confirm.optString("detail"),
                )
            }

            "done" -> {
                busy = false
                mic.text = "🎤 Tap and speak"
                status.text = "ready"
                // the next sentence usually comes straight after the reply, so the
                // mic waits for the voice to finish rather than opening under it
                if (!speaking) resumeListening()
            }
        }
    }

    private fun askForApproval(id: String, reason: String, detail: String) {
        if (id.isEmpty()) return
        val base = base ?: return
        val sessionId = session
        speak(reason)
        runOnUiThread {
            AlertDialog.Builder(this)
                .setTitle("Nick wants to $detail")
                .setMessage(reason)
                .setPositiveButton("Do it") { _, _ ->
                    background { AgentHttp.approve(base, sessionId, id, true) }
                    append("\n(you approved: $detail)")
                }
                .setNegativeButton("No") { _, _ ->
                    background { AgentHttp.approve(base, sessionId, id, false) }
                    append("\n(you refused: $detail)")
                }
                .setCancelable(false)
                .show()
        }
    }

    /**
     * "Stop Nick" — the voice only.
     *
     * Cancelling the speech engine is the whole function. It does not send a command, it does
     * not touch the run, and it does not close the microphone: the person asked for quiet,
     * not for the end of the conversation.
     */
    private fun silenceNick() {
        runCatching { tts?.stop() }
        speaking = false
        VoiceService.silence()
        status.text = "stopped speaking — still listening"
        toast("Nick is quiet — still listening")
    }

    /** The microphone row says what the microphone is doing, in words TalkBack reads. */
    private fun paintMic() {
        if (!::micButton.isInitialized) return
        val off = NickPrefs.micMuted(this)
        micButton.text = if (off) "🎤 Microphone off" else "🎤 Microphone on"
        micButton.contentDescription =
            if (off) "Microphone is off — tap to turn it on" else "Microphone is on — tap to turn it off"
        if (android.os.Build.VERSION.SDK_INT >= 30) {
            micButton.stateDescription = if (off) "Off" else "On"
        }
    }

    /** And the same for the voice — a separate switch, with a separate sentence. */
    private fun paintMute() {
        if (!::muteButton.isInitialized) return
        val muted = NickPrefs.voiceMuted(this)
        muteButton.text = if (muted) "🔇 Nick's voice off" else "🔊 Nick's voice on"
        muteButton.contentDescription =
            if (muted) "Nick's voice is off — tap to let him speak" else "Nick's voice is on — tap to silence him"
        if (android.os.Build.VERSION.SDK_INT >= 30) {
            muteButton.stateDescription = if (muted) "Off" else "On"
        }
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    /** The Live switch says what it is, and whether it is on, for TalkBack. */
    private fun paintLive() {
        if (!::liveToggle.isInitialized) return
        liveToggle.text = if (live) "● Live mode on" else "◎ Live mode"
        liveToggle.contentDescription = if (live) "Live mode on — tap to end" else "Start Live mode"
        if (android.os.Build.VERSION.SDK_INT >= 30) {
            liveToggle.stateDescription = if (live) "On" else "Off"
        }
    }

    /**
     * The screen's status line is a *report*, not an intention.
     *
     * While Live is on the microphone belongs to the service, so this screen asks the service
     * what it is doing and prints that, with the wake-word numbers beside it. The old line said
     * "listening" because the screen had decided to listen — which is exactly how a person ends
     * up talking to a microphone that is closed.
     */
    private val sync = object : Runnable {
        override fun run() {
            if (!alive) return
            if (live) {
                val why = when (VoiceService.state) {
                    VoiceService.State.IDLE_WAKE_LISTENING ->
                        if (Wake.alive()) "waiting for \"${NickPrefs.wakeDisplay(this@TalkActivity)}\"" else "starting the microphone"
                    VoiceService.State.STARTING -> "starting the microphone"
                    VoiceService.State.EXACT_WAKE_DETECTED -> "heard \"${NickPrefs.wakeDisplay(this@TalkActivity)}\""
                    VoiceService.State.ACKNOWLEDGMENT -> "answering"
                    VoiceService.State.COMMAND_CAPTURE_START -> "listening for your command"
                    VoiceService.State.COMMAND_AUDIO_RECEIVED -> "hearing you"
                    VoiceService.State.SPEECH_RECOGNITION -> "heard you"
                    VoiceService.State.COMMAND_INTERPRETATION -> "thinking"
                    VoiceService.State.ACTION_EXECUTION -> "doing it"
                    VoiceService.State.RESULT_CONFIRMATION -> "done"
                    VoiceService.State.RECOVERING -> "recovering"
                    VoiceService.State.MICROPHONE_OFF -> "microphone off"
                    VoiceService.State.STOPPED -> "stopped"
                }
                /**
                 * The report, not a mood: the state, the numbers, and the timeline of the last
                 * conversation. "Where did my command go" is answerable from this line.
                 */
                status.text = "live · $why · ${Wake.summary()}\n${Wake.timeline()}\n${WakeEngine.describe(this@TalkActivity)}\nears: ${WakeCloud.diag}"
                paintMic()
                paintMute()
            }
            main.postDelayed(this, 1_000)
        }
    }

    private fun stopRun() {
        val base = base ?: return
        val sessionId = session
        background {
            AgentHttp.stop(base, sessionId)
            runOnUiThread {
                busy = false
                append("\n(stopped)")
                mic.text = "🎤 Tap and speak"
                runCatching { tts?.stop() }
                speaking = false
                resumeListening()
            }
        }
    }

    /* ------------------------------------------------------------------- text */

    private fun speak(text: String, tag: String? = null) {
        val said = Voice.speakable(text)
        if (said.isEmpty()) return
        // muted means muted: the transcript still updates, the speaker stays off
        if (NickPrefs.voiceMuted(this)) return
        val saidLang = Voice.speechTag(this, said, tag)
        Voice.remember(this, saidLang)
        applyTtsLanguage(saidLang)
        speaking = true
        runCatching {
            tts?.speak(said, TextToSpeech.QUEUE_FLUSH, null, "nick-" + System.currentTimeMillis())
        }
    }

    private fun append(line: String) {
        transcript.append(line + if (line.endsWith("\n")) "" else "\n")
        transcript.setTextColor(Color.DKGRAY)
    }

    private fun say(text: String) {
        transcript.text = text
    }

    private fun toast(message: String) {
        runCatching { Toast.makeText(this, message, Toast.LENGTH_SHORT).show() }
    }
}

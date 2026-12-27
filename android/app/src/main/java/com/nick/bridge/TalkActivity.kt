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

    private val AUTO_LANGS = listOf("te-IN", "en-IN", "hi-IN")
    private var autoAt = 0
    @Volatile private var pinnedLang: String? = null

    /** the live bar, shown when live mode is on */
    private lateinit var liveBar: LinearLayout
    private lateinit var liveToggle: Button
    private lateinit var muteButton: Button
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
        }
        root.addView(status)

        // Answering a Telugu question in an English voice is the same as not
        // answering. Auto follows the script of what was just said; the picker is
        // there for romanised speech ("open cheyandi"), which looks like English.
        val langs = Voice.Choice.entries.map { it.label }
        val picker = Spinner(this).apply {
            adapter = ArrayAdapter(this@TalkActivity, android.R.layout.simple_spinner_dropdown_item, langs)
            setSelection(Voice.choice(this@TalkActivity).ordinal, false)
            onItemSelectedListener = object : android.widget.AdapterView.OnItemSelectedListener {
                override fun onItemSelected(parent: android.widget.AdapterView<*>?, view: android.view.View?, position: Int, id: Long) {
                    Voice.setChoice(this@TalkActivity, Voice.Choice.entries[position])
                    applyTtsLanguage(Locale.getDefault())
                }
                override fun onNothingSelected(parent: android.widget.AdapterView<*>?) {}
            }
        }
        root.addView(picker)

        mic = Button(this).apply {
            text = "🎤 Tap and speak"
            isAllCaps = false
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
            setOnClickListener { setLive(!live) }
        }
        root.addView(liveToggle)

        liveBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            visibility = if (live) android.view.View.VISIBLE else android.view.View.GONE
        }
        fun liveButton(label: String, onClick: () -> Unit): Button =
            Button(this).apply {
                text = label
                isAllCaps = false
                textSize = 12f
                setPadding(6, 0, 6, 0)
                setOnClickListener { onClick() }
            }.also { liveBar.addView(it) }

        liveButton("📷 Camera") { askToLook(camera = true) }
        liveButton("🖥 Screen") { askToLook(camera = false) }
        val talkButton = liveButton("🎤 Tap to speak") { dictate() }
        liveTalk = talkButton
        muteButton = liveButton(if (NickPrefs.voiceMuted(this)) "🔇 Muted" else "🔊 Sound") {
            val muted = !NickPrefs.voiceMuted(this)
            NickPrefs.setVoiceMuted(this, muted)
            muteButton.text = if (muted) "🔇 Muted" else "🔊 Sound"
            if (muted) runCatching { tts?.stop() }
            toast(if (muted) "Nick will stay quiet — the ears are still on" else "Nick can speak again")
        }
        liveButton("⏹ Stop") { stopRun() }
        root.addView(liveBar)

        root.addView(Button(this).apply {
            text = "Stop Nick"
            isAllCaps = false
            setOnClickListener { stopRun() }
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
                applyTtsLanguage(Locale.getDefault())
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
        // a conversation screen that needs a tap before every sentence is not a
        // conversation. If the phone is attached and the mic is allowed, start.
        if (live) {
            /**
             * Live mode is press-to-talk, and only that.
             *
             * The first version opened the microphone the moment the screen appeared. A room
             * has a television in it: it heard "open YouTube", opened YouTube, and then kept
             * hearing things. Nothing is listened to, and nothing is opened, until the button
             * is pressed — the rest of the time the phone is silent.
             */
            wantListening = false
            mic.text = "🎤 Tap and speak"
            status.text = "live · press 🎤 to speak · otherwise silent"
        } else if (!session.isNullOrBlank() && !wantListening && !busy &&
            checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == android.content.pm.PackageManager.PERMISSION_GRANTED
        ) {
            startListening()
        }
    }

    /**
     * Set the voice for the language of the answer, falling back to the closest
     * thing this phone actually has installed. A missing Telugu voice must not
     * silence Nick — an English voice reading Telugu is odd, silence is broken.
     */
    private fun applyTtsLanguage(fallback: Locale) {
        val engine = tts ?: return
        val wanted = Voice.localeFor(this, saidLang)
        val available = runCatching { engine.isLanguageAvailable(wanted) }.getOrDefault(TextToSpeech.LANG_NOT_SUPPORTED)
        val chosen = if (available >= TextToSpeech.LANG_AVAILABLE) wanted else fallback
        runCatching { engine.language = chosen }
        if (available < TextToSpeech.LANG_AVAILABLE && Voice.choice(this) == Voice.Choice.AUTO) {
            status.text = "no ${wanted.displayLanguage} voice on this phone — speaking ${chosen.displayLanguage}"
        }
    }

    /** After Nick finishes a sentence, the mic comes back without a tap. */
    private fun resumeAfterSpeaking() {
        if (live && !NickPrefs.handsFree(this)) {
            wantListening = false
            runOnUiThread { liveTalk.text = "🎤 Tap to speak" }
            return
        }
        if (!wantListening || busy) return
        runOnUiThread { runCatching { recognizer?.cancel(); recognizer?.startListening(intent()) } }
    }

    override fun onDestroy() {
        // leaving live mode behind must not leave the phone deaf
        if (live) runCatching { VoiceService.start(this) }
        // this screen is over: no more callbacks may reach the executor below
        alive = false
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
        runCatching { recognizer?.stopListening() }
        mic.text = "🎤 Tap and speak"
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
         * answered in English, and the voice read English. The three languages are tried in
         * turn, and the one that produces words is kept for the rest of the conversation.
         */
        val chosen = Voice.choice(this@TalkActivity)
        val auto = chosen == Voice.Choice.AUTO
        val tag = if (auto) pinnedLang ?: AUTO_LANGS[autoAt % AUTO_LANGS.size] else chosen.tag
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
                    val text = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()
                    if (!text.isNullOrBlank()) status.text = "“$text”"
                }

                override fun onResults(results: Bundle?) {
                    if (!alive || isFinishing || isDestroyed) return
                    val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                        ?.firstOrNull()?.trim()
                    // the script is the honest signal: Telugu in, Telugu out, from now on
                    if (!text.isNullOrBlank() && Voice.choice(this@TalkActivity) == Voice.Choice.AUTO) {
                        val heard = Voice.detect(text)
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
                    // silence and noise are normal; being denied is not
                    when (error) {
                        SpeechRecognizer.ERROR_NO_MATCH,
                        SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> {
                            /**
                             * Nothing understood in this language: ask the next one.
                             *
                             * A Telugu sentence spoken into an English recogniser comes back
                             * as nothing at all — or as invented English. Rotating on the
                             * silence is what turns "Auto" from a label into a behaviour.
                             */
                            if (Voice.choice(this@TalkActivity) == Voice.Choice.AUTO && pinnedLang == null) {
                                autoAt = (autoAt + 1) % AUTO_LANGS.size
                                status.text = "listening in ${AUTO_LANGS[autoAt]}"
                            }
                            restartIfWanted()
                        }

                        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> {
                            wantListening = false
                            mic.text = "🎤 Tap and speak"
                            status.text = "microphone permission is off — Settings → Access → Microphone"
                        }

                        SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> restartIfWanted()

                        else -> {
                            status.text = "speech error $error"
                            restartIfWanted()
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
     * Come back to listening after a run or a reply, without a tap.
     *
     * restartIfWanted() respects a deliberate stop; this one is the opposite: the
     * conversation is supposed to continue, so the mic opens again by itself.
     */
    private fun resumeListening() {
        if (busy || base == null) return
        // Live mode is hands-free: it listens again by itself, like a person who is
        // still in the conversation. The press-to-talk bubble is the quiet option.
        if (live && !NickPrefs.handsFree(this)) {
            wantListening = false
            mic.text = "🎤 Tap and speak"
            runOnUiThread { liveTalk.text = "🎤 Tap to speak" }
            status.text = "ready · press 🎤 when you want to say something"
            return
        }
        if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            status.text = "microphone permission is off — Settings → Access → Microphone"
            return
        }
        if (recognizer == null) recognizer = buildRecognizer()
        wantListening = true
        mic.text = "⏹ Listening — tap to stop"
        status.text = "listening…"
        runCatching { recognizer?.cancel(); recognizer?.startListening(intent()) }
            .onFailure { status.text = "microphone: ${it.message}" }
    }

    private fun restartIfWanted() {
        if (live && !NickPrefs.handsFree(this)) return
        if (!wantListening || busy) return
        // the recogniser ends after every sentence; that is not a reason to stop
        runCatching { recognizer?.cancel(); recognizer?.startListening(intent()) }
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
            muteButton.text = "🔊 Sound"
            /**
             * One microphone at a time.
             *
             * The always-on ears in the background service keep listening for "Nick" — which
             * is right in a pocket and wrong in a room where live mode is on, because two
             * listeners means a stray sentence gets executed by whichever one heard it first.
             * While live is on, the background ears sleep; turning live off wakes them again.
             */
            NickPrefs.setListening(this, false)
            runCatching { stopService(Intent(this, VoiceService::class.java)) }
            if (NickPrefs.handsFree(this)) {
                startListening()
                status.text = "live · listening — speak whenever you like"
                toast("Live — just talk. I will listen and answer.")
            } else {
                wantListening = false
                mic.text = "🎤 Tap and speak"
                status.text = "live · press 🎤 to speak · otherwise silent"
                toast("Live — press 🎤 when you want to say something")
            }
        } else {
            stopListening()
            NickPrefs.setListening(this, true)
            runCatching { VoiceService.start(this) }
            status.text = "Nick is listening for his name again"
        }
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
        if (recognizer == null) recognizer = buildRecognizer()
        // the press confirms itself with a haptic, which is felt and not heard
        runCatching {
            liveTalk.performHapticFeedback(android.view.HapticFeedbackConstants.VIRTUAL_KEY)
        }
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
                speak(text)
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

    private fun speak(text: String) {
        val said = Voice.speakable(text)
        if (said.isEmpty()) return
        // muted means muted: the transcript still updates, the speaker stays off
        if (NickPrefs.voiceMuted(this)) return
        applyTtsLanguage(Locale.getDefault())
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

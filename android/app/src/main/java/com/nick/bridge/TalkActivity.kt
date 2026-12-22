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
    private var recognizer: SpeechRecognizer? = null
    private var tts: TextToSpeech? = null

    private lateinit var status: TextView
    private lateinit var transcript: TextView
    private lateinit var mic: Button

    @Volatile private var wantListening = false
    @Volatile private var busy = false
    private var base: String? = null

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

        mic = Button(this).apply {
            text = "🎤 Tap and speak"
            isAllCaps = false
            setOnClickListener { toggleListening() }
        }
        root.addView(mic)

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
        if (base == null) {
            say("Set the server first — open Nick Bridge and press Connect.")
            status.text = "no server saved"
            return
        }

        tts = TextToSpeech(this) { code ->
            runOnUiThread {
                if (code != TextToSpeech.SUCCESS) {
                    append("(this phone has no text-to-speech — Nick will answer in text only)")
                }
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
    }

    override fun onDestroy() {
        wantListening = false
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
        // the phone's own language, which for this user is usually not English
        putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag())
        putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
        putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
    }

    private fun buildRecognizer(): SpeechRecognizer =
        SpeechRecognizer.createSpeechRecognizer(this).apply {
            setRecognitionListener(object : RecognitionListener {
                override fun onPartialResults(partialResults: Bundle?) {
                    val text = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()
                    if (!text.isNullOrBlank()) status.text = "“$text”"
                }

                override fun onResults(results: Bundle?) {
                    val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                        ?.firstOrNull()?.trim()
                    if (text.isNullOrEmpty()) {
                        restartIfWanted()
                        return
                    }
                    send(text)
                }

                override fun onError(error: Int) {
                    // silence and noise are normal; being denied is not
                    when (error) {
                        SpeechRecognizer.ERROR_NO_MATCH,
                        SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> restartIfWanted()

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

                override fun onBeginningOfSpeech() {}
                override fun onRmsChanged(rmsdB: Float) {}
                override fun onBufferReceived(buffer: ByteArray?) {}
                override fun onEndOfSpeech() {}
                override fun onEvent(eventType: Int, params: Bundle?) {}
            })
        }

    private fun restartIfWanted() {
        if (!wantListening || busy) return
        // the recogniser ends after every sentence; that is not a reason to stop
        runCatching { recognizer?.cancel(); recognizer?.startListening(intent()) }
    }

    /* -------------------------------------------------------------------- run */

    private fun send(goal: String) {
        val base = base ?: return
        if (busy) {
            toast("Nick is still working on the last one")
            return
        }
        busy = true
        stopListening()
        mic.text = "… Nick is working"
        append("\nYou: $goal")
        val sessionId = session

        io.execute {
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
                        restartIfWanted()
                    }
                },
            )
            runOnUiThread {
                if (busy) {
                    busy = false
                    mic.text = "🎤 Tap and speak"
                    restartIfWanted()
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
                restartIfWanted()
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
                    io.execute { AgentHttp.approve(base, sessionId, id, true) }
                    append("\n(you approved: $detail)")
                }
                .setNegativeButton("No") { _, _ ->
                    io.execute { AgentHttp.approve(base, sessionId, id, false) }
                    append("\n(you refused: $detail)")
                }
                .setCancelable(false)
                .show()
        }
    }

    private fun stopRun() {
        val base = base ?: return
        val sessionId = session
        io.execute {
            AgentHttp.stop(base, sessionId)
            runOnUiThread {
                busy = false
                append("\n(stopped)")
                mic.text = "🎤 Tap and speak"
                runCatching { tts?.stop() }
                restartIfWanted()
            }
        }
    }

    /* ------------------------------------------------------------------- text */

    private fun speak(text: String) {
        runCatching { tts?.speak(text, TextToSpeech.QUEUE_ADD, null, "nick") }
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

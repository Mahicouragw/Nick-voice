package com.nickvoice.agent

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import java.util.Locale

/** Foreground push-to-talk only. All calls must be made on the main thread. */
class SpeechAdapters(private val context: Context, private val result: (String) -> Unit, private val status: (String) -> Unit) {
    private var recognizer: SpeechRecognizer? = null
    private var tts: TextToSpeech? = null
    private var ready = false
    private var generation = 0
    init { tts = TextToSpeech(context) { ready = it == TextToSpeech.SUCCESS } }
    fun speak(text: String, locale: Locale) {
        if (!ready) return
        tts?.language = locale
        tts?.speak(text, TextToSpeech.QUEUE_FLUSH, null, "status")
    }
    fun listen(language: String) {
        tts?.stop() // push-to-talk barge-in
        val session = ++generation
        recognizer?.destroy()
        if (!SpeechRecognizer.isRecognitionAvailable(context)) { status("Speech recognition unavailable; use text."); return }
        recognizer = SpeechRecognizer.createSpeechRecognizer(context).also { sr ->
            sr.setRecognitionListener(object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) { status("Listening") }
                override fun onBeginningOfSpeech() = Unit
                override fun onRmsChanged(rmsdB: Float) = Unit
                override fun onBufferReceived(buffer: ByteArray?) = Unit
                override fun onEndOfSpeech() { status("Processing speech") }
                override fun onError(error: Int) { if (session == generation) status("Speech recognition stopped ($error); try again or use text.") }
                override fun onResults(results: Bundle?) {
                    val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()
                    if (session != generation) return
                    val confidence = results?.getFloatArray(SpeechRecognizer.CONFIDENCE_SCORES)?.firstOrNull()
                    if (confidence != null && confidence >= 0f && confidence < 0.65f) {
                        status("I am not sure what you said. Please try again or use text.")
                        return
                    }
                    if (text == null) status("No speech recognized.") else result(text)
                }
                override fun onPartialResults(partialResults: Bundle?) = Unit // never execute partials
                override fun onEvent(eventType: Int, params: Bundle?) = Unit
            })
            sr.startListening(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, language)
                putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            })
        }
    }
    fun stop() { generation++; recognizer?.cancel(); tts?.stop() }
    fun close() { generation++; recognizer?.destroy(); recognizer = null; tts?.shutdown(); tts = null }
}

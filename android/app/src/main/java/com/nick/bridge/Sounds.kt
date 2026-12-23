package com.nick.bridge

import android.media.AudioManager
import android.media.ToneGenerator

/**
 * The sounds Nick makes instead of talking.
 *
 * A voice assistant that says "listening", "okay", "working on it" is a voice assistant
 * you stop using: it is a person in the room who narrates themselves. Three short tones
 * carry the same three facts — I heard the name, I took the request, I am done — in
 * under a second, and never once over the answer someone is waiting for.
 */
object Sounds {

    private var tone: ToneGenerator? = null

    private fun engine(): ToneGenerator? {
        val existing = tone
        if (existing != null) return existing
        val made = runCatching { ToneGenerator(AudioManager.STREAM_MUSIC, 65) }.getOrNull()
        tone = made
        return made
    }

    private fun play(type: Int, ms: Int) {
        runCatching { engine()?.startTone(type, ms) }
    }

    /** the name was heard — a short, quiet pip */
    fun wake() = play(ToneGenerator.TONE_PROP_ACK, 110)

    /** the request was accepted and work has started */
    fun start() = play(ToneGenerator.TONE_PROP_BEEP2, 90)

    /** the answer has been spoken, or the run ended */
    fun done() = play(ToneGenerator.TONE_PROP_PROMPT, 120)

    /** something could not be done — a lower, flatter sound, never a sentence */
    fun failed() = play(ToneGenerator.TONE_SUP_ERROR, 140)

    fun release() {
        runCatching { tone?.release() }
        tone = null
    }
}

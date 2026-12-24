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

    /** 0..100, set from the phone's own settings; rebuilt when it changes */
    @Volatile private var volume = 65

    private fun engine(): ToneGenerator? {
        val existing = tone
        if (existing != null) return existing
        val made = runCatching { ToneGenerator(AudioManager.STREAM_MUSIC, volume) }.getOrNull()
        tone = made
        return made
    }

    fun setVolume(percent: Int) {
        val wanted = percent.coerceIn(0, 100)
        if (wanted == volume) return
        volume = wanted
        runCatching { tone?.release() }
        tone = null
    }

    private fun play(type: Int, ms: Int) {
        if (volume <= 0) return
        runCatching { engine()?.startTone(type, ms) }
    }

    /** the name was heard — a short, quiet pip */
    fun wake() = play(ToneGenerator.TONE_PROP_ACK, 110)

    /**
     * The command is being taken.
     *
     * A single rising pip, distinct from the completion tone below, played the instant a
     * recognised command is accepted and before any work starts — so the person knows
     * the sentence landed even when the answer takes three seconds.
     */
    fun start() = play(ToneGenerator.TONE_PROP_BEEP2, 110)

    /** the action succeeded — a different, closing tone */
    fun done() = play(ToneGenerator.TONE_PROP_PROMPT, 130)

    /** something failed: never the completion tone, and never silence either */
    fun failed() = play(ToneGenerator.TONE_SUP_ERROR, 150)

    fun release() {
        runCatching { tone?.release() }
        tone = null
    }
}

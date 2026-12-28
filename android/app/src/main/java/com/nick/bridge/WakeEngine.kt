package com.nick.bridge

import android.content.Context

/**
 * Which engine is allowed to listen for the phrase, and why.
 *
 * The phrase is "Nivaro" (pronounced *nee-vaa-ro*). The bundled offline spotter is Vosk with a
 * **grammar-constrained** decoder, and a grammar-constrained decoder can only return words that
 * are in the acoustic model's own lexicon. "Nivaro" is a made-up word: it is not in
 * `vosk-model-small-en-in-0.4`, and no amount of grammar editing can add it — unknown grammar
 * words are dropped at load time, and if every word is dropped the recogniser is deaf. That is a
 * property of how the engine works, not a setting, and pretending otherwise is how the app spent
 * three releases claiming to listen for a word it could not hear.
 *
 * So the build asks the model directly. The workflow unpacks the model, greps its `words.txt` for
 * the phrase and writes the answer into `assets/wake-lexicon.txt`:
 *
 *     nivaro=yes     the model can pronounce it: the offline spotter is used
 *     nivaro=no      it cannot: the phone's own speech service waits for the phrase instead
 *
 * The check happens in CI rather than here because unpacking 36 MB of model on the phone to look
 * at one word would cost the first two seconds of every launch.
 *
 * The honest limitation, stated once: "recognises the phrase reliably" is a property of a model,
 * and this model does not contain this word. The two engines that can hear an arbitrary phrase
 * without training or a paid key are evaluated in docs/WAKE.md — sherpa-onnx keyword spotting
 * (Apache-2.0, keywords are BPE token sequences, so any word works) and a purpose-trained
 * trigger model. Neither is in this build, and neither is claimed.
 */
object WakeEngine {

    /** The phrase, in one spelling, exactly. */
    const val PHRASE = "nivaro"

    /** Written by the build, read once. */
    private const val MARKER = "wake-lexicon.txt"

    @Volatile private var cached: Boolean? = null

    /**
     * Does the bundled model's lexicon contain the phrase?
     *
     * A missing marker means "not known" and is treated as **no**: a wake word that might not
     * work must not be described as listening.
     */
    fun lexiconHasPhrase(ctx: Context): Boolean {
        cached?.let { return it }
        val answer = runCatching {
            ctx.assets.open(MARKER).bufferedReader().use { reader ->
                reader.readLines().any { it.trim().equals("nivaro=yes", ignoreCase = true) }
            }
        }.getOrDefault(false)
        cached = answer
        return answer
    }

    /** Is the on-device spotter usable for *this* phrase, on this install? */
    fun onDevice(ctx: Context): Boolean =
        WakeEars.installed(ctx) && lexiconHasPhrase(ctx)

    /** One line for the diagnostics screen: which engine, and the reason. */
    fun describe(ctx: Context): String = when {
        !WakeEars.installed(ctx) -> "phrase engine: phone speech service (no offline model in this build)"
        lexiconHasPhrase(ctx) -> "phrase engine: on-device model (lexicon has \"$PHRASE\")"
        else -> "phrase engine: phone speech service (the offline model's lexicon has no \"$PHRASE\")"
    }
}

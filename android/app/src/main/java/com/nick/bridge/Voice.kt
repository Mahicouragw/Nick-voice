package com.nick.bridge

import android.content.Context
import java.util.Locale

/**
 * Which language the phone is speaking, and which language to answer in.
 *
 * A Hindi or Telugu question answered by an English voice is the same as no answer
 * at all — the person cannot tell whether Nick understood. Android's own
 * recogniser and its own text-to-speech both take a language tag, so the work is
 * choosing one: the script of the sentence just recognised is the honest answer,
 * because it is the language the person actually used, not the one their phone is
 * set to.
 */
object Voice {

    enum class Choice(val tag: String, val label: String) {
        AUTO("", "Auto — answer in whatever I speak"),
        TE("te-IN", "తెలుగు — Telugu"),
        HI("hi-IN", "हिन्दी — Hindi"),
        EN("en-IN", "English"),
        ;

        companion object {
            fun of(name: String?): Choice = entries.firstOrNull { it.name == name } ?: AUTO
        }
    }

    private const val KEY = "voice_lang"
    /** the same prefs file NickPrefs uses — one place for everything Nick remembers */
    private const val FILE = "nick"

    fun choice(ctx: Context): Choice =
        Choice.of(ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).getString(KEY, null))

    fun setChoice(ctx: Context, choice: Choice) {
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putString(KEY, choice.name).apply()
    }

    /** Telugu block, Devanagari, and Bengali/Tamil/Kannada/Malayalam/Gujarati/Gurmukhi. */
    private val SCRIPTS: List<Pair<Regex, String>> = listOf(
        Regex("[\\u0C00-\\u0C7F]") to "te-IN",
        Regex("[\\u0900-\\u097F]") to "hi-IN",
        Regex("[\\u0980-\\u09FF]") to "bn-IN",
        Regex("[\\u0B80-\\u0BFF]") to "ta-IN",
        Regex("[\\u0C80-\\u0CFF]") to "kn-IN",
        Regex("[\\u0D00-\\u0D7F]") to "ml-IN",
        Regex("[\\u0A80-\\u0AFF]") to "gu-IN",
        Regex("[\\u0A00-\\u0A7F]") to "pa-IN",
    )

    /**
     * The language a sentence is written in.
     *
     * The script is the honest signal, and it is not the only one: most people type
     * and dictate Telugu and Hindi in Latin letters ("open chey", "youtube kholo"),
     * and answering those in English is answering a different question.
     */
    fun detect(text: String): String {
        SCRIPTS.firstOrNull { (pattern, _) -> pattern.containsMatchIn(text) }?.let { return it.second }
        if (Regex("\\b(chey|cheyi|cheyandi|aapu|teruvu|teeruvu|pampu|chudu|venakki|kindaki|vaayinchu|chalu|vaddu)\\b",
                RegexOption.IGNORE_CASE).containsMatchIn(text)) return "te-IN"
        if (Regex("\\b(kholo|karo|bajao|chalao|bhejo|likho|dikhao|ruko|roko|band|bat|kijiye)\\b",
                RegexOption.IGNORE_CASE).containsMatchIn(text)) return "hi-IN"
        return "en-IN"
    }

    /**
     * The tag to use: the person's choice when they made one, otherwise what they
     * just said. Romanised Telugu ("open cheyandi") reads as English to a script
     * check, which is why AUTO is not the only option.
     */
    fun tagFor(ctx: Context, said: String): String {
        val chosen = choice(ctx)
        return if (chosen == Choice.AUTO) detect(said) else chosen.tag
    }

    fun localeFor(ctx: Context, said: String): Locale =
        Locale.forLanguageTag(tagFor(ctx, said)).let {
            if (it.language.isBlank()) Locale.getDefault() else it
        }

    /**
     * What to say out loud.
     *
     * Text-to-speech reading a paragraph of markdown is worse than useless: it is
     * slow, it reads asterisks, and the person has already stopped listening. Two
     * sentences are spoken, the rest stays on the screen.
     */
    fun speakable(text: String): String {
        /**
         * Nothing internal is ever said out loud.
         *
         * A voice that reads `com.instagram.android`, a JSON object, an API URL or a stack
         * trace sounds broken even when it worked — reported as "it announces internal
         * package names". Answers are for ears: identifiers, JSON, URLs and log lines are
         * removed before the engine ever sees the text.
         */
        val scrubbed = text
            .replace(Regex("\\{[^{}]*\\}"), " ")
            .replace(Regex("[a-z]+://\\S+", RegexOption.IGNORE_CASE), " ")
            .replace(Regex("\\b(?:com|org|io|net)\\.[A-Za-z0-9_.]{2,}"), " ")
            .replace(Regex("\\b[A-Z][A-Za-z]+(?:Exception|Error)\\b"), " ")
            .replace(Regex("\\b(?:HTTP|ERROR|WARN|DEBUG|java\\.[a-z.]+|kotlin\\.[a-z.]+)\\S*"), " ")
            .replace(Regex("\\b[A-Fa-f0-9]{16,}\\b"), " ")
        val plain = scrubbed
            .replace(Regex("```[\\s\\S]*?```"), " ")
            .replace(Regex("[*_#`>]"), "")
            .replace(Regex("\\[(.*?)]\\(.*?\\)"), "$1")
            // Java's Pattern wants \x{…} for code points above the BMP; \u{…} is
            // not a thing and would throw at class init, on the first reply
            .replace(Regex("[\\x{1F300}-\\x{1FAFF}\\x{2600}-\\x{27BF}]"), "")
            .replace(Regex("\\s+"), " ")
            .trim()
        if (plain.isEmpty()) return ""

        // split on sentence ends in any of the scripts that matter here
        val parts = plain.split(Regex("(?<=[.!?।॥])\\s+")).filter { it.isNotBlank() }
        val first = parts.take(2).joinToString(" ")
        return if (first.length <= 320) first else first.take(300).substringBeforeLast(' ') + "…"
    }
}

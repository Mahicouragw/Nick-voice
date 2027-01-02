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
        TA("ta-IN", "தமிழ் — Tamil"),
        KN("kn-IN", "ಕನ್ನಡ — Kannada"),
        ML("ml-IN", "മലയാളം — Malayalam"),
        BN("bn-IN", "বাংলা — Bengali"),
        MR("mr-IN", "मराठी — Marathi"),
        UR("ur-IN", "اردو — Urdu"),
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

    /**
     * Telugu block, Devanagari, and Bengali/Tamil/Kannada/Malayalam/Gujarati/Gurmukhi/Urdu.
     *
     * The order is the order of the conversation: a Telugu sentence with an English brand in
     * it is Telugu, not English. `shared/lang.ts` holds the tested copy of this order and of
     * the word lists below; the two are kept identical on purpose.
     */
    private val SCRIPTS: List<Pair<Regex, String>> = listOf(
        Regex("[\\u0C00-\\u0C7F]") to "te-IN",
        Regex("[\\u0900-\\u097F]") to "hi-IN",
        Regex("[\\u0B80-\\u0BFF]") to "ta-IN",
        Regex("[\\u0C80-\\u0CFF]") to "kn-IN",
        Regex("[\\u0D00-\\u0D7F]") to "ml-IN",
        Regex("[\\u0980-\\u09FF]") to "bn-IN",
        Regex("[\\u0A80-\\u0AFF]") to "gu-IN",
        Regex("[\\u0A00-\\u0A7F]") to "pa-IN",
        Regex("[\\u0600-\\u06FF]") to "ur-IN",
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
        ROMAN.firstOrNull { (_, pattern) -> pattern.containsMatchIn(text) }?.let { return it.first }
        return "en-IN"
    }

    /**
     * The words that only appear in one language.
     *
     * Most people dictate Telugu and Hindi in Latin letters — "youtube open cheyandi",
     * "volume kholo" — and a script check calls that English, which is exactly how a Telugu
     * request used to get an English answer. The verb is the evidence.
     */
    private val ROMAN: List<Pair<String, Regex>> = listOf(
        "te-IN" to Regex(
            "\\b(chey|cheyi|cheyandi|cheyyi|chesi|chesanu|chesa|chesta|chestanu|chestam|chestunna|chestundi|teeruvu|teruvu|terichi|teravandi|tirugu|tirigi|chupinchu|vinu|vinandi|chudu|chudandi|cheppu|cheppandi|pampu|pampandi|pilu|pilavandi|aapu|aapandi|vaddu|vadhu|kavali|kaavali|emiti|enti|ela|bagunnava|bagunnanu|chalu|chaalu|kindaki|venakki|konchem|chaala|sahayam|gurinchi|nuvvu|meeru|nenu|naaku|penchu|sare)\\b",
            RegexOption.IGNORE_CASE,
        ),
        "hi-IN" to Regex(
            "\\b(kholo|khol|karo|karna|kijiye|bajao|chalao|bhejo|likho|dikhao|ruko|roko|band|bolo|suno|batao|dhanyavad|shukriya|kaise|kaisa|kya|kyon|kahan|kab|kaun|mujhe|aap|nahi|nahin|theek|thik)\\b",
            RegexOption.IGNORE_CASE,
        ),
        "ta-IN" to Regex("\\b(sey|seyya|seiyum|thira|podu|podhum|enna|eppadi|enge|yaaru|sollu|pesu|paaru)\\b", RegexOption.IGNORE_CASE),
        "kn-IN" to Regex("\\b(madu|maadi|tere|tereyiri|beku|beda|heli|helu|nodbu|hogu|banni|eshtu|yake|yelli|yaru)\\b", RegexOption.IGNORE_CASE),
        "ml-IN" to Regex("\\b(cheyyu|cheyyam|thurakku|thura|venda|venam|parayu|kelkku|nokku|entha|enthu|evide|aaru)\\b", RegexOption.IGNORE_CASE),
    )

    /**
     * The conversation's language, remembered between sentences.
     *
     * A follow-up belongs to the language of the sentence before it. Starting again from the
     * Android system language on every turn is the third way a Telugu request ended up in
     * English, and it is the one nobody can see happening.
     */
    private const val CONV = "conv_lang"

    fun remember(ctx: Context, tag: String) {
        if (tag.isBlank()) return
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putString(CONV, tag).apply()
    }

    fun remembered(ctx: Context): String? =
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).getString(CONV, null)?.takeIf { it.isNotBlank() }

    /**
     * The tag to *speak* a sentence in.
     *
     * The letters of the answer decide the voice, because a speech engine can only pronounce
     * what it can read; the conversation decides the letters. This is why an English voice
     * once read a Telugu answer: the voice was chosen from the phone's menus while the text
     * was chosen by the reply.
     */
    fun speechTag(ctx: Context, text: String, hinted: String? = null): String {
        // The letters of the sentence decide the voice first: a Telugu sentence can only be
        // read aloud by a Telugu voice, whatever tag the server guessed for the reply.
        val letters = detect(text)
        if (letters != "en-IN") return letters
        if (!hinted.isNullOrBlank()) return hinted
        return conversationTag(ctx)
    }

    /** The language the conversation is in right now — for the short phrases Nick says himself. */
    fun conversationTag(ctx: Context): String =
        remembered(ctx) ?: choice(ctx).tag.takeIf { it.isNotBlank() } ?: "en-IN"

    /**
     * The language tag to ask speech-to-text for.
     *
     * An explicit choice is sent as-is. In Auto a remembered language is sent, and with no
     * history it is left empty so the server lets Whisper detect the language by itself.
     */
    fun sttLang(ctx: Context): String {
        val chosen = choice(ctx)
        if (chosen != Choice.AUTO) return chosen.tag
        return remembered(ctx) ?: ""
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

    /**
     * A locale, and never the phone's default one.
     *
     * `Locale.getDefault()` was the whole bug: it is the language of the settings menu, which
     * has nothing to do with the language the person just spoke.
     */
    fun localeFor(ctx: Context, said: String): Locale {
        val tag = tagFor(ctx, said)
        val built = Locale.forLanguageTag(tag)
        return if (built.language.isBlank()) Locale.forLanguageTag(remembered(ctx) ?: "en-IN") else built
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

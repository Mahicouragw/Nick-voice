package com.nick.bridge

/**
 * The strict answer to "is this person calling me, or talking near me?"
 *
 * The previous matcher accepted about thirty spellings of the name, anywhere in the first three
 * words, with an optional "hey / ok / hi" in front of them. The list grew because an
 * Indian-English recogniser returns "sainik" for "Nick" — but every spelling added made the net
 * wider, so "hey nick", "ok nick" and a name inside a sentence all woke him.
 *
 * The phrase is now "Nivaro" (*nee-vaa-ro*), one spelling, no aliases. The person can set a
 * different wake word in Settings; NickPrefs.wakeWord is the one source of the phrase.
 *
 * This is the same decision the server makes, mirrored line for line from `shared/wake.ts`
 * (which is the tested copy):
 *
 *  - the sentence must **begin** with the phrase: "Nivaro", never "Hey Nivaro" or "OK Nivaro";
 *  - a bare "yes", "okay", "hello", "thanks" is neither a wake word nor a request;
 *  - inside the conversation window a sentence must still look like something said to a device;
 *  - Nick never answers his own acknowledgement.
 */
object WakeWord {

    /** Words of a wake phrase, normalized. */
    private fun keyWords(wake: String): List<String> = words(wake)

    private val FILLER = setOf(
        "yes", "yeah", "yep", "ya", "yup", "no", "nope", "na", "ok", "okay", "k", "kk", "hmm",
        "hmmm", "mm", "umm", "uh", "ah", "oh", "hi", "hey", "hello", "hallo", "thanks", "thank",
        "you", "thx", "please", "fine", "good", "great", "nice", "cool", "sure", "right",
        "really", "wow", "ohh", "bye", "goodbye", "sorry", "excuse", "me", "what", "huh", "then",
        "సరే", "అవును", "కాదు", "హా", "ఓకే", "థాంక్స్", "నమస్తే", "ఏం",
        "हाँ", "हां", "नहीं", "ठीक", "ओके", "धन्यवाद", "नमस्ते", "क्या",
        "ஆம்", "இல்லை", "சரி", "வணக்கம்",
        "ಹೌದು", "ಇಲ್ಲ", "ಸರಿ", "ನಮಸ್ಕಾರ",
        "അതെ", "അല്ല", "ശരി", "നമസ്കാരം",
    )

    private val YES = Regex(
        "^(?:yes|yeah|yep|ya|yup|sure|ok(?:ay)?|do it|go ahead|haan|ha|avunu|sare|అవును|సరే|हाँ|हां|ठीक|ஆம்|சரி|ಹೌದು|ಸರಿ|അതെ|ശരി)[\\s!.,]*$",
        RegexOption.IGNORE_CASE,
    )
    private val NO = Regex(
        "^(?:no|nope|na|nah|cancel|stop|don'?t|dont|vaddu|nahi|కాదు|వద్దు|नहीं|இல்லை|ಇಲ್ಲ|അല്ല)[\\s!.,]*$",
        RegexOption.IGNORE_CASE,
    )

    private val VERBS = Regex(
        "\\b(open|launch|start|close|quit|exit|play|pause|resume|stop|search|find|look|show|tell|call|dial|ring|message|text|send|type|write|scroll|swipe|tap|click|press|go|back|return|home|volume|louder|quieter|mute|unmute|set|turn|take|read|translate|add|remind|post|share|download|install|navigate|directions|enable|disable|increase|decrease|next|previous|lock|unlock|screenshot|torch|flashlight|whatsapp|email|sms|alarm|timer|weather|news|order|book|pay|check|switch|refresh|reload|zoom|skip)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val VERBS_NATIVE = Regex(
        "(తెరువు|తెరవు|తెరిచి|ఓపెన్|చేయి|చెయ్|చేయండి|వెతుకు|వెతకండి|పెట్టు|ప్లే|ఆపు|చెప్పు|చెప్పండి|విను|పంపు|పంపండి|తీసుకో|చూపు|మార్చు|పెంచు|తగ్గించు|వెళ్ళు|వెనక్కి|खोलो|खोल|चलाओ|चालू|बंद|बजाओ|खोजो|खोज|बोलो|बोल|सुनो|भेजो|लिखो|दिखाओ|बताओ|बढ़ाओ|घटाओ|जाओ|वापस|திற|சொல்|தேடு|வாசி|அனுப்பு|ತೆರೆ|ಹೇಳು|ಹುಡುಕು|ಕಳುಹಿಸು|തുറക്കൂ|പറയൂ|തിരയൂ|അയക്കൂ|খোলো|বলো|খোঁজো)",
    )
    /**
     * Openers that belong to a conversation, not to a device.
     *
     * A television is not talking to Nick, but its dialogue is full of verbs — "he said open the
     * door", "I think we should go". Kept identical to shared/wake.ts, which the tests exercise.
     */
    private val CHATTER = Regex(
        "^(i think|i guess|you know|let me tell|look at that|oh my god|what a|that'?s|he said|she said|" +
            "they said|we were|i was|it was|this is|there was|there is|did you see|have you seen|" +
            "i told|you told|remember when)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val QUESTION = Regex(
        "\\b(what|why|how|who|when|where|which|whose|is|are|can|could|would|will|should|do|does|did|am)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val QUESTION_NATIVE = Regex(
        "(ఏమిటి|ఎందుకు|ఎలా|ఎవరు|ఎప్పుడు|ఎక్కడ|ఎంత|क्या|क्यों|कैसे|कौन|कब|कहाँ|कितना|என்ன|எப்படி|ಯಾವ|ಹೇಗೆ|എന്ത|എങ്ങനെ)",
    )

    /** Lowercase, no punctuation, one space between words. */
    fun normalize(text: String): String = text.lowercase()
        .replace(Regex("[.,!?;:\"'’“”()\\[\\]{}<>|/\\\\_*#\\-–—]+"), " ")
        .replace(Regex("\\s+"), " ")
        .trim()

    fun words(text: String): List<String> {
        val n = normalize(text)
        return if (n.isEmpty()) emptyList() else n.split(" ")
    }

    /** The name, and not "nikki", "nikon", "nike" or "nice". */
    fun isWakeToken(token: String, wake: String = NickPrefs.DEFAULT_WAKE_WORD): Boolean =
        normalize(wake) == token.lowercase().trim()

    /**
     * Out of the engine's own hypotheses, which one begins with the phrase?
     *
     * A dictation recogniser returns several candidates for the same sound; checking each for an
     * **exact** first token is not a fuzzy match — it gives the engine's alternative readings a
     * fair hearing while keeping the phrase itself single and exact.
     */
    fun wakeCandidate(candidates: List<String>, wake: String = NickPrefs.DEFAULT_WAKE_WORD): String? {
        val key = normalize(wake)
        for (candidate in candidates) {
            val (front, rest) = wakeAtFront(candidate, wake)
            if (front) return if (rest.isEmpty()) key else "$key $rest"
        }
        return null
    }

    /** Does the sentence begin with the configured wake phrase (one or more words)? */
    fun wakeAtFront(text: String, wake: String = NickPrefs.DEFAULT_WAKE_WORD): Pair<Boolean, String> {
        val w = words(text)
        val key = keyWords(wake)
        if (w.isEmpty() || key.isEmpty() || w.size < key.size) return false to ""
        if (w.take(key.size) != key) return false to ""
        return true to w.drop(key.size).joinToString(" ")
    }

    /**
     * For the online spotter only: the phrase at the front, or within the first two words.
     *
     * Whisper sometimes puts a filler or a misheard sound before a short name ("okay shop",
     * "the shop"); the strict front rule then misses the name in a clip that was only sent
     * because somebody spoke. The phone recogniser and the on-device model keep the strict
     * [wakeAtFront] rule.
     */
    fun wakeNearFront(text: String, wake: String = NickPrefs.DEFAULT_WAKE_WORD, maxBefore: Int = 2): Pair<Boolean, String> {
        val (front, rest) = wakeAtFront(text, wake)
        if (front) return true to rest
        val w = words(text)
        val key = keyWords(wake)
        if (w.isEmpty() || key.isEmpty() || w.size < key.size) return false to ""
        val last = minOf(maxBefore, w.size - key.size)
        for (i in 0..last) {
            val piece = w.subList(i, i + key.size)
            // Speech-to-text writes a short custom word with a plural or a near spelling
            // ("shops", "shoop" for "shop"). One edit of slack is allowed per word for
            // words of three letters or more, and never for a one- or two-letter word.
            val hit = piece.indices.all { j -> piece[j] == key[j] || nearWord(piece[j], key[j]) }
            if (hit) return true to w.drop(i + key.size).joinToString(" ")
        }
        return false to ""
    }

    /** Same sound, one letter apart, and only for a real word (three letters or more). */
    private fun nearWord(heard: String, wanted: String): Boolean {
        if (heard.length < 3 || wanted.length < 3) return false
        if (kotlin.math.abs(heard.length - wanted.length) > 1) return false
        return edits(heard, wanted) <= 1
    }

    private fun edits(a: String, b: String): Int {
        var prev = IntArray(b.length + 1) { it }
        var cur = IntArray(b.length + 1)
        for (i in 1..a.length) {
            cur[0] = i
            for (j in 1..b.length) {
                val cost = if (a[i - 1] == b[j - 1]) 0 else 1
                cur[j] = minOf(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
            }
            val tmp = prev; prev = cur; cur = tmp
        }
        return prev[b.length]
    }

    fun isFiller(text: String): Boolean {
        val w = words(text)
        if (w.isEmpty()) return true
        if (w.size == 1) return FILLER.contains(w[0])
        return w.size <= 2 && w.all { FILLER.contains(it) }
    }

    /** Was this sentence addressed to a device at all? */
    fun looksLikeInstruction(text: String): Boolean {
        val t = normalize(text)
        if (t.isEmpty() || t.length > 1200) return false
        if (CHATTER.containsMatchIn(t)) return false
        if (VERBS.containsMatchIn(t) || VERBS_NATIVE.containsMatchIn(t)) return true
        if (text.trim().endsWith("?") || QUESTION.containsMatchIn(t) || QUESTION_NATIVE.containsMatchIn(t)) return true
        return t.split(" ").size >= 3 && !isFiller(t)
    }

    private fun sameSentence(a: String, b: String): Boolean {
        if (a.isEmpty() || b.isEmpty()) return false
        if (a == b) return true
        val mine = b.split(" ").filter { it.length > 1 }
        if (mine.isEmpty()) return false
        val hit = mine.count { a.contains(it) }
        return hit >= 2 || (mine.size == 1 && hit == 1)
    }

    /** What the sentence was, and what may be done with it. */
    sealed class Verdict(val reason: String) {
        class Wake(val command: String?, reason: String) : Verdict(reason)
        class Command(val text: String, reason: String) : Verdict(reason)
        class Answer(val yes: Boolean, reason: String) : Verdict(reason)
        class Ignore(reason: String) : Verdict(reason)
    }

    /**
     * The one decision.
     *
     * The name first — it is the only thing that may open a conversation — then an answer to a
     * question Nick is actually holding, then, only inside an open window, a sentence that looks
     * like an instruction. Everything else is ignored, with the reason recorded.
     */
    fun judge(
        heard: String,
        pending: Boolean = false,
        windowOpen: Boolean = false,
        pressed: Boolean = false,
        ownAck: List<String> = emptyList(),
        wake: String = NickPrefs.DEFAULT_WAKE_WORD,
    ): Verdict {
        val raw = heard.trim()
        val t = normalize(raw)
        if (t.isEmpty()) return Verdict.Ignore("nothing heard")
        if (t.length > 1200) return Verdict.Ignore("too long to be a command")
        for (ack in ownAck) {
            if (sameSentence(t, normalize(ack))) return Verdict.Ignore("my own acknowledgement")
        }

        val (front, rest) = wakeAtFront(t, wake)
        if (front) {
            if (rest.isEmpty()) return Verdict.Wake(null, "the name, alone")
            if (isFiller(rest)) return Verdict.Wake(null, "the name, then a filler word")
            return Verdict.Wake(rest, "the name, then the request")
        }

        if (pressed) return Verdict.Command(raw, "the microphone was pressed")

        if (pending) {
            if (YES.matches(t)) return Verdict.Answer(true, "yes to the open question")
            if (NO.matches(t)) return Verdict.Answer(false, "no to the open question")
        }

        if (isFiller(t)) return Verdict.Ignore("agreement or greeting, not a request")
        if (!windowOpen) return Verdict.Ignore("no wake word")
        // The wake word or the finger already opened this window: anything the person
        // said into it is the request, even a single word ("next", "YouTube") or a long
        // natural sentence the verb list does not know. Only room chatter stays out.
        if (CHATTER.containsMatchIn(t)) return Verdict.Ignore("not addressed to Nick")
        return Verdict.Command(raw, "a request inside the conversation window")
    }
}

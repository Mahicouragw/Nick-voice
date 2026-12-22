package com.nickvoice.agent

import java.util.Locale

data class AppChoice(val label: String, val packageName: String)
data class OpenRequest(val appName: String, val profile: Boolean)
enum class MediaAction { PLAY, PAUSE, TOGGLE, NEXT, PREVIOUS, SEEK_FORWARD, SEEK_BACKWARD }
data class MediaRequest(val action: MediaAction, val seconds: Int = 0)
enum class SearchSite { WEB, YOUTUBE }
data class SearchRequest(val query: String, val site: SearchSite)
sealed interface AppMatch {
    data class Found(val app: AppChoice) : AppMatch
    data class Ambiguous(val choices: List<AppChoice>) : AppMatch
    data object Missing : AppMatch
}
object CommandRouter {
    private val wake = Regex("^(?:hey\\s+)?nick\\s+voice[ ,:]*|^హే\\s*నిక్[ ,:]*", RegexOption.IGNORE_CASE)
    private val open = Regex("^(?:please\\s+)?(?:open|launch|తెరువు)\\s+(.+)$", RegexOption.IGNORE_CASE)
    private val profile = Regex("\\s+(?:and\\s+)?(?:then\\s+)?(?:go\\s+to|open|show)\\s+(?:my\\s+|the\\s+)?profile\\s*[.!?]*$", RegexOption.IGNORE_CASE)
    /** Small explicit phrase set; never interpret arbitrary app content as a command. */
    fun media(text: String): MediaRequest? {
        val phrase = text.trim().lowercase(Locale.ROOT).trimEnd('.', '!', '?').replace(Regex("\\s+"), " ")
        val simple = when (phrase) {
            "play", "play music", "resume", "resume music", "ప్లే", "ప్లే చేయి", "ప్లే చేయండి", "పాట ప్లే చేయి", "play chey", "play cheyyi" -> MediaAction.PLAY
            "pause", "pause music", "పాజ్", "పాజ్ చేయి", "పాజ్ చేయండి", "pause chey", "pause cheyyi" -> MediaAction.PAUSE
            "toggle", "play pause", "toggle playback", "ప్లే పాజ్", "play pause chey" -> MediaAction.TOGGLE
            "next", "next song", "skip song", "తర్వాత పాట", "నెక్స్ట్", "next paata" -> MediaAction.NEXT
            "previous", "previous song", "previous track", "మునుపటి పాట", "వెనుక పాట", "previous paata" -> MediaAction.PREVIOUS
            else -> null
        }
        if (simple != null) return MediaRequest(simple)
        val seek = Regex("^(?:seek |skip )?(forward|backward|back|ముందుకు|వెనక్కి|munduku|venakki)(?: (\\d{1,3})\\s*(?:seconds?|secs?|s|సెకన్లు|సెకండ్లు))?$").matchEntire(phrase)
            ?: Regex("^(?:seek |skip )?(\\d{1,3})\\s*(?:seconds?|secs?|s|సెకన్లు|సెకండ్లు) (forward|backward|back|ముందుకు|వెనక్కి|munduku|venakki)$").matchEntire(phrase)?.let { m ->
                val seconds = m.groupValues[1].toIntOrNull() ?: return null
                if (seconds !in 1..600) return null
                return MediaRequest(if (m.groupValues[2] in setOf("forward", "ముందుకు", "munduku")) MediaAction.SEEK_FORWARD else MediaAction.SEEK_BACKWARD, seconds)
            }
        if (seek != null) {
            val seconds = seek.groupValues[2].takeIf { it.isNotEmpty() }?.toIntOrNull() ?: 15
            if (seconds !in 1..600) return null
            return MediaRequest(if (seek.groupValues[1] in setOf("forward", "ముందుకు", "munduku")) MediaAction.SEEK_FORWARD else MediaAction.SEEK_BACKWARD, seconds)
        }
        return null
    }
    fun search(text: String): SearchRequest? {
        val input = text.trim().trimEnd('.', '!', '?')
        val youtube = Regex("^(?:search youtube for|youtube lo search chey)\\s+(.+)$", RegexOption.IGNORE_CASE).matchEntire(input)
        if (input.equals("search for", true) || input.equals("search chey", true) || input.equals("search youtube for", true)) return null
        val general = Regex("^(?:search for|search chey|search|వెతుకు)\\s+(.+)$", RegexOption.IGNORE_CASE).matchEntire(input)
        val raw = youtube?.groupValues?.get(1) ?: general?.groupValues?.get(1) ?: return null
        val suffix = Regex("\\s+(?:on|in) youtube$", RegexOption.IGNORE_CASE)
        val onYoutube = youtube != null || suffix.containsMatchIn(raw)
        val query = raw.replace(suffix, "").trim()
        if (query.isBlank() || query.length > 200 || query.any { it.isISOControl() }) return null
        return SearchRequest(query, if (onYoutube) SearchSite.YOUTUBE else SearchSite.WEB)
    }
    fun wakeCommand(text: String, pushToTalk: Boolean): String? {
        val input = text.trim()
        val match = wake.find(input)
        return if (match != null) input.substring(match.range.last + 1).trim().takeIf { it.isNotEmpty() }
        else input.takeIf { pushToTalk && it.isNotEmpty() }
    }
    fun parse(text: String): OpenRequest? {
        val raw = open.matchEntire(text.trim())?.groupValues?.get(1)?.trim() ?: return null
        val tail = profile.find(raw)
        val name = (if (tail == null) raw else raw.substring(0, tail.range.first)).trim().trimEnd('.', '!', '?')
        if (name.isBlank() || name.length > 100) return null
        return OpenRequest(name, tail != null)
    }
    fun appName(text: String): String? = parse(text)?.appName
    private fun normalized(value: String) = value.lowercase(Locale.ROOT).filter { it.isLetterOrDigit() }
    private val aliases = mapOf("insta" to "com.instagram.android", "instagram" to "com.instagram.android", "facebook" to "com.facebook.katana", "fb" to "com.facebook.katana", "youtube" to "com.google.android.youtube")
    fun match(name: String, apps: List<AppChoice>): AppMatch {
        val query = normalized(name)
        if (query.isBlank()) return AppMatch.Missing
        val unique = apps.distinctBy { it.packageName }
        val exact = unique.filter { normalized(it.label) == query }
        if (exact.size == 1) return AppMatch.Found(exact.single())
        if (exact.size > 1) return AppMatch.Ambiguous(exact)
        aliases[query]?.let { pkg -> unique.firstOrNull { it.packageName == pkg }?.let { return AppMatch.Found(it) } }
        val ranked = unique.mapNotNull { app ->
            val label = normalized(app.label)
            val max = maxOf(label.length, query.length)
            if (max == 0 || max > 100) null else app to (1.0 - distance(query, label).toDouble() / max)
        }.filter { it.second >= 0.80 }.sortedByDescending { it.second }
        if (ranked.isEmpty()) return AppMatch.Missing
        val close = ranked.takeWhile { ranked.first().second - it.second < 0.10 }
        return if (close.size == 1) AppMatch.Found(close.single().first) else AppMatch.Ambiguous(close.map { it.first })
    }
    private fun distance(a: String, b: String): Int {
        var prev = IntArray(b.length + 1) { it }
        for (i in a.indices) {
            val row = IntArray(b.length + 1); row[0] = i + 1
            for (j in b.indices) row[j + 1] = minOf(row[j] + 1, prev[j + 1] + 1, prev[j] + if (a[i] == b[j]) 0 else 1)
            prev = row
        }
        return prev[b.length]
    }
}
class SafePolicy(private val allowedPackages: Set<String>) : Policy {
    override fun validate(plan: Plan): String? {
        if (plan.steps.any { when (it) {
                is ToolCall.OpenApp -> it.packageName !in allowedPackages
                is ToolCall.OpenProfile -> it.packageName !in allowedPackages
                is ToolCall.Search -> it.request.query.isBlank() || it.request.query.length > 200 || it.request.query.any { c -> c.isISOControl() }
                is ToolCall.Media -> if (it.request.action in setOf(MediaAction.SEEK_FORWARD, MediaAction.SEEK_BACKWARD)) it.request.seconds !in 1..600 else it.request.seconds != 0
                else -> true
            } }) return "Action is not permitted."
        return null
    }
    override fun requiresConfirmation(step: ToolCall) = step !is ToolCall.OpenApp && step !is ToolCall.OpenProfile && step !is ToolCall.Media && step !is ToolCall.Search
}

package com.nick.bridge

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import java.util.Locale

/**
 * "Open Navneet" — but which one?
 *
 * Two failures lived here. A name that was not a package was handed to the Play Store, so
 * "open Swiggy" could end on a store page for an app that was installed all along. And when
 * two apps shared a name, the first one found was opened — the wrong app, silently, which is
 * worse than any error message.
 *
 * The phone has the truth: the launcher list. So the spoken name is matched against the
 * *labels actually on this device*, and there are exactly three outcomes: one app, several
 * apps (a question), or none (an honest sentence). There is no fourth outcome where the app
 * opened is a guess.
 *
 * The matching order is the same one the server uses — see `shared/appmatch.ts`, which is the
 * tested copy of this logic: the label as written, the label without case or punctuation, a
 * prefix, a word inside it, the sound of it, then the tail of the package name.
 */
object Apps {

    data class App(val pkg: String, val label: String)

    sealed class Found {
        data class One(val app: App, val score: Int) : Found()
        data class Many(val apps: List<App>) : Found()
        object None : Found()
    }

    /** Every app the person can see in their launcher. Cheap enough to ask per request. */
    fun installed(ctx: Context): List<App> = runCatching {
        val pm = ctx.packageManager
        val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        pm.queryIntentActivities(intent, 0)
            .mapNotNull { info ->
                val pkg = info.activityInfo?.packageName ?: return@mapNotNull null
                runCatching {
                    App(pkg, pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString())
                }.getOrNull()
            }
            .distinctBy { it.pkg }
            .sortedBy { it.label.lowercase(Locale.ROOT) }
    }.getOrDefault(emptyList())

    /** Lowercase, no punctuation, no filler — the form two names are compared in. */
    fun plain(name: String): String = name.lowercase(Locale.ROOT)
        .replace(Regex("[.,'\"’“”!?()\\[\\]{}<>|/\\\\_-]+"), " ")
        .replace(Regex("\\b(the|app|application|please|open|launch|start|ki|ko|chey|kholo|khol)\\b"), " ")
        .replace(Regex("\\s+"), " ")
        .trim()

    /**
     * The consonant skeleton, so "watsap", "whatsapp" and "vhatsapp" are one word.
     *
     * Indian-English recognition folds exactly these pairs — v/w, b/p, d/t, th/t — and drops
     * final vowels. Stripping vowels on top of that is what makes a near-miss still match.
     */
    fun soundKey(name: String): String {
        val t = plain(name)
            .replace("ph", "f")
            .replace("th", "t")
            .replace("sh", "s")
            .replace("ch", "c")
            .replace(Regex("ck|q"), "k")
            .replace("x", "ks")
            .replace(Regex("z"), "s")
            // v and w are one sound in Indian English, and so are b and p
            .replace(Regex("[vw]"), "w")
            .replace(Regex("[pb]"), "b")
            .replace(Regex("[dt]"), "t")
            .replace(Regex("[gj]"), "k")
            .replace(Regex("(.)\\1+"), "$1")
        val letters = t.replace(Regex("[^a-z0-9]"), "")
        if (letters.isEmpty()) return ""
        val skeleton = letters[0] + letters.substring(1).replace(Regex("[aeiou]"), "")
        return skeleton.take(8)
    }

    private fun edits(a: String, b: String): Int {
        val dp = Array(a.length + 1) { IntArray(b.length + 1) }
        for (i in 0..a.length) dp[i][0] = i
        for (j in 0..b.length) dp[0][j] = j
        for (i in 1..a.length) for (j in 1..b.length) {
            dp[i][j] = minOf(
                dp[i - 1][j] + 1,
                dp[i][j - 1] + 1,
                dp[i - 1][j - 1] + if (a[i - 1] == b[j - 1]) 0 else 1,
            )
        }
        return dp[a.length][b.length]
    }

    /** 0 means "not this app". Higher is better. */
    fun score(spoken: String, app: App): Int {
        val said = plain(spoken)
        if (said.isEmpty()) return 0
        val names = listOf(app.label, app.pkg, app.pkg.substringAfterLast('.')).map { plain(it) }.filter { it.isNotEmpty() }
        var best = 0
        for (name in names) {
            best = maxOf(
                best,
                when {
                    name == said -> 100
                    name.startsWith(said) || said.startsWith(name) -> 82
                    name.contains(said) -> 68
                    said.contains(name) && name.length >= 4 -> 64
                    else -> 0
                },
            )
        }
        if (best > 0) return best

        val key = soundKey(spoken)
        if (key.length >= 3) {
            for (name in names) {
                val k = soundKey(name)
                if (k.isEmpty()) continue
                if (k == key) return 72
                if (k.startsWith(key) || key.startsWith(k)) return 58
                if (kotlin.math.abs(k.length - key.length) <= 2 && edits(k, key) <= 1) return 54
            }
        }
        return 0
    }

    /** One, several, or none — never a guess. */
    fun resolve(ctx: Context, spoken: String): Found {
        val scored = installed(ctx)
            .map { it to score(spoken, it) }
            .filter { it.second > 0 }
            .sortedWith(compareByDescending<Pair<App, Int>> { it.second }.thenBy { it.first.label.lowercase(Locale.ROOT) })
        if (scored.isEmpty()) return Found.None
        val first = scored[0]
        val rival = scored.getOrNull(1)
        if (rival != null && rival.second >= first.second - 6) {
            return Found.Many(scored.filter { it.second >= first.second - 6 }.take(3).map { it.first })
        }
        if (first.second < 48) return Found.None
        return Found.One(first.first, first.second)
    }

    /** The question, in the words a person can answer. */
    fun whichOne(spoken: String, apps: List<App>): String {
        val names = apps.joinToString(", ") { it.label }
        val heard = spoken.trim().ifEmpty { "that" }
        return "“$heard” — ${apps.size} apps match: $names. Which one?"
    }

    /** The name under the icon, never the identifier. */
    fun labelOf(ctx: Context, pkg: String): String = runCatching {
        val pm = ctx.packageManager
        pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString().ifBlank { pkg.substringAfterLast('.') }
    }.getOrElse { pkg.substringAfterLast('.').replaceFirstChar { it.uppercase() } }

    /** Launch an app, and tell the truth about whether it opened. */
    fun launch(ctx: Context, app: App): Pair<Boolean, String> = runCatching {
        val intent = ctx.packageManager.getLaunchIntentForPackage(app.pkg)
            ?: return false to "${app.label} has no launcher"
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        ctx.startActivity(intent)
        true to "opened ${app.label}"
    }.getOrElse { false to "${app.label} did not open" }
}

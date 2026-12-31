package com.nick.bridge

import android.content.Context

/**
 * The only thing this app remembers: where its server is.
 *
 * Everything else — the agent, the recipes, the keys, the settings, the
 * approval rules — lives on the server and is updated there. That is the whole
 * point of a thin client: a bad setting is a deploy, not a reinstall.
 */
object NickPrefs {
    private const val FILE = "nick"
    private const val KEY_URL = "bridge_url"

    /** The wake word out of the box; the person can change it in Settings. */
    const val DEFAULT_WAKE_WORD = "nivaro"
    private const val KEY_WAKE_WORD = "wake_word"

    /** Lowercase, no punctuation, one space between words. Blank means the default. */
    fun cleanWakeWord(raw: String?): String {
        val clean = (raw ?: "")
            .lowercase()
            .replace(Regex("[.,!?;:\\\"'’“”()\\[\\]{}<>|/\\\\_*#\\-–—]+"), " ")
            .replace(Regex("\\s+"), " ")
            .trim()
        return clean.ifEmpty { DEFAULT_WAKE_WORD }.take(60)
    }

    /** The configured wake word, normalized for matching. */
    fun wakeWord(ctx: Context): String =
        cleanWakeWord(ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).getString(KEY_WAKE_WORD, null))

    /** The wake word as a person reads it ("Hey Jarvis", "Nivaro"). */
    fun wakeDisplay(ctx: Context): String =
        wakeWord(ctx).split(" ").joinToString(" ") { part ->
            if (part.isEmpty()) part else part.replaceFirstChar { it.titlecase() }
        }

    fun setWakeWord(ctx: Context, raw: String) {
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit()
            .putString(KEY_WAKE_WORD, cleanWakeWord(raw)).apply()
    }

    /**
     * What this device should connect to.
     *
     * A build can carry the server in its own config (`-PserverUrl=…`), which is
     * the pairing-free case: install, open, it is already connected. Anything
     * typed here overrides it, so one APK can still be pointed elsewhere.
     */
    fun url(ctx: Context): String? =
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).getString(KEY_URL, null)?.takeIf { it.isNotBlank() }
            ?: BuildConfig.DEFAULT_SERVER.takeIf { it.isNotBlank() }

    /**
     * Whether "Hey Nick" has to come first.
     *
     * On by default: a phone that acts on every sentence in the room is worse than
     * one that needs a word to wake. Off is for when the person is alone and would
     * rather just talk.
     */
    fun wakeRequired(ctx: Context): Boolean =
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).getBoolean("wake_required", true)

    fun setWakeRequired(ctx: Context, value: Boolean) {
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putBoolean("wake_required", value).apply()
    }

    /** The owner token baked in at build time, if any — never typed by a user. */
    fun token(): String? = BuildConfig.DEFAULT_TOKEN.takeIf { it.isNotBlank() }

    fun isBaked(): Boolean = BuildConfig.DEFAULT_SERVER.isNotBlank()

    /**
     * If the URL has no token, ask the server for one.
     *
     * This is the difference between "paste a URL" and "paste a URL and then
     * guess a 28-character secret": when the server is not owner-locked it will
     * hand the pairing token to anyone who asks, so the app can fill it in.
     */
    fun discoverToken(wsUrl: String): String? {
        val http = wsUrl.replaceFirst("wss://", "https://").replaceFirst("ws://", "http://")
            .substringBefore("/bridge")
            .trimEnd('/')
        return try {
            val client = okhttp3.OkHttpClient.Builder()
                .connectTimeout(8, java.util.concurrent.TimeUnit.SECONDS)
                .readTimeout(8, java.util.concurrent.TimeUnit.SECONDS)
                .build()
            val req = okhttp3.Request.Builder().url("$http/api/bridge/token").build()
            client.newCall(req).execute().use { res ->
                if (!res.isSuccessful) return null
                val body = res.body?.string() ?: return null
                Regex("\"token\"\\s*:\\s*\"([^\"]+)\"").find(body)?.groupValues?.get(1)
            }
        } catch (_: Exception) {
            null
        }
    }

    /** The URL to actually connect to: baked token, typed token, or discovered. */
    fun resolve(ctx: Context): String? {
        val base = url(ctx) ?: return null
        val withBaked = withToken(base)
        if (withBaked.contains("token=")) return withBaked
        val found = discoverToken(base) ?: return withBaked
        val sep = if (withBaked.contains("?")) "&" else "?"
        return withBaked + sep + "token=" + found
    }

    /** Add the owner token if the URL does not already carry one. */
    fun withToken(url: String): String {
        val t = token() ?: return url
        if (url.contains("token=")) return url
        val sep = if (url.contains("?")) "&" else "?"
        return url + sep + "token=" + t
    }

    fun setUrl(ctx: Context, url: String) {
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putString(KEY_URL, url.trim()).apply()
    }

    fun clear(ctx: Context) {
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().remove(KEY_URL).apply()
    }

    /** Accepts what people paste: a full ws:// URL, an https:// base, or a bare host. */
    fun normalise(raw: String): String {
        val t = raw.trim()
        return when {
            t.startsWith("ws://") || t.startsWith("wss://") -> t
            t.startsWith("https://") -> "wss://" + t.removePrefix("https://").trimEnd('/') + "/bridge"
            t.startsWith("http://") -> "ws://" + t.removePrefix("http://").trimEnd('/') + "/bridge"
            else -> "wss://" + t.trimEnd('/') + "/bridge"
        }
    }

    /**
     * Does the person want the microphone on?
     *
     * Kept here rather than derived from the service, because the service is exactly
     * what the phone keeps killing — the intention has to outlive it.
     */
    fun listening(ctx: Context): Boolean =
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).getBoolean("listening", false)

    fun setListening(ctx: Context, on: Boolean) {
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putBoolean("listening", on).apply()
    }

    /* ------------------------------------------------------------- the voice */

    /** the beep before a command is processed */
    fun beepStart(ctx: Context): Boolean =
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).getBoolean("beep_start", true)

    fun setBeepStart(ctx: Context, on: Boolean) {
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putBoolean("beep_start", on).apply()
    }

    /** the beep after an action has actually succeeded */
    fun beepDone(ctx: Context): Boolean =
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).getBoolean("beep_done", true)

    fun setBeepDone(ctx: Context, on: Boolean) {
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putBoolean("beep_done", on).apply()
    }

    /** 0..100, shared by both beeps */
    fun beepVolume(ctx: Context): Int =
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).getInt("beep_volume", 65).coerceIn(0, 100)

    fun setBeepVolume(ctx: Context, percent: Int) {
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putInt("beep_volume", percent.coerceIn(0, 100)).apply()
    }

    /**
     * How long a follow-up needs no wake word.
     *
     * There is no session, no command count and no hard stop: this is only the gap after
     * which the assistant asks to be called by name again, and the person decides how
     * long it is.
     */
    fun awakeMs(ctx: Context): Long =
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE)
            // 45s by default — the same number shared/limits.ts publishes for the phone.
            // Long enough for "open Instagram" then "tap Reels" without the name again,
            // short enough that a room talking to itself is not being transcribed.
            .getLong("awake_ms", 30_000L)
            .coerceIn(10_000L, 300_000L)

    /* ---------------------------------------------------------------- live mode */

    /**
     * Live mode: the conversation that does not need the wake word.
     *
     * Off by default, because a microphone that is open without being asked is the one thing
     * an assistant must never do. On, the screen is a room with Nick in it: every sentence is
     * a command, the answers come back out loud, and the buttons on the bar are the only
     * things that change that.
     */
    fun liveMode(ctx: Context): Boolean =
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).getBoolean("live_mode", false)

    fun setLiveMode(ctx: Context, on: Boolean) {
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putBoolean("live_mode", on).apply()
    }

    /**
     * Hands-free: the microphone stays in the conversation.
     *
     * On, live mode behaves like Gemini Live — it listens, answers, and listens again without
     * a press. Off, it behaves like a walkie-talkie: press the button, say one sentence, and
     * the microphone closes. Both are honest; this is which one the person asked for.
     */
    fun handsFree(ctx: Context): Boolean =
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).getBoolean("hands_free", true)

    fun setHandsFree(ctx: Context, on: Boolean) {
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putBoolean("hands_free", on).apply()
    }

    /**
     * The floating button, over other apps.
     *
     * The one control that works while a different app is in front and Nick's own screen is
     * closed — like Gemini's, which is the only reason a press-to-talk assistant is usable.
     */
    fun bubble(ctx: Context): Boolean =
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).getBoolean("bubble", false)

    fun setBubble(ctx: Context, on: Boolean) {
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putBoolean("bubble", on).apply()
    }

    /** Nick's own voice, muted. The ears stay on: muting is not the same as hanging up. */
    fun voiceMuted(ctx: Context): Boolean =
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).getBoolean("voice_muted", false)

    fun setVoiceMuted(ctx: Context, on: Boolean) {
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putBoolean("voice_muted", on).apply()
    }

    /**
     * Whether the name alone is answered out loud with "Yes?".
     *
     * Only the *name* — a full request gets the soft tink and then the answer, never an
     * acknowledgement spoken over the top of it. The person asked for both behaviours at
     * different times: "no talking at the start" for requests, and "it is not saying yes"
     * when they called and nothing happened. Both are true of this rule.
     */
    fun speakAck(ctx: Context): Boolean =
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).getBoolean("speak_ack", true)

    fun setSpeakAck(ctx: Context, on: Boolean) {
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putBoolean("speak_ack", on).apply()
    }

    /**
     * The microphone switched off from the Live controls.
     *
     * Distinct from [voiceMuted] on purpose, and the difference is the whole point of the two
     * buttons: muting Nick's voice must leave the ears open (or the person cannot talk to a
     * silent assistant at all), and muting the microphone must leave the voice working, so
     * Nick can still answer what he was already asked. A single "mute" that stopped both
     * would make either button a lie.
     */
    fun micMuted(ctx: Context): Boolean =
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).getBoolean("mic_muted", false)

    fun setMicMuted(ctx: Context, on: Boolean) {
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putBoolean("mic_muted", on).apply()
    }

    /** 70..130 % — how fast Nick talks. 95 is a person, not a radio. */
    fun speechRate(ctx: Context): Int =
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).getInt("speech_rate", 95).coerceIn(70, 130)

    fun setSpeechRate(ctx: Context, percent: Int) {
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putInt("speech_rate", percent.coerceIn(70, 130)).apply()
    }

    fun localEars(ctx: Context): Boolean =
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).getBoolean("local_ears", true)

    fun setLocalEars(ctx: Context, on: Boolean) {
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putBoolean("local_ears", on).apply()
    }

    fun setAwakeMs(ctx: Context, ms: Long) {
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit()
            .putLong("awake_ms", ms.coerceIn(10_000L, 300_000L)).apply()
    }
}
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
}
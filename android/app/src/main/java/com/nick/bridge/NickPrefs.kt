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

    /** The owner token baked in at build time, if any — never typed by a user. */
    fun token(): String? = BuildConfig.DEFAULT_TOKEN.takeIf { it.isNotBlank() }

    fun isBaked(): Boolean = BuildConfig.DEFAULT_SERVER.isNotBlank()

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
}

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

    fun url(ctx: Context): String? =
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).getString(KEY_URL, null)?.takeIf { it.isNotBlank() }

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

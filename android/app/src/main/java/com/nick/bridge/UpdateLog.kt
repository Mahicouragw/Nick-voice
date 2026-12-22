package com.nick.bridge

import android.content.Context
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Every step of an update, written down where a person can read it.
 *
 * The last round of this project was lost to silence: the panel said "handed to
 * the installer" and nothing opened, and there was no way to find out which of
 * the eight steps between download and install had died. Guessing is expensive;
 * a log is cheap.
 */
object UpdateLog {

    private const val FILE = "update-log.txt"
    private const val MAX_BYTES = 32 * 1024
    private val lock = Any()
    private val stamp = SimpleDateFormat("HH:mm:ss", Locale.US)

    fun add(ctx: Context, line: String) {
        synchronized(lock) {
            try {
                val file = File(ctx.filesDir, FILE)
                if (file.exists() && file.length() > MAX_BYTES) file.delete()
                file.appendText("\n${stamp.format(Date())}  $line")
            } catch (_: Exception) {
                // a log that throws is worse than no log
            }
        }
    }

    fun tail(ctx: Context, maxChars: Int = 4000): String = synchronized(lock) {
        try {
            val file = File(ctx.filesDir, FILE)
            if (!file.exists()) return ""
            val text = file.readText()
            if (text.length <= maxChars) text else "…" + text.takeLast(maxChars)
        } catch (_: Exception) {
            ""
        }
    }

    fun clear(ctx: Context) {
        synchronized(lock) {
            runCatching { File(ctx.filesDir, FILE).delete() }
        }
    }
}

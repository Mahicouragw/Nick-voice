package com.nick.bridge

import android.app.Application
import android.os.Process
import java.io.File
import java.io.PrintWriter
import java.io.StringWriter

/**
 * The process, and what to do when it dies.
 *
 * Fixing the three known crashes is the job of the files that had them. This
 * exists for the fourth one, the one nobody has found yet: an uncaught exception
 * used to become "Nick Bridge has stopped" — a dialog that tells the person
 * holding the phone exactly nothing. Now it writes the trace down, leaves
 * quietly, and the next open of Settings shows what happened in plain words.
 */
class NickApp : Application() {

    override fun onCreate() {
        super.onCreate()

        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            runCatching { crashFile(this).writeText(describe(thread, error)) }
            runCatching { NickLink.note("crashed: ${error.message ?: error.javaClass.simpleName}") }
            // no system dialog: kill our own process instead of letting the
            // framework paint "has stopped" over whatever the user was doing
            val killed = runCatching {
                Process.killProcess(Process.myPid())
                true
            }.getOrDefault(false)
            if (!killed) previous?.uncaughtException(thread, error)
        }

        // an update APK that is already installed, or older than what is on the
        // device, is dead weight in the cache
        runCatching { Updater.cleanupStale(this) }

        // The floating button is meant to be there when the phone comes back, not only until
        // the next swipe. If the person switched it on and Android still allows the overlay,
        // it is put back without asking.
        runCatching {
            if (NickPrefs.bubble(this) && BubbleService.canShow(this)) BubbleService.show(this)
        }
    }

    private fun describe(thread: Thread, error: Throwable): String {
        val stack = StringWriter()
        error.printStackTrace(PrintWriter(stack))
        return "when: ${System.currentTimeMillis()}\nthread: ${thread.name}\n\n$stack"
    }

    companion object {
        private fun crashFile(app: Application) = File(app.filesDir, "last-crash.txt")

        fun lastCrash(app: Application): String? =
            runCatching { crashFile(app).takeIf { it.exists() }?.readText() }.getOrNull()

        fun clearCrash(app: Application) {
            runCatching { crashFile(app).delete() }
        }
    }
}

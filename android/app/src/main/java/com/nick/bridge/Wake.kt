package com.nick.bridge

import android.content.Context
import android.util.Log

/**
 * The wake word, in numbers and in a transcript.
 *
 * Every report of "it says Listening and then does not answer" was impossible to settle,
 * because the app had a state name but no *history*: the notification showed a word, and the
 * word could be stale, so both sides were guessing. This is the history.
 *
 * It records the seven moments that matter, with the milliseconds between them:
 *
 *  1. the microphone opened (and whether it opened at all);
 *  2. audio frames started arriving, and how many since;
 *  3. the engine heard something;
 *  4. the wake word fired — **the only event that may open a conversation**;
 *  5. the acknowledgement was asked for, and how long it took to start;
 *  6. command capture started, and the transcript arrived;
 *  7. the transition back to waiting.
 *
 * It is a fixed-size ring and a handful of counters: no audio, no transcript of the room,
 * nothing that leaves the phone. `adb logcat -s NickWake` shows the same lines for anyone
 * with the cable, and Settings → Diagnostics prints them without one.
 */
object Wake {

    const val TAG = "NickWake"

    data class Mark(val at: Long, val what: String)

    private const val KEEP = 60
    private val ring = ArrayDeque<Mark>(KEEP)

    /** frames handed to the engine since the current capture started */
    @Volatile var frames = 0L
        private set
    /** wake words heard since the app started */
    @Volatile var detections = 0
        private set
    /** the last time the wake word fired */
    @Volatile var lastDetectAt = 0L
        private set
    /** microphone open → first audio frame, in ms; -1 until it happens */
    @Volatile var firstFrameMs = -1L
        private set
    /** detection → acknowledgement handed to the speech engine, in ms */
    @Volatile var ackMs = -1L
        private set
    /** why the last capture ended, in words a person can act on */
    @Volatile var lastError = "none"
        private set

    private var captureStartedAt = 0L
    private var detectedAt = 0L

    fun log(what: String) {
        synchronized(ring) {
            if (ring.size >= KEEP) ring.removeFirst()
            ring.addLast(Mark(System.currentTimeMillis(), what))
        }
        // also to logcat: the cable is the only witness that does not depend on the app
        runCatching { Log.i(TAG, what) }
    }

    /** The microphone is being opened. */
    fun opening(source: String) {
        frames = 0
        firstFrameMs = -1
        captureStartedAt = System.currentTimeMillis()
        log("opening the microphone ($source)")
    }

    /** Audio is actually arriving — the difference between a service and a listener. */
    fun frame() {
        frames += 1
        if (frames == 1L && captureStartedAt > 0) {
            firstFrameMs = System.currentTimeMillis() - captureStartedAt
            log("first audio frame after ${firstFrameMs}ms")
        }
    }

    /** The engine produced words, whether or not they were the wake word. */
    fun heard(text: String) {
        log("engine heard: \"${text.take(50)}\"")
    }

    /** The wake word fired. The only place the conversation may open. */
    fun detected(word: String) {
        detections += 1
        lastDetectAt = System.currentTimeMillis()
        detectedAt = lastDetectAt
        log("WAKE WORD: \"${word.take(40)}\" (detection #$detections)")
    }

    /** The acknowledgement is on its way to the speech engine. */
    fun acknowledging(text: String) {
        if (detectedAt > 0) ackMs = System.currentTimeMillis() - detectedAt
        log("acknowledging: \"${text.take(40)}\" after ${ackMs}ms")
    }

    fun capturing() = log("capturing the command")

    fun transcript(text: String) = log("command: \"${text.take(80)}\"")

    fun failed(why: String) {
        lastError = why.take(120)
        log("failure: ${why.take(120)}")
    }

    fun paused(reason: String = "engine paused") = log("listening paused ($reason)")

    /** The last [n] marks, oldest first, each with its clock time. */
    fun recent(n: Int = 12): List<String> = synchronized(ring) {
        ring.takeLast(n).map { m ->
            val seconds = (m.at / 1000) % 86_400
            "%02d:%02d:%02d  %s".format(seconds / 3600, (seconds / 60) % 60, seconds % 60, m.what)
        }
    }

    /** One line for the diagnostics panel: the numbers, not the mood. */
    fun summary(): String =
        "wake: detections $detections · frames $frames · first frame ${if (firstFrameMs < 0) "—" else "${firstFrameMs}ms"}" +
            " · ack ${if (ackMs < 0) "—" else "${ackMs}ms"} · last error $lastError"

    /** Is the microphone demonstrably hearing? Used by the notification and the panel. */
    fun alive(): Boolean = frames > 0

    fun reset() {
        frames = 0
        firstFrameMs = -1
        ackMs = -1
        detectedAt = 0
    }
}

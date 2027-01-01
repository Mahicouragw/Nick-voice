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

    /**
     * The ten moments of one conversation, named.
     *
     * When a command is lost, the question is always *which* step dropped it, and the answer was
     * never recoverable because the app recorded moods ("listening") instead of events. Every
     * stage below is stamped with the milliseconds since the phrase was heard, so a single line
     * of the trace says where the pipeline stopped.
     */
    enum class Stage(val label: String) {
        WAKE("exact wake detected"),
        ACK_START("acknowledgment started"),
        ACK_DONE("acknowledgment finished"),
        CAPTURE_START("command capture started"),
        FIRST_FRAME("first command audio"),
        CAPTURE_END("command capture finished"),
        RECOGNITION("command recognised"),
        INTERPRET("command interpreted"),
        ACTION_START("action started"),
        ACTION_DONE("action finished"),
        RESULT("result confirmed"),
        INTERRUPTION("microphone interrupted"),
        FAILURE("stage failed"),
    }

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
    /** audio batches the engine refused as "not the name" */
    @Volatile var rejections = 0
        private set
    /** the last reason a batch was refused */
    @Volatile var lastReject = "none"
        private set
    /** when the last audio batch arrived — the proof the microphone is alive *now* */
    @Volatile var lastFrameAt = 0L
        private set
    /** how many times the capture loop had to reopen the microphone */
    @Volatile var restarts = 0
        private set
    /** the last time the input was interrupted, and why */
    @Volatile var lastInterruption = "none"
        private set

    private var lastRejectLoggedAt = 0L

    private var captureStartedAt = 0L
    private var detectedAt = 0L

    /** where each stage of the current conversation happened, in ms since the wake */
    private val stages = java.util.EnumMap<Stage, Long>(Stage::class.java)

    /** the last stage that failed, and why — the answer to "where did it stop?" */
    @Volatile var lastFailure = "none"
        private set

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
        // nothing has arrived from *this* opening yet, so nothing may claim to be listening
        lastFrameAt = 0
        captureStartedAt = System.currentTimeMillis()
        log("opening the microphone ($source)")
    }

    /** Audio is actually arriving — the difference between a service and a listener. */
    fun frame() {
        frames += 1
        lastFrameAt = System.currentTimeMillis()
        if (frames == 1L && captureStartedAt > 0) {
            firstFrameMs = lastFrameAt - captureStartedAt
            log("first audio frame after ${firstFrameMs}ms")
        }
    }

    /** The name was heard and accepted. */
    fun accepted(why: String) = log("accepted: $why")

    /**
     * One stage of the conversation, stamped against the moment the phrase was heard.
     *
     * `Wake.stage(Stage.CAPTURE_START, "after ack")` prints `+1204ms  command capture started —
     * after ack`. Cheap (a map write and one log line per stage, never per audio frame) and it
     * is the only thing that makes "where was the command lost" answerable from the phone.
     */
    fun stage(stage: Stage, detail: String = "") {
        val base = if (detectedAt > 0) detectedAt else System.currentTimeMillis()
        val at = System.currentTimeMillis()
        synchronized(stages) {
            if (stage == Stage.WAKE) stages.clear()
            stages[stage] = at
        }
        val plus = if (detectedAt > 0) "+${at - base}ms" else "+0ms"
        log("$plus  ${stage.label}${if (detail.isBlank()) "" else " — ${detail.take(70)}"}")
    }

    /** A stage that failed, with the reason. Every failure is an event of its own. */
    fun stageFailed(stage: Stage, why: String) {
        lastFailure = "${stage.label}: ${why.take(80)}"
        stage(Stage.FAILURE, "${stage.label} — ${why.take(80)}")
    }

    /** The whole conversation so far, as one line: which stages ran, and how long each took. */
    fun timeline(): String {
        val base: Long
        val entries: List<Pair<Stage, Long>>
        synchronized(stages) {
            base = detectedAt
            entries = stages.entries.map { it.key to it.value }
        }
        if (entries.isEmpty()) return "none this conversation"
        return entries.joinToString(" → ") { (stage, at) ->
            if (base <= 0L) stage.label else "${stage.label} +${at - base}ms"
        }
    }

    /**
     * Something was heard and refused.
     *
     * Counted every time, logged at most once a second or when the reason changes: an engine
     * listening to a room produces a rejection for every cough, and a log line per cough is how
     * a diagnostics screen becomes unreadable and a phone spends its battery writing strings.
     */
    fun rejected(why: String) {
        rejections += 1
        val changed = why != lastReject
        lastReject = why
        val now = System.currentTimeMillis()
        if (changed || now - lastRejectLoggedAt > 1_000) {
            lastRejectLoggedAt = now
            log("rejected: $why")
        }
    }

    /** A capture that had to be reopened, with the reason. */
    fun interrupted(why: String) {
        restarts += 1
        lastInterruption = why.take(120)
        log("microphone interrupted: ${why.take(120)} — reopening")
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

    /** The microphone opened and is delivering audio: an old open error is no longer current. */
    fun working() {
        if (lastError != "none") {
            lastError = "none"
            log("microphone is working again")
        }
    }

    fun paused(reason: String = "engine paused") = log("listening paused ($reason)")

    /** The last [n] marks, oldest first, each with its clock time. */
    fun recent(n: Int = 12): List<String> = synchronized(ring) {
        ring.takeLast(n).map { m ->
            val seconds = (m.at / 1000) % 86_400
            "%02d:%02d:%02d  %s".format(seconds / 3600, (seconds / 60) % 60, seconds % 60, m.what)
        }
    }

    /**
     * One line for the diagnostics panel: the numbers, not the mood.
     *
     * `frames` is audio batches (200 ms each), `age` is how long ago the last batch arrived —
     * the two together are the only honest answer to "is the microphone alive right now".
     */
    fun summary(): String {
        val age = if (lastFrameAt == 0L) "never" else "${(System.currentTimeMillis() - lastFrameAt) / 1000}s ago"
        val audioSeconds = frames * 0.2
        return "wake: detections $detections · rejected $rejections · frames $frames (${"%.0f".format(audioSeconds)}s audio)" +
            " · last frame $age · ack ${if (ackMs < 0) "—" else "${ackMs}ms"} · restarts $restarts" +
            (if (lastInterruption == "none") "" else " (last: $lastInterruption)") +
            " · last ${when {
                lastFailure != "none" -> lastFailure
                lastError == "none" -> lastReject
                else -> lastError
            }}"
    }

    /**
     * Is the microphone demonstrably hearing *now*?
     *
     * A batch arrives every 200 ms, so three seconds of silence is not a quiet room — it is a
     * microphone that has been taken away. The notification and the panel both ask this before
     * they are allowed to say "Listening".
     */
    fun alive(): Boolean = lastFrameAt > 0 && System.currentTimeMillis() - lastFrameAt < 3_000

    /**
     * Milliseconds since audio last arrived, counted from the microphone opening if none has.
     *
     * [alive] answers "is it hearing now"; this answers "for how long has it not", which is what
     * a recovery needs: a microphone that was opened and never delivered is as dead as one that
     * stopped, and it is the case the old watchdog could not see at all.
     */
    fun silentFor(): Long {
        val base = if (lastFrameAt > 0) lastFrameAt else captureStartedAt
        if (base == 0L) return 0
        return System.currentTimeMillis() - base
    }

    fun reset() {
        synchronized(stages) { stages.clear() }
        lastFailure = "none"
        frames = 0
        firstFrameMs = -1
        ackMs = -1
        detectedAt = 0
        lastFrameAt = 0
    }
}

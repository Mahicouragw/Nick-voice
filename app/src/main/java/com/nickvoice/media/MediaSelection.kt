package com.nickvoice.media

import com.nickvoice.agent.MediaAction
import java.util.Locale

/** A playing session is preferred only for commands that naturally act on current playback. */
object MediaSelection {
    fun automaticIndex(playing: List<Boolean>, action: MediaAction): Int? {
        if (playing.size == 1) return 0
        if (playing.isEmpty() || action == MediaAction.PLAY || action == MediaAction.TOGGLE) return null
        val active = playing.indices.filter { playing[it] }
        return active.singleOrNull()
    }
    fun spokenIndex(input: String, labels: List<String>): Int? {
        val normalized = input.lowercase(Locale.ROOT).trim().removePrefix("choose ").removePrefix("select ").trim().trimEnd('.', '!', '?')
        val number = when (normalized) {
            "one", "first", "1", "మొదటి", "ఒకటి" -> 1
            "two", "second", "2", "రెండు" -> 2
            "three", "third", "3", "మూడు" -> 3
            else -> normalized.toIntOrNull()
        }
        if (number != null) return (number - 1).takeIf { it in labels.indices }
        val matches = labels.indices.filter { labels[it].equals(normalized, ignoreCase = true) }
        return matches.singleOrNull()
    }
}

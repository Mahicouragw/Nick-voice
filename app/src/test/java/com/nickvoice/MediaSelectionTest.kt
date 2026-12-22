package com.nickvoice

import com.nickvoice.agent.MediaAction
import com.nickvoice.media.MediaSelection
import org.junit.Assert.*
import org.junit.Test

class MediaSelectionTest {
    @Test fun choosesOnlyWhenIntentIsClear() {
        assertNull(MediaSelection.automaticIndex(emptyList(), MediaAction.PAUSE))
        assertEquals(0, MediaSelection.automaticIndex(listOf(false), MediaAction.PLAY))
        assertEquals(1, MediaSelection.automaticIndex(listOf(false, true, false), MediaAction.PAUSE))
        assertNull(MediaSelection.automaticIndex(listOf(true, true), MediaAction.PAUSE))
        assertNull(MediaSelection.automaticIndex(listOf(false, false), MediaAction.NEXT))
        assertNull(MediaSelection.automaticIndex(listOf(true, false), MediaAction.PLAY))
        assertNull(MediaSelection.automaticIndex(listOf(true, false), MediaAction.TOGGLE))
    }
    @Test fun spokenSelectionRejectsAmbiguity() {
        val labels = listOf("YouTube", "Spotify", "Spotify")
        assertEquals(0, MediaSelection.spokenIndex("one", labels))
        assertEquals(1, MediaSelection.spokenIndex("రెండు", labels))
        assertEquals(0, MediaSelection.spokenIndex("choose YouTube", labels))
        assertNull(MediaSelection.spokenIndex("Spotify", labels))
        assertNull(MediaSelection.spokenIndex("4", labels))
        assertNull(MediaSelection.spokenIndex("delete", labels))
    }
}

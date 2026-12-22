package com.nickvoice

import com.nickvoice.screen.ScreenTextPolicy
import org.junit.Assert.*
import org.junit.Test

class ScreenTextPolicyTest {
    @Test fun frameBoundsAndStride() {
        assertTrue(ScreenTextPolicy.frameAllowed(1080, 1920, 4320, 4))
        assertTrue(ScreenTextPolicy.frameAllowed(100, 100, 416, 4))
        assertFalse(ScreenTextPolicy.frameAllowed(0, 100, 400, 4))
        assertFalse(ScreenTextPolicy.frameAllowed(101, 100, 400, 4))
        assertFalse(ScreenTextPolicy.frameAllowed(100, 100, 401, 4))
        assertFalse(ScreenTextPolicy.frameAllowed(100, 100, 400, 0))
        assertFalse(ScreenTextPolicy.frameAllowed(4000, 4000, 16000, 4))
    }
    @Test fun staleTextAndSizeAreBounded() {
        assertFalse(ScreenTextPolicy.recent(0, 5000))
        assertFalse(ScreenTextPolicy.recent(100, 99))
        assertTrue(ScreenTextPolicy.recent(100, 10_100))
        assertFalse(ScreenTextPolicy.recent(100, 10_101))
        assertEquals(800, ScreenTextPolicy.boundedText("x".repeat(1000)).length)
        assertEquals("hi", ScreenTextPolicy.boundedText(" hi "))
    }
}

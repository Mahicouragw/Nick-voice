package com.nickvoice

import com.nickvoice.update.UpdateSecurity
import org.junit.Assert.*
import org.junit.Test

class PreviewUpdateUrlTest {
    @Test fun signedApkUrlRequiresExactRepositoryAndPath() {
        assertTrue(UpdateSecurity.validPreviewApkUrl("https://github.com/Mahicouragw/Nick-voice/releases/download/debug-123-1/nick-voice-debug.apk"))
        listOf("http://github.com/Mahicouragw/Nick-voice/releases/download/debug-123-1/nick-voice-debug.apk",
            "https://github.com.evil.test/Mahicouragw/Nick-voice/releases/download/debug-123-1/nick-voice-debug.apk",
            "https://attacker@github.com/Mahicouragw/Nick-voice/releases/download/debug-123-1/nick-voice-debug.apk",
            "https://github.com:444/Mahicouragw/Nick-voice/releases/download/debug-123-1/nick-voice-debug.apk",
            "https://github.com/Mahicouragw/Other/releases/download/debug-123-1/nick-voice-debug.apk",
            "https://github.com/Mahicouragw/Nick-voice/releases/download/debug-123-1/nick-voice-debug.apk?x=y").forEach {
            assertFalse(it, UpdateSecurity.validPreviewApkUrl(it))
        }
    }
    @Test fun redirectsRequireExactHttpsCdnHost() {
        assertTrue(UpdateSecurity.validPreviewRedirect("https://objects.githubusercontent.com/asset?temporary=1"))
        assertTrue(UpdateSecurity.validPreviewRedirect("https://release-assets.githubusercontent.com/asset"))
        listOf("https://objects.githubusercontent.com.evil.test/x", "https://github.com/x", "http://objects.githubusercontent.com/x",
            "https://user@objects.githubusercontent.com/x", "https://objects.githubusercontent.com:444/x", "https://objects.githubusercontent.com/x#fragment")
            .forEach { assertFalse(it, UpdateSecurity.validPreviewRedirect(it)) }
    }
}

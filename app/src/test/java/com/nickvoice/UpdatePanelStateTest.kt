package com.nickvoice

import com.nickvoice.update.*
import org.junit.Assert.*
import org.junit.Test

class UpdatePanelStateTest {
    @Test fun expandsForOfferAndCanToggle() {
        assertFalse(UpdatePanelState.expanded(true, UpdatePanelEvent.TOGGLE))
        assertTrue(UpdatePanelState.expanded(false, UpdatePanelEvent.TOGGLE))
        assertTrue(UpdatePanelState.expanded(false, UpdatePanelEvent.OFFER_AVAILABLE))
    }
    @Test fun statesNeverPresentUnverifiedApkAsVerified() {
        assertEquals("Not checked", UpdatePanelState.summary(UpdateState.Idle))
        assertEquals("Checking", UpdatePanelState.summary(UpdateState.Checking))
        assertEquals("Metadata verified; APK not downloaded", UpdatePanelState.summary(UpdateState.Available("2", "notes")))
        assertEquals("Downloading; verification pending", UpdatePanelState.summary(UpdateState.Downloading(50)))
        assertEquals("APK checksum and certificate match checked", UpdatePanelState.summary(UpdateState.Ready))
        assertEquals("Verified; install permission needed", UpdatePanelState.summary(UpdateState.PermissionRequired))
        assertEquals("Installer opened; installation not confirmed", UpdatePanelState.summary(UpdateState.InstallerOpened))
        assertEquals("Update unavailable", UpdatePanelState.summary(UpdateState.Error("failed")))
    }
}

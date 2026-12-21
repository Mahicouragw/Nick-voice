package com.nickvoice

import com.nickvoice.agent.*
import org.junit.Assert.*
import org.junit.Test

class MediaCommandTest {
    @Test fun recognizesSimpleCommandsAcrossLanguages() {
        assertEquals(MediaRequest(MediaAction.PLAY), CommandRouter.media("Play music"))
        assertEquals(MediaRequest(MediaAction.PAUSE), CommandRouter.media("పాజ్ చేయి"))
        assertEquals(MediaRequest(MediaAction.TOGGLE), CommandRouter.media("play pause chey"))
        assertEquals(MediaRequest(MediaAction.NEXT), CommandRouter.media("తర్వాత పాట"))
        assertEquals(MediaRequest(MediaAction.PREVIOUS), CommandRouter.media("previous paata"))
        assertEquals(MediaRequest(MediaAction.PLAY), CommandRouter.media("play chey"))
    }
    @Test fun seeksAreBoundedAndUnambiguous() {
        assertEquals(MediaRequest(MediaAction.SEEK_FORWARD, 15), CommandRouter.media("seek forward 15s"))
        assertEquals(MediaRequest(MediaAction.SEEK_FORWARD, 15), CommandRouter.media("forward"))
        assertEquals(MediaRequest(MediaAction.SEEK_BACKWARD, 30), CommandRouter.media("30 seconds backward"))
        assertEquals(MediaRequest(MediaAction.SEEK_FORWARD, 20), CommandRouter.media("ముందుకు 20 సెకన్లు"))
        assertEquals(MediaRequest(MediaAction.SEEK_BACKWARD, 10), CommandRouter.media("venakki 10 seconds"))
        assertNull(CommandRouter.media("seek forward 999 seconds"))
        assertNull(CommandRouter.media("seek backward 0 seconds"))
        assertNull(CommandRouter.media("open music and send money"))
    }
    @Test fun policyOnlyAllowsValidMediaArguments() {
        val policy = SafePolicy(emptySet())
        val seek = ToolCall.Media(MediaRequest(MediaAction.SEEK_FORWARD, 15))
        assertNull(policy.validate(Plan(listOf(seek), 1.0)))
        assertFalse(policy.requiresConfirmation(seek))
        assertNotNull(policy.validate(Plan(listOf(ToolCall.Media(MediaRequest(MediaAction.SEEK_FORWARD, 999))), 1.0)))
        assertNotNull(policy.validate(Plan(listOf(ToolCall.Media(MediaRequest(MediaAction.PLAY, 2))), 1.0)))
    }
}

package com.nickvoice

import com.nickvoice.agent.*
import org.junit.Assert.*
import org.junit.Test

class CommandRouterTest {
    @Test fun wakeAndPushToTalkGate() {
        assertNull(CommandRouter.wakeCommand("open Instagram", false))
        assertEquals("open Instagram", CommandRouter.wakeCommand("Nick Voice, open Instagram", false))
        assertEquals("open Instagram", CommandRouter.wakeCommand("హే నిక్ open Instagram", false))
        assertEquals("open Instagram", CommandRouter.wakeCommand("open Instagram", true))
        assertNull(CommandRouter.wakeCommand("Nick Voice", false))
    }
    @Test fun parseMultistepWithoutTreatingItAsAppName() {
        assertEquals(OpenRequest("Instagram", true), CommandRouter.parse("open Instagram and go to my profile"))
        assertEquals(OpenRequest("Facebook", false), CommandRouter.parse("launch Facebook"))
        assertNull(CommandRouter.parse("delete everything"))
        assertNull(CommandRouter.parse("open "))
    }
    @Test fun matchExactAliasesTyposAndAmbiguity() {
        val apps = listOf(AppChoice("Instagram", "com.instagram.android"), AppChoice("Facebook", "com.facebook.katana"))
        assertEquals(apps[0], (CommandRouter.match("insta", apps) as AppMatch.Found).app)
        assertEquals(apps[0], (CommandRouter.match("instgram", apps) as AppMatch.Found).app)
        assertTrue(CommandRouter.match("unknown", apps) is AppMatch.Missing)
        val ambiguous = listOf(AppChoice("Maps", "a"), AppChoice("Maps", "b"))
        assertTrue(CommandRouter.match("maps", ambiguous) is AppMatch.Ambiguous)
    }
    @Test fun policyAllowsOnlyScopedSafeActions() {
        val policy = SafePolicy(setOf("com.example"))
        assertNull(policy.validate(Plan(listOf(ToolCall.OpenApp("com.example"), ToolCall.OpenProfile("com.example")), 1.0)))
        assertFalse(policy.requiresConfirmation(ToolCall.OpenApp("com.example")))
        assertFalse(policy.requiresConfirmation(ToolCall.OpenProfile("com.example")))
        assertNotNull(policy.validate(Plan(listOf(ToolCall.OpenProfile("other")), 1.0)))
        assertNotNull(policy.validate(Plan(listOf(ToolCall.Click("com.example", "x")), 1.0)))
        assertTrue(policy.requiresConfirmation(ToolCall.Click("com.example", "x")))
    }
}

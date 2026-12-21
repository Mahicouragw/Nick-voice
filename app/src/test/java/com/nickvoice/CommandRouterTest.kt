package com.nickvoice

import com.nickvoice.agent.CommandRouter
import com.nickvoice.agent.*
import org.junit.Assert.*
import org.junit.Test

class CommandRouterTest {
    @Test fun routesOnlyKnownGrammar() {
        assertEquals("Maps", CommandRouter.appName("Open Maps"))
        assertEquals("Maps", CommandRouter.appName("తెరువు Maps"))
        assertNull(CommandRouter.appName("delete everything"))
        assertNull(CommandRouter.appName("open "))
    }
    @Test fun policyRejectsUnapprovedAndAlwaysRequiresConsent() {
        val policy = SafePolicy(setOf("com.example"))
        assertNull(policy.validate(Plan(listOf(ToolCall.OpenApp("com.example")), 1.0)))
        assertNotNull(policy.validate(Plan(listOf(ToolCall.OpenApp("other")), 1.0)))
        assertNotNull(policy.validate(Plan(listOf(ToolCall.Click("com.example", "x")), 1.0)))
        assertTrue(policy.requiresConfirmation(ToolCall.OpenApp("com.example")))
    }
}

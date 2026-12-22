package com.nickvoice

import com.nickvoice.agent.*
import org.junit.Assert.*
import org.junit.Test

class SearchCommandTest {
    @Test fun searchRoutingPreservesQueryAndLimitsDestination() {
        assertEquals(SearchRequest("music & videos", SearchSite.WEB), CommandRouter.search("search for music & videos"))
        assertEquals(SearchRequest("cats", SearchSite.YOUTUBE), CommandRouter.search("search for cats on YouTube"))
        assertEquals(SearchRequest("తెలుగు పాటలు", SearchSite.YOUTUBE), CommandRouter.search("search youtube for తెలుగు పాటలు"))
        assertEquals(SearchRequest("వంటలు", SearchSite.WEB), CommandRouter.search("వెతుకు వంటలు"))
        assertEquals(SearchRequest("patalu", SearchSite.WEB), CommandRouter.search("search chey patalu"))
        assertNull(CommandRouter.search("search for "))
        assertNull(CommandRouter.search("search for " + "x".repeat(201)))
        assertNull(CommandRouter.search("open Instagram"))
    }
    @Test fun policyRejectsInvalidSearchArguments() {
        val policy = SafePolicy(emptySet())
        val call = ToolCall.Search(SearchRequest("cats", SearchSite.WEB))
        assertNull(policy.validate(Plan(listOf(call), 1.0)))
        assertFalse(policy.requiresConfirmation(call))
        assertNotNull(policy.validate(Plan(listOf(ToolCall.Search(SearchRequest("", SearchSite.WEB))), 1.0)))
        assertNotNull(policy.validate(Plan(listOf(ToolCall.Search(SearchRequest("secret\nnext", SearchSite.WEB))), 1.0)))
    }
}

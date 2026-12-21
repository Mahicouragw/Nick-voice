package com.nickvoice.agent

/** Deterministic, deliberately narrow grammar; unknown language/commands request clarification. */
object CommandRouter {
    private val open = Regex("^(?:open|launch|తెరువు)\\s+(.+)$", RegexOption.IGNORE_CASE)
    fun appName(text: String): String? = open.matchEntire(text.trim())?.groupValues?.get(1)?.trim()?.takeIf { it.isNotEmpty() && it.length <= 100 }
}
class SafePolicy(private val allowedPackages: Set<String>) : Policy {
    override fun validate(plan: Plan): String? {
        if (plan.steps.any { it !is ToolCall.OpenApp || it.packageName !in allowedPackages }) return "Action is not permitted."
        return null
    }
    // Even app launching asks for explicit confirmation in this initial implementation.
    override fun requiresConfirmation(step: ToolCall) = true
}

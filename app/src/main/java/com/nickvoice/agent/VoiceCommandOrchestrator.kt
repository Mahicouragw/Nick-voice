package com.nickvoice.agent

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

// Planner output is untrusted. Bind a versioned JSON schema to these types at the adapter boundary;
// reject unknown keys, invalid lengths, unsupported actions and more than MAX_STEPS before execution.
sealed interface ToolCall {
    data class Media(val request: MediaRequest) : ToolCall
    data class Search(val request: SearchRequest) : ToolCall
    data class OpenApp(val packageName: String) : ToolCall
    data class OpenProfile(val packageName: String) : ToolCall
    data class Click(val packageName: String, val viewId: String) : ToolCall
    data class Scroll(val packageName: String, val viewId: String) : ToolCall
    data class Type(val packageName: String, val viewId: String, val text: String) : ToolCall
    data class EditText(val packageName: String, val viewId: String, val text: String) : ToolCall
    data class ReadScreen(val packageName: String) : ToolCall
    data class Share(val mimeType: String, val userSelectedUri: String) : ToolCall
    data class RunWorkflow(val workflowId: String) : ToolCall
}
data class Plan(val steps: List<ToolCall>, val confidence: Double, val clarification: String? = null)
sealed interface ToolResult {
    // Accepted means the platform accepted an action, not that the user's goal completed.
    data class Accepted(val detail: String) : ToolResult
    data class Failed(val reason: String) : ToolResult
    data class NeedsUser(val reason: String) : ToolResult
}
interface Planner { suspend fun plan(finalTranscript: String, locale: String): Plan }
interface Policy {
    // Must reject unsupported packages, actions, arguments and data, and resolve nested workflows.
    fun validate(plan: Plan): String?
    // A step-specific, fresh user consent is mandatory for risky actions; model cannot approve.
    fun requiresConfirmation(step: ToolCall): Boolean
}
interface ConsentGate { suspend fun confirm(step: ToolCall): Boolean }
interface ToolExecutor { suspend fun execute(step: ToolCall): ToolResult }
interface Feedback { fun clarification(message: String); fun step(index: Int, result: ToolResult); fun done(message: String) }

class VoiceCommandOrchestrator(
    private val planner: Planner, private val policy: Policy, private val consent: ConsentGate,
    private val executor: ToolExecutor, private val feedback: Feedback
) {
    private val singleTask = Mutex()
    // The caller owns the coroutine Job. Stop cancels that Job and stops audio/TTS separately.
    suspend fun runFinalCommand(text: String, locale: String) = singleTask.withLock {
        if (text.isBlank() || text.length > 4000) { feedback.clarification("Please provide a shorter command."); return@withLock }
        try {
            val plan = planner.plan(text, locale)
            if (!plan.confidence.isFinite() || plan.confidence !in 0.0..1.0 || plan.confidence < 0.75 || plan.clarification != null) {
                feedback.clarification(plan.clarification ?: "What would you like me to do?"); return@withLock
            }
            if (plan.steps.isEmpty() || plan.steps.size > 12) { feedback.done("Invalid plan; no action taken."); return@withLock }
            policy.validate(plan)?.let { feedback.done(it); return@withLock }
            var finalDetail = "Actions submitted. Check the result in the target app."
            for ((index, step) in plan.steps.withIndex()) {
                currentCoroutineContext().ensureActive()
                if (policy.requiresConfirmation(step) && !consent.confirm(step)) {
                    feedback.done("Stopped before the requested action."); return@withLock
                }
                currentCoroutineContext().ensureActive()
                val result = executor.execute(step)
                feedback.step(index, result)
                if (result is ToolResult.Accepted) finalDetail = result.detail
                if (result !is ToolResult.Accepted) {
                    val reason = when (result) { is ToolResult.Failed -> result.reason; is ToolResult.NeedsUser -> result.reason; else -> "Action not verified." }
                    feedback.done(reason); return@withLock
                }
            }
            feedback.done(finalDetail)
        } catch (e: CancellationException) {
            feedback.done("Stopped. An action already sent may still have completed.")
            throw e
        }
    }
}

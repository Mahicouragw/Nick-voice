package com.nickvoice.accessibility

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.os.Bundle
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import com.nickvoice.agent.ToolCall
import com.nickvoice.agent.ToolExecutor
import com.nickvoice.agent.ToolResult
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

// Wire the live service instance to the foreground controller with lifecycle-safe binding.
class NickAccessibilityService : AccessibilityService() {
    companion object {
        private val state = MutableStateFlow<NickAccessibilityService?>(null)
        val connected: StateFlow<NickAccessibilityService?> = state
    }
    override fun onServiceConnected() { super.onServiceConnected(); state.value = this }
    override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit
    override fun onInterrupt() = Unit
    override fun onUnbind(intent: Intent?): Boolean {
        if (state.value === this) state.value = null
        return super.onUnbind(intent)
    }
    override fun onDestroy() { if (state.value === this) state.value = null; super.onDestroy() }
}

/** Invoke on the main thread. This intentionally implements only a narrow, visible subset. */
class AccessibilityActionExecutor(private val service: NickAccessibilityService) : ToolExecutor {
    override suspend fun execute(step: ToolCall): ToolResult {
      return try {
        when (step) {
            is ToolCall.OpenApp -> {
                val launch = service.packageManager.getLaunchIntentForPackage(step.packageName)
                    ?: return ToolResult.NeedsUser("App unavailable or not visible to Nick Voice.")
                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                service.startActivity(launch)
                ToolResult.Accepted("Launch requested; verify the app opened.")
            }
            is ToolCall.Click -> act(step.packageName, step.viewId, AccessibilityNodeInfo.ACTION_CLICK, null)
            is ToolCall.Scroll -> act(step.packageName, step.viewId, AccessibilityNodeInfo.ACTION_SCROLL_FORWARD, null)
            is ToolCall.Type -> edit(step.packageName, step.viewId, step.text)
            is ToolCall.EditText -> edit(step.packageName, step.viewId, step.text)
            else -> ToolResult.NeedsUser("This tool requires a separate, consented implementation.")
        }
    } catch (_: SecurityException) { ToolResult.NeedsUser("Permission denied.") }
      catch (_: IllegalStateException) { ToolResult.Failed("The screen is no longer available.") }
    }

    private fun edit(pkg: String, id: String, text: String): ToolResult {
        if (text.length > 4000) return ToolResult.Failed("Text is too long.")
        val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) }
        return act(pkg, id, AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    }

    private fun act(pkg: String, id: String, action: Int, args: Bundle?): ToolResult {
        if (id.isBlank() || !id.startsWith("$pkg:id/")) return ToolResult.Failed("Invalid target ID.")
        val root = service.rootInActiveWindow ?: return ToolResult.NeedsUser("No accessible active window.")
        try {
            if (root.packageName?.toString() != pkg) return ToolResult.NeedsUser("The active app changed.")
            val nodes = root.findAccessibilityNodeInfosByViewId(id)
            try {
                val candidates = nodes.filter { it.isVisibleToUser && it.isEnabled && !it.isPassword && it.packageName?.toString() == pkg }
                if (candidates.size != 1) return ToolResult.NeedsUser("Target missing or ambiguous; please choose it.")
                val node = candidates.single()
                if (action == AccessibilityNodeInfo.ACTION_SET_TEXT && !node.isEditable) return ToolResult.Failed("Target is not editable.")
                if (!node.refresh()) return ToolResult.NeedsUser("Screen changed; please try again.")
                // Recheck after refresh. Never move accessibility focus or auto-click system dialogs.
                if (!node.isVisibleToUser || !node.isEnabled || node.isPassword || node.packageName?.toString() != pkg)
                    return ToolResult.NeedsUser("Target changed.")
                return if (node.performAction(action, args)) ToolResult.Accepted("Action submitted; outcome not verified.")
                else ToolResult.Failed("Target rejected the action.")
            } finally { nodes.forEach { it.recycle() } }
        } finally { root.recycle() }
    }
}

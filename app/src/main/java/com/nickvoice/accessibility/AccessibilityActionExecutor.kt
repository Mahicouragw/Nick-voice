package com.nickvoice.accessibility

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityButtonController
import android.speech.tts.TextToSpeech
import java.util.Locale
import android.content.Intent
import android.os.Bundle
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import com.nickvoice.agent.MediaAction
import com.nickvoice.agent.ToolCall
import com.nickvoice.agent.ToolExecutor
import com.nickvoice.agent.ToolResult
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

// Wire the live service instance to the foreground controller with lifecycle-safe binding.
class NickAccessibilityService : AccessibilityService() {
    companion object {
        private val state = MutableStateFlow<NickAccessibilityService?>(null)
        val connected: StateFlow<NickAccessibilityService?> = state
    }
    private var reader: TextToSpeech? = null
    private var readerReady = false
    private val shortcut = object : AccessibilityButtonController.AccessibilityButtonCallback() {
        override fun onClicked(controller: AccessibilityButtonController) {
            val tts = reader
            if (tts == null || !readerReady) return
            if (tts.isSpeaking) { tts.stop(); return }
            val description = describeVisibleLabels()
            tts.language = Locale.getDefault()
            tts.speak(description, TextToSpeech.QUEUE_FLUSH, null, "nick_screen_summary")
        }
    }
    override fun onServiceConnected() {
        super.onServiceConnected()
        state.value = this
        reader = TextToSpeech(this) { readerReady = it == TextToSpeech.SUCCESS }
        accessibilityButtonController.registerAccessibilityButtonCallback(shortcut)
    }
    /** Called only when the user invokes the system accessibility shortcut. Nothing is retained. */
    private fun describeVisibleLabels(): String {
        val root = rootInActiveWindow ?: return "Screen information is unavailable."
        val pkg = root.packageName?.toString()
        if (pkg.isNullOrBlank() || pkg == packageName) { root.recycle(); return "Open another app and use the accessibility shortcut again." }
        val pending = java.util.ArrayDeque<AccessibilityNodeInfo>()
        val labels = linkedSetOf<String>()
        pending.add(root)
        var visited = 0
        var remaining = 800
        try {
            while (pending.isNotEmpty() && visited < 150 && remaining > 0) {
                val node = pending.removeFirst()
                try {
                    visited++
                    if (node.packageName?.toString() != pkg || !node.isVisibleToUser || node.isPassword || node.isEditable) continue
                    val label = (node.contentDescription ?: node.text)?.toString()?.trim()?.replace(Regex("\\s+"), " ")
                    if (!label.isNullOrBlank()) {
                        val safe = label.take(minOf(160, remaining))
                        if (labels.add(safe)) remaining -= safe.length
                    }
                    for (i in 0 until minOf(node.childCount, 150 - visited - pending.size)) {
                        node.getChild(i)?.let { pending.add(it) }
                    }
                } finally { node.recycle() }
            }
        } finally { while (pending.isNotEmpty()) pending.removeFirst().recycle() }
        return if (labels.isEmpty()) "No accessible screen labels found. Images and protected content may not be available."
        else "Visible screen labels: " + labels.joinToString(". ")
    }
    override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit
    override fun onInterrupt() { reader?.stop() }
    private fun closeReader() {
        accessibilityButtonController.unregisterAccessibilityButtonCallback(shortcut)
        readerReady = false
        reader?.stop(); reader?.shutdown(); reader = null
        if (state.value === this) state.value = null
    }
    override fun onUnbind(intent: Intent?): Boolean {
        closeReader()
        return super.onUnbind(intent)
    }
    override fun onDestroy() {
        closeReader()
        super.onDestroy()
    }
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
            is ToolCall.OpenProfile -> openProfile(step.packageName)
            is ToolCall.Click -> act(step.packageName, step.viewId, AccessibilityNodeInfo.ACTION_CLICK, null)
            is ToolCall.Scroll -> act(step.packageName, step.viewId, AccessibilityNodeInfo.ACTION_SCROLL_FORWARD, null)
            is ToolCall.Type -> edit(step.packageName, step.viewId, step.text)
            is ToolCall.EditText -> edit(step.packageName, step.viewId, step.text)
            else -> ToolResult.NeedsUser("This tool requires a separate, consented implementation.")
        }
    } catch (_: SecurityException) { ToolResult.NeedsUser("Permission denied.") }
      catch (_: IllegalStateException) { ToolResult.Failed("The screen is no longer available.") }
    }

    // Re-query the active window; never click another app or move TalkBack focus.
    private suspend fun openProfile(pkg: String): ToolResult {
        repeat(30) {
            val root = service.rootInActiveWindow
            if (root != null) {
                try {
                    if (root.packageName?.toString() == pkg) {
                        val nodes = root.findAccessibilityNodeInfosByText("profile")
                        try {
                            val labels = setOf("profile", "my profile", "your profile")
                            val matches = nodes.filter { n ->
                                n.packageName?.toString() == pkg && n.isVisibleToUser && n.isEnabled && !n.isPassword && n.isClickable &&
                                    (n.text?.toString()?.trim()?.lowercase() in labels || n.contentDescription?.toString()?.trim()?.lowercase() in labels)
                            }
                            if (matches.size > 1) return ToolResult.NeedsUser("Multiple profile controls found. Please open your profile manually.")
                            if (matches.size == 1) {
                                val node = matches.single()
                                if (!node.refresh() || !node.isVisibleToUser || !node.isEnabled || !node.isClickable || node.isPassword || node.packageName?.toString() != pkg ||
                                    (node.text?.toString()?.trim()?.lowercase() !in labels && node.contentDescription?.toString()?.trim()?.lowercase() !in labels))
                                    return ToolResult.NeedsUser("The screen changed. Please try again.")
                                return if (node.performAction(AccessibilityNodeInfo.ACTION_CLICK)) ToolResult.Accepted("Profile action submitted; check the screen.")
                                else ToolResult.NeedsUser("Could not open profile. Please select it manually.")
                            }
                        } finally { nodes.forEach { it.recycle() } }
                    }
                } finally { root.recycle() }
            }
            delay(300)
        }
        return ToolResult.NeedsUser("Profile control not found. Check that you are signed in, then open it manually.")
    }

    /** Fallback only for an identified session in the foreground; never send blind media keys. */
    fun mediaFallback(pkg: String, action: MediaAction): ToolResult {
        val label = when (action) {
            MediaAction.PLAY -> "play"
            MediaAction.PAUSE -> "pause"
            MediaAction.NEXT -> "next"
            MediaAction.PREVIOUS -> "previous"
            else -> return ToolResult.NeedsUser("This session does not support seeking.")
        }
        val root = service.rootInActiveWindow ?: return ToolResult.NeedsUser("Media app is not in the foreground.")
        try {
            if (root.packageName?.toString() != pkg) return ToolResult.NeedsUser("Open the media app to use its controls.")
            val nodes = root.findAccessibilityNodeInfosByText(label)
            try {
                fun valid(n: AccessibilityNodeInfo): Boolean = n.packageName?.toString() == pkg && n.isVisibleToUser && n.isEnabled && n.isClickable && !n.isPassword &&
                    (n.text?.toString()?.trim()?.equals(label, true) == true || n.contentDescription?.toString()?.trim()?.equals(label, true) == true)
                val matches = nodes.filter(::valid)
                if (matches.size != 1) return ToolResult.NeedsUser("A unique $label control was not found.")
                val node = matches.single()
                if (!node.refresh() || !valid(node)) return ToolResult.NeedsUser("The media screen changed.")
                return if (node.performAction(AccessibilityNodeInfo.ACTION_CLICK)) ToolResult.Accepted("Media action requested; verify playback.")
                else ToolResult.NeedsUser("The media control rejected the action.")
            } finally { nodes.forEach { it.recycle() } }
        } finally { root.recycle() }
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

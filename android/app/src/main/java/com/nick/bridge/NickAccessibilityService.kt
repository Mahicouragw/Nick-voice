package com.nick.bridge

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.graphics.Rect
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * The hands and the eyes (structure half).
 *
 * Every verb in the protocol lands in perform(). Anything this file doesn't
 * handle is a decode error, not a silent no-op — a phone that half-did something
 * is worse than one that refused.
 */
class NickAccessibilityService : AccessibilityService() {

    companion object {
        @Volatile var instance: NickAccessibilityService? = null
            private set
    }

    private val main = Handler(Looper.getMainLooper())
    private var lastEventRoute: String = "live"
    private var lastTitle: String = ""

    override fun onServiceConnected() {
        instance = this
        // Android keeps this service alive and restarts it after a reboot, so it
        // is the right host for the socket. If this device is already paired we
        // reconnect on our own — the user never has to open the app.
        NickLink.start(this)
    }

    override fun onDestroy() {
        instance = null
        NickLink.stop()
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        val pkg = event?.packageName?.toString() ?: return
        if (event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
            lastTitle = event.className?.toString()?.substringAfterLast('.') ?: pkg
        }
        lastEventRoute = "$pkg/$lastTitle"
    }

    override fun onInterrupt() = Unit

    fun snapshot(): JSONObject {
        val root = rootInActiveWindow
        val pkg = root?.packageName?.toString() ?: "unknown"
        return NodeSerializer.screen(pkg, lastTitle, "live", root)
    }

    /* ---------------------------------------------------------------- verbs */

    fun perform(action: JSONObject): Pair<Boolean, String> = try {
        when (val verb = action.getString("verb")) {
            "tap", "long_press", "select" -> {
                val node = resolve(action.optJSONObject("target"))
                if (node == null) false to "no control matched that target"
                else {
                    val ok = if (verb == "long_press") longPress(node) else tapNode(node)
                    ok to if (ok) "tapped \"${labelOf(node)}\"" else "tap was rejected by the system"
                }
            }
            "type" -> {
                val node = resolve(action.optJSONObject("target")) ?: focusedNode()
                val text = action.optString("text", "")
                if (node == null) false to "no focused text field"
                else setText(node, text) to "typed into \"${labelOf(node)}\""
            }
            "clear" -> {
                val node = resolve(action.optJSONObject("target")) ?: focusedNode()
                if (node == null) false to "no focused text field"
                else setText(node, "") to "cleared"
            }
            "key" -> {
                val code = when (action.optString("key")) {
                    "back" -> GLOBAL_ACTION_BACK
                    "home" -> GLOBAL_ACTION_HOME
                    "recents" -> GLOBAL_ACTION_RECENTS
                    else -> -1
                }
                if (code < 0) false to "unknown key" else performGlobalAction(code) to "pressed ${action.optString("key")}"
            }
            "swipe" -> {
                val f = action.getJSONObject("from")
                val t = action.getJSONObject("to")
                swipe(f.getInt("x").toFloat(), f.getInt("y").toFloat(), t.getInt("x").toFloat(), t.getInt("y").toFloat()) to "swiped"
            }
            "scroll" -> scroll(action.optString("direction", "down"))
            "open_app" -> openApp(action.getString("app"))
            "deep_link" -> deepLink(action.getString("url"))
            // A call is a commit action: the safety gate has already asked the
            // person. ACTION_CALL with permission, ACTION_DIAL without — either
            // way the number is on the screen and nothing is guessed.
            "call" -> dial(action.optString("number", action.optString("text", "")))
            "wait" -> {
                Thread.sleep(action.optLong("ms", 300).coerceIn(0, 3000))
                true to "waited"
            }
            // This used to answer "screen captured" without taking anything, which
            // made the agent believe it had seen a screen it had never seen.
            "screenshot", "look", "spotlight" ->
                if (ScreenCaptureService.isRunning()) true to "screen captured"
                else false to "screen share is off — Nick Bridge → Settings → Access → Screen share → Allow"
            else -> false to "unsupported verb on device: $verb"
        }
    } catch (e: Exception) {
        false to "device error: ${e.message}"
    }

    /* -------------------------------------------------------------- targets */

    private fun resolve(target: JSONObject?): AccessibilityNodeInfo? {
        if (target == null) return null
        val root = rootInActiveWindow ?: return null
        if (target.has("x") && target.has("y")) {
            return nodeAt(root, target.getInt("x"), target.getInt("y"))
        }
        val needle = target.optString("label", "").lowercase()
        if (needle.isEmpty()) return null
        val role = target.optString("role", "")
        val nth = target.optInt("nth", 0)
        val hits = ArrayList<AccessibilityNodeInfo>()
        collectByLabel(root, needle, role, hits, 220)
        // prefer something you can actually touch, the same rule the simulator uses
        val touchable = hits.filter { it.isClickable || it.isEditable || it.isCheckable }
        val pool = if (touchable.isNotEmpty()) touchable else hits
        return pool.getOrNull(nth)
    }

    private fun collectByLabel(n: AccessibilityNodeInfo, needle: String, role: String, out: MutableList<AccessibilityNodeInfo>, budget: Int) {
        if (out.size >= budget) return
        if (labelOf(n).lowercase().contains(needle) && (role.isEmpty() || n.className?.toString()?.contains(role, true) == true)) {
            out.add(n)
        }
        for (i in 0 until n.childCount) n.getChild(i)?.let { collectByLabel(it, needle, role, out, budget) }
    }

    private fun nodeAt(n: AccessibilityNodeInfo, x: Int, y: Int): AccessibilityNodeInfo? {
        val r = Rect().also { n.getBoundsInScreen(it) }
        if (r.contains(x, y) && (n.isClickable || n.isEditable)) return n
        for (i in 0 until n.childCount) nodeAt(n.getChild(i) ?: continue, x, y)?.let { return it }
        return null
    }

    private fun focusedNode(): AccessibilityNodeInfo? {
        val root = rootInActiveWindow ?: return null
        return root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
    }

    private fun labelOf(n: AccessibilityNodeInfo): String =
        (n.contentDescription ?: n.text)?.toString() ?: ""

    /* -------------------------------------------------------------- gestures */

    private fun tapNode(node: AccessibilityNodeInfo): Boolean {
        if (node.isClickable) {
            val parent = generateSequence(node) { it.parent }.firstOrNull { it.isClickable } ?: node
            if (parent.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return true
        }
        val r = Rect().also { node.getBoundsInScreen(it) }
        return swipe(r.exactCenterX(), r.exactCenterY(), r.exactCenterX(), r.exactCenterY(), 60)
    }

    private fun longPress(node: AccessibilityNodeInfo): Boolean {
        val r = Rect().also { node.getBoundsInScreen(it) }
        return swipe(r.exactCenterX(), r.exactCenterY(), r.exactCenterX(), r.exactCenterY(), 700)
    }

    private fun swipe(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long = 260): Boolean {
        val path = Path().apply {
            moveTo(x1, y1)
            lineTo(x2, y2)
        }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0, durationMs))
            .build()
        val latch = CountDownLatch(1)
        var ok = false
        main.post {
            ok = dispatchGesture(gesture, object : GestureResultCallback() {
                override fun onCompleted(d: GestureDescription?) { latch.countDown() }
                override fun onCancelled(d: GestureDescription?) { latch.countDown() }
            }, null)
            if (!ok) latch.countDown()
        }
        latch.await(3, TimeUnit.SECONDS)
        return ok
    }

    private fun scroll(direction: String): Pair<Boolean, String> {
        val root = rootInActiveWindow
        val forward = direction != "up" && direction != "left"
        val done = root?.performAction(
            if (forward) AccessibilityNodeInfo.ACTION_SCROLL_FORWARD else AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD,
        ) ?: false
        if (done) return true to "scrolled $direction"
        val (x1, y1, x2, y2) = if (forward) listOf(540f, 1600f, 540f, 700f) else listOf(540f, 800f, 540f, 1700f)
        return swipe(x1, y1, x2, y2, 300) to "swiped $direction"
    }

    private fun setText(node: AccessibilityNodeInfo, text: String): Boolean {
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        }
        if (node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) return true
        // some webviews only honour focus + paste
        node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
        return node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    }

    private fun openApp(pkg: String): Pair<Boolean, String> {
        val intent = packageManager.getLaunchIntentForPackage(pkg)
        if (intent == null) {
            // "com.spotify.music is not installed" is true and useless. The Play
            // Store page is one tap from here, and the model learns what to do.
            val store = android.content.Intent(
                android.content.Intent.ACTION_VIEW,
                android.net.Uri.parse("market://details?id=$pkg"),
            )
            store.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
            return try {
                startActivity(store)
                false to "$pkg is not installed — its Play Store page is open"
            } catch (e: Exception) {
                false to "$pkg is not installed"
            }
        }
        intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
        startActivity(intent)
        return true to "opened $pkg"
    }

    /**
     * Put a number in front of the person, and place the call only if Android has
     * already granted CALL_PHONE — asking for that permission mid-sentence is the
     * kind of interruption that makes an assistant feel like a form.
     */
    private fun dial(number: String): Pair<Boolean, String> {
        val digits = number.filter { it.isDigit() || it == '+' || it == '*' || it == '#' }
        if (digits.length < 3) return false to "no phone number in \"$number\""
        val uri = android.net.Uri.parse("tel:" + android.net.Uri.encode(digits))
        val canCall = checkSelfPermission(android.Manifest.permission.CALL_PHONE) ==
            android.content.pm.PackageManager.PERMISSION_GRANTED
        if (canCall) {
            val intent = android.content.Intent(android.content.Intent.ACTION_CALL, uri)
            intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
            return try {
                startActivity(intent)
                true to "calling $digits"
            } catch (e: Exception) {
                tryDial(uri, digits)
            }
        }
        return tryDial(uri, digits)
    }

    private fun tryDial(uri: android.net.Uri, digits: String): Pair<Boolean, String> {
        val intent = android.content.Intent(android.content.Intent.ACTION_DIAL, uri)
        intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
        return try {
            startActivity(intent)
            true to "dialler open with $digits — the green button is a tap away"
        } catch (e: Exception) {
            false to "no dialler on this phone"
        }
    }

    private fun deepLink(url: String): Pair<Boolean, String> {
        val intent = android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(url))
        intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
        return try {
            startActivity(intent)
            true to "deep link $url"
        } catch (e: Exception) {
            false to "no app handles $url"
        }
    }
}

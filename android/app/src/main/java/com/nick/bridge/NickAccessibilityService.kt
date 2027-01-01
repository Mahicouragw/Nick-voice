package com.nick.bridge

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Point
import android.graphics.PointF
import android.os.Build
import android.view.WindowManager
import android.graphics.Path
import android.graphics.Rect
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONObject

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
        // Passive observer only. This service used to nudge the microphone on every window
        // change; that reopened audio capture while other apps were playing and made
        // TalkBack and media sound wrong. The quiet AudioRecord loop survives app switches
        // on its own, so no re-arm is needed here.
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

    /**
     * Perform one verb, then report the result through [done] on the main thread.
     *
     * A gesture must be dispatched on the main thread and answers later on that same
     * thread, so the result is a callback. The old code waited with a latch on the main
     * thread, so the gesture could never run: every swipe and every scroll fallback froze
     * the phone for three seconds and then reported failure.
     */
    fun perform(action: JSONObject, done: (Pair<Boolean, String>) -> Unit) {
        try {
            when (val verb = action.getString("verb")) {
                "tap", "long_press", "select" -> {
                    val node = resolve(action.optJSONObject("target"))
                    if (node == null) done(false to "no control matched that target")
                    else if (verb == "long_press") longPress(node) { ok ->
                        done(ok to if (ok) "pressed \"${labelOf(node)}\"" else "the system did not accept the press")
                    } else tapNode(node) { ok ->
                        done(ok to if (ok) "tapped \"${labelOf(node)}\"" else "tap was rejected by the system")
                    }
                }
                "type" -> {
                    val text = action.optString("text", "")
                    val node = resolveForText(action.optJSONObject("target"))
                    if (node == null) done(false to "there is no text field on this screen to type into")
                    else {
                        val ok = setText(node, text) && took(node, text)
                        done(ok to if (ok) "typed \"${text.take(40)}\" into \"${labelOf(node)}\""
                        else "the field \"${labelOf(node)}\" did not take the text")
                    }
                }
                "clear" -> {
                    val node = resolveForText(action.optJSONObject("target"))
                    if (node == null) done(false to "there is no text field on this screen to clear")
                    else done(setText(node, "") to "cleared")
                }
                "key" -> {
                    val key = action.optString("key")
                    if (key == "enter") done(pressEnter())
                    else {
                        val code = when (key) {
                            "back" -> GLOBAL_ACTION_BACK
                            "home" -> GLOBAL_ACTION_HOME
                            "recents" -> GLOBAL_ACTION_RECENTS
                            else -> -1
                        }
                        if (code < 0) done(false to "unknown key")
                        else done(performGlobalAction(code) to "pressed $key")
                    }
                }
                "swipe" -> {
                    val (size, from, to) = points(action.getJSONObject("from"), action.getJSONObject("to"))
                    swipe(from.x, from.y, to.x, to.y) { ok ->
                        done(ok to if (ok) "swiped on $size" else "the screen did not move — this app may not accept a swipe here")
                    }
                }
                "scroll" -> scroll(action.optString("direction", "down"), action.optInt("amount", 0), done)
                "torch" -> done(torch(action.optBoolean("on", true)))
                "volume" -> done(volume(action.optString("direction", "up")))
                "media" -> done(media(action.optString("control", "toggle")))
                "global" -> done(global(action.optString("name", "")))
                "open_app" -> {
                    val asked = action.getString("app")
                    val r = openApp(asked)
                    // structured execution log: what was asked, whether it opened, and why not
                    Wake.log("open_app \"${asked.take(40)}\" → ${if (r.first) "ok" else "failed"}: ${r.second.take(70)}")
                    done(r)
                }
                // One verb for the whole Android intent vocabulary: an alarm, a timer, a
                // settings page, a calendar entry, a navigation request. Each of these used
                // to be a Kotlin change; now it is a recipe or a model step.
                "intent" -> done(runIntent(action))
                "deep_link" -> done(deepLink(action.getString("url")))
                // A call is a commit action: the safety gate has already asked the
                // person. ACTION_CALL with permission, ACTION_DIAL without — either
                // way the number is on the screen and nothing is guessed.
                "call" -> done(dial(action.optString("number", action.optString("text", ""))))
                // A wait must not sleep the main thread: the UI would freeze and the
                // screen would not refresh before the next snapshot.
                "wait" -> main.postDelayed({ done(true to "waited") }, action.optLong("ms", 300).coerceIn(0, 3000))
                // This used to answer "screen captured" without taking anything, which
                // made the agent believe it had seen a screen it had never seen.
                "screenshot", "look", "spotlight" ->
                    if (ScreenCaptureService.isRunning()) done(true to "screen captured")
                    else done(false to "screen share is off — Nick Bridge → Settings → Access → Screen share → Allow")
                else -> done(false to "unsupported verb on device: $verb")
            }
        } catch (e: Exception) {
            done(false to "device error: ${e.message}")
        }
    }

    /* -------------------------------------------------------------- targets */

    /** throttles the microphone nudge: window events arrive in bursts of five or ten */
    private var lastKick = 0L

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

    /**
     * The node under a point.
     *
     * Clickable first, because that is what a tap should land on — but if nothing
     * clickable covers the point, any visible node with a real label will do: tapping it
     * is still a tap at that point, and half the rows, labels and list items on Android
     * are not marked clickable at all, they simply react to a touch.
     */
    private fun nodeAt(n: AccessibilityNodeInfo, x: Int, y: Int): AccessibilityNodeInfo? {
        val r = Rect().also { n.getBoundsInScreen(it) }
        if (r.contains(x, y) && (n.isClickable || n.isEditable)) return n
        for (i in 0 until n.childCount) nodeAt(n.getChild(i) ?: continue, x, y)?.let { return it }
        if (r.contains(x, y) && n.isVisibleToUser && labelOf(n).isNotBlank() && r.width() > 0 && r.height() > 0) return n
        return null
    }

    /**
     * The field a sentence should go into.
     *
     * `resolve()` prefers something *clickable*, which is right for a tap and wrong for
     * typing: on a search screen the clickable node labelled "Search" is the button, so
     * "type lofi" wrote into a button that cannot hold text — the words vanished, and the
     * transcript looked as if Nick had typed nothing at all. The report was "it is always
     * looking for such a button and it is typing on such".
     *
     * Only editable nodes are candidates here, in this order:
     *  1. the field that already has focus (that is where a keyboard would go)
     *  2. a field whose label matches what was asked for
     *  3. the field nearest the point, when a point was given
     *  4. the only editable field on the screen
     */
    private fun resolveForText(target: JSONObject?): AccessibilityNodeInfo? {
        val root = rootInActiveWindow
        val focused = focusedNode()?.takeIf { it.isEditable }

        if (target == null) return focused ?: firstEditable(root)?.also { focus(it) }

        if (target.has("x") && target.has("y") && root != null) {
            val point = nodeAt(root, target.getInt("x"), target.getInt("y"))
            editableAround(point)?.let { return it.also { f -> focus(f) } }
        }

        val needle = target.optString("label", "").lowercase()
        if (needle.isNotBlank()) {
            val matches = ArrayList<AccessibilityNodeInfo>()
            if (root != null) collectEditable(root, needle, matches, 120)
            val best = matches.firstOrNull()
            if (best != null) return best.also { focus(it) }
            // a label that belongs to the row, not the input: climb, then look inside
            val row = resolve(target)
            editableAround(row)?.let { return it.also { f -> focus(f) } }
        }

        return focused ?: firstEditable(root)?.also { focus(it) }
    }

    private fun collectEditable(n: AccessibilityNodeInfo, needle: String, out: MutableList<AccessibilityNodeInfo>, budget: Int) {
        if (out.size >= budget) return
        if (n.isEditable && (labelOf(n).lowercase().contains(needle) || n.hintText?.toString()?.lowercase()?.contains(needle) == true)) {
            out.add(n)
        }
        for (i in 0 until n.childCount) n.getChild(i)?.let { collectEditable(it, needle, out, budget) }
    }

    private fun firstEditable(root: AccessibilityNodeInfo?): AccessibilityNodeInfo? {
        root ?: return null
        val all = ArrayList<AccessibilityNodeInfo>()
        collectEditables(root, all, 200)
        return bestEditable(all)
    }

    private fun collectEditables(n: AccessibilityNodeInfo, out: MutableList<AccessibilityNodeInfo>, budget: Int) {
        if (out.size >= budget) return
        if (n.isEditable && n.isVisibleToUser) out.add(n)
        for (i in 0 until n.childCount) n.getChild(i)?.let { collectEditables(it, out, budget) }
    }

    /**
     * Which field, when there are several.
     *
     * A messaging screen has a search box at the top and a composer at the bottom, and typing
     * the person's sentence into the search box is the reported "it is typing tinnava in such
     * such, but not where I want". The composer is the field the app itself calls a message
     * box, and it is the one nearest the bottom of the screen; a search field says so in its
     * label. Both signals, never the order the tree happens to be in.
     */
    private fun bestEditable(candidates: List<AccessibilityNodeInfo>): AccessibilityNodeInfo? {
        if (candidates.isEmpty()) return null
        if (candidates.size == 1) return candidates[0]
        val screenHeight = resources.displayMetrics.heightPixels.coerceAtLeast(1)
        val screenWidth = resources.displayMetrics.widthPixels.coerceAtLeast(1)
        fun score(n: AccessibilityNodeInfo): Double {
            val label = (labelOf(n) + " " + (n.hintText?.toString() ?: "")).lowercase()
            var score = 0.0
            if (Regex("message|reply|comment|caption|chat|type a message|send a message|what do you want|search")
                    .containsMatchIn(label)) score += 40
            if (Regex("message|reply|comment|chat").containsMatchIn(label)) score += 25
            val r = android.graphics.Rect().also { n.getBoundsInScreen(it) }
            // the composer sits at the bottom and spans the width
            score += (r.bottom.toDouble() / screenHeight) * 30
            score += (r.width().toDouble() / screenWidth) * 10
            return score
        }
        return candidates.maxByOrNull { score(it) }
    }

    /** the editable node itself, inside it, or up its ancestors — in that order */
    private fun editableAround(node: AccessibilityNodeInfo?): AccessibilityNodeInfo? {
        node ?: return null
        if (node.isEditable) return node
        firstEditable(node)?.let { return it }
        var parent = node.parent
        var depth = 0
        while (parent != null && depth < 4) {
            if (parent.isEditable) return parent
            depth++
            parent = parent.parent
        }
        return null
    }

    private fun focus(node: AccessibilityNodeInfo) {
        if (!node.isFocused) {
            runCatching { node.performAction(AccessibilityNodeInfo.ACTION_FOCUS) }
            runCatching { node.performAction(AccessibilityNodeInfo.ACTION_CLICK) }
        }
    }

    /**
     * Did the text actually land?
     *
     * Read once, immediately: `perform()` runs on the main thread (the accessibility API
     * requires it), so waiting here would be a freeze, not a check. A field that reports
     * nothing at all is not proof of failure — some webviews only publish their text later —
     * and the snapshot 250 ms later is what tells the truth either way.
     */
    private fun took(node: AccessibilityNodeInfo, text: String): Boolean {
        if (text.isEmpty()) return true
        val now = node.text?.toString().orEmpty()
        return now.contains(text) || now.isEmpty()
    }

    private fun focusedNode(): AccessibilityNodeInfo? {
        val root = rootInActiveWindow ?: return null
        return root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
    }

    /**
     * What a node is called.
     *
     * Both, not one: an icon button has a contentDescription and no text, a list row has
     * text and no contentDescription, and a button with an icon often has "Search" as
     * text and "Search button" as its description. Preferring one over the other meant
     * that half the screen was invisible to "tap Search".
     */
    private fun labelOf(n: AccessibilityNodeInfo): String {
        val description = n.contentDescription?.toString()?.trim().orEmpty()
        val text = n.text?.toString()?.trim().orEmpty()
        return when {
            description.isEmpty() -> text
            text.isEmpty() -> description
            description.equals(text, ignoreCase = true) -> description
            else -> "$description $text"
        }
    }

    /* -------------------------------------------------------------- gestures */

    private fun tapNode(node: AccessibilityNodeInfo, done: (Boolean) -> Unit) {
        if (node.isClickable) {
            val parent = generateSequence(node) { it.parent }.firstOrNull { it.isClickable } ?: node
            if (parent.performAction(AccessibilityNodeInfo.ACTION_CLICK)) {
                done(true)
                return
            }
        }
        val r = Rect().also { node.getBoundsInScreen(it) }
        swipe(r.exactCenterX(), r.exactCenterY(), r.exactCenterX(), r.exactCenterY(), 60, done)
    }

    private fun longPress(node: AccessibilityNodeInfo, done: (Boolean) -> Unit) {
        val r = Rect().also { node.getBoundsInScreen(it) }
        swipe(r.exactCenterX(), r.exactCenterY(), r.exactCenterX(), r.exactCenterY(), 700, done)
    }

    /**
     * The enter key the planner asks for after typing a search.
     *
     * The focused field is asked to perform its IME action. If it ignores that, the
     * screen's Search/Go button is tapped instead.
     */
    private fun pressEnter(): Pair<Boolean, String> {
        val root = rootInActiveWindow
        val field = focusedNode()?.takeIf { it.isEditable } ?: firstEditable(root)
        // the IME action is an AccessibilityAction, not a bare int constant: the plain
        // `ACTION_IME_ENTER` does not exist, which is why this file did not compile
        if (field != null && field.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)) {
            return true to "pressed enter"
        }
        if (root != null) {
            val search = ArrayList<AccessibilityNodeInfo>()
            collectByLabel(root, "search", "", search, 120)
            val go = ArrayList<AccessibilityNodeInfo>()
            collectByLabel(root, "go", "", go, 120)
            val button = search.firstOrNull { it.isClickable }
                ?: go.firstOrNull { it.isClickable && labelOf(it).trim().equals("go", ignoreCase = true) }
            if (button != null && button.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return true to "pressed enter"
        }
        return false to "this field has no enter key"
    }

    /**
     * Real screen size, not a guess.
     *
     * The old scroll gesture used 540,1600 → 540,700: the coordinates of one 1080×2340
     * phone. On a 720×1280 phone that stroke starts off-screen and the system cancels
     * it, so taps worked and swipes silently did nothing — every time, on every phone
     * that was not the one it was written on.
     */
    private fun screenSize(): Point {
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val bounds = getSystemService(WindowManager::class.java).currentWindowMetrics.bounds
                Point(bounds.width(), bounds.height())
            } else {
                val m = resources.displayMetrics
                Point(m.widthPixels, m.heightPixels)
            }
        } catch (e: Exception) {
            val m = resources.displayMetrics
            Point(m.widthPixels, m.heightPixels)
        }
    }

    /** A point may arrive in pixels or as a 0..1 fraction of the screen — both work. */
    private fun points(from: JSONObject, to: JSONObject): Triple<String, PointF, PointF> {
        val size = screenSize()
        fun one(obj: JSONObject): PointF {
            val rawX = obj.optDouble("x", size.x / 2.0)
            val rawY = obj.optDouble("y", size.y / 2.0)
            val fx = if (rawX <= 1.0) rawX * size.x else rawX
            val fy = if (rawY <= 1.0) rawY * size.y else rawY
            return PointF(clampX(fx.toFloat(), size), clampY(fy.toFloat(), size))
        }
        return Triple("${size.x}x${size.y}", one(from), one(to))
    }

    /** A stroke that starts or ends outside the display is cancelled, not clamped. */
    private fun clampX(v: Float, size: Point): Float = v.coerceIn(8f, size.x - 8f)
    private fun clampY(v: Float, size: Point): Float = v.coerceIn(8f, size.y - 8f)

    /** Dispatch on the main thread and answer when Android says it landed or was cancelled. */
    private fun swipe(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long = 260, done: (Boolean) -> Unit) {
        val path = Path().apply {
            moveTo(x1, y1)
            lineTo(x2, y2)
        }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0, durationMs))
            .build()
        val accepted = runCatching {
            dispatchGesture(gesture, object : GestureResultCallback() {
                override fun onCompleted(d: GestureDescription?) = done(true)
                override fun onCancelled(d: GestureDescription?) = done(false)
            }, null)
        }.getOrDefault(false)
        if (!accepted) done(false)
    }

    /**
     * Scrolling, in four directions, on any screen.
     *
     * Order: the app's own scroll action (instant, no finger needed), then a real
     * swipe computed from the display size. A failed gesture is reported as a failure —
     * "swiped down" when nothing moved is worse than an honest no, because the agent
     * then believes it has seen content it has never seen.
     */
    private fun scroll(direction: String, amount: Int, done: (Pair<Boolean, String>) -> Unit) {
        // A list's own scroll action only knows up and down. Using it for "left"/"right"
        // scrolled a vertical feed down when the person asked for the next page.
        if (direction == "up" || direction == "down") {
            findScrollable(rootInActiveWindow, 0)?.let { node ->
                val action = if (direction == "down") AccessibilityNodeInfo.ACTION_SCROLL_FORWARD else AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD
                if (node.performAction(action)) {
                    done(true to "scrolled $direction")
                    return
                }
            }
        }

        val size = screenSize()
        val vertical = direction == "up" || direction == "down"
        val span = if (vertical) size.y else size.x
        val distance = (if (amount > 0) amount.toFloat() else span * 0.62f).coerceIn(span * 0.15f, span * 0.85f)

        val (x1, y1, x2, y2) = when (direction) {
            // a finger moves up to reveal what is below
            "down" -> listOf(size.x / 2f, size.y * 0.74f, size.x / 2f, size.y * 0.74f - distance)
            "up" -> listOf(size.x / 2f, size.y * 0.26f, size.x / 2f, size.y * 0.26f + distance)
            "left" -> listOf(size.x * 0.82f, size.y / 2f, size.x * 0.82f - distance, size.y / 2f)
            else -> listOf(size.x * 0.18f, size.y / 2f, size.x * 0.18f + distance, size.y / 2f)
        }
        swipe(
            clampX(x1, size), clampY(y1, size),
            clampX(x2, size), clampY(y2, size),
            300,
        ) { ok ->
            if (ok) done(true to "scrolled $direction")
            else done(false to "nothing scrolled — there is nothing list-like here to move")
        }
    }

    /** The first node that can scroll, wherever it sits in the tree. */
    private fun findScrollable(n: AccessibilityNodeInfo?, depth: Int): AccessibilityNodeInfo? {
        if (n == null || depth > 24) return null
        if (n.isScrollable) return n
        for (i in 0 until n.childCount) findScrollable(n.getChild(i), depth + 1)?.let { return it }
        return null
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

    /**
     * Open an app by package *or by the name a person said*.
     *
     * A plan can arrive with either: the app map knows some packages, and the model usually
     * repeats the name it heard. The old version handed anything that was not an installed
     * package to the Play Store, so "open Swiggy" — installed, labelled "Swiggy" — could end
     * on a store page. And when two apps matched a name, the first was opened, silently.
     *
     * Now: the package if it is one, then the installed launcher list, and a question when the
     * name fits more than one app. Nothing is opened on a guess.
     */
    private fun openApp(spoken: String): Pair<Boolean, String> {
        val name = spoken.trim()
        if (name.isEmpty()) return false to "no app name was given"
        packageManager.getLaunchIntentForPackage(name)?.let { direct ->
            direct.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
            return runCatching { startActivity(direct); true to "opened ${labelOf(name)}" }
                .getOrElse { false to "${labelOf(name)} did not open" }
        }
        return when (val found = Apps.resolve(this, name)) {
            is Apps.Found.One -> Apps.launch(this, found.app)
            // the honest answer: two apps, one question, no wrong app
            is Apps.Found.Many -> false to Apps.whichOne(name, found.apps)
            Apps.Found.None -> {
                // "X is not installed" is true and useless on its own. The store search is
                // one tap from here, and the model learns that it did not open.
                val store = android.content.Intent(
                    android.content.Intent.ACTION_VIEW,
                    android.net.Uri.parse("market://search?q=${android.net.Uri.encode(name)}"),
                ).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
                val shown = runCatching { startActivity(store) }.isSuccess
                false to if (shown) "$name is not installed — I opened the store search"
                else "$name is not installed"
            }
        }
    }

    /** The name under the icon, never the identifier. */
    private fun labelOf(pkg: String): String = try {
        val info = packageManager.getApplicationInfo(pkg, 0)
        packageManager.getApplicationLabel(info).toString().ifBlank { pkg.substringAfterLast('.') }
    } catch (e: Exception) {
        pkg.substringAfterLast('.').replaceFirstChar { it.uppercase() }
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

    /**
     * The volume rocker and the headset buttons, without touching the phone.
     *
     * These are ordinary Android calls an app is allowed to make, so a phone lying on a
     * table can be made louder, quieter, silenced or paused by asking it.
     */
    private fun volume(direction: String): Pair<Boolean, String> {
        val am = getSystemService(android.media.AudioManager::class.java)
            ?: return false to "this phone has no audio control"
        val flags = android.media.AudioManager.FLAG_SHOW_UI
        return try {
            when (direction) {
                "up", "louder" -> {
                    am.adjustStreamVolume(android.media.AudioManager.STREAM_MUSIC, android.media.AudioManager.ADJUST_RAISE, flags)
                    true to "volume up"
                }
                "down", "quieter" -> {
                    am.adjustStreamVolume(android.media.AudioManager.STREAM_MUSIC, android.media.AudioManager.ADJUST_LOWER, flags)
                    true to "volume down"
                }
                "mute", "silent" -> {
                    am.adjustStreamVolume(android.media.AudioManager.STREAM_MUSIC, android.media.AudioManager.ADJUST_MUTE, flags)
                    true to "muted"
                }
                "unmute" -> {
                    am.adjustStreamVolume(android.media.AudioManager.STREAM_MUSIC, android.media.AudioManager.ADJUST_UNMUTE, flags)
                    true to "unmuted"
                }
                "max", "full" -> {
                    val max = am.getStreamMaxVolume(android.media.AudioManager.STREAM_MUSIC)
                    am.setStreamVolume(android.media.AudioManager.STREAM_MUSIC, max, flags)
                    true to "volume at maximum"
                }
                else -> false to "unknown volume direction"
            }
        } catch (e: SecurityException) {
            false to "this phone does not allow apps to change the volume"
        }
    }

    /**
     * The torch, which is the most-asked-for thing on a phone at night.
     *
     * CameraManager's torch needs the camera permission this app already asks for, and
     * nothing else — no activity, no preview, no picture.
     */
    private fun torch(on: Boolean): Pair<Boolean, String> {
        return try {
            val manager = getSystemService(android.hardware.camera2.CameraManager::class.java)
                ?: return false to "this phone has no torch"
            val id = manager.cameraIdList.firstOrNull { camera ->
                manager.getCameraCharacteristics(camera)
                    .get(android.hardware.camera2.CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
            } ?: return false to "this phone has no flash"
            manager.setTorchMode(id, on)
            true to if (on) "torch on" else "torch off"
        } catch (e: SecurityException) {
            false to "camera permission is off — Settings → Access → Camera"
        } catch (e: Exception) {
            false to "the torch did not answer"
        }
    }

    /** Play, pause, next, previous — the same events a headset button sends. */
    private fun media(control: String): Pair<Boolean, String> {
        val am = getSystemService(android.media.AudioManager::class.java)
            ?: return false to "this phone has no media control"
        val key = when (control) {
            "play", "resume" -> android.view.KeyEvent.KEYCODE_MEDIA_PLAY
            "pause" -> android.view.KeyEvent.KEYCODE_MEDIA_PAUSE
            "toggle", "playpause" -> android.view.KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
            "next" -> android.view.KeyEvent.KEYCODE_MEDIA_NEXT
            "previous", "prev" -> android.view.KeyEvent.KEYCODE_MEDIA_PREVIOUS
            "stop" -> android.view.KeyEvent.KEYCODE_MEDIA_STOP
            else -> return false to "unknown media control"
        }
        return try {
            am.dispatchMediaKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, key))
            am.dispatchMediaKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_UP, key))
            true to "media $control"
        } catch (e: Exception) {
            false to "this phone did not accept the media key"
        }
    }

    /** The gestures Android reserves for accessibility: shade, panel, screenshot, lock. */
    private fun global(name: String): Pair<Boolean, String> {
        val code = when (name) {
            "notifications", "shade" -> GLOBAL_ACTION_NOTIFICATIONS
            "quicksettings", "quick", "panel" -> GLOBAL_ACTION_QUICK_SETTINGS
            "screenshot" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) GLOBAL_ACTION_TAKE_SCREENSHOT else -1
            "lock" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) GLOBAL_ACTION_LOCK_SCREEN else -1
            "power", "powermenu" -> GLOBAL_ACTION_POWER_DIALOG
            "recent", "recents" -> GLOBAL_ACTION_RECENTS
            else -> -1
        }
        if (code < 0) return false to "this Android version has no \"$name\" gesture"
        return performGlobalAction(code) to name
    }

    /**
     * Anything Android can be asked to do, by its own name.
     *
     * The freedom is the point: SET_ALARM, SET_TIMER, WIFI_SETTINGS, INSERT an event,
     * google.navigation, a market search. A missing handler is reported as this phone
     * not having that app, never as success.
     */
    private fun runIntent(action: JSONObject): Pair<Boolean, String> {
        val name = action.optString("action", "").trim()
        if (name.isEmpty()) return false to "no intent action"
        val intent = android.content.Intent(name)
        action.optString("data", "").trim().takeIf { it.isNotEmpty() }?.let { intent.data = android.net.Uri.parse(it) }
        action.optString("type", "").trim().takeIf { it.isNotEmpty() }?.let { intent.type = it }
        action.optString("package", "").trim().takeIf { it.isNotEmpty() }?.let { intent.setPackage(it) }
        action.optJSONObject("extras")?.let { extras ->
            for (key in extras.keys()) {
                when (val v = extras.get(key)) {
                    is Int -> intent.putExtra(key, v)
                    is Long -> intent.putExtra(key, v)
                    is Boolean -> intent.putExtra(key, v)
                    is Double -> intent.putExtra(key, v.toInt())
                    else -> intent.putExtra(key, v.toString())
                }
            }
        }
        intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
        return try {
            startActivity(intent)
            val short = name.removePrefix("android.intent.action.").removePrefix("android.settings.").lowercase()
            true to "opened $short"
        } catch (e: Exception) {
            val short = name.removePrefix("android.intent.action.").removePrefix("android.settings.").lowercase()
            false to "this phone has no app for \"$short\""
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

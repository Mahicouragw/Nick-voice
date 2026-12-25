package com.nick.bridge

import android.graphics.Rect
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONArray
import org.json.JSONObject

/**
 * AccessibilityNodeInfo tree -> the flat, indexed Screen shape in shared/types.ts.
 *
 * Two rules make this usable:
 *  - flat, because a model reads a list far better than a tree, and because an
 *    index is a stable handle for a tap
 *  - only what a human could touch or read, so the dump stays a few hundred
 *    tokens instead of a few thousand
 */
object NodeSerializer {
    private const val MAX_NODES = 140
    private const val MAX_DEPTH = 24

    fun screen(pkg: String, title: String, route: String, root: AccessibilityNodeInfo?): JSONObject {
        val nodes = JSONArray()
        if (root == null) return shell(pkg, title, route, nodes)

        val queue = ArrayDeque<Pair<AccessibilityNodeInfo, Int>>()
        queue.add(root to 0)
        var index = 0

        while (queue.isNotEmpty() && index < MAX_NODES) {
            val (node, depth) = queue.removeFirst()
            if (depth > MAX_DEPTH) continue

            val label = labelOf(node)
            val bounds = Rect().also { node.getBoundsInScreen(it) }

            /**
             * A control with no name is not offered to the model.
             *
             * It cannot be tapped by name, and a model given a nameless row will invent one
             * rather than skip it — which is where `▸ tap ""` came from, spoken aloud as
             * "Done — tapped "".". The coordinates are still reachable by asking for the
             * screen; they are just not offered as something with a name.
             */
            if (bounds.width() > 0 && bounds.height() > 0 && label.isNotBlank()) {
                nodes.put(
                    JSONObject().apply {
                        put("id", "$pkg#$index")
                        put("role", roleOf(node))
                        put("label", label.take(80))
                        put(
                            "bounds",
                            JSONObject().apply {
                                put("x", bounds.left); put("y", bounds.top)
                                put("w", bounds.width()); put("h", bounds.height())
                            },
                        )
                        node.text?.takeIf { it.isNotBlank() }?.let { put("value", it.toString().take(120)) }
                        if (node.isClickable) put("clickable", true)
                        if (node.isEditable) put("editable", true)
                        if (node.isCheckable) put("selected", node.isChecked)
                    },
                )
                index++
            }

            for (i in 0 until node.childCount) {
                node.getChild(i)?.let { queue.add(it to depth + 1) }
            }
        }
        return shell(pkg, title, route, nodes)
    }

    private fun shell(pkg: String, title: String, route: String, nodes: JSONArray) = JSONObject().apply {
        put("app", pkg)
        put("route", route)
        put("title", title)
        put("nodes", nodes)
    }

    private fun labelOf(n: AccessibilityNodeInfo): String {
        // contentDescription is what a designer meant; text is what is drawn.
        val d = n.contentDescription?.toString()?.trim()
        if (!d.isNullOrEmpty()) return d
        val t = n.text?.toString()?.trim()
        if (!t.isNullOrEmpty()) return t
        val hint = n.hintText?.toString()?.trim()
        return hint ?: ""
    }

    private fun roleOf(n: AccessibilityNodeInfo): String {
        val cls = n.className?.toString() ?: ""
        return when {
            n.isEditable || cls.contains("EditText") -> "input"
            n.isCheckable || cls.contains("Switch") || cls.contains("CheckBox") -> "switch"
            cls.contains("Button") -> "button"
            cls.contains("Image") -> "image"
            cls.contains("SeekBar") || cls.contains("Slider") -> "slider"
            cls.contains("RecyclerView") || cls.contains("ListView") -> "item"
            n.isClickable -> "button"
            else -> "text"
        }
    }
}

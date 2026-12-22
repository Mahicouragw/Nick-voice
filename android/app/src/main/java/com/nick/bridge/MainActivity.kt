package com.nick.bridge

import android.app.Activity
import android.content.Intent
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast

/**
 * Pairing, and nothing else.
 *
 * This screen is deliberately small: one field, one button, a status line, and
 * the two permissions Android refuses to let anyone else grant. Every setting
 * that used to be in an APK — model keys, approval rules, the database, the
 * audit log — is on the server and opens in Chrome. So there is nothing here to
 * reinstall when those change, which is the whole reason the app feels empty.
 *
 * The connection itself does NOT live here. It belongs to NickLink, started by
 * the accessibility service, so closing this window does not stop the agent.
 */
class MainActivity : Activity() {

    private lateinit var status: TextView
    private lateinit var whereLine: TextView
    private lateinit var urlField: EditText
    private val captureRequest = 42

    private val onState: (String) -> Unit = { s ->
        runOnUiThread {
            status.text = when {
                s == "connected" -> "● connected — the agent is live"
                s == "connecting" -> "connecting…"
                s == "offline" -> "○ offline"
                s.startsWith("offline:") -> "○ " + s.removePrefix("offline: ")
                else -> "○ $s"
            }
            whereLine.text = "→ " + (NickPrefs.url(this@MainActivity) ?: "no URL saved")
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 96, 48, 48)
        }
        val baked = NickPrefs.isBaked()
        val intro = TextView(this).apply {
            text = if (baked) {
                "Nick Bridge\n\nThis build already knows its server. Just grant access once — nothing to paste."
            } else {
                "Nick Bridge\n\nEverything else — the agent, your settings, the keys — is on the server and opens in Chrome. Paste the bridge URL once."
            }
        }
        status = TextView(this).apply { text = "○ offline"; setPadding(0, 24, 0, 8) }
        // which server this screen is actually talking to — the first thing to
        // check when someone says "it says offline and my wifi is fine"
        whereLine = TextView(this).apply {
            text = "→ " + (NickPrefs.url(this@MainActivity) ?: "no URL saved")
            textSize = 11f
        }
        urlField = EditText(this).apply {
            hint = "wss://your-host/bridge?token=…"
            setSingleLine(true)
            setText(NickPrefs.url(this@MainActivity) ?: "")
        }

        val bPair = Button(this).apply { text = if (baked) "Reconnect" else "Connect" }
        val bAccess = Button(this).apply { text = "1. Enable app access" }
        val bCapture = Button(this).apply { text = "2. Start screen capture (needed only for vision)" }
        val bConsole = Button(this).apply { text = "Open the Nick console" }
        val bStop = Button(this).apply { text = "Disconnect" }

        bPair.setOnClickListener {
            val raw = urlField.text.toString().trim()
            if (raw.isNotEmpty()) {
                NickLink.pair(this, raw)
                urlField.setText(NickPrefs.url(this) ?: raw)
            } else if (NickPrefs.url(this) != null) {
                NickLink.stop()
                NickLink.start(this)
            } else {
                toast("Paste the bridge URL first")
            }
        }
        bAccess.setOnClickListener { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) }
        bCapture.setOnClickListener {
            val mpm = getSystemService(MediaProjectionManager::class.java)
            @Suppress("DEPRECATION")
            startActivityForResult(mpm.createScreenCaptureIntent(), captureRequest)
        }
        bConsole.setOnClickListener {
            val ws = NickPrefs.url(this) ?: return@setOnClickListener toast("Pair first")
            val http = ws.replaceFirst("wss://", "https://").replaceFirst("ws://", "http://")
                .substringBefore("/bridge")
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(http)))
        }
        bStop.setOnClickListener {
            NickLink.stop()
            startService(Intent(this, ScreenCaptureService::class.java).setAction("STOP"))
        }

        val bChange = Button(this).apply { text = "Change server" }
        bChange.setOnClickListener {
            urlField.visibility = if (urlField.visibility == View.GONE) View.VISIBLE else View.GONE
        }

        root.addView(intro)
        root.addView(status)
        root.addView(whereLine)
        if (baked) root.addView(bChange) else root.addView(urlField)
        listOf(bPair, bAccess, bCapture, bConsole, bStop).forEach { root.addView(it) }
        if (baked) {
            // the field exists but stays out of the way until someone asks
            urlField.visibility = View.GONE
            root.addView(urlField)
        }
        setContentView(root)

        // Accessibility is already running on a paired device — say so instead of
        // making the user press a button that would do nothing.
        if (NickAccessibilityService.instance != null) {
            bAccess.visibility = View.GONE
        }
        if (ScreenCaptureService.isRunning()) {
            bCapture.visibility = View.GONE
        }
    }

    override fun onStart() {
        super.onStart()
        NickLink.watch(onState)
        // opening the app is intent enough to connect — and on a baked build
        // there is nothing for the user to do at all
        if (NickPrefs.url(this) != null) NickLink.start(this)
    }

    override fun onStop() {
        NickLink.unwatch(onState)
        super.onStop()
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == captureRequest && resultCode == RESULT_OK && data != null) {
            val svc = Intent(this, ScreenCaptureService::class.java).apply {
                putExtra("code", resultCode)
                putExtra("data", data)
            }
            startForegroundService(svc)
        }
    }

    private fun toast(msg: String) = Toast.makeText(this, msg, Toast.LENGTH_SHORT).show()
}

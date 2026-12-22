package com.nick.bridge

import android.app.Activity
import android.content.Intent
import android.media.projection.MediaProjectionManager
import android.os.Bundle
import android.provider.Settings
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast

/**
 * Four steps, in this order, because each one is useless without the last:
 * enable accessibility (hands) → start capture (eyes) → paste the bridge URL →
 * connect. The URL comes from Nick's Settings → Device panel.
 */
class MainActivity : Activity() {

    private lateinit var status: TextView
    private lateinit var urlField: EditText
    private var client: NickClient? = null

    private val captureRequest = 42

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 96, 48, 48)
        }
        status = TextView(this).apply { text = "Step 1: enable app access" }
        val bAccess = Button(this).apply { text = "Enable app access" }
        val bCapture = Button(this).apply { text = "Start screen capture" }
        val input = EditText(this).apply {
            hint = "wss://your-host/bridge?session=…"
            setSingleLine(true)
        }
        urlField = input
        val bConnect = Button(this).apply { text = "Connect" }
        val bStop = Button(this).apply { text = "Stop" }

        bAccess.setOnClickListener {
            startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
        }
        bCapture.setOnClickListener {
            val mpm = getSystemService(MediaProjectionManager::class.java)
            @Suppress("DEPRECATION")
            startActivityForResult(mpm.createScreenCaptureIntent(), captureRequest)
        }
        bConnect.setOnClickListener {
            val raw = urlField.text.toString().trim()
            if (raw.isEmpty()) return@setOnClickListener toast("Paste the bridge URL first")
            val url = if (raw.startsWith("ws")) raw else "ws://$raw/bridge"
            client?.disconnect()
            client = NickClient(url) { state -> runOnUiThread { status.text = state; if (state == "connected") toast("Connected") } }
            client?.connect()
        }
        bStop.setOnClickListener {
            client?.disconnect()
            startService(Intent(this, ScreenCaptureService::class.java).setAction("STOP"))
            status.text = "stopped"
        }

        listOf(status, bAccess, bCapture, input, bConnect, bStop).forEach { root.addView(it) }
        setContentView(root)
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

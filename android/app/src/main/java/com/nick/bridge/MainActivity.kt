package com.nick.bridge

import android.Manifest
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
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity

/**
 * One screen: what the phone is doing, and one button to make it live.
 *
 * The three crashes that lived here are gone. Disconnect now stops the capture
 * service with `stopService` (it used to *start* a mediaProjection foreground
 * service with a "STOP" action, which Android 14 kills the process for), and the
 * permission asking is one flow instead of four buttons: microphone, camera,
 * notifications, then the system's screen-share dialog. Everything else — the
 * agent, the keys, the recipes — is in Chrome, and updates live in Settings.
 */
class MainActivity : AppCompatActivity() {

    private lateinit var status: TextView
    private lateinit var whereLine: TextView
    private lateinit var urlField: EditText
    private lateinit var whyLine: TextView
    private lateinit var connectButton: Button
    /** the always-listen toggle, so onStart can tell the truth about the service */
    private var alwaysButton: Button? = null

    private val permissions = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) {
        // every granted permission is remembered by Android; the only one that
        // must be re-confirmed per run is the screen-share token
        askForScreenShare()
    }

    private val screenShare = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val data = result.data
        if (result.resultCode == RESULT_OK && data != null) {
            ScreenCaptureService.rememberConsent(data)
            ScreenCaptureService.start(this)
            toast("Screen share on")
        } else {
            toast("Screen share declined — Nick can tap, but not see")
        }
        render(NickLink.current())
    }

    private val onState: (String) -> Unit = { state -> runOnUiThread { render(state) } }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(56, 96, 56, 48)
        }

        val baked = NickPrefs.isBaked()
        root.addView(
            TextView(this).apply {
                text = "Nick Bridge"
                textSize = 24f
            },
        )
        root.addView(
            TextView(this).apply {
                text = if (baked) {
                    "This build knows its server. Press Connect once — nothing to paste."
                } else {
                    "Paste the bridge URL once. Everything else lives on the server."
                }
                textSize = 13f
                setPadding(0, 12, 0, 24)
            },
        )

        status = TextView(this).apply {
            text = "○ offline"
            textSize = 18f
            setPadding(0, 16, 0, 6)
        }
        whyLine = TextView(this).apply {
            text = ""
            textSize = 11f
        }
        // which server this screen is talking to, with the token hidden — the
        // first thing to check when someone says "it says offline and my wifi is fine"
        whereLine = TextView(this).apply {
            text = "→ " + mask(NickPrefs.url(this@MainActivity))
            textSize = 11f
        }
        urlField = EditText(this).apply {
            hint = "https://your-host"
            setSingleLine(true)
            setText("")
            visibility = View.GONE
        }

        connectButton = Button(this).apply { text = "Connect" }
        // talking happens in the console: the phone is the hands and eyes, the
        // conversation and the model are on the server
        val bConsole = Button(this).apply { text = "Talk to Nick (opens the console)" }
        val bTalk = Button(this).apply { text = "🎤 Talk to Nick" }
        val bSettings = Button(this).apply { text = "Settings & updates" }
        val bDisconnect = Button(this).apply { text = "Disconnect" }
        val bWhy = Button(this).apply { text = "Why is it not connecting?" }
        // the difference between an app and an assistant: it keeps listening while
        // you are in another app
        val bAlways = Button(this).apply { text = "👂 Always listen (works in any app)" }
        // the difference between a microphone in the room and an assistant: one
        // word that wakes it. On by default; off when the person is alone.
        val bWake = Button(this).apply {
            text = if (NickPrefs.wakeRequired(this@MainActivity)) "🗣 Wake word: “Hey Nick” — on" else "🗣 Wake word: off (every sentence counts)"
        }
        val bChange = Button(this).apply { text = "Change server" }

        connectButton.setOnClickListener {
            val typed = urlField.text.toString().trim()
            if (typed.isNotEmpty()) {
                NickPrefs.setUrl(this, NickPrefs.normalise(typed))
                urlField.setText("")
                urlField.visibility = View.GONE
                whereLine.text = "→ " + mask(NickPrefs.url(this))
            }
            if (NickPrefs.url(this) == null) {
                urlField.visibility = View.VISIBLE
                toast("Type your server host first")
                return@setOnClickListener
            }
            requestPermissionsThenScreenShare()
            NickLink.stop()
            NickLink.start(this)
        }

        bConsole.setOnClickListener {
            val ws = NickPrefs.url(this) ?: return@setOnClickListener toast("Set the server first")
            val http = ws.replaceFirst("wss://", "https://").replaceFirst("ws://", "http://")
                .substringBefore("/bridge").trimEnd('/')
            runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(http))) }
        }

        bTalk.setOnClickListener { startActivity(Intent(this, TalkActivity::class.java)) }

        alwaysButton = bAlways
        bWake.setOnClickListener {
            val now = !NickPrefs.wakeRequired(this)
            NickPrefs.setWakeRequired(this, now)
            bWake.text = if (now) "🗣 Wake word: “Hey Nick” — on" else "🗣 Wake word: off (every sentence counts)"
            toast(
                if (now) "Say “Hey Nick” first — then talk normally for 25 seconds."
                else "Every sentence counts now. Turn this back on if the phone acts on things it overheard.",
            )
        }

        bAlways.setOnClickListener {
            if (VoiceService.running) {
                NickPrefs.setListening(this, false)
                VoiceRestart.cancel(this)
                VoiceService.stop(this)
                bAlways.text = "👂 Always listen (works in any app)"
                toast("Stopped listening")
                return@setOnClickListener
            }
            if (NickPrefs.url(this) == null) {
                toast("Press Connect first")
                return@setOnClickListener
            }
            // the microphone is the one permission this needs, and it is asked
            // once, at the moment it is used — not on install
            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                permissions.launch(arrayOf(Manifest.permission.RECORD_AUDIO))
                return@setOnClickListener
            }
            NickPrefs.setListening(this, true)
            VoiceService.start(this)
            VoiceRestart.cancel(this)
            bAlways.text = "⏹ Stop listening"
            toast("Listening — say “Hey Nick …”, and “stop” to finish")
        }
        bSettings.setOnClickListener { startActivity(Intent(this, SettingsActivity::class.java)) }

        // the crash that made people stop trusting this app
        bDisconnect.setOnClickListener {
            NickLink.stop()
            ScreenCaptureService.stop(this)
            render("disconnected")
        }

        bWhy.setOnClickListener {
            whyLine.text = "checking…"
            Thread {
                val lines = StringBuilder()
                val url = NickPrefs.url(this) ?: run {
                    runOnUiThread { whyLine.text = "no server saved — press Connect once" }
                    return@Thread
                }
                val base = AgentHttp.base(url)
                lines.appendLine("health: " + AgentHttp.probe(base + "/api/health"))
                lines.appendLine("bridge: " + AgentHttp.probe(base + "/api/bridge/token"))
                lines.appendLine("state: " + NickLink.current())
                // the line that ends the argument about keys: the server says whether
                // it sees one, and the deploy says how old it is
                lines.appendLine("model: " + modelLine(base))
                lines.appendLine(keysLine(base))
                runOnUiThread { whyLine.text = lines.toString().trim() }
            }.start()
        }

        bChange.setOnClickListener {
            urlField.visibility = if (urlField.visibility == View.GONE) View.VISIBLE else View.GONE
            urlField.hint = "https://your-host"
        }

        root.addView(status)
        root.addView(whyLine)
        root.addView(whereLine)
        root.addView(urlField)
        listOf(connectButton, bWhy, bAlways, bWake, bTalk, bConsole, bSettings, bDisconnect, bChange).forEach { root.addView(it) }
        setContentView(root)

        root.addView(
            TextView(this).apply {
                text = "Tap Talk to Nick and speak — the phone listens, acts and answers out loud. " +
                    "The console in Chrome does the same thing with a bigger screen."
                textSize = 12f
                setPadding(0, 24, 0, 0)
            },
        )

        if (NickAccessibilityService.instance == null) {
            root.addView(
                TextView(this).apply {
                    text = "App access is off. In Settings → Access, tap App access and switch Nick Bridge on — " +
                        "without it Nick cannot tap anything on the screen."
                    textSize = 12f
                    setPadding(0, 32, 0, 0)
                },
            )
        }
    }

    override fun onStart() {
        super.onStart()
        NickLink.watch(onState)
        // the service can stop itself ("stop" was spoken, permission revoked):
        // a button that lies about the microphone is worse than no button
        runCatching { alwaysButton?.text = if (VoiceService.running) "⏹ Stop listening" else "👂 Always listen (works in any app)" }
        // "always listen" is an intention, not a service state: if the phone killed the
        // service while the app was closed, opening the app puts it back
        if (NickPrefs.listening(this) && !VoiceService.running && NickPrefs.url(this) != null) {
            runCatching { VoiceService.start(this) }
        }
        if (NickPrefs.url(this) != null) NickLink.start(this)
        // screen capture re-arms itself when a consent from this run is known
        if (!ScreenCaptureService.isRunning() && ScreenCaptureService.hasConsent()) {
            ScreenCaptureService.start(this)
        }
    }

    override fun onStop() {
        NickLink.unwatch(onState)
        super.onStop()
    }

    private fun requestPermissionsThenScreenShare() {
        val wanted = mutableListOf<String>()
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            wanted.add(Manifest.permission.RECORD_AUDIO)
        }
        if (checkSelfPermission(Manifest.permission.CAMERA) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            wanted.add(Manifest.permission.CAMERA)
        }
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            wanted.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        // one tap here, and from then on "call <number>" places the call instead
        // of opening the dialler with the number typed in it
        if (checkSelfPermission(Manifest.permission.CALL_PHONE) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            wanted.add(Manifest.permission.CALL_PHONE)
        }
        if (wanted.isEmpty()) askForScreenShare() else permissions.launch(wanted.toTypedArray())
    }

    private fun askForScreenShare() {
        if (ScreenCaptureService.isRunning()) return
        runCatching {
            val manager = getSystemService(MediaProjectionManager::class.java)
            screenShare.launch(manager.createScreenCaptureIntent())
        }
    }

    private fun render(state: String) {
        status.text = when {
            state == "connected" -> "● connected — the agent is live"
            state == "connecting" -> "connecting…"
            state == "disconnected" -> "○ disconnected"
            state == "offline" -> "○ offline"
            state.startsWith("offline:") -> "○ " + state.removePrefix("offline:").trim()
            state.startsWith("crashed:") -> "○ the app died: " + state.removePrefix("crashed:").trim()
            else -> "○ $state"
        }
        whereLine.text = "→ " + mask(NickPrefs.url(this))
        connectButton.text = if (state == "connected") "Reconnect" else "Connect"
    }

    /** Never print a secret on a screen someone might screenshot. */
    private fun mask(url: String?): String {
        val raw = url ?: return "no server saved"
        val cut = raw.indexOf("token=")
        return if (cut < 0) raw else raw.take(cut) + "token=…"
    }

    private fun toast(message: String) {
        runCatching { Toast.makeText(this, message, Toast.LENGTH_SHORT).show() }
    }
}

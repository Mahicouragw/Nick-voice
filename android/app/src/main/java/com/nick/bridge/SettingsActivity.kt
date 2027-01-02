package com.nick.bridge

import android.Manifest
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import android.text.InputType
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.concurrent.Executors

/**
 * Settings, and the only update mechanism the phone needs.
 *
 * The point of this screen is that nobody should ever again hear "uninstall it
 * and install this other file from a chat". Check for updates asks GitHub, shows
 * the release notes in English, downloads, proves the new file is signed with
 * the same key as the app you are holding, and hands it to Android's own
 * installer. The file is deleted once Android says the install worked.
 */
class SettingsActivity : AppCompatActivity() {

    private val io = Executors.newSingleThreadExecutor()

    /** the same guard as the talk screen: a closed screen does no work */
    @Volatile private var alive = true

    private fun background(block: () -> Unit) {
        if (!alive || io.isShutdown) return
        runCatching { io.execute(block) }
    }

    private lateinit var aiLine: TextView
    private lateinit var usageLine: TextView
    private lateinit var versionLine: TextView
    private lateinit var noteLine: TextView
    private lateinit var progress: ProgressBar
    private lateinit var actions: LinearLayout
    private lateinit var accessBox: LinearLayout
    private lateinit var voiceBox: LinearLayout
    private lateinit var crashBox: LinearLayout
    private lateinit var logBox: LinearLayout
    private lateinit var serverField: EditText

    private var pending: NickRelease? = null
    private var installAfterPermission = false

    private val permissions = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) {
        refreshAccess()
        toast("Permissions updated")
    }

    private val screenShare = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val data = result.data
        if (result.resultCode == RESULT_OK && data != null) {
            ScreenCaptureService.rememberConsent(data)
            val started = ScreenCaptureService.start(this)
            toast(if (started) "Nick can see your screen now" else "Could not start screen capture")
        } else {
            toast("Screen share declined — Nick can still tap, just not see")
        }
        refreshAccess()
    }

    private val unknownSources = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) {
        if (!installAfterPermission) return@registerForActivityResult
        installAfterPermission = false

        val release = pending
        if (Updater.canRequestInstall(this)) {
            UpdateLog.add(this, "unknown sources is on → continuing the update")
            noteLine.setTextColor(Color.DKGRAY)
            noteLine.text = "Permission given. Continuing."
            if (release != null) performUpdate(release) else check()
        } else {
            UpdateLog.add(this, "unknown sources still off")
            noteLine.setTextColor(Color.parseColor("#B00020"))
            noteLine.text = "That switch is still off, so Android will not let any app install an update. " +
                "Settings → Apps → Nick Bridge → Install unknown apps → “Allow from this source”."
        }
        showLog()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val scroll = ScrollView(this)
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(56, 72, 56, 96)
        }
        scroll.addView(root)
        setContentView(scroll)

        root.addView(heading("Settings"))
        root.addView(paragraph("Nick Bridge ${Updater.installedName(this)} (build ${Updater.installedCode(this)})"))

        /* ------------------------------------------------------------ updates */

        root.addView(sectionTitle("Updates"))
        versionLine = paragraph("")
        noteLine = paragraph("")
        progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            visibility = View.GONE
        }
        actions = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        root.addView(versionLine)
        root.addView(button("Check for updates") { check() })
        root.addView(progress)
        root.addView(noteLine)
        root.addView(actions)

        /* ------------------------------------------------------------- access */

        root.addView(sectionTitle("Access"))
        root.addView(paragraph("Granted once, remembered. Android still shows its own screen-share dialog when the app restarts — that one cannot be pre-approved by any app."))
        accessBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        root.addView(accessBox)

        /* -------------------------------------------------------------- voice */

        root.addView(sectionTitle("Voice"))
        root.addView(paragraph("One soft tink when a request starts — generated on the phone, so it is not one of the device's notification sounds. Nothing plays when the answer lands or when something fails."))
        voiceBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        root.addView(voiceBox)

        /* ------------------------------------------------------------- server */

        /* ---------------------------------------------------------------- brain */

        root.addView(sectionTitle("The AI"))
        /**
         * The free time, where the person can see it.
         *
         * Five hours a week and five minutes per session, resetting a week after the week
         * began. Shown as a sentence, refreshed when Settings opens, and refreshed after every
         * answer in the talk screen — a limit nobody can see is a limit that feels arbitrary.
         */
        usageLine = paragraph("Free time: checking…")
        root.addView(usageLine)
        val usageBase = NickPrefs.url(this)?.let { AgentHttp.base(it) }
        if (usageBase != null) {
            background {
                val line = AgentHttp.usage(usageBase)
                runOnUiThread { if (alive) usageLine.text = line }
            }
        } else {
            usageLine.text = "Free time: connect the server first"
        }

        aiLine = paragraph("Checking…")
        root.addView(aiLine)
        root.addView(button("Check the AI") { checkAi() })
        root.addView(button("Find a working model") { findModel() })

        root.addView(sectionTitle("Server"))
        root.addView(paragraph(NickPrefs.url(this) ?: "no server saved"))
        serverField = EditText(this).apply {
            hint = "https://your-host"
            setSingleLine(true)
            inputType = InputType.TYPE_TEXT_VARIATION_URI
            visibility = View.GONE
            setText("")
        }
        root.addView(serverField)
        root.addView(button("Change server") {
            if (serverField.visibility == View.GONE) {
                serverField.visibility = View.VISIBLE
            } else {
                val typed = serverField.text.toString().trim()
                if (typed.isEmpty()) {
                    toast("Type a host first")
                } else {
                    NickPrefs.setUrl(this, NickPrefs.normalise(typed))
                    NickLink.stop()
                    NickLink.start(this)
                    toast("Saved — reconnecting")
                    serverField.visibility = View.GONE
                }
            }
        })
        root.addView(button("Reconnect now") {
            NickLink.stop()
            NickLink.start(this)
            toast("Reconnecting")
        })

        /* ----------------------------------------------------------- last run */

        root.addView(sectionTitle("Diagnostics"))
        root.addView(paragraph("Four checks, in order: is there a URL, does the host answer, is the bridge locked, does the socket open. Share the result instead of describing it."))
        root.addView(button("Run diagnostics") {
            UpdateLog.add(this, "—— diagnostics ——")
            showLog()
            background {
                Doctor.run(this) { line -> runOnUiThread { UpdateLog.add(this, line); showLog() } }
                runOnUiThread { showLog() }
            }
        })

        root.addView(sectionTitle("Update log"))
        logBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        root.addView(logBox)
        root.addView(button("Clear the log") {
            UpdateLog.clear(this)
            showLog()
        })

        root.addView(sectionTitle("Last run"))
        crashBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        root.addView(crashBox)

        root.addView(button("Close") { finish() })

        refreshAccess()
        showVoice()
        showLog()
        showCrash()
    }

    /** The voice section is rebuilt rather than patched, so every value is always true. */
    private fun showVoice() {
        val box = voiceBox ?: return
        box.removeAllViews()
        // No tone volume: there are no tones any more. Nick makes no sound but the voice,
        // which is the point — a beep is a machine announcing itself.
        box.addView(button("Conversation window: ${NickPrefs.awakeMs(this) / 1000} s without the name") {
            val steps = listOf(15_000L, 30_000L, 45_000L, 60_000L, 120_000L, 300_000L)
            val next = steps.firstOrNull { it > NickPrefs.awakeMs(this) } ?: steps.first()
            NickPrefs.setAwakeMs(this, next)
            showVoice()
        })

        /* ------------------------------------------------------- the wake word */
        box.addView(paragraph("Wake word: say \"${NickPrefs.wakeDisplay(this)}\", wait for the answer, then say your command. You can change it to any word or short phrase (\"Jarvis\", \"Hey Nick\")."))
        val wakeField = EditText(this).apply {
            hint = "Wake word (default: Nivaro)"
            setSingleLine(true)
            inputType = InputType.TYPE_CLASS_TEXT
            setText(NickPrefs.wakeDisplay(this@SettingsActivity))
            contentDescription = "Wake word, currently ${NickPrefs.wakeDisplay(this@SettingsActivity)}"
        }
        box.addView(wakeField)
        box.addView(button("Save wake word") {
            val typed = wakeField.text.toString().trim()
            if (typed.isEmpty()) {
                toast("Type a wake word first")
            } else {
                NickPrefs.setWakeWord(this, typed)
                toast("Wake word saved: ${NickPrefs.wakeDisplay(this)}")
                VoiceService.kick("wake word changed")
                showVoice()
            }
        })
        box.addView(button("Answer language: ${Voice.choice(this).label}") {
            val next = Voice.Choice.entries[(Voice.choice(this).ordinal + 1) % Voice.Choice.entries.size]
            Voice.setChoice(this, next)
            toast("Language: ${next.label}")
            showVoice()
        })
        /**
         * The floating button.
         *
         * This is the one control that is there while another app is in front and Nick's own
         * screen is shut — press it, say one sentence, and it goes quiet again. It needs
         * "display over other apps", which Android will not grant from a normal prompt, so the
         * toggle asks for the setting and says what it did.
         */
        box.addView(
            toggle("Floating microphone button (over other apps)", NickPrefs.bubble(this)) { on ->
                if (on && !BubbleService.canShow(this)) {
                    NickPrefs.setBubble(this, false)
                    android.widget.Toast
                        .makeText(this, "Turn on \"Display over other apps\" for Nick, then flip this again", android.widget.Toast.LENGTH_LONG)
                        .show()
                    runCatching {
                        startActivity(
                            android.content.Intent(
                                android.provider.Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                                android.net.Uri.parse("package:$packageName"),
                            ),
                        )
                    }
                    showVoice()
                    return@toggle
                }
                NickPrefs.setBubble(this, on)
                if (on) BubbleService.show(this) else BubbleService.hide(this)
                showVoice()
            },
        )
        if (NickPrefs.bubble(this) && !BubbleService.canShow(this)) {
            box.addView(paragraph("The button is switched on but Android is blocking it: allow \"Display over other apps\" for Nick."))
        }

        box.addView(
            toggle("On-device wake word (offline)", NickPrefs.localEars(this)) {
                NickPrefs.setLocalEars(this, it)
                VoiceService.kick(if (it) "on-device ears" else "cloud ears")
                showVoice()
            },
        )
        box.addView(
            android.widget.TextView(this).apply {
                val name = NickPrefs.wakeDisplay(this@SettingsActivity)
                text = when {
                    WakeEngine.onDevice(this@SettingsActivity) ->
                        "Hears \"$name\" on the phone itself: offline, no account, no quota. " +
                        if (WakeEars.ready) "Ready." else "Loading the model…"
                    NickPrefs.wakeWord(this@SettingsActivity) != WakeEngine.PHRASE ->
                        "The custom wake word \"$name\" is heard by online speech-to-text on your server (needs internet; works in any language). No sound plays while it waits."
                    else -> "Online speech-to-text hears \"$name\" on your server (needs internet; no sound while it waits)."
                }
                textSize = 12f
                setPadding(0, 0, 0, 10)
            },
        )
        box.addView(speedRow())
        box.addView(
            toggle("Say \"Yes?\" when called", NickPrefs.speakAck(this)) {
                NickPrefs.setSpeakAck(this, it)
                if (it) VoiceService.sayForTest(this, acknowledgement())
            },
        )
        /**
         * The two switches that decide who can talk to Nick.
         *
         * Hands-free on: like Gemini Live — it listens, answers and listens again without a
         * press. Hands-free off: it only listens while the microphone is held down, which is
         * the quiet way to keep a phone in a room.
         */
        box.addView(
            toggle("Hands-free conversation (listen and answer without pressing)", NickPrefs.handsFree(this)) { on ->
                NickPrefs.setHandsFree(this, on)
                showVoice()
            },
        )
        box.addView(
            toggle("Wake word required", NickPrefs.wakeRequired(this)) {
            NickPrefs.setWakeRequired(this, it)
            showVoice()
        })
        box.addView(button("Allow background listening") { battery() })
        box.addView(button("Let Nick start itself (Autostart)") { autostart() })
        box.addView(button("Open Nick's battery settings") {
            runCatching {
                startActivity(
                    Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                        .setData(Uri.parse("package:$packageName")),
                )
            }
        })
        box.addView(paragraph(deviceHelp()))
    }

    /**
     * The one Android setting this app cannot set for you.
     *
     * Battery optimisation is what turns a working assistant into a dead one on most
     * phones in India. The system will not let an app opt itself out, so the most an app
     * can honestly do is ask, once, with the reason attached.
     */
    private fun battery() {
        val power = getSystemService(POWER_SERVICE) as? android.os.PowerManager
        if (power?.isIgnoringBatteryOptimizations(packageName) == true) {
            toast("Already exempt — Nick can listen in the background")
            return
        }
        val intent = android.content.Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
        intent.data = android.net.Uri.parse("package:$packageName")
        runCatching { startActivity(intent) }
            .onFailure {
                runCatching { startActivity(android.content.Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) }
                toast("Allow Nick Bridge to run in the background")
            }
    }

    /**
     * Speaking speed, as a stepper.
     *
     * The free voices on a phone differ enormously — a compact offline voice at 100 % sounds
     * like a machine, the Google network voice at 95 % sounds like a person. This is the one
     * knob that makes the difference audible on any phone.
     */
    private fun speedRow(): LinearLayout {
        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        val label = android.widget.TextView(this).apply {
            text = "Speaking speed: ${NickPrefs.speechRate(this@SettingsActivity)}%"
            textSize = 15f
            setPadding(0, 8, 16, 8)
        }
        fun move(delta: Int) {
            val next = (NickPrefs.speechRate(this) + delta).coerceIn(70, 130)
            NickPrefs.setSpeechRate(this, next)
            label.text = "Speaking speed: $next%"
            label.contentDescription = "Speaking speed $next percent"
            VoiceService.sayForTest(this, "Namaste. This is how fast I speak.")
        }
        row.addView(label, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(button("−") { move(-5) })
        row.addView(button("+") { move(5) })
        return row
    }

    /** The same word the service says, so the toggle can be heard before it is relied on. */
    private fun acknowledgement(): String = when (Voice.conversationTag(this).substringBefore('-')) {
        "te" -> "చెప్పండి"
        "hi" -> "हाँ, बोलिए"
        "ta" -> "சொல்லுங்க"
        "kn" -> "ಹೇಳಿ"
        else -> "Yes?"
    }

    /**
     * What this particular device actually needs, in its own words.
     *
     * "Turn on autostart" is advice that does not exist on a Lenovo tablet: stock Android has
     * no autostart list at all, and the Lenovo Tab P11 does not even show a battery
     * optimisation list with apps in it — only a three-way "Manage battery usage". Telling
     * someone to find a screen their tablet does not have is how "I turned everything on and
     * it still stops" happens.
     */
    private fun deviceHelp(): String {
        val maker = (android.os.Build.MANUFACTURER ?: "").lowercase(java.util.Locale.ROOT)
        val model = android.os.Build.MODEL ?: "this device"
        val version = android.os.Build.VERSION.RELEASE
        return when {
            maker.contains("lenovo") || maker.contains("motorola") ->
                "On $model (Android $version):\n" +
                    "1. Settings > Apps > Nick Bridge > Battery > Manage battery usage > Unrestricted\n" +
                    "2. If Settings > Battery shows \"Battery protection mode\", leave it off - it closes background apps.\n" +
                    "3. Settings > Accessibility > Nick Bridge must stay ON. If it switches itself off, turn it on again.\n" +
                    "4. Stock Android has no autostart list, so the Autostart button has nothing to open here. That is not something you did wrong.\n" +
                    "5. After clearing recent apps, open Nick once - Android then lets the service have the microphone again."

            maker.contains("vivo") || maker.contains("oppo") || maker.contains("realme") ||
                maker.contains("iqoo") || maker.contains("oneplus") ->
                "On $model:\n" +
                    "1. Settings > Apps > Nick Bridge > Battery > No restrictions\n" +
                    "2. Settings > Apps > Nick Bridge > Autostart (or i Manager > Autostart) > ON\n" +
                    "3. In Recents, long-press Nick's card and tap the padlock."

            maker.contains("xiaomi") || maker.contains("redmi") || maker.contains("poco") ->
                "On $model:\n" +
                    "1. Settings > Apps > Manage apps > Nick Bridge > Autostart > ON\n" +
                    "2. Same screen > Battery saver > No restrictions\n" +
                    "3. Settings > Battery > Battery optimisation > Nick Bridge > Don't optimise\n" +
                    "4. In Recents, long-press Nick's card and lock it."

            maker.contains("samsung") ->
                "On $model:\n" +
                    "1. Settings > Apps > Nick Bridge > Battery > Unrestricted\n" +
                    "2. Settings > Battery > Background usage limits: Nick must NOT be in \"Sleeping apps\"; add it to \"Never sleeping apps\"."

            else ->
                "On $model (Android $version):\n" +
                    "1. Settings > Apps > Nick Bridge > Battery > Unrestricted (or \"Allow background usage\").\n" +
                    "2. Settings > Battery > Battery optimisation > Nick Bridge > Don't optimise.\n" +
                    "3. Settings > Accessibility > Nick Bridge must stay enabled."
        }
    }

    /**
     * The second setting Android will not let an app set: whether the phone's own manager
     * kills it.
     *
     * Vivo, Oppo, Realme, Xiaomi, iQOO, Samsung and OnePlus all ship a task killer that
     * ignores Android's rules, and every one of them hides its autostart switch behind a
     * different intent. Guessing is what makes people give up, so this opens the phone's
     * own screen where one exists and otherwise says where to look. Without this, "Nick
     * stops answering after a while" is not a bug in Nick.
     */
    private fun autostart() {
        val candidates = listOf(
            "com.miui.securitycenter" to "com.miui.permcenter.autostart.AutoStartManagementActivity",
            "com.coloros.safecenter" to "com.coloros.safecenter.permission.startup.StartupAppListActivity",
            "com.coloros.safecenter" to "com.coloros.safecenter.startupapp.StartupAppListActivity",
            "com.oppo.safe" to "com.oppo.safe.permission.startup.StartupAppListActivity",
            "com.vivo.permissionmanager" to "com.vivo.permissionmanager.activity.BgStartUpManagerActivity",
            "com.iqoo.secure" to "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity",
            "com.oneplus.security" to "com.oneplus.security.chainlaunch.view.ChainLaunchAppListActivity",
            "com.samsung.android.lool" to "com.samsung.android.sm.ui.battery.BatteryActivity",
            "com.huawei.systemmanager" to "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
            "com.transsion.phonemaster" to "com.itel.autostart.AutoStartActivity",
        )
        for ((pkg, cls) in candidates) {
            val intent = android.content.Intent().setClassName(pkg, cls)
            if (runCatching { startActivity(intent) }.isSuccess) return
        }
        toast("Settings → Apps → Nick Bridge → allow autostart / background activity")
    }

    /**
     * One line, one tap: is the brain there?
     *
     * "It only does the recipes" has three causes — no key, a key the provider refuses, a
     * budget that ran out — and they were indistinguishable from the phone. The server now
     * answers with which one it is, and this shows it without a log, without a URL and
     * without ever showing key material.
     */
    private fun checkAi() {
        val saved = NickPrefs.url(this) ?: run { aiLine.text = "No server saved yet."; return }
        aiLine.text = "Asking the server…"
        background {
            val base = AgentHttp.base(saved)
            val answer = try {
                val client = okhttp3.OkHttpClient.Builder()
                    .connectTimeout(60, java.util.concurrent.TimeUnit.SECONDS)
                    .readTimeout(60, java.util.concurrent.TimeUnit.SECONDS)
                    .build()
                client.newCall(okhttp3.Request.Builder().url("$base/api/health").build()).execute().use { r ->
                    val body = r.body?.string().orEmpty()
                    if (!r.isSuccessful || body.isBlank()) return@use "The server did not answer."
                    val ai = org.json.JSONObject(body).optJSONObject("ai")
                        ?: return@use "This server build is old — redeploy it."
                    if (!ai.optBoolean("configured", false)) {
                        "No AI key has reached the server. Set GEMINI_API_KEY (free) in Render, then Manual Deploy."
                    } else {
                        val hint = ai.optString("hint", "")
                        "AI: ${ai.optString("provider")} · ${ai.optString("model")}" +
                            if (hint.isBlank()) " · working" else " · $hint"
                    }
                }
            } catch (e: Exception) {
                "Could not reach the server: ${e.javaClass.simpleName}"
            }
            runOnUiThread { aiLine.text = answer }
        }
    }

    /**
     * Ask the server to choose a model the key can actually use.
     *
     * Model names expire: the free tiers carry different names every few months, and a key
     * that is perfectly good answers 404 for last year's name. That 404 used to be reported
     * as "retired" for every provider at once. This button makes the server list what the
     * key offers and pick from it — no name to type, no environment variable to edit.
     */
    private fun findModel() {
        val saved = NickPrefs.url(this) ?: run { aiLine.text = "No server saved yet."; return }
        aiLine.text = "Finding a model the key can use…"
        background {
            val base = AgentHttp.base(saved)
            val answer = try {
                val client = okhttp3.OkHttpClient.Builder()
                    .connectTimeout(60, java.util.concurrent.TimeUnit.SECONDS)
                    .readTimeout(60, java.util.concurrent.TimeUnit.SECONDS)
                    .build()
                val request = okhttp3.Request.Builder()
                    .url("$base/api/model/refresh")
                    .post("{}".toRequestBody("application/json".toMediaType()))
                    .build()
                client.newCall(request).execute().use { r ->
                    val body = r.body?.string().orEmpty()
                    if (!r.isSuccessful || body.isBlank()) return@use "The server did not answer."
                    val obj = org.json.JSONObject(body)
                    if (!obj.optBoolean("ok", false)) {
                        return@use obj.optString("note", "No key has reached the server.")
                    }
                    val results = obj.optJSONArray("results") ?: return@use "No answer from the server."
                    val parts = buildList {
                        for (i in 0 until results.length()) {
                            val row = results.getJSONObject(i)
                            val id = row.optString("id")
                            if (row.optBoolean("ok", false)) add("$id → ${row.optString("model")}")
                        }
                    }
                    "Using: " + parts.joinToString(" · ")
                }
            } catch (e: Exception) {
                "Could not reach the server: ${e.javaClass.simpleName}"
            }
            runOnUiThread { aiLine.text = answer }
        }
    }

    override fun onStart() {
        super.onStart()
        showVoice()
        checkAi()
        refreshAccess()
        showLog()
        versionLine.text = "Installed: ${Updater.installedName(this)} (build ${Updater.installedCode(this)})"
    }

    override fun onDestroy() {
        alive = false
        io.shutdown()
        super.onDestroy()
    }

    /* --------------------------------------------------------------- updates */

    private fun check() {
        actions.removeAllViews()
        pending = null
        progress.visibility = View.GONE
        noteLine.text = "Asking GitHub for the newest release…"
        noteLine.setTextColor(Color.DKGRAY)

        background {
            val outcome = Updater.check(this)
            runOnUiThread {
                outcome.fold(
                    onSuccess = { release ->
                        if (release == null) {
                            noteLine.text = "You are on the latest version."
                            actions.addView(button("Close") { finish() })
                        } else {
                            offer(release)
                        }
                    },
                    onFailure = { error ->
                        noteLine.text = "Could not check for updates: ${error.message}"
                        actions.addView(button("Try again") { check() })
                    },
                )
            }
        }
    }

    private fun offer(release: NickRelease) {
        pending = release
        noteLine.setTextColor(Color.BLACK)
        noteLine.text = buildString {
            append("Update available: ${release.versionName} (build ${release.versionCode})")
            append("\n\n")
            append(release.notes.trim().take(2000).ifBlank { "No notes on this release." })
        }
        actions.removeAllViews()
        actions.addView(button("Update to latest version") { updateNow() })
        actions.addView(button("Later") { finish() })
    }

    private fun updateNow() {
        val release = pending ?: return

        // Ask before downloading, not after: "unknown sources" is the switch that
        // decides whether a session can ever become an installed app, and finding
        // that out at the end is what made the last build look broken.
        if (!Updater.canRequestInstall(this)) {
            installAfterPermission = true
            UpdateLog.add(this, "unknown sources is off → opening the Android setting")
            noteLine.setTextColor(Color.parseColor("#8A5A00"))
            noteLine.text = "Android needs one permission first: allow this app to install updates. " +
                "The setting is open — turn on “Allow from this source”, then come back."
            runCatching {
                unknownSources.launch(
                    Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")),
                )
            }.onFailure {
                noteLine.text = "Open Settings → Apps → Nick Bridge → Install unknown apps and switch it on."
            }
            return
        }

        performUpdate(release)
    }

    private fun performUpdate(release: NickRelease) {
        actions.removeAllViews()
        progress.visibility = View.VISIBLE
        progress.progress = 0
        noteLine.setTextColor(Color.DKGRAY)
        noteLine.text = "Preparing ${release.versionName}…"

        background {
            val outcome = runCatching {
                // a half-finished attempt should not download 8 MB again
                val cached = Updater.cachedFor(this, release)
                val file = cached ?: Updater.download(this, release) { percent ->
                    runOnUiThread { progress.progress = percent }
                }
                if (cached != null) UpdateLog.add(this, "update: reusing the cached APK (${cached.length()} bytes)")

                // A build with a different package name is a different app: the
                // certificates are allowed to differ, and Android installs it
                // alongside instead of refusing it as an update.
                val innerPackage = Updater.apkPackageName(this, file.absolutePath)
                val differentPackage = innerPackage != null && innerPackage != packageName
                if (differentPackage) {
                    UpdateLog.add(this, "update: $innerPackage is a different package — installing alongside")
                }

                // the gate that makes an in-app updater safe
                if (!differentPackage && !Updater.signatureMatches(this, file)) {
                    file.delete()
                    UpdateLog.add(this, "update: signature mismatch — refused")
                    error(
                        "That APK is signed with a different key than the app installed here. " +
                            "Android would refuse it, and letting it through would mean trusting a different publisher.",
                    )
                }
                UpdateLog.add(this, "update: signature matches the installed app")

                val code = Updater.apkVersionCode(this, file.absolutePath)
                if (code != null && code <= Updater.installedCode(this)) {
                    file.delete()
                    error("That release is not newer than what you already have.")
                }

                val mechanism = Updater.install(this, file).getOrThrow()
                mechanism
            }

            runOnUiThread {
                progress.visibility = View.GONE
                outcome.fold(
                    onSuccess = { mechanism ->
                        noteLine.setTextColor(Color.parseColor("#1B5E20"))
                        noteLine.text = "Handed to $mechanism. If the install screen is not in front, " +
                            "check the notification shade — and the log below says exactly what was sent."
                    },
                    onFailure = { failure ->
                        noteLine.setTextColor(Color.parseColor("#B00020"))
                        noteLine.text = "Update failed: ${failure.message}"
                        pending?.let { offer(it) }
                    },
                )
                showLog()
            }
        }
    }

    /* ---------------------------------------------------------------- access */

    private fun refreshAccess() {
        if (!::accessBox.isInitialized) return
        accessBox.removeAllViews()

        val screenRunning = ScreenCaptureService.isRunning()
        accessBox.addView(
            row(
                "Screen share",
                when {
                    screenRunning -> "on"
                    ScreenCaptureService.hasConsent() -> "granted — starts with the next connect"
                    else -> "off"
                },
            ) {
                val manager = getSystemService(MediaProjectionManager::class.java)
                screenShare.launch(manager.createScreenCaptureIntent())
            },
        )

        accessBox.addView(
            row("Microphone", if (granted(Manifest.permission.RECORD_AUDIO)) "on" else "off") {
                permissions.launch(arrayOf(Manifest.permission.RECORD_AUDIO))
            },
        )

        accessBox.addView(
            row("Camera", if (granted(Manifest.permission.CAMERA)) "on" else "off") {
                permissions.launch(arrayOf(Manifest.permission.CAMERA))
            },
        )

        accessBox.addView(button("Test camera") {
            toast("Looking through the camera…")
            background {
                val frame = CameraFrame.dataUrl(this)
                runOnUiThread {
                    if (frame == null) {
                        toast("Camera: ${CameraFrame.error() ?: "no frame"}")
                    } else {
                        toast("Camera works — ${frame.length / 1024} KB JPEG")
                    }
                }
            }
        })

        accessBox.addView(
            row(
                "App access (taps)",
                if (NickAccessibilityService.instance != null) "on" else "off",
            ) {
                startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
            },
        )
    }

    private fun granted(permission: String) = checkSelfPermission(permission) == android.content.pm.PackageManager.PERMISSION_GRANTED

    /* ------------------------------------------------------------------- log */

    private fun showLog() {
        if (!::logBox.isInitialized) return
        logBox.removeAllViews()
        val text = UpdateLog.tail(this, 3000)
        logBox.addView(
            TextView(this).apply {
                this.text = text.ifBlank { "Nothing yet — press Check for updates." }
                textSize = 11f
                typeface = Typeface.MONOSPACE
                setTextIsSelectable(true)
                setPadding(0, 8, 0, 8)
            },
        )
    }

    /* ----------------------------------------------------------------- crash */

    private fun showCrash() {
        crashBox.removeAllViews()
        val crash = NickApp.lastCrash(application)
        if (crash == null) {
            crashBox.addView(paragraph("No crash recorded. Good."))
            return
        }
        crashBox.addView(paragraph("The app died last time. This is what it said — useful to send to Nick:"))
        crashBox.addView(
            TextView(this).apply {
                text = crash.takeLast(3000)
                textSize = 11f
                typeface = Typeface.MONOSPACE
                setTextIsSelectable(true)
            },
        )
        crashBox.addView(button("Clear this") {
            NickApp.clearCrash(application)
            showCrash()
        })
    }

    /* ------------------------------------------------------------------- ui */

    private fun heading(text: String) = TextView(this).apply {
        this.text = text
        textSize = 24f
        setTypeface(typeface, Typeface.BOLD)
        setPadding(0, 0, 0, 24)
    }

    private fun sectionTitle(text: String) = TextView(this).apply {
        this.text = text.uppercase()
        textSize = 12f
        setTypeface(typeface, Typeface.BOLD)
        setPadding(0, 48, 0, 12)
    }

    private fun paragraph(text: String) = TextView(this).apply {
        this.text = text
        textSize = 14f
        setPadding(0, 0, 0, 16)
    }

    /** a checkbox, for the settings that are on or off rather than a list of choices */
    private fun toggle(text: String, on: Boolean, onChange: (Boolean) -> Unit): android.widget.CheckBox =
        android.widget.CheckBox(this).apply {
            this.text = text
            textSize = 15f
            isChecked = on
            // TalkBack reads a switch as "on/off" and then the label; the state is part of
            // the sentence so a blind user never has to hunt for it.
            contentDescription = "$text — ${if (on) "on" else "off"}"
            setOnCheckedChangeListener { _, value ->
                contentDescription = "$text — ${if (value) "on" else "off"}"
                onChange(value)
            }
        }

    private fun button(text: String, onClick: () -> Unit) = Button(this).apply {
        this.text = text
        isAllCaps = false
        contentDescription = text
        setOnClickListener { onClick() }
    }

    private fun row(label: String, state: String, onClick: () -> Unit): LinearLayout {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, 12, 0, 12)
        }
        val title = TextView(this).apply {
            text = label
            textSize = 15f
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val status = TextView(this).apply {
            text = state
            textSize = 13f
            setPadding(16, 0, 16, 0)
        }
        val action = Button(this).apply {
            text = if (state == "on" || state.startsWith("granted")) "Again" else "Allow"
            isAllCaps = false
            setOnClickListener { onClick() }
        }
        row.addView(title)
        row.addView(status)
        row.addView(action)
        return row
    }

    private fun toast(message: String) {
        runCatching { Toast.makeText(this, message, Toast.LENGTH_SHORT).show() }
    }
}

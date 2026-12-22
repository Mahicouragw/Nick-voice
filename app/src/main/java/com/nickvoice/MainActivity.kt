package com.nickvoice

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.Build
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.media.session.MediaSession
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.core.app.NotificationManagerCompat
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.lifecycleScope
import com.nickvoice.accessibility.NickAccessibilityService
import com.nickvoice.accessibility.AccessibilityActionExecutor
import com.nickvoice.agent.*
import com.nickvoice.screen.ScreenSessionService
import com.nickvoice.media.MediaControl
import com.nickvoice.media.MediaChoice
import com.nickvoice.media.MediaOutcome
import com.nickvoice.media.MediaSelection
import com.nickvoice.media.MediaNotificationListener
import com.nickvoice.update.*
import kotlinx.coroutines.*
import java.io.File
import java.util.Locale

class MainActivity : ComponentActivity() {
    private var message by mutableStateOf("Ready")
    private var command by mutableStateOf("")
    private var language by mutableStateOf("en-IN")
    private var audit by mutableStateOf(listOf<String>())
    private var pendingMedia by mutableStateOf<MediaRequest?>(null)
    private var mediaChoices by mutableStateOf<List<MediaChoice>>(emptyList())
    private var task: Job? = null
    private var updateJob: Job? = null
    private var updateState by mutableStateOf<UpdateState>(UpdateState.Idle)
    private var release: VerifiedRelease? = null
    private var verified: VerifiedApk? = null
    private lateinit var speech: SpeechAdapters
    private val updater by lazy { CacheApkUpdater(applicationContext, setOf(BuildConfig.UPDATE_HOST), preview = BuildConfig.PREVIEW_UPDATES) }
    private val screenConsent = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val data = result.data
        if (result.resultCode != RESULT_OK || data == null) {
            message = "Screen sharing cancelled."
        } else {
            try {
                val intent = Intent(this, ScreenSessionService::class.java).setAction(ScreenSessionService.START)
                    .putExtra(ScreenSessionService.RESULT_CODE, result.resultCode)
                    .putExtra(ScreenSessionService.RESULT_DATA, data)
                if (Build.VERSION.SDK_INT >= 26) startForegroundService(intent) else startService(intent)
                message = "Starting screen session. Use the notification to read text or stop."
            } catch (_: Exception) { message = "Could not start the screen session. Try again while Nick Voice is open." }
        }
    }
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        message = if (granted) "Notifications enabled. Tap Start screen session again." else "Notifications are required for the visible screen-session stop control."
    }
    private fun startScreenSession() {
        if (ScreenSessionService.active.value) { message = "A screen session is already active."; return }
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS); return
        }
        if (!NotificationManagerCompat.from(this).areNotificationsEnabled()) {
            message = "Enable Nick Voice notifications in Android settings before starting a screen session."; return
        }
        try { screenConsent.launch(getSystemService(MediaProjectionManager::class.java).createScreenCaptureIntent()) }
        catch (_: Exception) { message = "Screen sharing is unavailable on this device." }
    }
    private fun stopScreenSession() {
        if (ScreenSessionService.active.value) {
            try { startService(Intent(this, ScreenSessionService::class.java).setAction(ScreenSessionService.STOP)) }
            catch (_: Exception) { message = "Use the screen session notification to stop." }
        }
    }
    private val microphone = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) speech.listen(language) else message = "Microphone permission denied; use text."
    }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        speech = SpeechAdapters(this, { recognized ->
            command = recognized
            val text = CommandRouter.wakeCommand(recognized, pushToTalk = true)
            if (text != null && text.lowercase(Locale.ROOT) in setOf("stop", "sleep", "stop listening")) stopTask()
            else if (text != null && pendingMedia != null) chooseSpokenMedia(text)
            else if (text != null) runCommand(text)
        }, { message = it })
        lifecycleScope.launch(Dispatchers.IO) {
            val prefs = getSharedPreferences("update_lease", MODE_PRIVATE)
            val path = prefs.getString("path", null)
            val until = prefs.getLong("until", 0)
            @Suppress("DEPRECATION") val installed = packageManager.getPackageInfo(packageName, 0).longVersionCode
            if (path != null && installed >= prefs.getLong("version", Long.MAX_VALUE)) {
                val file = File(path)
                if (file.parentFile?.canonicalFile == File(cacheDir, "updates").canonicalFile) file.delete()
                prefs.edit().clear().commit()
            }
            val active = if (path != null && UpdateSecurity.leaseActive(path, until, System.currentTimeMillis()) && installed < prefs.getLong("version", Long.MAX_VALUE)) setOf(path) else emptySet()
            StartupCacheCleaner.clean(applicationContext, active)
        }
        setContent { MaterialTheme { Screen() } }
    }
    override fun onStop() { speech.stop(); super.onStop() }
    override fun onDestroy() { stopTask(); updateJob?.cancel(); speech.close(); super.onDestroy() }
    private fun stopTask() {
        pendingMedia = null; mediaChoices = emptyList()
        task?.cancel(); task = null; speech.stop(); message = "Stopped; an action already sent may have completed."
    }
    private fun record(value: String) { audit = (audit + value).takeLast(20) }
    @Suppress("DEPRECATION")
    private fun installedApps(): List<AppChoice> {
        val query = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val apps = packageManager.queryIntentActivities(query, 0).map {
            AppChoice(it.loadLabel(packageManager).toString(), it.activityInfo.packageName)
        }.toMutableList()
        // Explicit package visibility also covers common apps on devices with unusual launchers.
        listOf("com.instagram.android", "com.facebook.katana", "com.google.android.youtube").forEach { pkg ->
            try {
                val info = packageManager.getApplicationInfo(pkg, 0)
                if (packageManager.getLaunchIntentForPackage(pkg) != null)
                    apps.add(AppChoice(packageManager.getApplicationLabel(info).toString(), pkg))
            } catch (_: PackageManager.NameNotFoundException) { }
        }
        return apps.distinctBy { it.packageName }
    }
    private fun chooseSpokenMedia(text: String) {
        val choice = MediaSelection.spokenIndex(text, mediaChoices.map { it.label })
        if (choice == null) { message = "Please say the app name or its number, or say stop."; return }
        chooseMedia(choice)
    }
    private fun chooseMedia(index: Int) {
        if (task?.isActive == true) { message = "Please wait for the current action to finish."; return }
        val request = pendingMedia ?: return
        val selected = mediaChoices.getOrNull(index) ?: return
        pendingMedia = null
        mediaChoices = emptyList()
        runCommand("media selection", request, selected.token)
    }
    private fun runCommand(input: String = command, chosenMedia: MediaRequest? = null, selected: MediaSession.Token? = null) {
        if (task?.isActive == true) { message = "Stop the current task first."; return }
        if (chosenMedia == null) { pendingMedia = null; mediaChoices = emptyList() }
        task = lifecycleScope.launch {
            val media = chosenMedia ?: CommandRouter.media(input)
            val search = if (media == null) CommandRouter.search(input) else null
            val steps = mutableListOf<ToolCall>()
            val allowed = mutableSetOf<String>()
            var description = "Sending media command"
            if (media != null) {
                steps.add(ToolCall.Media(media))
            } else if (search != null) {
                steps.add(ToolCall.Search(search))
                description = "Opening search in your browser"
            } else {
                val request = CommandRouter.parse(input)
                if (request == null) { message = "Try: search for recipes, pause, or open Instagram and go to profile."; return@launch }
                val app = when (val match = CommandRouter.match(request.appName, installedApps())) {
                    is AppMatch.Found -> match.app
                    is AppMatch.Ambiguous -> { message = "Which app? " + match.choices.joinToString { it.label }; speech.speak(message, Locale.forLanguageTag(language)); return@launch }
                    AppMatch.Missing -> { message = "I could not find ${request.appName} among installed apps. Check the name or installation."; speech.speak(message, Locale.forLanguageTag(language)); return@launch }
                }
                allowed.add(app.packageName)
                steps.add(ToolCall.OpenApp(app.packageName))
                if (request.profile) steps.add(ToolCall.OpenProfile(app.packageName))
                description = "Opening ${app.label}"
            }
            val plan = Plan(steps, 1.0)
            val feedback = object : Feedback {
                override fun clarification(message: String) { this@MainActivity.message = message }
                override fun step(index: Int, result: ToolResult) { record("Step ${index + 1}: ${result::class.simpleName}") }
                override fun done(message: String) {
                    this@MainActivity.message = message
                    // Avoid speaking over media or changing playback focus after media commands.
                    if (media == null) speech.speak(message, Locale.forLanguageTag(language))
                    record(message)
                }
            }
            val orchestrator = VoiceCommandOrchestrator(
                object : Planner { override suspend fun plan(finalTranscript: String, locale: String) = plan },
                SafePolicy(allowed),
                object : ConsentGate { override suspend fun confirm(step: ToolCall) = false },
                object : ToolExecutor { override suspend fun execute(step: ToolCall): ToolResult {
                    if (step is ToolCall.Media) return when (val outcome = MediaControl(applicationContext).execute(step.request, selected)) {
                        is MediaOutcome.Done -> outcome.result
                        is MediaOutcome.Choose -> {
                            pendingMedia = step.request
                            mediaChoices = outcome.choices
                            ToolResult.NeedsUser("Multiple media sessions. Choose an app below, or use push to talk and say its number.")
                        }
                    }
                    if (step is ToolCall.Search) {
                        val url = Uri.Builder().scheme("https")
                            .authority(if (step.request.site == SearchSite.YOUTUBE) "www.youtube.com" else "www.google.com")
                            .appendPath(if (step.request.site == SearchSite.YOUTUBE) "results" else "search")
                            .appendQueryParameter(if (step.request.site == SearchSite.YOUTUBE) "search_query" else "q", step.request.query).build()
                        return try { startActivity(Intent(Intent.ACTION_VIEW, url)); ToolResult.Accepted("Search opened; review results in your browser.") }
                        catch (_: android.content.ActivityNotFoundException) { ToolResult.NeedsUser("No browser is available.") }
                        catch (_: SecurityException) { ToolResult.Failed("The browser could not be opened.") }
                    }
                    if (step is ToolCall.OpenApp) {
                        val intent = packageManager.getLaunchIntentForPackage(step.packageName) ?: return ToolResult.NeedsUser("App is unavailable.")
                        return try { startActivity(intent); ToolResult.Accepted("Launch requested.") }
                        catch (_: Exception) { ToolResult.Failed("Could not launch app.") }
                    }
                    val service = NickAccessibilityService.connected.value ?: return ToolResult.NeedsUser("App launch requested. Enable Nick Voice in Accessibility settings to open a profile automatically.")
                    return AccessibilityActionExecutor(service).execute(step)
                } }, feedback
            )
            message = description
            orchestrator.runFinalCommand(input, language)
        }
    }
    private fun checkUpdates() {
        if (updateJob?.isActive == true) return
        updateJob = lifecycleScope.launch {
            updateState = UpdateState.Checking
            release = null
            try {
                val r = ReleaseMetadataClient(applicationContext, BuildConfig.UPDATE_HOST, BuildConfig.UPDATE_PUBLIC_KEY, BuildConfig.PREVIEW_UPDATES, BuildConfig.PREVIEW_CERT_SHA256).fetch(BuildConfig.UPDATE_METADATA_URL)
                release = r; updateState = UpdateState.Available(r.versionName, r.changelog)
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) { updateState = UpdateState.Error(e.message ?: "Update check failed") }
        }
    }
    private fun downloadUpdate() {
        val r = release ?: return
        if (updateJob?.isActive == true) return
        updateJob = lifecycleScope.launch {
            updateState = UpdateState.Downloading(null)
            try {
                var lastPercent = -1
                verified = updater.download(r) { bytes, total ->
                    val p = total?.takeIf { it > 0 }?.let { ((bytes * 100) / it).toInt() }
                    if (p != null && p != lastPercent) { lastPercent = p; runOnUiThread { if (updateState is UpdateState.Downloading) updateState = UpdateState.Downloading(p) } }
                }
                updateState = UpdateState.Ready
            } catch (e: CancellationException) { updateState = UpdateState.Available(r.versionName, r.changelog); throw e }
            catch (e: Exception) { updateState = UpdateState.Error(e.message ?: "Download failed") }
        }
    }
    private fun discardUpdate() {
        val apk = verified ?: return
        val lease = getSharedPreferences("update_lease", MODE_PRIVATE)
        val leasedPath = lease.getString("path", null)
        val active = if (leasedPath != null && UpdateSecurity.leaseActive(leasedPath, lease.getLong("until", 0), System.currentTimeMillis())) setOf(leasedPath) else emptySet()
        if (UpdateSecurity.discardUnleasedApk(apk.file, File(cacheDir, "updates"), active) || !apk.file.exists()) {
            verified = null
            val r = release
            updateState = if (r == null) UpdateState.Idle else UpdateState.Available(r.versionName, r.changelog)
        } else {
            message = "Cannot discard an update while the installer may be using it."
        }
    }
    private fun installUpdate() {
        val apk = verified ?: run { updateState = UpdateState.Error("Update file unavailable; download again."); return }
        // Preserve the file while the external installer may be reading it. Expiry is a cleanup grace, not proof of completion.
        val lease = getSharedPreferences("update_lease", MODE_PRIVATE)
        if (!lease.edit().putString("path", apk.file.canonicalPath).putLong("version", apk.release.versionCode)
                .putLong("until", System.currentTimeMillis() + 24 * 60 * 60 * 1000L).commit()) {
            updateState = UpdateState.Error("Could not save installer state."); return
        }
        when (updater.install(this, apk)) {
            InstallLaunch.Submitted -> updateState = UpdateState.InstallerOpened
            InstallLaunch.PermissionRequired -> { lease.edit().clear().apply(); updateState = UpdateState.PermissionRequired }
            InstallLaunch.Missing -> {
                lease.edit().clear().apply()
                UpdateSecurity.discardUnleasedApk(apk.file, File(cacheDir, "updates"), emptySet())
                verified = null
                updateState = UpdateState.Error("Update is missing or expired; check again.")
            }
            InstallLaunch.Unavailable -> { lease.edit().clear().apply(); apk.file.delete(); verified = null; updateState = UpdateState.Error("Installer unavailable.") }
        }
    }
    @Composable private fun Screen() {
        val service by NickAccessibilityService.connected.collectAsState()
        val mediaAccess by MediaNotificationListener.connected.collectAsState()
        val screenActive by ScreenSessionService.active.collectAsState()
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("Nick Voice", style = MaterialTheme.typography.headlineMedium)
            Text("Push to talk, then say: open Instagram and go to profile. Voice commands run immediately.")
            Text("Accessibility service: ${if (service == null) "off" else "connected"}")
            Text("Screen labels (experimental): enable Nick Voice and its accessibility shortcut in Android settings. In another app, use that shortcut to hear visible labels; use it again while speaking to stop. Avoid private screens or shared speakers. Editable and password fields are skipped, but other sensitive labels can still be read. The system text-to-speech provider may use the network. No continuous watching or image understanding yet.")
            OutlinedButton(onClick = { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) }) { Text("Accessibility settings") }
            HorizontalDivider()
            Text("Screen session (experimental)", style = MaterialTheme.typography.titleMedium)
            Text("Status: ${if (screenActive) "active" else "off"}. With your consent, Android shares the app or screen you select. Nick samples it about every 3 seconds to recognize text on-device. This is not visual AI and currently reads mainly Latin-script text, not Telugu or video. Screen images and text aren't saved by Nick. Google ML Kit may send technical usage metrics; your text-to-speech engine may use the network. Avoid sensitive screens and shared speakers.")
            Text("Use Read text or Stop in the persistent notification. Text can be a few seconds old. Sharing stops after 30 minutes, on screen lock, if notifications are disabled, or when Android stops projection.")
            if (screenActive) OutlinedButton(onClick = { stopScreenSession() }) { Text("Stop screen session") }
            else Button(onClick = { startScreenSession() }) { Text("Start screen session") }
            HorizontalDivider()
            Text("Media access: ${if (mediaAccess) "connected" else "off"}. Notification access exposes notifications to this service; Nick Voice does not read or store their contents.")
            OutlinedButton(onClick = {
                try { startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)) }
                catch (_: Exception) { message = "Notification access settings unavailable." }
            }) { Text("Media access settings") }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                listOf("en-IN" to "English", "te-IN" to "Telugu").forEach { (tag, label) ->
                    FilterChip(selected = language == tag, onClick = { language = tag }, label = { Text(label) })
                }
            }
            Text("Tenglish recognition depends on your speech provider; correct the text if needed. Web searches send your query to the chosen website and browser.")
            if (pendingMedia != null) {
                Text("Choose a media app, or tap Push to talk and say its number:")
                mediaChoices.forEachIndexed { index, choice ->
                    OutlinedButton(onClick = { chooseMedia(index) }) {
                        Text("${index + 1}. ${choice.label} (${if (choice.playing) "playing" else "paused"})")
                    }
                }
            }
            Button(onClick = { microphone.launch(Manifest.permission.RECORD_AUDIO) }) { Text("Push to talk / interrupt speech") }
            OutlinedTextField(value = command, onValueChange = { command = it }, label = { Text("Command") }, modifier = Modifier.fillMaxWidth())
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { runCommand() }) { Text("Run") }
                OutlinedButton(onClick = { stopTask() }) { Text("Stop") }
            }
            Text("Undo unavailable: opening another app cannot be reliably reversed.")
            Text(message, Modifier.semantics { liveRegion = LiveRegionMode.Polite })
            Text("Execution log", style = MaterialTheme.typography.titleMedium)
            audit.forEach { Text(it) }
            HorizontalDivider()
            UpdatePanel(updateState, BuildConfig.VERSION_CODE.toLong(), release?.versionCode, ::checkUpdates, ::downloadUpdate, { updateJob?.cancel() }, ::discardUpdate, ::installUpdate, {
                try { updater.openInstallPermissionSettings(this@MainActivity) } catch (_: Exception) { updateState = UpdateState.Error("Install settings unavailable.") }
            })
        }
    }
}

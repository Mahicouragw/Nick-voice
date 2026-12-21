package com.nickvoice

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.lifecycleScope
import com.nickvoice.accessibility.NickAccessibilityService
import com.nickvoice.agent.*
import com.nickvoice.update.*
import kotlinx.coroutines.*
import java.io.File
import java.util.Locale

class MainActivity : ComponentActivity() {
    private var message by mutableStateOf("Ready")
    private var command by mutableStateOf("")
    private var language by mutableStateOf("en-IN")
    private var audit by mutableStateOf(listOf<String>())
    private var confirmation by mutableStateOf<String?>(null)
    private var answer: CompletableDeferred<Boolean>? = null
    private var task: Job? = null
    private var updateJob: Job? = null
    private var updateState by mutableStateOf<UpdateState>(UpdateState.Idle)
    private var release: VerifiedRelease? = null
    private var verified: VerifiedApk? = null
    private lateinit var speech: SpeechAdapters
    private val updater by lazy { CacheApkUpdater(applicationContext, setOf(BuildConfig.UPDATE_HOST), BuildConfig.UPDATE_SIGNER_SHA256) }
    private val microphone = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) speech.listen(language) else message = "Microphone permission denied; use text."
    }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        speech = SpeechAdapters(this, { command = it; message = "Review the recognized command, then tap Run." }, { message = it })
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
        answer?.complete(false); answer = null; confirmation = null
        task?.cancel(); task = null; speech.stop(); message = "Stopped; an action already sent may have completed."
    }
    private fun record(value: String) { audit = (audit + value).takeLast(20) }
    @Suppress("DEPRECATION")
    private fun runCommand() {
        if (task?.isActive == true) { message = "Stop the current task first."; return }
        val input = command
        task = lifecycleScope.launch {
            val name = CommandRouter.appName(input)
            if (name == null) { message = "Try: open [app name]. Other commands are not yet supported."; return@launch }
            val main = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
            val apps = packageManager.queryIntentActivities(main, 0).filter { it.loadLabel(packageManager).toString().equals(name, ignoreCase = true) }
            if (apps.size != 1) { message = "App not found or ambiguous; use its exact name."; return@launch }
            val pkg = apps.single().activityInfo.packageName
            val plan = Plan(listOf(ToolCall.OpenApp(pkg)), 1.0)
            val feedback = object : Feedback {
                override fun clarification(message: String) { this@MainActivity.message = message }
                override fun step(index: Int, result: ToolResult) { record("Step ${index + 1}: ${result::class.simpleName}") }
                override fun done(message: String) { this@MainActivity.message = message; speech.speak(message, Locale.forLanguageTag(language)); record(message) }
            }
            val orchestrator = VoiceCommandOrchestrator(
                object : Planner { override suspend fun plan(finalTranscript: String, locale: String) = plan },
                SafePolicy(setOf(pkg)),
                object : ConsentGate { override suspend fun confirm(step: ToolCall): Boolean {
                    val deferred = CompletableDeferred<Boolean>(); answer = deferred
                    confirmation = "Open $name ($pkg)?"
                    return try { deferred.await() } finally { confirmation = null; answer = null }
                } },
                object : ToolExecutor { override suspend fun execute(step: ToolCall): ToolResult {
                    val intent = packageManager.getLaunchIntentForPackage(pkg) ?: return ToolResult.NeedsUser("App is unavailable.")
                    return try { startActivity(intent); ToolResult.Accepted("Launch requested.") }
                    catch (_: Exception) { ToolResult.Failed("Could not launch app.") }
                } }, feedback
            )
            orchestrator.runFinalCommand(input, language)
        }
    }
    private fun checkUpdates() {
        if (updateJob?.isActive == true) return
        updateJob = lifecycleScope.launch {
            updateState = UpdateState.Checking
            try {
                val r = ReleaseMetadataClient(applicationContext, BuildConfig.UPDATE_HOST, BuildConfig.UPDATE_PUBLIC_KEY).fetch(BuildConfig.UPDATE_METADATA_URL)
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
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("Nick Voice", style = MaterialTheme.typography.headlineMedium)
            Text("Foreground push-to-talk. Review speech before running. Only opening apps is currently supported.")
            Text("Accessibility service: ${if (service == null) "off" else "connected"}")
            OutlinedButton(onClick = { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) }) { Text("Accessibility settings") }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                listOf("en-IN" to "English", "te-IN" to "Telugu").forEach { (tag, label) ->
                    FilterChip(selected = language == tag, onClick = { language = tag }, label = { Text(label) })
                }
            }
            Text("Tenglish recognition depends on your speech provider; correct the text if needed.")
            Button(onClick = { microphone.launch(Manifest.permission.RECORD_AUDIO) }) { Text("Push to talk / interrupt speech") }
            OutlinedTextField(value = command, onValueChange = { command = it }, label = { Text("Command") }, modifier = Modifier.fillMaxWidth())
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { runCommand() }) { Text("Run") }
                OutlinedButton(onClick = { stopTask() }) { Text("Stop") }
            }
            Text("Undo unavailable: opening another app cannot be reliably reversed.")
            Text(message)
            Text("Execution log", style = MaterialTheme.typography.titleMedium)
            audit.forEach { Text(it) }
            HorizontalDivider()
            UpdatePanel(updateState, ::checkUpdates, ::downloadUpdate, { updateJob?.cancel() }, ::discardUpdate, ::installUpdate, {
                try { updater.openInstallPermissionSettings(this@MainActivity) } catch (_: Exception) { updateState = UpdateState.Error("Install settings unavailable.") }
            })
        }
        confirmation?.let { prompt ->
            AlertDialog(onDismissRequest = { answer?.complete(false) }, title = { Text("Confirm action") }, text = { Text(prompt) },
                confirmButton = { TextButton(onClick = { answer?.complete(true) }) { Text("Confirm") } },
                dismissButton = { TextButton(onClick = { answer?.complete(false) }) { Text("Cancel") } })
        }
    }
}

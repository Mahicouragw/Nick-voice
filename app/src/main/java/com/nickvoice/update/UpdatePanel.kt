package com.nickvoice.update

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

// Pass stable state; do not force accessibility focus or announce every progress update.
sealed interface UpdateState {
    data object Idle : UpdateState
    data object Checking : UpdateState
    data class Available(val version: String, val notes: String) : UpdateState
    data class Downloading(val percent: Int?) : UpdateState
    data object Ready : UpdateState
    data object PermissionRequired : UpdateState
    data object InstallerOpened : UpdateState
    data class Error(val message: String) : UpdateState
}
@Composable
fun UpdatePanel(state: UpdateState, check: () -> Unit, download: () -> Unit,
                cancel: () -> Unit, discard: () -> Unit, install: () -> Unit, openSettings: () -> Unit) {
    Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Update to latest version", style = MaterialTheme.typography.titleLarge)
        when (state) {
            UpdateState.Idle -> Button(onClick = check) { Text("Check for updates") }
            UpdateState.Checking -> { Text("Checking for updates"); CircularProgressIndicator() }
            is UpdateState.Available -> {
                Text("Version ${state.version}")
                Text(state.notes)
                Button(onClick = download) { Text("Download update") }
            }
            is UpdateState.Downloading -> {
                Text(state.percent?.let { "Downloading: $it%" } ?: "Downloading update")
                // No live region on rapidly changing progress: preserve TalkBack focus and avoid spam.
                if (state.percent == null) LinearProgressIndicator(Modifier.fillMaxWidth())
                else LinearProgressIndicator(progress = { state.percent.coerceIn(0, 100) / 100f }, modifier = Modifier.fillMaxWidth())
                OutlinedButton(onClick = cancel) { Text("Cancel download") }
            }
            UpdateState.Ready -> {
                Status("Update verified and ready.")
                Button(onClick = install) { Text("Install update") }
                OutlinedButton(onClick = discard) { Text("Discard download") }
            }
            UpdateState.PermissionRequired -> {
                Status("Allow installs from this app in system settings, then return and tap Install again.")
                Button(onClick = openSettings) { Text("Open install settings") }
                OutlinedButton(onClick = install) { Text("Install update") }
                OutlinedButton(onClick = discard) { Text("Discard download") }
            }
            UpdateState.InstallerOpened -> Status("Installer opened. Installation is not yet confirmed.")
            is UpdateState.Error -> { Status(state.message); Button(onClick = check) { Text("Try again") } }
        }
    }
}
@Composable private fun Status(message: String) {
    Text(message, Modifier.semantics { liveRegion = LiveRegionMode.Polite })
}

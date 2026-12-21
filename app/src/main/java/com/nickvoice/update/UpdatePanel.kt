package com.nickvoice.update

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

@Composable
fun UpdatePanel(state: UpdateState, currentVersionCode: Long, targetVersionCode: Long?,
                check: () -> Unit, download: () -> Unit,
                cancel: () -> Unit, discard: () -> Unit, install: () -> Unit, openSettings: () -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    val available = state is UpdateState.Available
    LaunchedEffect(available) {
        if (available) expanded = UpdatePanelState.expanded(expanded, UpdatePanelEvent.OFFER_AVAILABLE)
    }
    Card(Modifier.fillMaxWidth()) {
      Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("App updates", style = MaterialTheme.typography.titleMedium)
        Text("Installed: $currentVersionCode · Target: ${targetVersionCode ?: "not checked"}")
        Text(UpdatePanelState.summary(state))
        OutlinedButton(onClick = { expanded = UpdatePanelState.expanded(expanded, UpdatePanelEvent.TOGGLE) }) {
            Text(if (expanded) "Hide update details" else "Show update details")
        }
        if (expanded) when (state) {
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
}
@Composable private fun Status(message: String) {
    Text(message, Modifier.semantics { liveRegion = LiveRegionMode.Polite })
}

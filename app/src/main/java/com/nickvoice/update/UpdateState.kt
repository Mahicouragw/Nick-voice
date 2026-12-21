package com.nickvoice.update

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
enum class UpdatePanelEvent { TOGGLE, OFFER_AVAILABLE }
object UpdatePanelState {
    fun expanded(current: Boolean, event: UpdatePanelEvent): Boolean = when (event) {
        UpdatePanelEvent.TOGGLE -> !current
        UpdatePanelEvent.OFFER_AVAILABLE -> true
    }
    fun summary(state: UpdateState): String = when (state) {
        UpdateState.Idle -> "Not checked"
        UpdateState.Checking -> "Checking"
        is UpdateState.Available -> "Metadata verified; APK not downloaded"
        is UpdateState.Downloading -> "Downloading; verification pending"
        UpdateState.Ready -> "APK checksum and certificate match checked"
        UpdateState.PermissionRequired -> "Verified; install permission needed"
        UpdateState.InstallerOpened -> "Installer opened; installation not confirmed"
        is UpdateState.Error -> "Update unavailable"
    }
}

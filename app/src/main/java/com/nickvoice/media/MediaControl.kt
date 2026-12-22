package com.nickvoice.media

import android.content.ComponentName
import android.content.Context
import android.media.MediaMetadata
import android.media.session.MediaSessionManager
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.SystemClock
import android.service.notification.NotificationListenerService
import com.nickvoice.accessibility.AccessibilityActionExecutor
import com.nickvoice.accessibility.NickAccessibilityService
import com.nickvoice.agent.MediaAction
import com.nickvoice.agent.MediaRequest
import com.nickvoice.agent.ToolResult
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/** Access is opt-in in system settings. No notification content is read or stored. */
class MediaNotificationListener : NotificationListenerService() {
    companion object {
        private val state = MutableStateFlow(false)
        val connected: StateFlow<Boolean> = state
    }
    override fun onListenerConnected() { super.onListenerConnected(); state.value = true }
    override fun onListenerDisconnected() { state.value = false; super.onListenerDisconnected() }
    override fun onDestroy() { state.value = false; super.onDestroy() }
}

data class MediaChoice(val token: MediaSession.Token, val label: String, val playing: Boolean)
sealed interface MediaOutcome {
    data class Done(val result: ToolResult) : MediaOutcome
    data class Choose(val choices: List<MediaChoice>) : MediaOutcome
}
class MediaControl(private val context: Context) {
    fun execute(request: MediaRequest, selected: MediaSession.Token? = null): MediaOutcome = try {
        executeChecked(request, selected)
    } catch (_: SecurityException) {
        MediaOutcome.Done(ToolResult.NeedsUser("Media permission was revoked. Check system settings."))
    } catch (_: RuntimeException) {
        MediaOutcome.Done(ToolResult.Failed("The media session is no longer available."))
    }

    private fun executeChecked(request: MediaRequest, selected: MediaSession.Token?): MediaOutcome {
        fun done(result: ToolResult) = MediaOutcome.Done(result)
        if (!MediaNotificationListener.connected.value)
            return done(ToolResult.NeedsUser("Enable notification access for Nick Voice to control media sessions."))
        val manager = context.getSystemService(Context.MEDIA_SESSION_SERVICE) as MediaSessionManager
        val sessions = try {
            manager.getActiveSessions(ComponentName(context, MediaNotificationListener::class.java))
        } catch (_: SecurityException) {
            return done(ToolResult.NeedsUser("Notification access is unavailable. Check system settings."))
        }.filter { controller ->
            val state = controller.playbackState?.state
            state == PlaybackState.STATE_PLAYING || state == PlaybackState.STATE_PAUSED
        }
        if (sessions.isEmpty()) return done(ToolResult.NeedsUser("No active media session. Open a media app and start playback first."))
        val controller = if (selected != null) {
            sessions.singleOrNull { it.sessionToken == selected }
                ?: return done(ToolResult.NeedsUser("That media session ended. Please try again."))
        } else {
            val index = MediaSelection.automaticIndex(sessions.map { it.playbackState?.state == PlaybackState.STATE_PLAYING }, request.action)
            if (index == null) {
                val choices = sessions.map { session ->
                    val label = try {
                        @Suppress("DEPRECATION")
                        val info = context.packageManager.getApplicationInfo(session.packageName, 0)
                        context.packageManager.getApplicationLabel(info).toString()
                    } catch (_: Exception) { session.packageName }
                    MediaChoice(session.sessionToken, label.replace(Regex("[\\p{Cntrl}]"), " ").take(80), session.playbackState?.state == PlaybackState.STATE_PLAYING)
                }
                return MediaOutcome.Choose(choices)
            }
            sessions[index]
        }
        val playback = controller.playbackState ?: return done(ToolResult.NeedsUser("Playback status is unavailable."))
        if (playback.state != PlaybackState.STATE_PLAYING && playback.state != PlaybackState.STATE_PAUSED)
            return done(ToolResult.NeedsUser("The media session changed. Please try again."))
        val action = if (request.action == MediaAction.TOGGLE) {
            if (playback.state == PlaybackState.STATE_PLAYING) MediaAction.PAUSE else MediaAction.PLAY
        } else request.action
        val flag = when (action) {
            MediaAction.PLAY -> PlaybackState.ACTION_PLAY
            MediaAction.PAUSE -> PlaybackState.ACTION_PAUSE
            MediaAction.NEXT -> PlaybackState.ACTION_SKIP_TO_NEXT
            MediaAction.PREVIOUS -> PlaybackState.ACTION_SKIP_TO_PREVIOUS
            MediaAction.SEEK_FORWARD, MediaAction.SEEK_BACKWARD -> PlaybackState.ACTION_SEEK_TO
            MediaAction.TOGGLE -> return done(ToolResult.Failed("Playback state is unavailable."))
        }
        if (playback.actions and flag == 0L) {
            val service = NickAccessibilityService.connected.value
            return done(service?.let { AccessibilityActionExecutor(it).mediaFallback(controller.packageName, action) }
                ?: ToolResult.NeedsUser("The media app does not expose that action; accessibility fallback is unavailable."))
        }
        return done(try {
            val controls = controller.transportControls
            when (action) {
                MediaAction.PLAY -> controls.play()
                MediaAction.PAUSE -> controls.pause()
                MediaAction.NEXT -> controls.skipToNext()
                MediaAction.PREVIOUS -> controls.skipToPrevious()
                MediaAction.SEEK_FORWARD, MediaAction.SEEK_BACKWARD -> {
                    if (request.seconds !in 1..600 || playback.position < 0) return done(ToolResult.NeedsUser("Seek position is unavailable."))
                    val duration = controller.metadata?.getLong(MediaMetadata.METADATA_KEY_DURATION) ?: 0L
                    if (duration <= 0) return done(ToolResult.NeedsUser("This media does not expose a seekable duration."))
                    val elapsed = if (playback.state == PlaybackState.STATE_PLAYING && playback.lastPositionUpdateTime > 0)
                        (SystemClock.elapsedRealtime() - playback.lastPositionUpdateTime).coerceAtLeast(0) else 0
                    val position = (playback.position + (elapsed * playback.playbackSpeed).toLong()).coerceIn(0, duration)
                    val delta = request.seconds * 1000L * if (action == MediaAction.SEEK_FORWARD) 1 else -1
                    controls.seekTo((position + delta).coerceIn(0, duration))
                }
                MediaAction.TOGGLE -> return done(ToolResult.Failed("Playback state is unavailable."))
            }
            ToolResult.Accepted("Media action requested; the app may take a moment to respond.")
        } catch (_: SecurityException) { ToolResult.NeedsUser("Media permission was revoked.") }
          catch (_: RuntimeException) { ToolResult.Failed("The media session is no longer available.") })
    }
}

package com.nick.bridge

import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

/**
 * One tap in the notification shade = connect or disconnect.
 *
 * No app to open, no settings to remember: the tile is the whole "control
 * panel", because the real one is on the server and opens in a browser.
 */
class NickTile : TileService() {

    override fun onStartListening() = render()

    /**
     * One tap talks to Nick, from anywhere.
     *
     * The tile is the only control that exists on every screen of every app: pull the shade
     * down, tap Nick, speak. Tapping it while connected starts listening rather than
     * disconnecting — disconnecting was the surprise, since nobody taps a tile to turn an
     * assistant off mid-thought. A long press still stops the connection.
     */
    override fun onClick() {
        if (NickLink.isConnected()) {
            VoiceService.kick("the quick settings tile")
        } else {
            NickLink.pair(this, NickPrefs.url(this) ?: return)
        }
        render()
    }

    override fun onLongClick() {
        if (NickLink.isConnected()) NickLink.stop()
        render()
    }

    private fun render() {
        val tile = qsTile ?: return
        tile.state = if (NickLink.isConnected()) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
        tile.label = "Nick"
        tile.contentDescription = when (NickLink.current()) {
            "connected" -> "Nick is connected"
            "connecting" -> "Nick is connecting"
            else -> "Nick is offline"
        }
        tile.updateTile()
    }
}

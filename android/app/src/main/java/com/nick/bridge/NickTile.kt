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

    override fun onClick() {
        if (NickLink.isConnected()) NickLink.stop() else NickLink.pair(this, NickPrefs.url(this) ?: return)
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

package com.nick.bridge

import android.content.Context

/**
 * The connection, owned by the process rather than by a screen.
 *
 * Why this exists: the old app created its WebSocket inside MainActivity, so
 * closing the app killed the link and "always listening" was a lie. Android
 * keeps an *enabled accessibility service* alive and restarts it after a reboot,
 * so that service is the natural host — no boot receiver, no foreground-service
 * type games, nothing for the user to remember.
 *
 * The state callback is additive: whatever UI is on screen subscribes and
 * updates; if nothing is, the connection doesn't care.
 */
object NickLink {
    @Volatile private var client: NickClient? = null
    @Volatile private var state: String = "offline"
    /** when the client being started was created, so a resume cannot restart it */
    @Volatile private var startedAt: Long = 0L

    /** The session this phone is the device of, as told by the server's welcome. */
    @Volatile var session: String? = null

    private val listeners = mutableSetOf<(String) -> Unit>()

    /** "connected" over the socket, or "connected (HTTP)" over the fallback, both count. */
    fun isConnected(): Boolean = state == "connected" || state == "connected (HTTP)"

    fun current(): String = state

    fun watch(fn: (String) -> Unit) {
        listeners.add(fn)
        fn(state)
    }

    fun unwatch(fn: (String) -> Unit) {
        listeners.remove(fn)
    }

    /** Report something that happened outside the socket (a crash, a refusal). */
    fun note(text: String) = set(text)

    private fun set(next: String) {
        state = next
        listeners.toList().forEach { runCatching { it(next) } }
    }

    /** Connect (or reconnect) using the URL saved on this device. */
    fun start(ctx: Context): Boolean {
        if (NickPrefs.url(ctx) == null) return false
        // a client that exists but is not connected is not "already started" —
        // that early return was how a dead link stayed dead until a restart
        val existing = client
        if (existing != null) {
            if (existing.isConnected()) return true
            // still on its way in? leave it alone: onStart() runs on every resume,
            // and tearing down a handshake that is going well is its own bug
            val inFlight = state.startsWith("connecting") && System.currentTimeMillis() - startedAt < 40_000
            if (inFlight) return true
            runCatching { existing.disconnect() }
            client = null
        }
        set("connecting")
        tickFrom(System.currentTimeMillis())
        // resolving may hit the network (asking an unlocked server for its token),
        // so it must not run on the thread that draws the screen
        Thread {
            val url = NickPrefs.resolve(ctx)
            if (url == null) {
                set("offline: no URL saved")
                return@Thread
            }

            // Ask the server something cheap first. A socket that never opens has
            // two very different causes — a host that is asleep, or a deploy that
            // refuses — and they need different sentences.
            // Sixty seconds, not twelve: a free Render instance that has spun down takes
            // thirty to sixty seconds to answer its first request, and calling that dead
            // after twelve was declaring a healthy server offline.
            val health = AgentHttp.probe(AgentHttp.base(url) + "/api/health", 60)
            if (!health.startsWith("HTTP 2")) {
                set("offline: the server did not answer /api/health ($health) — a free-tier server sleeps; open the console URL in Chrome once to wake it")
                client = null
                Thread.sleep(4_000)
                if (state.startsWith("offline")) start(ctx)
                return@Thread
            }

            val c = NickClient(url) { s -> set(s) }
            client = c
            startedAt = System.currentTimeMillis()
            c.connect()
        }.start()
        return true
    }

    /**
     * While a connect is in flight, say how long it has been in flight. A still
     * "connecting…" is indistinguishable from a frozen app, and this server runs
     * on a free tier that sleeps.
     */
    private fun tickFrom(startedAt: Long) {
        Thread {
            while (true) {
                Thread.sleep(5_000)
                val state = state
                if (state != "connecting") return@Thread
                val seconds = ((System.currentTimeMillis() - startedAt) / 1000).toInt()
                if (seconds >= 80) {
                    set("offline: still nothing after ${seconds}s — the free tier may be asleep; open the console URL in Chrome once to wake it")
                    return@Thread
                }
                if (seconds >= 6) set("connecting… ${seconds}s")
            }
        }.apply { isDaemon = true }.start()
    }

    fun stop() {
        client?.disconnect()
        client = null
        set("offline")
    }

    /** For the pairing screen: save then connect in one step. */
    fun pair(ctx: Context, rawUrl: String) {
        NickPrefs.setUrl(ctx, NickPrefs.normalise(rawUrl))
        stop()
        start(ctx)
    }
}

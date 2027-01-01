package com.nick.bridge

import android.os.Handler
import android.os.Looper
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * Where frames go.
 *
 * A socket and a POST body are the same thing to the agent — the same JSON, the
 * same handler, the same results. Pretending otherwise is what made "connecting"
 * a state the phone could sit in forever.
 */
interface Wire {
    fun send(text: String)
    val alive: Boolean
}

/**
 * One conversation, two transports.
 *
 * The socket is preferred: it is one connection, it is instant, and the server
 * pushes actions the moment the agent decides on one. But a socket can fail in a
 * way that has no error: the TCP connection is accepted and the Upgrade handshake
 * is swallowed by something in the middle — a proxy, a sleeping free-tier host
 * that woke up mid-request. Nothing times out, nothing throws, and the app says
 * "connecting" until the person gives up. That is a bug in the *design*, not in
 * the network.
 *
 * So: if the socket is not welcomed quickly, the identical JSON goes out as
 * `POST /api/bridge/http`, which carries what the phone has to say and waits for
 * what the server has to say. Two transports, one protocol, and no state where
 * the app is neither connected nor explains why.
 */
class NickClient(
    private val url: String,
    private val onState: (String) -> Unit,
) {
    private companion object {
        /** verbs that mean "take a picture of the person holding the phone" */
        val CAMERA_VERBS = setOf("camera", "look_at_me", "see_me")

        /** verbs whose answer should carry the screen as a picture */
        val LOOK_VERBS = setOf("look", "screenshot", "spotlight")

        /** how long a socket gets to say hello before the fallback takes over */
        const val SOCKET_GRACE_MS = 9_000L

        /** how long a poll waits when there is nothing to send */
        const val POLL_WAIT_MS = 1_200
    }

    private val main = Handler(Looper.getMainLooper())
    private val http = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        // a free-tier server that is asleep takes ~50s to wake, but a handshake
        // that never completes must not be allowed to hang: without this, an
        // invisible stall looks exactly like a slow network, forever
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(25, TimeUnit.SECONDS)
        .writeTimeout(20, TimeUnit.SECONDS)
        .build()

    private val json = "application/json; charset=utf-8".toMediaType()
    private val lock = Any()
    private val outgoing = mutableListOf<String>()

    /** "ws" or "http" — which one is carrying this conversation right now */
    @Volatile private var mode = "ws"

    /** the server's first frame, so "connected" means the server agreed */
    @Volatile private var welcomed = false
    @Volatile private var connected = false
    @Volatile private var stopped = false
    private var socket: WebSocket? = null
    private var pump: Thread? = null
    private var failures = 0

    /** the wire the *current* action results must go back on */
    @Volatile private var wire: Wire? = null

    /** where the fallback POSTs go, derived from the socket URL */
    private val endpoint: String = httpEndpointOf(url)

    fun connect() {
        stopped = false
        mode = "ws"
        failures = 0
        onState("connecting")
        openSocket()

        // the guard that turns "connecting" into a sentence: if the server has not
        // said hello in 9s the socket is not going to be the transport
        main.postDelayed({
            if (!welcomed && !stopped && mode == "ws") {
                socket?.cancel()
                startHttp("the socket did not say hello in ${SOCKET_GRACE_MS / 1000}s")
            }
        }, SOCKET_GRACE_MS)
    }

    fun disconnect() {
        stopped = true
        connected = false
        wire = null
        socket?.close(1000, "bye")
        socket = null
        pump?.interrupt()
        pump = null
    }

    fun isConnected() = connected

    /* ------------------------------------------------------------- the socket */

    private fun openSocket() {
        val req = Request.Builder().url(url).build()
        socket = http.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(ws: WebSocket, response: Response) {
                if (stopped) { ws.close(1000, "bye"); return }
                // The socket is open, but the server has not agreed to the session yet.
                // "connected" is a claim that the server said welcome — not that TCP did.
                connected = false
                welcomed = false
                failures = 0
                val w = WsWire(ws)
                wire = w
                onState("connecting — socket open, waiting for welcome")

                // Android said the socket is open; if the server never says hello,
                // this is not a network problem and it must not stay silent
                main.postDelayed({
                    if (!welcomed && !stopped && mode == "ws") {
                        startHttp("the socket opened but the server never said hello")
                    }
                }, 20_000)

                w.send(
                    JSONObject().apply {
                        put("type", "hello")
                        put("protocol", 1)
                        put("device", "${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL}")
                        put("media", MediaIndex.json())
                    }.toString(),
                )
                pushScreen(w)
            }

            override fun onMessage(ws: WebSocket, text: String) = onText(text, WsWire(ws))

            override fun onFailure(ws: WebSocket, t: Throwable, r: Response?) {
                connected = false
                if (stopped) return
                wire = null
                // "offline" told nobody anything. The handshake status does:
                // 401 means the token is wrong, 404 means the path is wrong, and
                // neither of those is fixed by having a better wifi signal.
                val code = r?.code ?: 0
                val why = when {
                    code == 401 -> "the server rejected the token (401)"
                    code == 404 -> "no /bridge on that host (404) — check the URL"
                    code == 403 -> "forbidden (403)"
                    code in 500..599 -> "the server failed on that request ($code)"
                    else -> t.message ?: "could not reach the host"
                }
                if (mode != "ws") return
                failures += 1
                // A locked deploy will never open, and retrying it forever is what
                // looks like a hung app. Say it, and switch transports once.
                if (code == 401 || failures >= 2) {
                    startHttp(why)
                } else {
                    onState("offline: $why — retrying")
                    main.postDelayed({ if (!stopped && mode == "ws") openSocket() }, 3_000)
                }
            }

            override fun onClosed(ws: WebSocket, code: Int, reason: String) {
                connected = false
                welcomed = false
                wire = null
                if (stopped || mode != "ws") return
                // A socket that closes after it worked must come back by itself: the phone
                // is still paired, and waiting for the person to reopen the app is not a
                // connection, it is a dead link that still says connected.
                failures += 1
                onState("offline: the connection closed — reconnecting")
                main.postDelayed({ if (!stopped && mode == "ws") openSocket() }, (2_000L * failures).coerceAtMost(8_000L))
            }
        })
    }

    private inner class WsWire(private val ws: WebSocket) : Wire {
        override fun send(text: String) {
            runCatching { ws.send(text) }
        }
        override val alive: Boolean get() = !stopped && mode == "ws"
    }

    /* ------------------------------------------------------ the HTTP fallback */

    /**
     * The same messages in a POST body.
     *
     * One loop: carry anything the phone wants to say, wait up to a second for
     * anything the server wants to say, repeat. If there is something to send the
     * wait is zero, so a reply is never stuck behind a poll.
     */
    private fun startHttp(why: String) {
        if (stopped || mode == "http") return
        mode = "http"
        onState("connecting — $why; using HTTP instead of a socket")
        val w = object : Wire {
            override fun send(text: String) {
                synchronized(lock) { outgoing.add(text) }
            }
            override val alive: Boolean get() = !stopped && mode == "http"
        }
        wire = w

        // the server learns who this phone is from the same hello as always
        w.send(
            JSONObject().apply {
                put("type", "hello")
                put("protocol", 1)
                put("device", "${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL}")
                put("media", MediaIndex.json())
            }.toString(),
        )
        pushScreen(w)

        val thread = Thread {
            while (!stopped) {
                val batch: List<String> = synchronized(lock) {
                    val copy = outgoing.toList()
                    outgoing.clear()
                    copy
                }
                val body = JSONObject().apply {
                    put("in", JSONArray(batch))
                    put("wait", if (batch.isEmpty()) POLL_WAIT_MS else 0)
                }
                val req = Request.Builder()
                    .url(endpoint)
                    .post(body.toString().toRequestBody(json))
                    .build()
                try {
                    http.newCall(req).execute().use { response ->
                        val text = response.body?.string().orEmpty()
                        if (!response.isSuccessful) {
                            connected = false
                            onState(
                                if (response.code == 401) {
                                    stopped = true
                                    "offline: the server rejected this phone (401) — the bridge is locked"
                                } else {
                                    "offline: the phone channel answered HTTP ${response.code} — retrying"
                                },
                            )
                            if (!stopped) Thread.sleep(1_500)
                            return@use
                        }
                        val obj = JSONObject(text)
                        val session = obj.optString("session")
                        if (session.isNotBlank()) NickLink.session = session
                        if (!welcomed) {
                            welcomed = true
                            connected = true
                            onState("connected (HTTP)")
                        }
                        val frames = obj.optJSONArray("out") ?: JSONArray()
                        for (i in 0 until frames.length()) onText(frames.get(i).toString(), w)
                    }
                } catch (e: InterruptedException) {
                    return@Thread
                } catch (e: Exception) {
                    connected = false
                    onState("offline: ${e.message ?: "no answer"} — retrying")
                    runCatching { Thread.sleep(1_500) }
                }
            }
        }
        thread.isDaemon = true
        thread.name = "nick-http-bridge"
        pump = thread
        thread.start()
    }

    /* ---------------------------------------------------------------- protocol */

    private fun onText(text: String, from: Wire) {
        val msg = try { JSONObject(text) } catch (_: Exception) { return }
        when (msg.optString("type")) {
            "welcome" -> {
                welcomed = true
                connected = true
                // the server tells us which session we are attached to; the talk
                // screen sends it back so a spoken goal runs here, on this phone,
                // instead of on a fresh simulator
                val session = msg.optString("session")
                if (session.isNotBlank()) NickLink.session = session
                pushScreen(from)
            }
            "action" -> handleAction(from, msg)
        }
    }

    private fun handleAction(w: Wire, msg: JSONObject) {
        val id = msg.optInt("id", -1)
        val action = msg.optJSONObject("action")
        val service = NickAccessibilityService.instance
        if (action == null || service == null) {
            w.send(result(id, false, "the accessibility service is not running", null).toString())
            return
        }

        // "camera" is not a tap: it is five seconds of Camera2 and a JPEG. Doing
        // that on the main thread would freeze the phone (and trip an ANR), so it
        // gets its own thread and the reply waits for it.
        val verb = action.optString("verb")
        if (verb in CAMERA_VERBS) {
            lookThroughCamera(w, id, service)
            return
        }

        // Accessibility calls must run on the main thread. A gesture answers later on that
        // same thread, so the result arrives as a callback — never as a blocking wait.
        main.post {
            service.perform(action) { (ok, note) ->
                // give the UI a beat to settle, then report what the screen looks like now
                main.postDelayed({
                    val screen = try { service.snapshot() } catch (_: Exception) { null }
                    // only the verbs that asked to look pay for a JPEG
                    val frame = if (verb in LOOK_VERBS) ScreenCaptureService.frameDataUrl() else null
                    w.send(result(id, ok, note, screen, frame, if (frame != null) "screen" else null).toString())
                }, 250)
            }
        }
    }

    /** One selfie frame, off the main thread, answered honestly either way. */
    private fun lookThroughCamera(w: Wire, id: Int, service: NickAccessibilityService) {
        CameraPeek.request(service) { frame, why ->
            main.post {
                val screen = try { service.snapshot() } catch (_: Exception) { null }
                if (frame == null) {
                    w.send(result(id, false, "camera: ${why ?: "no frame came back"}", screen).toString())
                } else {
                    w.send(result(id, true, "camera frame attached", screen, frame, "camera").toString())
                }
            }
        }
    }

    private fun pushScreen(w: Wire) {
        val service = NickAccessibilityService.instance ?: return
        main.post {
            val screen = try { service.snapshot() } catch (_: Exception) { null } ?: return@post
            w.send(JSONObject().put("type", "screen").put("screen", screen).toString())
        }
    }

    private fun result(
        id: Int,
        ok: Boolean,
        note: String,
        screen: JSONObject?,
        frame: String? = null,
        frameSource: String? = null,
    ): JSONObject = JSONObject().apply {
        put("type", "result")
        put("id", id)
        put("ok", ok)
        put("note", note)
        if (screen != null) put("screen", screen)
        // the vision fallback: only attached when the action asked to look
        if (frame != null) {
            put("frame", frame)
            put("frameSource", frameSource ?: "screen")
        }
    }
}

/**
 * wss://host/bridge?token=x  →  https://host/api/bridge/http?token=x
 *
 * Same host, same token, same JSON — just a request that some networks agree to
 * carry when they will not carry an upgrade.
 */
private fun httpEndpointOf(raw: String): String {
    val withoutQuery = raw.substringBefore('?')
    val query = raw.substringAfter('?', "")
    val token = Regex("(?:^|&)token=([^&]+)").find(query)?.groupValues?.get(1)
    val scheme = when {
        withoutQuery.startsWith("wss://") || withoutQuery.startsWith("https://") -> "https://"
        withoutQuery.startsWith("ws://") || withoutQuery.startsWith("http://") -> "http://"
        else -> "https://"
    }
    val host = withoutQuery.substringAfter("://", withoutQuery).substringBefore('/')
    val suffix = if (token != null) "?token=$token" else ""
    return scheme + host + "/api/bridge/http" + suffix
}

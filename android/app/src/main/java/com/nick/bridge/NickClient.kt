package com.nick.bridge

import android.os.Handler
import android.os.Looper
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * One socket, one protocol, same JSON as the simulator.
 *
 * Everything the server says arrives here as {type:"action"}; everything the
 * phone says goes back as {type:"result" | "screen"} with a fresh snapshot
 * attached. The agent never polls — it sends an action and awaits the result,
 * which keeps the phone's cost at exactly one tree walk per action.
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
    }

    private val main = Handler(Looper.getMainLooper())
    private val http = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        // a free-tier server that is asleep takes ~50s to wake. Waiting forever
        // is what made the app look frozen; 25s then a sentence is kinder.
        .connectTimeout(25, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.SECONDS)
        .build()
    /** the server's first frame, so "connected" means the server agreed */
    @Volatile private var welcomed = false
    private var socket: WebSocket? = null
    @Volatile private var connected = false
    /** set by disconnect() so a late onFailure cannot start a reconnect loop */
    @Volatile private var stopped = false

    fun connect() {
        stopped = false
        onState("connecting")
        val req = Request.Builder().url(url).build()
        socket = http.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(ws: WebSocket, response: Response) {
                connected = true
                welcomed = false
                onState("connected")

                // Android said the socket is open; if the server never says hello,
                // this is not a network problem and it must not stay silent
                main.postDelayed({
                    if (!welcomed && !stopped) {
                        onState("offline: the socket opened but the server never said hello — that deploy is older than this app (redeploy from main)")
                    }
                }, 20_000)
                ws.send(
                    JSONObject().apply {
                        put("type", "hello")
                        put("protocol", 1)
                        put("device", "${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL}")
                        put("media", MediaIndex.json())
                    }.toString(),
                )
                pushScreen(ws)
            }

            override fun onMessage(ws: WebSocket, text: String) {
                val msg = try { JSONObject(text) } catch (_: Exception) { return }
                when (msg.optString("type")) {
                    "welcome" -> {
                        welcomed = true
                        // the server tells us which session we are attached to; the
                        // talk screen sends it back so a spoken goal runs here, on
                        // this phone, instead of on a fresh simulator
                        val session = msg.optString("session")
                        if (session.isNotBlank()) NickLink.session = session
                        pushScreen(ws)
                    }
                    "action" -> handleAction(ws, msg)
                }
            }

            override fun onFailure(ws: WebSocket, t: Throwable, r: Response?) {
                connected = false
                if (stopped) return
                // "offline" told nobody anything. The handshake status does:
                // 401 means the token is wrong, 404 means the path is wrong, and
                // neither of those is fixed by having a better wifi signal.
                val code = r?.code ?: 0
                val why = when {
                    code == 401 -> "the server rejected the token (401) — paste the full URL from Settings → Setup"
                    code == 404 -> "no /bridge on that host (404) — check the URL"
                    code == 403 -> "forbidden (403)"
                    code in 500..599 -> "the server failed on that request ($code)"
                    else -> t.message ?: "could not reach the host"
                }
                onState("offline: $why")
                main.postDelayed({ if (!stopped) connect() }, 4000) // reconnect, quietly
            }

            override fun onClosed(ws: WebSocket, code: Int, reason: String) {
                connected = false
                onState("closed")
            }
        })
    }

    fun disconnect() {
        stopped = true
        connected = false
        socket?.close(1000, "bye")
        socket = null
    }

    private fun handleAction(ws: WebSocket, msg: JSONObject) {
        val id = msg.optInt("id", -1)
        val action = msg.optJSONObject("action")
        val service = NickAccessibilityService.instance
        if (action == null || service == null) {
            ws.send(result(id, false, "the accessibility service is not running", null).toString())
            return
        }

        // "camera" is not a tap: it is five seconds of Camera2 and a JPEG. Doing
        // that on the main thread would freeze the phone (and trip an ANR), so it
        // gets its own thread and the reply waits for it.
        val verb = action.optString("verb")
        if (verb in CAMERA_VERBS) {
            lookThroughCamera(ws, id, service)
            return
        }

        // Accessibility calls must run on the main thread.
        main.post {
            val (ok, note) = service.perform(action)
            // give the UI a beat to settle, then report what the screen looks like now
            main.postDelayed({
                val screen = try { service.snapshot() } catch (_: Exception) { null }
                // only the verbs that asked to look pay for a JPEG
                val frame = if (verb in LOOK_VERBS) ScreenCaptureService.frameDataUrl() else null
                ws.send(result(id, ok, note, screen, frame, if (frame != null) "screen" else null).toString())
            }, 250)
        }
    }

    /** One selfie frame, off the main thread, answered honestly either way. */
    private fun lookThroughCamera(ws: WebSocket, id: Int, service: NickAccessibilityService) {
        CameraPeek.request(service) { frame, why ->
            main.post {
                val screen = try { service.snapshot() } catch (_: Exception) { null }
                if (frame == null) {
                    ws.send(result(id, false, "camera: ${why ?: "no frame came back"}", screen).toString())
                } else {
                    ws.send(result(id, true, "camera frame attached", screen, frame, "camera").toString())
                }
            }
        }
    }

    private fun pushScreen(ws: WebSocket) {
        val service = NickAccessibilityService.instance ?: return
        main.post {
            val screen = try { service.snapshot() } catch (_: Exception) { null } ?: return@post
            ws.send(JSONObject().put("type", "screen").put("screen", screen).toString())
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

    fun isConnected() = connected
}

package com.nick.bridge

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * Talking to the agent from the phone.
 *
 * The console does this with `fetch` and a cookie. A phone has no cookie — it is
 * the *device* of a session, at the other end of a WebSocket. So it sends the
 * session id the bridge handed it in `welcome`, in `x-nick-session`, and the
 * server runs the goal in that session. Without the header, every sentence said
 * into the phone would have created a new session with a simulator inside, and
 * the agent would have driven a fake phone while the real one sat there.
 *
 * `/api/run` answers with one JSON object per line, so this streams rather than
 * waits: the first line arrives before the last action has landed.
 */
object AgentHttp {

    private val json = "application/json".toMediaType()

    private val http = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        // a run can think for a while; the connection is the thing to keep alive,
        // not the gap between two lines
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    /** The web console's base URL, derived from the bridge URL the app already has. */
    fun base(wsUrl: String): String = wsUrl
        .replaceFirst("wss://", "https://")
        .replaceFirst("ws://", "http://")
        .substringBefore("/bridge")
        .trimEnd('/')

    /**
     * Blocking. Calls [onEvent] for each line the server writes, on the calling
     * thread — do not call this on the main thread.
     */
    fun run(
        base: String,
        session: String?,
        goal: String,
        onEvent: (JSONObject) -> Unit,
        onError: (String) -> Unit,
    ) {
        val request = Request.Builder()
            .url("$base/api/run")
            .post(JSONObject().put("goal", goal).toString().toRequestBody(json))
            .apply { if (!session.isNullOrBlank()) header("x-nick-session", session) }
            .build()

        try {
            http.newCall(request).execute().use { response ->
                if (!response.isSuccessful) {
                    val hint = when (response.code) {
                        429 -> "Nick is already doing something — wait or press Stop."
                        else -> "the server answered ${response.code}"
                    }
                    onError(hint)
                    return
                }
                val source = response.body?.source()
                if (source == null) {
                    onError("the server sent nothing")
                    return
                }
                while (true) {
                    val line = source.readUtf8Line() ?: break
                    if (line.isBlank()) continue
                    val event = runCatching { JSONObject(line) }.getOrNull() ?: continue
                    onEvent(event)
                }
            }
        } catch (e: Exception) {
            onError(e.message ?: "could not reach the server")
        }
    }

    /**
     * One cheap GET, so the app can tell "the host is asleep" from "the socket was
     * refused" before it starts explaining. Blocking; call off the main thread.
     */
    fun probe(url: String, timeoutSeconds: Long = 12): String {
        val client = OkHttpClient.Builder()
            .connectTimeout(timeoutSeconds, TimeUnit.SECONDS)
            .readTimeout(timeoutSeconds, TimeUnit.SECONDS)
            .build()
        val started = System.currentTimeMillis()
        return try {
            client.newCall(Request.Builder().url(url).build()).execute().use { response ->
                "HTTP ${response.code} in ${System.currentTimeMillis() - started}ms"
            }
        } catch (e: Exception) {
            "${e.javaClass.simpleName}: ${e.message ?: "no answer"}"
        }
    }

    /** Answer a confirmation pause. Blocking; call off the main thread. */
    fun approve(base: String, session: String?, id: String, approve: Boolean): Result<Unit> = runCatching {
        val request = Request.Builder()
            .url("$base/api/confirm")
            .post(JSONObject().put("id", id).put("approve", approve).toString().toRequestBody(json))
            .apply { if (!session.isNullOrBlank()) header("x-nick-session", session) }
            .build()
        http.newCall(request).execute().use { response ->
            if (!response.isSuccessful) error("confirmation refused (${response.code})")
        }
    }

    /** Stop whatever is running in this session. */
    fun stop(base: String, session: String?): Result<Unit> = runCatching {
        val request = Request.Builder()
            .url("$base/api/stop")
            .post("{}".toRequestBody(json))
            .apply { if (!session.isNullOrBlank()) header("x-nick-session", session) }
            .build()
        http.newCall(request).execute().use { response ->
            if (!response.isSuccessful) error("stop failed (${response.code})")
        }
    }
}

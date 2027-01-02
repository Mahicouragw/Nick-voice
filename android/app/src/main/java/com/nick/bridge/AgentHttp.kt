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

    /**
     * Wake a sleeping host before it is needed.
     *
     * A free host spins down when nobody knocks; the first request after that takes forty or
     * fifty seconds, and to the person holding the phone Nick is simply broken. One cheap GET
     * when the app opens, and one when the name is heard, means the knock has usually landed
     * before the sentence does. Fire and forget: a warm-up that fails is not an error.
     */
    fun warm(base: String) {
        val client = OkHttpClient.Builder()
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .build()
        runCatching {
            client.newCall(Request.Builder().url("$base/api/health").build()).enqueue(
                object : okhttp3.Callback {
                    override fun onFailure(call: okhttp3.Call, e: java.io.IOException) = Unit
                    override fun onResponse(call: okhttp3.Call, response: okhttp3.Response) {
                        response.close()
                    }
                },
            )
        }
    }

    /**
     * The free allowance, in words the Settings screen can print.
     *
     * "5 h 12 min left this week" or "used up — it comes back on Monday": the sentence is
     * built on the server so the phone, the console and the limit itself cannot disagree.
     */
    fun usage(base: String): String = try {
        http.newCall(Request.Builder().url("$base/api/usage").build()).execute().use { response ->
            val body = response.body?.string().orEmpty()
            if (!response.isSuccessful || body.isBlank()) "could not read the free time" else {
                val json = JSONObject(body)
                json.optString("sentence").ifBlank { "could not read the free time" }
            }
        }
    } catch (e: Exception) {
        "could not read the free time (${e.javaClass.simpleName})"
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

    /**
     * Ask the server to turn one short WAV clip into words for the online wake word.
     *
     * Returns null when the request failed (no network, no speech key); an empty string is a
     * successful answer that contained no words, which is different and must not trigger a
     * back-off. Short timeouts on purpose: the wake loop is waiting on this.
     */
    fun transcribe(base: String, wav: ByteArray, wake: String = "", lang: String = ""): String? {
        val http = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .build()
        val query = buildList {
            if (wake.isNotBlank()) add("wake=" + java.net.URLEncoder.encode(wake, "UTF-8"))
            if (lang.isNotBlank()) add("lang=" + java.net.URLEncoder.encode(lang, "UTF-8"))
        }.joinToString("&").let { if (it.isBlank()) "" else "?$it" }
        return try {
            val request = Request.Builder()
                .url("$base/api/transcribe$query")
                .post(wav.toRequestBody("audio/wav".toMediaType()))
                .build()
            http.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return null
                val body = response.body?.string().orEmpty()
                if (body.isBlank()) return ""
                JSONObject(body).optString("text", "").trim()
            }
        } catch (_: Exception) {
            null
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

/**
 * One line, on the screen the person opens on purpose: does the server see a model,
 * which one, and how old is the deploy.
 *
 * "I pasted the key in Render and it still says no key" is answered by these three
 * facts and by nothing else — and none of them are guesses.
 */
fun modelLine(base: String): String {
    return try {
        val client = OkHttpClient.Builder()
            .connectTimeout(12, java.util.concurrent.TimeUnit.SECONDS)
            .readTimeout(12, java.util.concurrent.TimeUnit.SECONDS)
            .build()
        client.newCall(Request.Builder().url("$base/api/health").build()).execute().use { response ->
            val body = response.body?.string().orEmpty()
            if (!response.isSuccessful || body.isBlank()) return "unknown (HTTP ${response.code})"
            val obj = org.json.JSONObject(body)
            val state = obj.optString("model", "?")
            val ids = obj.optJSONArray("providers")
            val names = buildList { if (ids != null) for (i in 0 until ids.length()) add(ids.getString(i)) }
            val commit = obj.optString("commit", "")
            val built = if (commit.isBlank()) "" else " · build $commit"
            val err = obj.optString("modelError", "")
            val why = when (err) {
                "auth" -> " · the key was REJECTED (fix or replace it)"
                "quota" -> " · the key is out of free quota today"
                // A 404 on a model name is not a dead key: the provider renamed its
                // catalogue and the app asked for last year's name. Saying "retired" made
                // four fresh keys look useless at once.
                "model" -> " · the model name is out of date (the server is choosing another)"
                "offline" -> " · the provider cannot be reached from the server"
                else -> ""
            }
            if (state == "online") "online (${names.joinToString(", ")})$built$why"
            else "basic — this server sees NO key$built. Paste GROQ_API_KEY in Render → Environment, then Manual Deploy"
        }
    } catch (e: Exception) {
        "${e.javaClass.simpleName}: ${e.message ?: "no answer"}"
    }
}

/**
 * Which of the pasted keys actually answers.
 *
 * "online (gemini, groq, openrouter, ollama)" means four keys reached the server. It
 * does not mean four of them work — a truncated key, a key for another service, an
 * exhausted free quota and a retired model all look identical from outside. This asks
 * the server to spend four tiny calls and say, per key, what happened.
 */
fun keysLine(base: String): String {
    return try {
        val client = OkHttpClient.Builder()
            .connectTimeout(25, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS)
            .build()
        client.newCall(Request.Builder().url("$base/api/model/check").build()).execute().use { response ->
            val body = response.body?.string().orEmpty()
            if (!response.isSuccessful || body.isBlank()) return "keys: unknown (HTTP ${response.code})"
            val obj = JSONObject(body)
            if (obj.optBoolean("busy", false)) return "keys: already being checked — ask again in a few seconds"
            if (!obj.optBoolean("configured", false)) return "keys: none reached this server"
            val results = obj.optJSONArray("results") ?: return "keys: none"
            val parts = buildList {
                for (i in 0 until results.length()) {
                    val r = results.getJSONObject(i)
                    val id = r.optString("id", "?")
                    when (r.optString("status", "")) {
                        "ok" -> {
                            val ms = r.optLong("ms", 0)
                            val model = r.optString("model", "").take(28)
                            add("$id ✓ ${ms}ms" + if (model.isBlank()) "" else " ($model)")
                        }
                        "auth" -> add("$id ✗ rejected")
                        "quota" -> add("$id ✗ quota used up")
                        "model" -> add("$id · key ok, model name out of date — tap Find a working model")
                        "offline" -> add("$id · cannot be reached from the server")
                        else -> add("$id ✗ no answer")
                    }
                }
            }
            // One line a person can act on: if *anything* answered, the brain works, and the
            // rest is housekeeping — not a reason to think the assistant is dead.
            val working = parts.filter { it.contains("✓") }
            val head = if (working.isEmpty()) "keys: " else "keys: the AI works (${working.joinToString(", ") { it.substringBefore(" ") }}) · "
            head + parts.joinToString(" · ")
        }
    } catch (e: Exception) {
        "keys: ${e.javaClass.simpleName}: ${e.message ?: "no answer"}"
    }
}

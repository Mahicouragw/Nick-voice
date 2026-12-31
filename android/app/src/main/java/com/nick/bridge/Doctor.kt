package com.nick.bridge

import android.content.Context
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Why is it not connecting?
 *
 * "It says connecting and it does not connect, and my internet is fine" is the
 * most expensive sentence in this project, because every answer to it was a
 * guess. This runs the four things that can be wrong, in order, and writes what
 * each one actually said:
 *
 *   1. is there a URL at all, and what does the app think it is
 *   2. does the host answer HTTP  (/api/health)
 *   3. is the bridge locked        (/api/bridge/token → 200 or 401)
 *   4. does the socket open, and does the server say hello
 *
 * The output goes to the same panel as the update log, so the next message can
 * be a screenshot instead of a description.
 */
object Doctor {

    fun run(ctx: Context, log: (String) -> Unit) {
        val saved = NickPrefs.url(ctx)
        log("app ${Updater.installedName(ctx)} (build ${Updater.installedCode(ctx)})")
        log("package: ${ctx.packageName}")
        // the identity Android actually compares when it refuses an update
        log("installed key: ${Updater.installedFingerprint(ctx)?.take(16) ?: "unknown"}…")
        log("state: ${NickLink.current()}${NickLink.session?.let { " · session $it" } ?: ""}")
        log("state: " + VoiceService.state.name.lowercase())
        log("ears: " + (if (VoiceService.running) "on" else "OFF — press \"Always listen\"") +
            " · wake word ${if (NickPrefs.wakeRequired(ctx)) "required" else "not required"} · ${VoiceService.diag}")
        log("ears detail: " + VoiceService.stats)
        log("live mode: " + if (NickPrefs.liveMode(ctx)) "on — the service owns the microphone" else "off")
        log("microphone: " + if (NickPrefs.micMuted(ctx)) "muted" else "on" +
            " · acknowledgement " + if (NickPrefs.speakAck(ctx)) "spoken" else "silent")
        log(Wake.summary())
        Wake.recent(14).forEach { log("  $it") }
        log("wake engine: " + WakeEngine.describe(ctx))
        log(
            "quiet ears: " + when {
                !NickPrefs.localEars(ctx) -> "switched off — the phone's speech service is used (it chimes)"
                WakeEngine.onDevice(ctx) ->
                    if (WakeEars.ready) "on-device ready · ${WakeEars.diag}" else "on-device · ${WakeEars.diag}"
                WakeCloud.ready || WakeCloud.engineActive() -> "online · ${WakeCloud.diag} · heard: \"${WakeCloud.heard}\""
                else -> WakeCloud.diag
            },
        )

        if (saved == null) {
            log("URL: none saved — press Connect on the first screen")
            return
        }
        val base = AgentHttp.base(saved)
        log("URL: ${mask(saved)}")
        log("base: $base")

        val client = OkHttpClient.Builder()
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .build()

        log("1/3 health: " + http(client, "$base/api/health"))
        // "I pasted the key and it still says no key": this single line answers it
        log("model: " + model(client, base))
        log(keysLine(base))
        log("last plan: " + lastPlan(client, base))
        // The brain, in one line: what the server is configured with, and why it might not
        // be answering. This is the difference between "it only does recipes" and knowing
        // that no key ever reached the server.
        log("ai: " + aiLine(client, base))
        log("last crash on server: " + lastCrash(client, base))

        val token = http(client, "$base/api/bridge/token")
        log("2/3 bridge token: $token" + when {
            token.startsWith("200") -> " — server is open, no token needed"
            token.startsWith("401") -> " — server is LOCKED by NICK_OWNER_TOKEN; the app cannot self-pair"
            token.startsWith("404") -> " — this deploy is older than the app; redeploy from main"
            else -> ""
        })

        log("3/3 socket: " + socket(ctx, base))
    }

    /**
     * Does the server see a model, which one, and how old is the deploy?
     *
     * These three facts decide the question the app keeps being asked. They are
     * printed here, on a screen opened on purpose, and nowhere else — a person using
     * the phone never meets them.
     */
    private fun model(client: OkHttpClient, base: String): String {
        return try {
            client.newCall(Request.Builder().url("$base/api/health").build()).execute().use { response ->
                val body = response.body?.string().orEmpty()
                if (!response.isSuccessful || body.isBlank()) return "unknown (HTTP ${response.code})"
                val obj = org.json.JSONObject(body)
                val state = obj.optString("model", "?")
                val ids = obj.optJSONArray("providers")
                val names = buildList {
                    if (ids != null) for (i in 0 until ids.length()) add(ids.getString(i))
                }
                val commit = obj.optString("commit", "")
                val built = if (commit.isBlank()) "" else " · build ${commit}"
                if (state == "online") "online (${names.joinToString(", ")})$built — the server has a key"
                else "basic — the server sees NO key$built. Paste GROQ_API_KEY in Render → Environment, then Manual Deploy"
            }
        } catch (e: Exception) {
            "${e.javaClass.simpleName}: ${e.message ?: "no answer"}"
        }
    }

    /**
     * Who answered the last thing that was said — a recipe or the model.
     *
     * "It only matches recipes" is a claim about the inside of a process, so the process
     * says which one ran, and with which words. If this says "recipe" for a sentence
     * nobody wrote a recipe for, the model never got the instruction.
     */
    private fun lastPlan(client: OkHttpClient, base: String): String {
        return try {
            client.newCall(Request.Builder().url("$base/api/health").build()).execute().use { response ->
                val body = response.body?.string().orEmpty()
                if (!response.isSuccessful || body.isBlank()) return "unknown"
                val plan = org.json.JSONObject(body).optJSONObject("lastPlan") ?: return "nothing yet — say something first"
                val by = plan.optString("answeredBy", "?")
                val goal = plan.optString("goal", "")
                when (by) {
                    "model" -> "the model answered “$goal”"
                    "recipe" -> "a recipe answered “$goal”"
                    else -> "nothing could answer “$goal” — this is the case to report"
                }
            }
        } catch (e: Exception) {
            "${e.javaClass.simpleName}: ${e.message ?: "no answer"}"
        }
    }

    /** who is answering, with which model, and the reason if nothing is. */
    private fun aiLine(client: OkHttpClient, base: String): String {
        return try {
            client.newCall(Request.Builder().url("$base/api/health").build()).execute().use { response ->
                val body = response.body?.string().orEmpty()
                if (!response.isSuccessful || body.isBlank()) return "server did not answer /api/health"
                val ai = org.json.JSONObject(body).optJSONObject("ai") ?: return "no ai block (old server build)"
                val configured = ai.optBoolean("configured", false)
                val provider = ai.optString("provider", "")
                val model = ai.optString("model", "")
                val hint = ai.optString("hint", "")
                val budget = ai.optJSONObject("budget")
                val used = budget?.optInt("used", 0) ?: 0
                val cap = budget?.optInt("cap", 0) ?: 0
                if (!configured) return "not configured · $hint"
                "$provider · $model · runs $used/$cap" + if (hint.isNotBlank()) " · $hint" else ""
            }
        } catch (e: Exception) {
            "${e.javaClass.simpleName}: ${e.message ?: "no answer"}"
        }
    }

    /** The server's own words about the last run that threw, so a bug can be named. */
    private fun lastCrash(client: OkHttpClient, base: String): String {
        return try {
            client.newCall(Request.Builder().url("$base/api/health").build()).execute().use { response ->
                val body = response.body?.string().orEmpty()
                if (!response.isSuccessful || body.isBlank()) return "unknown"
                val text = org.json.JSONObject(body).optString("lastCrash", "")
                if (text.isBlank()) "none since the last deploy" else text
            }
        } catch (e: Exception) {
            "${e.javaClass.simpleName}: ${e.message ?: "no answer"}"
        }
    }

    private fun http(client: OkHttpClient, url: String): String {
        val started = System.currentTimeMillis()
        return try {
            client.newCall(Request.Builder().url(url).build()).execute().use { response ->
                val ms = System.currentTimeMillis() - started
                "HTTP ${response.code} in ${ms}ms"
            }
        } catch (e: Exception) {
            "${e.javaClass.simpleName}: ${e.message ?: "no answer"}"
        }
    }

    private fun socket(ctx: Context, base: String): String {
        val wsUrl = NickPrefs.resolve(ctx) ?: return "no URL to resolve"
        val welcome = CountDownLatch(1)
        val opened = CountDownLatch(1)
        val started = System.currentTimeMillis()
        var failure: String? = null
        var session: String? = null

        val client = OkHttpClient.Builder()
            .connectTimeout(25, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.SECONDS)
            .build()

        val socket = client.newWebSocket(
            Request.Builder().url(wsUrl).build(),
            object : WebSocketListener() {
                override fun onOpen(ws: WebSocket, response: Response) {
                    opened.countDown()
                }

                override fun onMessage(ws: WebSocket, text: String) {
                    if (text.contains("\"welcome\"")) {
                        session = Regex("\"session\"\\s*:\\s*\"([^\"]+)\"").find(text)?.groupValues?.get(1)
                        welcome.countDown()
                    }
                }

                override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) {
                    failure = "handshake ${response?.code ?: "failed"}: ${t.message ?: t.javaClass.simpleName}"
                    opened.countDown()
                    welcome.countDown()
                }
            },
        )

        val reachable = opened.await(25, TimeUnit.SECONDS)
        if (!reachable) {
            socket.cancel()
            return "no answer in 25s — the host is asleep or unreachable (open the console in Chrome once to wake it)"
        }
        failure?.let {
            socket.cancel()
            return it
        }

        val hello = welcome.await(20, TimeUnit.SECONDS)
        val ms = System.currentTimeMillis() - started
        socket.cancel()
        return if (hello) {
            "opened + welcome in ${ms}ms${session?.let { " · session $it" } ?: ""} — this device will work"
        } else {
            "socket opened in ${ms}ms but no welcome — that deploy is older than this app"
        }
    }

    private fun mask(url: String): String {
        val cut = url.indexOf("token=")
        return if (cut < 0) url else url.take(cut) + "token=…"
    }
}

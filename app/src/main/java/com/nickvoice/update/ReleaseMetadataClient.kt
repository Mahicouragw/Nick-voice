package com.nickvoice.update

import android.content.Context
import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.URL
import java.security.MessageDigest
import javax.net.ssl.HttpsURLConnection

/** Envelope: {"payload":"base64(UTF-8 JSON)","signature":"base64(RSA-SHA256 signature of payload bytes)"}.
 * Payload: packageName, versionCode, versionName, sha256, apkUrl, expiresAt (epoch seconds), sequence.
 * Public key is a trusted X.509 DER RSA public key, provisioned in the signed application build. */
class ReleaseMetadataClient(private val context: Context, private val host: String, private val publicKey: String) {
    suspend fun fetch(urlText: String): VerifiedRelease = withContext(Dispatchers.IO) {
        require(host.isNotBlank() && publicKey.isNotBlank()) { "Updates are not configured" }
        val url = URL(urlText)
        require(url.protocol == "https" && url.userInfo == null && (url.port == -1 || url.port == 443) && url.host.equals(host, true))
        val connection = url.openConnection() as HttpsURLConnection
        try {
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 15000
            connection.readTimeout = 15000
            check(connection.responseCode == 200) { "Metadata request failed" }
            val bytes = connection.inputStream.use { input ->
                val output = java.io.ByteArrayOutputStream()
                val buffer = ByteArray(4096)
                while (true) {
                    val n = input.read(buffer)
                    if (n < 0) break
                    require(output.size() + n <= 65536) { "Metadata too large" }
                    output.write(buffer, 0, n)
                }
                output.toByteArray()
            }
            val envelope = JSONObject(String(bytes, Charsets.UTF_8))
            val payload = Base64.decode(envelope.getString("payload"), Base64.NO_WRAP)
            val sig = Base64.decode(envelope.getString("signature"), Base64.NO_WRAP)
            require(UpdateSecurity.verifyMetadataSignature(payload, sig, Base64.decode(publicKey, Base64.NO_WRAP))) { "Invalid release signature" }
            val obj = JSONObject(String(payload, Charsets.UTF_8))
            require(obj.getString("packageName") == context.packageName)
            val version = obj.getLong("versionCode")
            @Suppress("DEPRECATION") val current = context.packageManager.getPackageInfo(context.packageName, 0).longVersionCode
            require(UpdateSecurity.validVersion(version, current)) { "No newer version" }
            val expires = obj.getLong("expiresAt")
            require(expires > System.currentTimeMillis() / 1000) { "Release metadata expired" }
            val sequence = obj.getLong("sequence")
            require(sequence > 0)
            val hash = MessageDigest.getInstance("SHA-256").digest(payload).joinToString("") { "%02x".format(it.toInt() and 255) }
            val preferences = context.getSharedPreferences("release_trust", Context.MODE_PRIVATE)
            synchronized(lock) {
                val previous = preferences.getLong("sequence", 0)
                require(sequence > previous || (sequence == previous && hash == preferences.getString("digest", ""))) { "Replayed metadata" }
                val name = obj.getString("versionName")
                val sha = obj.getString("sha256")
                val apkUrl = obj.getString("apkUrl")
                val notes = obj.optString("changelog", "")
                require(name.isNotBlank() && name.length <= 100 && notes.length <= 5000 && sha.matches(Regex("[0-9a-fA-F]{64}")))
                val apk = URL(apkUrl)
                require(apk.protocol == "https" && apk.userInfo == null && (apk.port == -1 || apk.port == 443) && apk.host.equals(host, true))
                check(preferences.edit().putLong("sequence", sequence).putString("digest", hash).commit())
                VerifiedRelease(version, name, sha, notes, apkUrl, expires)
            }
        } finally { connection.disconnect() }
    }
    companion object { private val lock = Any() }
}

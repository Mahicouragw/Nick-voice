package com.nick.bridge

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/** One release from the repo, reduced to what the phone needs to decide. */
data class NickRelease(
    val tag: String,
    val name: String,
    val notes: String,
    val versionCode: Int,
    val versionName: String,
    val apkUrl: String,
    val size: Long,
)

/**
 * Updating itself, from inside itself.
 *
 * The rule this replaces was "uninstall, then find a link in a chat, then
 * download, then install" — four steps that no one should have to do twice.
 * Instead the app asks GitHub what the newest release is, and if it is newer it
 * downloads it into the cache and hands the file to Android's Package Installer.
 *
 * Two things are non-negotiable here, because the alternative is a phone that
 * silently replaces your app with something else:
 *
 *  - **the signature must match.** Before the installer is allowed near the
 *    file, the certificate inside the downloaded APK is compared with the
 *    certificate of the app already installed. Different key = refuse and say
 *    so. This is why the debug keystore is cached across CI runs: the same key
 *    every build, so every update is an *update* and not a reinstall.
 *  - **the file does not stay.** Once the install reports success the cached
 *    APK is deleted; if a stale one is found at boot it is deleted too.
 */
object Updater {

    private const val TAG = "NickUpdater"
    const val APK_NAME = "nick-update.apk"

    private val http = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .build()

    /* --------------------------------------------------------------- version */

    @Suppress("DEPRECATION")
    fun installedCode(ctx: Context): Int = try {
        val pm = ctx.packageManager
        pm.getPackageInfo(ctx.packageName, 0).let { info ->
            if (android.os.Build.VERSION.SDK_INT >= 28) info.longVersionCode.toInt() else info.versionCode
        }
    } catch (_: Exception) {
        BuildConfig.VERSION_CODE
    }

    @Suppress("DEPRECATION")
    fun installedName(ctx: Context): String = try {
        ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName ?: BuildConfig.VERSION_NAME
    } catch (_: Exception) {
        BuildConfig.VERSION_NAME
    }

    /* ----------------------------------------------------------------- check */

    /**
     * Blocking. Returns the newest release that is newer than what is installed,
     * or null when the phone is already current. Call it off the main thread.
     */
    fun check(ctx: Context): Result<NickRelease?> = runCatching {
        val request = Request.Builder()
            .url("https://api.github.com/repos/${BuildConfig.GITHUB_REPO}/releases?per_page=30")
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", "NickBridge/${BuildConfig.VERSION_NAME}")
            .build()

        val body = http.newCall(request).execute().use { response ->
            if (!response.isSuccessful) error("GitHub answered ${response.code}")
            response.body?.string() ?: error("GitHub sent an empty reply")
        }

        val list = JSONArray(body)
        val current = installedCode(ctx)
        var newest: NickRelease? = null

        for (i in 0 until list.length()) {
            val item = list.getJSONObject(i)
            if (item.optBoolean("draft")) continue

            val tag = item.optString("tag_name")
            if (!tag.startsWith("nick-bridge-v")) continue

            val name = item.optString("name", tag).ifBlank { tag }
            val code = versionCodeOf(name, tag)
            if (code <= current) continue

            var url = ""
            var size = 0L
            val assets = item.optJSONArray("assets") ?: continue
            for (j in 0 until assets.length()) {
                val asset = assets.getJSONObject(j)
                if (asset.optString("name") == "app-debug.apk") {
                    url = asset.optString("browser_download_url")
                    size = asset.optLong("size")
                }
            }
            if (url.isEmpty()) continue

            val candidate = NickRelease(
                tag = tag,
                name = name,
                notes = item.optString("body", ""),
                versionCode = code,
                versionName = Regex("\\d+\\.\\d+\\.\\d+").find(name)?.value.orEmpty(),
                apkUrl = url,
                size = size,
            )
            val best = newest
            if (best == null || code > best.versionCode) newest = candidate
        }
        newest
    }

    /**
     * "Nick Bridge 0.2.5 (build 11 · code 13)" → 13.
     *
     * The versionCode is what Android compares, and it is the only number that
     * decides whether an update is real. "build 11" is the CI run number and
     * means nothing here — comparing against it would silently offer nothing,
     * which is exactly the sort of quiet failure this project keeps paying for.
     */
    private fun versionCodeOf(name: String, tag: String): Int =
        Regex("code\\s*(\\d+)", RegexOption.IGNORE_CASE).find(name)?.groupValues?.get(1)?.toIntOrNull()
            ?: Regex("build\\s*(\\d+)", RegexOption.IGNORE_CASE).find(name)?.groupValues?.get(1)?.toIntOrNull()
            ?: Regex("v\\d+\\.\\d+\\.(\\d+)").find(tag)?.groupValues?.get(1)?.toIntOrNull()
            ?: 0

    /* -------------------------------------------------------------- download */

    /** Blocking. Saves into the cache dir and reports 0–100. */
    fun download(ctx: Context, release: NickRelease, onProgress: (Int) -> Unit): File {
        val dest = File(ctx.cacheDir, APK_NAME)
        if (dest.exists() && !dest.delete()) error("could not clear the old download")

        http.newCall(Request.Builder().url(release.apkUrl).build()).execute().use { response ->
            if (!response.isSuccessful) error("download failed (${response.code})")
            val body = response.body ?: error("empty download")
            val total = body.contentLength().takeIf { it > 0 } ?: release.size
            body.byteStream().use { input ->
                dest.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    var done = 0L
                    while (true) {
                        val read = input.read(buffer)
                        if (read <= 0) break
                        output.write(buffer, 0, read)
                        done += read
                        if (total > 0) onProgress(((done * 100) / total).toInt().coerceIn(0, 100))
                    }
                }
            }
        }

        if (!dest.exists()) error("the download vanished")
        // a truncated APK would fail at install time with a message nobody can act on
        if (dest.length() < 1_000_000) error("the download was truncated (${dest.length()} bytes)")
        return dest
    }

    fun cachedApk(ctx: Context) = File(ctx.cacheDir, APK_NAME)

    /* ------------------------------------------------------------- signature */

    private fun fingerprint(signature: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(signature).joinToString("") { "%02x".format(it) }

    @Suppress("DEPRECATION")
    fun apkFingerprint(ctx: Context, path: String): String? = runCatching {
        ctx.packageManager
            .getPackageArchiveInfo(path, PackageManager.GET_SIGNING_CERTIFICATES)
            ?.signingInfo
            ?.apkContentsSigners
            ?.firstOrNull()
            ?.toByteArray()
            ?.let { fingerprint(it) }
    }.getOrNull()

    @Suppress("DEPRECATION")
    fun installedFingerprint(ctx: Context): String? = runCatching {
        ctx.packageManager
            .getPackageInfo(ctx.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
            .signingInfo
            ?.apkContentsSigners
            ?.firstOrNull()
            ?.toByteArray()
            ?.let { fingerprint(it) }
    }.getOrNull()

    @Suppress("DEPRECATION")
    fun apkVersionCode(ctx: Context, path: String): Int? = runCatching {
        val info = ctx.packageManager.getPackageArchiveInfo(path, 0) ?: return null
        if (android.os.Build.VERSION.SDK_INT >= 28) info.longVersionCode.toInt() else info.versionCode
    }.getOrNull()

    /** True only when the file is signed by the same key as the installed app. */
    fun signatureMatches(ctx: Context, apk: File): Boolean {
        val theirs = apkFingerprint(ctx, apk.absolutePath) ?: return false
        val ours = installedFingerprint(ctx) ?: return false
        return theirs == ours
    }

    /* --------------------------------------------------------------- install */

    fun canRequestInstall(ctx: Context): Boolean =
        runCatching { ctx.packageManager.canRequestPackageInstalls() }.getOrDefault(false)

    /** Hands the APK to Android's Package Installer. Blocking-ish; call off main. */
    fun install(ctx: Context, apk: File): Result<Unit> = runCatching {
        val installer = ctx.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(ctx.packageName)
        }
        val sessionId = installer.createSession(params)
        installer.openSession(sessionId).use { session ->
            apk.inputStream().use { input ->
                session.openWrite("nick.apk", 0, apk.length()).use { output ->
                    input.copyTo(output)
                }
            }
            val callback = Intent(ctx, InstallReceiver::class.java)
                .setAction(InstallReceiver.ACTION_INSTALL_STATUS)
                .setPackage(ctx.packageName)
            val pending = PendingIntent.getBroadcast(
                ctx,
                sessionId,
                callback,
                PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            session.commit(pending.intentSender)
        }
    }

    /* --------------------------------------------------------------- cleanup */

    /** Delete a cached APK that is already installed or older than the app. */
    fun cleanupStale(ctx: Context) {
        runCatching {
            val file = cachedApk(ctx)
            if (!file.exists()) return
            val version = apkVersionCode(ctx, file.absolutePath)
            if (version == null || version <= installedCode(ctx)) {
                file.delete()
                Log.i(TAG, "removed stale update file (version $version)")
            }
        }
    }
}

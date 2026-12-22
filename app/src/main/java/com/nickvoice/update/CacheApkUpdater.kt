package com.nickvoice.update

import android.app.Activity
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.core.content.FileProvider
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
import javax.net.ssl.HttpsURLConnection

// API 28+ reference. Construct only AFTER signature, expiry and anti-rollback verification.
// Production code must enforce this boundary in the trusted metadata module, not rely on visibility.
data class VerifiedRelease internal constructor(
    val versionCode: Long, val versionName: String, val sha256: String,
    val changelog: String, val apkUrl: String, val expiresAt: Long
)
data class VerifiedApk internal constructor(val file: File, val release: VerifiedRelease)

class CacheApkUpdater(
    private val context: Context,
    private val allowedHosts: Set<String>,
    private val maxBytes: Long = 200L * 1024 * 1024,
    private val preview: Boolean = false
) {
    private val mutex = Mutex()
    private val updatesDir get() = File(context.cacheDir, "updates")

    suspend fun download(release: VerifiedRelease, progress: (Long, Long?) -> Unit): VerifiedApk = mutex.withLock {
        var finalized: File? = null
        try { withContext(Dispatchers.IO) {
            require(release.sha256.matches(Regex("[0-9a-fA-F]{64}")))
            val url = URL(release.apkUrl)
            require(url.protocol == "https" && url.userInfo == null && (url.port == -1 || url.port == 443))
            require(if (preview) UpdateSecurity.validPreviewApkUrl(release.apkUrl)
                else url.host.lowercase() in allowedHosts.map { it.lowercase() }.toSet())
            require(UpdateSecurity.validVersion(release.versionCode, installedVersion()))
            require(release.expiresAt > System.currentTimeMillis() / 1000) { "Release metadata expired" }
            check(updatesDir.mkdirs() || updatesDir.isDirectory)
            val id = UUID.randomUUID().toString()
            val part = File(updatesDir, "$id.part")
            val apk = File(updatesDir, "$id.apk")
            var succeeded = false
            fun open(target: URL): HttpsURLConnection = (target.openConnection() as HttpsURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = 15_000
                readTimeout = 30_000
            }
            var conn = open(url)
            try {
                val code = conn.responseCode
                if (preview && code in setOf(301, 302, 303, 307, 308)) {
                    val location = conn.getHeaderField("Location") ?: error("Missing download redirect")
                    require(UpdateSecurity.validPreviewRedirect(location)) { "Untrusted download redirect" }
                    conn.disconnect()
                    conn = open(URL(location))
                }
                check(conn.responseCode == 200) { "Download failed" }
                val length = conn.contentLengthLong.takeIf { it >= 0 }
                require(length == null || length in 1..maxBytes) { "Invalid download size" }
                val digest = MessageDigest.getInstance("SHA-256")
                var count = 0L
                conn.inputStream.use { input ->
                    FileOutputStream(part).use { output ->
                        val buffer = ByteArray(32 * 1024)
                        while (true) {
                            currentCoroutineContext().ensureActive()
                            val n = input.read(buffer)
                            if (n < 0) break
                            count += n
                            require(count <= maxBytes) { "APK exceeds size limit" }
                            output.write(buffer, 0, n)
                            digest.update(buffer, 0, n)
                            progress(count, length)
                        }
                        output.fd.sync()
                    }
                }
                require(count > 0 && (length == null || count == length)) { "Incomplete APK" }
                require(UpdateSecurity.matchesDigest(digest.digest(), release.sha256)) { "Checksum mismatch" }
                validateArchive(part, release)
                currentCoroutineContext().ensureActive()
                check(part.renameTo(apk)) { "Could not finalize APK" }
                finalized = apk
                succeeded = true
                VerifiedApk(apk, release)
            } finally {
                conn.disconnect()
                part.delete()
                if (!succeeded) apk.delete()
            }
        } } catch (e: CancellationException) {
            finalized?.delete()
            throw e
        }
    }

    @Suppress("DEPRECATION")
    private fun installedVersion(): Long = context.packageManager.getPackageInfo(context.packageName, 0).longVersionCode

    @Suppress("DEPRECATION")
    private fun validateArchive(file: File, release: VerifiedRelease) {
        val info = context.packageManager.getPackageArchiveInfo(file.absolutePath, PackageManager.GET_SIGNING_CERTIFICATES)
            ?: error("Invalid APK archive")
        require(info.packageName == context.packageName && info.longVersionCode == release.versionCode)
        val candidate = singleSigner(info.signingInfo)
        @Suppress("DEPRECATION")
        val installed = context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
        require(UpdateSecurity.sameSigner(singleSigner(installed.signingInfo), candidate)) { "Unexpected APK signer" }
    }

    private fun singleSigner(signing: android.content.pm.SigningInfo?): ByteArray {
        require(signing != null && !signing.hasMultipleSigners()) { "Unsupported APK signer" }
        val history = signing.signingCertificateHistory ?: error("Missing signing certificate")
        require(history.size == 1) { "Signing key rotation is not supported" }
        return history.single().toByteArray()
    }

    /** Call only in response to a fresh user tap. Never auto-retry after settings. */
    fun install(activity: Activity, apk: VerifiedApk): InstallLaunch {
        if (!UpdateSecurity.validVersion(apk.release.versionCode, installedVersion()) || apk.release.expiresAt <= System.currentTimeMillis() / 1000) return InstallLaunch.Missing
        if (!activity.packageManager.canRequestPackageInstalls()) return InstallLaunch.PermissionRequired
        if (!apk.file.isFile || apk.file.parentFile?.canonicalFile != updatesDir.canonicalFile) return InstallLaunch.Missing
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.updates", apk.file)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            clipData = ClipData.newRawUri("Update", uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        return try { activity.startActivity(intent); InstallLaunch.Submitted }
        catch (_: android.content.ActivityNotFoundException) { InstallLaunch.Unavailable }
        catch (_: SecurityException) { InstallLaunch.Unavailable }
    }

    fun openInstallPermissionSettings(activity: Activity) {
        activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}")))
    }
}
sealed interface InstallLaunch {
    data object Submitted : InstallLaunch // not proof of installation
    data object PermissionRequired : InstallLaunch
    data object Missing : InstallLaunch
    data object Unavailable : InstallLaunch
}

object StartupCacheCleaner {
    // Run off the main thread at startup; never clean a persisted active installer lease.
    fun clean(context: Context, activePaths: Set<String>, now: Long = System.currentTimeMillis()) {
        val dir = File(context.cacheDir, "updates")
        val root = dir.canonicalFile
        val grace = 24L * 60 * 60 * 1000
        dir.listFiles()?.forEach { file ->
            if (UpdateSecurity.isStaleCacheFile(file, root, activePaths, now - grace)) file.delete()
        }
    }
}

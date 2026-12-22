package com.nickvoice.update

import java.io.File
import java.net.URL
import java.security.MessageDigest
import java.security.KeyFactory
import java.security.Signature
import java.security.interfaces.RSAPublicKey
import java.security.spec.X509EncodedKeySpec

/** Pure helpers shared by the Android implementation and local JVM tests. */
object UpdateSecurity {
    fun verifyMetadataSignature(payload: ByteArray, signature: ByteArray, encodedKey: ByteArray): Boolean = try {
        val key = KeyFactory.getInstance("RSA").generatePublic(X509EncodedKeySpec(encodedKey)) as RSAPublicKey
        if (key.modulus.bitLength() !in 2048..8192) false else {
            val verifier = Signature.getInstance("SHA256withRSA")
            verifier.initVerify(key)
            verifier.update(payload)
            verifier.verify(signature)
        }
    } catch (_: Exception) { false }
    /** Strictly constrain the signed release URL and each GitHub CDN redirect. */
    fun validPreviewApkUrl(text: String): Boolean = try {
        val u = URL(text)
        u.protocol == "https" && u.userInfo == null && (u.port == -1 || u.port == 443) &&
            u.host.equals("github.com", true) && u.query == null && u.ref == null &&
            u.path.matches(Regex("/Mahicouragw/Nick-voice/releases/download/debug-[0-9]+-[0-9]+/nick-voice-debug\\.apk"))
    } catch (_: Exception) { false }
    fun validPreviewRedirect(text: String): Boolean = try {
        val u = URL(text)
        u.protocol == "https" && u.userInfo == null && (u.port == -1 || u.port == 443) && u.ref == null &&
            u.host.lowercase(java.util.Locale.ROOT) in setOf("objects.githubusercontent.com", "release-assets.githubusercontent.com")
    } catch (_: Exception) { false }
    fun sameSigner(installed: ByteArray, candidate: ByteArray): Boolean =
        installed.isNotEmpty() && candidate.isNotEmpty() && MessageDigest.isEqual(installed, candidate)
    fun validVersion(candidate: Long, installed: Long) = candidate > installed && candidate > 0
    fun validSequence(sequence: Long, digest: String, previous: Long, previousDigest: String?): Boolean =
        sequence > 0 && (sequence > previous || (sequence == previous && digest == previousDigest))
    fun leaseActive(path: String?, until: Long, now: Long): Boolean = path != null && until > now
    fun matchesSha256(data: ByteArray, expectedHex: String): Boolean {
        return matchesDigest(MessageDigest.getInstance("SHA-256").digest(data), expectedHex)
    }
    fun matchesDigest(digest: ByteArray, expectedHex: String): Boolean {
        if (!expectedHex.matches(Regex("[0-9a-fA-F]{64}"))) return false
        val expected = expectedHex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
        return MessageDigest.isEqual(digest, expected)
    }
    /** Only discard a finalized, unleased APK directly under our update cache. */
    fun discardUnleasedApk(file: File, root: File, activePaths: Set<String>): Boolean {
        val canonical = runCatching { file.canonicalFile }.getOrNull() ?: return false
        if (canonical.parentFile != root.canonicalFile || canonical.path != file.absoluteFile.path ||
            !file.name.endsWith(".apk") || canonical.path in activePaths || !file.isFile) return false
        return file.delete()
    }
    fun isStaleCacheFile(file: File, root: File, activePaths: Set<String>, cutoff: Long): Boolean {
        val canonical = runCatching { file.canonicalFile }.getOrNull() ?: return false
        return canonical.parentFile == root.canonicalFile && canonical.path == file.absoluteFile.path && file.isFile &&
            (file.name.endsWith(".part") || file.name.endsWith(".apk")) && canonical.path !in activePaths && file.lastModified() < cutoff
    }
}

package com.nickvoice

import com.nickvoice.update.UpdateSecurity
import org.junit.Assert.*
import org.junit.Test
import java.nio.file.Files
import java.security.KeyPairGenerator
import java.security.Signature

class UpdateSecurityTest {
    @Test fun signerMustMatchInstalledCertificate() {
        assertTrue(UpdateSecurity.sameSigner(byteArrayOf(1, 2), byteArrayOf(1, 2)))
        assertFalse(UpdateSecurity.sameSigner(byteArrayOf(1, 2), byteArrayOf(1, 3)))
        assertFalse(UpdateSecurity.sameSigner(byteArrayOf(), byteArrayOf()))
    }
    @Test fun digestAndVersion() {
        val sha = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        assertTrue(UpdateSecurity.matchesSha256("abc".toByteArray(), sha))
        assertFalse(UpdateSecurity.matchesSha256("abd".toByteArray(), sha))
        assertFalse(UpdateSecurity.matchesSha256("abc".toByteArray(), "bad"))
        assertTrue(UpdateSecurity.validVersion(2, 1))
        assertFalse(UpdateSecurity.validVersion(1, 1))
        assertFalse(UpdateSecurity.validVersion(0, -1))
    }
    @Test fun signedMetadataRejectsTampering() {
        val keys = KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }.generateKeyPair()
        val payload = "release".toByteArray()
        val signature = Signature.getInstance("SHA256withRSA").apply { initSign(keys.private); update(payload) }.sign()
        assertTrue(UpdateSecurity.verifyMetadataSignature(payload, signature, keys.public.encoded))
        assertFalse(UpdateSecurity.verifyMetadataSignature("changed".toByteArray(), signature, keys.public.encoded))
        assertFalse(UpdateSecurity.verifyMetadataSignature(payload, signature, byteArrayOf(1)))
    }
    @Test fun sequencePreventsReplayAndEquivocation() {
        assertTrue(UpdateSecurity.validSequence(10, "new", 9, "old"))
        assertTrue(UpdateSecurity.validSequence(10, "same", 10, "same"))
        assertFalse(UpdateSecurity.validSequence(9, "old", 10, "new"))
        assertFalse(UpdateSecurity.validSequence(10, "different", 10, "same"))
        assertFalse(UpdateSecurity.validSequence(0, "same", 0, "same"))
    }
    @Test fun leaseRemainsActiveUntilExpiry() {
        assertTrue(UpdateSecurity.leaseActive("/cache/update.apk", 2000, 1999))
        assertFalse(UpdateSecurity.leaseActive("/cache/update.apk", 2000, 2000))
        assertFalse(UpdateSecurity.leaseActive(null, 2000, 1000))
    }
    @Test fun discardNeverDeletesAnActiveOrUnrelatedFile() {
        val root = Files.createTempDirectory("nick-discard").toFile()
        val outside = Files.createTempFile("nick-outside", ".apk").toFile()
        try {
            val apk = root.resolve("update.apk").apply { writeText("x") }
            val partial = root.resolve("download.part").apply { writeText("x") }
            assertFalse(UpdateSecurity.discardUnleasedApk(apk, root, setOf(apk.canonicalPath)))
            assertTrue(apk.exists())
            assertFalse(UpdateSecurity.discardUnleasedApk(partial, root, emptySet()))
            assertFalse(UpdateSecurity.discardUnleasedApk(outside, root, emptySet()))
            assertTrue(UpdateSecurity.discardUnleasedApk(apk, root, emptySet()))
            assertFalse(apk.exists())
        } finally { root.deleteRecursively(); outside.delete() }
    }
    @Test fun cleanupOnlyTargetsOldInactiveCacheFiles() {
        val root = Files.createTempDirectory("nick-clean").toFile()
        try {
            val old = root.resolve("old.part").apply { writeText("x"); setLastModified(1000) }
            val apk = root.resolve("active.apk").apply { writeText("x"); setLastModified(1000) }
            val unrelated = root.resolve("notes.txt").apply { writeText("x"); setLastModified(1000) }
            assertTrue(UpdateSecurity.isStaleCacheFile(old, root, emptySet(), 2000))
            assertFalse(UpdateSecurity.isStaleCacheFile(apk, root, setOf(apk.canonicalPath), 2000))
            assertFalse(UpdateSecurity.isStaleCacheFile(unrelated, root, emptySet(), 2000))
            assertFalse(UpdateSecurity.isStaleCacheFile(old, root, emptySet(), 500))
        } finally { root.deleteRecursively() }
    }
}

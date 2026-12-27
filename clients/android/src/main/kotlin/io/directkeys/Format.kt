package io.directkeys

import java.nio.ByteBuffer
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlin.io.encoding.Base64

/**
 * The format, version 1 (docs/FORMAT.md): how the root key is sealed by two halves, and by a recovery code; what proves
 * holding a half, a code or the root key without giving it; and how a half is written in the person's cloud. The
 * server's TypeScript and the Swift client do the same byte for byte, and vectors/v1.json holds the three to it.
 *
 * The cipher, the hash and the random numbers are the platform's (JCA). It has no HKDF, so [hkdf] is RFC 5869's two
 * steps over the platform's HMAC, checked with the RFC's own examples.
 */
internal object Format {
    /** The root key, each half, a proof and a check: 32 bytes. */
    const val KEY_BYTES = 32
    /** An id: 16 bytes, 22 characters of base64url. A copy's and a code's are random; a key's comes from the key ([keyId]). */
    const val ID_BYTES = 16
    private const val NONCE_BYTES = 12
    private const val TAG_BYTES = 16
    /** A nonce, the sealed key and its tag. */
    private const val SEALED_BYTES = NONCE_BYTES + KEY_BYTES + TAG_BYTES
    const val SEALED_PREFIX = "dk1."
    private const val ENTRY_PREFIX = "dk1a"
    private val SALT = "direct-keys/v1".toByteArray(Charsets.UTF_8)

    private val secureRandom = SecureRandom()

    fun random(count: Int): ByteArray = ByteArray(count).also { secureRandom.nextBytes(it) }

    fun newId(): String = random(ID_BYTES).base64Url()
    fun isId(text: String): Boolean = fromBase64Url(text, ID_BYTES) != null

    /**
     * What a key is for, as bytes: a label and its fields, each with its length in front (four bytes, big-endian), so
     * no two lists of fields are ever the same bytes.
     */
    fun context(label: String, vararg fields: String): ByteArray {
        val parts = (listOf("direct-keys/v1/$label") + fields).map { it.toByteArray(Charsets.UTF_8) }
        val out = ByteBuffer.allocate(parts.sumOf { 4 + it.size })
        for (part in parts) out.putInt(part.size).put(part)
        return out.array()
    }

    fun sha256(bytes: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(bytes)

    private fun hmac(key: ByteArray, vararg parts: ByteArray): ByteArray = Mac.getInstance("HmacSHA256").run {
        init(SecretKeySpec(key, "HmacSHA256"))
        for (part in parts) update(part)
        doFinal()
    }

    /** HKDF-SHA-256 (RFC 5869): [count] bytes from [secret], for the use [info] names. */
    fun hkdf(secret: ByteArray, info: ByteArray, count: Int = 32, salt: ByteArray = SALT): ByteArray {
        // Extract. No salt is a block of zeros, as the RFC says (and JCA takes no empty key).
        val prk = hmac(if (salt.isEmpty()) ByteArray(32) else salt, secret)
        // Expand.
        val out = ByteArray(count)
        var block = ByteArray(0)
        var at = 0
        var counter = 1
        while (at < count) {
            block = hmac(prk, block, info, byteArrayOf(counter.toByte()))
            val n = minOf(block.size, count - at)
            block.copyInto(out, at, 0, n)
            at += n
            counter += 1
        }
        return out
    }

    /** AES-256-GCM: the nonce, the ciphertext and the tag. The nonce is random unless a test fixes it. */
    fun sealBox(plain: ByteArray, key: ByteArray, aad: ByteArray, nonce: ByteArray = random(NONCE_BYTES)): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_BYTES * 8, nonce))
        cipher.updateAAD(aad)
        return nonce + cipher.doFinal(plain)
    }

    /** What [sealBox] sealed; null when the key, the associated data or a single bit is another. */
    fun openBox(box: ByteArray, key: ByteArray, aad: ByteArray): ByteArray? {
        if (box.size < NONCE_BYTES + TAG_BYTES) return null
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_BYTES * 8, box, 0, NONCE_BYTES))
        cipher.updateAAD(aad)
        return try {
            cipher.doFinal(box, NONCE_BYTES, box.size - NONCE_BYTES)
        } catch (e: AEADBadTagException) {
            null
        }
    }

    /**
     * A sealed root key's place: whose it is, which key, which copy (or code) of it ([id]), and at which change of the
     * account's.
     */
    class Place(val userId: String, val keyId: String, val id: String, val version: Long) {
        fun context(label: String): ByteArray = Format.context(label, userId, keyId, id, version.toString())
    }

    // MARK: Sealed by two halves

    /** HKDF-SHA-256 over both halves, the person's first. One alone, or the two swapped, gives another key. */
    fun wrappingKey(personal: ByteArray, server: ByteArray, at: Place): ByteArray {
        require(personal.size == KEY_BYTES && server.size == KEY_BYTES) { "a half is 32 bytes" }
        return hkdf(personal + server, at.context("halves"))
    }

    fun sealWithHalves(root: ByteArray, personal: ByteArray, server: ByteArray, at: Place, nonce: ByteArray = random(NONCE_BYTES)): String {
        require(root.size == KEY_BYTES) { "a root key is 32 bytes" }
        return SEALED_PREFIX + sealBox(root, wrappingKey(personal, server, at), at.context("root"), nonce).base64Url()
    }

    /** The root key, or null: another half, another person, another copy or version, or a bit changed. */
    fun openWithHalves(sealed: String, personal: ByteArray, server: ByteArray, at: Place): ByteArray? {
        val box = sealedBytes(sealed) ?: return null
        if (personal.size != KEY_BYTES || server.size != KEY_BYTES) return null
        return openBox(box, wrappingKey(personal, server, at), at.context("root"))
    }

    // MARK: Sealed by the recovery code

    /**
     * The key a recovery code gives: HKDF over its 26 symbols. The code carries 130 random bits, so there is no guesser
     * to slow down with a password hash.
     */
    fun codeKey(symbols: String, at: Place): ByteArray = hkdf(symbols.toByteArray(Charsets.UTF_8), at.context("code"))

    fun sealWithCode(root: ByteArray, symbols: String, at: Place, nonce: ByteArray = random(NONCE_BYTES)): String {
        require(root.size == KEY_BYTES) { "a root key is 32 bytes" }
        return SEALED_PREFIX + sealBox(root, codeKey(symbols, at), at.context("root-by-code"), nonce).base64Url()
    }

    fun openWithCode(sealed: String, symbols: String, at: Place): ByteArray? {
        val box = sealedBytes(sealed) ?: return null
        return openBox(box, codeKey(symbols, at), at.context("root-by-code"))
    }

    private fun sealedBytes(sealed: String): ByteArray? =
        if (sealed.startsWith(SEALED_PREFIX)) fromBase64Url(sealed.substring(SEALED_PREFIX.length), SEALED_BYTES) else null

    // MARK: Proofs

    /**
     * A proof of holding a secret without giving it: a value derived from it one way, for one place. The server keeps
     * its SHA-256 ([check]).
     */
    fun halfProof(personal: ByteArray, userId: String, keyId: String, id: String): ByteArray =
        hkdf(personal, context("proof/half", userId, keyId, id))

    fun codeProof(symbols: String, userId: String, keyId: String, id: String): ByteArray =
        hkdf(symbols.toByteArray(Charsets.UTF_8), context("proof/code", userId, keyId, id))

    fun rootProof(root: ByteArray, userId: String): ByteArray = hkdf(root, context("proof/root", userId))

    fun check(proof: ByteArray): String = sha256(proof).base64Url()

    /**
     * A key's id: the first 16 bytes of its proof's SHA-256. It comes from the key and nobody chooses it, so the same key
     * is never there under two ids, nor two keys under one.
     */
    fun keyId(root: ByteArray, userId: String): String = sha256(rootProof(root, userId)).copyOf(ID_BYTES).base64Url()

    // MARK: The app's own keys, and the person's cloud

    fun appKey(root: ByteArray, name: String): ByteArray = hkdf(root, context("app", name))

    /** The name a person's halves go under in their cloud: a hash, so the entry says nothing of whose account it is. */
    fun accountTag(namespace: String, userId: String): String =
        sha256(context("account", namespace, userId)).copyOf(ID_BYTES).base64Url()

    /**
     * Half A as it is kept in the person's cloud: which copy it opens, when it was made (the server's clock,
     * milliseconds), and the half.
     */
    class Half(val keyId: String, val id: String, val version: Long, val madeAt: Long, val personal: ByteArray) {
        /** Without the half, so one in a log shows nobody's. */
        override fun toString(): String = "Half(id=$id)"

        /** One line of text, with a checksum that tells a damaged entry from one that belongs to another copy. */
        val entry: String
            get() {
                val body = listOf(ENTRY_PREFIX, keyId, id, version.toString(), madeAt.toString(), personal.base64Url()).joinToString(".")
                return "$body.${checksum(body)}"
            }

        companion object {
            private val VERSION = Regex("[1-9][0-9]{0,14}")
            private val TIME = Regex("0|[1-9][0-9]{0,14}")

            private fun checksum(body: String) = Format.sha256(body.toByteArray(Charsets.UTF_8)).copyOf(6).base64Url()

            /** Null for an entry cut short, altered, or of a format this version doesn't know. */
            fun of(entry: String): Half? {
                val parts = entry.split('.')
                if (parts.size != 7 || parts[0] != ENTRY_PREFIX || checksum(parts.take(6).joinToString(".")) != parts[6]) return null
                val personal = fromBase64Url(parts[5], KEY_BYTES) ?: return null
                if (!Format.isId(parts[1]) || !Format.isId(parts[2]) || !VERSION.matches(parts[3]) || !TIME.matches(parts[4])) return null
                return Half(parts[1], parts[2], parts[3].toLong(), parts[4].toLong(), personal)
            }
        }
    }
}

private val base64Url = Base64.UrlSafe.withPadding(Base64.PaddingOption.ABSENT)

/** base64url without padding. */
internal fun ByteArray.base64Url(): String = base64Url.encode(this)

/**
 * base64url read back, strictly: exactly [count] bytes, no padding, no other alphabet, and the one way of writing them,
 * so two texts never mean the same bytes. Null for anything else.
 */
internal fun fromBase64Url(text: String, count: Int): ByteArray? {
    if (text.length != (count * 4 + 2) / 3) return null
    val bytes = try {
        base64Url.decode(text)
    } catch (e: IllegalArgumentException) {
        return null
    }
    return bytes.takeIf { it.size == count && it.base64Url() == text }
}

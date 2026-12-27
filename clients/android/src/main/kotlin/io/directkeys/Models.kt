package io.directkeys

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/** The root key on this phone. */
class RootKey internal constructor(
    /** Keep it beside what the key seals: after a start over, it says which key opens what. */
    val id: String,
    internal val root: ByteArray,
) {
    /** The app's own key, 32 random bytes, to start over with (`DirectKeys.startOver`). */
    constructor(bytes: ByteArray) : this("", bytes.copyOf()) {
        require(bytes.size == Format.KEY_BYTES) { "a root key is 32 bytes" }
    }

    /** The 32 bytes. An app that brought its own key (`adopt`) uses them as they are; a new one takes [derive]. */
    val bytes: ByteArray get() = root.copyOf()

    /** A 32-byte key for one use of the app's, by its name ("documents"): another name is another key. */
    fun derive(name: String): ByteArray = Format.appKey(root, name)

    /** Without the key, so one in a log shows nobody's. */
    override fun toString(): String = "RootKey(id=$id)"
}

/** Why the account's key can't be opened on this phone by itself. */
enum class LockedReason(internal val text: String) {
    /** The person's cloud has no half for this account: cleared, another cloud account, or not brought to this phone. */
    NO_HALF("no-half"),

    /** It has one, of a copy the server doesn't have: another account's cloud, or an old copy restored. It is left as it is. */
    OTHER_HALF("other-half"),

    /** It has one that can't be read: cut short, or altered. It is left as it is. */
    DAMAGED_HALF("damaged-half"),

    /** There is no such cloud here, or it can't be used now (nobody signed in to it, no network). */
    NO_STORE("no-store"),

    /** Both halves are here and the seal doesn't open, or opens another key: something on the server was changed. */
    MISMATCH("mismatch"),
}

/** What `open()`, `restore()` and `startOver()` give back. */
sealed interface Opened {
    /** The key is here. */
    class Open internal constructor(
        val key: RootKey,
        val how: How,
        /** False when the server couldn't be read: the key this phone has, as it is. */
        val checked: Boolean,
        val personal: Personal,
        /** Whether the account has a recovery code. Null when the server couldn't be read. */
        val code: Boolean?,
        /** Keys given up that this phone still has, to open what they sealed. */
        val older: List<RootKey>,
    ) : Opened

    /** The account has a key this phone can't open by itself: the recovery code opens it, if [code]. */
    class Locked internal constructor(val why: LockedReason, val code: Boolean, val older: List<RootKey>) : Opened

    /** The other half is handed only to who signed in minutes ago: sign in again, then the same call. */
    class SignIn internal constructor(val older: List<RootKey>) : Opened

    /** Not now, and nothing was changed: no network, a server that failed, too many tries ([retryAfter], seconds). */
    class Later internal constructor(val reason: String, val retryAfter: Long?, val older: List<RootKey>) : Opened

    /** The account has no key, and it was told not to make one. */
    data object Empty : Opened

    enum class How {
        /** It was on this phone. */
        HERE,

        /** The account's first, or the one it started over with. */
        CREATED,

        /** The app's own key, now the account's. */
        ADOPTED,

        /** Both halves were there. */
        RESTORED,

        /** The recovery code. */
        CODE,
    }

    enum class Personal {
        /** The half in the person's cloud opens a copy. */
        KEPT,

        /** One was put there now. */
        ADDED,

        /** It couldn't be read or written, or wasn't looked at, now. */
        FAILED,

        /** There is no such cloud. */
        NONE,
    }
}

/** A recovery code just made, to show once. It opens nothing until `DirectKeys.save(draft)`. */
class RecoveryDraft internal constructor(internal val symbols: String) {
    /** Six groups of five: `7K2QX-9MZ4T-…`. */
    val code: String get() = RecoveryCode.write(symbols)
}

/** What the server has of an account: which copies, and where their halves are; never a half. Times are epoch milliseconds. */
class Status internal constructor(
    val userId: String,
    /** The server's clock, which `endsAt` is to be read against. */
    val now: Long,
    /** The account's key; null when it has none. */
    val key: Key?,
    /** Keys the person gave up, until each one's `endsAt`. */
    val givenUp: List<Key>,
) {
    internal val keys: List<Key> get() = listOfNotNull(key) + givenUp

    class Key internal constructor(
        val keyId: String,
        val version: Long,
        internal val check: String,
        val createdAt: Long,
        val endsAt: Long?,
        val copies: List<Copy>,
        val code: Code?,
    )

    class Copy internal constructor(
        val id: String,
        val version: Long,
        internal val check: String,
        /** `block-store`, `huawei-drive`, `icloud-keychain`. */
        val place: String,
        val createdAt: Long,
        val releasedAt: Long?,
        val endsAt: Long?,
    )

    class Code internal constructor(val id: String, val version: Long, val createdAt: Long)
}

/**
 * Why a call didn't go through. [reason] is the server's (`{ "error": reason }`, docs/API.md) with the HTTP [status], or
 * one of this client's, with status 0: `offline`, `bad_response`, `other_user`, `no_key`, `no_code`, `code_incomplete`,
 * `code_symbol`, `code_typo`, `code_wrong`, `personal_failed`, `storage_failed`, `mismatch`.
 */
class DirectKeysException(
    val reason: String,
    val status: Int = 0,
    /** Seconds to wait, when the server says. */
    val retryAfter: Long? = null,
    /** Worth trying again as it is: nothing was refused, it only couldn't be done now. */
    val passing: Boolean = reason in setOf("offline", "bad_response", "rate_limited") || status >= 500,
    message: String? = null,
    cause: Throwable? = null,
) : Exception(message ?: if (status == 0) reason else "$reason ($status)", cause)

// MARK: The server's answers

/** The answer's JSON, or the server's reason thrown. One that isn't a direct-keys server's says nothing about the account. */
internal fun <T> Response.read(parse: (JSONObject) -> T): T {
    if (status !in 200..299) {
        val reason = try {
            JSONObject(text).getString("error")
        } catch (e: JSONException) {
            "http_$status"
        }
        throw DirectKeysException(reason, status, retryAfter?.trim()?.toLongOrNull())
    }
    return try {
        parse(JSONObject(text))
    } catch (e: JSONException) {
        throw DirectKeysException("bad_response", status, cause = e)
    }
}

internal fun statusOf(o: JSONObject): Status = Status(
    userId = o.getString("userId"),
    now = o.getLong("now"),
    // Said, and null: an answer that leaves it out is no answer, and is never read as "no key".
    key = if (!o.has("key")) throw JSONException("no key field") else if (o.isNull("key")) null else keyOf(o.getJSONObject("key")),
    givenUp = o.getJSONArray("givenUp").objects().map(::keyOf),
)

private fun keyOf(o: JSONObject) = Status.Key(
    keyId = o.id("keyId"),
    version = o.version(),
    check = o.check(),
    createdAt = o.getLong("createdAt"),
    endsAt = o.longOrNull("endsAt"),
    copies = o.getJSONArray("copies").objects().map {
        Status.Copy(it.id("id"), it.version(), it.check(), it.getString("place"), it.getLong("createdAt"), it.longOrNull("releasedAt"), it.longOrNull("endsAt"))
    },
    code = if (o.isNull("code")) null else o.getJSONObject("code").let { Status.Code(it.id("id"), it.version(), it.getLong("createdAt")) },
)

private fun JSONObject.id(name: String): String = getString(name).also { if (!Format.isId(it)) throw JSONException("$name isn't an id") }
private fun JSONObject.check(): String = getString("check").also { if (fromBase64Url(it, Format.KEY_BYTES) == null) throw JSONException("check isn't one") }
private fun JSONObject.version(): Long = getLong("version").also { if (it < 1) throw JSONException("version isn't one") }

internal fun JSONArray.objects(): List<JSONObject> = List(length()) { getJSONObject(it) }

// isNull, not optString: Android's optString reads a JSON null as "null".
internal fun JSONObject.stringOrNull(name: String): String? = if (isNull(name)) null else getString(name)
internal fun JSONObject.longOrNull(name: String): Long? = if (isNull(name)) null else getLong(name)

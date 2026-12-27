package io.directkeys

import kotlinx.coroutines.Deferred
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/** The root key on this phone. */
class RootKey internal constructor(
    /**
     * Keep it beside what the key seals: after a start over, it says which key opens what. It comes from the key, so it is
     * the same on every phone. Empty for one the app made itself, which has no account yet.
     */
    val id: String,
    internal val root: ByteArray,
) {
    /** The app's own key, 32 random bytes, to make it the account's ([DirectKeys.takeBack]). */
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

/**
 * A key that isn't the account's, or isn't any more: one it had before somebody started over, or the app's own, when the
 * account has another.
 */
class OlderKey internal constructor(
    val id: String,
    /** The key itself, when this phone has it: to open what it sealed, or to make it the account's again ([DirectKeys.takeBack]). */
    val key: RootKey?,
    /**
     * Until when the server can still bring it back (epoch milliseconds, its clock): after that it is gone for good. Null
     * when it can't, or wasn't asked: with [key] here, this phone may be the only place that has it. Null too for the
     * server's own key, when it has never heard of the one in use here ([Opened.Open.problem]): nobody has given that one up.
     */
    val until: Long?,
    /** Its half is in this cloud: [DirectKeys.openOlder] opens it. */
    val half: Boolean,
    /** It has a recovery code: [DirectKeys.restore] opens it. */
    val code: Boolean,
) {
    override fun toString(): String = "OlderKey(id=$id, here=${key != null}, until=$until, half=$half, code=$code)"
}

/** Why the account's key can't be opened on this phone by itself. */
enum class LockedReason(internal val text: String) {
    /** The person's cloud has no half for this account: cleared, another cloud account, or not brought to this phone. */
    NO_HALF("no-half"),

    /**
     * Its half is of a key that was given up: somebody started over. [DirectKeys.openOlder] opens that one, and
     * [DirectKeys.takeBack] makes it the account's again.
     */
    GIVEN_UP("given-up"),

    /** It has one, of a copy the server doesn't have: another account's cloud, or an old copy restored. It is left as it is. */
    OTHER_HALF("other-half"),

    /** It has one that can't be read: cut short, or altered. It is left as it is. */
    DAMAGED_HALF("damaged-half"),

    /** There is no such cloud here, or it can't be used now (`personalProblem` says why). */
    NO_STORE("no-store"),

    /** Both halves are here and the seal doesn't open, or opens another key: something on the server was changed. */
    MISMATCH("mismatch"),

    /**
     * The server says that the account has no key, and this cloud has a half of one: the server lost it, or it is another
     * server's. A phone that has the key puts it back by itself; start over only if there is none.
     */
    LOST("lost"),
}

/** What [DirectKeys.open], `restore`, `startOver`, `takeBack` and `openOlder` give back. */
sealed interface Opened {
    /**
     * The account's other keys: those here, and those that can still be brought back, the last one given up first. Before them
     * all, the server's own, when it has never heard of the one in use here.
     */
    val older: List<OlderKey>

    /**
     * When the key was on this phone, it is handed over at once and the server and the cloud are asked meanwhile: this is
     * what they say, as another answer. It goes on whether or not it is waited for, and throws as `open()` does.
     */
    val check: Deferred<Opened>? get() = null

    /** The key is here. */
    class Open internal constructor(
        val key: RootKey,
        val how: How,
        /** The server says that this is the account's key. False when it wasn't asked yet ([check]) or couldn't be ([problem]). */
        val checked: Boolean,
        /**
         * What is wrong on the server's side, when something is: `offline`, `unauthorized` (sign in again; the key works
         * meanwhile), any other reason why it couldn't be asked, or `behind`: it isn't where this phone left it, so a backup
         * was put in its place, or it is another. With [checked] false too, that one has never heard of this key, and has
         * another for the account, the first of [older]. Go on with this one, and don't give the other up without having
         * opened it: the right server may come back (README, `behind`).
         */
        val problem: String?,
        val personal: Personal,
        /** Why [personal] is `FAILED`: its reason is for what the app does, and its message for the app's log. */
        val personalProblem: PersonalStoreException?,
        /**
         * Whether the person has the account's recovery code, for all this phone knows: offer one when false. The server may
         * have none, another than the last one this phone heard of, or one it never heard the end of saving. Null when nobody
         * knows.
         */
        val code: Boolean?,
        override val older: List<OlderKey>,
        override val check: Deferred<Opened>? = null,
    ) : Opened

    /** The account has a key this phone can't open by itself. */
    class Locked internal constructor(
        val why: LockedReason,
        /** `behind`, as in [Open]. */
        val problem: String?,
        /** With `NO_STORE`: why the cloud can't be used, as in [Open]. */
        val personalProblem: PersonalStoreException?,
        /** A recovery code opens one of the account's keys: its own, or one in [older]. Ask for it. */
        val code: Boolean,
        override val older: List<OlderKey>,
    ) : Opened

    /** The server wants somebody who has just signed in, or any session at all: sign in again, then the same call. */
    class SignIn internal constructor(override val older: List<OlderKey>) : Opened

    /**
     * Not now: no network, a server that failed, too many tries ([retryAfter], seconds), or another phone that is making the
     * account's first key right now (`under_way`). A start over may still have got there; this phone has its key if so.
     */
    class Later internal constructor(val reason: String, val retryAfter: Long?, override val older: List<OlderKey>) : Opened

    /** The account has no key, and it was told not to make one. */
    class Empty internal constructor(override val older: List<OlderKey>) : Opened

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

        /** It couldn't be read or written now (`personalProblem`). */
        FAILED,

        /** It wasn't looked at. */
        UNKNOWN,

        /** There is no such cloud. */
        NONE,
    }
}

/** What [DirectKeys.forget] did. */
sealed interface Forgotten {
    data object Done : Forgotten

    /**
     * Nothing: this phone would have been the last to have these keys, by their ids. None in the list when the server or the
     * cloud couldn't be asked.
     */
    data class Kept(val last: List<String>) : Forgotten
}

/** A recovery code just made, to show once. It opens nothing until `DirectKeys.save(draft)`. */
class RecoveryDraft internal constructor(internal val symbols: String) {
    /** Six groups of five: `7K2QX-9MZ4T-…`. */
    val code: String get() = RecoveryCode.write(symbols)

    /** Without the code, so one in a log opens nobody's key. */
    override fun toString(): String = "RecoveryDraft"
}

/** What the server has of an account: which copies, and where their halves are; never a half. Times are epoch milliseconds. */
class Status internal constructor(
    val userId: String,
    /** The server's clock, which `endsAt` is to be read against. */
    val now: Long,
    /** How many changes there have been to the account's keys. */
    val change: Long,
    /** The names of the last 64, the newest at the end: without the last one a phone saw, the server doesn't go on from there. */
    val marks: List<String>,
    /** The account's key; null when it has none. */
    val key: Key?,
    /** Keys the person gave up, until each one's `endsAt`. */
    val givenUp: List<Key>,
    /** Copies it had and destroyed, by their ids: what is left of these in a cloud opens nothing, and can go. */
    val ended: List<String>,
    /** Keys it had and destroyed, by their ids: a phone that holds one knows that the account went on without it. */
    val endedKeys: List<String>,
) {
    internal val keys: List<Key> get() = listOfNotNull(key) + givenUp

    class Key internal constructor(
        val keyId: String,
        val version: Long,
        val createdAt: Long,
        /** When it last became the account's. */
        val since: Long,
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
        /** When its half was last handed over. */
        val releasedAt: Long?,
        /** When a phone last said that its half is in its cloud, and good. */
        val usedAt: Long?,
        val endsAt: Long?,
    )

    class Code internal constructor(val id: String, val version: Long, val createdAt: Long)
}

/**
 * Why a call didn't go through. [reason] is the server's (`{ "error": reason }`, docs/API.md) with the HTTP [status], or
 * one of this client's, with status 0: `offline`, `bad_response`, `other_user`, `no_key`, `no_code`, `code_incomplete`,
 * `code_symbol`, `code_typo`, `code_wrong`, `personal_failed`, `storage_failed`, `not_deleted`.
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

/**
 * The answer's JSON, or the server's reason thrown. One that isn't a direct-keys server's says nothing about the account.
 * Never with the parser's own error: Android's quotes the whole text it was given, and that may hold half B and the seal.
 */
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
        throw DirectKeysException("bad_response", status)
    }
}

internal fun statusOf(o: JSONObject): Status = Status(
    userId = o.getString("userId"),
    now = o.getLong("now"),
    change = o.getLong("change"),
    marks = o.getJSONArray("marks").texts(),
    // Said, and null: an answer that leaves it out is no answer, and is never read as "no key".
    key = if (!o.has("key")) throw JSONException("no key field") else if (o.isNull("key")) null else keyOf(o.getJSONObject("key")),
    givenUp = o.getJSONArray("givenUp").objects().map(::keyOf),
    ended = o.getJSONArray("ended").texts(),
    endedKeys = o.getJSONArray("endedKeys").texts(),
)

private fun keyOf(o: JSONObject) = Status.Key(
    keyId = o.id("keyId"),
    version = o.version(),
    createdAt = o.getLong("createdAt"),
    since = o.getLong("since"),
    endsAt = o.longOrNull("endsAt"),
    copies = o.getJSONArray("copies").objects().map {
        Status.Copy(
            it.id("id"), it.version(), it.check(), it.getString("place"), it.getLong("createdAt"), it.longOrNull("releasedAt"), it.longOrNull("usedAt"), it.longOrNull("endsAt"),
        )
    },
    code = if (o.isNull("code")) null else o.getJSONObject("code").let { Status.Code(it.id("id"), it.version(), it.getLong("createdAt")) },
)

private fun JSONObject.id(name: String): String = getString(name).also { if (!Format.isId(it)) throw JSONException("$name isn't an id") }
private fun JSONObject.check(): String = getString("check").also { if (fromBase64Url(it, Format.KEY_BYTES) == null) throw JSONException("check isn't one") }
private fun JSONObject.version(): Long = getLong("version").also { if (it < 1) throw JSONException("version isn't one") }

internal fun JSONArray.objects(): List<JSONObject> = List(length()) { getJSONObject(it) }
internal fun JSONArray.texts(): List<String> = List(length()) { getString(it) }

// isNull, not optString: Android's optString reads a JSON null as "null".
internal fun JSONObject.stringOrNull(name: String): String? = if (isNull(name)) null else getString(name)
internal fun JSONObject.longOrNull(name: String): Long? = if (isNull(name)) null else getLong(name)

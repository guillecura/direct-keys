package io.directkeys

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

// Each says its id and nothing else in a log: what they carry is a key, or half of one.

/**
 * A key on this phone: its id, and its 32 bytes in base64url. [unused]: made for a request the server never answered. It
 * sealed nothing, and is kept in case that got there.
 */
internal data class HeldKey(val id: String, val root: String, val unused: Boolean = false) {
    override fun toString(): String = "HeldKey(id=$id)"
}

/** What a phone keeps of a copy it made until the server has it, with the entry for the person's cloud. */
internal data class MadeCopy(
    val id: String,
    val version: Long,
    val place: String,
    val entry: String,
    val half: String,
    val proof: String,
    val sealed: String,
) {
    /** As the server takes it: everything but the entry, which has half A. */
    fun wire(): JSONObject = JSONObject().put("id", id).put("place", place).put("half", half).put("proof", proof).put("sealed", sealed)

    override fun toString(): String = "MadeCopy(id=$id)"
}

/**
 * What a new copy takes the place of: these copies, or (null) every other one; [now] or after their wait; and the keys given
 * up that go with them, by their proofs. Only the call that asked for it does: finishing one later ends nothing.
 */
internal class Ending(val ids: List<String>?, val now: Boolean = false, val drop: List<String> = emptyList()) {
    companion object {
        val NOTHING = Ending(emptyList())
    }
}

/** Something under way, written down before it starts, so a phone that stops halfway goes on with the same one. */
internal sealed interface Making {
    data class Key(val keyId: String, val root: String, val brought: Boolean, val replaces: String?, val made: MadeCopy?) : Making {
        override fun toString(): String = "Making.Key(keyId=$keyId)"
    }

    data class Copy(val keyId: String, val made: MadeCopy) : Making
}

/** What the server had said by [at], its clock, the last time there was news: one that says less has gone back in time. */
internal data class Seen(val change: Long, val at: Long, val code: String?) {
    companion object {
        fun of(status: Status) = Seen(status.change, status.now, status.key?.code?.id)
    }
}

/** What this phone keeps, as one text in its [DeviceStore]. */
internal data class Local(
    /** The account's key as this phone last knew it; null when the account moved to one it can't open. */
    val current: String? = null,
    val keys: List<HeldKey> = emptyList(),
    val making: Making? = null,
    val seen: Seen? = null,
) {
    val held: RootKey? get() = current?.let { key(it) }

    fun root(id: String): ByteArray? = keys.firstOrNull { it.id == id }?.let { fromBase64Url(it.root, Format.KEY_BYTES) }
    fun key(id: String): RootKey? = root(id)?.let { RootKey(id, it) }

    /** The key added to what this phone has; [unused] until it is known to be somebody's. */
    fun with(id: String, root: ByteArray, unused: Boolean = false): Local = when {
        keys.none { it.id == id } -> copy(keys = keys + HeldKey(id, root.base64Url(), unused))
        unused -> this
        else -> copy(keys = keys.map { if (it.id == id) it.copy(unused = false) else it })
    }

    /** The same, and it is the account's. */
    fun using(id: String, root: ByteArray): Local = with(id, root).copy(current = id)

    /** The server says less than this phone has seen it say: a backup took its place. */
    fun behind(status: Status): Boolean = seen != null && status.change < seen.change

    /**
     * The key in use here is nowhere on the server, which went back and has had the one it shows since before: it was given
     * this one, and lost it. So the account's key is still this one, and nothing is done with a server that doesn't know.
     */
    fun forgotten(status: Status): Boolean =
        seen != null && behind(status) && held != null && status.key != null && status.key.since <= seen.at && status.keys.none { it.keyId == current }

    /** Whether the account's key has a recovery code, and it is the last one: a server that went back may show one that was replaced. */
    fun hasCode(status: Status): Boolean {
        val code = status.key?.code ?: return false
        return seen == null || !behind(status) || code.id == seen.code || code.createdAt > seen.at
    }

    fun json(): String = JSONObject()
        .put("v", 1)
        .put("current", current ?: JSONObject.NULL)
        .put("keys", JSONArray(keys.map { k -> JSONObject().put("id", k.id).put("root", k.root).also { if (k.unused) it.put("unused", true) } }))
        .put("making", making?.let { makingJson(it) } ?: JSONObject.NULL)
        .put("seen", seen?.let { JSONObject().put("change", it.change).put("at", it.at).put("code", it.code ?: JSONObject.NULL) } ?: JSONObject.NULL)
        .toString()

    companion object {
        /** What [json] wrote. Null for anything else: another version's, or damaged; never taken as "no key". */
        fun of(text: String): Local? = try {
            val o = JSONObject(text)
            val keys = o.getJSONArray("keys").objects().map { HeldKey(it.getString("id"), it.getString("root"), it.optBoolean("unused")) }
            if (o.getInt("v") != 1 || keys.any { !Format.isId(it.id) || fromBase64Url(it.root, Format.KEY_BYTES) == null }) null
            else Local(
                o.stringOrNull("current"),
                keys,
                if (o.isNull("making")) null else makingOf(o.getJSONObject("making")),
                if (o.isNull("seen")) null else o.getJSONObject("seen").let { Seen(it.getLong("change"), it.getLong("at"), it.stringOrNull("code")) },
            )
        } catch (e: JSONException) {
            null
        }

        private fun madeJson(c: MadeCopy) = c.wire().put("version", c.version).put("entry", c.entry)
        private fun madeOf(o: JSONObject) = MadeCopy(
            o.getString("id"), o.getLong("version"), o.getString("place"), o.getString("entry"), o.getString("half"), o.getString("proof"), o.getString("sealed"),
        )

        private fun makingJson(m: Making): JSONObject = when (m) {
            is Making.Key -> JSONObject().put("what", "key").put("keyId", m.keyId).put("root", m.root).put("brought", m.brought)
                .put("replaces", m.replaces ?: JSONObject.NULL).put("copy", m.made?.let { madeJson(it) } ?: JSONObject.NULL)
            is Making.Copy -> JSONObject().put("what", "copy").put("keyId", m.keyId).put("copy", madeJson(m.made))
        }

        private fun makingOf(o: JSONObject): Making =
            if (o.getString("what") == "key") {
                Making.Key(o.getString("keyId"), o.getString("root"), o.getBoolean("brought"), o.stringOrNull("replaces"), if (o.isNull("copy")) null else madeOf(o.getJSONObject("copy")))
            } else {
                Making.Copy(o.getString("keyId"), madeOf(o.getJSONObject("copy")))
            }
    }
}

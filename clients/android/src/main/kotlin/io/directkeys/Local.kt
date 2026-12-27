package io.directkeys

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

// Each says its id and nothing else in a log: what they carry is a key, or half of one.

/** A recovery code: when it was made (the server's clock), and the name of the server's last change when it was heard of. */
internal data class Paper(val id: String, val at: Long, val mark: String)

/** A key on this phone: its id, and its 32 bytes in base64url. */
internal data class HeldKey(
    val id: String,
    val root: String,
    /** The newest recovery code of it that this phone has heard of. */
    val code: Paper? = null,
    /** Codes this phone sent, and never heard whether they were taken: nobody knows if they are on the person's paper. */
    val asked: List<String> = emptyList(),
    /** Made for a request the server never answered. It sealed nothing, and is kept in case that got there. */
    val unused: Boolean = false,
) {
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

/** What this phone keeps, as one text in its [DeviceStore]. */
internal data class Local(
    /** The account's key as this phone last knew it; null when the account moved to one it can't open. */
    val current: String? = null,
    val keys: List<HeldKey> = emptyList(),
    val making: Making? = null,
    /** The last this phone saw of the server it knows. */
    val seen: Rules.LastSeen? = null,
) {
    val held: RootKey? get() = current?.let { key(it) }

    fun root(id: String): ByteArray? = keys.firstOrNull { it.id == id }?.let { fromBase64Url(it.root, Format.KEY_BYTES) }
    fun key(id: String): RootKey? = root(id)?.let { RootKey(id, it) }

    /** The key added to what this phone has; [unused] until it is known to be somebody's. */
    fun with(id: String, root: ByteArray, unused: Boolean = false): Local = when {
        keys.none { it.id == id } -> copy(keys = keys + HeldKey(id, root.base64Url(), unused = unused))
        unused -> this
        else -> on(id) { it.copy(unused = false) }
    }

    /** The same, with that key changed. */
    fun on(id: String, change: (HeldKey) -> HeldKey): Local = copy(keys = keys.map { if (it.id == id) change(it) else it })

    /** The same, and it is the account's. */
    fun using(id: String, root: ByteArray): Local = with(id, root).copy(current = id)

    /** The server doesn't go on from what this phone saw: a backup took its place, or another server. */
    fun behind(status: Status): Boolean = !Rules.goesOn(seen, status.change, status.marks)

    /**
     * The key in use here is nowhere on the server, which has had the one it shows since before this phone last looked: it
     * was given this one, and lost it. So the account's key is still this one, and nothing is done with a server that
     * doesn't know.
     */
    fun forgotten(status: Status): Boolean =
        seen != null && held != null && status.key != null && status.key.since <= seen.at && status.keys.none { it.keyId == current }

    /**
     * Whether the recovery code the server has of that key is one the person has on paper: the last this phone has heard of,
     * or one that came after it, there or by the clock. A server that went back may show one that was replaced; and one this
     * phone sent, and never heard whether it was taken, may have been thrown away.
     */
    fun hasCode(key: Status.Key, status: Status): Boolean {
        val code = key.code ?: return false
        val mine = keys.firstOrNull { it.id == key.keyId } ?: return true
        if (code.id in mine.asked) return false
        val last = mine.code ?: return true
        return code.id == last.id || last.mark in status.marks || code.createdAt > last.at
    }

    /** The same from what this phone last heard, before anybody is asked. */
    val codeHeard: Boolean? get() = if (keys.firstOrNull { it.id == current }?.code != null) true else if (seen == null) null else false

    /** The person has this one: they saved it here, or just typed it. */
    fun onPaper(key: String, id: String, at: Long, status: Status): Local =
        on(key) { held -> held.copy(code = Paper(id, at, status.marks.lastOrNull().orEmpty()), asked = held.asked - id) }

    /** After hearing the server: the newest code of each key this phone has, and how far it has got. */
    fun hearing(status: Status): Local {
        val heard = status.keys.fold(this) { next, key ->
            val code = key.code
            if (code == null || !hasCode(key, status) || keys.any { it.id == key.keyId && it.code?.id == code.id }) next else next.onPaper(key.keyId, code.id, code.createdAt, status)
        }
        return heard.copy(seen = Rules.follow(seen, status.now, status.change, status.marks))
    }

    fun json(): String = JSONObject()
        .put("v", 1)
        .put("current", current ?: JSONObject.NULL)
        .put("keys", JSONArray(keys.map(::heldJson)))
        .put("making", making?.let { makingJson(it) } ?: JSONObject.NULL)
        .put("seen", seen?.let { s -> JSONObject().put("change", s.change).put("mark", s.mark).put("at", s.at).also { if (s.away != null) it.put("away", s.away) } } ?: JSONObject.NULL)
        .toString()

    companion object {
        /** What [json] wrote. Null for anything else: another version's, or damaged; never taken as "no key". */
        fun of(text: String): Local? = try {
            val o = JSONObject(text)
            val keys = o.getJSONArray("keys").objects().map(::heldOf)
            if (o.getInt("v") != 1 || keys.any { !Format.isId(it.id) || fromBase64Url(it.root, Format.KEY_BYTES) == null }) null
            else Local(
                o.stringOrNull("current"),
                keys,
                if (o.isNull("making")) null else makingOf(o.getJSONObject("making")),
                if (o.isNull("seen")) null else o.getJSONObject("seen").let { Rules.LastSeen(it.getLong("change"), it.getString("mark"), it.getLong("at"), it.longOrNull("away")) },
            )
        } catch (e: JSONException) {
            null
        }

        private fun heldJson(k: HeldKey) = JSONObject().put("id", k.id).put("root", k.root).also {
            if (k.code != null) it.put("code", JSONObject().put("id", k.code.id).put("at", k.code.at).put("mark", k.code.mark))
            if (k.asked.isNotEmpty()) it.put("asked", JSONArray(k.asked))
            if (k.unused) it.put("unused", true)
        }
        private fun heldOf(o: JSONObject) = HeldKey(
            o.getString("id"), o.getString("root"), o.optJSONObject("code")?.let { Paper(it.getString("id"), it.getLong("at"), it.getString("mark")) },
            o.optJSONArray("asked")?.texts().orEmpty(), o.optBoolean("unused"),
        )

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

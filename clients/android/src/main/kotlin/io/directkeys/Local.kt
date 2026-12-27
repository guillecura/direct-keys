package io.directkeys

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

// Each says its id and nothing else in a log: what they carry is a key, or half of one.

/** A key on this phone: its id, and its 32 bytes in base64url. */
internal data class HeldKey(val id: String, val root: String) {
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

/** The copies a new one takes the place of: these, or (null) every other one. */
internal data class Ending(val ids: List<String>?) {
    fun json(): Any = if (ids == null) "all" else JSONArray(ids)

    companion object {
        val NONE = Ending(emptyList())
        val ALL = Ending(null)
    }
}

/** Something under way, written down before it starts, so a phone that stops halfway goes on with the same one. */
internal sealed interface Making {
    data class Key(val keyId: String, val root: String, val brought: Boolean, val replaces: String?, val made: MadeCopy?) : Making {
        override fun toString(): String = "Making.Key(keyId=$keyId)"
    }

    data class Copy(val keyId: String, val made: MadeCopy, val end: Ending, val now: Boolean) : Making
}

/** What this phone keeps, as one text in its [DeviceStore]. */
internal data class Local(
    /** The account's key as this phone last knew it; null when the account moved to one it can't open. */
    val current: String? = null,
    val keys: List<HeldKey> = emptyList(),
    val making: Making? = null,
) {
    val held: RootKey? get() = keys.firstOrNull { it.id == current }?.rootKey()
    val older: List<RootKey> get() = keys.filter { it.id != current }.map { it.rootKey() }

    private fun HeldKey.rootKey() = RootKey(id, fromBase64Url(root, Format.KEY_BYTES)!!)

    fun root(id: String): ByteArray? = keys.firstOrNull { it.id == id }?.let { fromBase64Url(it.root, Format.KEY_BYTES) }

    /** The key added to what this phone has: never over another with its id. */
    fun with(id: String, root: ByteArray): Local {
        val text = root.base64Url()
        val there = keys.firstOrNull { it.id == id } ?: return copy(keys = keys + HeldKey(id, text))
        if (there.root != text) throw DirectKeysException("mismatch", message = "two different keys under one id")
        return this
    }

    /** A key the app brought, when the account went another way: it may have sealed something, so it stays, once. */
    fun beside(id: String, root: ByteArray): Local = if (keys.any { it.root == root.base64Url() }) this else with(id, root)

    fun json(): String = JSONObject()
        .put("v", 1)
        .put("current", current ?: JSONObject.NULL)
        .put("keys", JSONArray(keys.map { JSONObject().put("id", it.id).put("root", it.root) }))
        .put("making", making?.let { makingJson(it) } ?: JSONObject.NULL)
        .toString()

    companion object {
        /** What [json] wrote. Null for anything else: another version's, or damaged; never taken as "no key". */
        fun of(text: String): Local? = try {
            val o = JSONObject(text)
            val keys = o.getJSONArray("keys").objects().map { HeldKey(it.getString("id"), it.getString("root")) }
            if (o.getInt("v") != 1 || keys.any { !Format.isId(it.id) || fromBase64Url(it.root, Format.KEY_BYTES) == null }) null
            else Local(o.stringOrNull("current"), keys, if (o.isNull("making")) null else makingOf(o.getJSONObject("making")))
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
            is Making.Copy -> JSONObject().put("what", "copy").put("keyId", m.keyId).put("copy", madeJson(m.made)).put("end", m.end.json()).put("now", m.now)
        }

        private fun makingOf(o: JSONObject): Making =
            if (o.getString("what") == "key") {
                Making.Key(o.getString("keyId"), o.getString("root"), o.getBoolean("brought"), o.stringOrNull("replaces"), if (o.isNull("copy")) null else madeOf(o.getJSONObject("copy")))
            } else {
                val ids = o.optJSONArray("end")
                Making.Copy(o.getString("keyId"), madeOf(o.getJSONObject("copy")), Ending(ids?.let { a -> List(a.length()) { a.getString(it) } }), o.getBoolean("now"))
            }
    }
}

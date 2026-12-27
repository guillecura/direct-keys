package io.directkeys

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

// What this phone keeps, in the one text of its store: a format too (docs/FORMAT.md), the same in the three clients, which
// read each other's (vectors/kept.json). A text outlives the version that wrote it, so whatever isn't a key and can't be
// understood is dropped: what this phone remembers of the server and of the paper is heard again at the next look. Never a
// key: one that can't be read leaves the whole text as it is.
//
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
    /** It was the account's on the server this phone knew, or this phone made it so in the place of another: [Rules.stands]. */
    val known: Boolean = false,
    /** It is the first that the account had on that server, and since when it is the account's. */
    val first: Long? = null,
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
    /** [brought]: it may have sealed something already. [replaces]: the account's key that it takes the place of; null when there was none. */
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

    /** The same, by what the person did on this phone: it is the account's, whatever a server that never heard of it shows. */
    fun choosing(id: String, root: ByteArray): Local = using(id, root).on(id) { it.copy(known = true, first = null) }

    /** The key that this phone has just made the account's: chosen, when it was in the place of another. */
    fun made(m: Making.Key, root: ByteArray): Local = if (m.replaces == null) using(m.keyId, root) else choosing(m.keyId, root)

    /** The server doesn't go on from what this phone saw: a backup took its place, or another server. */
    fun behind(status: Status): Boolean = !Rules.goesOn(seen, status.change, status.marks)

    /**
     * The key in use here is nowhere on the server, which never had it, or lost it ([Rules.stands]): so the account's key is
     * still this one, and nothing is done with a server that doesn't know.
     */
    fun forgotten(status: Status): Boolean {
        val mine = keys.firstOrNull { it.id == current }
        val key = status.key
        return mine != null && key != null && status.keys.none { it.keyId == mine.id } && mine.id !in status.endedKeys &&
            Rules.stands(mine.known, mine.first, seen, key.since)
    }

    /** The server's keys that aren't the one in use here: those given up, and first of all its own when it has forgotten this one. */
    fun others(status: Status): List<Status.Key> = (if (forgotten(status)) status.keys else status.givenUp).filter { it.keyId != current }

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

    /** With how far the server has got. */
    fun following(status: Status): Local {
        val ways = status.key?.let { key -> listOfNotNull(key.code?.id) + key.copies.filter { it.endsAt == null }.map { it.id } }.orEmpty()
        return copy(seen = Rules.follow(seen, status.now, status.change, status.marks, ways))
    }

    /**
     * After hearing the server: how far it has got, the newest code of each key this phone has, and which one is the
     * account's, if this is the server it knows; and since when, if that is the first the account has had there.
     */
    fun hearing(status: Status): Local {
        val heard = status.keys.fold(following(status)) { next, key ->
            val code = key.code
            if (code == null || !hasCode(key, status) || keys.any { it.id == key.keyId && it.code?.id == code.id }) next else next.onPaper(key.keyId, code.id, code.createdAt, status)
        }
        if (status.key == null || heard.behind(status)) return heard
        val first = status.key.since.takeIf { status.givenUp.isEmpty() && status.endedKeys.isEmpty() }
        return heard.on(status.key.keyId) { if (it.known) it else it.copy(known = true, first = first) }
    }

    fun json(): String = JSONObject()
        .put("v", 1)
        .put("current", current ?: JSONObject.NULL)
        .put("keys", JSONArray(keys.map(::heldJson)))
        .put("making", making?.let { makingJson(it) } ?: JSONObject.NULL)
        .put("seen", seen?.let { seenJson(it) } ?: JSONObject.NULL)
        .toString()

    companion object {
        /** What [json] wrote. Null for another version's, or one with a key that can't be read: that is never "no key", and is never written over. */
        fun of(text: String): Local? {
            val o = try {
                JSONObject(text)
            } catch (e: JSONException) {
                return null
            }
            val list = o.optJSONArray("keys")
            if (o.whole("v") != 1L || list == null) return null
            val keys = MutableList(list.length()) { heldOf(list.optJSONObject(it)) ?: return null }
            var making: Making? = null
            val m = o.optJSONObject("making")
            if (m != null) {
                val copy = madeOf(m.optJSONObject("copy"))
                val id = m.idOrNull("keyId")
                if (m.has("root")) {
                    val root = m.text("root")
                    if (id == null || root == null || fromBase64Url(root, Format.KEY_BYTES) == null) return null
                    val brought = m.opt("brought") as? Boolean
                    val replaces = m.idOrNull("replaces")
                    if (brought != null && (replaces != null || (m.has("replaces") && m.isNull("replaces")))) {
                        making = Making.Key(id, root, brought, replaces, copy)
                    } else if (keys.none { it.id == id }) {
                        // How it was to be finished can't be understood, and the key can: it stays.
                        keys += HeldKey(id, root, unused = brought == false)
                    }
                } else if (id != null && copy != null && keys.any { it.id == id }) {
                    making = Making.Copy(id, copy)
                }
            }
            return Local(o.text("current")?.takeIf { id -> keys.any { it.id == id } }, keys, making, seenOf(o.optJSONObject("seen")))
        }

        private fun heldJson(k: HeldKey) = JSONObject().put("id", k.id).put("root", k.root).also {
            if (k.code != null) it.put("code", JSONObject().put("id", k.code.id).put("at", k.code.at).put("mark", k.code.mark))
            if (k.asked.isNotEmpty()) it.put("asked", JSONArray(k.asked))
            if (k.unused) it.put("unused", true)
            if (k.known) it.put("known", true)
            if (k.first != null) it.put("first", k.first)
        }

        private fun heldOf(o: JSONObject?): HeldKey? {
            val id = o?.idOrNull("id") ?: return null
            val root = o.text("root")?.takeIf { fromBase64Url(it, Format.KEY_BYTES) != null } ?: return null
            val code = o.optJSONObject("code")?.let { c ->
                val of = c.idOrNull("id")
                val at = c.whole("at")
                if (of == null || at == null) null else Paper(of, at, c.text("mark").orEmpty())
            }
            return HeldKey(id, root, code, o.list("asked"), unused = o.opt("unused") == true, known = o.opt("known") == true, first = o.whole("first"))
        }

        private fun madeJson(c: MadeCopy) = c.wire().put("version", c.version).put("entry", c.entry)
        private fun madeOf(o: JSONObject?): MadeCopy? {
            return MadeCopy(
                o?.idOrNull("id") ?: return null, o.whole("version")?.takeIf { it > 0 } ?: return null, o.text("place") ?: return null,
                o.text("entry") ?: return null, o.text("half") ?: return null, o.text("proof") ?: return null, o.text("sealed") ?: return null,
            )
        }

        private fun makingJson(m: Making): JSONObject = when (m) {
            is Making.Key -> JSONObject().put("what", "key").put("keyId", m.keyId).put("root", m.root).put("brought", m.brought)
                .put("replaces", m.replaces ?: JSONObject.NULL).put("copy", m.made?.let { madeJson(it) } ?: JSONObject.NULL)
            is Making.Copy -> JSONObject().put("what", "copy").put("keyId", m.keyId).put("copy", madeJson(m.made))
        }

        private fun seenJson(s: Rules.LastSeen) =
            JSONObject().put("change", s.change).put("mark", s.mark).put("at", s.at).put("ways", JSONArray(s.ways)).also { if (s.away != null) it.put("away", s.away) }
        private fun seenOf(o: JSONObject?): Rules.LastSeen? {
            return Rules.LastSeen(o?.whole("change") ?: return null, o.text("mark") ?: return null, o.whole("at") ?: return null, o.list("ways"), o.whole("away"))
        }
    }
}

// What is there, if it can be understood. The parser's own getters make one thing out of another instead, each in its way: a
// text out of a number, and "null" out of nothing.
private fun JSONObject.text(name: String): String? = opt(name) as? String
private fun JSONObject.whole(name: String): Long? = opt(name).let { if (it is Int || it is Long) (it as Number).toLong() else null }
private fun JSONObject.idOrNull(name: String): String? = text(name)?.takeIf { Format.isId(it) }
private fun JSONObject.list(name: String): List<String> {
    val a = optJSONArray(name) ?: return emptyList()
    return List(a.length()) { a.opt(it) as? String ?: return emptyList() }
}

package io.directkeys

import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import kotlin.coroutines.cancellation.CancellationException

/**
 * A key that follows its person to a new phone by itself, and that neither the server nor their cloud can open alone
 * (github.com/guillecura/direct-keys). The phone makes a random root key and seals it with two random halves: one goes to
 * the person's own cloud (Google Block Store, HUAWEI Drive), the other to your server, which hands it back only to a
 * session that signed in minutes ago, to a device that proves it holds the first.
 *
 * ```kotlin
 * // One per account, made once somebody has signed in.
 * val keys = DirectKeys(context, "https://api.example.com/keys", user.id, BlockStore(context)) {
 *     mapOf("Authorization" to "Bearer ${session.accessToken()}")
 * }
 *
 * when (val r = keys.open()) {                                // at each start, and after each sign-in
 *     is Opened.Open -> {
 *         val documents = SecretKeySpec(r.key.derive("documents"), "AES")
 *         if (r.code == false) offerRecoveryCode()
 *     }
 *     is Opened.Locked -> if (r.code) askForRecoveryCode() else explainAndOfferToStartOver()   // then keys.restore(code)
 *     is Opened.SignIn -> signInAgain()                       // then open() again
 *     is Opened.Later -> tryLater()
 *     Opened.Empty -> Unit
 * }
 * ```
 *
 * The recovery code is shown once: `val draft = keys.newCode()`, show `draft.code`, and `keys.save(draft)` when the
 * person says they wrote it down.
 *
 * Everything runs off the main thread, one call at a time. A call that is cancelled halfway is finished by the next one.
 */
class DirectKeys internal constructor(
    /**
     * The person's id: the same text the server's `authorize` gives, letter for letter. A UUID goes in lower case, on
     * every platform.
     */
    val userId: String,
    private val server: Transport,
    private val device: DeviceStore,
    private val cloud: PersonalStore?,
    private val account: String,
) {
    /**
     * [personal]: the person's own cloud, null where there is none. [device]: where this phone keeps the key, one store
     * for this account (the Android Keystore unless told otherwise). [namespace] tells apart two servers with the same
     * people and the same cloud: give a test build that talks to another one its own (`staging`). [headers]: whatever the server's `authorize` reads, asked for at each request.
     */
    constructor(
        context: Context,
        url: String,
        userId: String,
        personal: PersonalStore?,
        device: DeviceStore? = null,
        namespace: String = "default",
        headers: suspend () -> Map<String, String>,
    ) : this(
        userId,
        HttpTransport(url, headers = headers),
        device ?: KeystoreDeviceStore(context, Format.accountTag(namespace, userId)),
        personal,
        Format.accountTag(namespace, userId),
    )

    init {
        require(userId.isNotEmpty()) { "a user id is 1 to 256 bytes of text" }
    }

    // MARK: What the app calls

    /**
     * The account's key on this phone: the one it holds, or brought back with both halves, or the account's first. It
     * never makes a key for an account that has one, and never ends a way back.
     *
     * [create] false when the app knows the account has sealed data already: a server that lost its table looks like a
     * person's first day. [adopt]: a 32-byte key the app already has on this phone, to be the account's root key. Only a
     * random one: what the server keeps to recognize it would let it guess a key that came from a password.
     */
    suspend fun open(create: Boolean = true, adopt: ByteArray? = null): Opened {
        require(adopt == null || adopt.size == Format.KEY_BYTES) { "a root key is 32 bytes" }
        val work: Work = { local, status -> decide(local, status, create, adopt) }
        return opening(inHand = true, work = work, again = work)
    }

    /**
     * The key from the recovery code, as typed. Throws `code_incomplete`, `code_symbol` or `code_typo` before asking
     * anybody, `code_wrong` when no key of the account opens with it, and `no_code` when the account has none.
     */
    suspend fun restore(code: String): Opened {
        val symbols = RecoveryCode.read(code)
        val work: Work = { local, status -> restore(symbols, local, status) }
        return opening(inHand = false, work = work, again = work)
    }

    /** A new recovery code, to show once. Nothing changes until [save]. */
    fun newCode(): RecoveryDraft = RecoveryDraft(RecoveryCode.newSymbols())

    /** The person wrote the code down: from here on it opens the key, and the one before stops working. */
    suspend fun save(draft: RecoveryDraft): Unit = alone<Unit> {
        var attempt = 1
        while (true) {
            val (_, _, key, root) = withRoot()
            val at = place(key.keyId, Format.newId(), key.version + 1)
            val code = JSONObject()
                .put("id", at.id)
                .put("proof", Format.codeProof(draft.symbols, userId, key.keyId, at.id).base64Url())
                .put("sealed", Format.sealWithCode(root, draft.symbols, at))
            val body = JSONObject().put("keyId", key.keyId).put("proof", proof(root, key.keyId)).put("version", at.version).put("code", code)
            try {
                post("/code", body) { answer -> checked(statusOf(answer.getJSONObject("status"))) }
                break
            } catch (e: DirectKeysException) {
                if (e.reason != "conflict" || attempt == TRIES) throw e
                attempt += 1
            }
        }
    }

    /**
     * New halves for the same root key: nothing sealed with it changes. The copies this cloud opened wait 30 days and go,
     * since the new half may take a while to reach the cloud. [everywhere]: every other copy too, in any cloud. [now]:
     * they go at once, for a half that is in somebody else's hands.
     */
    suspend fun rotate(everywhere: Boolean = false, now: Boolean = false): Unit = alone<Unit> {
        val (local, status) = withRoot()
        val found = halves(status)
        val matching = (found.seen as? Rules.Halves.Read)?.matching ?: throw DirectKeysException("personal_failed", message = "the person's cloud can't be read now")
        val after = addCopy(local, status, if (everywhere) Ending.ALL else Ending(matching), now)
        val left = after.status.keys.flatMap { key -> key.copies.map { it.id } }
        // The halves whose other half was destroyed just now: they open nothing.
        for (half in found.fitting) {
            if (half.id !in left) takeOut(half.id)
        }
    }

    /**
     * Another key for the account, when this one can't be opened any more. What it sealed stays sealed: ask first. The
     * server keeps the key given up for 30 days. With a [key] this phone still has (`older`), that one is the account's
     * again; with the app's own (`RootKey(bytes)`), that one is.
     */
    suspend fun startOver(key: RootKey? = null): Opened {
        val root = key?.root ?: Format.random(Format.KEY_BYTES)
        // If another phone changes the key meanwhile, what it left is opened like any other: never given up in its turn.
        val asIs: Work = { local, status -> decide(local, status, create = false, adopt = null) }
        return opening(inHand = false, work = { local, status -> startOver(key, root, local, status, asIs) }, again = asIs)
    }

    /** The keys given up whose half has turned up in this cloud, opened: they come in `older` from then on. */
    suspend fun openOlder(): List<RootKey> = alone {
        var (local, status) = settle(Known(load(), look()))
        val wanted = halves(status).fitting.filter { half -> half.keyId != status.key?.keyId && local.keys.none { it.id == half.keyId } }
        if (wanted.isNotEmpty()) {
            for ((id, root) in release(status, wanted)) local = local.with(id, root)
            save(local)
        }
        local.older
    }

    /** What the server has: the copies and where their halves are, the recovery code's date. */
    suspend fun status(): Status = alone { look() }

    /** Takes the key off this phone (a sign-out). False, and nothing done, unless there is another way back to it or [evenIfLast]. */
    suspend fun forget(evenIfLast: Boolean = false): Boolean = alone {
        val may = evenIfLast || hasWayBack()
        if (may) save(Local())
        may
    }

    private suspend fun hasWayBack(): Boolean {
        val local = load()
        if (local.keys.isEmpty() && local.making == null) return true
        if (local.making != null) return false
        val status = try {
            look()
        } catch (e: DirectKeysException) {
            return false
        }
        val fitting = halves(status).fitting
        return local.keys.all { key -> fitting.any { it.keyId == key.id } || status.keys.any { it.keyId == key.id && it.code != null } }
    }

    /**
     * After the account was deleted on the server: takes the key off this phone, and every half under this account's name
     * out of this cloud (another server's too, if it has the same people and wasn't given a namespace of its own).
     */
    suspend fun erase(): Unit = alone<Unit> {
        save(Local())
        val from = cloud ?: return@alone
        try {
            for (entry in from.list(account)) from.remove(account, entry.id)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // They open nothing any more: the server destroyed the other halves.
            throw DirectKeysException("personal_failed", message = "the halves couldn't be taken out of the person's cloud now", cause = e)
        }
    }

    // MARK: One thing at a time

    private val lock = Mutex()

    /** Off the main thread: the Keystore and the network both take their time. */
    private suspend fun <T> alone(work: suspend () -> T): T = lock.withLock { withContext(Dispatchers.IO) { work() } }

    // MARK: This phone

    private fun load(): Local {
        val text = try {
            device.read()
        } catch (e: Exception) {
            throw DirectKeysException("storage_failed", message = "this phone's key can't be read now", cause = e)
        } ?: return Local()
        return Local.of(text) ?: throw DirectKeysException("storage_failed", message = "this phone's key was written by another version, or is damaged")
    }

    private fun save(local: Local): Local {
        try {
            device.write(if (local.keys.isEmpty() && local.making == null) null else local.json())
        } catch (e: Exception) {
            throw DirectKeysException("storage_failed", message = "the key couldn't be kept on this phone", cause = e)
        }
        return local
    }

    // MARK: The server

    private suspend fun <T> post(path: String, body: JSONObject, parse: (JSONObject) -> T): T = server.call("POST", path, body.toString()).read(parse)

    private fun checked(status: Status): Status {
        // Another account's session, or the same id written another way: sealing with it would leave a copy no other phone opens.
        if (status.userId != userId) throw DirectKeysException("other_user", message = "the server's session is of another user id than the one these keys were made for")
        return status
    }

    private suspend fun look(): Status = try {
        checked(server.call("GET", "", null).read { statusOf(it) })
    } catch (e: DirectKeysException) {
        // A 404 from a gateway, a 400: the server wasn't read, whatever it was.
        throw if (e.passing || e.reason in STOPS) e else DirectKeysException(e.reason, e.status, passing = true, cause = e)
    }

    private fun place(keyId: String, id: String, version: Long) = Format.Place(userId, keyId, id, version)
    private fun proof(root: ByteArray, keyId: String): String = Format.rootProof(root, userId, keyId).base64Url()
    private fun isRoot(root: ByteArray, key: Status.Key): Boolean = Format.check(Format.rootProof(root, userId, key.keyId)) == key.check

    // MARK: The person's cloud

    private class Found(
        /** Against the copies of the account's key. */
        val seen: Rules.Halves,
        /** Every half that could be read. */
        val halves: List<Format.Half> = emptyList(),
        /** Those that are of a copy the server has, of the account's key or of one given up, proven by the copy's check. */
        val fitting: List<Format.Half> = emptyList(),
    )

    /** What the cloud gives, or null when it can't now. */
    private suspend fun entries(): List<PersonalEntry>? = try {
        cloud?.list(account)
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        null
    }

    /** The halves there, and how they stand against the copies the server has. Nothing is released to find out. */
    private suspend fun halves(status: Status): Found {
        if (cloud == null) return Found(Rules.Halves.NoStore)
        val entries = entries() ?: return Found(Rules.Halves.Unreadable)
        val halves = entries.mapNotNull { Format.Half.of(it.text) }
        val fitting = halves.filter { half ->
            val copy = status.keys.firstOrNull { it.keyId == half.keyId }?.copies?.firstOrNull { it.id == half.id && it.version == half.version }
            // The right names with another half would look like a way back that isn't: the check tells.
            copy != null && Format.check(Format.halfProof(half.personal, userId, half.keyId, half.id)) == copy.check
        }
        val matching = fitting.filter { it.keyId == status.key?.keyId }.map { it.id }
        return Found(Rules.Halves.Read(matching, others = halves.size - matching.size, damaged = entries.size - halves.size), halves, fitting)
    }

    private enum class Placed { THERE, UNSEEN, REFUSED }

    /** A half put in the cloud and read back from it: `THERE` to the letter, `UNSEEN` when it was taken but doesn't show yet, `REFUSED`. */
    private suspend fun put(copy: MadeCopy): Placed {
        if (cloud == null) return Placed.REFUSED
        val entry = PersonalEntry(copy.id, copy.entry)
        try {
            cloud.add(account, entry)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            return Placed.REFUSED
        }
        return if (entries()?.contains(entry) == true) Placed.THERE else Placed.UNSEEN
    }

    /**
     * Takes a half back out of the cloud. Only one whose copy the server just said it doesn't have: one it refused, or
     * destroyed. When it isn't sure, the half stays: it opens nothing alone, and `strays` clears it in a week.
     */
    private suspend fun takeOut(id: String) {
        try {
            cloud?.remove(account, id)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // It stays, then.
        }
    }

    private fun newCopy(root: ByteArray, keyId: String, version: Long, madeAt: Long, cloud: PersonalStore): MadeCopy {
        val at = place(keyId, Format.newId(), version)
        val personal = Format.random(Format.KEY_BYTES)
        val half = Format.random(Format.KEY_BYTES)
        return MadeCopy(
            id = at.id,
            version = version,
            place = cloud.place,
            entry = Format.Half(keyId, at.id, version, madeAt, personal).entry,
            half = half.base64Url(),
            proof = Format.halfProof(personal, userId, keyId, at.id).base64Url(),
            sealed = Format.sealWithHalves(root, personal, half, at),
        )
    }

    /** What the server says it kept, opened with the half the cloud gave back: only then is the copy counted on. */
    private fun prove(answer: JSONObject, copy: MadeCopy, keyId: String, root: ByteArray) {
        val kept = answer.optJSONObject("copy")
        val mine = Format.Half.of(copy.entry)
        val half = kept?.stringOrNull("half")?.let { fromBase64Url(it, Format.KEY_BYTES) }
        val sealed = kept?.stringOrNull("sealed")
        val opened = if (mine != null && half != null && sealed != null) Format.openWithHalves(sealed, mine.personal, half, place(keyId, copy.id, copy.version)) else null
        if (opened == null || !opened.contentEquals(root)) throw DirectKeysException("bad_response", message = "the server kept something else than the copy it was given")
    }

    // MARK: Making a key, and copies of it

    private data class Known(val local: Local, val status: Status)

    /**
     * The key being made, taken to the server: its half in the cloud first, so a copy the server has is one that opens.
     * Only called while the server doesn't have the key.
     */
    private suspend fun commitKey(before: Local, making: Making.Key): Known {
        var local = before
        var made = making.made
        if (made != null && put(made) != Placed.THERE) {
            // Nowhere to put it now: the key goes without a copy, and one is added at the next start.
            made = null
            local = save(local.copy(making = making.copy(made = null)))
        }
        val sent = made
        val root = fromBase64Url(making.root, Format.KEY_BYTES)!!
        val body = JSONObject()
            .put("keyId", making.keyId)
            .put("proof", proof(root, making.keyId))
            .put("copy", sent?.wire() ?: JSONObject.NULL)
            .put("replaces", making.replaces ?: JSONObject.NULL)
        val status = try {
            post("/key", body) { answer ->
                if (sent != null) prove(answer, sent, making.keyId, root)
                checked(statusOf(answer.getJSONObject("status")))
            }
        } catch (e: DirectKeysException) {
            // Refused: this one is over. A conflict isn't said to be until the server is looked at again.
            if (e.reason in REFUSED && e.reason != "conflict") {
                if (sent != null) takeOut(sent.id)
                save(dropped(local, making, root))
            }
            throw e
        }
        return Known(save(local.with(making.keyId, root).copy(current = making.keyId, making = null)), status)
    }

    /** Without the key that was being made: nobody was given one made here, and one the app brought is kept beside. */
    private fun dropped(local: Local, making: Making.Key, root: ByteArray): Local {
        val left = if (making.brought) local.beside(making.keyId, root) else local
        return left.copy(making = null)
    }

    private suspend fun makeKey(local: Local, status: Status, id: String, root: ByteArray, brought: Boolean, replaces: String?): Known {
        val making = Making.Key(id, root.base64Url(), brought, replaces, cloud?.let { newCopy(root, id, 1, status.now, it) })
        return commitKey(save(local.copy(making = making)), making)
    }

    /** The copy being made, taken to the server. Sent twice, it is answered the same: what the server kept, to be proven. */
    private suspend fun commitCopy(local: Local, m: Making.Copy): Known {
        val root = local.root(m.keyId) ?: throw DirectKeysException("no_key")
        val placed = put(m.made)
        if (placed != Placed.THERE) {
            // One that was taken but doesn't show yet is waited for: the next start goes on with this same copy.
            if (placed == Placed.REFUSED) save(local.copy(making = null))
            throw DirectKeysException("personal_failed", message = "the half couldn't be put in the person's cloud")
        }
        val body = JSONObject()
            .put("keyId", m.keyId)
            .put("proof", proof(root, m.keyId))
            .put("version", m.made.version)
            .put("copy", m.made.wire())
            .put("end", m.end.json())
            .put("when", if (m.now) "now" else "later")
        val status = try {
            post("/copies", body) { answer ->
                prove(answer, m.made, m.keyId, root)
                checked(statusOf(answer.getJSONObject("status")))
            }
        } catch (e: DirectKeysException) {
            if (e.reason in REFUSED) {
                takeOut(m.made.id)
                save(local.copy(making = null))
            }
            throw e
        }
        return Known(save(local.copy(making = null)), status)
    }

    /** A copy with new halves, beside the others; those in [end] go. Tried again over what another phone changed meanwhile. */
    private suspend fun addCopy(before: Local, now: Status, end: Ending, atOnce: Boolean): Known {
        val keyId = now.key?.keyId ?: throw DirectKeysException("no_key")
        val root = before.root(keyId) ?: throw DirectKeysException("no_key")
        val to = cloud ?: throw DirectKeysException("personal_failed", message = "there is no cloud to put a half in")
        var local = before
        var status = now
        var attempt = 1
        while (true) {
            val key = status.key
            if (key == null || key.keyId != keyId) throw DirectKeysException("conflict", 409)
            val making = Making.Copy(keyId, newCopy(root, keyId, key.version + 1, status.now, to), end, atOnce)
            local = save(local.copy(making = making))
            try {
                return commitCopy(local, making)
            } catch (e: DirectKeysException) {
                if (e.reason != "conflict" || attempt == TRIES) throw e
                attempt += 1
                local = load()
                status = look()
            }
        }
    }

    /**
     * Finishes what a start before this one left halfway, or drops it when the account went another way. A copy that
     * can't be finished now stays under way for the next start: a key in hand never waits for it.
     */
    private suspend fun settle(before: Known): Known {
        var known = before
        repeat(TRIES) {
            val (local, status) = known
            val m = local.making ?: return known
            try {
                known = when (m) {
                    is Making.Copy -> settleCopy(local, status, m)
                    is Making.Key -> settleKey(local, status, m)
                }
            } catch (e: DirectKeysException) {
                if (e.reason != "conflict") {
                    if (m is Making.Key || e.reason in STOPS || e.reason == "storage_failed") throw e
                    return Known(load(), status)
                }
                known = Known(load(), look())
            }
        }
        // The server says one thing and answers another, time after time. The key stays under way, the same one, and no
        // other is made on top of it.
        if (known.local.making is Making.Key) throw DirectKeysException("conflict", 409, passing = true)
        return known
    }

    private suspend fun settleCopy(local: Local, status: Status, m: Making.Copy): Known {
        val key = status.key
        // Sent again even when it is there: only the answer says what was kept, and nobody has seen it.
        val goesOn = key != null && key.keyId == m.keyId && (key.copies.any { it.id == m.made.id } || key.version == m.made.version - 1)
        if (goesOn) return commitCopy(local, m)
        takeOut(m.made.id)
        return Known(save(local.copy(making = null)), status)
    }

    private suspend fun settleKey(local: Local, status: Status, m: Making.Key): Known {
        val root = fromBase64Url(m.root, Format.KEY_BYTES)!!
        val there = status.keys.firstOrNull { isRoot(root, it) }
        if (there != null) {
            // It got there, and only the answer was lost: from here on the key is this phone's, and its copy is proven like
            // any other. Or another phone brought the same key first, under an id of its own.
            val own = there.keyId == status.key?.keyId
            val made = if (own && there.keyId == m.keyId) m.made else null
            val next = local.with(there.keyId, root).copy(
                current = if (own) there.keyId else null,
                making = if (made == null) null else Making.Copy(m.keyId, made, Ending.NONE, now = false),
            )
            return Known(save(next), status)
        }
        if (m.replaces == null && status.key == null) return commitKey(local, m)
        // Another phone's key got there first; or this was a start over that never reached the server, which is asked for
        // again or not at all.
        if (m.made != null) takeOut(m.made.id)
        return Known(save(dropped(local, m, root)), status)
    }

    // MARK: Opening

    /** The keys behind those halves: each half's copy asked for with the proof of holding it, and opened with both. */
    private suspend fun release(status: Status, halves: List<Format.Half>): Map<String, ByteArray> {
        val asked = halves.take(MAX_ASKED)
        val copies = JSONArray(asked.map { JSONObject().put("id", it.id).put("proof", Format.halfProof(it.personal, userId, it.keyId, it.id).base64Url()) })
        val given = post("/release", JSONObject().put("copies", copies).put("codes", JSONArray())) { it.getJSONArray("copies").objects() }
        val out = LinkedHashMap<String, ByteArray>()
        for (half in asked) {
            // Every field but half B and the seal is the half's own, from the person's cloud: the server can't say which copy this is.
            val copy = given.firstOrNull { it.stringOrNull("id") == half.id } ?: continue
            val sealed = copy.stringOrNull("sealed") ?: continue
            val other = copy.stringOrNull("half")?.let { fromBase64Url(it, Format.KEY_BYTES) } ?: continue
            val root = Format.openWithHalves(sealed, half.personal, other, place(half.keyId, half.id, half.version)) ?: continue
            val key = status.keys.firstOrNull { it.keyId == half.keyId } ?: continue
            if (isRoot(root, key)) out.putIfAbsent(half.keyId, root)
        }
        return out
    }

    /** The key is here. Its copies are looked after too, but nothing that goes wrong with them may stand in its way. */
    private suspend fun ready(before: Local, now: Status?, how: Opened.How, seen: Found? = null): Opened {
        var local = before
        var status = now
        var personal = if (cloud == null) Opened.Personal.NONE else Opened.Personal.FAILED
        val key = now?.key
        if (now != null && key != null && cloud != null) {
            try {
                val found = seen ?: halves(now)
                // One under way is finished before another is made, or a cloud that is slow to show them would fill up.
                val next = if (local.making != null) Rules.CopyStep.LEAVE else Rules.copyStep(found.seen, key.copies.map { it.id to it.endsAt }, now.now)
                var latest: Status = now
                if (next == Rules.CopyStep.ADD) {
                    val added = addCopy(local, now, Ending.NONE, atOnce = false)
                    local = added.local
                    latest = added.status
                    status = latest
                }
                if (next != Rules.CopyStep.LEAVE) {
                    personal = if (next == Rules.CopyStep.ADD) Opened.Personal.ADDED else Opened.Personal.KEPT
                    // A copy works, so the halves that open nothing any more can go: those of this account's keys. One of a
                    // key this server never had may be another server's, that has the same people: it isn't this one's to judge.
                    val ids = latest.keys.map { it.keyId }
                    val mine = found.halves.filter { it.keyId in ids }.map { it.id to it.madeAt }
                    val known = latest.keys.flatMap { k -> k.copies.map { it.id } }
                    for (id in Rules.strays(mine, known, latest.now)) takeOut(id)
                }
            } catch (e: DirectKeysException) {
                if (e.reason == "storage_failed") throw e
                local = load()
            }
        }
        val held = local.held ?: throw DirectKeysException("no_key")
        return Opened.Open(held, how, checked = now != null, personal = personal, code = status?.let { it.key?.code != null }, older = local.older)
    }

    private suspend fun decide(before: Local, status: Status, create: Boolean, adopt: ByteArray?): Opened {
        var local = before
        val mine = local.held
        val root = mine?.root ?: adopt
        val found = halves(status)
        val key = status.key
        val here = when {
            root == null -> Rules.Here.NONE
            key != null && isRoot(root, key) -> Rules.Here.SAME
            else -> Rules.Here.OTHER
        }
        // The account went on to a key this phone doesn't have: from now on the one here is an earlier one, whatever comes next.
        if (mine != null && key != null && here == Rules.Here.OTHER) local = save(local.copy(current = null))
        val how = if (mine == null) Opened.How.ADOPTED else Opened.How.HERE
        return when (val next = Rules.step(here, if (key == null) Rules.Account.NONE else Rules.Account.KEY, found.seen, create)) {
            is Rules.Step.Use -> {
                if (local.current != key!!.keyId) local = save(local.with(key.keyId, root!!).copy(current = key.keyId))
                ready(local, status, how, found)
            }
            Rules.Step.Publish -> {
                // The server lost it, or the app brings one. A key that had an id keeps it: what it sealed names it.
                val made = makeKey(local, status, mine?.id ?: Format.newId(), root!!, brought = true, replaces = null)
                ready(made.local, made.status, how)
            }
            Rules.Step.Create -> {
                val made = makeKey(local, status, Format.newId(), Format.random(Format.KEY_BYTES), brought = false, replaces = null)
                ready(made.local, made.status, Opened.How.CREATED)
            }
            Rules.Step.Empty -> Opened.Empty
            is Rules.Step.Release -> {
                // The account's own first; those of keys given up come along if there is room.
                val opened = release(status, found.fitting.sortedBy { it.id !in next.copies })
                for ((id, bytes) in opened) local = local.with(id, bytes)
                if (key!!.keyId in opened) {
                    ready(save(local.copy(current = key.keyId)), status, Opened.How.RESTORED, found)
                } else {
                    if (opened.isNotEmpty()) save(local)
                    Opened.Locked(LockedReason.MISMATCH, key.code != null, local.older)
                }
            }
            is Rules.Step.Locked -> Opened.Locked(next.why, key?.code != null, local.older)
            // Only when the server can't be read, and it was.
            Rules.Step.Wait -> throw DirectKeysException("offline")
        }
    }

    private suspend fun restore(symbols: String, before: Local, status: Status): Opened {
        var local = before
        val keys = status.keys.mapNotNull { key -> key.code?.let { key to place(key.keyId, it.id, it.version) } }.take(MAX_ASKED)
        if (keys.isEmpty()) throw DirectKeysException("no_code", message = "the account has no recovery code")
        val codes = JSONArray(keys.map { (key, at) -> JSONObject().put("id", at.id).put("proof", Format.codeProof(symbols, userId, key.keyId, at.id).base64Url()) })
        val given = post("/release", JSONObject().put("copies", JSONArray()).put("codes", codes)) { it.getJSONArray("codes").objects() }
        val opened = mutableListOf<String>()
        for ((key, at) in keys) {
            val sealed = given.firstOrNull { it.stringOrNull("id") == at.id }?.stringOrNull("sealed") ?: continue
            val root = Format.openWithCode(sealed, symbols, at) ?: continue
            if (!isRoot(root, key)) continue
            opened += key.keyId
            local = local.with(key.keyId, root)
        }
        if (opened.isEmpty()) throw DirectKeysException("code_wrong", message = "no key of the account opens with this code")
        val own = status.key?.keyId?.takeIf { it in opened }
        // The code of a key given up opens that one, kept beside; the account's own is still to be opened another way.
        return if (own != null) ready(save(local.copy(current = own)), status, Opened.How.CODE) else decide(save(local), status, create = false, adopt = null)
    }

    private suspend fun startOver(key: RootKey?, root: ByteArray, local: Local, status: Status, asIs: Work): Opened {
        val current = status.key
        if (key != null && current != null) {
            if (isRoot(root, current)) return asIs(save(local.with(current.keyId, root).copy(current = current.keyId)), status)
            if (status.givenUp.any { it.keyId == key.id }) {
                val body = JSONObject().put("keyId", key.id).put("proof", proof(root, key.id)).put("copy", JSONObject.NULL).put("replaces", current.keyId)
                val after = post("/key", body) { checked(statusOf(it.getJSONObject("status"))) }
                return ready(save(local.with(key.id, root).copy(current = key.id)), after, Opened.How.HERE)
            }
        }
        val made = makeKey(local, status, Format.newId(), root, brought = key != null, replaces = current?.keyId)
        return ready(made.local, made.status, if (key == null) Opened.How.CREATED else Opened.How.ADOPTED)
    }

    /**
     * Runs [work] with what this phone has and what the server says, and turns what can't be done now into a state. When
     * another phone changes the account in between, [again] runs over what that left. With [inHand], a server that can't
     * be read leaves the key this phone has, unchecked.
     */
    private suspend fun opening(inHand: Boolean, work: Work, again: Work): Opened = alone {
        try {
            tried(work, again)
        } catch (e: DirectKeysException) {
            if (e.reason == "reauth_needed") Opened.SignIn(load().older) else if (e.passing) later(e, inHand) else throw e
        }
    }

    private suspend fun tried(work: Work, again: Work): Opened {
        var known = settle(Known(load(), look()))
        var attempt = 1
        while (true) {
            try {
                val now = if (attempt == 1) work else again
                return now(known.local, known.status)
            } catch (e: DirectKeysException) {
                if (e.reason != "conflict") throw e
                if (attempt == TRIES) throw DirectKeysException("conflict", e.status, passing = true, cause = e)
                attempt += 1
                known = settle(Known(load(), look()))
            }
        }
    }

    private suspend fun later(e: DirectKeysException, inHand: Boolean): Opened {
        val local = load()
        val here = if (inHand && local.held != null) Rules.Here.OTHER else Rules.Here.NONE
        val next = Rules.step(here, Rules.Account.UNKNOWN, Rules.Halves.Unreadable, create = false)
        return if (next is Rules.Step.Use) ready(local, null, Opened.How.HERE) else Opened.Later(e.reason, e.retryAfter, local.older)
    }

    private data class Rooted(val local: Local, val status: Status, val key: Status.Key, val root: ByteArray)

    /** For what needs the account's key on this phone: it, and the server's status. */
    private suspend fun withRoot(): Rooted {
        val (local, status) = settle(Known(load(), look()))
        val root = local.held?.root
        val key = status.key
        if (root == null || key == null || !isRoot(root, key)) throw DirectKeysException("no_key", message = "this phone doesn't have the account's key: open() first")
        return Rooted(local, status, key, root)
    }

    companion object {
        /**
         * What is wrong with a recovery code as typed, before restoring with it: `code_incomplete` (keep the button off),
         * `code_symbol`, `code_typo`, or null when it is a code. Nobody is asked.
         */
        fun codeProblem(typed: String): String? = try {
            RecoveryCode.read(typed)
            null
        } catch (e: DirectKeysException) {
            e.reason
        }

        /** Tries at a change another phone got ahead of. */
        private const val TRIES = 4

        /** What one release may ask for. */
        private const val MAX_ASKED = 8

        /** Answers after which what was sent is not there, and won't be: the server looked, and said no. */
        private val REFUSED = setOf("conflict", "wrong_proof", "too_many_copies", "too_many_keys", "last_way", "gone", "bad_request", "reauth_needed")

        /** What the server says that a phone with the key must hear too. Any other failure to read it leaves the key it has. */
        private val STOPS = setOf("unauthorized", "gone", "other_user")
    }
}

private typealias Work = suspend (Local, Status) -> Opened

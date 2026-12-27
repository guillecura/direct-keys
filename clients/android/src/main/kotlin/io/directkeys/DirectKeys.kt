package io.directkeys

import android.content.Context
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.lang.ref.WeakReference
import kotlin.coroutines.cancellation.CancellationException

/**
 * A key that follows its person to a new phone by itself, and that neither the server nor their cloud can open alone
 * (github.com/guillecura/direct-keys). The phone makes a random root key and seals it with two random halves: one goes to
 * the person's own cloud (Google Block Store, HUAWEI Drive), the other to your server, which hands it back only to a
 * session that signed in minutes ago, to a device that proves it holds the first.
 *
 * ```kotlin
 * // Made once somebody has signed in.
 * val keys = DirectKeys(context, "https://api.example.com/keys", user.id, BlockStore(context)) {
 *     mapOf("Authorization" to "Bearer ${session.accessToken()}")
 * }
 *
 * fun show(answer: Opened) = when (answer) {
 *     is Opened.Open -> {
 *         vault.key = SecretKeySpec(answer.key.derive("documents"), "AES")
 *         if (answer.code == false) offerRecoveryCode() else Unit
 *     }
 *     is Opened.Locked -> if (answer.code) askForRecoveryCode() else explain(answer)   // then keys.restore(code)
 *     is Opened.SignIn -> signInAgain()                       // then open() again
 *     is Opened.Later -> tryLater()
 *     is Opened.Empty -> Unit
 * }
 *
 * val first = keys.open(create = !account.hasDocuments)       // at each start, and after each sign-in
 * show(first)
 * first.check?.let { show(it.await()) }                       // it was on this phone: what the server and the cloud say
 * ```
 *
 * The recovery code is shown once: `val draft = keys.newCode()`, show `draft.code`, and `keys.save(draft)` when the
 * person says they wrote it down.
 *
 * Everything runs off the main thread, one call at a time for each account, however many of these the app makes in one
 * process. A call that is cancelled halfway is finished by the next one. Only a key that is on the phone already doesn't
 * wait for anything: `open()` hands it over at once, and asks the server and the cloud meanwhile.
 */
class DirectKeys internal constructor(
    /**
     * The person's id: the same text the server's `authorize` gives, letter for letter, and for ever: with another one,
     * neither the cloud nor the recovery code opens anything. A UUID goes in lower case, on every platform.
     */
    val userId: String,
    private val server: Transport,
    private val device: DeviceStore,
    private val cloud: PersonalStore?,
    private val account: String,
    /** How long a cloud that doesn't answer is waited for. */
    private val patienceMs: Long = 20_000,
) {
    /**
     * [personal]: the person's own cloud, null where there is none. [device]: where this phone keeps the key, one store
     * for this account (the Android Keystore unless told otherwise). [namespace] tells apart two servers with the same
     * people and the same cloud: give a test build that talks to another one its own (`staging`). [headers]: whatever the
     * server's `authorize` reads, asked for at each request.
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

    /** A key with its id. */
    private class Brought(val id: String, val root: ByteArray)

    // MARK: What the app calls

    /**
     * The account's key on this phone: the one it holds, at once; or brought back with both halves; or the account's first.
     * It never makes a key for an account that has one, nor for one whose cloud has a half of one.
     *
     * [create]: whether a first key may be made. False when the app knows that the account has sealed data already: a server
     * that lost its table looks like a person's first day. [adopt]: a 32-byte key the app already has on this phone, to be
     * the account's root key; when the account has another, it comes back in `older`. Only a random one: what the server and
     * the cloud keep to recognize it would let them guess a key that came from a password.
     */
    suspend fun open(create: Boolean, adopt: ByteArray? = null): Opened {
        require(adopt == null || adopt.size == Format.KEY_BYTES) { "a root key is 32 bytes" }
        val brought = adopt?.let { Brought(Format.keyId(it, userId), it.copyOf()) }
        val local = withContext(Dispatchers.IO) { load() }
        val mine = local.held ?: return asked(create, brought)
        // The key is here, and nobody has to say so first: not a network that swallows the request, nor a cloud that hangs.
        val check = onItsOwn.async { asked(create, brought) }
        val with = if (brought == null) local else local.with(brought.id, brought.root)
        return Opened.Open(
            mine, Opened.How.HERE, checked = false, problem = null, personal = if (cloud == null) Opened.Personal.NONE else Opened.Personal.UNKNOWN, personalProblem = null,
            code = local.codeHeard, older = olderOf(with, null, null), check = check,
        )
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
            val (local, _, key, root) = withRoot()
            val at = place(key.keyId, Format.newId(), key.version + 1)
            val code = JSONObject()
                .put("id", at.id)
                .put("proof", Format.codeProof(draft.symbols, userId, key.keyId, at.id).base64Url())
                .put("sealed", Format.sealWithCode(root, draft.symbols, at))
            val body = JSONObject().put("proof", proof(root)).put("version", at.version).put("code", code)
            // Written down first: if no answer comes, the app says it couldn't, and nobody knows what the person keeps.
            save(local.on(key.keyId) { it.copy(asked = (it.asked + at.id).takeLast(MAX_UNANSWERED)) })
            try {
                val status = post("/code", body) { answer -> checked(statusOf(answer.getJSONObject("status"))) }
                save(load().onPaper(key.keyId, at.id, status.key?.code?.createdAt ?: status.now, status).following(status))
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
     * they go at once, for a half that is in somebody else's hands; with both, so does what the server keeps of the older
     * keys this phone has. The new half may not have left this phone yet, so without a recovery code [now] is refused
     * (`no_code`), unless [withoutCode] says that it is known.
     */
    suspend fun rotate(everywhere: Boolean = false, now: Boolean = false, withoutCode: Boolean = false): Unit = alone<Unit> {
        val (local, status, key) = withRoot()
        if (now && !withoutCode && !local.hasCode(key, status)) {
            throw DirectKeysException("no_code", message = "the old half goes now and the new one may not have reached the cloud: save a recovery code first, or say withoutCode")
        }
        val found = halves(status)
        val matching = (found.seen as? Rules.Halves.Read)?.matching ?: throw DirectKeysException("personal_failed", message = "the person's cloud can't be read now")
        // A key given up goes before its time only for who has it, so for the ones here.
        val older = if (everywhere && now) status.givenUp.mapNotNull { local.root(it.keyId) } else emptyList()
        val after = try {
            addCopy(local, status, Ending(if (everywhere) null else matching, now, older.map(::proof)))
        } catch (e: CloudFailed) {
            throw DirectKeysException("personal_failed", message = "the half couldn't be put in the person's cloud", cause = e.why)
        }
        told(after.local, after.status)
        clear(found, after.status)
    }

    /**
     * A new key for the account, when its own can't be opened any more. What that one sealed stays sealed: ask first. The
     * server keeps it for 30 days, and until then it can be brought back.
     */
    suspend fun startOver(): Opened {
        val root = Format.random(Format.KEY_BYTES)
        // If another phone changes the key meanwhile, what it left is opened like any other: never given up in its turn.
        return opening(inHand = false, again = asIs, work = { local, status ->
            val made = makeKey(local, status, root, brought = false, replaces = status.key?.keyId)
            ready(made.local, made.status, Opened.How.CREATED)
        })
    }

    /**
     * Makes this key the account's again, in place of the one it has, which is given up in its turn: one of `older`, or the
     * app's own (`RootKey(bytes)`).
     */
    suspend fun takeBack(key: RootKey): Opened {
        val root = key.root
        val id = Format.keyId(root, userId)
        return opening(inHand = false, again = asIs, work = { local, status ->
            val was = if (local.root(id) == null) Opened.How.ADOPTED else Opened.How.HERE
            val current = status.key
            if (current?.keyId == id) {
                asIs(save(local.choosing(id, root)), status)
            } else if (current != null && status.givenUp.any { it.keyId == id }) {
                // It comes back as it was, with its copies and its code.
                val body = JSONObject().put("proof", proof(root)).put("copy", JSONObject.NULL).put("replaces", current.keyId)
                val after = post("/key", body) { checked(statusOf(it.getJSONObject("status"))) }
                ready(save(local.choosing(id, root)), after, was)
            } else {
                val made = makeKey(local, status, root, brought = true, replaces = current?.keyId)
                ready(made.local, made.status, was)
            }
        })
    }

    /** Opens the keys in `older` whose half is in this cloud, and answers as [open] does, with them there. */
    suspend fun openOlder(): Opened {
        val work: Work = { before, status ->
            var local = before
            val fitting = halves(status).fitting
            val wanted = before.others(status).filter { before.root(it.keyId) == null }.flatMap { key -> fitting.filter { it.keyId == key.keyId } }
            if (wanted.isNotEmpty()) {
                for (key in release(wanted)) local = local.with(key.id, key.root)
                save(local)
            }
            asIs(local, status)
        }
        return opening(inHand = true, work = work, again = work)
    }

    /** What the server has: the copies and where their halves are, the recovery code's date. */
    suspend fun status(): Status = alone { look() }

    /**
     * Takes the key off this phone (a sign-out), unless it would be the last to have one: only the account's key, with a
     * copy in use whose half is in this cloud or with its recovery code, can be had again. While the server isn't the one
     * this phone knew (`behind`), it counts only on those that that one had. **Look at the answer**: it may have done nothing.
     * [evenIfLast] does it all the same.
     */
    suspend fun forget(evenIfLast: Boolean = false): Forgotten = alone {
        val last = if (evenIfLast) null else lost()
        if (last == null) save(Local())
        if (last == null) Forgotten.Done else Forgotten.Kept(last)
    }

    /** The keys only this phone has, by their ids: null when none is; and empty when it couldn't be asked. */
    private suspend fun lost(): List<String>? {
        val before = load()
        if (before.keys.isEmpty() && before.making == null) return null
        val (local, status) = try {
            settle(Known(before, look()))
        } catch (e: DirectKeysException) {
            return emptyList()
        }
        val found = halves(status)
        // A way back that ends is no way back: neither a copy that waits to go, nor a key that was given up. Nor is one that
        // wasn't on the server this phone knew when it last saw it: it goes with this one if that one comes back.
        val key = status.key
        val stays = { id: String -> !local.behind(status) || id in local.seen!!.ways }
        val again = key != null && (
            (local.hasCode(key, status) && stays(key.code!!.id)) ||
                key.copies.any { copy -> copy.endsAt == null && stays(copy.id) && found.fitting.any { it.id == copy.id } }
            )
        val lost = local.keys.filter { !it.unused && !(again && it.id == key?.keyId) }.map { it.id }
        return if (lost.isEmpty()) null else if (found.seen == Rules.Halves.Unreadable && lost == listOf(key?.keyId)) emptyList() else lost
    }

    /**
     * After the account was deleted: takes the key off this phone, and every half under this account's name out of this cloud
     * (another server's too, if it has the same people and wasn't given a namespace of its own). At a sign-out it is
     * [forget], never this.
     *
     * [confirmed]: your server has answered that the account is deleted. Say true only then: a session that ended is also
     * what is left when a deletion didn't go through. When false, the only word that will do is this server's own, `gone`; a
     * session that ended is thrown (`unauthorized`). Either way it throws `not_deleted`, with nothing done, while the server
     * has a key of the account's.
     */
    suspend fun erase(confirmed: Boolean): Unit = alone<Unit> {
        val status = try {
            look()
        } catch (e: DirectKeysException) {
            // `gone` is this server's own word. A session that ended isn't: a deletion that failed leaves one too.
            if (e.reason != "gone" && !(e.reason == "unauthorized" && confirmed)) throw e
            null
        }
        if (status != null && (status.key != null || !confirmed)) {
            throw DirectKeysException("not_deleted", message = if (status.key != null) "the server still has the account's key: delete the account first" else "the server doesn't say that the account was deleted")
        }
        save(Local())
        if (cloud == null) return@alone
        try {
            for (entry in patiently { it.list(account) }) patiently { it.remove(account, entry.id) }
        } catch (e: PersonalStoreException) {
            // They open nothing any more: the server destroyed the other halves.
            throw DirectKeysException("personal_failed", message = "the halves couldn't be taken out of the person's cloud now", cause = e)
        }
    }

    // MARK: One thing at a time

    private val lock = lockOf(device)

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
    private fun proof(root: ByteArray): String = Format.rootProof(root, userId).base64Url()
    private fun proof(half: Format.Half): String = Format.halfProof(half.personal, userId, half.keyId, half.id).base64Url()

    /** What the server says, remembered when there is news. */
    private fun told(local: Local, status: Status): Local {
        val next = local.hearing(status)
        return if (local.keys.isEmpty() || next == local) local else save(next)
    }

    // MARK: The person's cloud

    private class Found(
        /** Against the copies of the account's key. */
        val seen: Rules.Halves,
        /** Every half that could be read. */
        val halves: List<Format.Half> = emptyList(),
        /** Those that are of a copy the server has, of the account's key or of one given up, proven by the copy's check. */
        val fitting: List<Format.Half> = emptyList(),
        /** Why it couldn't be read. */
        val problem: PersonalStoreException? = null,
    )

    /** What a cloud answers, or why it doesn't: a [PersonalStoreException] whatever it threw. Nothing else waits with one that hangs. */
    private suspend fun <T> patiently(work: suspend (PersonalStore) -> T): T {
        val from = cloud ?: throw PersonalStoreException(PersonalStoreException.Reason.UNAVAILABLE, "there is no cloud")
        return try {
            inTime(patienceMs) { work(from) }
        } catch (e: CancellationException) {
            throw e
        } catch (e: PersonalStoreException) {
            throw e
        } catch (e: Late) {
            throw PersonalStoreException(PersonalStoreException.Reason.TIMEOUT, "the person's cloud didn't answer")
        } catch (e: Exception) {
            throw PersonalStoreException(PersonalStoreException.Reason.FAILED, e.message ?: "the person's cloud failed", e)
        }
    }

    /** The halves there, and how they stand against the copies the server has. Nothing is released to find out. */
    private suspend fun halves(status: Status): Found {
        if (cloud == null) return Found(Rules.Halves.NoStore)
        val entries = try {
            patiently { it.list(account) }
        } catch (e: PersonalStoreException) {
            return Found(Rules.Halves.Unreadable, problem = e)
        }
        val halves = entries.mapNotNull { Format.Half.of(it.text) }
        val fitting = halves.filter { half ->
            val copy = status.keys.firstOrNull { it.keyId == half.keyId }?.copies?.firstOrNull { it.id == half.id && it.version == half.version }
            // The right names with another half would look like a way back that isn't: the check tells.
            copy != null && Format.check(Format.halfProof(half.personal, userId, half.keyId, half.id)) == copy.check
        }
        val matching = fitting.filter { it.keyId == status.key?.keyId }.map { it.id }
        val recent = halves.count { it !in fitting && Rules.underWay(it.madeAt, status.now) }
        val seen = Rules.Halves.Read(matching, earlier = fitting.size - matching.size, others = halves.size - fitting.size, recent = recent, damaged = entries.size - halves.size)
        return Found(seen, halves, fitting)
    }

    /** The half couldn't be put in the person's cloud, and why. */
    private class CloudFailed(val why: PersonalStoreException) : Exception(why)

    /**
     * A half put in the cloud and read back from it, to the letter. Throws when it isn't there: for `PENDING` or `TIMEOUT` when
     * it may have been taken and doesn't show yet.
     */
    private suspend fun put(copy: MadeCopy) {
        val entry = PersonalEntry(copy.id, copy.entry)
        val shown = try {
            patiently { it.add(account, entry) }
            try {
                patiently { it.list(account) }.contains(entry)
            } catch (e: PersonalStoreException) {
                false
            }
        } catch (e: PersonalStoreException) {
            throw CloudFailed(e)
        }
        if (!shown) throw CloudFailed(pending())
    }

    private fun pending() = PersonalStoreException(PersonalStoreException.Reason.PENDING, "the person's cloud took the half and doesn't show it yet")
    private val CloudFailed.mayBeThere: Boolean get() = why.reason == PersonalStoreException.Reason.PENDING || why.reason == PersonalStoreException.Reason.TIMEOUT

    /**
     * Takes a half out of the cloud: only one whose copy the server has just refused, or says that it destroyed. Any other
     * stays, since alone it opens nothing.
     */
    private suspend fun takeOut(id: String) {
        try {
            if (cloud != null) patiently { it.remove(account, id) }
        } catch (e: PersonalStoreException) {
            // It stays, then.
        }
    }

    /** Takes out what is left in the cloud of the copies that were destroyed. */
    private suspend fun clear(found: Found, status: Status) {
        val copies = status.keys.flatMap { key -> key.copies.map { it.id } }
        for (id in Rules.strays(found.halves.map { it.id }, copies, status.ended)) takeOut(id)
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
        if (made != null) {
            try {
                put(made)
            } catch (e: CloudFailed) {
                // Nowhere to put it now: the key goes without a copy, and one is added right after, or at the next start.
                made = null
                local = save(local.copy(making = making.copy(made = null)))
            }
        }
        val sent = made
        val root = fromBase64Url(making.root, Format.KEY_BYTES)!!
        val body = JSONObject()
            .put("proof", proof(root))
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
                save((if (making.brought) local.with(making.keyId, root) else local).copy(making = null))
            }
            throw e
        }
        return Known(save(local.made(making, root).copy(making = null)), status)
    }

    private suspend fun makeKey(local: Local, status: Status, root: ByteArray, brought: Boolean, replaces: String?): Known {
        val id = Format.keyId(root, userId)
        val making = Making.Key(id, root.base64Url(), brought, replaces, cloud?.let { newCopy(root, id, 1, status.now, it) })
        return commitKey(save(local.copy(making = making)), making)
    }

    /** The copy being made, taken to the server. Sent twice, it is answered the same: what the server kept, to be proven. */
    private suspend fun commitCopy(local: Local, m: Making.Copy, ending: Ending): Known {
        val root = local.root(m.keyId) ?: throw DirectKeysException("no_key")
        try {
            put(m.made)
        } catch (e: CloudFailed) {
            // One that was taken but doesn't show yet is waited for: the next start goes on with this same copy.
            if (!e.mayBeThere) save(local.copy(making = null))
            throw e
        }
        val body = JSONObject()
            .put("proof", proof(root))
            .put("version", m.made.version)
            .put("copy", m.made.wire())
            .put("end", if (ending.ids == null) "all" else JSONArray(ending.ids))
            .put("when", if (ending.now) "now" else "later")
            .put("drop", JSONArray(ending.drop))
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

    /** A copy with new halves, beside the others; those in [ending] go. Tried again over what another phone changed meanwhile. */
    private suspend fun addCopy(before: Local, now: Status, ending: Ending = Ending.NOTHING): Known {
        val keyId = now.key?.keyId ?: throw DirectKeysException("no_key")
        val root = before.root(keyId) ?: throw DirectKeysException("no_key")
        val to = cloud ?: throw DirectKeysException("personal_failed", message = "there is no cloud to put a half in")
        var local = before
        var status = now
        var attempt = 1
        while (true) {
            val key = status.key
            if (key == null || key.keyId != keyId) throw DirectKeysException("conflict", 409)
            val making = Making.Copy(keyId, newCopy(root, keyId, key.version + 1, status.now, to))
            local = save(local.copy(making = making))
            try {
                return commitCopy(local, making, ending)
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
     * can't be finished now stays under way for the next start: a key in hand never waits for it. What the app was told had
     * failed isn't done now: a rotation is finished by adding its copy, and ends no other. The half of what is dropped stays
     * in the cloud unless it is sure that its copy will never be there: alone it opens nothing.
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
            } catch (e: CloudFailed) {
                return Known(load(), status)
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
        return if (goesOn) commitCopy(local, m, Ending.NOTHING) else Known(save(local.copy(making = null)), status)
    }

    private suspend fun settleKey(local: Local, status: Status, m: Making.Key): Known {
        val root = fromBase64Url(m.root, Format.KEY_BYTES)!!
        val there = status.keys.firstOrNull { it.keyId == m.keyId }
        if (there != null) {
            // It got there, and only the answer was lost: from here on the key is this phone's, and its copy is proven like
            // any other. Or another phone brought the same key first, and the copy isn't there: one is added later.
            if (there != status.key) return Known(save(local.with(m.keyId, root).copy(current = null, making = null)), status)
            return Known(save(local.made(m, root).copy(making = m.made?.let { Making.Copy(m.keyId, it) })), status)
        }
        if (m.replaces == null && status.key == null) return commitKey(local, m)
        // Another phone's first key got there before this one, which can't any more. Or this was a start over that hasn't
        // reached the server: it is asked for again or not at all, but it may still be on its way. Its key is kept, and never
        // handed out as one.
        if (m.made != null && m.replaces == null) takeOut(m.made.id)
        return Known(save(local.with(m.keyId, root, unused = !m.brought).copy(making = null)), status)
    }

    // MARK: What is said to the app

    /**
     * The account's other keys: its own on a server that has forgotten the one in use here; those the server can still bring
     * back, the last one given up first; and those only this phone has.
     */
    private fun olderOf(local: Local, status: Status?, found: Found?): List<OlderKey> {
        val there = status?.let { local.others(it) }.orEmpty()
        val here = local.keys.filter { key -> key.id != local.current && !key.unused && there.none { it.keyId == key.id } }.reversed()
        return there.map { key ->
            OlderKey(key.keyId, local.key(key.keyId), until = key.endsAt, half = found?.fitting?.any { it.keyId == key.keyId } == true, code = status != null && local.hasCode(key, status))
        } + here.map { OlderKey(it.id, local.key(it.id), until = null, half = false, code = false) }
    }

    private fun locked(before: Local, status: Status, found: Found, why: LockedReason): Opened {
        val local = told(before, status)
        return Opened.Locked(why, if (local.behind(status)) BEHIND else null, found.problem, code = status.keys.any { local.hasCode(it, status) }, older = olderOf(local, status, found))
    }

    /** Says that the halves of the copies in use are here and good, once a day: or they would look like copies nobody uses. */
    private suspend fun sayUsed(status: Status, found: Found) {
        val key = status.key ?: return
        for (copy in key.copies) {
            if (copy.endsAt != null || status.now - maxOf(copy.createdAt, copy.releasedAt ?: 0, copy.usedAt ?: 0) < DAY_MS) continue
            val half = found.fitting.firstOrNull { it.id == copy.id && it.keyId == key.keyId } ?: continue
            try {
                post("/used", JSONObject().put("id", copy.id).put("proof", proof(half))) { }
            } catch (e: DirectKeysException) {
                // It says so tomorrow, then.
            }
        }
    }

    /** The key is here. Its copies are looked after too, but nothing that goes wrong with them may stand in its way. */
    private suspend fun ready(before: Local, now: Status?, how: Opened.How, seen: Found? = null, problem: String? = null): Opened {
        var local = before
        var status = now
        var found = seen
        var personal = if (cloud == null) Opened.Personal.NONE else if (now == null) Opened.Personal.UNKNOWN else Opened.Personal.FAILED
        var why: PersonalStoreException? = null
        if (now?.key != null && cloud != null) {
            try {
                val there = seen ?: halves(now)
                found = there
                why = there.problem
                // One under way is finished before another is made, or a cloud that is slow to show them would fill up.
                val next = if (local.making != null) Rules.CopyStep.LEAVE else Rules.copyStep(there.seen, now.key.copies.map { it.id to it.endsAt }, now.now)
                when (next) {
                    Rules.CopyStep.LEAVE -> why = why ?: pending()
                    Rules.CopyStep.ADD -> addCopy(local, now).let { local = it.local; status = it.status }
                    Rules.CopyStep.KEEP -> sayUsed(now, there)
                }
                if (next != Rules.CopyStep.LEAVE) {
                    personal = if (next == Rules.CopyStep.ADD) Opened.Personal.ADDED else Opened.Personal.KEPT
                    // A copy works, so what is left of those that were destroyed can go.
                    clear(there, status ?: now)
                }
            } catch (e: CloudFailed) {
                why = e.why
                local = load()
            } catch (e: DirectKeysException) {
                if (e.reason == "storage_failed") throw e
                why = PersonalStoreException(PersonalStoreException.Reason.SERVER, "the server took no copy: ${e.reason}", e)
                local = load()
            }
        }
        val known = status
        if (known != null) local = told(local, known)
        val held = local.held ?: throw DirectKeysException("no_key")
        return Opened.Open(
            held, how, checked = now != null, problem = problem ?: if (known != null && local.behind(known)) BEHIND else null, personal = personal, personalProblem = why,
            code = known?.key?.let { local.hasCode(it, known) } ?: local.codeHeard, older = olderOf(local, known, found),
        )
    }

    // MARK: Opening

    /** The keys behind those halves: each half's copy asked for with the proof of holding it, and opened with both. */
    private suspend fun release(halves: List<Format.Half>): List<Brought> {
        val asked = halves.take(MAX_ASKED)
        val copies = JSONArray(asked.map { JSONObject().put("id", it.id).put("proof", proof(it)) })
        return post("/release", JSONObject().put("copies", copies).put("codes", JSONArray())) { answer ->
            val got = answer.getJSONArray("copies").objects()
            val out = mutableListOf<Brought>()
            for (half in asked) {
                val copy = got.firstOrNull { it.stringOrNull("id") == half.id } ?: continue
                val other = copy.stringOrNull("half")?.let { fromBase64Url(it, Format.KEY_BYTES) } ?: continue
                val sealed = copy.stringOrNull("sealed") ?: continue
                // Every field but half B and the seal is the half's own, from the person's cloud: the server can't say which
                // copy this is, and the key's id, which comes from the key, says that it is the one the half was made for.
                val root = Format.openWithHalves(sealed, half.personal, other, place(half.keyId, half.id, half.version)) ?: continue
                if (Format.keyId(root, userId) == half.keyId && out.none { it.id == half.keyId }) out += Brought(half.keyId, root)
            }
            out
        }
    }

    private suspend fun asked(create: Boolean, adopt: Brought?): Opened {
        val work: Work = { local, status -> decide(local, status, create, adopt) }
        return opening(inHand = true, work = work, again = work)
    }

    /** What this phone has and the server says, as they are: for when another phone changed the account in between. */
    private val asIs: Work = { local, status -> decide(local, status, create = false, adopt = null) }

    private suspend fun decide(before: Local, status: Status, create: Boolean, adopt: Brought?): Opened {
        var local = before
        val key = status.key
        val using = local.held
        if (using != null && local.forgotten(status)) {
            local = told(local, status)
            if (adopt != null && local.root(adopt.id) == null) local = save(local.with(adopt.id, adopt.root))
            return Opened.Open(
                using, Opened.How.HERE, checked = false, problem = BEHIND, personal = if (cloud == null) Opened.Personal.NONE else Opened.Personal.UNKNOWN, personalProblem = null,
                code = null, older = olderOf(local, status, halves(status)),
            )
        }
        // The account's key may be an earlier one here: another phone took it back, or the server was another for a while.
        if (key != null && local.current != key.keyId) local.root(key.keyId)?.let { local = save(local.using(key.keyId, it)) }
        var mine = local.held
        // The account went on to another key: from now on the one here is an earlier one, whatever comes next. The other may
        // be the one the app brings.
        if (mine != null && key != null && mine.id != key.keyId) {
            local = save(local.copy(current = null))
            if (adopt?.id == key.keyId) mine = null
        }
        val found = halves(status)
        // The app's own key is the first of an account that has none; not of one whose cloud says that it had another.
        val strange = (found.seen as? Rules.Halves.Read)?.let { it.damaged > 0 } == true || found.halves.any { it.keyId != adopt?.id }
        val own = mine?.let { Brought(it.id, it.root) } ?: adopt?.takeIf { key != null || !strange }
        // And when the account has another, the app's stays here, among the older ones.
        if (adopt != null && adopt.id != (key?.keyId ?: own?.id) && local.root(adopt.id) == null) local = save(local.with(adopt.id, adopt.root))
        val here = if (own == null) Rules.Here.NONE else if (own.id == key?.keyId) Rules.Here.SAME else Rules.Here.OTHER
        return when (val next = Rules.step(here, if (key == null) Rules.Account.NONE else Rules.Account.KEY, found.seen, create)) {
            is Rules.Step.Use -> {
                if (local.current != own!!.id) local = save(local.using(own.id, own.root))
                ready(local, status, if (mine == null) Opened.How.ADOPTED else Opened.How.HERE, found)
            }
            Rules.Step.Publish -> {
                // The server lost it, and is told so to the app; or the app brings one.
                val made = makeKey(local, status, own!!.root, brought = true, replaces = null)
                if (mine == null) ready(made.local, made.status, Opened.How.ADOPTED) else ready(made.local, made.status, Opened.How.HERE, problem = BEHIND)
            }
            Rules.Step.Create -> {
                val made = makeKey(local, status, Format.random(Format.KEY_BYTES), brought = false, replaces = null)
                ready(made.local, made.status, Opened.How.CREATED)
            }
            Rules.Step.Empty -> Opened.Empty(olderOf(local, status, found))
            is Rules.Step.Release -> {
                // The account's own first; those of keys given up come along if there is room.
                val (its, others) = found.fitting.partition { it.id in next.copies }
                val opened = release(its + others.filter { local.root(it.keyId) == null })
                for (one in opened) local = local.with(one.id, one.root)
                if (opened.any { it.id == key?.keyId }) return ready(save(local.copy(current = key?.keyId)), status, Opened.How.RESTORED, found)
                if (opened.isNotEmpty()) save(local)
                locked(local, status, found, LockedReason.MISMATCH)
            }
            is Rules.Step.Locked -> locked(local, status, found, next.why)
            // The server was read, so it is another phone making the account's first key: there will be one in a moment.
            Rules.Step.Wait -> throw DirectKeysException("under_way", passing = true)
        }
    }

    private suspend fun restore(symbols: String, before: Local, status: Status): Opened {
        var local = before
        val keys = status.keys.mapNotNull { key -> key.code?.let { Triple(key, place(key.keyId, it.id, it.version), it.createdAt) } }.take(MAX_ASKED)
        if (keys.isEmpty()) throw DirectKeysException("no_code", message = "the account has no recovery code")
        val codes = JSONArray(keys.map { (key, at) -> JSONObject().put("id", at.id).put("proof", Format.codeProof(symbols, userId, key.keyId, at.id).base64Url()) })
        val sealed = post("/release", JSONObject().put("copies", JSONArray()).put("codes", codes)) { answer ->
            answer.getJSONArray("codes").objects().associate { it.getString("id") to it.stringOrNull("sealed") }
        }
        val opened = mutableListOf<String>()
        for ((key, at, made) in keys) {
            val root = sealed[at.id]?.let { Format.openWithCode(it, symbols, at) } ?: continue
            if (Format.keyId(root, userId) != key.keyId) continue
            opened += key.keyId
            local = local.with(key.keyId, root).onPaper(key.keyId, at.id, made, status)
        }
        if (opened.isEmpty()) throw DirectKeysException("code_wrong", message = "no key of the account opens with this code")
        val own = status.key?.keyId?.takeIf { it in opened }
        // The code of a key given up opens that one, kept among the older; the account's own is still to be opened another way.
        return if (own != null) ready(save(local.copy(current = own)), status, Opened.How.CODE) else asIs(save(local), status)
    }

    /**
     * Runs [work] with what this phone has and what the server says, and turns what can't be done now into a state. When
     * another phone changes the account in between, [again] runs over what that left. With [inHand], a server that can't
     * be read, or a session that ended, leaves the key this phone has, unchecked.
     */
    private suspend fun opening(inHand: Boolean, work: Work, again: Work): Opened = alone {
        try {
            tried(work, again)
        } catch (e: DirectKeysException) {
            when {
                e.reason == "storage_failed" -> throw e
                e.reason == "reauth_needed" -> Opened.SignIn(olderOf(load(), null, null))
                e.passing || e.reason == "unauthorized" -> later(e, inHand)
                else -> throw e
            }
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
        if (next is Rules.Step.Use) return ready(local, null, Opened.How.HERE, problem = e.reason)
        val older = olderOf(local, null, null)
        return if (e.reason == "unauthorized") Opened.SignIn(older) else Opened.Later(e.reason, e.retryAfter, older)
    }

    private data class Rooted(val local: Local, val status: Status, val key: Status.Key, val root: ByteArray)

    /** For what needs the account's key on this phone: it, and the server's status. */
    private suspend fun withRoot(): Rooted {
        val (local, status) = settle(Known(load(), look()))
        val key = status.key
        val root = key?.let { local.root(it.keyId) }
        if (root == null || local.current != key.keyId) throw DirectKeysException("no_key", message = "this phone doesn't have the account's key: open() first")
        return Rooted(local, status, key, root)
    }

    companion object {
        private val locks = HashMap<Any, WeakReference<Mutex>>()

        /**
         * One for each store in this process: a screen made again makes another of these for the same account, and what one is
         * about to write has to be what it read.
         */
        internal fun lockOf(device: DeviceStore): Mutex = synchronized(locks) {
            val place: Any = (device as? KeystoreDeviceStore)?.path ?: System.identityHashCode(device)
            locks[place]?.get() ?: Mutex().also { locks[place] = WeakReference(it) }
        }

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

        /** Codes sent and never answered that a phone remembers of a key. */
        private const val MAX_UNANSWERED = 64

        private const val DAY_MS = 86_400_000L

        /** The server isn't where this phone left it. */
        private const val BEHIND = "behind"

        /** Answers after which what was sent is not there, and won't be: the server looked, and said no. */
        private val REFUSED = setOf("conflict", "wrong_proof", "too_many_copies", "too_many_keys", "last_way", "gone", "bad_request", "reauth_needed")

        /** What the server says of the account or of the session, rather than of itself: never taken for a failure to read it. */
        private val STOPS = setOf("unauthorized", "gone", "other_user")
    }
}

private typealias Work = suspend (Local, Status) -> Opened

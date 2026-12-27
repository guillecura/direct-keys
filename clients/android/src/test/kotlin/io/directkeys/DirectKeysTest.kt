package io.directkeys

import io.directkeys.PersonalStoreException.Reason
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID

/** The client's flows against the real server, the same as the Swift client's and test/client.test.ts. */
class DirectKeysTest {
    /** What stops a phone: every operation from the [at]th on fails, as when its battery ends. */
    private class Power(private val at: Int = Int.MAX_VALUE) {
        var used = 0
            private set

        @Synchronized fun use() {
            used += 1
            if (used >= at) throw IllegalStateException("no power")
        }
    }

    private class PoweredDevice(private val inner: MemoryDeviceStore, private val power: Power) : DeviceStore {
        override fun read(): String? { power.use(); return inner.read() }
        override fun write(text: String?) { power.use(); inner.write(text) }
    }

    private class PoweredCloud(private val inner: MemoryPersonalStore, private val power: Power) : PersonalStore {
        override val place: String get() = inner.place
        override suspend fun list(account: String): List<PersonalEntry> { power.use(); return inner.list(account) }
        override suspend fun add(account: String, entry: PersonalEntry) { power.use(); inner.add(account, entry) }
        override suspend fun remove(account: String, id: String) { power.use(); inner.remove(account, id) }
    }

    /** A cloud that takes a question and never answers: blocked where nothing can cancel it, as a hung service is. */
    private class HangingCloud : PersonalStore {
        override val place: String = "hanging"
        private fun never(): Nothing { while (true) Thread.sleep(60_000) }
        override suspend fun list(account: String): List<PersonalEntry> = never()
        override suspend fun add(account: String, entry: PersonalEntry): Unit = never()
        override suspend fun remove(account: String, id: String): Unit = never()
    }

    private var userId = UUID.randomUUID().toString()

    private fun device(
        cloud: MemoryPersonalStore? = MemoryPersonalStore(),
        store: MemoryDeviceStore = MemoryDeviceStore(),
        user: String = userId,
        signedInAt: String = "now",
        power: Power = Power(),
    ) = on(cloud?.let { PoweredCloud(it, power) }, PoweredDevice(store, power), user, signedInAt, power)

    private fun on(cloud: PersonalStore?, store: DeviceStore, user: String = userId, signedInAt: String = "now", power: Power = Power(), patienceMs: Long = 20_000) = DirectKeys(
        userId,
        HttpTransport(NodeServer.url) {
            power.use()
            mapOf("Authorization" to "Bearer $user|$signedInAt")
        },
        store,
        cloud,
        Format.accountTag("default", userId),
        patienceMs,
    )

    /** `open()`, and all it ends up saying: with the key on the phone, what the server and the cloud say once it was handed over. */
    private suspend fun DirectKeys.full(create: Boolean = true, adopt: ByteArray? = null): Opened = open(create, adopt).let { it.check?.await() ?: it }

    private fun opened(r: Opened): Opened.Open = r as? Opened.Open ?: throw AssertionError("not open: $r")
    private fun locked(r: Opened): Opened.Locked = r as? Opened.Locked ?: throw AssertionError("not locked: $r")
    private suspend fun reason(work: suspend () -> Unit): String? = try { work(); null } catch (e: DirectKeysException) { e.reason }

    /** A person's record kept under a name, and put back: the database of another day. */
    private fun keep(name: String) = NodeServer.control("keep?user=$userId&as=$name")
    private fun put(name: String) = NodeServer.control("put?user=$userId&as=$name")

    /** What a cloud has reaches another phone's. */
    private suspend fun arrives(from: MemoryPersonalStore, to: MemoryPersonalStore) {
        for (entry in from.entries) to.add(Format.accountTag("default", userId), entry)
    }

    /** The server's clock, moved on that much: the same one for every test of this run. */
    private fun clock(on: Long = 0): Long = JSONObject(NodeServer.control("advance?ms=$on")).getLong("now")
    private fun old(ms: Long = 3_600_000) = (System.currentTimeMillis() - ms).toString()

    @Test fun theFirstPhoneMakesTheKeyAndANewOneHasItByItself() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore("block-store")
        val store = MemoryDeviceStore()
        val first = opened(device(cloud, store).full())
        assertEquals(Opened.How.CREATED, first.how)
        assertEquals(Opened.Personal.KEPT, first.personal)
        assertEquals(false, first.code)
        val next = opened(device(cloud).full())
        assertEquals(Opened.How.RESTORED, next.how)
        assertEquals(first.key.id, next.key.id)
        assertArrayEquals(first.key.derive("documents"), next.key.derive("documents"))
        assertFalse(next.key.derive("documents").contentEquals(next.key.derive("notes")))
        // The next start: it is here, at once, and what the server says comes after.
        val here = opened(device(cloud, store).open(create = false))
        assertEquals(Opened.How.HERE, here.how)
        assertFalse(here.checked)
        assertEquals("what this phone last heard", false, here.code)
        val after = opened(here.check!!.await())
        assertTrue(after.checked)
        assertNull(after.check)
        val copy = device(cloud, store).status().key!!.copies.single()
        assertEquals("block-store", copy.place)
        assertNotNull(copy.releasedAt)
    }

    @Test fun anOldSessionIsAskedToSignInAgain() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        opened(device(cloud).full())
        assertTrue(device(cloud, signedInAt = old()).full() is Opened.SignIn)
    }

    @Test fun theRecoveryCodeOpensItWithTheCloudGone() = runBlocking<Unit> {
        val phone = device()
        val first = opened(phone.full())
        val draft = phone.newCode()
        val other = device(MemoryPersonalStore())
        assertEquals("shown isn't saved", "no_code", reason { other.restore(draft.code) })
        phone.save(draft)
        val before = locked(other.full())
        assertEquals(LockedReason.NO_HALF, before.why)
        assertTrue(before.code)
        assertTrue(before.older.isEmpty())
        val back = opened(other.restore(" ${draft.code.lowercase().replace('-', ' ')} "))
        assertEquals(Opened.How.CODE, back.how)
        assertEquals(Opened.Personal.ADDED, back.personal)
        assertArrayEquals(first.key.bytes, back.key.bytes)

        val second = phone.newCode()
        phone.save(second)
        val last = device(cloud = null)
        assertEquals("the one before stopped working", "code_wrong", reason { last.restore(draft.code) })
        assertEquals("code_incomplete", reason { last.restore(second.code.dropLast(1)) })
        assertArrayEquals(first.key.bytes, opened(last.restore(second.code)).key.bytes)
    }

    @Test fun theCloudClearedGetsAnotherHalfAndADamagedOrForgedOneIsLeftAlone() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        val phone = device(cloud)
        val first = opened(phone.full())
        cloud.clear()
        assertEquals(Opened.Personal.ADDED, opened(phone.full()).personal)
        assertArrayEquals(first.key.bytes, opened(device(cloud).full()).key.bytes)

        val account = Format.accountTag("default", userId)
        val real = Format.Half.of(cloud.entries.single().text)!!
        val forged = Format.Half(real.keyId, real.id, real.version, real.madeAt, Format.random(32)).entry
        for ((text, why) in listOf(forged.take(50) to LockedReason.DAMAGED_HALF, forged to LockedReason.OTHER_HALF)) {
            cloud.clear()
            cloud.add(account, PersonalEntry(real.id, text))
            assertEquals(why, locked(device(cloud).full()).why)
            assertEquals(Opened.Personal.ADDED, opened(phone.full()).personal)
            assertTrue("left as it was", cloud.entries.any { it.text == text })
            assertArrayEquals(first.key.bytes, opened(device(cloud).full()).key.bytes)
        }
    }

    @Test fun rotatingChangesTheHalvesAndNotTheKey() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        val phone = device(cloud)
        val first = opened(phone.full())
        val before = cloud.entries.single()
        phone.rotate()
        assertEquals(listOf(true, false), phone.status().key!!.copies.map { it.endsAt != null })
        assertEquals("the new half may not have left the phone, and there is no other way back", "no_code", reason { phone.rotate(now = true) })
        phone.rotate(now = true, withoutCode = true)
        assertEquals("what is left of those that were destroyed stays a month", 3, cloud.entries.size)
        val lagging = MemoryPersonalStore().apply { add(Format.accountTag("default", userId), before) }
        assertEquals("an old half opens nothing", LockedReason.OTHER_HALF, locked(device(lagging).full()).why)
        assertArrayEquals(first.key.bytes, opened(device(cloud).full()).key.bytes)
        clock(on = 30 * 86_400_000L)
        assertArrayEquals(first.key.bytes, opened(phone.full()).key.bytes)
        assertEquals(1, cloud.entries.size)
    }

    @Test fun startingOverKeepsTheKeyGivenUpAndThePersonCanGoBack() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        val phone = device(cloud)
        val next = device(MemoryPersonalStore())
        val first = opened(phone.full())
        locked(next.full())
        val second = opened(next.startOver())
        assertEquals(Opened.How.CREATED, second.how)
        assertNotEquals(first.key.id, second.key.id)
        // Said to whoever doesn't have it, too: until when it can be brought back.
        val said = second.older.single()
        assertEquals(first.key.id, said.id)
        assertNull(said.key)
        assertNotNull(said.until)
        val out = locked(phone.full())
        assertEquals(LockedReason.GIVEN_UP, out.why)
        assertTrue(out.older.single().half)
        val back = opened(phone.takeBack(out.older.single().key!!))
        assertEquals(Opened.How.HERE, back.how)
        assertEquals(first.key.id, back.key.id)
        assertArrayEquals(first.key.bytes, back.key.bytes)
        assertEquals(listOf(second.key.id), back.older.map { it.id })
        assertArrayEquals(first.key.bytes, opened(device(cloud).full()).key.bytes)
    }

    @Test fun aThiefStartedOverAndThePersonsHalfAndCodeStillOpenTheirKey() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        val lost = device(cloud)
        val first = opened(lost.full())
        val paper = lost.newCode()
        lost.save(paper)
        opened(device(MemoryPersonalStore()).startOver())
        val next = device(cloud)
        val out = locked(next.full())
        assertEquals(LockedReason.GIVEN_UP, out.why)
        assertTrue("it opens the key that was given up", out.code)
        assertTrue(out.older.single().half && out.older.single().code)
        assertTrue("an old session is asked to sign in, not told that something failed", device(cloud, signedInAt = old()).openOlder() is Opened.SignIn)
        val older = locked(next.openOlder())
        assertArrayEquals(first.key.bytes, older.older.single().key!!.bytes)
        val byCode = locked(device(cloud = null).restore(paper.code))
        assertEquals(LockedReason.NO_STORE, byCode.why)
        assertArrayEquals(first.key.bytes, byCode.older.single().key!!.bytes)
        assertArrayEquals(first.key.bytes, opened(next.takeBack(older.older.single().key!!)).key.bytes)
    }

    @Test fun theAccountsKeyAmongTheOlderOnesIsUsedNotAskedFor() = runBlocking<Unit> {
        // Two phones with no cloud; somebody starts over, and one of them takes the key back.
        val one = device(cloud = null)
        val two = device(cloud = null)
        val first = opened(one.full())
        val code = one.newCode()
        one.save(code)
        two.restore(code.code)
        device().startOver()
        val out = locked(one.full())
        locked(two.full())
        one.takeBack(out.older.single().key!!)
        val back = opened(two.full())
        assertEquals(Opened.How.HERE, back.how)
        assertTrue(back.checked)
        assertArrayEquals(first.key.bytes, back.key.bytes)
    }

    @Test fun twoPhonesAtOnceMakeOneKeyAndTheCallsOfOneAppWaitForEachOther() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        val phones = List(2) { device(cloud) }
        // One may find the other's half before the server has the rest: it waits, and makes none beside it.
        suspend fun waited(phone: DirectKeys): Opened {
            repeat(50) {
                val r = phone.full()
                if ((r as? Opened.Later)?.reason != "under_way") return r
                delay(20)
            }
            throw AssertionError("it never got there")
        }
        val both = phones.map { async { opened(waited(it)) } }.awaitAll()
        assertArrayEquals(both[0].key.bytes, both[1].key.bytes)
        assertEquals(setOf(Opened.How.CREATED, Opened.How.RESTORED), both.map { it.how }.toSet())
        List(3) { async { phones[0].rotate() } }.awaitAll()
        assertArrayEquals(both[0].key.bytes, opened(device(cloud).full()).key.bytes)
    }

    @Test fun twoOfTheseForOneAccountWaitForEachOther() = runBlocking<Unit> {
        val store = MemoryDeviceStore()
        val one = on(null, store)
        val two = on(null, store)
        val first = opened(one.full()).key
        // Something new to write down: another phone saved a code. The answer that says so takes its time to reach the
        // first, and the person starts over in the second meanwhile (a screen made again).
        val other = on(null, MemoryDeviceStore())
        other.full(create = false, adopt = first.bytes)
        other.save(other.newCode())
        NodeServer.control("hold?user=$userId")
        val check = opened(one.open(create = false)).check!!
        withContext(Dispatchers.IO) { NodeServer.control("held") }
        val over = async(Dispatchers.IO) { opened(two.startOver()) }
        delay(100)
        NodeServer.control("free")
        check.await()
        val second = over.await().key
        val after = opened(two.full())
        assertArrayEquals(second.bytes, after.key.bytes)
        assertArrayEquals(first.bytes, after.older.single().key!!.bytes)
    }

    @Test fun theServerOutOfReachOrASessionThatEndedLeavesTheKeyInHand() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        val store = MemoryDeviceStore()
        val first = opened(device(cloud, store).full())
        NodeServer.control("down?on=1")
        val (here, new) = try {
            device(cloud, store).full() to device(cloud).full()
        } finally {
            NodeServer.control("down?on=0")
        }
        assertArrayEquals(first.key.bytes, opened(here).key.bytes)
        assertFalse(opened(here).checked)
        assertEquals("down", opened(here).problem)
        assertEquals(Opened.Personal.UNKNOWN, opened(here).personal)
        assertEquals("down", (new as Opened.Later).reason)
        val nobody = DirectKeys(userId, HttpTransport("http://127.0.0.1:1/keys") { emptyMap() }, store, cloud, Format.accountTag("default", userId))
        assertArrayEquals(first.key.bytes, opened(nobody.full()).key.bytes)
        val ended = opened(device(cloud, store, user = "").full())
        assertArrayEquals(first.key.bytes, ended.key.bytes)
        assertEquals("unauthorized", ended.problem)
        assertTrue(device(cloud, user = "").full() is Opened.SignIn)
    }

    @Test fun aKeyOnThePhoneWaitsForNobody() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        val store = MemoryDeviceStore()
        val first = opened(device(cloud, store).full())
        val started = System.nanoTime()
        // A session that hangs while it renews itself, as on a network that swallows everything.
        val mute = DirectKeys(userId, HttpTransport(NodeServer.url) { awaitCancellation() }, store, cloud, Format.accountTag("default", userId))
        repeat(2) { assertArrayEquals(first.key.bytes, opened(mute.open(create = false)).key.bytes) }
        // A cloud that never answers: the server is heard, and then it says what hangs. Nothing else waits for it.
        val hung = on(HangingCloud(), MemoryDeviceStore(store.text), patienceMs = 50)
        val here = opened(hung.open(create = false))
        assertArrayEquals(first.key.bytes, here.key.bytes)
        val after = opened(here.check!!.await())
        assertTrue(after.checked)
        assertEquals(Opened.Personal.FAILED, after.personal)
        assertEquals(Reason.TIMEOUT, after.personalProblem?.reason)
        assertEquals(userId, hung.status().userId)
        val out = locked(on(HangingCloud(), MemoryDeviceStore(), patienceMs = 50).full())
        assertEquals(LockedReason.NO_STORE, out.why)
        assertEquals(Reason.TIMEOUT, out.personalProblem?.reason)
        assertTrue((System.nanoTime() - started) / 1e9 < 5)
    }

    @Test fun anotherPersonsSessionOrTheSameIdInUpperCaseStopsBeforeAnything() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        for (user in listOf(userId.uppercase(), UUID.randomUUID().toString())) {
            assertEquals("other_user", reason { device(cloud, user = user).full() })
        }
        assertTrue(cloud.entries.isEmpty())
    }

    @Test fun anAppBringsItsOwnKeyAndHasItBackWhenTheAccountHasAnother() = runBlocking<Unit> {
        val legacy = Format.random(32)
        val cloud = MemoryPersonalStore()
        val phone = device(cloud)
        val first = opened(phone.full(adopt = legacy))
        assertEquals(Opened.How.ADOPTED, first.how)
        assertArrayEquals(legacy, first.key.bytes)
        val second = opened(device(MemoryPersonalStore(), signedInAt = old(90 * 86_400_000L)).full(adopt = legacy))
        assertEquals(Opened.How.ADOPTED, second.how)
        assertEquals(first.key.id, second.key.id)
        // A phone that brings another: the account's is the account's, and its own stays among the older ones.
        val its = Format.random(32)
        val third = opened(device(cloud).full(adopt = its))
        assertArrayEquals(legacy, third.key.bytes)
        assertArrayEquals(its, third.older.single().key!!.bytes)
        // Somebody starts over: the app gives its own bytes back that very day, and they are the account's again.
        device(MemoryPersonalStore()).startOver()
        locked(phone.full(adopt = legacy))
        val back = opened(phone.takeBack(RootKey(legacy)))
        assertArrayEquals(legacy, back.key.bytes)
        assertEquals(first.key.id, back.key.id)
        // A phone that has the key from before, when the app brings the account's.
        val late = MemoryDeviceStore()
        opened(device(cloud, late).full())
        device(MemoryPersonalStore()).takeBack(RootKey(its))
        val now = opened(device(null, late).full(create = false, adopt = its))
        assertEquals(Opened.How.ADOPTED, now.how)
        assertArrayEquals(its, now.key.bytes)
        assertTrue(now.older.any { it.key?.bytes?.contentEquals(legacy) == true })
        userId = UUID.randomUUID().toString()
        assertTrue(device().full(create = false) is Opened.Empty)
    }

    @Test fun aKeyPlantedWithThePersonsSessionGivesWayToTheAppsOwn() = runBlocking<Unit> {
        val planted = opened(device(MemoryPersonalStore()).full())
        val legacy = Format.random(32)
        val phone = device(MemoryPersonalStore())
        assertArrayEquals(legacy, locked(phone.full(adopt = legacy)).older.first { it.key != null }.key!!.bytes)
        val own = opened(phone.takeBack(RootKey(legacy)))
        assertArrayEquals(legacy, own.key.bytes)
        assertNotEquals(planted.key.id, own.key.id)
    }

    @Test fun anAddressThatMovedIsNotFollowed() = runBlocking<Unit> {
        NodeServer.control("move?on=1")
        val moved = try {
            device().full()
        } finally {
            NodeServer.control("move?on=0")
        }
        assertEquals("http_308", (moved as Opened.Later).reason)
    }

    @Test fun aSignOutAndADeletedAccount() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        val store = MemoryDeviceStore()
        // One session all along, from before the deletion: "now" would sign in again at each request.
        val signedIn = clock().toString()
        val bare = device(cloud = null, store = store, signedInAt = signedIn)
        val first = opened(bare.full())
        assertEquals("it was the only one", Forgotten.Kept(listOf(first.key.id)), bare.forget())
        val phone = device(cloud, store, signedInAt = signedIn)
        assertEquals(Opened.Personal.ADDED, opened(phone.full()).personal)
        assertEquals(Forgotten.Done, phone.forget())
        assertNull(store.text)
        assertEquals(Opened.How.RESTORED, opened(phone.full()).how)
        for (confirmed in listOf(true, false)) assertEquals("the server still has the account's key", "not_deleted", reason { phone.erase(confirmed) })
        // "Delete my account" didn't go through because the session had ended: that isn't a deletion.
        val ended = device(cloud, store, user = "")
        assertEquals("unauthorized", reason { ended.erase(confirmed = false) })
        assertArrayEquals(first.key.bytes, opened(phone.full()).key.bytes)
        assertEquals(1, cloud.entries.size)
        val other = MemoryDeviceStore(store.text)
        NodeServer.control("delete?user=$userId")
        assertEquals("gone", reason { phone.full() })
        phone.erase(confirmed = false)
        assertTrue(cloud.entries.isEmpty())
        assertNull(store.text)
        // The session went with the account: only the app has heard that it is deleted.
        device(cloud, other, user = "").erase(confirmed = true)
        assertNull(other.text)
        // Signed up again with the same id: another account, at once.
        assertEquals(Opened.How.CREATED, opened(device(cloud, store).full()).how)
    }

    @Test fun aSignOutLeavesAKeyThatNobodyElseHasForLong() = runBlocking<Unit> {
        val phone = device()
        val first = opened(phone.full())
        phone.startOver()
        assertEquals("the server gives it back for a month, and then nobody", Forgotten.Kept(listOf(first.key.id)), phone.forget())
        assertEquals(Forgotten.Done, phone.forget(evenIfLast = true))
    }

    @Test fun aServerPutBackFromABackup() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        val phone = device(cloud, MemoryDeviceStore())
        val first = opened(phone.full())
        phone.save(phone.newCode())
        // From before the last recovery code: the paper the person has isn't the one that opens it.
        keep("one")
        phone.save(phone.newCode())
        put("one")
        val back = opened(phone.full())
        assertEquals("behind", back.problem)
        assertTrue(back.checked)
        assertEquals(false, back.code)
        // Nor does changing its halves make the old code good.
        phone.rotate()
        assertEquals(false, opened(phone.full()).code)
        phone.save(phone.newCode())
        val mended = opened(phone.full())
        assertEquals("it isn't the server this phone knew, for all that", "behind", mended.problem)
        assertEquals(true, mended.code)
        // It is there to stay: after a week it is taken for good.
        clock(on = 7 * 86_400_000L)
        assertNull(opened(phone.full()).problem)
        // From before a start over: the key in use stays in use, and nothing is cleared out of the cloud.
        keep("before")
        val second = opened(phone.startOver())
        keep("after")
        put("before")
        val halves = cloud.entries.size
        repeat(2) {
            val here = opened(phone.full())
            assertEquals(second.key.id, here.key.id)
            assertFalse(here.checked)
            assertEquals("behind", here.problem)
            assertNull(here.code)
        }
        assertEquals(halves, cloud.entries.size)
        put("after")
        assertTrue(opened(phone.full()).checked)
        put("before")
        val again = opened(phone.takeBack(second.key))
        assertTrue(again.checked)
        assertEquals("behind", again.problem)
        assertEquals(listOf(first.key.id), again.older.map { it.id })
        assertEquals(second.key.id, opened(device(cloud).full()).key.id)
    }

    @Test fun whatIsDoneOnTheWrongDatabaseGoesWithIt() = runBlocking<Unit> {
        // Somebody with no cloud: the paper is all there is. Yesterday's data for an hour, and the app offers a code.
        val phone = device(null)
        val first = opened(phone.full())
        phone.save(phone.newCode())
        keep("old")
        repeat(2) { clock(on = 1); phone.save(phone.newCode()) }
        keep("right")
        put("old")
        assertEquals(false, opened(phone.full()).code)
        clock(on = 1)
        val paper = phone.newCode()
        phone.save(paper)
        assertEquals(true, opened(phone.full()).code)
        assertEquals("it goes with this server, if the other one comes back", Forgotten.Kept(listOf(first.key.id)), phone.forget())
        put("right")
        val after = opened(phone.full())
        assertNull(after.problem)
        assertEquals(false, after.code)
        assertEquals("code_wrong", reason { device(null).restore(paper.code) })
        assertEquals(Forgotten.Kept(listOf(first.key.id)), phone.forget())
        phone.save(phone.newCode())
        assertEquals(Forgotten.Done, phone.forget())

        // A start over in that hour, and others who go on changing things there, as many as there were or more.
        userId = UUID.randomUUID().toString()
        val mine = device()
        val other = device()
        mine.full()
        val code = mine.newCode()
        mine.save(code)
        other.restore(code.code)
        keep("old")
        clock(on = 1)
        val second = opened(mine.startOver())
        keep("right")
        put("old")
        repeat(3) {
            other.rotate()
            val here = opened(mine.full())
            assertEquals(second.key.id, here.key.id)
            assertFalse(here.checked)
            assertEquals("behind", here.problem)
        }
        val third = opened(other.startOver())
        put("right")
        assertNull(opened(mine.full()).problem)
        val theirs = opened(other.full())
        assertEquals("the key in use there since", third.key.id, theirs.key.id)
        assertFalse(theirs.checked)
        assertEquals("behind", theirs.problem)

        // A rotation, now, and then the data of an hour before: what was left of the old pair opens the key.
        userId = UUID.randomUUID().toString()
        val cloud = MemoryPersonalStore()
        val last = device(cloud)
        val its = opened(last.full())
        last.save(last.newCode())
        keep("before")
        last.rotate(everywhere = true, now = true)
        keep("after")
        put("before")
        assertArrayEquals(its.key.bytes, opened(device(cloud).full()).key.bytes)
        put("after")
        assertEquals(2, cloud.entries.size)
        clock(on = 30 * 86_400_000L)
        assertArrayEquals(its.key.bytes, opened(last.full()).key.bytes)
        assertEquals("and a month later it goes", 1, cloud.entries.size)
    }

    @Test fun aPhoneSetUpWhileTheServerHasNoDataGoesOnToTheAccountsKey() = runBlocking<Unit> {
        for (how in listOf("open", "start over", "adopt")) {
            userId = UUID.randomUUID().toString()
            keep("nothing")
            val cloud = MemoryPersonalStore()
            val old = MemoryDeviceStore()
            val first = opened(device(cloud, old).full())
            val paper = device(cloud, old).newCode()
            device(cloud, old).save(paper)
            clock(on = 40 * 86_400_000L)
            keep("right")
            put("nothing")
            clock(on = 60_000)
            // This phone's cloud hasn't brought the half yet, and nor has the app its data: it says that the account has none.
            val theirs = MemoryPersonalStore()
            val store = MemoryDeviceStore()
            val next = device(theirs, store)
            val made = opened(if (how == "start over") next.startOver() else next.full(adopt = if (how == "adopt") Format.random(32) else null))
            // The one that always had the good key is opened in that hour, and hears of the other.
            arrives(theirs, cloud)
            assertEquals(made.key.id, opened(device(cloud, old).full()).key.id)
            put("right")
            clock(on = 50 * 60_000)
            // With the paper alone it asks for it; with the half it opens by itself.
            val bare = device(null, MemoryDeviceStore(store.text))
            assertTrue(how, locked(bare.full()).code)
            arrives(cloud, theirs)
            for (r in listOf(opened(bare.restore(paper.code)), opened(next.full()), opened(device(cloud, old).full()))) {
                assertEquals(how, first.key.id, r.key.id)
                assertTrue(r.checked)
                assertEquals("what was sealed in that hour still opens", listOf(made.key.id), r.older.map { it.id })
                assertArrayEquals(made.key.bytes, r.older.single().key!!.bytes)
            }
            assertNull("the server it knew", opened(device(cloud, old).full()).problem)
            assertTrue("nothing was given up for it", next.status().givenUp.isEmpty())
            assertEquals(Forgotten.Kept(listOf(made.key.id)), device(cloud, old).forget())
        }
    }

    @Test fun aStartOverOnABackupLeavesTheServersOwnKeySaid() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        val before = device(cloud)
        val first = opened(before.full())
        keep("old")
        clock(on = 86_400_000)
        before.save(before.newCode())
        keep("right")
        put("old")
        val theirs = MemoryPersonalStore()
        val next = device(theirs)
        assertEquals(LockedReason.NO_HALF, locked(next.full()).why)
        val second = opened(next.startOver())
        put("right")
        clock(on = 50 * 60_000)
        arrives(cloud, theirs)
        val r = opened(next.full())
        assertEquals("it was asked for on this phone", second.key.id, r.key.id)
        assertFalse(r.checked)
        assertEquals("behind", r.problem)
        val its = r.older.single()
        assertEquals(first.key.id, its.id)
        assertNull("before anybody gives it up", its.key)
        assertNull(its.until)
        assertTrue(its.half && its.code)
        val back = opened(next.takeBack(next.openOlder().older.single().key!!))
        assertArrayEquals(first.key.bytes, back.key.bytes)
        assertTrue(back.checked)
        assertArrayEquals(second.key.bytes, back.older.single().key!!.bytes)
        assertTrue(next.status().givenUp.isEmpty())
    }

    @Test fun aSignOutCountsOnNothingThatTheServerItKnewDidntHave() = runBlocking<Unit> {
        // The other data twice, or two servers that take turns.
        val phone = device(null)
        val first = opened(phone.full())
        phone.save(phone.newCode())
        keep("other")
        clock(on = 1)
        phone.save(phone.newCode())
        keep("right")
        put("other")
        assertEquals("behind", opened(phone.full()).problem)
        clock(on = 1)
        val paper = phone.newCode()
        phone.save(paper)
        keep("other")
        put("right")
        clock(on = 60_000)
        assertEquals("the paper is of the other one", false, opened(phone.full()).code)
        put("other")
        clock(on = 60_000)
        assertEquals("behind", opened(phone.full()).problem)
        assertEquals(Forgotten.Kept(listOf(first.key.id)), phone.forget())
        put("right")
        assertEquals("nothing else would have brought it back", "code_wrong", reason { device(null).restore(paper.code) })
    }

    @Test fun aKeyThatItsServerDestroyedIsntOneItNeverHad() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        val phone = device(cloud, MemoryDeviceStore())
        val first = opened(phone.full())
        val code = phone.newCode()
        phone.save(code)
        val theirs = MemoryPersonalStore()
        val other = device(theirs, MemoryDeviceStore())
        other.restore(code.code)
        // The server's clock is a day ahead when this phone last looks, and right again when the other one starts over.
        clock(on = 86_400_000)
        phone.rotate()
        clock(on = -86_400_000L + 3_600_000)
        val second = opened(other.startOver())
        clock(on = 33 * 86_400_000L)
        arrives(theirs, cloud)
        assertEquals(listOf(first.key.id), phone.status().endedKeys)
        val r = opened(phone.full())
        assertArrayEquals(second.key.bytes, r.key.bytes)
        assertTrue(r.checked)
        assertNull(r.problem)
        assertArrayEquals(first.key.bytes, r.older.single().key!!.bytes)
    }

    @Test fun aCodeWhoseSavingWasNeverAnsweredIsOnNobodysPaper() = runBlocking<Unit> {
        val phone = device(null)
        val first = opened(phone.full())
        phone.save(phone.newCode())
        clock(on = 1)
        val lost = phone.newCode()
        NodeServer.control("lose")
        assertEquals("the app says that it couldn't, and the person throws it away", "offline", reason { phone.save(lost) })
        assertEquals("but it got there", 3L, phone.status().key!!.version)
        assertEquals(false, opened(phone.full()).code)
        assertEquals(Forgotten.Kept(listOf(first.key.id)), phone.forget())
        // Nor after many more that didn't get there.
        repeat(20) {
            NodeServer.control("late")
            assertEquals("offline", reason { phone.save(phone.newCode()) })
        }
        assertEquals(false, opened(phone.full()).code)
        phone.save(lost)
        assertEquals(true, opened(phone.full()).code)
        assertArrayEquals(first.key.bytes, opened(device(null).restore(lost.code)).key.bytes)
    }

    @Test fun aHalfGoesOnlyWhenItsServerSaysThatItDestroyedItsCopy() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        val phone = device(cloud, MemoryDeviceStore())
        val first = opened(phone.full())
        keep("old")
        phone.rotate()
        keep("right")
        // A backup in its place for weeks, and the person goes on changing things there.
        put("old")
        repeat(4) {
            phone.save(phone.newCode())
            clock(on = 8 * 86_400_000L)
            assertNull(opened(phone.full()).problem)
        }
        assertEquals("it says nothing of the other one", 2, cloud.entries.size)
        // On the right one the first copy's wait is over too: the other opens the key, and what is left of the first goes.
        put("right")
        assertArrayEquals(first.key.bytes, opened(device(cloud).full()).key.bytes)
        assertEquals(1, cloud.entries.size)
    }

    @Test fun aServerThatLostTheKeyGetsNoOtherInItsPlace() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        keep("nothing")
        val phone = device(cloud, MemoryDeviceStore())
        val first = opened(phone.full())
        put("nothing")
        val next = device(cloud)
        // Minutes after it was made, it is another phone making the first one; later, a key that was lost.
        assertEquals("under_way", (next.full() as Opened.Later).reason)
        clock(on = 10 * 60_000)
        assertEquals(LockedReason.LOST, locked(next.full()).why)
        assertEquals(LockedReason.LOST, locked(next.full(adopt = Format.random(32))).why)
        // A phone that has it puts it back, and says that the server had lost it.
        val back = opened(phone.full())
        assertEquals(first.key.id, back.key.id)
        assertEquals("behind", back.problem)
        assertArrayEquals(first.key.bytes, opened(next.full()).key.bytes)
        // Or the person says that there is none.
        put("nothing")
        assertEquals(Opened.How.CREATED, opened(device(cloud).startOver()).how)
    }

    /**
     * Each call, from every way a phone may find things (test/ways.ts), each with an account of its own, and the very text
     * that the TypeScript client has there: it says what that one says, and leaves the same behind it.
     */
    @Test fun fromEveryWayAPhoneMayFindThingsItSaysWhatTheOthersSay() = runBlocking<Unit> {
        val ways = JSONArray(NodeServer.control("ways")).objects()
        assertTrue("${ways.size} ways", ways.size > 5000)
        for (way in ways) {
            val who = way.getString("userId")
            val keys = way.getJSONObject("keys").let { all -> all.keys().asSequence().toList().associateWith { fromBase64Url(all.getString(it), Format.KEY_BYTES)!! } }
            val ids = keys.entries.associate { Format.keyId(it.value, who) to it.key }
            val name = { id: String -> ids[id] ?: "another" }
            val tag = Format.accountTag("default", who)
            val cloud = MemoryPersonalStore()
            for (entry in way.getJSONArray("entries").objects()) cloud.add(tag, PersonalEntry(entry.getString("id"), entry.getString("text")))
            val personal = when (way.getString("cloud")) {
                "none" -> null
                "refused" -> RefusingCloud(cloud)
                else -> cloud
            }
            val store = MemoryDeviceStore(way.stringOrNull("text"))
            val phone = DirectKeys(who, keptAlive("Bearer $who|${if (way.getBoolean("fresh")) "now" else old()}"), store, personal, tag)
            val said = said(answer(phone, way.getString("call"), way.getBoolean("create"), keys[way.getString("brings")], keys), name)
            val left = left(store.text?.let { Local.of(it)!! } ?: Local(), phone.status(), name)
            assertEquals("$way", listOf(way.getString("said"), way.getString("left")), listOf(said, left))
        }
    }

    /** A cloud that says no to whoever asks what it has. */
    private class RefusingCloud(inner: PersonalStore) : PersonalStore by inner {
        override suspend fun list(account: String): List<PersonalEntry> = throw PersonalStoreException(Reason.REFUSED, "no")
    }

    /** The calls over connections that stay open: thousands of new ones would leave this machine without ports. */
    private fun keptAlive(session: String) = Transport { method, path, body ->
        val connection = URL(NodeServer.url + path).openConnection() as HttpURLConnection
        connection.requestMethod = method
        connection.setRequestProperty("Authorization", session)
        connection.doOutput = body != null
        if (body != null) {
            connection.setRequestProperty("Content-Type", "application/json")
            connection.outputStream.use { it.write(body.toByteArray()) }
        }
        val status = connection.responseCode
        Response(status, (if (status < 300) connection.inputStream else connection.errorStream).use { it.readBytes().decodeToString() })
    }

    /** That call's answer: an [Opened], a [Forgotten], or `done` or why not. */
    private suspend fun answer(phone: DirectKeys, call: String, create: Boolean, brings: ByteArray?, keys: Map<String, ByteArray>): Any = try {
        when (call) {
            "open" -> phone.full(create, brings)
            "startOver" -> phone.startOver()
            "openOlder" -> phone.openOlder()
            "forget" -> phone.forget()
            "code" -> "done".also { phone.save(phone.newCode()) }
            "rotate" -> "done".also { phone.rotate() }
            "rotate now" -> "done".also { phone.rotate(now = true) }
            "rotate everywhere now" -> "done".also { phone.rotate(everywhere = true, now = true, withoutCode = true) }
            else -> phone.takeBack(RootKey(keys.getValue(call.removePrefix("take "))))
        }
    } catch (e: DirectKeysException) {
        e.reason
    }

    /** Both as test/ways.ts writes them. */
    private fun said(r: Any, name: (String) -> String): String {
        val what = when (r) {
            is Opened.Open -> listOf("open", name(r.key.id), r.how.name.lowercase(), if (r.checked) "checked" else "unchecked", r.problem ?: "fine", r.personal.name.lowercase(), "code ${r.code}")
            is Opened.Locked -> listOf("locked", r.why.text, r.problem ?: "fine", "code ${r.code}")
            is Opened.Later -> listOf("later", r.reason)
            is Opened.SignIn -> listOf("sign-in")
            is Opened.Empty -> listOf("empty")
            is Forgotten.Kept -> return "kept ${r.last.joinToString(" ", transform = name)}".trim()
            is Forgotten -> return "forgotten"
            else -> return r.toString()
        }
        val older = (r as Opened).older.map { k ->
            listOfNotNull(name(k.id), k.key?.let { "here" }, k.until?.let { "until" }, if (k.half) "half" else null, if (k.code) "code" else null).joinToString("+")
        }
        return (what + "|" + older).joinToString(" ")
    }

    private fun left(local: Local, status: Status, name: (String) -> String): String {
        val names = { ids: List<String> -> ids.map(name).sorted().joinToString(" ").ifEmpty { "none" } }
        val seen = local.seen
        val own = local.keys.firstOrNull { it.id == status.key?.keyId }
        val server = if (seen == null) "nothing" else if (seen.mark == status.marks.lastOrNull()) "its last change" else if (seen.mark in status.marks) "a change of its" else "another server"
        val paper = if (own?.code == null) "none" else if (own.code.id == status.key?.code?.id) "it" else "another"
        val held = { which: (HeldKey) -> Boolean -> names(local.keys.filter(which).map { it.id }) }
        return "phone: ${held { true }}, uses ${local.current?.let(name) ?: "none"}; known ${held { it.known }}, first ${held { it.first != null }}; " +
            "remembers $server with ${seen?.ways?.size ?: 0}${if (seen?.away == null) "" else " and this one since"}, code $paper, unanswered ${own?.asked?.size ?: 0}; " +
            "account: ${status.key?.let { name(it.keyId) } ?: "none"}, given up ${names(status.givenUp.map { it.keyId })}, destroyed ${names(status.endedKeys)}"
    }

    @Test fun aRotationThatFailedIsntDoneLater() = runBlocking<Unit> {
        val phone = device()
        opened(phone.full())
        val code = phone.newCode()
        phone.save(code)
        device(MemoryPersonalStore("huawei-drive")).restore(code.code)
        NodeServer.control("late")
        assertEquals("offline", reason { phone.rotate(everywhere = true, now = true) })
        opened(phone.full())
        val copies = phone.status().key!!.copies
        assertEquals(listOf("memory", "huawei-drive", "memory"), copies.map { it.place })
        assertTrue("its copy goes in, and nothing else ends", copies.all { it.endsAt == null })
    }

    @Test fun aStartOverThatArrivesLateLeavesItsKeyOnThePhone() = runBlocking<Unit> {
        for (cloud in listOf(MemoryPersonalStore(), null)) {
            userId = UUID.randomUUID().toString()
            val phone = device(cloud)
            val first = opened(phone.full())
            NodeServer.control("late")
            assertEquals("offline", (phone.startOver() as Opened.Later).reason)
            val meanwhile = opened(phone.full())
            assertEquals(first.key.id, meanwhile.key.id)
            assertTrue("a key that sealed nothing isn't handed out as one", meanwhile.older.isEmpty())
            NodeServer.control("land")
            val after = opened(phone.full())
            assertNotEquals(first.key.id, after.key.id)
            assertArrayEquals(first.key.bytes, after.older.single().key!!.bytes)
            assertEquals(after.key.id, phone.status().key!!.keyId)
            if (cloud != null) assertArrayEquals(after.key.bytes, opened(device(cloud).full()).key.bytes)
        }
    }

    /**
     * The power cut at every operation of what changes something: started again, the phone has the account's key, and a new
     * one with the same cloud has the same.
     */
    @Test fun thePowerCutAnywhereLeavesOneKeyAndAWayBackToIt() = runBlocking<Unit> {
        for (act in listOf("start", "rotate", "restore", "start over", "take back")) {
            var at = 1
            while (true) {
                userId = UUID.randomUUID().toString()
                val cloud = MemoryPersonalStore()
                val store = MemoryDeviceStore()
                val power = Power(at)
                var before: ByteArray? = null
                var code = ""
                if (act != "start") {
                    val first = if (act == "restore") device(MemoryPersonalStore()) else device(cloud, store)
                    before = opened(first.full()).key.bytes
                    first.newCode().let { first.save(it); code = it.code }
                }
                if (act == "take back") {
                    device().startOver()
                    locked(device(cloud, store).full())
                }
                val dying = device(cloud, store, power = power)
                try {
                    when (act) {
                        "start" -> dying.full()
                        "rotate" -> dying.rotate(now = true)
                        "restore" -> dying.restore(code)
                        "start over" -> dying.startOver()
                        else -> dying.takeBack(dying.full().older.first { it.key != null }.key!!)
                    }
                } catch (e: DirectKeysException) {
                    // The cut.
                }
                val again = device(cloud, store)
                var result = again.full()
                if (act == "restore" && result is Opened.Locked) result = again.restore(code)
                if (act == "take back" && result is Opened.Locked) result = again.takeBack(result.older.first { it.key != null }.key!!)
                val phone = opened(result)
                if (before != null && act != "start over") assertArrayEquals("$act cut at $at", before, phone.key.bytes)
                assertTrue("$act cut at $at", phone.personal == Opened.Personal.KEPT || phone.personal == Opened.Personal.ADDED)
                assertArrayEquals("$act cut at $at", phone.key.bytes, opened(device(cloud).full()).key.bytes)
                if (power.used < at) break
                at += 1
            }
            assertTrue("$act: $at", at > 5)
        }
    }

    @Test fun anAnswerThatNeverComesIsFoundOutAtTheNextStart() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        val store = MemoryDeviceStore()
        NodeServer.control("lose")
        assertEquals("offline", (device(cloud, store).full() as Opened.Later).reason)
        val first = opened(device(cloud, store).full())
        assertEquals(1, cloud.entries.size)
        NodeServer.control("lose")
        assertEquals("offline", reason { device(cloud, store).rotate() })
        assertArrayEquals(first.key.bytes, opened(device(cloud, store).full()).key.bytes)
        assertArrayEquals(first.key.bytes, opened(device(cloud).full()).key.bytes)
        // A start over whose answer was lost: it happened, and the key it made is this phone's.
        NodeServer.control("lose")
        assertTrue(device(cloud, store).startOver() is Opened.Later)
        val second = opened(device(cloud, store).full())
        assertNotEquals(first.key.id, second.key.id)
        assertEquals(listOf(first.key.id), second.older.map { it.id })
        assertArrayEquals(second.key.bytes, opened(device(cloud).full()).key.bytes)
    }

    /**
     * An answer cut short, with half B and the seal in it: Android's JSON quotes the whole text it was given in its error,
     * and an app sends its exceptions to where it keeps its crashes.
     */
    @Test fun whatTheServerSentIsNeverInAnException() = runBlocking<Unit> {
        val half = Format.random(32).base64Url()
        val answers = listOf("{\"copies\":[{\"id\":\"x\",\"half\":\"$half\",\"sealed\":\"dk1.$half", "[\"$half\"]", "{\"copies\":\"$half\"}", half)
        for (text in answers) {
            for (status in listOf(200, 500)) {
                val e = try {
                    Response(status, text).read { it.getJSONArray("copies").getJSONObject(0) }
                    null
                } catch (e: DirectKeysException) {
                    e
                }
                assertNotNull(text, e)
                val said = generateSequence<Throwable>(e) { it.cause }.joinToString { it.toString() }
                assertFalse(said, half in said)
            }
        }
        assertEquals("RecoveryDraft", RecoveryDraft(RecoveryCode.newSymbols()).toString())
    }
}

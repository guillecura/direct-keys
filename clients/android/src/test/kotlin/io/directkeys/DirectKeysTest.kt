package io.directkeys

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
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

    private var userId = UUID.randomUUID().toString()

    private fun device(
        cloud: MemoryPersonalStore? = MemoryPersonalStore(),
        store: MemoryDeviceStore = MemoryDeviceStore(),
        user: String = userId,
        signedInAt: String = "now",
        power: Power = Power(),
    ) = DirectKeys(
        userId,
        HttpTransport(NodeServer.url) {
            power.use()
            mapOf("Authorization" to "Bearer $user|$signedInAt")
        },
        PoweredDevice(store, power),
        cloud?.let { PoweredCloud(it, power) },
        Format.accountTag("default", userId),
    )

    private fun opened(r: Opened): Opened.Open = r as? Opened.Open ?: throw AssertionError("not open: $r")
    private suspend fun reason(work: suspend () -> Unit): String? = try { work(); null } catch (e: DirectKeysException) { e.reason }

    @Test fun theFirstPhoneMakesTheKeyAndANewOneHasItByItself() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore("block-store")
        val store = MemoryDeviceStore()
        val first = opened(device(cloud, store).open())
        assertEquals(Opened.How.CREATED, first.how)
        assertEquals(Opened.Personal.KEPT, first.personal)
        assertEquals(false, first.code)
        val next = opened(device(cloud).open())
        assertEquals(Opened.How.RESTORED, next.how)
        assertEquals(first.key.id, next.key.id)
        assertArrayEquals(first.key.derive("documents"), next.key.derive("documents"))
        assertFalse(next.key.derive("documents").contentEquals(next.key.derive("notes")))
        assertEquals(Opened.How.HERE, opened(device(cloud, store).open()).how)
        assertEquals(listOf("block-store"), device(cloud, store).status().key!!.copies.map { it.place })
    }

    @Test fun anOldSessionIsAskedToSignInAgain() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        opened(device(cloud).open())
        val old = (System.currentTimeMillis() - 3_600_000).toString()
        assertTrue(device(cloud, signedInAt = old).open() is Opened.SignIn)
    }

    @Test fun theRecoveryCodeOpensItWithTheCloudGone() = runBlocking<Unit> {
        val phone = device()
        val first = opened(phone.open())
        val draft = phone.newCode()
        val other = device(MemoryPersonalStore("huawei-drive"))
        assertEquals("shown isn't saved", "no_code", reason { other.restore(draft.code) })
        phone.save(draft)
        val locked = other.open() as Opened.Locked
        assertEquals(LockedReason.NO_HALF, locked.why)
        assertTrue(locked.code)
        val back = opened(other.restore(" " + draft.code.lowercase().replace('-', ' ')))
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
        val first = opened(phone.open())
        cloud.clear()
        assertEquals(Opened.Personal.ADDED, opened(phone.open()).personal)
        val real = Format.Half.of(cloud.entries.single().text)!!
        val forged = Format.Half(real.keyId, real.id, real.version, real.madeAt, Format.random(32)).entry
        for ((text, why) in listOf(forged.take(50) to LockedReason.DAMAGED_HALF, forged to LockedReason.OTHER_HALF)) {
            cloud.clear()
            cloud.add(Format.accountTag("default", userId), PersonalEntry(real.id, text))
            assertEquals(why, (device(cloud).open() as Opened.Locked).why)
            assertEquals(Opened.Personal.ADDED, opened(phone.open()).personal)
            assertTrue("left as it was", cloud.entries.any { it.text == text })
            assertArrayEquals(first.key.bytes, opened(device(cloud).open()).key.bytes)
        }
    }

    @Test fun rotatingChangesTheHalvesAndNotTheKey() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        val phone = device(cloud)
        val first = opened(phone.open())
        val before = cloud.entries.single()
        phone.rotate()
        assertEquals(listOf(true, false), phone.status().key!!.copies.map { it.endsAt != null })
        phone.rotate(now = true)
        assertEquals(1, cloud.entries.size)
        val lagging = MemoryPersonalStore().apply { add(Format.accountTag("default", userId), before) }
        assertEquals(LockedReason.OTHER_HALF, (device(lagging).open() as Opened.Locked).why)
        assertArrayEquals(first.key.bytes, opened(device(cloud).open()).key.bytes)
    }

    @Test fun startingOverKeepsTheKeyGivenUpAndThePersonCanGoBack() = runBlocking<Unit> {
        val phone = device()
        val next = device(MemoryPersonalStore())
        val first = opened(phone.open())
        assertTrue(next.open() is Opened.Locked)
        val second = opened(next.startOver())
        assertNotEquals(first.key.id, second.key.id)
        val locked = phone.open() as Opened.Locked
        assertEquals(listOf(first.key.id), locked.older.map { it.id })
        val back = opened(phone.startOver(locked.older[0]))
        assertEquals(first.key.id, back.key.id)
        assertArrayEquals(first.key.bytes, back.key.bytes)
        assertEquals(listOf(second.key.id), phone.status().givenUp.map { it.keyId })
    }

    @Test fun twoPhonesAtOnceMakeOneKeyAndTheCallsOfOneAppWaitForEachOther() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        val phones = List(2) { device(cloud) }
        val both = phones.map { async { opened(it.open()) } }.awaitAll()
        assertArrayEquals(both[0].key.bytes, both[1].key.bytes)
        assertEquals(setOf(Opened.How.CREATED, Opened.How.RESTORED), both.map { it.how }.toSet())
        List(3) { async { phones[0].rotate() } }.awaitAll()
        assertArrayEquals(both[0].key.bytes, opened(device(cloud).open()).key.bytes)
    }

    @Test fun theServerOutOfReachLeavesTheKeyInHand() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        val store = MemoryDeviceStore()
        val first = opened(device(cloud, store).open())
        NodeServer.control("down?on=1")
        val (here, new) = try {
            device(cloud, store).open() to device(cloud).open()
        } finally {
            NodeServer.control("down?on=0")
        }
        assertArrayEquals(first.key.bytes, opened(here).key.bytes)
        assertFalse(opened(here).checked)
        assertNull(opened(here).code)
        assertEquals("down", (new as Opened.Later).reason)
    }

    @Test fun anotherPersonsSessionOrTheSameIdInUpperCaseStopsBeforeAnything() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        for (user in listOf(userId.uppercase(), UUID.randomUUID().toString())) assertEquals("other_user", reason { device(cloud, user = user).open() })
        assertEquals("unauthorized", reason { device(cloud, user = "").open() })
        assertTrue(cloud.entries.isEmpty())
    }

    @Test fun anAppBringsItsOwnKey() = runBlocking<Unit> {
        val legacy = Format.random(32)
        val first = opened(device().open(adopt = legacy))
        assertEquals(Opened.How.ADOPTED, first.how)
        assertArrayEquals(legacy, first.key.bytes)
        val old = (System.currentTimeMillis() - 90L * 86_400_000).toString()
        val second = opened(device(MemoryPersonalStore(), signedInAt = old).open(adopt = legacy))
        assertEquals(Opened.How.ADOPTED, second.how)
        assertEquals(first.key.id, second.key.id)
        userId = UUID.randomUUID().toString()
        assertEquals(Opened.Empty, device().open(create = false))
    }

    @Test fun aSignOutAndADeletedAccount() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        val store = MemoryDeviceStore()
        val bare = device(cloud = null, store = store)
        opened(bare.open())
        assertFalse("it was the only one", bare.forget())
        val phone = device(cloud, store)
        assertEquals(Opened.Personal.ADDED, opened(phone.open()).personal)
        assertTrue(phone.forget())
        assertNull(store.text)
        assertEquals(Opened.How.RESTORED, opened(phone.open()).how)
        NodeServer.control("delete?user=$userId")
        assertEquals("gone", reason { phone.open() })
        phone.erase()
        assertTrue(cloud.entries.isEmpty())
        assertNull(store.text)
    }

    /**
     * The power cut at every operation of a first start and of a rotation: started again, the phone has the account's
     * key, and a new one with the same cloud has the same.
     */
    @Test fun thePowerCutAnywhereLeavesOneKeyAndAWayBackToIt() = runBlocking<Unit> {
        for (rotating in listOf(false, true)) {
            var at = 1
            while (true) {
                userId = UUID.randomUUID().toString()
                val cloud = MemoryPersonalStore()
                val store = MemoryDeviceStore()
                val before = if (rotating) opened(device(cloud, store).open()).key.bytes else null
                val power = Power(at)
                val dying = device(cloud, store, power = power)
                reason { if (rotating) dying.rotate() else dying.open() }
                val phone = opened(device(cloud, store).open())
                if (before != null) assertArrayEquals("cut at $at", before, phone.key.bytes)
                assertTrue("cut at $at", phone.personal == Opened.Personal.KEPT || phone.personal == Opened.Personal.ADDED)
                assertArrayEquals("cut at $at", phone.key.bytes, opened(device(cloud).open()).key.bytes)
                if (power.used < at) break
                at += 1
            }
            assertTrue(at > 6)
        }
    }

    @Test fun aKeyPlantedWithThePersonsSessionGivesWayToTheAppsOwn() = runBlocking<Unit> {
        val planted = opened(device(MemoryPersonalStore()).open())
        val legacy = Format.random(32)
        val phone = device(MemoryPersonalStore())
        assertTrue(phone.open(adopt = legacy) is Opened.Locked)
        val own = opened(phone.startOver(RootKey(legacy)))
        assertEquals(Opened.How.ADOPTED, own.how)
        assertArrayEquals(legacy, own.key.bytes)
        assertNotEquals(planted.key.id, own.key.id)
    }

    @Test fun anAnswerThatNeverComesIsFoundOutAtTheNextStart() = runBlocking<Unit> {
        val cloud = MemoryPersonalStore()
        val store = MemoryDeviceStore()
        NodeServer.control("lose")
        assertEquals("offline", (device(cloud, store).open() as Opened.Later).reason)
        val first = opened(device(cloud, store).open())
        assertEquals(1, cloud.entries.size)
        // A start over whose answer was lost: it happened, and the key it made is this phone's.
        NodeServer.control("lose")
        assertTrue(device(cloud, store).startOver() is Opened.Later)
        val second = opened(device(cloud, store).open())
        assertNotEquals(first.key.id, second.key.id)
        assertEquals(listOf(first.key.id), second.older.map { it.id })
        assertArrayEquals(second.key.bytes, opened(device(cloud).open()).key.bytes)
    }
}

package io.directkeys.blockstore

import io.directkeys.PersonalEntry
import io.directkeys.PersonalStoreException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class BlockStoreTest {
    private class Kept(var locked: Boolean = true) : Entries {
        val map = linkedMapOf<String, ByteArray>()
        override suspend fun all(): Map<String, ByteArray> = map
        override suspend fun encrypted(): Boolean = locked
        override suspend fun put(key: String, bytes: ByteArray) { map[key] = bytes }
        override suspend fun delete(key: String) { map.remove(key) }
    }

    @Test fun eachAccountSeesItsOwnAndNothingOfTheApps() = runBlocking<Unit> {
        val kept = Kept().apply { map["com.example.app.token"] = byteArrayOf(1) }
        val store = BlockStore(kept, encryptedOnly = false)
        store.add("ana", PersonalEntry("one", "dk1a.1"))
        store.add("ana", PersonalEntry("two", "dk1a.2"))
        store.add("leo", PersonalEntry("one", "dk1a.3"))
        assertEquals(listOf(PersonalEntry("one", "dk1a.1"), PersonalEntry("two", "dk1a.2")), store.list("ana"))
        assertEquals(listOf(PersonalEntry("one", "dk1a.3")), store.list("leo"))
        assertTrue(store.list("an").isEmpty())
        store.remove("ana", "one")
        store.remove("ana", "never there")
        assertEquals(listOf("two"), store.list("ana").map { it.id })
        assertEquals(3, kept.map.size)
    }

    @Test fun aHalfIsNeverWrittenOver() = runBlocking<Unit> {
        val store = BlockStore(Kept(), encryptedOnly = false)
        store.add("ana", PersonalEntry("one", "the only one"))
        store.add("ana", PersonalEntry("one", "the only one"))
        val error = runCatching { store.add("ana", PersonalEntry("one", "another")) }.exceptionOrNull() as PersonalStoreException
        assertEquals(PersonalStoreException.Reason.FAILED, error.reason)
        assertEquals("the only one", store.list("ana").single().text)
    }

    @Test fun withoutAScreenLockItSaysSoWhenAskedTo() = runBlocking<Unit> {
        val kept = Kept(locked = false)
        BlockStore(kept, encryptedOnly = false).add("ana", PersonalEntry("one", "a"))
        val strict = BlockStore(kept, encryptedOnly = true)
        val error = runCatching { strict.add("ana", PersonalEntry("two", "b")) }.exceptionOrNull() as PersonalStoreException
        assertEquals(PersonalStoreException.Reason.REFUSED, error.reason)
        assertEquals(1, kept.map.size)
        kept.locked = true
        strict.add("ana", PersonalEntry("two", "b"))
        assertEquals(2, kept.map.size)
    }
}

package io.directkeys.huawei

import io.directkeys.PersonalEntry
import io.directkeys.PersonalStoreException
import io.directkeys.PersonalStoreException.Reason
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** What is done with the folder, over one in memory. Drive itself is only proven on a Huawei phone, with an account. */
class HuaweiDriveTest {
    private class InMemory(var allowed: Boolean = true) : Folder {
        val files = linkedMapOf<Folder.Kept, ByteArray>()
        private var next = 0
        private fun ask() { if (!allowed) throw PersonalStoreException(Reason.REFUSED, "nobody is signed in") }
        override suspend fun files(): List<Folder.Kept> { ask(); return files.keys.toList() }
        override suspend fun read(file: Folder.Kept): ByteArray { ask(); return files.getValue(file) }
        override suspend fun create(name: String, bytes: ByteArray) { ask(); files[Folder.Kept("f${next++}", name, bytes.size.toLong())] = bytes }
        override suspend fun delete(file: Folder.Kept) { ask(); files.remove(file) }
        override suspend fun agreement(): String? = null
    }

    @Test fun eachAccountSeesItsOwnFiles() = runBlocking<Unit> {
        val folder = InMemory().apply { create("settings.json", "{}".toByteArray()) }
        val store = HuaweiDrive(folder)
        store.add("ana", PersonalEntry("one", "dk1a.1"))
        store.add("ana", PersonalEntry("two", "dk1a.2"))
        store.add("leo", PersonalEntry("one", "dk1a.3"))
        assertEquals(listOf(PersonalEntry("one", "dk1a.1"), PersonalEntry("two", "dk1a.2")), store.list("ana"))
        store.remove("ana", "one")
        store.remove("ana", "never there")
        assertEquals(listOf(PersonalEntry("two", "dk1a.2")), store.list("ana"))
        assertEquals(listOf(PersonalEntry("one", "dk1a.3")), store.list("leo"))
        assertEquals(3, folder.files.size)
    }

    @Test fun aNameIsOneDriveTakes() = runBlocking<Unit> {
        val folder = InMemory()
        // An account's tag and a copy's id: 22 characters of base64url each.
        HuaweiDrive(folder).add("gReUn22u4_2MMHaT9384iA", PersonalEntry("ICEiIyQlJicoKSorLC0uLw", "x"))
        val name = folder.files.keys.single().name
        assertTrue(name.toByteArray().size <= 250)
        assertTrue(name.none { it in "<>|:\"*?/\\" })
    }

    @Test fun aHalfIsNeverWrittenOverAndAnUploadSentTwiceIsOne() = runBlocking<Unit> {
        val folder = InMemory()
        val store = HuaweiDrive(folder)
        store.add("ana", PersonalEntry("one", "the only one"))
        store.add("ana", PersonalEntry("one", "the only one"))
        assertEquals(1, folder.files.size)
        val error = runCatching { store.add("ana", PersonalEntry("one", "another")) }.exceptionOrNull() as PersonalStoreException
        assertEquals(Reason.FAILED, error.reason)
        folder.create(folder.files.keys.single().name, "the only one".toByteArray())
        assertEquals(listOf(PersonalEntry("one", "the only one")), store.list("ana"))
        store.remove("ana", "one")
        assertTrue(folder.files.isEmpty())
    }

    @Test fun nobodySignedInIsSaidNeverAnEmptyFolder() = runBlocking<Unit> {
        val store = HuaweiDrive(InMemory(allowed = false))
        val error = runCatching { store.list("ana") }.exceptionOrNull() as PersonalStoreException
        assertEquals(Reason.REFUSED, error.reason)
    }
}

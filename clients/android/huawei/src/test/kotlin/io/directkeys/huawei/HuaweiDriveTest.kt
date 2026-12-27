package io.directkeys.huawei

import com.huawei.hms.common.ApiException
import com.huawei.hms.support.api.client.Status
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

    /** Drive's 404 4042, "data becomes unavailable", or a file that another phone took away between the list and the read. */
    @Test fun aFileThatCantBeReadHidesNoneOfTheOthers() = runBlocking<Unit> {
        val folder = object : Folder by InMemory() {
            var broken = setOf("f1")
            override suspend fun files() = listOf(Folder.Kept("f1", "direct-keys.ana.old.txt", 120), Folder.Kept("f2", "direct-keys.ana.good.txt", 120))
            override suspend fun read(file: Folder.Kept): ByteArray =
                if (file.id in broken) throw DriveAnswer.exception(404, """{"error":{"code":404,"errorDetail":[{"errorCode":"21004042"}]}}""") else "the good half".toByteArray()
        }
        assertEquals(listOf(PersonalEntry("old", ""), PersonalEntry("good", "the good half")), HuaweiDrive(folder).list("ana"))
        folder.broken = setOf("f1", "f2")
        val error = runCatching { HuaweiDrive(folder).list("ana") }.exceptionOrNull() as PersonalStoreException
        assertEquals("none of them read is not having looked", "HUAWEI Drive answered 404 (4042)", error.message)
    }

    @Test fun whatDriveSaysNoToIsToldApart() {
        fun body(code: String) = """{ "error": { "code": 403, "description": "no", "errorDetail": [ { "reason": "NO", "domain": "global", "errorCode": "$code", "description": "no" } ] } }"""
        val said = mapOf(
            "21004033" to Reason.TERMS, "21004032" to Reason.UNSUPPORTED, "21004039" to Reason.FULL, "21004031" to Reason.UNAVAILABLE, "21004035" to Reason.FAILED, "4036" to Reason.FAILED,
        )
        for ((code, reason) in said) {
            val e = DriveAnswer.exception(403, body(code))
            assertEquals(code, reason, e.reason)
            assertEquals("HUAWEI Drive answered 403 (${code.takeLast(4)})", e.message)
        }
        for ((status, reason) in mapOf(401 to Reason.REFUSED, 403 to Reason.FAILED, 404 to Reason.FAILED, 429 to Reason.UNAVAILABLE, 500 to Reason.UNAVAILABLE)) {
            for (none in listOf(null, "", "<html>", "{}")) assertEquals("$status", reason, DriveAnswer.exception(status, none).reason)
        }
        assertTrue(DriveAnswer.isNoFolder(404, 4041) && DriveAnswer.isNoFolder(400, 4009))
        assertTrue(!DriveAnswer.isNoFolder(403, 4033) && !DriveAnswer.isNoFolder(400, 4001))
    }

    @Test fun aSignInThatNeedsThePersonIsToldFromOneThatCouldntBeAsked() {
        assertEquals(Reason.REFUSED, HuaweiId.failure(ApiException(Status(2002))).reason)
        for (e in listOf(ApiException(Status(2005)), ApiException(Status(907135702)), IllegalStateException("no HMS Core"), null)) assertEquals("$e", Reason.UNAVAILABLE, HuaweiId.failure(e).reason)
    }

    @Test fun nobodySignedInIsSaidNeverAnEmptyFolder() = runBlocking<Unit> {
        val store = HuaweiDrive(InMemory(allowed = false))
        val error = runCatching { store.list("ana") }.exceptionOrNull() as PersonalStoreException
        assertEquals(Reason.REFUSED, error.reason)
    }
}

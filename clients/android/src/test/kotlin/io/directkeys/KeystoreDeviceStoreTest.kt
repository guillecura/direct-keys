package io.directkeys

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import java.util.concurrent.CountDownLatch
import kotlin.concurrent.thread

/**
 * What is done with the Android Keystore, over one made up here that fails as the real one is known to. The real one is
 * only proven on a phone (src/androidTest).
 */
class KeystoreDeviceStoreTest {
    private class Busy : GeneralSecurityException("busy")

    private class FakeKeystore : SealingKeys {
        val keys = mutableMapOf<String, ByteArray>()
        val broken = mutableSetOf<String>()

        /** Android 7 to 11: a Keystore that doesn't answer shows no key, and no error either. */
        var silent = false
        var busy = false
        var unlocked = true
        var made = 0

        override fun check() { if (!unlocked) throw IOException("not unlocked yet") }
        override fun make(alias: String) { made += 1; keys[alias] = Format.random(32) }
        override fun seal(alias: String, plain: ByteArray, aad: ByteArray) = Format.sealBox(plain, key(alias), aad)
        override fun open(alias: String, box: ByteArray, aad: ByteArray) = Format.openBox(box, key(alias), aad) ?: throw GeneralSecurityException("bad tag")
        override fun drop(alias: String) { keys.remove(alias) }
        override fun isPassing(e: Throwable) = e is Busy
        private fun key(alias: String): ByteArray {
            if (busy) throw Busy()
            if (alias in broken) throw GeneralSecurityException("Invalid key blob")
            return keys[alias].takeIf { !silent } ?: throw GeneralSecurityException("no key by that name")
        }
    }

    private val folder = File(System.getProperty("java.io.tmpdir"), "direct-keys-test-${Format.newId()}")
    private val keystore = FakeKeystore()
    private fun store(account: String = "ana") = KeystoreDeviceStore(folder, account, keystore)

    @Before fun make() { folder.mkdirs() }
    @After fun clear() { folder.deleteRecursively() }

    @Test fun whatIsWrittenIsReadBackAndForgotten() {
        assertNull(store().read())
        store().write("one")
        assertEquals("one", store().read())
        store().write("two")
        assertEquals("two", store().read())
        assertEquals("the same key while it works", 1, keystore.made)
        assertTrue("nothing readable on disk", folder.listFiles()!!.none { "two" in it.readText() })
        store().write(null)
        assertNull(store().read())
        assertTrue(folder.listFiles()!!.isEmpty() && keystore.keys.isEmpty())
    }

    @Test fun everyClientOfAnAccountTakesTheSameTurns() {
        val ana = DirectKeys.lockOf(store())
        assertSame(ana, DirectKeys.lockOf(store()))
        assertNotSame(ana, DirectKeys.lockOf(store("leo")))
    }

    @Test fun aKeystoreThatShowsNoKeyCostsNobodyTheText() {
        store().write("the root key")
        val keys = keystore.keys.toMap()
        keystore.silent = true
        assertNull("this start goes on as a new phone", store().read())
        assertNull(store().read())
        assertEquals("reading made nothing", 1, keystore.made)
        assertEquals("nor deleted a key", keys.keys, keystore.keys.keys)
        keystore.silent = false
        assertEquals("the next one has it", "the root key", store().read())
    }

    @Test fun aKeyThatBrokeDoesntCloseThePhoneForEver() {
        store().write("the root key")
        val first = keystore.keys.keys.single()
        keystore.broken += first
        assertNull(store().read())
        // The phone got its key back from the cloud, and keeps it: under another key of the Keystore.
        store().write("the root key, back")
        assertEquals("the root key, back", store().read())
        assertNotEquals(first, (keystore.keys.keys - first).single())
        // One that breaks between a read and a write, too.
        keystore.broken += keystore.keys.keys
        store().write("again")
        assertEquals("again", store().read())
        store().write(null)
        assertTrue("and a sign-out leaves nothing of any of them", folder.listFiles()!!.isEmpty())
        assertNull(store().read())
    }

    @Test fun oneThatIsOnlyBusyOrLockedIsWaitedFor() {
        store().write("the root key")
        val before = folder.listFiles()!!.map { it.name to it.readText() }
        keystore.busy = true
        assertTrue(runCatching { store().read() }.exceptionOrNull() is Busy)
        assertTrue(runCatching { store().write("another") }.exceptionOrNull() is Busy)
        keystore.busy = false
        keystore.unlocked = false
        assertTrue("before the first unlock, its files don't seem to be there", runCatching { store().read() }.exceptionOrNull() is IOException)
        keystore.unlocked = true
        assertEquals(before, folder.listFiles()!!.map { it.name to it.readText() })
        assertEquals("the root key", store().read())
    }

    @Test fun whatIsntWhatItWroteIsSetAside() {
        store().write("the root key")
        val file = folder.listFiles()!!.single()
        for (bad in listOf("", "x", "io.directkeys.nobody\nAAAA", file.readText().dropLast(4), "not base64\n***")) {
            file.writeText(bad)
            assertNull(bad, store().read())
        }
        assertEquals(5, folder.listFiles()!!.size)
        store().write("another")
        assertEquals("another", store().read())
    }

    @Test fun twoAccountsWritingAtOnceBothReadBack() = repeat(20) {
        val go = CountDownLatch(1)
        val writers = listOf("ana", "leo").map { who -> thread { go.await(); store(who).write("the key of $who") } }
        go.countDown()
        writers.forEach { it.join() }
        for (who in listOf("ana", "leo")) assertEquals("the key of $who", store(who).read())
        assertEquals("a key of the Keystore for each", 2, keystore.keys.size)
        store("ana").write(null)
        assertNull(store("ana").read())
        assertEquals("the key of leo", store("leo").read())
        store("leo").write(null)
        assertFalse(folder.listFiles()!!.any())
    }
}

package io.directkeys

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.security.KeyStore
import java.util.concurrent.CountDownLatch
import kotlin.concurrent.thread

/** [KeystoreDeviceStore] over the real Android Keystore: on a phone, or an emulator. API 24 to 30 is where it matters most. */
@RunWith(AndroidJUnit4::class)
class KeystoreOnAPhoneTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val folder = File(context.noBackupFilesDir, "io.directkeys")
    private fun aliases() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.aliases().toList().filter { it.startsWith("io.directkeys.") }

    @Before @After fun clean() {
        folder.deleteRecursively()
        KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.let { store -> aliases().forEach(store::deleteEntry) }
    }

    @Test fun whatIsWrittenIsReadBackAndForgotten() {
        val store = KeystoreDeviceStore(context, "ana")
        assertNull(store.read())
        store.write("the root key")
        assertEquals("the root key", KeystoreDeviceStore(context, "ana").read())
        assertFalse(folder.listFiles()!!.any { "the root key" in it.readText() })
        store.write(null)
        assertNull(store.read())
        assertEquals(emptyList<String>(), aliases())
    }

    /** Deleting the entry is the nearest a test gets to Android 7 to 11 answering "no key" when the Keystore couldn't be asked. */
    @Test fun aKeystoreThatShowsNoKeyCostsNobodyTheText() {
        val store = KeystoreDeviceStore(context, "ana")
        store.write("the root key")
        val sealed = folder.listFiles()!!.single().readText()
        KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.deleteEntry(aliases().single())
        assertNull(store.read())
        assertEquals("the text is set aside, not deleted", listOf(sealed), folder.listFiles()!!.map { it.readText() })
        assertEquals("and no key was made", emptyList<String>(), aliases())
        store.write("back from the cloud")
        assertEquals("back from the cloud", store.read())
    }

    @Test fun twoAccountsWritingAtOnceBothReadBack() = repeat(10) {
        clean()
        val go = CountDownLatch(1)
        val writers = listOf("ana", "leo").map { who -> thread { go.await(); KeystoreDeviceStore(context, who).write("the key of $who") } }
        go.countDown()
        writers.forEach { it.join() }
        for (who in listOf("ana", "leo")) assertEquals("the key of $who", KeystoreDeviceStore(context, who).read())
    }
}

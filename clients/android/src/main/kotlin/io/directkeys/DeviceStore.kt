package io.directkeys

import android.content.Context
import android.os.Build
import android.os.UserManager
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Where the root key is kept on this phone between launches: sealed by the Android Keystore ([KeystoreDeviceStore]) in
 * an app, in memory ([MemoryDeviceStore]) in tests. One text for the account, which opens everything it sealed.
 */
interface DeviceStore {
    /** The text last written, or null when there is none. Throws when it can't be read now (the Keystore busy): that is never "no key". */
    fun read(): String?

    /** Keeps the text, or forgets it when null; done once it returns. */
    fun write(text: String?)
}

/**
 * The root key in a file of the app's, encrypted with AES-GCM under a key that lives in the Android Keystore and never
 * leaves it. The file is where Android keeps what no backup takes, so another phone never gets one it couldn't open.
 *
 * Reading makes nothing and deletes nothing. A text that can't be opened (the Keystore lost the key, or broke it) is set
 * aside, and this phone goes on as a new one: it gets the root key back with both halves or the code, and what it writes
 * goes under another key of the Keystore, one it has just tried. The one set aside stays until [write] forgets everything,
 * and is tried again while there is no other: Android 7 to 11 say that a key isn't there also when they couldn't ask.
 */
class KeystoreDeviceStore internal constructor(private val folder: File, account: String, private val keys: SealingKeys) : DeviceStore {
    constructor(context: Context, account: String) : this(File(context.applicationContext.noBackupFilesDir, "io.directkeys"), account, AndroidKeystore(context.applicationContext))

    // A name for any text, and never two alike.
    private val name = Format.sha256(account.toByteArray(Charsets.UTF_8)).base64Url()
    private val file = File(folder, name)

    /** Where it is: two of these with the same one are the same store. */
    internal val path: String get() = file.path

    override fun read(): String? {
        synchronized(LOCK) {
            keys.check()
            if (file.exists()) {
                open(file.readText())?.let { return it }
                setAside()
            }
            // One that couldn't be opened before may open now.
            for (old in aside()) {
                val text = open(old.readText()) ?: continue
                moved(old, file)
                return text
            }
            return null
        }
    }

    override fun write(text: String?) {
        synchronized(LOCK) {
            keys.check()
            if (text == null) forget() else keep(text)
        }
    }

    private fun forget() {
        for (old in aside() + file) {
            aliasOf(old)?.let(::drop)
            if (old.exists() && !old.delete()) throw IOException("the key couldn't be taken off this phone")
        }
    }

    private fun keep(text: String) {
        val was = aliasOf(file)
        val kept = was?.let { sealed(it, text) } ?: run {
            val alias = "$PREFIX${Format.newId()}"
            keys.make(alias)
            sealed(alias, text) ?: throw GeneralSecurityException("the Keystore doesn't open what it has just sealed")
        }
        if (!folder.isDirectory && !folder.mkdirs()) throw IOException("the folder for the key couldn't be made")
        // Whole or not at all, and on disk before anything is sealed with it.
        val next = File(folder, "$name.new")
        FileOutputStream(next).use {
            it.write(kept.toByteArray(Charsets.UTF_8))
            it.fd.sync()
        }
        moved(next, file)
        if (was != null && aliasOf(file) != was) drop(was)
    }

    /** The text under that key of the Keystore, and read back; null when either fails, which is a key not to trust. */
    private fun sealed(alias: String, text: String): String? = try {
        val bytes = text.toByteArray(Charsets.UTF_8)
        val box = keys.seal(alias, bytes, aad)
        if (keys.open(alias, box, aad).contentEquals(bytes)) "$alias\n${box.base64Url()}" else null
    } catch (e: Exception) {
        if (keys.isPassing(e)) throw e
        null
    }

    /** What a file holds, or null when it can't be opened. Throws when it only can't be now. */
    private fun open(kept: String): String? = try {
        val (alias, box) = kept.split('\n', limit = 2)
        String(keys.open(alias, bytesOf(box), aad), Charsets.UTF_8)
    } catch (e: Exception) {
        if (keys.isPassing(e)) throw e
        null
    }

    private val aad = account.toByteArray(Charsets.UTF_8)
    private fun bytesOf(text: String): ByteArray = fromBase64Url(text, text.length * 3 / 4) ?: throw GeneralSecurityException("not what this wrote")
    private fun aliasOf(file: File): String? = if (file.exists()) file.readText().substringBefore('\n').takeIf { it.startsWith(PREFIX) } else null

    private fun aside(): List<File> = folder.listFiles { f -> f.name.startsWith("$name.aside-") }.orEmpty().sortedByDescending { it.name }

    private fun setAside() {
        val last = aside().firstOrNull()?.name?.substringAfterLast('-')?.toIntOrNull() ?: 0
        moved(file, File(folder, "$name.aside-${(last + 1).toString().padStart(6, '0')}"))
    }

    private fun moved(from: File, to: File) {
        if (!from.renameTo(to)) throw IOException("the key's file couldn't be moved")
    }

    private fun drop(alias: String) {
        try {
            keys.drop(alias)
        } catch (e: Exception) {
            // It stays in the Keystore, and seals nothing.
        }
    }

    private companion object {
        const val PREFIX = "io.directkeys."

        /** One for all the accounts of the app: they share the folder and the Keystore. */
        val LOCK = Any()
    }
}

/** What [KeystoreDeviceStore] needs of the Android Keystore, so what is done with it is tested without it. */
internal interface SealingKeys {
    /** Throws when nothing can be read now: before the first unlock after a restart, the app's files don't seem to be there. */
    fun check()

    /** A new key under that name. */
    fun make(alias: String)

    /** Both throw when the key isn't there, or doesn't work. */
    fun seal(alias: String, plain: ByteArray, aad: ByteArray): ByteArray
    fun open(alias: String, box: ByteArray, aad: ByteArray): ByteArray
    fun drop(alias: String)

    /** The failure is known to pass: a Keystore that is busy, as Android 13 and later say. */
    fun isPassing(e: Throwable): Boolean
}

internal class AndroidKeystore(private val context: Context) : SealingKeys {
    override fun check() {
        val user = context.getSystemService(Context.USER_SERVICE) as? UserManager
        if (user != null && !user.isUserUnlocked) throw IOException("the phone hasn't been unlocked since it started")
    }

    override fun make(alias: String) {
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        generator.generateKey() ?: throw GeneralSecurityException("the Keystore made no key")
    }

    override fun seal(alias: String, plain: ByteArray, aad: ByteArray): ByteArray {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        // The Keystore picks the IV: a key made for GCM refuses one from outside.
        cipher.init(Cipher.ENCRYPT_MODE, key(alias))
        cipher.updateAAD(aad)
        return cipher.iv + cipher.doFinal(plain)
    }

    override fun open(alias: String, box: ByteArray, aad: ByteArray): ByteArray {
        if (box.size < IV_BYTES + TAG_BITS / 8) throw GeneralSecurityException("cut short")
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key(alias), GCMParameterSpec(TAG_BITS, box, 0, IV_BYTES))
        cipher.updateAAD(aad)
        return cipher.doFinal(box, IV_BYTES, box.size - IV_BYTES)
    }

    override fun drop(alias: String) = store().deleteEntry(alias)

    override fun isPassing(e: Throwable): Boolean =
        Build.VERSION.SDK_INT >= 33 && generateSequence(e) { it.cause }.take(8).any { it is android.security.KeyStoreException && it.isTransientFailure }

    private fun store() = KeyStore.getInstance(KEYSTORE).apply { load(null) }

    /** Never made here: one made in the place of a key that only couldn't be found would cost the text it seals. */
    private fun key(alias: String): SecretKey = store().getKey(alias, null) as? SecretKey ?: throw GeneralSecurityException("the Keystore shows no key by that name")

    private companion object {
        const val KEYSTORE = "AndroidKeyStore"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
        const val TAG_BITS = 128
    }
}

/** The root key in memory only, gone when the process ends: for tests. */
class MemoryDeviceStore(@Volatile var text: String? = null) : DeviceStore {
    override fun read(): String? = text

    override fun write(text: String?) {
        this.text = text
    }
}

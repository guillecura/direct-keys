package io.directkeys

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.AEADBadTagException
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
 * The root key in the app's SharedPreferences, encrypted with AES-GCM under a key that lives in the Android Keystore and
 * never leaves it. A backup restored on another phone brings the preferences without that key: the text can never be
 * read there, so it is dropped, and the phone gets the root key back as a new one does. Any other Keystore error (busy,
 * not ready yet after a boot) leaves it, and throws: it can be read later.
 */
class KeystoreDeviceStore(context: Context, private val account: String) : DeviceStore {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    override fun read(): String? {
        val stored = prefs.getString(account, null) ?: return null
        return try {
            val bytes = Base64.decode(stored, Base64.NO_WRAP)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BITS, bytes, 0, IV_BYTES))
            cipher.updateAAD(account.toByteArray(Charsets.UTF_8))
            String(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES), Charsets.UTF_8)
        } catch (e: AEADBadTagException) {
            // Sealed under a key this Keystore doesn't have (another phone's, or one it lost): never readable here.
            dropped()
        } catch (e: IllegalArgumentException) {
            // Not base64, or too short: nothing this ever wrote.
            dropped()
        }
    }

    private fun dropped(): String? {
        prefs.edit().remove(account).commit()
        return null
    }

    override fun write(text: String?) {
        if (text == null) {
            check(prefs.edit().remove(account).commit()) { "the key couldn't be taken off SharedPreferences" }
            return
        }
        val cipher = Cipher.getInstance(TRANSFORMATION)
        // The Keystore picks the IV: a key made for GCM refuses one from outside.
        cipher.init(Cipher.ENCRYPT_MODE, key())
        cipher.updateAAD(account.toByteArray(Charsets.UTF_8))
        val sealed = cipher.iv + cipher.doFinal(text.toByteArray(Charsets.UTF_8))
        // commit, not apply: it is on disk before anything is sealed with it.
        check(prefs.edit().putString(account, Base64.encodeToString(sealed, Base64.NO_WRAP)).commit()) { "the key couldn't be written to SharedPreferences" }
    }

    private fun key(): SecretKey {
        val keyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (keyStore.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return generator.generateKey() ?: throw GeneralSecurityException("the Keystore made no key")
    }

    private companion object {
        const val PREFS = "io.directkeys"
        const val KEYSTORE = "AndroidKeyStore"
        const val ALIAS = "io.directkeys.device"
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

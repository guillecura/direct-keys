package io.directkeys.huawei

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import io.directkeys.PersonalEntry
import io.directkeys.PersonalStore
import io.directkeys.PersonalStoreException
import io.directkeys.PersonalStoreException.Reason

/**
 * The person's half in their own HUAWEI Drive: in `applicationData`, the folder Drive keeps for this app alone, which the
 * person doesn't see and no other app opens. It is a cloud like any other: the same HUAWEI ID on another phone finds it.
 *
 * **Not tried on a phone yet.** It is written from Huawei's guide to Drive Kit and the libraries' own signatures; that
 * the folder comes back on a second phone follows from the guide, and nobody here has seen it. The Drive library's last
 * version is from 28 February 2023.
 *
 * Unlike Block Store and the iCloud Keychain, the person has to say yes, in two moments that Huawei shows in one go
 * ([signInIntent]): they sign in with their HUAWEI ID, and they allow the app its folder. Until they do, or if they say
 * no, every call here throws `REFUSED`, `open()` says so (`FAILED` for the cloud, or `Locked` with `NO_STORE` on a new
 * phone, with the reason in `personalProblem`), and the recovery code is the way. `TERMS` is for Drive's own terms, which
 * [agreement] gives the page of; `UNSUPPORTED` for a country it isn't offered in; `FULL` for a Drive with no room.
 *
 * ```kotlin
 * // In an activity, once: a button that says what it is for.
 * private val huawei = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
 *     lifecycleScope.launch { if (HuaweiDrive.signedIn(result.data)) keys.open(create = false) }
 * }
 * huawei.launch(HuaweiDrive.signInIntent(this))
 * ```
 *
 * If they later take the permission back in their HUAWEI ID's settings, Huawei deletes the folder and the half in it. A
 * phone that has the key puts another once it is allowed again; without one, there is the code.
 */
class HuaweiDrive internal constructor(private val folder: Folder) : PersonalStore {
    constructor(context: Context) : this(DriveFolder(context.applicationContext))

    override val place: String = "huawei-drive"

    override suspend fun list(account: String): List<PersonalEntry> {
        val prefix = prefix(account)
        val mine = folder.files().filter { it.name.startsWith(prefix) && it.name.endsWith(SUFFIX) }
        val failures = mutableListOf<PersonalStoreException>()
        val entries = mine.map { file ->
            val text = try {
                String(folder.read(file), Charsets.UTF_8)
            } catch (e: PersonalStoreException) {
                // Said to be there and damaged, so it hides none of the others.
                failures += e
                ""
            }
            PersonalEntry(file.name.removePrefix(prefix).removeSuffix(SUFFIX), text)
        }
        // None of them could be read: that is not having looked, and never "damaged".
        if (failures.isNotEmpty() && failures.size == mine.size) throw failures.first()
        // Drive takes two files with one name: an upload sent twice is one half.
        return entries.distinct()
    }

    override suspend fun add(account: String, entry: PersonalEntry) {
        val there = folder.files().filter { it.name == prefix(account) + entry.id + SUFFIX }
        if (there.any { String(folder.read(it), Charsets.UTF_8) == entry.text }) return
        if (there.isNotEmpty()) throw PersonalStoreException(Reason.FAILED, "another file has that name")
        folder.create(prefix(account) + entry.id + SUFFIX, entry.text.toByteArray(Charsets.UTF_8))
    }

    override suspend fun remove(account: String, id: String) {
        for (file in folder.files()) if (file.name == prefix(account) + id + SUFFIX) folder.delete(file)
    }

    /**
     * Huawei asks an app to look whether the person has to accept Drive's terms, or a new version of them: the page to open
     * in the browser when they do, null when they don't. Throws when nobody is signed in.
     */
    suspend fun agreement(): Uri? = folder.agreement()?.let(Uri::parse)?.takeIf { it.scheme == "https" }

    /** Letters, digits, hyphens, underscores and dots: Drive takes no `/` nor `:` in a name, and at most 250 bytes. */
    private fun prefix(account: String) = "direct-keys.$account."

    companion object {
        private const val SUFFIX = ".txt"

        /** Whether this phone can have it at all: Drive's library asks for Android 10 (EMUI 10). HMS Core has to be there too. */
        val supported: Boolean get() = Build.VERSION.SDK_INT >= 29

        /**
         * Huawei's sheet, to start for a result: the person signs in with their HUAWEI ID and allows the app its folder.
         * Show it from a button that says what for ("Keep a copy of your key in your HUAWEI Drive"), never by surprise.
         */
        fun signInIntent(context: Context): Intent = HuaweiId.service(context).signInIntent

        /** What came back from [signInIntent]: true when the person signed in and allowed the folder. Call `open()` again then. */
        suspend fun signedIn(data: Intent?): Boolean = HuaweiId.allowed(data)
    }
}

/** What this needs of Drive, so what is done with it is tested without it. */
internal interface Folder {
    class Kept(val id: String, val name: String, val size: Long)

    suspend fun files(): List<Kept>
    suspend fun read(file: Kept): ByteArray
    suspend fun create(name: String, bytes: ByteArray)
    suspend fun delete(file: Kept)

    /** The address of the terms to accept, or null. */
    suspend fun agreement(): String?
}

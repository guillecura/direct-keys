package io.directkeys.blockstore

import android.content.Context
import com.google.android.gms.auth.blockstore.Blockstore
import com.google.android.gms.auth.blockstore.BlockstoreClient
import com.google.android.gms.auth.blockstore.BlockstoreStatusCodes
import com.google.android.gms.auth.blockstore.DeleteBytesRequest
import com.google.android.gms.auth.blockstore.RetrieveBytesRequest
import com.google.android.gms.auth.blockstore.StoreBytesData
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.tasks.Task
import io.directkeys.PersonalEntry
import io.directkeys.PersonalStore
import io.directkeys.PersonalStoreException
import io.directkeys.PersonalStoreException.Reason
import kotlinx.coroutines.suspendCancellableCoroutine
import java.util.concurrent.Executor
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * The person's half in Google Block Store: kept by Google Play services on the phone, taken with it to a new one when the
 * person sets that up from the old one (by cable, wifi or their Google backup) and takes their Google account along, and
 * back again when the app is installed again. Nothing is asked of anybody.
 *
 * What Google's own guide says, and it matters here (developer.android.com/identity/block-store):
 *
 * - The cloud copy is end to end encrypted when the phone has a screen lock and Android 9 or later. Without one Google
 *   could read this half, which opens nothing by itself. An app that would rather have no cloud copy than that one
 *   passes [encryptedOnly]: until there is a screen lock, `open()` says `FAILED` for the cloud.
 * - It isn't a synced folder: a phone set up as new, without restoring, gets nothing, nor does one that leaves the Google
 *   account behind, and two phones in use each have their own. Each puts a copy of its own, which the server keeps side by
 *   side.
 * - Clearing the app's data may clear this too, and always takes the key: then only another phone or the code opens it.
 * - An app has 16 entries, of 4 KB. This uses one for each account signed in on the phone, and one more for a month after
 *   each rotation.
 * - Storing anything with the backup flag off makes Block Store delete the app's cloud copy at the next sync. This always
 *   turns it on; if the app keeps something else in Block Store, it has to as well.
 */
class BlockStore internal constructor(private val entries: Entries, private val encryptedOnly: Boolean) : PersonalStore {
    constructor(context: Context, encryptedOnly: Boolean = false) : this(ClientEntries(Blockstore.getClient(context.applicationContext)), encryptedOnly)

    override val place: String = "block-store"

    override suspend fun list(account: String): List<PersonalEntry> {
        val prefix = prefix(account)
        return entries.all().filterKeys { it.startsWith(prefix) }.map { (key, bytes) -> PersonalEntry(key.removePrefix(prefix), String(bytes, Charsets.UTF_8)) }
    }

    override suspend fun add(account: String, entry: PersonalEntry) {
        // Storing under a key takes the place of what it had, so it is looked at first: a half is never written over.
        val there = list(account).firstOrNull { it.id == entry.id }
        if (there == entry) return
        if (there != null) throw PersonalStoreException(Reason.FAILED, "another entry has that id")
        if (encryptedOnly && !entries.encrypted()) throw PersonalStoreException(Reason.REFUSED, "the cloud copy wouldn't be end to end encrypted: the phone has no screen lock")
        entries.put(prefix(account) + entry.id, entry.text.toByteArray(Charsets.UTF_8))
    }

    override suspend fun remove(account: String, id: String) = entries.delete(prefix(account) + id)

    private fun prefix(account: String) = "direct-keys/$account/"
}

/** What this needs of Block Store, so what is done with it is tested without it. */
internal interface Entries {
    suspend fun all(): Map<String, ByteArray>
    suspend fun encrypted(): Boolean
    suspend fun put(key: String, bytes: ByteArray)
    suspend fun delete(key: String)
}

private class ClientEntries(private val client: BlockstoreClient) : Entries {
    override suspend fun all(): Map<String, ByteArray> {
        val answer = done(client.retrieveBytes(RetrieveBytesRequest.Builder().setRetrieveAll(true).build()))
        return answer.blockstoreDataMap.mapValues { it.value.bytes }
    }

    override suspend fun encrypted(): Boolean = done(client.isEndToEndEncryptionAvailable())

    override suspend fun put(key: String, bytes: ByteArray) {
        val stored = done(client.storeBytes(StoreBytesData.Builder().setKey(key).setBytes(bytes).setShouldBackupToCloud(true).build()))
        if (stored != bytes.size) throw PersonalStoreException(Reason.FAILED, "Block Store kept $stored bytes of ${bytes.size}")
    }

    override suspend fun delete(key: String) {
        done(client.deleteBytes(DeleteBytesRequest.Builder().setKeys(listOf(key)).build()))
    }

    /** A task's result, or why there is none. */
    private suspend fun <T> done(task: Task<T>): T = suspendCancellableCoroutine { waiting ->
        task.addOnCompleteListener(Executor { it.run() }) { finished ->
            if (finished.isSuccessful) waiting.resume(finished.result) else waiting.resumeWithException(failure(finished.exception))
        }
    }

    private fun failure(e: Exception?): PersonalStoreException {
        val code = (e as? ApiException)?.statusCode
        val reason = when (code) {
            BlockstoreStatusCodes.TOO_MANY_ENTRIES -> Reason.FULL
            BlockstoreStatusCodes.MAX_SIZE_EXCEEDED -> Reason.FAILED
            else -> Reason.UNAVAILABLE
        }
        return PersonalStoreException(reason, "Block Store: ${e?.message ?: "cancelled"}", e)
    }
}

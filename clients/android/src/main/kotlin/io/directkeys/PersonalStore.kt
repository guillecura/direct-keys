package io.directkeys

import java.util.concurrent.ConcurrentHashMap

/** One entry of a person's cloud: a copy's id, and its half as text. */
data class PersonalEntry(val id: String, val text: String) {
    /** Without the half, so an entry in a log shows nobody's. */
    override fun toString(): String = "PersonalEntry(id=$id)"
}

/**
 * Where half A lives: a place only the person reaches, their own cloud. `BlockStore` (direct-keys-blockstore) on phones
 * with Google's services, `HuaweiDrive` (direct-keys-huawei) on Huawei's; [MemoryPersonalStore] in tests.
 */
interface PersonalStore {
    /** What this place is called on the server, beside each copy whose half is in it: lower-case letters, digits and hyphens. */
    val place: String

    /**
     * Every entry kept for that account. An empty list means it was looked at and there are none: a place that can't be
     * read now (no network, not signed in) throws a [PersonalStoreException], never answers empty.
     */
    suspend fun list(account: String): List<PersonalEntry>

    /**
     * Keeps an entry under its id, beside the others. It never takes the place of one: the same id with the same text is
     * done already, and with another text it throws. A half may be the only one there is.
     */
    suspend fun add(account: String, entry: PersonalEntry)

    /** Takes one entry away; none there is not an error. */
    suspend fun remove(account: String, id: String)
}

/** A place that couldn't be used, and why: the app hears it as `personalProblem`. */
class PersonalStoreException(val reason: Reason, message: String, cause: Throwable? = null) : Exception(message, cause) {
    enum class Reason {
        /** Not on this phone, or not now: no Google or Huawei services, no network, nobody signed in to it. */
        UNAVAILABLE,

        /** The person said no, or hasn't been asked. */
        REFUSED,

        /** The cloud has terms of its own that the person hasn't accepted (`HuaweiDrive.agreement`). */
        TERMS,

        /** It isn't offered in the person's country. */
        UNSUPPORTED,

        /** There is no room for another entry. */
        FULL,
        FAILED,

        /** It didn't answer in the time it is waited for. */
        TIMEOUT,

        /** It took the half and doesn't show it yet: it is looked for again at the next start. */
        PENDING,

        /** The cloud did its part, and the server took no copy: it couldn't be reached, or it refused. */
        SERVER,
    }
}

/** A person's cloud in memory, shared by whatever devices are given it: for tests. */
class MemoryPersonalStore(override val place: String = "memory") : PersonalStore {
    private val kept = ConcurrentHashMap<Pair<String, String>, String>()

    /** Every entry of every account. */
    val entries: List<PersonalEntry> get() = kept.map { (key, text) -> PersonalEntry(key.second, text) }

    fun clear() = kept.clear()

    override suspend fun list(account: String): List<PersonalEntry> =
        kept.filterKeys { it.first == account }.map { (key, text) -> PersonalEntry(key.second, text) }

    override suspend fun add(account: String, entry: PersonalEntry) {
        val there = kept.putIfAbsent(account to entry.id, entry.text)
        if (there != null && there != entry.text) throw PersonalStoreException(PersonalStoreException.Reason.FAILED, "another entry has that id")
    }

    override suspend fun remove(account: String, id: String) {
        kept.remove(account to id)
    }
}

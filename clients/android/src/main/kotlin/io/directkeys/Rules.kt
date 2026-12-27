package io.directkeys

/**
 * What a device does, decided from what it can see: the key it holds, what the server says, and the halves in the
 * person's cloud. The same table as src/rules.ts and the Swift client's Rules; vectors/v1.json has the cases.
 */
internal object Rules {
    /** The halves in the person's cloud, against the copies the server lists. */
    sealed interface Halves {
        /** The app gave no place for them. */
        data object NoStore : Halves

        /** There is one, and it couldn't be read. */
        data object Unreadable : Halves

        /** Read: the ids of the copies its halves open, how many belong to none, and how many are damaged. */
        data class Read(val matching: List<String>, val others: Int, val damaged: Int) : Halves
    }

    /** This device's key: none, the account's (`SAME`, which needs the server to say so), or one that isn't. */
    enum class Here { NONE, SAME, OTHER }

    enum class Account { UNKNOWN, NONE, KEY }

    sealed interface Step {
        data class Use(val checked: Boolean) : Step
        data object Wait : Step
        data object Publish : Step
        data object Create : Step
        data object Empty : Step
        data class Release(val copies: List<String>) : Step
        data class Locked(val why: LockedReason) : Step
    }

    fun step(here: Here, account: Account, halves: Halves, create: Boolean): Step = when (account) {
        Account.UNKNOWN -> if (here == Here.NONE) Step.Wait else Step.Use(checked = false)
        Account.NONE -> if (here != Here.NONE) Step.Publish else if (create) Step.Create else Step.Empty
        Account.KEY -> when {
            here == Here.SAME -> Step.Use(checked = true)
            halves !is Halves.Read -> Step.Locked(LockedReason.NO_STORE)
            halves.matching.isNotEmpty() -> Step.Release(halves.matching)
            halves.others > 0 -> Step.Locked(LockedReason.OTHER_HALF)
            halves.damaged > 0 -> Step.Locked(LockedReason.DAMAGED_HALF)
            else -> Step.Locked(LockedReason.NO_HALF)
        }
    }

    enum class CopyStep { KEEP, ADD, LEAVE }

    /** How long before a copy goes a device whose cloud has only that one puts another. */
    const val RENEW_MS = 7 * 86_400_000L

    /** For a device that holds the account's key: whether its cloud still opens a copy with time left ([copies]: ids and ends). */
    fun copyStep(halves: Halves, copies: List<Pair<String, Long?>>, now: Long): CopyStep = when {
        halves !is Halves.Read -> CopyStep.LEAVE
        copies.any { (id, endsAt) -> id in halves.matching && (endsAt == null || endsAt - now > RENEW_MS) } -> CopyStep.KEEP
        else -> CopyStep.ADD
    }

    /** How old a half the server knows nothing of must be before a device that holds the key clears it. */
    const val STRAY_MS = 7 * 86_400_000L

    /**
     * The halves that open nothing any more ([halves]: ids and when they were made): of copies the server no longer has,
     * made more than a week ago, so none is one another device is putting there right now.
     */
    fun strays(halves: List<Pair<String, Long>>, known: Collection<String>, now: Long): List<String> =
        halves.filter { (id, madeAt) -> id !in known && now - madeAt > STRAY_MS }.map { it.first }
}

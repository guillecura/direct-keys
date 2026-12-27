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

        /**
         * Read: the ids of the copies of the account's key its halves open, how many open one of a key that was given up,
         * how many belong to none (and how many of those were made minutes ago, [underWay]), and how many are damaged.
         */
        data class Read(val matching: List<String>, val earlier: Int, val others: Int, val recent: Int, val damaged: Int) : Halves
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
        Account.NONE -> when {
            here != Here.NONE -> Step.Publish
            // Another phone is making the first one.
            halves is Halves.Read && halves.recent > 0 -> Step.Wait
            // The server lost a key, or it is another server's half: none is made in its place.
            halves is Halves.Read && halves.others + halves.damaged > 0 -> Step.Locked(LockedReason.LOST)
            create -> Step.Create
            else -> Step.Empty
        }
        Account.KEY -> when {
            here == Here.SAME -> Step.Use(checked = true)
            halves !is Halves.Read -> Step.Locked(LockedReason.NO_STORE)
            halves.matching.isNotEmpty() -> Step.Release(halves.matching)
            halves.earlier > 0 -> Step.Locked(LockedReason.GIVEN_UP)
            halves.others > 0 -> Step.Locked(LockedReason.OTHER_HALF)
            halves.damaged > 0 -> Step.Locked(LockedReason.DAMAGED_HALF)
            else -> Step.Locked(LockedReason.NO_HALF)
        }
    }

    /** How long another phone may take to make the account's first key: its half goes to the cloud before the server has the rest. */
    const val MAKING_MS = 10 * 60_000L

    /** Whether a half the server knows nothing of may be of a key that is being made right now ([madeAt] is the server's clock). */
    fun underWay(madeAt: Long, now: Long): Boolean = now - madeAt in (1 - MAKING_MS)..<MAKING_MS

    enum class CopyStep { KEEP, ADD, LEAVE }

    /** How long before a copy goes a device whose cloud has only that one puts another. */
    const val RENEW_MS = 7 * 86_400_000L

    /** For a device that holds the account's key: whether its cloud still opens a copy with time left ([copies]: ids and ends). */
    fun copyStep(halves: Halves, copies: List<Pair<String, Long?>>, now: Long): CopyStep = when {
        halves !is Halves.Read -> CopyStep.LEAVE
        copies.any { (id, endsAt) -> id in halves.matching && (endsAt == null || endsAt - now > RENEW_MS) } -> CopyStep.KEEP
        else -> CopyStep.ADD
    }

    /**
     * The halves to take out of the cloud, by their ids: those of a copy that the server says it had and destroyed. One it
     * says nothing of is left alone, however old: the server may be another, or have gone back in time, and that half be the
     * good one.
     */
    fun strays(halves: List<String>, copies: List<String>, ended: List<String>): List<String> = halves.filter { it in ended && it !in copies }
}

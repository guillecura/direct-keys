import Foundation

/// What a device does, decided from what it can see: the key it holds, what the server says, and the halves in the
/// person's cloud. The same table as src/rules.ts and the Android client's Rules; vectors/v1.json has the cases.
enum Rules {
    /// The halves in the person's cloud, against the copies the server lists.
    enum Halves: Equatable {
        /// The app gave no place for them.
        case noStore
        /// There is one, and it couldn't be read.
        case unreadable
        /// Read: the ids of the copies of the account's key its halves open, how many open one of a key that was given
        /// up, how many belong to none (and how many of those were made minutes ago, `underWay`), and how many are damaged.
        case read(matching: [String], earlier: Int, others: Int, recent: Int, damaged: Int)
    }

    enum Here { case none, same, other }
    enum Account { case unknown, none, key }

    enum Step: Equatable {
        case use(checked: Bool)
        case wait
        case publish
        case create
        case empty
        case release([String])
        case locked(LockedReason)
    }

    /// `here`: this device's key: none, the account's (`same`, which needs the server to say so), or one that isn't.
    static func step(here: Here, account: Account, halves: Halves, create: Bool) -> Step {
        switch account {
        case .unknown:
            return here == .none ? .wait : .use(checked: false)
        case .none:
            if here != .none { return .publish }
            if case .read(_, _, let others, let recent, let damaged) = halves {
                // Another device is making the first one.
                if recent > 0 { return .wait }
                // The server lost a key, or it is another server's half: none is made in its place.
                if others + damaged > 0 { return .locked(.lost) }
            }
            return create ? .create : .empty
        case .key:
            if here == .same { return .use(checked: true) }
            guard case .read(let matching, let earlier, let others, _, let damaged) = halves else { return .locked(.noStore) }
            if !matching.isEmpty { return .release(matching) }
            return .locked(earlier > 0 ? .givenUp : others > 0 ? .otherHalf : damaged > 0 ? .damagedHalf : .noHalf)
        }
    }

    /// How long another device may take to make the account's first key: its half goes to the cloud before the server has
    /// the rest.
    static let making = 10 * 60_000

    /// Whether a half the server knows nothing of may be of a key that is being made right now (`madeAt` is the server's
    /// clock).
    static func underWay(_ madeAt: Int, now: Int) -> Bool { abs(now - madeAt) < making }

    enum CopyStep: String { case keep, add, leave }

    /// How long before a copy goes a device whose cloud has only that one puts another (milliseconds).
    static let renew = 7 * 86_400_000

    /// For a device that holds the account's key: whether its cloud still opens a copy with time left.
    static func copyStep(halves: Halves, copies: [(id: String, endsAt: Int?)], now: Int) -> CopyStep {
        guard case .read(let matching, _, _, _, _) = halves else { return .leave }
        return copies.contains { copy in matching.contains(copy.id) && copy.endsAt.map { $0 - now > renew } ?? true } ? .keep : .add
    }

    /// The halves to take out of the cloud, by their ids: those of a copy that the server says it had and destroyed. One it
    /// says nothing of is left alone, however old: the server may be another, or have gone back in time, and that half be
    /// the good one.
    static func strays(_ halves: [String], copies: [String], ended: [String]) -> [String] {
        halves.filter { ended.contains($0) && !copies.contains($0) }
    }
}

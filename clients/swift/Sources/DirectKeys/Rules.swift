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
        /// Read: the ids of the copies its halves open, how many belong to none, and how many are damaged.
        case read(matching: [String], others: Int, damaged: Int)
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
            return here != .none ? .publish : create ? .create : .empty
        case .key:
            if here == .same { return .use(checked: true) }
            guard case .read(let matching, let others, let damaged) = halves else { return .locked(.noStore) }
            if !matching.isEmpty { return .release(matching) }
            return .locked(others > 0 ? .otherHalf : damaged > 0 ? .damagedHalf : .noHalf)
        }
    }

    enum CopyStep: String { case keep, add, leave }

    /// How long before a copy goes a device whose cloud has only that one puts another (milliseconds).
    static let renew = 7 * 86_400_000

    /// For a device that holds the account's key: whether its cloud still opens a copy with time left.
    static func copyStep(halves: Halves, copies: [(id: String, endsAt: Int?)], now: Int) -> CopyStep {
        guard case .read(let matching, _, _) = halves else { return .leave }
        return copies.contains { copy in matching.contains(copy.id) && copy.endsAt.map { $0 - now > renew } ?? true } ? .keep : .add
    }

    /// How old a half the server knows nothing of must be before a device that holds the key clears it.
    static let stray = 7 * 86_400_000

    /// The halves that open nothing any more: of copies the server no longer has, made more than a week ago, so none is
    /// one another device is putting there right now.
    static func strays(_ halves: [(id: String, madeAt: Int)], known: [String], now: Int) -> [String] {
        halves.filter { !known.contains($0.id) && now - $0.madeAt > stray }.map(\.id)
    }
}

import CryptoKit
import Foundation

/// The root key on this device.
public struct RootKey: Identifiable, Sendable {
    /// Keep it beside what the key seals: after a start over, it says which key opens what. It comes from the key, so it
    /// is the same on every device. Empty for one the app made itself (`init(bytes:)`), which has no account yet.
    public let id: String
    let root: Data

    init(id: String, root: Data) {
        self.id = id
        self.root = root
    }

    /// The app's own key, 32 random bytes, to make it the account's (`takeBack(_:)`).
    public init(bytes: Data) {
        precondition(bytes.count == Format.keyBytes, "a root key is 32 bytes")
        self.init(id: "", root: Data(bytes))
    }

    /// The 32 bytes. An app that brought its own key (`adopt`) uses them as they are; a new one takes `derive`.
    public var bytes: Data { root }

    /// A 32-byte key for one use of the app's, by its name ("documents"): another name is another key.
    public func derive(_ name: String) -> SymmetricKey { SymmetricKey(data: Format.appKey(root, name: name)) }
}

extension RootKey: CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    /// Without the key, so one in a log shows nobody's.
    public var description: String { "RootKey(id: \(id))" }
    public var debugDescription: String { description }
    public var customMirror: Mirror { Mirror(self, children: ["id": id]) }
}

/// A key that isn't the account's, or isn't any more: one it had before somebody started over, or the app's own, when the
/// account has another.
public struct OlderKey: Identifiable, Sendable {
    public let id: String
    /// The key itself, when this device has it: to open what it sealed, or to make it the account's again (`takeBack`).
    public let key: RootKey?
    /// Until when the server can still bring it back (milliseconds since 1970, its clock): after that it is gone for good.
    /// Nil when it can't, or wasn't asked: with `key` here, this device may be the only place that has it. Nil too for the
    /// server's own key, when it has never heard of the one in use here (`OpenKey.problem`): nobody has given that one up.
    public let until: Int?
    /// Its half is in this cloud: `openOlder()` opens it.
    public let half: Bool
    /// It has a recovery code: `restore(code:)` opens it.
    public let code: Bool
}

/// Why the account's key can't be opened on this device by itself.
public enum LockedReason: String, Sendable {
    /// The person's cloud has no half for this account: cleared, another cloud account, or still on its way (the
    /// iCloud Keychain can take a while on a new device).
    case noHalf = "no-half"
    /// Its half is of a key that was given up: somebody started over. `openOlder()` opens that one, and `takeBack` makes
    /// it the account's again.
    case givenUp = "given-up"
    /// It has one, of a copy the server doesn't have: another account's cloud, or an old copy restored. It is left as
    /// it is.
    case otherHalf = "other-half"
    /// It has one that can't be read: cut short, or altered. It is left as it is.
    case damagedHalf = "damaged-half"
    /// There is no such cloud here, or it can't be used now (`personalProblem`).
    case noStore = "no-store"
    /// Both halves are here and the seal doesn't open, or opens another key: something on the server was changed.
    case mismatch
    /// The server says that the account has no key, and this cloud has a half of one: the server lost it, or it is another
    /// server's. A device that has the key puts it back by itself; start over only if there is none.
    case lost
}

/// What `open()`, `restore(code:)`, `startOver()`, `takeBack(_:)` and `openOlder()` give back.
public enum Opened: Sendable {
    case open(OpenKey)
    /// The account has a key this device can't open by itself.
    case locked(LockedKey)
    /// The server wants somebody who has just signed in, or any session at all: sign in again, then the same call.
    case signIn(older: [OlderKey])
    /// Not now: no network, a server that failed, too many tries (`retryAfter`, seconds), or another device that is making
    /// the account's first key right now (`under_way`). A start over may still have got there; this device has its key if so.
    case later(reason: String, retryAfter: TimeInterval?, older: [OlderKey])
    /// The account has no key, and it was told not to make one.
    case empty(older: [OlderKey])

    /// The key, when it is open.
    public var key: RootKey? { if case .open(let open) = self { open.key } else { nil } }

    /// The account's other keys: those here, and those that can still be brought back, the last one given up first. Before
    /// them all, the server's own, when it has never heard of the one in use here.
    public var older: [OlderKey] {
        switch self {
        case .open(let open): open.older
        case .locked(let locked): locked.older
        case .signIn(let older), .later(_, _, let older), .empty(let older): older
        }
    }

    /// When the key was on this device, it is handed over at once and the server and the cloud are asked meanwhile: this
    /// is what they say, as another answer. It goes on whether or not it is waited for, and throws as `open()` does.
    public var check: Task<Opened, any Error>? { if case .open(let open) = self { open.check } else { nil } }
}

public struct OpenKey: Sendable {
    public enum How: String, Sendable {
        /// It was on this device.
        case here
        /// The account's first, or the one it started over with.
        case created
        /// The app's own key, now the account's.
        case adopted
        /// Both halves were there.
        case restored
        /// The recovery code.
        case code
    }

    public enum Personal: String, Sendable {
        /// The half in the person's cloud opens a copy.
        case kept
        /// One was put there now.
        case added
        /// It couldn't be read or written now (`personalProblem`).
        case failed
        /// It wasn't looked at.
        case unknown
        /// There is no such cloud.
        case none
    }

    public let key: RootKey
    public let how: How
    /// The server says that this is the account's key. False when it wasn't asked yet (`check`) or couldn't be (`problem`).
    public let checked: Bool
    /// What is wrong on the server's side, when something is: `offline`, `unauthorized` (sign in again; the key works
    /// meanwhile), any other reason why it couldn't be asked, or `behind`: it isn't where this device left it, so a backup
    /// was put in its place, or it is another. With `checked` false too, that one has never heard of this key, and has
    /// another for the account, the first of `older`. Go on with this one, and don't give the other up without having opened
    /// it: the right server may come back (README, `behind`).
    public let problem: String?
    public let personal: Personal
    /// Why `personal` is `failed`: what the cloud threw (a `KeychainFailure`), `PersonalStoreProblem.timeout` when it
    /// didn't answer, `.pending` when it took the half and doesn't show it yet, or a `DirectKeysError` of the server's.
    public let personalProblem: (any Error)?
    /// Whether the person has the account's recovery code, for all this device knows: offer one when false. The server may
    /// have none, another than the last one this device heard of, or one it never heard the end of saving. Nil when nobody
    /// knows.
    public let code: Bool?
    public let older: [OlderKey]
    /// See `Opened.check`.
    public let check: Task<Opened, any Error>?
}

public struct LockedKey: Sendable {
    public let why: LockedReason
    /// `behind`, as in `OpenKey`.
    public let problem: String?
    /// With `noStore`: why the cloud can't be used, as in `OpenKey`.
    public let personalProblem: (any Error)?
    /// A recovery code opens one of the account's keys: its own, or one in `older`. Ask for it.
    public let code: Bool
    public let older: [OlderKey]
}

/// What `forget()` did.
public enum Forgotten: Equatable, Sendable {
    case done
    /// Nothing: this device would have been the last to have these keys, by their ids. None in the list when the server or
    /// the cloud couldn't be asked.
    case kept(last: [String])
}

/// What the server has of an account: which copies, and where their halves are; never a half.
public struct Status: Decodable, Hashable, Sendable {
    public struct Copy: Decodable, Hashable, Identifiable, Sendable {
        public let id: String
        public let version: Int
        let check: String
        /// `icloud-keychain`, `block-store`, `huawei-drive`.
        public let place: String
        /// Milliseconds since 1970, like every time here.
        public let createdAt: Int
        /// When its half was last handed over.
        public let releasedAt: Int?
        /// When a device last said that its half is in its cloud, and good.
        public let usedAt: Int?
        public let endsAt: Int?
    }

    public struct Code: Decodable, Hashable, Identifiable, Sendable {
        public let id: String
        public let version: Int
        public let createdAt: Int
    }

    public struct Key: Decodable, Hashable, Sendable {
        public let keyId: String
        public let version: Int
        public let createdAt: Int
        /// When it last became the account's.
        public let since: Int
        public let endsAt: Int?
        public let copies: [Copy]
        public let code: Code?
    }

    public let userId: String
    /// The server's clock, which `endsAt` is to be read against.
    public let now: Int
    /// How many changes there have been to the account's keys.
    public let change: Int
    /// The names of the last 64, the newest at the end: without the last one a device saw, the server doesn't go on from
    /// there.
    public let marks: [String]
    /// The account's key; nil when it has none.
    public let key: Key?
    /// Keys the person gave up, until each one's `endsAt`.
    public let givenUp: [Key]
    /// Copies it had and destroyed, by their ids: what is left of these in a cloud opens nothing, and can go.
    public let ended: [String]
    /// Keys it had and destroyed, by their ids: a device that holds one knows that the account went on without it.
    public let endedKeys: [String]

    var keys: [Key] { (key.map { [$0] } ?? []) + givenUp }

    enum CodingKeys: String, CodingKey { case userId, now, change, marks, key, givenUp, ended, endedKeys }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        userId = try c.decode(String.self, forKey: .userId)
        now = try c.decode(Int.self, forKey: .now)
        change = try c.decode(Int.self, forKey: .change)
        marks = try c.decode([String].self, forKey: .marks)
        // Said, and null: an answer that leaves it out is no answer, and is never read as "no key".
        guard c.contains(.key) else { throw DecodingError.keyNotFound(CodingKeys.key, .init(codingPath: c.codingPath, debugDescription: "no key field")) }
        key = try c.decodeIfPresent(Key.self, forKey: .key)
        givenUp = try c.decode([Key].self, forKey: .givenUp)
        (ended, endedKeys) = (try c.decode([String].self, forKey: .ended), try c.decode([String].self, forKey: .endedKeys))
        for k in (key.map { [$0] } ?? []) + givenUp where !k.isWhole {
            throw DecodingError.dataCorruptedError(forKey: .key, in: c, debugDescription: "not a direct-keys key")
        }
    }
}

extension Status.Key {
    var isWhole: Bool {
        Format.isId(keyId) && version > 0
            && copies.allSatisfy { Format.isId($0.id) && $0.version > 0 && Data(base64URL: $0.check, count: 32) != nil }
            && (code.map { Format.isId($0.id) && $0.version > 0 } ?? true)
    }
}

/// Why a call didn't go through: the server's `{"error": "<reason>"}` with its HTTP status, or one of the client's own
/// (status 0): `offline`, `bad_response`, `other_user`, `no_key`, `no_code`, `code_incomplete`, `code_symbol`,
/// `code_typo`, `code_wrong`, `personal_failed`, `storage_failed`, `not_deleted`.
public struct DirectKeysError: Error, Hashable, LocalizedError, Sendable {
    public let reason: String
    public let status: Int
    /// Seconds to wait, when the server says.
    public let retryAfter: TimeInterval?
    /// Worth trying again as it is: nothing was refused, it only couldn't be done now.
    public let passing: Bool

    init(_ reason: String, status: Int = 0, retryAfter: TimeInterval? = nil, passing: Bool? = nil) {
        self.reason = reason
        self.status = status
        self.retryAfter = retryAfter
        self.passing = passing ?? (["offline", "bad_response", "rate_limited"].contains(reason) || status >= 500)
    }

    public var errorDescription: String? { status == 0 ? reason : "\(reason) (\(status))" }
}

import CryptoKit
import Foundation

/// The root key on this device.
public struct RootKey: Identifiable, Sendable {
    /// Keep it beside what the key seals: after a start over, it says which key opens what.
    public let id: String
    let root: Data

    init(id: String, root: Data) {
        self.id = id
        self.root = root
    }

    /// The app's own key, 32 random bytes, to start over with (`startOver(with:)`).
    public init(bytes: Data) {
        precondition(bytes.count == Format.keyBytes, "a root key is 32 bytes")
        self.init(id: "", root: bytes)
    }

    /// The 32 bytes. An app that brought its own key (`adopt`) uses them as they are; a new one takes `derive`.
    public var bytes: Data { root }

    /// A 32-byte key for one use of the app's, by its name ("documents"): another name is another key.
    public func derive(_ name: String) -> SymmetricKey { SymmetricKey(data: Format.appKey(root, name: name)) }
}

/// Why the account's key can't be opened on this device by itself.
public enum LockedReason: String, Sendable {
    /// The person's cloud has no half for this account: cleared, another cloud account, or still on its way (the
    /// iCloud Keychain can take a while on a new device).
    case noHalf = "no-half"
    /// It has one, of a copy the server doesn't have: another account's cloud, or an old copy restored. It is left as
    /// it is.
    case otherHalf = "other-half"
    /// It has one that can't be read: cut short, or altered. It is left as it is.
    case damagedHalf = "damaged-half"
    /// There is no such cloud here, or it can't be used now.
    case noStore = "no-store"
    /// Both halves are here and the seal doesn't open, or opens another key: something on the server was changed.
    case mismatch
}

/// What `open()`, `restore(code:)` and `startOver()` give back.
public enum Opened: Sendable {
    case open(OpenKey)
    /// The account has a key this device can't open by itself: the recovery code opens it, if `code`.
    case locked(LockedReason, code: Bool, older: [RootKey])
    /// The other half is handed only to who signed in minutes ago: sign in again, then the same call.
    case signIn(older: [RootKey])
    /// Not now, and nothing was changed: no network, a server that failed, too many tries (`retryAfter`, seconds).
    case later(reason: String, retryAfter: TimeInterval?, older: [RootKey])
    /// The account has no key, and it was told not to make one.
    case empty

    /// The key, when it is open.
    public var key: RootKey? { if case .open(let open) = self { open.key } else { nil } }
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
        /// It couldn't be read or written, or wasn't looked at, now.
        case failed
        /// There is no such cloud.
        case none
    }

    public let key: RootKey
    public let how: How
    /// False when the server couldn't be read: the key this device has, as it is.
    public let checked: Bool
    public let personal: Personal
    /// Whether the account has a recovery code. Nil when the server couldn't be read.
    public let code: Bool?
    /// Keys given up that this device still has, to open what they sealed.
    public let older: [RootKey]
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
        public let releasedAt: Int?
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
        let check: String
        public let createdAt: Int
        public let endsAt: Int?
        public let copies: [Copy]
        public let code: Code?
    }

    public let userId: String
    /// The server's clock, which `endsAt` is to be read against.
    public let now: Int
    /// The account's key; nil when it has none.
    public let key: Key?
    /// Keys the person gave up, until each one's `endsAt`.
    public let givenUp: [Key]

    var keys: [Key] { (key.map { [$0] } ?? []) + givenUp }

    enum CodingKeys: String, CodingKey { case userId, now, key, givenUp }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        userId = try c.decode(String.self, forKey: .userId)
        now = try c.decode(Int.self, forKey: .now)
        // Said, and null: an answer that leaves it out is no answer, and is never read as "no key".
        guard c.contains(.key) else { throw DecodingError.keyNotFound(CodingKeys.key, .init(codingPath: c.codingPath, debugDescription: "no key field")) }
        key = try c.decodeIfPresent(Key.self, forKey: .key)
        givenUp = try c.decode([Key].self, forKey: .givenUp)
        for k in (key.map { [$0] } ?? []) + givenUp where !k.isWhole {
            throw DecodingError.dataCorruptedError(forKey: .key, in: c, debugDescription: "not a direct-keys key")
        }
    }
}

extension Status.Key {
    var isWhole: Bool {
        Format.isId(keyId) && version > 0 && Data(base64URL: check, count: 32) != nil
            && copies.allSatisfy { Format.isId($0.id) && $0.version > 0 && Data(base64URL: $0.check, count: 32) != nil }
            && (code.map { Format.isId($0.id) && $0.version > 0 } ?? true)
    }
}

/// Why a call didn't go through: the server's `{"error": "<reason>"}` with its HTTP status, or one of the client's own
/// (status 0): `offline`, `bad_response`, `other_user`, `no_key`, `no_code`, `code_incomplete`, `code_symbol`,
/// `code_typo`, `code_wrong`, `personal_failed`, `storage_failed`, `mismatch`.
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

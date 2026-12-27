import Foundation
import Security

/// Where the root key is kept on this device between launches: the Keychain (`KeychainDeviceStore`) in an app, memory
/// (`MemoryDeviceStore`) in tests. One opaque blob for the account, which opens everything it sealed.
///
/// Called from the `DirectKeys` actor only, one call at a time.
public protocol DeviceStore: Sendable {
    /// The blob last written, or nil when there is none. Throws when it can't be read now (the Keychain locked before
    /// the first unlock): that is never "no key".
    func read() throws -> Data?
    /// Keeps the blob, or forgets it when nil.
    func write(_ data: Data?) throws
}

/// The root key in the Keychain: a generic password readable once the device has been unlocked after a restart, never
/// synchronized nor moved to another device in a backup. Today it outlives the app being deleted, and installing it again
/// finds the key; Apple doesn't promise that it will.
public struct KeychainDeviceStore: DeviceStore, Hashable {
    public let service: String
    public let account: String
    public let accessGroup: String?

    /// `service` defaults to the bundle identifier followed by `.direct-keys.device`; `account` tells one person's key
    /// from another's on the same device.
    public init(service: String? = nil, account: String, accessGroup: String? = nil) {
        self.service = service ?? "\(Bundle.main.bundleIdentifier ?? "app").direct-keys.device"
        self.account = account
        self.accessGroup = accessGroup
    }

    var query: [String: Any] {
        var query = Keychain.query(service: service, accessGroup: accessGroup)
        query[kSecAttrAccount as String] = account
        return query
    }

    public func read() throws -> Data? {
        var request = query
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw KeychainFailure(status: status) }
        return data
    }

    public func write(_ data: Data?) throws {
        guard let data else {
            let status = SecItemDelete(query as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainFailure(status: status) }
            return
        }
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecSuccess { return }
        guard status == errSecItemNotFound else { throw KeychainFailure(status: status) }
        let added = SecItemAdd(query.merging(attributes) { $1 } as CFDictionary, nil)
        guard added == errSecSuccess else { throw KeychainFailure(status: added) }
    }
}

/// The root key in memory only, gone when the process ends: for tests and previews.
public final class MemoryDeviceStore: DeviceStore, @unchecked Sendable {
    private let lock = NSLock()
    private var data: Data?

    public init(_ data: Data? = nil) {
        self.data = data
    }

    public func read() throws -> Data? { lock.withLock { data } }
    public func write(_ data: Data?) throws { lock.withLock { self.data = data } }
}

/// Whose turn it is with a store: one call at a time, in the order they came. Every `DirectKeys` of one store in this
/// process has the same: a screen made again makes another for the same account, and what one is about to write has to be
/// what it read.
final class Turns: @unchecked Sendable {
    private let lock = NSLock()
    private var busy = false
    private var waiting: [CheckedContinuation<Void, Never>] = []

    /// Resumes `next` when its turn comes. It ends with `pass()`.
    func take(_ next: CheckedContinuation<Void, Never>) {
        let now = lock.withLock {
            defer { busy = true }
            if busy { waiting.append(next) }
            return !busy
        }
        if now { next.resume() }
    }

    func pass() {
        let next = lock.withLock {
            busy = !waiting.isEmpty
            return waiting.isEmpty ? nil : waiting.removeFirst()
        }
        next?.resume()
    }

    /// Two stores that say they are equal are one; one that is an object is itself; of any other, nobody can tell.
    static func of(_ store: any DeviceStore) -> Turns {
        let place: AnyHashable
        if let store = store as? any Hashable {
            place = AnyHashable(store)
        } else if type(of: store) is AnyClass {
            place = ObjectIdentifier(store as AnyObject)
        } else {
            return Turns()
        }
        return all.lock.withLock {
            if let turns = all.of[place]?.turns { return turns }
            let turns = Turns()
            all.of[place] = Weak(turns: turns)
            return turns
        }
    }

    private struct Weak { weak var turns: Turns? }
    private final class All: @unchecked Sendable {
        let lock = NSLock()
        var of: [AnyHashable: Weak] = [:]
    }
    private static let all = All()
}

/// The Keychain refused: its OSStatus.
public struct KeychainFailure: Error, Hashable, LocalizedError {
    public let status: OSStatus
    public var errorDescription: String? { (SecCopyErrorMessageString(status, nil) as String?) ?? "Keychain error \(status)" }
}

enum Keychain {
    static func query(service: String, accessGroup: String?) -> [String: Any] {
        var query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service]
        if let accessGroup { query[kSecAttrAccessGroup as String] = accessGroup }
        #if os(macOS)
        query[kSecUseDataProtectionKeychain as String] = true
        #endif
        return query
    }
}

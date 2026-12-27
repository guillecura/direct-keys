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
/// synchronized nor moved to another device in a backup. The Keychain outlives the app: deleting the app leaves the
/// key, and installing it again finds it.
public struct KeychainDeviceStore: DeviceStore {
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

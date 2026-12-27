import Foundation
import Security

/// One entry of a person's cloud: a copy's id, and its half as text.
public struct PersonalEntry: Hashable, Sendable {
    public let id: String
    public let text: String

    public init(id: String, text: String) {
        self.id = id
        self.text = text
    }
}

extension PersonalEntry: CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    /// Without the half, so an entry in a log shows nobody's.
    public var description: String { "PersonalEntry(id: \(id))" }
    public var debugDescription: String { description }
    public var customMirror: Mirror { Mirror(self, children: ["id": id]) }
}

/// What the client itself says of a person's cloud, where the cloud throws nothing (`personalProblem`).
public enum PersonalStoreProblem: Error, Equatable, Sendable {
    /// It didn't answer in the time it is waited for.
    case timeout
    /// It took the half and doesn't show it yet: it is looked for again at the next start.
    case pending
}

/// Where half A lives: a place only the person reaches, their own cloud. `ICloudKeychain` on Apple's devices;
/// `MemoryPersonalStore` in tests.
public protocol PersonalStore: Sendable {
    /// What this place is called on the server, beside each copy whose half is in it: lower-case letters, digits and
    /// hyphens.
    var place: String { get }

    /// Every entry kept for that account. An empty list means it was looked at and there are none: a place that can't
    /// be read now throws, never answers empty.
    func list(account: String) async throws -> [PersonalEntry]

    /// Keeps an entry under its id, beside the others. It never takes the place of one: the same id with the same text
    /// is done already, and with another text it throws. A half may be the only one there is.
    func add(_ entry: PersonalEntry, account: String) async throws

    /// Takes one entry away; none there is not an error.
    func remove(id: String, account: String) async throws
}

/// The iCloud Keychain: a synchronizable generic password for each half, which iCloud takes to the person's other
/// devices end to end encrypted, and brings to a new one.
///
/// Nothing says whether iCloud Keychain is on: when it is off the half stays on this device, and a new one needs the
/// recovery code, so offer it to everybody. On a new device the half can take a while to arrive.
///
/// It belongs to the app of one developer account. Transferred to another, the app can't read it after its first update,
/// nor the key this device keeps in the Keychain: have everybody save a recovery code before.
///
/// Deleting a synchronizable item deletes it on every device, so nothing here deletes one but `remove`. On macOS it is
/// the data protection keychain, which needs a signed app with an application identifier.
public struct ICloudKeychain: PersonalStore {
    public let place = "icloud-keychain"
    public let service: String
    /// A keychain access group shared with the app's extensions or its Mac version, or nil for the app's own.
    public let accessGroup: String?

    /// `service` defaults to the bundle identifier followed by `.direct-keys`: give the same one in every app that
    /// shares the access group.
    public init(service: String? = nil, accessGroup: String? = nil) {
        self.service = service ?? "\(Bundle.main.bundleIdentifier ?? "app").direct-keys"
        self.accessGroup = accessGroup
    }

    var query: [String: Any] {
        var query = Keychain.query(service: service, accessGroup: accessGroup)
        query[kSecAttrSynchronizable as String] = true
        return query
    }

    private static func name(_ id: String, _ account: String) -> String { "\(account)/\(id)" }

    public func list(account: String) async throws -> [PersonalEntry] {
        var request = query
        request[kSecMatchLimit as String] = kSecMatchLimitAll
        request[kSecReturnAttributes as String] = true
        request[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return [] }
        guard status == errSecSuccess, let items = result as? [[String: Any]] else { throw KeychainFailure(status: status) }
        return items.compactMap { item in
            guard let name = item[kSecAttrAccount as String] as? String, name.hasPrefix("\(account)/") else { return nil }
            let data = item[kSecValueData as String] as? Data ?? Data()
            return PersonalEntry(id: String(name.dropFirst(account.count + 1)), text: String(decoding: data, as: UTF8.self))
        }
    }

    public func add(_ entry: PersonalEntry, account: String) async throws {
        var item = query
        item[kSecAttrAccount as String] = Self.name(entry.id, account)
        item[kSecValueData as String] = Data(entry.text.utf8)
        // A synchronizable item can't be of this device only; after the first unlock, so a background start reads it.
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        let status = SecItemAdd(item as CFDictionary, nil)
        if status == errSecSuccess { return }
        guard status == errSecDuplicateItem, try await list(account: account).contains(entry) else { throw KeychainFailure(status: status) }
    }

    public func remove(id: String, account: String) async throws {
        var item = query
        item[kSecAttrAccount as String] = Self.name(id, account)
        let status = SecItemDelete(item as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainFailure(status: status) }
    }
}

/// A person's cloud in memory, shared by whatever devices are given it: for tests and previews.
public final class MemoryPersonalStore: PersonalStore, @unchecked Sendable {
    public let place: String
    private let lock = NSLock()
    private var kept: [String: [PersonalEntry]] = [:]

    public init(place: String = "memory") {
        self.place = place
    }

    struct Taken: Error {}

    /// Every entry of every account.
    public var entries: [PersonalEntry] { lock.withLock { kept.values.flatMap { $0 } } }

    public func removeAll() { lock.withLock { kept = [:] } }

    public func list(account: String) async throws -> [PersonalEntry] { lock.withLock { kept[account] ?? [] } }

    public func add(_ entry: PersonalEntry, account: String) async throws {
        try lock.withLock {
            if let there = kept[account]?.first(where: { $0.id == entry.id }) {
                guard there == entry else { throw Taken() }
                return
            }
            kept[account, default: []].append(entry)
        }
    }

    public func remove(id: String, account: String) async throws {
        lock.withLock { kept[account]?.removeAll { $0.id == id } }
    }
}

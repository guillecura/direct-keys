import CryptoKit
import XCTest
@testable import DirectKeys

/// The real server (test/serve.ts, run by Node 22.18 or later) on a port of this Mac, for the client's flows. Without
/// Node these tests are skipped: a server made up here would only prove the client agrees with itself.
final class NodeServer: @unchecked Sendable {
    static let shared = NodeServer()
    let url: URL?
    private let process = Process()
    private let input = Pipe()

    private init() {
        let output = Pipe()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["node", VectorTests.repository.appendingPathComponent("test/serve.ts").path]
        var environment = ProcessInfo.processInfo.environment
        environment["PATH"] = (environment["PATH"] ?? "") + ":/opt/homebrew/bin:/usr/local/bin"
        process.environment = environment
        process.standardInput = input
        process.standardOutput = output
        guard (try? process.run()) != nil else { url = nil; return }
        var line = Data()
        while !line.contains(10) {
            let more = output.fileHandleForReading.availableData
            if more.isEmpty { break }
            line += more
        }
        url = String(decoding: line, as: UTF8.self).split(separator: "\n").first.flatMap { URL(string: String($0)) }
    }

    /// `/test/…`: the server's clock, its events, an account deleted, an answer lost.
    @discardableResult
    func control(_ method: String, _ path: String) async throws -> Data {
        var request = URLRequest(url: URL(string: "/test/\(path)", relativeTo: url)!)
        request.httpMethod = method
        return try await URLSession.shared.data(for: request).0
    }
}

/// What stops a device: every operation from the `at`th on fails, as when a phone dies.
final class Power: @unchecked Sendable {
    struct Cut: Error {}
    private let lock = NSLock()
    private let at: Int
    private var count = 0
    init(cutAt at: Int = .max) { self.at = at }
    var used: Int { lock.withLock { count } }
    func use() throws {
        try lock.withLock {
            count += 1
            if count >= at { throw Cut() }
        }
    }
}

struct PoweredDevice: DeviceStore {
    let inner: MemoryDeviceStore
    let power: Power
    func read() throws -> Data? { try power.use(); return try inner.read() }
    func write(_ data: Data?) throws { try power.use(); try inner.write(data) }
}

struct PoweredCloud: PersonalStore {
    let inner: MemoryPersonalStore
    let power: Power
    var place: String { inner.place }
    func list(account: String) async throws -> [PersonalEntry] { try power.use(); return try await inner.list(account: account) }
    func add(_ entry: PersonalEntry, account: String) async throws { try power.use(); try await inner.add(entry, account: account) }
    func remove(id: String, account: String) async throws { try power.use(); try await inner.remove(id: id, account: account) }
}

final class ClientTests: XCTestCase {
    var server: NodeServer!
    var userId = ""

    override func setUp() async throws {
        server = NodeServer.shared
        try XCTSkipIf(server.url == nil, "Node 22.18 or later runs the server these tests talk to")
        userId = UUID().uuidString.lowercased()
    }

    func device(_ cloud: MemoryPersonalStore? = MemoryPersonalStore(), store: MemoryDeviceStore = MemoryDeviceStore(), user: String? = nil,
                signedInAt: String = "now", power: Power = Power()) -> DirectKeys {
        let session = "Bearer \(user ?? userId)|\(signedInAt)"
        return DirectKeys(url: server.url!, userId: userId, personal: cloud.map { PoweredCloud(inner: $0, power: power) },
                          device: PoweredDevice(inner: store, power: power)) {
            try power.use()
            return ["Authorization": session]
        }
    }

    func opened(_ result: Opened, _ line: UInt = #line) throws -> OpenKey {
        guard case .open(let open) = result else {
            XCTFail("not open: \(result)", line: line)
            throw XCTSkip("not open")
        }
        return open
    }

    /// `XCTAssertEqual` for a value that is waited for.
    func expect<T: Equatable>(_ value: @autoclosure () async throws -> T, _ expected: T, _ message: String = "", line: UInt = #line) async rethrows {
        let value = try await value()
        XCTAssertEqual(value, expected, message, line: line)
    }

    func reason(_ work: () async throws -> Void) async -> String? {
        do { try await work(); return nil } catch { return (error as? DirectKeysError)?.reason ?? "\(error)" }
    }

    func testTheFirstPhoneMakesTheKeyAndANewOneHasItByItself() async throws {
        let cloud = MemoryPersonalStore(place: "icloud-keychain")
        let store = MemoryDeviceStore()
        let phone = device(cloud, store: store)
        let first = try opened(try await phone.open())
        XCTAssertEqual(first.how, .created)
        XCTAssertEqual(first.personal, .kept)
        XCTAssertEqual(first.code, false)
        XCTAssertEqual(first.key.bytes.count, 32)

        let next = try opened(try await device(cloud).open())
        XCTAssertEqual(next.how, .restored)
        XCTAssertEqual(next.key.id, first.key.id)
        XCTAssertEqual(next.key.derive("documents"), first.key.derive("documents"))
        XCTAssertNotEqual(next.key.derive("documents"), next.key.derive("notes"))
        // The next start: it is here.
        try await expect(try opened(try await device(cloud, store: store).open()).how, .here)
        let status = try await phone.status()
        XCTAssertEqual(status.key?.copies.map(\.place), ["icloud-keychain"])
        XCTAssertNotNil(status.key?.copies.first?.releasedAt)
    }

    func testAnOldSessionIsAskedToSignInAgain() async throws {
        let cloud = MemoryPersonalStore()
        _ = try opened(try await device(cloud).open())
        let old = String(Int(Date().timeIntervalSince1970 * 1000) - 3_600_000)
        guard case .signIn = try await device(cloud, signedInAt: old).open() else { return XCTFail("half B was handed to an old session") }
    }

    func testTheRecoveryCodeOpensItWithTheCloudGone() async throws {
        let phone = device()
        let first = try opened(try await phone.open())
        let draft = phone.newCode()
        let other = device(MemoryPersonalStore())
        let early = await reason { _ = try await other.restore(code: draft.code) }
        XCTAssertEqual(early, "no_code", "shown isn't saved")
        try await phone.save(draft)
        guard case .locked(.noHalf, code: true, older: let older) = try await other.open() else { return XCTFail("not locked") }
        XCTAssertTrue(older.isEmpty)
        let back = try opened(try await other.restore(code: " " + draft.code.lowercased().replacingOccurrences(of: "-", with: " ")))
        XCTAssertEqual(back.how, .code)
        XCTAssertEqual(back.personal, .added)
        XCTAssertEqual(back.key.bytes, first.key.bytes)

        let second = phone.newCode()
        try await phone.save(second)
        let last = device(nil)
        let wrong = await reason { _ = try await last.restore(code: draft.code) }
        XCTAssertEqual(wrong, "code_wrong", "the one before stopped working")
        let typo = await reason { _ = try await last.restore(code: String(second.code.dropLast())) }
        XCTAssertEqual(typo, "code_incomplete")
        try await expect(try opened(try await last.restore(code: second.code)).key.bytes, first.key.bytes)
    }

    func testTheCloudClearedGetsAnotherHalfAndADamagedOrForgedOneIsLeftAlone() async throws {
        let cloud = MemoryPersonalStore()
        let phone = device(cloud)
        let first = try opened(try await phone.open())
        cloud.removeAll()
        try await expect(try opened(try await phone.open()).personal, .added)
        try await expect(try opened(try await device(cloud).open()).key.bytes, first.key.bytes)

        let account = Format.accountTag(namespace: "default", userId: userId)
        let real = try XCTUnwrap(cloud.entries.first.flatMap { Format.Half(entry: $0.text) })
        let forged = Format.Half(keyId: real.keyId, id: real.id, version: real.version, madeAt: real.madeAt, personal: Format.random(32)).entry
        for (text, why) in [(String(forged.prefix(50)), LockedReason.damagedHalf), (forged, .otherHalf)] {
            cloud.removeAll()
            try await cloud.add(PersonalEntry(id: real.id, text: text), account: account)
            guard case .locked(why, code: false, older: _) = try await device(cloud).open() else { return XCTFail("\(why)") }
            try await expect(try opened(try await phone.open()).personal, .added)
            XCTAssertTrue(cloud.entries.contains { $0.text == text }, "left as it was")
            try await expect(try opened(try await device(cloud).open()).key.bytes, first.key.bytes)
        }
    }

    func testRotatingChangesTheHalvesAndNotTheKey() async throws {
        let cloud = MemoryPersonalStore()
        let phone = device(cloud)
        let first = try opened(try await phone.open())
        let before = cloud.entries
        try await phone.rotate()
        let status = try await phone.status()
        XCTAssertEqual(status.key?.copies.map { $0.endsAt != nil }, [true, false])
        try await phone.rotate(now: true)
        XCTAssertEqual(cloud.entries.count, 1)
        let lagging = MemoryPersonalStore()
        for entry in before { try await lagging.add(entry, account: Format.accountTag(namespace: "default", userId: userId)) }
        guard case .locked(.otherHalf, _, _) = try await device(lagging).open() else { return XCTFail("an old half still opens it") }
        try await expect(try opened(try await device(cloud).open()).key.bytes, first.key.bytes)
    }

    func testStartingOverKeepsTheKeyGivenUpAndThePersonCanGoBack() async throws {
        let (phone, next) = (device(), device(MemoryPersonalStore()))
        let first = try opened(try await phone.open())
        guard case .locked = try await next.open() else { return XCTFail("not locked") }
        let second = try opened(try await next.startOver())
        XCTAssertNotEqual(second.key.id, first.key.id)
        guard case .locked(_, _, older: let older) = try await phone.open() else { return XCTFail("the phone didn't notice") }
        XCTAssertEqual(older.map(\.id), [first.key.id])
        let back = try opened(try await phone.startOver(with: older[0]))
        XCTAssertEqual(back.key.id, first.key.id)
        XCTAssertEqual(back.key.bytes, first.key.bytes)
        let givenUp = try await phone.status().givenUp.map(\.keyId)
        XCTAssertEqual(givenUp, [second.key.id])
    }

    func testTwoPhonesAtOnceMakeOneKey() async throws {
        let cloud = MemoryPersonalStore()
        let (a, b) = (device(cloud), device(cloud))
        async let x = a.open()
        async let y = b.open()
        let (first, second) = (try opened(try await x), try opened(try await y))
        XCTAssertEqual(first.key.bytes, second.key.bytes)
        XCTAssertEqual(Set([first.how, second.how]), [.created, .restored])
        // And the calls of one app wait for each other.
        async let one: Void = a.rotate()
        async let two: Void = a.rotate()
        async let three = a.open()
        _ = try await (one, two, three)
        try await expect(try opened(try await device(cloud).open()).key.bytes, first.key.bytes)
    }

    func testTheServerOutOfReachLeavesTheKeyInHand() async throws {
        let (cloud, store) = (MemoryPersonalStore(), MemoryDeviceStore())
        let phone = device(cloud, store: store)
        let first = try opened(try await phone.open())
        try await server.control("POST", "down?on=1")
        let here = try await phone.open()
        let new = try await device(cloud).open()
        try await server.control("POST", "down?on=0")
        let open = try opened(here)
        XCTAssertEqual(open.key.bytes, first.key.bytes)
        XCTAssertFalse(open.checked)
        XCTAssertNil(open.code)
        guard case .later(reason: "down", _, _) = new else { return XCTFail("\(new)") }
        let nobody = DirectKeys(url: URL(string: "http://127.0.0.1:1/keys")!, userId: userId, personal: cloud, device: store) { [:] }
        try await expect(try opened(try await nobody.open()).key.bytes, first.key.bytes)
    }

    func testAnotherPersonsSessionOrTheSameIdInUpperCaseStopsBeforeAnything() async throws {
        let cloud = MemoryPersonalStore()
        for user in [userId.uppercased(), UUID().uuidString.lowercased()] {
            let why = await reason { _ = try await self.device(cloud, user: user).open() }
            XCTAssertEqual(why, "other_user")
        }
        let nobody = await reason { _ = try await self.device(cloud, user: "").open() }
        XCTAssertEqual(nobody, "unauthorized")
        XCTAssertTrue(cloud.entries.isEmpty)
    }

    func testAnAppBringsItsOwnKey() async throws {
        let legacy = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
        let first = try opened(try await device().open(adopt: legacy))
        XCTAssertEqual(first.how, .adopted)
        XCTAssertEqual(first.key.bytes, legacy)
        let old = String(Int(Date().timeIntervalSince1970 * 1000) - 90 * 86_400_000)
        let second = try opened(try await device(MemoryPersonalStore(), signedInAt: old).open(adopt: legacy))
        XCTAssertEqual(second.how, .adopted)
        XCTAssertEqual(second.key.id, first.key.id)
        userId = UUID().uuidString.lowercased()
        guard case .empty = try await device().open(create: false) else { return XCTFail("made one all the same") }
    }

    func testASignOutAndADeletedAccount() async throws {
        let (cloud, store) = (MemoryPersonalStore(), MemoryDeviceStore())
        let bare = device(nil, store: store)
        _ = try opened(try await bare.open())
        let only = try await bare.forget()
        XCTAssertFalse(only, "it was the only one")
        let phone = device(cloud, store: store)
        try await expect(try opened(try await phone.open()).personal, .added)
        let gone = try await phone.forget()
        XCTAssertTrue(gone)
        XCTAssertNil(try store.read())
        try await expect(try opened(try await phone.open()).how, .restored)
        try await server.control("POST", "delete?user=\(userId)")
        let why = await reason { _ = try await phone.open() }
        XCTAssertEqual(why, "gone")
        try await phone.erase()
        XCTAssertTrue(cloud.entries.isEmpty)
        XCTAssertNil(try store.read())
    }

    /// The power cut at every operation of a first start and of a rotation: started again, the phone has the account's
    /// key, and a new one with the same cloud has the same.
    func testThePowerCutAnywhereLeavesOneKeyAndAWayBackToIt() async throws {
        for rotating in [false, true] {
            var at = 1
            while true {
                userId = UUID().uuidString.lowercased()
                let (cloud, store) = (MemoryPersonalStore(), MemoryDeviceStore())
                var before: Data?
                if rotating { before = try opened(try await device(cloud, store: store).open()).key.bytes }
                let power = Power(cutAt: at)
                let dying = device(cloud, store: store, power: power)
                if rotating { try? await dying.rotate() } else { _ = try? await dying.open() }
                let phone = try opened(try await device(cloud, store: store).open())
                if let before { XCTAssertEqual(phone.key.bytes, before, "cut at \(at)") }
                XCTAssertTrue([.kept, .added].contains(phone.personal), "cut at \(at)")
                try await expect(try opened(try await device(cloud).open()).key.bytes, phone.key.bytes, "cut at \(at)")
                if power.used < at { break }
                at += 1
            }
            XCTAssertGreaterThan(at, 6)
        }
    }

    func testAKeyPlantedWithThePersonsSessionGivesWayToTheAppsOwn() async throws {
        let planted = try opened(try await device(MemoryPersonalStore()).open())
        let legacy = Format.random(32)
        let phone = device(MemoryPersonalStore())
        guard case .locked = try await phone.open(adopt: legacy) else { return XCTFail("a planted key was taken for the app's") }
        let own = try opened(try await phone.startOver(with: RootKey(bytes: legacy)))
        XCTAssertEqual(own.how, .adopted)
        XCTAssertEqual(own.key.bytes, legacy)
        XCTAssertNotEqual(own.key.id, planted.key.id)
    }

    func testAnAnswerThatNeverComesIsFoundOutAtTheNextStart() async throws {
        let (cloud, store) = (MemoryPersonalStore(), MemoryDeviceStore())
        try await server.control("POST", "lose")
        guard case .later(reason: "offline", _, _) = try await device(cloud, store: store).open() else { return XCTFail("a key nobody confirmed was handed out") }
        let first = try opened(try await device(cloud, store: store).open())
        XCTAssertEqual(cloud.entries.count, 1)
        try await server.control("POST", "lose")
        try? await device(cloud, store: store).rotate()
        try await expect(try opened(try await device(cloud, store: store).open()).key.bytes, first.key.bytes)
        try await expect(try opened(try await device(cloud).open()).key.bytes, first.key.bytes)
        // A start over whose answer was lost: it happened, and the key it made is this device's.
        try await server.control("POST", "lose")
        guard case .later = try await device(cloud, store: store).startOver() else { return XCTFail("said it was done") }
        let second = try opened(try await device(cloud, store: store).open())
        XCTAssertNotEqual(second.key.id, first.key.id)
        XCTAssertEqual(second.older.map(\.id), [first.key.id])
        try await expect(try opened(try await device(cloud).open()).key.bytes, second.key.bytes)
    }

    func testTheKeychainsItemsAreOfEveryDeviceOrOfThisOneAlone() async throws {
        let cloud = ICloudKeychain(service: "com.example.app.direct-keys", accessGroup: "TEAM.shared")
        XCTAssertEqual(cloud.query[kSecAttrSynchronizable as String] as? Bool, true)
        XCTAssertEqual(cloud.query[kSecAttrAccessGroup as String] as? String, "TEAM.shared")
        XCTAssertNil(KeychainDeviceStore(service: "s", account: "a").query[kSecAttrSynchronizable as String])
        // A test runner isn't signed with an application identifier, so the Keychain refuses it: said, never an empty list.
        do {
            let found = try await ICloudKeychain(service: "direct-keys.tests").list(account: "nobody")
            XCTAssertTrue(found.isEmpty)
        } catch {
            XCTAssertTrue(error is KeychainFailure)
            let open = try opened(try await DirectKeys(url: server.url!, userId: userId, personal: ICloudKeychain(service: "direct-keys.tests"), device: MemoryDeviceStore()) { [userId] in ["Authorization": "Bearer \(userId)|now"] }.open())
            XCTAssertEqual(open.personal, .failed)
        }
    }
}

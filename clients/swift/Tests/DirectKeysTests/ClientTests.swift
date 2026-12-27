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

/// A cloud that says no to whoever asks what it has.
struct RefusingCloud: PersonalStore {
    struct No: Error {}
    let inner: MemoryPersonalStore
    var place: String { inner.place }
    func list(account: String) async throws -> [PersonalEntry] { throw No() }
    func add(_ entry: PersonalEntry, account: String) async throws { try await inner.add(entry, account: account) }
    func remove(id: String, account: String) async throws { try await inner.remove(id: id, account: account) }
}

/// A way a phone may find things, for a person of its own: their keys by name, the text and the halves the TypeScript client
/// has there, and what it says and leaves from there (test/ways.ts).
private struct Way: Decodable {
    struct Entry: Decodable { let id, text: String }
    let account: Int
    let cloud, has, uses, came, seen, paper, call, brings: String
    let code, create, fresh: Bool
    let userId: String
    let keys: [String: String]
    let text: String?
    let entries: [Entry]
    let said, left: String
}

/// `open()`, and all it ends up saying: with the key on the device, what the server and the cloud say once it was handed
/// over.
private func full(_ keys: DirectKeys, create: Bool = true, adopt: Data? = nil) async throws -> Opened {
    let first = try await keys.open(create: create, adopt: adopt)
    return try await first.check?.value ?? first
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

    func locked(_ result: Opened, _ line: UInt = #line) throws -> LockedKey {
        guard case .locked(let locked) = result else {
            XCTFail("not locked: \(result)", line: line)
            throw XCTSkip("not locked")
        }
        return locked
    }

    /// A person's record kept under a name, and put back: the database of another day.
    func keep(_ name: String) async throws { try await server.control("POST", "keep?user=\(userId)&as=\(name)") }
    func put(_ name: String) async throws { try await server.control("POST", "put?user=\(userId)&as=\(name)") }

    /// The server's clock, moved on that much: the same one for every test of this run.
    @discardableResult
    func clock(on ms: Int = 0) async throws -> Int {
        let answer = try JSONSerialization.jsonObject(with: try await server.control("POST", "advance?ms=\(ms)")) as? [String: Any]
        return try XCTUnwrap(answer?["now"] as? Int)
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
        let first = try opened(try await full(phone))
        XCTAssertEqual(first.how, .created)
        XCTAssertEqual(first.personal, .kept)
        XCTAssertEqual(first.code, false)
        XCTAssertEqual(first.key.bytes.count, 32)

        let next = try opened(try await full(device(cloud)))
        XCTAssertEqual(next.how, .restored)
        XCTAssertEqual(next.key.id, first.key.id)
        XCTAssertEqual(next.key.derive("documents"), first.key.derive("documents"))
        XCTAssertNotEqual(next.key.derive("documents"), next.key.derive("notes"))
        // The next start: it is here, at once, and what the server says comes after.
        let at = try opened(try await device(cloud, store: store).open(create: false))
        XCTAssertEqual(at.how, .here)
        XCTAssertFalse(at.checked)
        XCTAssertEqual(at.code, false, "what this phone last heard")
        let after = try opened(try await XCTUnwrap(at.check).value)
        XCTAssertTrue(after.checked)
        XCTAssertNil(after.check)
        let status = try await phone.status()
        XCTAssertEqual(status.key?.copies.map(\.place), ["icloud-keychain"])
        XCTAssertNotNil(status.key?.copies.first?.releasedAt)
    }

    func testAnOldSessionIsAskedToSignInAgain() async throws {
        let cloud = MemoryPersonalStore()
        _ = try opened(try await full(device(cloud)))
        let old = String(Int(Date().timeIntervalSince1970 * 1000) - 3_600_000)
        guard case .signIn = try await full(device(cloud, signedInAt: old)) else { return XCTFail("half B was handed to an old session") }
    }

    func testTheRecoveryCodeOpensItWithTheCloudGone() async throws {
        let phone = device()
        let first = try opened(try await full(phone))
        let draft = phone.newCode()
        let other = device(MemoryPersonalStore())
        let early = await reason { _ = try await other.restore(code: draft.code) }
        XCTAssertEqual(early, "no_code", "shown isn't saved")
        try await phone.save(draft)
        let before = try locked(try await full(other))
        XCTAssertEqual(before.why, .noHalf)
        XCTAssertTrue(before.code)
        XCTAssertTrue(before.older.isEmpty)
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
        let first = try opened(try await full(phone))
        cloud.removeAll()
        try await expect(try opened(try await full(phone)).personal, .added)
        try await expect(try opened(try await full(device(cloud))).key.bytes, first.key.bytes)

        let account = Format.accountTag(namespace: "default", userId: userId)
        let real = try XCTUnwrap(cloud.entries.first.flatMap { Format.Half(entry: $0.text) })
        let forged = Format.Half(keyId: real.keyId, id: real.id, version: real.version, madeAt: real.madeAt, personal: Format.random(32)).entry
        for (text, why) in [(String(forged.prefix(50)), LockedReason.damagedHalf), (forged, .otherHalf)] {
            cloud.removeAll()
            try await cloud.add(PersonalEntry(id: real.id, text: text), account: account)
            try await expect(try locked(try await full(device(cloud))).why, why)
            try await expect(try opened(try await full(phone)).personal, .added)
            XCTAssertTrue(cloud.entries.contains { $0.text == text }, "left as it was")
            try await expect(try opened(try await full(device(cloud))).key.bytes, first.key.bytes)
        }
    }

    func testRotatingChangesTheHalvesAndNotTheKey() async throws {
        let cloud = MemoryPersonalStore()
        let phone = device(cloud)
        let first = try opened(try await full(phone))
        let before = cloud.entries
        try await phone.rotate()
        let status = try await phone.status()
        XCTAssertEqual(status.key?.copies.map { $0.endsAt != nil }, [true, false])
        let unsaid = await reason { try await phone.rotate(now: true) }
        XCTAssertEqual(unsaid, "no_code", "the new half may not have left the phone, and there is no other way back")
        try await phone.rotate(now: true, withoutCode: true)
        XCTAssertEqual(cloud.entries.count, 3, "what is left of those that were destroyed stays a month")
        let lagging = MemoryPersonalStore()
        for entry in before { try await lagging.add(entry, account: Format.accountTag(namespace: "default", userId: userId)) }
        try await expect(try locked(try await full(device(lagging))).why, .otherHalf, "an old half opens nothing")
        try await expect(try opened(try await full(device(cloud))).key.bytes, first.key.bytes)
        try await clock(on: 30 * 86_400_000)
        try await expect(try opened(try await full(phone)).key.bytes, first.key.bytes)
        XCTAssertEqual(cloud.entries.count, 1)
    }

    func testStartingOverKeepsTheKeyGivenUpAndThePersonCanGoBack() async throws {
        let cloud = MemoryPersonalStore()
        let (phone, next) = (device(cloud), device(MemoryPersonalStore()))
        let first = try opened(try await full(phone))
        _ = try locked(try await full(next))
        let second = try opened(try await next.startOver())
        XCTAssertEqual(second.how, .created)
        XCTAssertNotEqual(second.key.id, first.key.id)
        // Said to whoever doesn't have it, too: until when it can be brought back.
        XCTAssertEqual(second.older.map(\.id), [first.key.id])
        XCTAssertNil(second.older[0].key)
        XCTAssertNotNil(second.older[0].until)
        let out = try locked(try await full(phone))
        XCTAssertEqual(out.why, .givenUp)
        XCTAssertEqual(out.older.map(\.id), [first.key.id])
        XCTAssertTrue(out.older[0].half)
        let back = try opened(try await phone.takeBack(try XCTUnwrap(out.older[0].key)))
        XCTAssertEqual(back.how, .here)
        XCTAssertEqual(back.key.id, first.key.id)
        XCTAssertEqual(back.key.bytes, first.key.bytes)
        XCTAssertEqual(back.older.map(\.id), [second.key.id])
        try await expect(try opened(try await full(device(cloud))).key.bytes, first.key.bytes)
    }

    func testAThiefStartedOverAndThePersonsHalfAndCodeStillOpenTheirKey() async throws {
        let cloud = MemoryPersonalStore()
        let lost = device(cloud)
        let first = try opened(try await full(lost))
        let paper = lost.newCode()
        try await lost.save(paper)
        _ = try opened(try await device(MemoryPersonalStore()).startOver())
        let next = device(cloud)
        let out = try locked(try await full(next))
        XCTAssertEqual(out.why, .givenUp)
        XCTAssertTrue(out.code, "it opens the key that was given up")
        XCTAssertEqual([out.older[0].half, out.older[0].code], [true, true])
        // An old session is asked to sign in, not told that something failed.
        let old = String(Int(Date().timeIntervalSince1970 * 1000) - 3_600_000)
        guard case .signIn = try await device(cloud, signedInAt: old).openOlder() else { return XCTFail("an old session") }
        let older = try locked(try await next.openOlder())
        XCTAssertEqual(older.older[0].key?.bytes, first.key.bytes)
        let byCode = try locked(try await device(nil).restore(code: paper.code))
        XCTAssertEqual(byCode.why, .noStore)
        XCTAssertEqual(byCode.older[0].key?.bytes, first.key.bytes)
        try await expect(try opened(try await next.takeBack(try XCTUnwrap(older.older[0].key))).key.bytes, first.key.bytes)
    }

    func testTheAccountsKeyAmongTheOlderOnesIsUsedNotAskedFor() async throws {
        // Two phones with no cloud; somebody starts over, and one of them takes the key back.
        let (one, two) = (device(nil), device(nil))
        let first = try opened(try await full(one))
        let code = one.newCode()
        try await one.save(code)
        _ = try await two.restore(code: code.code)
        _ = try await device().startOver()
        let out = try locked(try await full(one))
        _ = try locked(try await full(two))
        _ = try await one.takeBack(try XCTUnwrap(out.older[0].key))
        let back = try opened(try await full(two))
        XCTAssertEqual(back.how, .here)
        XCTAssertTrue(back.checked)
        XCTAssertEqual(back.key.bytes, first.key.bytes)
    }

    func testTwoPhonesAtOnceMakeOneKey() async throws {
        let cloud = MemoryPersonalStore()
        let (a, b) = (device(cloud), device(cloud))
        // One may find the other's half before the server has the rest: it waits, and makes none beside it.
        let waited: @Sendable (DirectKeys) async throws -> Opened = { phone in
            for _ in 1...50 {
                let result = try await full(phone)
                guard case .later(reason: "under_way", _, _) = result else { return result }
                try await Task.sleep(nanoseconds: 20_000_000)
            }
            return try await full(phone)
        }
        async let x = waited(a)
        async let y = waited(b)
        let (first, second) = (try opened(try await x), try opened(try await y))
        XCTAssertEqual(first.key.bytes, second.key.bytes)
        XCTAssertEqual(Set([first.how, second.how]), [.created, .restored])
        // And the calls of one app wait for each other.
        async let one: Void = a.rotate()
        async let two: Void = a.rotate()
        async let three = full(a)
        _ = try await (one, two, three)
        try await expect(try opened(try await full(device(cloud))).key.bytes, first.key.bytes)
    }

    func testTwoOfTheseForOneAccountWaitForEachOther() async throws {
        let store = MemoryDeviceStore()
        let make = { [server, userId] (store: MemoryDeviceStore) in
            DirectKeys(url: server!.url!, userId: userId, personal: nil, device: store) { ["Authorization": "Bearer \(userId)|now"] }
        }
        let (one, two) = (make(store), make(store))
        let first = try opened(try await full(one)).key
        // Something new to write down: another phone saved a code. The answer that says so takes its time to reach the
        // first, and the person starts over in the second meanwhile (a screen made again).
        let other = make(MemoryDeviceStore())
        _ = try await full(other, create: false, adopt: first.bytes)
        try await other.save(other.newCode())
        try await server.control("POST", "hold?user=\(userId)")
        let here = try opened(try await one.open(create: false))
        let check = try XCTUnwrap(here.check)
        try await server.control("POST", "held")
        async let over = two.startOver()
        try await Task.sleep(nanoseconds: 100_000_000)
        try await server.control("POST", "free")
        _ = try await check.value
        let second = try opened(try await over).key
        let after = try opened(try await full(two))
        XCTAssertEqual(after.key.bytes, second.bytes)
        XCTAssertEqual(after.older.compactMap { $0.key?.bytes }, [first.bytes])

        let keychain = { (account: String) in Turns.of(KeychainDeviceStore(service: "s", account: account)) }
        let ana = keychain("ana")
        XCTAssertTrue(ana === keychain("ana"))
        XCTAssertFalse(ana === keychain("leo"))
    }

    func testTheServerOutOfReachOrASessionThatEndedLeavesTheKeyInHand() async throws {
        let (cloud, store) = (MemoryPersonalStore(), MemoryDeviceStore())
        let phone = device(cloud, store: store)
        let first = try opened(try await full(phone))
        try await server.control("POST", "down?on=1")
        let here = try await full(phone)
        let new = try await full(device(cloud))
        try await server.control("POST", "down?on=0")
        let open = try opened(here)
        XCTAssertEqual(open.key.bytes, first.key.bytes)
        XCTAssertFalse(open.checked)
        XCTAssertEqual(open.problem, "down")
        XCTAssertEqual(open.personal, .unknown)
        guard case .later(reason: "down", _, _) = new else { return XCTFail("\(new)") }
        let nobody = DirectKeys(url: URL(string: "http://127.0.0.1:1/keys")!, userId: userId, personal: cloud, device: store) { [:] }
        try await expect(try opened(try await full(nobody)).key.bytes, first.key.bytes)
        let ended = try opened(try await full(device(cloud, store: store, user: "")))
        XCTAssertEqual(ended.key.bytes, first.key.bytes)
        XCTAssertEqual(ended.problem, "unauthorized")
        guard case .signIn = try await full(device(cloud, user: "")) else { return XCTFail("nobody's session") }
    }

    func testAKeyOnThePhoneWaitsForNobody() async throws {
        let (cloud, store) = (MemoryPersonalStore(), MemoryDeviceStore())
        let first = try opened(try await full(device(cloud, store: store)))
        let started = Date()
        // A session that hangs while it renews itself, as on a network that swallows everything.
        let mute = DirectKeys(url: server.url!, userId: userId, personal: cloud, device: store) { try await Task.sleep(nanoseconds: 60_000_000_000); return [:] }
        for _ in 1...2 { try await expect(try opened(try await mute.open(create: false)).key.bytes, first.key.bytes) }
        // A cloud that never answers: the server is heard, and then it says what hangs. Nothing else waits for it.
        let hung = DirectKeys(url: server.url!, userId: userId, personal: HangingCloud(), device: MemoryDeviceStore(try store.read()), patience: 0.05) { [userId] in ["Authorization": "Bearer \(userId)|now"] }
        let at = try opened(try await hung.open(create: false))
        XCTAssertEqual(at.key.bytes, first.key.bytes)
        let after = try opened(try await XCTUnwrap(at.check).value)
        XCTAssertTrue(after.checked)
        XCTAssertEqual(after.personal, .failed)
        XCTAssertEqual(after.personalProblem as? PersonalStoreProblem, .timeout)
        try await expect(try await hung.status().userId, userId)
        let new = DirectKeys(url: server.url!, userId: userId, personal: HangingCloud(), device: MemoryDeviceStore(), patience: 0.05) { [userId] in ["Authorization": "Bearer \(userId)|now"] }
        let out = try locked(try await full(new))
        XCTAssertEqual(out.why, .noStore)
        XCTAssertEqual(out.personalProblem as? PersonalStoreProblem, .timeout)
        XCTAssertLessThan(Date().timeIntervalSince(started), 5)
    }

    func testAnotherPersonsSessionOrTheSameIdInUpperCaseStopsBeforeAnything() async throws {
        let cloud = MemoryPersonalStore()
        for user in [userId.uppercased(), UUID().uuidString.lowercased()] {
            let why = await reason { _ = try await full(self.device(cloud, user: user)) }
            XCTAssertEqual(why, "other_user")
        }
        XCTAssertTrue(cloud.entries.isEmpty)
    }

    func testAnAppBringsItsOwnKeyAndHasItBackWhenTheAccountHasAnother() async throws {
        let legacy = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
        let cloud = MemoryPersonalStore()
        let phone = device(cloud)
        let first = try opened(try await full(phone, adopt: legacy))
        XCTAssertEqual(first.how, .adopted)
        XCTAssertEqual(first.key.bytes, legacy)
        let old = String(Int(Date().timeIntervalSince1970 * 1000) - 90 * 86_400_000)
        let second = try opened(try await full(device(MemoryPersonalStore(), signedInAt: old), adopt: legacy))
        XCTAssertEqual(second.how, .adopted)
        XCTAssertEqual(second.key.id, first.key.id)
        // A phone that brings another: the account's is the account's, and its own stays among the older ones.
        let its = Format.random(32)
        let third = try opened(try await full(device(cloud), adopt: its))
        XCTAssertEqual(third.key.bytes, legacy)
        XCTAssertEqual(third.older.compactMap { $0.key?.bytes }, [its])
        // Somebody starts over: the app gives its own bytes back that very day, and they are the account's again.
        _ = try await device(MemoryPersonalStore()).startOver()
        _ = try locked(try await full(phone, adopt: legacy))
        let back = try opened(try await phone.takeBack(RootKey(bytes: legacy)))
        XCTAssertEqual(back.key.bytes, legacy)
        XCTAssertEqual(back.key.id, first.key.id)
        // A phone that has the key from before, when the app brings the account's.
        let late = MemoryDeviceStore()
        _ = try opened(try await full(device(cloud, store: late)))
        _ = try await device(MemoryPersonalStore()).takeBack(RootKey(bytes: its))
        let now = try opened(try await full(device(nil, store: late), create: false, adopt: its))
        XCTAssertEqual(now.how, .adopted)
        XCTAssertEqual(now.key.bytes, its)
        XCTAssertTrue(now.older.contains { $0.key?.bytes == legacy })
        userId = UUID().uuidString.lowercased()
        guard case .empty = try await full(device(), create: false) else { return XCTFail("made one all the same") }
    }

    func testAKeyPlantedWithThePersonsSessionGivesWayToTheAppsOwn() async throws {
        let planted = try opened(try await full(device(MemoryPersonalStore())))
        let legacy = Format.random(32)
        let phone = device(MemoryPersonalStore())
        let out = try locked(try await full(phone, adopt: legacy))
        XCTAssertEqual(out.older.compactMap { $0.key?.bytes }, [legacy])
        let own = try opened(try await phone.takeBack(RootKey(bytes: legacy)))
        XCTAssertEqual(own.key.bytes, legacy)
        XCTAssertNotEqual(own.key.id, planted.key.id)
    }

    func testAnAddressThatMovedIsNotFollowed() async throws {
        try await server.control("POST", "move?on=1")
        let moved = try await full(device())
        try await server.control("POST", "move?on=0")
        guard case .later(reason: "http_308", _, _) = moved else { return XCTFail("\(moved)") }
    }

    func testASignOutAndADeletedAccount() async throws {
        let (cloud, store) = (MemoryPersonalStore(), MemoryDeviceStore())
        // One session all along, from before the deletion: "now" would sign in again at each request.
        let signedIn = String(try await clock())
        let bare = device(nil, store: store, signedInAt: signedIn)
        let first = try opened(try await full(bare))
        try await expect(try await bare.forget(), .kept(last: [first.key.id]), "it was the only one")
        let phone = device(cloud, store: store, signedInAt: signedIn)
        try await expect(try opened(try await full(phone)).personal, .added)
        try await expect(try await phone.forget(), .done)
        XCTAssertNil(try store.read())
        try await expect(try opened(try await full(phone)).how, .restored)
        for confirmed in [true, false] {
            let live = await reason { try await phone.erase(confirmed: confirmed) }
            XCTAssertEqual(live, "not_deleted", "the server still has the account's key")
        }
        // "Delete my account" didn't go through because the session had ended: that isn't a deletion.
        let ended = device(cloud, store: store, user: "")
        let nobody = await reason { try await ended.erase(confirmed: false) }
        XCTAssertEqual(nobody, "unauthorized")
        try await expect(try opened(try await full(phone)).key.bytes, first.key.bytes)
        XCTAssertEqual(cloud.entries.count, 1)
        let other = MemoryDeviceStore(try store.read())
        try await server.control("POST", "delete?user=\(userId)")
        let why = await reason { _ = try await full(phone) }
        XCTAssertEqual(why, "gone")
        try await phone.erase(confirmed: false)
        XCTAssertTrue(cloud.entries.isEmpty)
        XCTAssertNil(try store.read())
        // The session went with the account: only the app has heard that it is deleted.
        try await device(cloud, store: other, user: "").erase(confirmed: true)
        XCTAssertNil(try other.read())
        // Signed up again with the same id: another account, at once.
        try await expect(try opened(try await full(device(cloud, store: store))).how, .created)
    }

    func testASignOutLeavesAKeyThatNobodyElseHasForLong() async throws {
        let phone = device()
        let first = try opened(try await full(phone))
        _ = try await phone.startOver()
        try await expect(try await phone.forget(), .kept(last: [first.key.id]), "the server gives it back for a month, and then nobody")
        try await expect(try await phone.forget(evenIfLast: true), .done)
    }

    func testAServerPutBackFromABackup() async throws {
        let (cloud, store) = (MemoryPersonalStore(), MemoryDeviceStore())
        let phone = device(cloud, store: store)
        let first = try opened(try await full(phone))
        let one = phone.newCode()
        try await phone.save(one)
        // From before the last recovery code: the paper the person has isn't the one that opens it.
        try await keep("one")
        let two = phone.newCode()
        try await phone.save(two)
        try await put("one")
        let old = try opened(try await full(phone))
        XCTAssertEqual(old.problem, "behind")
        XCTAssertTrue(old.checked)
        XCTAssertEqual(old.code, false)
        // Nor does changing its halves make the old code good.
        try await phone.rotate()
        try await expect(try opened(try await full(phone)).code, false)
        try await phone.save(phone.newCode())
        let mended = try opened(try await full(phone))
        XCTAssertEqual(mended.problem, "behind", "it isn't the server this phone knew, for all that")
        XCTAssertEqual(mended.code, true)
        // It is there to stay: after a week it is taken for good.
        try await clock(on: 7 * 86_400_000)
        try await expect(try opened(try await full(phone)).problem, nil)
        // From before a start over: the key in use stays in use, and nothing is cleared out of the cloud.
        try await keep("before")
        let second = try opened(try await phone.startOver())
        try await keep("after")
        try await put("before")
        let halves = cloud.entries.count
        for _ in 1...2 {
            let here = try opened(try await full(phone))
            XCTAssertEqual(here.key.id, second.key.id)
            XCTAssertFalse(here.checked)
            XCTAssertEqual(here.problem, "behind")
            XCTAssertNil(here.code)
        }
        XCTAssertEqual(cloud.entries.count, halves)
        try await put("after")
        try await expect(try opened(try await full(phone)).checked, true)
        try await put("before")
        let back = try opened(try await phone.takeBack(second.key))
        XCTAssertTrue(back.checked)
        XCTAssertEqual(back.problem, "behind")
        XCTAssertEqual(back.older.map(\.id), [first.key.id])
        try await expect(try opened(try await full(device(cloud))).key.id, second.key.id)
    }

    func testWhatIsDoneOnTheWrongDatabaseGoesWithIt() async throws {
        // Somebody with no cloud: the paper is all there is. Yesterday's data for an hour, and the app offers a code.
        let phone = device(nil)
        let first = try opened(try await full(phone))
        try await phone.save(phone.newCode())
        try await keep("old")
        for _ in 1...2 {
            try await clock(on: 1)
            try await phone.save(phone.newCode())
        }
        try await keep("right")
        try await put("old")
        try await expect(try opened(try await full(phone)).code, false)
        try await clock(on: 1)
        let paper = phone.newCode()
        try await phone.save(paper)
        try await expect(try opened(try await full(phone)).code, true)
        try await expect(try await phone.forget(), .kept(last: [first.key.id]), "it goes with this server, if the other one comes back")
        try await put("right")
        let after = try opened(try await full(phone))
        XCTAssertNil(after.problem)
        XCTAssertEqual(after.code, false)
        let typed = await reason { _ = try await device(nil).restore(code: paper.code) }
        XCTAssertEqual(typed, "code_wrong")
        try await expect(try await phone.forget(), .kept(last: [first.key.id]))
        try await phone.save(phone.newCode())
        try await expect(try await phone.forget(), .done)

        // A start over in that hour, and others who go on changing things there, as many as there were or more.
        userId = UUID().uuidString.lowercased()
        let (mine, other) = (device(), device())
        _ = try await full(mine)
        let code = mine.newCode()
        try await mine.save(code)
        _ = try await other.restore(code: code.code)
        try await keep("old")
        try await clock(on: 1)
        let second = try opened(try await mine.startOver())
        try await keep("right")
        try await put("old")
        for _ in 1...3 {
            try await other.rotate()
            let here = try opened(try await full(mine))
            XCTAssertEqual(here.key.id, second.key.id)
            XCTAssertFalse(here.checked)
            XCTAssertEqual(here.problem, "behind")
        }
        let third = try opened(try await other.startOver())
        try await put("right")
        try await expect(try opened(try await full(mine)).problem, nil)
        let theirs = try opened(try await full(other))
        XCTAssertEqual(theirs.key.id, third.key.id, "the key in use there since")
        XCTAssertFalse(theirs.checked)
        XCTAssertEqual(theirs.problem, "behind")

        // A rotation, now, and then the data of an hour before: what was left of the old pair opens the key.
        userId = UUID().uuidString.lowercased()
        let cloud = MemoryPersonalStore()
        let last = device(cloud)
        let its = try opened(try await full(last))
        try await last.save(last.newCode())
        try await keep("before")
        try await last.rotate(everywhere: true, now: true)
        try await keep("after")
        try await put("before")
        try await expect(try opened(try await full(device(cloud))).key.bytes, its.key.bytes)
        try await put("after")
        XCTAssertEqual(cloud.entries.count, 2)
        try await clock(on: 30 * 86_400_000)
        try await expect(try opened(try await full(last)).key.bytes, its.key.bytes)
        XCTAssertEqual(cloud.entries.count, 1, "and a month later it goes")
    }

    /// What a cloud has reaches another phone's.
    private func arrives(_ from: MemoryPersonalStore, _ to: MemoryPersonalStore) async throws {
        for entry in from.entries { try await to.add(entry, account: Format.accountTag(namespace: "default", userId: userId)) }
    }

    func testAPhoneSetUpWhileTheServerHasNoDataGoesOnToTheAccountsKey() async throws {
        for how in ["open", "start over", "adopt"] {
            userId = UUID().uuidString.lowercased()
            try await keep("nothing")
            let (cloud, old) = (MemoryPersonalStore(), MemoryDeviceStore())
            let phone = device(cloud, store: old)
            let first = try opened(try await full(phone))
            let paper = phone.newCode()
            try await phone.save(paper)
            try await clock(on: 40 * 86_400_000)
            try await keep("right")
            try await put("nothing")
            try await clock(on: 60_000)
            // This phone's cloud hasn't brought the half yet, and nor has the app its data: it says that the account has none.
            let (theirs, store) = (MemoryPersonalStore(), MemoryDeviceStore())
            let next = device(theirs, store: store)
            let made = try opened(how == "start over" ? try await next.startOver() : try await full(next, adopt: how == "adopt" ? Format.random(32) : nil))
            // The one that always had the good key is opened in that hour, and hears of the other.
            try await arrives(theirs, cloud)
            try await expect(try opened(try await full(phone)).key.id, made.key.id)
            try await put("right")
            try await clock(on: 50 * 60_000)
            // With the paper alone it asks for it; with the half it opens by itself.
            let bare = device(nil, store: MemoryDeviceStore(try store.read()))
            try await expect(try locked(try await full(bare)).code, true, how)
            try await arrives(cloud, theirs)
            for r in [try opened(try await bare.restore(code: paper.code)), try opened(try await full(next)), try opened(try await full(phone))] {
                XCTAssertEqual(r.key.id, first.key.id, how)
                XCTAssertTrue(r.checked)
                XCTAssertEqual(r.older.map { $0.key?.bytes }, [made.key.bytes], "what was sealed in that hour still opens")
            }
            try await expect(try opened(try await full(phone)).problem, nil, "the server it knew")
            try await expect(try await next.status().givenUp.count, 0, "nothing was given up for it")
            try await expect(try await phone.forget(), .kept(last: [made.key.id]))
        }
    }

    func testAStartOverOnABackupLeavesTheServersOwnKeySaid() async throws {
        let (cloud, theirs) = (MemoryPersonalStore(), MemoryPersonalStore())
        let before = device(cloud)
        let first = try opened(try await full(before))
        try await keep("old")
        try await clock(on: 86_400_000)
        try await before.save(before.newCode())
        try await keep("right")
        try await put("old")
        let next = device(theirs)
        try await expect(try locked(try await full(next)).why, .noHalf)
        let second = try opened(try await next.startOver())
        try await put("right")
        try await clock(on: 50 * 60_000)
        try await arrives(cloud, theirs)
        let r = try opened(try await full(next))
        XCTAssertEqual(r.key.id, second.key.id, "it was asked for on this phone")
        XCTAssertFalse(r.checked)
        XCTAssertEqual(r.problem, "behind")
        XCTAssertEqual(r.older.map(\.id), [first.key.id])
        let its = try XCTUnwrap(r.older.first)
        XCTAssertNil(its.key, "before anybody gives it up")
        XCTAssertNil(its.until)
        XCTAssertTrue(its.half && its.code)
        let here = try await next.openOlder().older.first?.key
        let back = try opened(try await next.takeBack(try XCTUnwrap(here)))
        XCTAssertEqual(back.key.bytes, first.key.bytes)
        XCTAssertTrue(back.checked)
        XCTAssertEqual(back.older.map { $0.key?.bytes }, [second.key.bytes])
        try await expect(try await next.status().givenUp.count, 0)
    }

    func testASignOutCountsOnNothingThatTheServerItKnewDidntHave() async throws {
        // The other data twice, or two servers that take turns.
        let phone = device(nil)
        let first = try opened(try await full(phone))
        try await phone.save(phone.newCode())
        try await keep("other")
        try await clock(on: 1)
        try await phone.save(phone.newCode())
        try await keep("right")
        try await put("other")
        try await expect(try opened(try await full(phone)).problem, "behind")
        try await clock(on: 1)
        let paper = phone.newCode()
        try await phone.save(paper)
        try await keep("other")
        try await put("right")
        try await clock(on: 60_000)
        try await expect(try opened(try await full(phone)).code, false, "the paper is of the other one")
        try await put("other")
        try await clock(on: 60_000)
        try await expect(try opened(try await full(phone)).problem, "behind")
        try await expect(try await phone.forget(), .kept(last: [first.key.id]))
        try await put("right")
        let typed = await reason { _ = try await device(nil).restore(code: paper.code) }
        XCTAssertEqual(typed, "code_wrong", "nothing else would have brought it back")
    }

    func testAKeyThatItsServerDestroyedIsntOneItNeverHad() async throws {
        let (cloud, theirs) = (MemoryPersonalStore(), MemoryPersonalStore())
        let (phone, other) = (device(cloud), device(theirs))
        let first = try opened(try await full(phone))
        let code = phone.newCode()
        try await phone.save(code)
        _ = try await other.restore(code: code.code)
        // The server's clock is a day ahead when this phone last looks, and right again when the other one starts over.
        try await clock(on: 86_400_000)
        try await phone.rotate()
        try await clock(on: -86_400_000 + 3_600_000)
        let second = try opened(try await other.startOver())
        try await clock(on: 33 * 86_400_000)
        try await arrives(theirs, cloud)
        try await expect(try await phone.status().endedKeys, [first.key.id])
        let r = try opened(try await full(phone))
        XCTAssertEqual(r.key.bytes, second.key.bytes)
        XCTAssertTrue(r.checked)
        XCTAssertNil(r.problem)
        XCTAssertEqual(r.older.map { $0.key?.bytes }, [first.key.bytes])
    }

    func testACodeWhoseSavingWasNeverAnsweredIsOnNobodysPaper() async throws {
        let phone = device(nil)
        let first = try opened(try await full(phone))
        try await phone.save(phone.newCode())
        try await clock(on: 1)
        let lost = phone.newCode()
        try await server.control("POST", "lose")
        let said = await reason { try await phone.save(lost) }
        XCTAssertEqual(said, "offline", "the app says that it couldn't, and the person throws it away")
        try await expect(try await phone.status().key?.version, 3, "but it got there")
        try await expect(try opened(try await full(phone)).code, false)
        try await expect(try await phone.forget(), .kept(last: [first.key.id]))
        // Nor after many more that didn't get there.
        for _ in 1...20 {
            try await server.control("POST", "late")
            let said = await reason { try await phone.save(phone.newCode()) }
            XCTAssertEqual(said, "offline")
        }
        try await expect(try opened(try await full(phone)).code, false)
        try await phone.save(lost)
        try await expect(try opened(try await full(phone)).code, true)
        try await expect(try opened(try await device(nil).restore(code: lost.code)).key.bytes, first.key.bytes)
    }

    func testAHalfGoesOnlyWhenItsServerSaysThatItDestroyedItsCopy() async throws {
        let cloud = MemoryPersonalStore()
        let phone = device(cloud)
        let first = try opened(try await full(phone))
        try await keep("old")
        try await phone.rotate()
        try await keep("right")
        // A backup in its place for weeks, and the person goes on changing things there.
        try await put("old")
        for _ in 1...4 {
            try await phone.save(phone.newCode())
            try await clock(on: 8 * 86_400_000)
            try await expect(try opened(try await full(phone)).problem, nil)
        }
        XCTAssertEqual(cloud.entries.count, 2, "it says nothing of the other one")
        // On the right one the first copy's wait is over too: the other opens the key, and what is left of the first goes.
        try await put("right")
        try await expect(try opened(try await full(device(cloud))).key.bytes, first.key.bytes)
        XCTAssertEqual(cloud.entries.count, 1)
    }

    func testAServerThatLostTheKeyGetsNoOtherInItsPlace() async throws {
        let (cloud, store) = (MemoryPersonalStore(), MemoryDeviceStore())
        try await keep("nothing")
        let phone = device(cloud, store: store)
        let first = try opened(try await full(phone))
        try await put("nothing")
        let next = device(cloud)
        // Minutes after it was made, it is another device making the first one; later, a key that was lost.
        guard case .later(reason: "under_way", _, _) = try await full(next) else { return XCTFail("a key was made beside another") }
        try await clock(on: 10 * 60_000)
        try await expect(try locked(try await full(next)).why, .lost)
        try await expect(try locked(try await full(next, adopt: Format.random(32))).why, .lost)
        // A phone that has it puts it back, and says that the server had lost it.
        let back = try opened(try await full(phone))
        XCTAssertEqual(back.key.id, first.key.id)
        XCTAssertEqual(back.problem, "behind")
        try await expect(try opened(try await full(next)).key.bytes, first.key.bytes)
        // Or the person says that there is none.
        try await put("nothing")
        try await expect(try opened(try await device(cloud).startOver()).how, .created)
    }

    /// Each call, from every way a phone may find things (test/ways.ts), each with an account of its own, and the very text
    /// that the TypeScript client has there: it says what that one says, and leaves the same behind it.
    func testFromEveryWayAPhoneMayFindThingsItSaysWhatTheOthersSay() async throws {
        let ways = try JSONDecoder().decode([Way].self, from: try await server.control("POST", "ways"))
        XCTAssertGreaterThan(ways.count, 5000)
        for way in ways {
            let keys = try way.keys.mapValues { try XCTUnwrap(Data(base64URL: $0, count: Format.keyBytes)) }
            let name = { (id: String) in keys.first { Format.keyId($0.value, userId: way.userId) == id }?.key ?? "another" }
            let cloud = MemoryPersonalStore()
            let tag = Format.accountTag(namespace: "default", userId: way.userId)
            for entry in way.entries { try await cloud.add(PersonalEntry(id: entry.id, text: entry.text), account: tag) }
            let personal: (any PersonalStore)? = switch way.cloud {
            case "none": nil
            case "refused": RefusingCloud(inner: cloud)
            default: cloud
            }
            let store = MemoryDeviceStore(way.text.map { Data($0.utf8) })
            let session = "Bearer \(way.userId)|\(way.fresh ? "now" : "1764700000000")"
            let phone = DirectKeys(url: server.url!, userId: way.userId, personal: personal, device: store) { ["Authorization": session] }
            let said = try await answer(phone, way, keys, name)
            let after = try store.read().map { try JSONDecoder().decode(Local.self, from: $0) } ?? Local()
            let left = left(after, try await phone.status(), name)
            XCTAssertEqual([said, left], [way.said, way.left], "\(way)")
        }
    }

    private func answer(_ phone: DirectKeys, _ way: Way, _ keys: [String: Data], _ name: (String) -> String) async throws -> String {
        do {
            switch way.call {
            case "open": return said(try await full(phone, create: way.create, adopt: keys[way.brings]), name)
            case "startOver": return said(try await phone.startOver(), name)
            case "openOlder": return said(try await phone.openOlder(), name)
            case "forget":
                guard case .kept(let last) = try await phone.forget() else { return "forgotten" }
                return (["kept"] + last.map(name)).joined(separator: " ")
            case "code": try await phone.save(phone.newCode())
            case "rotate": try await phone.rotate()
            case "rotate now": try await phone.rotate(now: true)
            case "rotate everywhere now": try await phone.rotate(everywhere: true, now: true, withoutCode: true)
            default: return said(try await phone.takeBack(RootKey(bytes: keys[String(way.call.dropFirst(5))]!)), name)
            }
            return "done"
        } catch let error as DirectKeysError {
            return error.reason
        }
    }

    /// Both as test/ways.ts writes them.
    private func said(_ r: Opened, _ name: (String) -> String) -> String {
        let what: [String] = switch r {
        case .open(let o):
            ["open", name(o.key.id), o.how.rawValue, o.checked ? "checked" : "unchecked", o.problem ?? "fine", o.personal.rawValue, "code \(o.code.map(String.init) ?? "null")"]
        case .locked(let l): ["locked", l.why.rawValue, l.problem ?? "fine", "code \(l.code)"]
        case .later(let reason, _, _): ["later", reason]
        case .signIn: ["sign-in"]
        case .empty: ["empty"]
        }
        let older = r.older.map { k in
            [name(k.id), k.key == nil ? nil : "here", k.until == nil ? nil : "until", k.half ? "half" : nil, k.code ? "code" : nil].compactMap { $0 }.joined(separator: "+")
        }
        return (what + ["|"] + older).joined(separator: " ")
    }

    private func left(_ local: Local, _ status: Status, _ name: (String) -> String) -> String {
        func names(_ ids: [String]) -> String { ids.isEmpty ? "none" : ids.map(name).sorted().joined(separator: " ") }
        let own = local.keys.first { $0.id == status.key?.keyId }
        let server = local.seen.map { seen in
            seen.mark == status.marks.last ? "its last change" : status.marks.contains(seen.mark) ? "a change of its" : "another server"
        } ?? "nothing"
        let paper = own?.code.map { $0.id == status.key?.code?.id ? "it" : "another" } ?? "none"
        func held(_ which: (HeldKey) -> Bool) -> String { names(local.keys.filter(which).map(\.id)) }
        return "phone: \(held { _ in true }), uses \(local.current.map(name) ?? "none"); known \(held(\.known)), first \(held { $0.first != nil }); "
            + "remembers \(server) with \(local.seen?.ways.count ?? 0)\(local.seen?.away == nil ? "" : " and this one since"), code \(paper), unanswered \(own?.asked.count ?? 0); "
            + "account: \(status.key.map { name($0.keyId) } ?? "none"), given up \(names(status.givenUp.map(\.keyId))), destroyed \(names(status.endedKeys))"
    }

    func testARotationThatFailedIsntDoneLater() async throws {
        let phone = device()
        _ = try opened(try await full(phone))
        let code = phone.newCode()
        try await phone.save(code)
        _ = try await device(MemoryPersonalStore(place: "huawei-drive")).restore(code: code.code)
        try await server.control("POST", "late")
        let failed = await reason { try await phone.rotate(everywhere: true, now: true) }
        XCTAssertEqual(failed, "offline")
        _ = try opened(try await full(phone))
        let copies = try await phone.status().key?.copies ?? []
        XCTAssertEqual(copies.map(\.place), ["memory", "huawei-drive", "memory"])
        XCTAssertTrue(copies.allSatisfy { $0.endsAt == nil }, "its copy goes in, and nothing else ends")
    }

    func testAStartOverThatArrivesLateLeavesItsKeyOnThePhone() async throws {
        for cloud in [MemoryPersonalStore(), nil] {
            userId = UUID().uuidString.lowercased()
            let phone = device(cloud)
            let first = try opened(try await full(phone))
            try await server.control("POST", "late")
            guard case .later(reason: "offline", _, _) = try await phone.startOver() else { return XCTFail("said it was done") }
            let meanwhile = try opened(try await full(phone))
            XCTAssertEqual(meanwhile.key.id, first.key.id)
            XCTAssertTrue(meanwhile.older.isEmpty, "a key that sealed nothing isn't handed out as one")
            try await server.control("POST", "land")
            let after = try opened(try await full(phone))
            XCTAssertNotEqual(after.key.id, first.key.id)
            XCTAssertEqual(after.older.compactMap { $0.key?.bytes }, [first.key.bytes])
            try await expect(try await phone.status().key?.keyId, after.key.id)
            if let cloud { try await expect(try opened(try await full(device(cloud))).key.bytes, after.key.bytes) }
        }
    }

    func testAnAnswerThatNeverComesIsFoundOutAtTheNextStart() async throws {
        let (cloud, store) = (MemoryPersonalStore(), MemoryDeviceStore())
        try await server.control("POST", "lose")
        guard case .later(reason: "offline", _, _) = try await full(device(cloud, store: store)) else { return XCTFail("a key nobody confirmed was handed out") }
        let first = try opened(try await full(device(cloud, store: store)))
        XCTAssertEqual(cloud.entries.count, 1)
        try await server.control("POST", "lose")
        try? await device(cloud, store: store).rotate()
        try await expect(try opened(try await full(device(cloud, store: store))).key.bytes, first.key.bytes)
        try await expect(try opened(try await full(device(cloud))).key.bytes, first.key.bytes)
        // A start over whose answer was lost: it happened, and the key it made is this device's.
        try await server.control("POST", "lose")
        guard case .later = try await device(cloud, store: store).startOver() else { return XCTFail("said it was done") }
        let second = try opened(try await full(device(cloud, store: store)))
        XCTAssertNotEqual(second.key.id, first.key.id)
        XCTAssertEqual(second.older.map(\.id), [first.key.id])
        try await expect(try opened(try await full(device(cloud))).key.bytes, second.key.bytes)
    }

    /// The power cut at every operation of what changes something: started again, the phone has the account's key, and a
    /// new one with the same cloud has the same.
    func testThePowerCutAnywhereLeavesOneKeyAndAWayBackToIt() async throws {
        enum Act: CaseIterable { case start, rotate, restore, startOver, takeBack }
        for act in Act.allCases {
            var at = 1
            while true {
                userId = UUID().uuidString.lowercased()
                let (cloud, store, power) = (MemoryPersonalStore(), MemoryDeviceStore(), Power(cutAt: at))
                var before: Data?
                var code = ""
                if act != .start {
                    let first = device(act == .restore ? MemoryPersonalStore() : cloud, store: act == .restore ? MemoryDeviceStore() : store)
                    before = try opened(try await full(first)).key.bytes
                    let draft = first.newCode()
                    try await first.save(draft)
                    code = draft.code
                }
                if act == .takeBack {
                    _ = try await device().startOver()
                    _ = try locked(try await full(device(cloud, store: store)))
                }
                let dying = device(cloud, store: store, power: power)
                switch act {
                case .start: _ = try? await full(dying)
                case .rotate: try? await dying.rotate(now: true)
                case .restore: _ = try? await dying.restore(code: code)
                case .startOver: _ = try? await dying.startOver()
                case .takeBack: if let key = try? await full(dying).older.first?.key { _ = try? await dying.takeBack(key) }
                }
                let again = device(cloud, store: store)
                var result = try await full(again)
                if act == .restore, case .locked = result { result = try await again.restore(code: code) }
                if act == .takeBack, case .locked(let out) = result { result = try await again.takeBack(try XCTUnwrap(out.older.first { $0.key != nil }?.key)) }
                let phone = try opened(result)
                if let before, act != .startOver { XCTAssertEqual(phone.key.bytes, before, "\(act) cut at \(at)") }
                XCTAssertTrue([.kept, .added].contains(phone.personal), "\(act) cut at \(at)")
                try await expect(try opened(try await full(device(cloud))).key.bytes, phone.key.bytes, "\(act) cut at \(at)")
                if power.used < at { break }
                at += 1
            }
            XCTAssertGreaterThan(at, 5, "\(act)")
        }
    }

    func testNothingThatOpensAKeyIsShownInALog() async throws {
        let phone = device()
        let first = try opened(try await full(phone))
        let draft = phone.newCode()
        let entry = PersonalEntry(id: "one", text: "dk1a.the-half")
        let local = Local(current: first.key.id, keys: [HeldKey(id: first.key.id, root: first.key.bytes)])
        var out = ""
        let things: [Any] = [first, first.key, draft, entry, local, Opened.open(first)]
        for thing in things { out += "\(thing) \(String(reflecting: thing)) "; dump(thing, to: &out) }
        for secret in [draft.code, draft.symbols, "the-half", first.key.bytes.base64URL, first.key.bytes.base64EncodedString()] { XCTAssertFalse(out.contains(secret), secret) }
        XCTAssertFalse(out.contains("32 bytes"), out)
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
            let keys = DirectKeys(url: server.url!, userId: userId, personal: ICloudKeychain(service: "direct-keys.tests"), device: MemoryDeviceStore()) { [userId] in ["Authorization": "Bearer \(userId)|now"] }
            let open = try opened(try await full(keys))
            XCTAssertEqual(open.personal, .failed)
            XCTAssertEqual(open.personalProblem as? KeychainFailure, error as? KeychainFailure, "and the app hears why")
        }
    }
}

/// A cloud that takes a question and never answers.
private struct HangingCloud: PersonalStore {
    let place = "hanging"
    private func never() async throws { try await Task.sleep(nanoseconds: 60_000_000_000) }
    func list(account: String) async throws -> [PersonalEntry] { try await never(); return [] }
    func add(_ entry: PersonalEntry, account: String) async throws { try await never() }
    func remove(id: String, account: String) async throws { try await never() }
}

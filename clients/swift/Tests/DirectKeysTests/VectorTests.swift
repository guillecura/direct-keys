import CryptoKit
import XCTest
@testable import DirectKeys

/// vectors/v1.json, the file the TypeScript and Kotlin tests read too: what one of the three seals, the others open.
final class VectorTests: XCTestCase {
    static let repository = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()

    private func cases(_ name: String) throws -> [[String: Any]] { try XCTUnwrap(try file()[name] as? [[String: Any]], name) }
    private func file() throws -> [String: Any] {
        let data = try Data(contentsOf: Self.repository.appendingPathComponent("vectors/v1.json"))
        return try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    private func hex(_ text: Any?) -> Data {
        let digits = Array((text as? String ?? "").utf8)
        return Data(stride(from: 0, to: digits.count - 1, by: 2).map { UInt8(String(decoding: digits[$0...$0 + 1], as: UTF8.self), radix: 16)! })
    }

    private func text(_ c: [String: Any], _ name: String) -> String { c[name] as? String ?? "" }
    private func place(_ c: [String: Any]) -> Format.Place {
        Format.Place(userId: text(c, "userId"), keyId: text(c, "keyId"), id: text(c, "id"), version: c["version"] as! Int)
    }

    func testHKDFAndAESGCMGiveTheirSpecificationsOwnExamples() throws {
        for c in try cases("hkdf") {
            let out = Format.hkdf(hex(c["secret"]), info: hex(c["info"]), count: c["length"] as! Int, salt: hex(c["salt"]))
            XCTAssertEqual(out, hex(c["out"]), text(c, "from"))
        }
        for c in try cases("aesGcm") {
            let box = try Format.sealBox(hex(c["plain"]), key: hex(c["key"]), aad: hex(c["aad"]), nonce: hex(c["nonce"]))
            XCTAssertEqual(box, hex(c["nonce"]) + hex(c["sealed"]))
            XCTAssertEqual(Format.openBox(box, key: hex(c["key"]), aad: hex(c["aad"])), hex(c["plain"]))
        }
    }

    func testContexts() throws {
        for c in try cases("contexts") { XCTAssertEqual(Format.context(text(c, "label"), c["fields"] as! [String]), hex(c["bytes"])) }
    }

    func testCopiesSealedByTheOthersOpenAndAreSealedAlike() throws {
        for c in try cases("copies") {
            let (at, personal, server) = (place(c), hex(c["personalHalf"]), hex(c["serverHalf"]))
            XCTAssertEqual(Format.wrappingKey(personal: personal, server: server, at: at), hex(c["wrappingKey"]))
            XCTAssertEqual(Format.open(text(c, "sealed"), personal: personal, server: server, at: at), hex(c["root"]))
            XCTAssertEqual(try Format.seal(hex(c["root"]), personal: personal, server: server, at: at, nonce: hex(c["nonce"])), text(c, "sealed"))
            let proof = Format.halfProof(personal, userId: at.userId, keyId: at.keyId, id: at.id)
            XCTAssertEqual(proof.base64URL, text(c, "halfProof"))
            XCTAssertEqual(Format.check(proof), text(c, "halfCheck"))
            let half = Format.Half(keyId: at.keyId, id: at.id, version: at.version, madeAt: c["madeAt"] as! Int, personal: personal)
            XCTAssertEqual(half.entry, text(c, "entry"))
            XCTAssertEqual(Format.Half(entry: text(c, "entry")), half)
        }
    }

    func testNothingChangedOpens() throws {
        let refused = try cases("refusedCopies")
        XCTAssertEqual(refused.count, 16)
        for c in refused { XCTAssertNil(Format.open(text(c, "sealed"), personal: hex(c["personalHalf"]), server: hex(c["serverHalf"]), at: place(c)), text(c, "why")) }
    }

    func testCodes() throws {
        for c in try cases("codes") {
            let (at, symbols) = (place(c), text(c, "symbols"))
            XCTAssertEqual(RecoveryCode.write(symbols), text(c, "code"))
            XCTAssertEqual(Format.codeKey(symbols, at: at), hex(c["codeKey"]))
            XCTAssertEqual(Format.open(text(c, "sealed"), code: symbols, at: at), hex(c["root"]))
            XCTAssertEqual(try Format.seal(hex(c["root"]), code: symbols, at: at, nonce: hex(c["nonce"])), text(c, "sealed"))
            let proof = Format.codeProof(symbols, userId: at.userId, keyId: at.keyId, id: at.id)
            XCTAssertEqual([proof.base64URL, Format.check(proof)], [text(c, "codeProof"), text(c, "codeCheck")])
        }
        for c in try cases("typedCodes") {
            let typed = text(c, "typed")
            XCTAssertEqual(DirectKeys.problem(inCode: typed), c["reason"] as? String, typed)
            if let symbols = c["symbols"] as? String { XCTAssertEqual(try RecoveryCode.read(typed), symbols) }
        }
        // A new one reads back as itself, however it is typed.
        for _ in 0..<50 {
            let symbols = RecoveryCode.newSymbols()
            XCTAssertEqual(symbols.count, 26)
            XCTAssertEqual(try RecoveryCode.read(RecoveryCode.write(symbols).lowercased()), symbols)
        }
    }

    func testTheRootKeysProofTheAppsKeysAndTheAccountsName() throws {
        let c = try XCTUnwrap(try file()["root"] as? [String: Any])
        XCTAssertEqual(Format.rootProof(hex(c["root"]), userId: text(c, "userId")).base64URL, text(c, "rootProof"))
        for at in [c] + (c["others"] as! [[String: Any]]) + (try cases("copies")) + (try cases("codes")) {
            XCTAssertEqual(Format.keyId(hex(c["root"]), userId: text(at, "userId")), text(at, "keyId"), "a key's id comes from the key")
        }
        for k in c["appKeys"] as! [[String: String]] {
            let derived = RootKey(id: text(c, "keyId"), root: hex(c["root"])).derive(k["name"]!)
            XCTAssertEqual(derived.withUnsafeBytes { Data($0) }, hex(k["key"]))
        }
        for a in try cases("accounts") { XCTAssertEqual(Format.accountTag(namespace: text(a, "namespace"), userId: text(a, "userId")), text(a, "tag")) }
    }

    func testDamagedEntriesAreNoHalves() throws {
        let c = try XCTUnwrap(try file()["entries"] as? [String: Any])
        XCTAssertEqual(Format.Half(entry: text(c, "good"))?.version, 3)
        for damaged in c["damaged"] as! [String] { XCTAssertNil(Format.Half(entry: damaged), damaged) }
    }

    func testTheRulesDecideAsTheOthers() throws {
        func halves(_ c: Any?) -> Rules.Halves {
            let h = c as! [String: Any]
            switch h["state"] as! String {
            case "no-store": return .noStore
            case "unreadable": return .unreadable
            default: return .read(matching: h["matching"] as! [String], earlier: h["earlier"] as! Int, others: h["others"] as! Int, recent: h["recent"] as! Int, damaged: h["damaged"] as! Int)
            }
        }
        func step(_ c: Any?) -> Rules.Step {
            let t = c as! [String: Any]
            switch t["do"] as! String {
            case "use": return .use(checked: t["checked"] as! Bool)
            case "wait": return .wait
            case "publish": return .publish
            case "create": return .create
            case "empty": return .empty
            case "release": return .release(t["copies"] as! [String])
            default: return .locked(LockedReason(rawValue: t["why"] as! String)!)
            }
        }
        let steps = try cases("steps")
        XCTAssertGreaterThan(steps.count, 20)
        for c in steps {
            let here: Rules.Here = ["none": .none, "same": .same, "other": .other][text(c, "here")]!
            let account: Rules.Account = ["unknown": .unknown, "none": .none, "key": .key][text(c, "account")]!
            XCTAssertEqual(Rules.step(here: here, account: account, halves: halves(c["halves"]), create: c["create"] as! Bool), step(c["then"]), text(c, "name"))
        }
        for c in try cases("copySteps") {
            let copies = (c["copies"] as! [[String: Any]]).map { (id: $0["id"] as! String, endsAt: $0["endsAt"] as? Int) }
            XCTAssertEqual(Rules.copyStep(halves: halves(c["halves"]), copies: copies, now: c["now"] as! Int).rawValue, text(c, "then"), text(c, "name"))
        }
        for c in try cases("strays") {
            XCTAssertEqual(Rules.strays(c["halves"] as! [String], copies: c["copies"] as! [String], ended: c["ended"] as! [String]), c["then"] as! [String], text(c, "name"))
        }
        for c in try cases("follow") {
            let seen = { (of: String) in (c[of] as? [String: Any]).map { Rules.LastSeen(change: $0["change"] as! Int, mark: $0["mark"] as! String, at: $0["at"] as! Int, ways: $0["ways"] as! [String], away: $0["away"] as? Int) } }
            let server = c["server"] as! [String: Any]
            let (now, change, marks) = (server["now"] as! Int, server["change"] as! Int, server["marks"] as! [String])
            XCTAssertEqual(Rules.goesOn(seen("seen"), change: change, marks: marks), c["goesOn"] as! Bool, text(c, "name"))
            XCTAssertEqual(Rules.follow(seen("seen"), now: now, change: change, marks: marks, ways: server["ways"] as! [String]), seen("then"), text(c, "name"))
        }
        for c in try cases("stands") {
            let key = c["key"] as! [String: Any]
            let seen = (c["seenAt"] as? Int).map { Rules.LastSeen(change: 3, mark: "m3", at: $0, ways: []) }
            XCTAssertEqual(Rules.stands(known: key["known"] as? Bool ?? false, first: key["first"] as? Int, seen, since: c["since"] as! Int), c["then"] as! Bool, text(c, "name"))
        }
        for c in try cases("underWay") { XCTAssertEqual(Rules.underWay(c["madeAt"] as! Int, now: c["now"] as! Int), c["then"] as! Bool) }
    }

    /// vectors/kept.json: what 0.1.0 of each client kept, read by this one, whole; and texts with something in them that can't
    /// be understood, which is dropped, and never a key.
    func testWhatAnyClientKeptIsReadForEver() throws {
        let data = try Data(contentsOf: Self.repository.appendingPathComponent("vectors/kept.json"))
        let kept = try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        func object(_ data: Data) throws -> NSDictionary { try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? NSDictionary) }
        func read(_ c: [String: Any]) -> Local? { try? JSONDecoder().decode(Local.self, from: Data(text(c, "text").utf8)) }
        let texts = kept["texts"] as! [[String: Any]]
        XCTAssertEqual(texts.map { text($0, "from") }, ["TypeScript 0.1.0", "Swift 0.1.0", "Android 0.1.0"])
        for c in texts { XCTAssertEqual(try object(try JSONEncoder().encode(try XCTUnwrap(read(c)))), try object(Data(text(c, "text").utf8)), text(c, "from")) }
        for c in kept["others"] as! [[String: Any]] {
            guard let reads = c["reads"] as? NSDictionary else { XCTAssertNil(read(c), text(c, "what")); continue }
            XCTAssertEqual(try object(try JSONEncoder().encode(try XCTUnwrap(read(c), text(c, "what")))), reads, text(c, "what"))
        }
        // What this client wrote before 0.1.0: the key in the other base64, and the rest as it was then.
        let root = Format.random(32)
        let old = #"{"v":1,"current":"AQIDBAUGBwgJCgsMDQ4PEA","keys":[{"id":"AQIDBAUGBwgJCgsMDQ4PEA","root":"\#(root.base64EncodedString())"}],"seen":{"change":4,"at":1764700000000,"code":"EBESExQVFhcYGRobHB0eHw"}}"#
        let local = try JSONDecoder().decode(Local.self, from: Data(old.utf8))
        XCTAssertEqual(local.held?.bytes, root)
        XCTAssertNil(local.seen)
    }

    func testBase64URLIsReadOneWayOnly() {
        XCTAssertEqual(Data(base64URL: "AAECAw", count: 4), Data([0, 1, 2, 3]))
        for bad in ["AAECAw==", "AAECAx", "AAEC+w", "AAECA", "AAECAwA", "", "AAE AAw"] { XCTAssertNil(Data(base64URL: bad, count: 4), bad) }
    }
}

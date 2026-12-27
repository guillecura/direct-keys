import CryptoKit
import Foundation

/// A key that follows its person to a new device by itself, and that neither the server nor their cloud can open alone
/// (github.com/guillecura/direct-keys). The device makes a random root key and seals it with two random halves: one goes
/// to the person's own cloud (the iCloud Keychain), the other to your server, which hands it back only to a session that
/// signed in minutes ago, to a device that proves it holds the first.
///
/// One instance per account in the app, made once somebody has signed in:
///
///     let keys = DirectKeys(url: URL(string: "https://api.example.com/keys")!, userId: user.id) {
///         ["Authorization": "Bearer \(try await session.accessToken())"]
///     }
///
///     switch try await keys.open() {                       // at each start, and after each sign-in
///     case .open(let open):
///         let documents = open.key.derive("documents")     // a SymmetricKey for one use of the app's
///         if open.code == false { offerRecoveryCode() }
///     case .locked(_, code: true, _): askForRecoveryCode() // then keys.restore(code:)
///     case .locked: explainAndOfferToStartOver()
///     case .signIn: signInAgain()                          // then open() again
///     case .later: tryLater()
///     case .empty: break
///     }
///
/// The recovery code is shown once: `let draft = try await keys.newCode()`, show `draft.code`, and `save(draft)` when
/// the person says they wrote it down.
public actor DirectKeys {
    /// The person's id: the same text the server's `authorize` gives, letter for letter. A UUID goes in lower case, on
    /// every platform (Swift's `uuidString` is upper case).
    public nonisolated let userId: String
    nonisolated let server: Server
    nonisolated let device: any DeviceStore
    nonisolated let cloud: (any PersonalStore)?
    nonisolated let account: String

    private var busy = false
    private var waiting: [CheckedContinuation<Void, Never>] = []

    /// - Parameters:
    ///   - personal: the person's own cloud; nil where there is none.
    ///   - device: where this device keeps the key, one store for this account; the Keychain unless told otherwise.
    ///   - namespace: tells apart two servers with the same people and the same cloud: give a test build that talks to
    ///     another one its own (`staging`).
    ///   - headers: whatever the server's `authorize` reads, asked for at each request.
    public init(url: URL, userId: String, personal: (any PersonalStore)? = ICloudKeychain(), device: (any DeviceStore)? = nil,
                namespace: String = "default", session: URLSession = .shared,
                headers: @escaping @Sendable () async throws -> [String: String]) {
        precondition(!userId.isEmpty, "a user id is 1 to 256 bytes of text")
        self.userId = userId
        self.server = Server(url: url, session: session, headers: headers)
        self.account = Format.accountTag(namespace: namespace, userId: userId)
        self.cloud = personal
        self.device = device ?? KeychainDeviceStore(account: account)
    }

    // MARK: What the app calls

    /// The account's key on this device: the one it holds, or brought back with both halves, or the account's first. It
    /// never makes a key for an account that has one, and never ends a way back.
    ///
    /// `create: false` when the app knows the account has sealed data already: a server that lost its table looks like a
    /// person's first day. `adopt`: a 32-byte key the app already has on this device, to be the account's root key. Only a
    /// random one: what the server keeps to recognize it would let it guess a key that came from a password.
    @discardableResult
    public func open(create: Bool = true, adopt: Data? = nil) async throws -> Opened {
        precondition(adopt.map { $0.count == Format.keyBytes } ?? true, "a root key is 32 bytes")
        let decide = { (l: Local, s: Status) in try await self.decide(l, s, create: create, adopt: adopt) }
        return try await opening(inHand: true, decide, again: decide)
    }

    /// The key from the recovery code, as typed. Throws `code_incomplete`, `code_symbol` or `code_typo` before asking
    /// anybody, `code_wrong` when no key of the account opens with it, and `no_code` when the account has none.
    @discardableResult
    public func restore(code typed: String) async throws -> Opened {
        let symbols = try RecoveryCode.read(typed)
        let work = { (l: Local, s: Status) in try await self.restore(symbols: symbols, l, s) }
        return try await opening(inHand: false, work, again: work)
    }

    /// What is wrong with a recovery code as typed, before restoring with it: `code_incomplete` (keep the button off),
    /// `code_symbol`, `code_typo`, or nil when it is a code. Nobody is asked.
    public static func problem(inCode typed: String) -> String? {
        do { _ = try RecoveryCode.read(typed); return nil } catch { return error.reason }
    }

    /// A new recovery code, to show once. Nothing changes until `save(_:)`.
    public nonisolated func newCode() -> RecoveryDraft { RecoveryDraft(symbols: RecoveryCode.newSymbols()) }

    /// The person wrote the code down: from here on it opens the key, and the one before stops working.
    public func save(_ draft: RecoveryDraft) async throws {
        try await alone {
            for attempt in 1... {
                let (_, _, key, root) = try await self.withRoot()
                let place = self.place(key.keyId, Format.newId(), key.version + 1)
                let code = Server.Code(id: place.id, proof: Format.codeProof(draft.symbols, userId: self.userId, keyId: key.keyId, id: place.id).base64URL,
                                       sealed: try Format.seal(root, code: draft.symbols, at: place))
                do {
                    _ = try self.checked(try await self.server.set(Server.NewCode(keyId: key.keyId, proof: self.proof(root, key.keyId), version: place.version, code: code)).status)
                    return
                } catch let error as DirectKeysError where error.reason == "conflict" && attempt < Self.tries {
                    continue
                }
            }
        }
    }

    /// New halves for the same root key: nothing sealed with it changes. The copies this cloud opened wait 30 days and
    /// go, since the new half may take a while to reach the cloud. `everywhere`: every other copy too, in any cloud.
    /// `now`: they go at once, for a half that is in somebody else's hands.
    public func rotate(everywhere: Bool = false, now: Bool = false) async throws {
        try await alone {
            let (local, status, _, _) = try await self.withRoot()
            let found = await self.halves(status)
            guard case .read(let matching, _, _) = found.seen else { throw DirectKeysError("personal_failed") }
            let after = try await self.addCopy(local, status, end: everywhere ? .all : .these(matching), now: now)
            let left = after.status.keys.flatMap { $0.copies.map(\.id) }
            // The halves whose other half was destroyed just now: they open nothing.
            for half in found.fitting where !left.contains(half.id) { await self.takeOut(half.id) }
        }
    }

    /// Another key for the account, when this one can't be opened any more. What it sealed stays sealed: ask first. The
    /// server keeps the key given up for 30 days. With a key this device still has (`older`), that one is the account's
    /// again; with the app's own (`RootKey(bytes:)`), that one is.
    @discardableResult
    public func startOver(with key: RootKey? = nil) async throws -> Opened {
        let root = key?.root ?? Format.random(Format.keyBytes)
        // If another device changes the key meanwhile, what it left is opened like any other: never given up in its turn.
        let asIs = { (l: Local, s: Status) in try await self.decide(l, s, create: false, adopt: nil) }
        return try await opening(inHand: false, { l, s in try await self.startOver(key, root: root, l, s, asIs: asIs) }, again: asIs)
    }

    /// The keys given up whose half has turned up in this cloud, opened: they come in `older` from then on.
    public func openOlder() async throws -> [RootKey] {
        try await alone {
            var (local, status) = try await self.settle(try self.load(), try await self.look())
            let wanted = await self.halves(status).fitting.filter { half in half.keyId != status.key?.keyId && !local.keys.contains { $0.id == half.keyId } }
            if !wanted.isEmpty {
                for key in try await self.release(status, wanted) { local = try local.with(key.id, key.root) }
                try self.save(local)
            }
            return local.older
        }
    }

    /// What the server has: the copies and where their halves are, the recovery code's date.
    public func status() async throws -> Status { try await alone { try await self.look() } }

    /// Takes the key off this device (a sign-out). False, and nothing done, unless there is another way back to it or
    /// `evenIfLast`.
    @discardableResult
    public func forget(evenIfLast: Bool = false) async throws -> Bool {
        try await alone {
            if !evenIfLast {
                let local = try self.load()
                if !local.keys.isEmpty || local.making != nil {
                    guard local.making == nil, let status = try? await self.look() else { return false }
                    let fitting = await self.halves(status).fitting
                    let back = local.keys.allSatisfy { key in
                        fitting.contains { $0.keyId == key.id } || status.keys.contains { $0.keyId == key.id && $0.code != nil }
                    }
                    guard back else { return false }
                }
            }
            try self.save(Local())
            return true
        }
    }

    /// After the account was deleted on the server: takes the key off this device, and every half under this account's
    /// name out of this cloud (another server's too, if it has the same people and wasn't given a `namespace` of its own).
    public func erase() async throws {
        try await alone {
            try self.save(Local())
            guard let cloud = self.cloud else { return }
            do {
                for entry in try await cloud.list(account: self.account) { try await cloud.remove(id: entry.id, account: self.account) }
            } catch {
                // They open nothing any more: the server destroyed the other halves.
                throw DirectKeysError("personal_failed")
            }
        }
    }

    // MARK: One thing at a time

    /// The calls of the app wait for each other: an actor alone lets another in at each `await`.
    private func alone<T: Sendable>(_ work: () async throws -> T) async rethrows -> T {
        if busy { await withCheckedContinuation { waiting.append($0) } }
        busy = true
        defer { if waiting.isEmpty { busy = false } else { waiting.removeFirst().resume() } }
        return try await work()
    }

    // MARK: This device

    static let tries = 4
    /// What one release may ask for.
    static let maxAsked = 8

    /// Answers after which what was sent is not there, and won't be: the server looked, and said no.
    static let refused = ["conflict", "wrong_proof", "too_many_copies", "too_many_keys", "last_way", "gone", "bad_request", "reauth_needed"]
    /// What the server says that a device with the key must hear too. Any other failure to read it leaves the key it has.
    static let stops = ["unauthorized", "gone", "other_user"]

    private func load() throws -> Local {
        let data: Data?
        do { data = try device.read() } catch { throw DirectKeysError("storage_failed") }
        guard let data else { return Local() }
        // One that can't be read (another version's, or damaged) is never taken as "no key", nor written over.
        guard let local = try? JSONDecoder().decode(Local.self, from: data), local.v == 1,
              local.keys.allSatisfy({ Format.isId($0.id) && $0.root.count == Format.keyBytes }) else { throw DirectKeysError("storage_failed") }
        return local
    }

    @discardableResult
    private func save(_ local: Local) throws -> Local {
        do {
            try device.write(local.keys.isEmpty && local.making == nil ? nil : try JSONEncoder().encode(local))
        } catch {
            throw DirectKeysError("storage_failed")
        }
        return local
    }

    // MARK: The server

    private func checked(_ status: Status) throws -> Status {
        // Byte by byte: Swift calls two texts equal that are written with other bytes, and the seal doesn't.
        guard status.userId.utf8.elementsEqual(userId.utf8) else { throw DirectKeysError("other_user") }
        return status
    }

    private func look() async throws -> Status {
        do {
            return try checked(try await server.status())
        } catch let error as DirectKeysError where !error.passing && !Self.stops.contains(error.reason) {
            // A 404 from a gateway, a 400: the server wasn't read, whatever it was.
            throw DirectKeysError(error.reason, status: error.status, passing: true)
        }
    }

    private nonisolated func place(_ keyId: String, _ id: String, _ version: Int) -> Format.Place {
        Format.Place(userId: userId, keyId: keyId, id: id, version: version)
    }

    private nonisolated func proof(_ root: Data, _ keyId: String) -> String { Format.rootProof(root, userId: userId, keyId: keyId).base64URL }

    private nonisolated func isRoot(_ root: Data, of key: Status.Key) -> Bool {
        Format.check(Format.rootProof(root, userId: userId, keyId: key.keyId)) == key.check
    }

    // MARK: The person's cloud

    struct Found {
        /// Against the copies of the account's key.
        var seen: Rules.Halves
        /// Every half that could be read.
        var halves: [Format.Half] = []
        /// Those that are of a copy the server has, of the account's key or of one given up, proven by the copy's check.
        var fitting: [Format.Half] = []
    }

    /// The halves there, and how they stand against the copies the server has. Nothing is released to find out.
    private func halves(_ status: Status) async -> Found {
        guard let cloud else { return Found(seen: .noStore) }
        guard let entries = try? await cloud.list(account: account) else { return Found(seen: .unreadable) }
        let halves = entries.compactMap { Format.Half(entry: $0.text) }
        let fitting = halves.filter { half in
            guard let copy = status.keys.first(where: { $0.keyId == half.keyId })?.copies.first(where: { $0.id == half.id && $0.version == half.version }) else { return false }
            // The right names with another half would look like a way back that isn't: the check tells.
            return Format.check(Format.halfProof(half.personal, userId: userId, keyId: half.keyId, id: half.id)) == copy.check
        }
        let matching = fitting.filter { $0.keyId == status.key?.keyId }.map(\.id)
        return Found(seen: .read(matching: matching, others: halves.count - matching.count, damaged: entries.count - halves.count), halves: halves, fitting: fitting)
    }

    private enum Placed { case there, unseen, refused }

    /// A half put in the cloud and read back from it: `there` to the letter, `unseen` when it was taken but doesn't show
    /// yet, `refused`.
    private func put(_ copy: MadeCopy) async -> Placed {
        guard let cloud else { return .refused }
        let entry = PersonalEntry(id: copy.id, text: copy.entry)
        do { try await cloud.add(entry, account: account) } catch { return .refused }
        return (try? await cloud.list(account: account))?.contains(entry) == true ? .there : .unseen
    }

    /// Takes a half back out of the cloud. Only one whose copy the server just said it doesn't have: one it refused, or
    /// destroyed. When it isn't sure, the half stays: it opens nothing alone, and `strays` clears it in a week.
    private func takeOut(_ id: String) async { try? await cloud?.remove(id: id, account: account) }

    private func newCopy(_ root: Data, _ keyId: String, _ version: Int, madeAt: Int, in cloud: any PersonalStore) throws -> MadeCopy {
        let at = place(keyId, Format.newId(), version)
        let (personal, half) = (Format.random(Format.keyBytes), Format.random(Format.keyBytes))
        return MadeCopy(
            id: at.id, version: version, place: cloud.place,
            entry: Format.Half(keyId: keyId, id: at.id, version: version, madeAt: madeAt, personal: personal).entry,
            half: half.base64URL, proof: Format.halfProof(personal, userId: userId, keyId: keyId, id: at.id).base64URL,
            sealed: try Format.seal(root, personal: personal, server: half, at: at)
        )
    }

    /// What the server says it kept, opened with the half the cloud gave back: only then is the copy counted on.
    private func prove(_ kept: Server.Copy?, _ copy: MadeCopy, _ keyId: String, _ root: Data) throws {
        guard let kept, let mine = Format.Half(entry: copy.entry), let half = Data(base64URL: kept.half, count: Format.keyBytes),
              Format.open(kept.sealed, personal: mine.personal, server: half, at: place(keyId, copy.id, copy.version)) == root else {
            throw DirectKeysError("bad_response")
        }
    }

    // MARK: Making a key, and copies of it

    typealias Known = (local: Local, status: Status)

    /// The key being made, taken to the server: its half in the cloud first, so a copy the server has is one that opens.
    /// Only called while the server doesn't have the key.
    private func commitKey(_ before: Local, _ making: KeyMaking) async throws -> Known {
        var (local, m) = (before, making)
        if let copy = m.copy, await put(copy) != .there {
            // Nowhere to put it now: the key goes without a copy, and one is added at the next start.
            m.copy = nil
            local.making = .key(m)
            try save(local)
        }
        let answer: Server.Changed
        do {
            answer = try await server.set(Server.NewKey(keyId: m.keyId, proof: proof(m.root, m.keyId), copy: m.copy?.wire, replaces: m.replaces))
        } catch let error as DirectKeysError where Self.refused.contains(error.reason) && error.reason != "conflict" {
            // Refused: this one is over. A conflict isn't said to be until the server is looked at again.
            if let copy = m.copy { await takeOut(copy.id) }
            if m.brought { local = try local.beside(m.keyId, m.root) }
            local.making = nil
            try save(local)
            throw error
        }
        if let copy = m.copy { try prove(answer.copy, copy, m.keyId, m.root) }
        let status = try checked(answer.status)
        local = try local.with(m.keyId, m.root)
        local.current = m.keyId
        local.making = nil
        return (try save(local), status)
    }

    private func makeKey(_ before: Local, _ status: Status, id: String, root: Data, brought: Bool, replaces: String?) async throws -> Known {
        let copy = try cloud.map { try newCopy(root, id, 1, madeAt: status.now, in: $0) }
        let making = KeyMaking(keyId: id, root: root, brought: brought, replaces: replaces, copy: copy)
        var local = before
        local.making = .key(making)
        return try await commitKey(try save(local), making)
    }

    /// The copy being made, taken to the server. Sent twice, it is answered the same: what the server kept, to be proven.
    private func commitCopy(_ before: Local, _ m: CopyMaking) async throws -> Known {
        var local = before
        guard let root = local.keys.first(where: { $0.id == m.keyId })?.root else { throw DirectKeysError("no_key") }
        let placed = await put(m.copy)
        guard placed == .there else {
            // One that was taken but doesn't show yet is waited for: the next start goes on with this same copy.
            if placed == .refused {
                local.making = nil
                try save(local)
            }
            throw DirectKeysError("personal_failed")
        }
        let answer: Server.Changed
        do {
            answer = try await server.add(Server.NewCopy(keyId: m.keyId, proof: proof(root, m.keyId), version: m.copy.version, copy: m.copy.wire, end: m.end, when: m.now ? "now" : "later"))
        } catch let error as DirectKeysError where Self.refused.contains(error.reason) {
            await takeOut(m.copy.id)
            local.making = nil
            try save(local)
            throw error
        }
        try prove(answer.copy, m.copy, m.keyId, root)
        local.making = nil
        return (try save(local), try checked(answer.status))
    }

    /// A copy with new halves, beside the others; those in `end` go. Tried again over what another device changed
    /// meanwhile.
    private func addCopy(_ before: Local, _ now: Status, end: Ending, now atOnce: Bool) async throws -> Known {
        guard let cloud, let keyId = now.key?.keyId, let root = before.keys.first(where: { $0.id == keyId })?.root else { throw DirectKeysError("personal_failed") }
        var (local, status) = (before, now)
        for attempt in 1... {
            guard let key = status.key, key.keyId == keyId else { throw DirectKeysError("conflict", status: 409) }
            let making = CopyMaking(keyId: keyId, copy: try newCopy(root, keyId, key.version + 1, madeAt: status.now, in: cloud), end: end, now: atOnce)
            local.making = .copy(making)
            try save(local)
            do {
                return try await commitCopy(local, making)
            } catch let error as DirectKeysError where error.reason == "conflict" && attempt < Self.tries {
                (local, status) = (try load(), try await look())
            }
        }
        throw DirectKeysError("conflict", status: 409)
    }

    /// Finishes what a start before this one left halfway, or drops it when the account went another way. A copy that
    /// can't be finished now stays under way for the next start: a key in hand never waits for it.
    private func settle(_ before: Local, _ now: Status) async throws -> Known {
        var (local, status) = (before, now)
        for _ in 1...Self.tries {
            guard let making = local.making else { break }
            do {
                switch making {
                case .copy(let m):
                    let mine = status.key.map { $0.keyId == m.keyId && ($0.copies.contains { $0.id == m.copy.id } || $0.version == m.copy.version - 1) } ?? false
                    // Sent again even when it is there: only the answer says what was kept, and nobody has seen it.
                    if mine {
                        (local, status) = try await commitCopy(local, m)
                    } else {
                        await takeOut(m.copy.id)
                        local.making = nil
                        try save(local)
                    }
                case .key(let m):
                    if let there = status.keys.first(where: { isRoot(m.root, of: $0) }) {
                        // It got there, and only the answer was lost: from here on the key is this device's, and its copy
                        // is proven like any other. Or another device brought the same key first, under an id of its own.
                        let own = there.keyId == status.key?.keyId
                        local = try local.with(there.keyId, m.root)
                        local.current = own ? there.keyId : nil
                        local.making = own && there.keyId == m.keyId ? m.copy.map { .copy(CopyMaking(keyId: m.keyId, copy: $0, end: .these([]), now: false)) } : nil
                        try save(local)
                    } else if m.replaces == nil, status.key == nil {
                        (local, status) = try await commitKey(local, m)
                    } else {
                        // Another device's key got there first; or this was a start over that never reached the server,
                        // which is asked for again or not at all. A key made here was never handed out.
                        if let copy = m.copy { await takeOut(copy.id) }
                        if m.brought { local = try local.beside(m.keyId, m.root) }
                        local.making = nil
                        try save(local)
                    }
                }
            } catch let error as DirectKeysError {
                if error.reason != "conflict" {
                    if case .key = making { throw error }
                    if Self.stops.contains(error.reason) || error.reason == "storage_failed" { throw error }
                    return (try load(), status)
                }
                (local, status) = (try load(), try await look())
            }
        }
        // The server says one thing and answers another, time after time. The key stays under way, the same one, and no
        // other is made on top of it.
        if case .key? = local.making { throw DirectKeysError("conflict", status: 409, passing: true) }
        return (local, status)
    }

    // MARK: Opening

    /// The keys behind those halves: each half's copy asked for with the proof of holding it, and opened with both.
    private func release(_ status: Status, _ halves: [Format.Half]) async throws -> [(id: String, root: Data)] {
        let asked = halves.prefix(Self.maxAsked)
        let answer = try await server.release(Server.Release(
            copies: asked.map { Server.Asked(id: $0.id, proof: Format.halfProof($0.personal, userId: userId, keyId: $0.keyId, id: $0.id).base64URL) }, codes: []))
        var out: [(id: String, root: Data)] = []
        for half in asked {
            // Every field but half B and the seal is the half's own, from the person's cloud: the server can't say which
            // copy this is.
            guard let copy = answer.copies.first(where: { $0.id == half.id }), let sealed = copy.sealed,
                  let other = copy.half.flatMap({ Data(base64URL: $0, count: Format.keyBytes) }),
                  let root = Format.open(sealed, personal: half.personal, server: other, at: place(half.keyId, half.id, half.version)),
                  let key = status.keys.first(where: { $0.keyId == half.keyId }), isRoot(root, of: key),
                  !out.contains(where: { $0.id == half.keyId }) else { continue }
            out.append((half.keyId, root))
        }
        return out
    }

    /// The key is here. Its copies are looked after too, but nothing that goes wrong with them may stand in its way.
    private func ready(_ before: Local, _ now: Status?, _ how: OpenKey.How, _ seen: Found? = nil) async throws -> Opened {
        var (local, status) = (before, now)
        var personal: OpenKey.Personal = cloud == nil ? .none : .failed
        if let known = now, let key = known.key, cloud != nil {
            do {
                let found: Found = if let seen { seen } else { await halves(known) }
                // One under way is finished before another is made, or a cloud that is slow to show them would fill up.
                let next = local.making != nil ? .leave : Rules.copyStep(halves: found.seen, copies: key.copies.map { ($0.id, $0.endsAt) }, now: known.now)
                if next == .add { (local, status) = try await addCopy(local, known, end: .these([]), now: false) }
                if next != .leave, let status {
                    personal = next == .add ? .added : .kept
                    // A copy works, so the halves that open nothing any more can go: those of this account's keys. One of
                    // a key this server never had may be another server's, that has the same people: it isn't this one's
                    // to judge.
                    let mine = found.halves.filter { half in status.keys.contains { $0.keyId == half.keyId } }
                    let ids = status.keys.flatMap { $0.copies.map(\.id) }
                    for id in Rules.strays(mine.map { ($0.id, $0.madeAt) }, known: ids, now: status.now) { await takeOut(id) }
                }
            } catch let error as DirectKeysError where error.reason != "storage_failed" {
                local = try load()
            }
        }
        guard let held = local.held else { throw DirectKeysError("no_key") }
        return .open(OpenKey(key: held, how: how, checked: now != nil, personal: personal, code: status.map { $0.key?.code != nil }, older: local.older))
    }

    private func decide(_ before: Local, _ status: Status, create: Bool, adopt: Data?) async throws -> Opened {
        var local = before
        let mine = local.held
        let root = mine?.root ?? adopt
        let found = await halves(status)
        let here: Rules.Here = if let root { status.key.map { isRoot(root, of: $0) } == true ? .same : .other } else { .none }
        // The account went on to a key this device doesn't have: from now on the one here is an earlier one, whatever
        // comes next.
        if mine != nil, status.key != nil, here == .other {
            local.current = nil
            try save(local)
        }
        switch Rules.step(here: here, account: status.key == nil ? .none : .key, halves: found.seen, create: create) {
        case .use:
            guard let key = status.key, let root else { throw DirectKeysError("offline") }
            if local.current != key.keyId {
                local = try local.with(key.keyId, root)
                local.current = key.keyId
                try save(local)
            }
            return try await ready(local, status, mine == nil ? .adopted : .here, found)
        case .publish:
            guard let root else { throw DirectKeysError("offline") }
            // The server lost it, or the app brings one. A key that had an id keeps it: what it sealed names it.
            let made = try await makeKey(local, status, id: mine?.id ?? Format.newId(), root: root, brought: true, replaces: nil)
            return try await ready(made.local, made.status, mine == nil ? .adopted : .here)
        case .create:
            let made = try await makeKey(local, status, id: Format.newId(), root: Format.random(Format.keyBytes), brought: false, replaces: nil)
            return try await ready(made.local, made.status, .created)
        case .empty:
            return .empty
        case .release(let ids):
            // The account's own first; those of keys given up come along if there is room.
            let own = { (half: Format.Half) in ids.contains(half.id) }
            let opened = try await release(status, found.fitting.filter(own) + found.fitting.filter { !own($0) })
            for key in opened { local = try local.with(key.id, key.root) }
            if let key = status.key, opened.contains(where: { $0.id == key.keyId }) {
                local.current = key.keyId
                return try await ready(try save(local), status, .restored, found)
            }
            if !opened.isEmpty { try save(local) }
            return .locked(.mismatch, code: status.key?.code != nil, older: local.older)
        case .locked(let why):
            return .locked(why, code: status.key?.code != nil, older: local.older)
        case .wait:
            // Only when the server can't be read, and it was.
            throw DirectKeysError("offline")
        }
    }

    private func restore(symbols: String, _ before: Local, _ status: Status) async throws -> Opened {
        var local = before
        let keys = status.keys.compactMap { key in key.code.map { (key: key, at: place(key.keyId, $0.id, $0.version)) } }.prefix(Self.maxAsked)
        guard !keys.isEmpty else { throw DirectKeysError("no_code") }
        let answer = try await server.release(Server.Release(
            copies: [], codes: keys.map { Server.Asked(id: $0.at.id, proof: Format.codeProof(symbols, userId: userId, keyId: $0.key.keyId, id: $0.at.id).base64URL) }))
        var opened: [String] = []
        for (key, at) in keys {
            guard let sealed = answer.codes.first(where: { $0.id == at.id })?.sealed, let root = Format.open(sealed, code: symbols, at: at), isRoot(root, of: key) else { continue }
            opened.append(key.keyId)
            local = try local.with(key.keyId, root)
        }
        guard !opened.isEmpty else { throw DirectKeysError("code_wrong") }
        if let own = status.key?.keyId, opened.contains(own) {
            local.current = own
            return try await ready(try save(local), status, .code)
        }
        // The code of a key given up opens that one, kept beside; the account's own is still to be opened another way.
        return try await decide(try save(local), status, create: false, adopt: nil)
    }

    private func startOver(_ key: RootKey?, root: Data, _ before: Local, _ status: Status, asIs: (Local, Status) async throws -> Opened) async throws -> Opened {
        var local = before
        if let key, let current = status.key {
            if isRoot(root, of: current) {
                local = try local.with(current.keyId, root)
                local.current = current.keyId
                return try await asIs(try save(local), status)
            }
            if status.givenUp.contains(where: { $0.keyId == key.id }) {
                let answer = try await server.set(Server.NewKey(keyId: key.id, proof: proof(root, key.id), copy: nil, replaces: current.keyId))
                local = try local.with(key.id, root)
                local.current = key.id
                return try await ready(try save(local), try checked(answer.status), .here)
            }
        }
        let made = try await makeKey(local, status, id: Format.newId(), root: root, brought: key != nil, replaces: status.key?.keyId)
        return try await ready(made.local, made.status, key == nil ? .created : .adopted)
    }

    /// Runs `work` with what this device has and what the server says, and turns what can't be done now into a state.
    /// When another device changes the account in between, `again` runs over what that left. With `inHand`, a server that
    /// can't be read leaves the key this device has, unchecked.
    private func opening(inHand: Bool, _ work: (Local, Status) async throws -> Opened, again: (Local, Status) async throws -> Opened) async throws -> Opened {
        try await alone {
            do {
                var (local, status) = try await self.settle(try self.load(), try await self.look())
                for attempt in 1... {
                    do {
                        return try await attempt == 1 ? work(local, status) : again(local, status)
                    } catch let error as DirectKeysError where error.reason == "conflict" {
                        if attempt == Self.tries { throw DirectKeysError("conflict", status: error.status, passing: true) }
                        (local, status) = try await self.settle(try self.load(), try await self.look())
                    }
                }
                throw DirectKeysError("offline")
            } catch let error as DirectKeysError {
                if error.reason == "reauth_needed" { return .signIn(older: try self.load().older) }
                guard error.passing else { throw error }
                let local = try self.load()
                let here: Rules.Here = inHand && local.held != nil ? .other : .none
                if case .use = Rules.step(here: here, account: .unknown, halves: .unreadable, create: false) { return try await self.ready(local, nil, .here) }
                return .later(reason: error.reason, retryAfter: error.retryAfter, older: local.older)
            }
        }
    }

    /// For what needs the account's key on this device: it, and the server's status.
    private func withRoot() async throws -> (local: Local, status: Status, key: Status.Key, root: Data) {
        let (local, status) = try await settle(try load(), try await look())
        guard let root = local.held?.root, let key = status.key, isRoot(root, of: key) else { throw DirectKeysError("no_key") }
        return (local, status, key, root)
    }
}

/// A recovery code just made, to show once. It opens nothing until `DirectKeys.save(_:)`.
public struct RecoveryDraft: Sendable {
    let symbols: String
    /// Six groups of five: `7K2QX-9MZ4T-…`.
    public var code: String { RecoveryCode.write(symbols) }
}

// MARK: What this device keeps

struct HeldKey: Codable, Equatable {
    let id: String
    let root: Data
}

/// What a device keeps of a copy it made until the server has it, with the entry for the person's cloud.
struct MadeCopy: Codable, Equatable {
    let id: String
    let version: Int
    let place: String
    let entry: String
    let half: String
    let proof: String
    let sealed: String

    var wire: Server.Copy { Server.Copy(id: id, place: place, half: half, proof: proof, sealed: sealed) }
}

struct KeyMaking: Codable, Equatable {
    let keyId: String
    let root: Data
    let brought: Bool
    let replaces: String?
    var copy: MadeCopy?
}

struct CopyMaking: Codable, Equatable {
    let keyId: String
    let copy: MadeCopy
    let end: Ending
    let now: Bool
}

/// Something under way, written down before it starts, so a device that stops halfway goes on with the same one.
enum Making: Codable, Equatable {
    case key(KeyMaking)
    case copy(CopyMaking)
}

struct Local: Codable, Equatable {
    var v = 1
    /// The account's key as this device last knew it; nil when the account moved to one it can't open.
    var current: String?
    var keys: [HeldKey] = []
    var making: Making?

    var held: RootKey? { keys.first { $0.id == current }.map { RootKey(id: $0.id, root: $0.root) } }
    var older: [RootKey] { keys.filter { $0.id != current }.map { RootKey(id: $0.id, root: $0.root) } }

    /// The key added to what this device has: never over another with its id.
    func with(_ id: String, _ root: Data) throws -> Local {
        if let there = keys.first(where: { $0.id == id }) {
            guard there.root == root else { throw DirectKeysError("mismatch") }
            return self
        }
        var next = self
        next.keys.append(HeldKey(id: id, root: root))
        return next
    }

    /// A key the app brought, when the account went another way: it may have sealed something, so it stays, once.
    func beside(_ id: String, _ root: Data) throws -> Local { keys.contains { $0.root == root } ? self : try with(id, root) }
}

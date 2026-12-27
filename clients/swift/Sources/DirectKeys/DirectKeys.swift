import CryptoKit
import Foundation

/// A key that follows its person to a new device by itself, and that neither the server nor their cloud can open alone
/// (github.com/guillecura/direct-keys). The device makes a random root key and seals it with two random halves: one goes
/// to the person's own cloud (the iCloud Keychain), the other to your server, which hands it back only to a session that
/// signed in minutes ago, to a device that proves it holds the first.
///
/// Made once somebody has signed in:
///
///     let keys = DirectKeys(url: URL(string: "https://api.example.com/keys")!, userId: user.id) {
///         ["Authorization": "Bearer \(try await session.accessToken())"]
///     }
///
///     func show(_ answer: Opened) {
///         switch answer {
///         case .open(let open):
///             vault.key = open.key.derive("documents")         // a SymmetricKey for one use of the app's
///             if open.code == false { offerRecoveryCode() }
///         case .locked(let locked):
///             locked.code ? askForRecoveryCode() : explain(locked)   // then keys.restore(code:)
///         case .signIn: signInAgain()                          // then open() again
///         case .later: tryLater()
///         case .empty: break
///         }
///     }
///
///     // At each start, and after each sign-in.
///     let first = try await keys.open(create: !account.hasDocuments)
///     show(first)
///     if let check = first.check { show(try await check.value) }
///
/// The recovery code is shown once: `let draft = keys.newCode()`, show `draft.code`, and `try await keys.save(draft)`
/// when the person says they wrote it down.
///
/// The calls for one account wait for each other, however many of these the app makes in one process. Only a key that is on
/// the device already doesn't wait for anything: `open()` hands it over at once, and asks the server and the cloud
/// meanwhile.
public actor DirectKeys {
    /// The person's id: the same text the server's `authorize` gives, letter for letter, and for ever: with another one,
    /// neither the cloud nor the recovery code opens anything. A UUID goes in lower case, on every platform (Swift's
    /// `uuidString` is upper case).
    public nonisolated let userId: String
    nonisolated let server: Server
    nonisolated let device: any DeviceStore
    nonisolated let cloud: (any PersonalStore)?
    nonisolated let account: String
    nonisolated let patience: TimeInterval
    nonisolated let turns: Turns

    /// - Parameters:
    ///   - personal: the person's own cloud; nil where there is none.
    ///   - device: where this device keeps the key, one store for this account; the Keychain unless told otherwise.
    ///   - namespace: tells apart two servers with the same people and the same cloud: give a test build that talks to
    ///     another one its own (`staging`).
    ///   - patience: how long a cloud that doesn't answer is waited for, in seconds.
    ///   - headers: whatever the server's `authorize` reads, asked for at each request.
    public init(url: URL, userId: String, personal: (any PersonalStore)? = ICloudKeychain(), device: (any DeviceStore)? = nil,
                namespace: String = "default", session: URLSession = .shared, patience: TimeInterval = 20,
                headers: @escaping @Sendable () async throws -> [String: String]) {
        precondition(!userId.isEmpty, "a user id is 1 to 256 bytes of text")
        self.userId = userId
        self.server = Server(url: url, session: session, headers: headers)
        self.account = Format.accountTag(namespace: namespace, userId: userId)
        self.cloud = personal
        self.device = device ?? KeychainDeviceStore(account: account)
        self.patience = patience
        self.turns = Turns.of(self.device)
    }

    // MARK: What the app calls

    /// The account's key on this device: the one it holds, at once; or brought back with both halves; or the account's
    /// first. It never makes a key for an account that has one, nor for one whose cloud has a half of one.
    ///
    /// `create`: whether a first key may be made. False when the app knows that the account has sealed data already: a
    /// server that lost its table looks like a person's first day. `adopt`: a 32-byte key the app already has on this
    /// device, to be the account's root key; when the account has another, it comes back in `older`. Only a random one:
    /// what the server and the cloud keep to recognize it would let them guess a key that came from a password.
    public func open(create: Bool, adopt: Data? = nil) async throws -> Opened {
        precondition(adopt.map { $0.count == Format.keyBytes } ?? true, "a root key is 32 bytes")
        let brought = adopt.map { HeldKey(id: Format.keyId($0, userId: userId), root: Data($0)) }
        let local = try load()
        guard let mine = local.held else { return try await asked(create: create, adopt: brought) }
        // The key is here, and nobody has to say so first: not a network that swallows the request, nor a cloud that hangs.
        let check = Task { try await self.asked(create: create, adopt: brought) }
        let seen = brought.map { local.with($0.id, $0.root) } ?? local
        return .open(OpenKey(key: mine, how: .here, checked: false, problem: nil, personal: cloud == nil ? .none : .unknown, personalProblem: nil,
                             code: local.codeHeard, older: older(seen, nil, nil), check: check))
    }

    /// The key from the recovery code, as typed. Throws `code_incomplete`, `code_symbol` or `code_typo` before asking
    /// anybody, `code_wrong` when no key of the account opens with it, and `no_code` when the account has none.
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
                let (local, _, key, root) = try await self.withRoot()
                let place = self.place(key.keyId, Format.newId(), key.version + 1)
                let code = Server.Code(id: place.id, proof: Format.codeProof(draft.symbols, userId: self.userId, keyId: key.keyId, id: place.id).base64URL,
                                       sealed: try Format.seal(root, code: draft.symbols, at: place))
                // Written down first: if no answer comes, the app says it couldn't, and nobody knows what the person keeps.
                try self.save(local.on(key.keyId) { $0.asked = Array((($0.asked ?? []) + [place.id]).suffix(8)) })
                do {
                    let status = try self.checked(try await self.server.set(Server.NewCode(proof: self.proof(root), version: place.version, code: code)).status)
                    try self.save(try self.load().onPaper(key.keyId, place.id, at: status.key?.code?.createdAt ?? status.now, status).following(status))
                    return
                } catch let error as DirectKeysError where error.reason == "conflict" && attempt < Self.tries {
                    continue
                }
            }
        }
    }

    /// New halves for the same root key: nothing sealed with it changes. The copies this cloud opened wait 30 days and
    /// go, since the new half may take a while to reach the cloud. `everywhere`: every other copy too, in any cloud.
    /// `now`: they go at once, for a half that is in somebody else's hands; with both, so does what the server keeps of the
    /// older keys this device has. The new half may not have left this device yet, so without a recovery code `now` is
    /// refused (`no_code`), unless `withoutCode` says that it is known.
    public func rotate(everywhere: Bool = false, now: Bool = false, withoutCode: Bool = false) async throws {
        try await alone {
            let (local, status, key, _) = try await self.withRoot()
            if now, !withoutCode, !local.hasCode(key, status) { throw DirectKeysError("no_code") }
            let found = await self.halves(status)
            guard case .read(let matching, _, _, _, _) = found.seen else { throw DirectKeysError("personal_failed") }
            // A key given up goes before its time only for who has it, so for the ones here.
            let older = everywhere && now ? status.givenUp.compactMap { local.root($0.keyId) } : []
            let after = try await self.addCopy(local, status, Ending(copies: everywhere ? .all : .these(matching), now: now, drop: older.map(self.proof)))
            _ = try self.told(after.local, after.status)
            await self.clear(found, after.status)
        }
    }

    /// A new key for the account, when its own can't be opened any more. What that one sealed stays sealed: ask first. The
    /// server keeps it for 30 days, and until then it can be brought back.
    public func startOver() async throws -> Opened {
        let root = Format.random(Format.keyBytes)
        return try await opening(inHand: false, { l, s in
            let made = try await self.makeKey(l, s, root, brought: false, replaces: s.key?.keyId)
            return try await self.ready(made.local, made.status, .created)
        // If another device changes the key meanwhile, what it left is opened like any other: never given up in its turn.
        }, again: asIs)
    }

    /// Makes this key the account's again, in place of the one it has, which is given up in its turn: one of `older`, or
    /// the app's own (`RootKey(bytes:)`).
    public func takeBack(_ key: RootKey) async throws -> Opened {
        let (root, id) = (key.root, Format.keyId(key.root, userId: userId))
        return try await opening(inHand: false, { l, s in
            let was: OpenKey.How = l.root(id) == nil ? .adopted : .here
            if s.key?.keyId == id { return try await self.asIs(try self.save(l.using(id, root)), s) }
            if let current = s.key, s.givenUp.contains(where: { $0.keyId == id }) {
                // It comes back as it was, with its copies and its code.
                let status = try self.checked(try await self.server.set(Server.NewKey(proof: self.proof(root), copy: nil, replaces: current.keyId)).status)
                return try await self.ready(try self.save(l.using(id, root)), status, was)
            }
            let made = try await self.makeKey(l, s, root, brought: true, replaces: s.key?.keyId)
            return try await self.ready(made.local, made.status, was)
        }, again: asIs)
    }

    /// Opens the keys given up whose half is in this cloud, and answers as `open()` does, with them in `older`.
    public func openOlder() async throws -> Opened {
        let work = { (before: Local, status: Status) in
            var local = before
            let wanted = await self.halves(status).fitting.filter { half in half.keyId != status.key?.keyId && local.root(half.keyId) == nil }
            if !wanted.isEmpty {
                for key in try await self.release(wanted) { local = local.with(key.id, key.root) }
                try self.save(local)
            }
            return try await self.asIs(local, status)
        }
        return try await opening(inHand: true, work, again: work)
    }

    /// What the server has: the copies and where their halves are, the recovery code's date.
    public func status() async throws -> Status { try await alone { try await self.look() } }

    /// Takes the key off this device (a sign-out), unless it would be the last to have one: only the account's key, with a
    /// copy in use whose half is in this cloud or with its recovery code, can be had again, and not by one made while the
    /// server isn't the one this device knew (`behind`). **Look at the answer**: it may have done nothing. `evenIfLast` does
    /// it all the same.
    public func forget(evenIfLast: Bool = false) async throws -> Forgotten {
        try await alone {
            let before = try self.load()
            if !evenIfLast, !before.keys.isEmpty || before.making != nil {
                let (local, status): Known
                do { (local, status) = try await self.settle(before, try await self.look()) } catch is DirectKeysError { return .kept(last: []) }
                let found = await self.halves(status)
                // A way back that ends is no way back: neither a copy that waits to go, nor a key that was given up. Nor is one
                // made on a server that isn't the one this device knew: it goes with it if that one comes back.
                let stays = { (madeAt: Int) in
                    guard local.behind(status), let seen = local.seen else { return true }
                    return madeAt <= seen.at && madeAt < seen.away ?? status.now
                }
                let again = { (id: String) in
                    guard let key = status.key, key.keyId == id else { return false }
                    if let code = key.code, local.hasCode(key, status), stays(code.createdAt) { return true }
                    return key.copies.contains { copy in copy.endsAt == nil && stays(copy.createdAt) && found.fitting.contains { $0.id == copy.id } }
                }
                let lost = local.keys.filter { $0.unused != true && !again($0.id) }.map(\.id)
                if !lost.isEmpty { return .kept(last: found.seen == .unreadable && lost == [status.key?.keyId] ? [] : lost) }
            }
            try self.save(Local())
            return .done
        }
    }

    /// After the account was deleted: takes the key off this device, and every half under this account's name out of this
    /// cloud (another server's too, if it has the same people and wasn't given a namespace of its own). At a sign-out it is
    /// `forget()`, never this.
    ///
    /// `confirmed`: your server has answered that the account is deleted. Say true only then: a session that ended is also
    /// what is left when a deletion didn't go through. When false, the only word that will do is this server's own, `gone`;
    /// a session that ended is thrown (`unauthorized`). Either way it throws `not_deleted`, with nothing done, while the
    /// server has a key of the account's.
    public func erase(confirmed: Bool) async throws {
        try await alone {
            var status: Status?
            do {
                status = try await self.look()
            } catch let error as DirectKeysError where error.reason == "gone" || (error.reason == "unauthorized" && confirmed) {
                // `gone` is this server's own word. A session that ended isn't: a deletion that failed leaves one too.
            }
            if let status, status.key != nil || !confirmed { throw DirectKeysError("not_deleted") }
            try self.save(Local())
            guard let cloud = self.cloud else { return }
            let account = self.account
            do {
                for entry in try await self.patiently({ try await cloud.list(account: account) }) {
                    try await self.patiently { try await cloud.remove(id: entry.id, account: account) }
                }
            } catch {
                // They open nothing any more: the server destroyed the other halves.
                throw DirectKeysError("personal_failed")
            }
        }
    }

    // MARK: One thing at a time

    /// The calls for one account wait for each other: an actor alone lets another in at each `await`.
    private func alone<T: Sendable>(_ work: () async throws -> T) async rethrows -> T {
        await withCheckedContinuation { turns.take($0) }
        defer { turns.pass() }
        return try await work()
    }

    // MARK: This device

    static let tries = 4
    /// What one release may ask for.
    static let maxAsked = 8
    static let day = 86_400_000

    /// Answers after which what was sent is not there, and won't be: the server looked, and said no.
    static let refused = ["conflict", "wrong_proof", "too_many_copies", "too_many_keys", "last_way", "gone", "bad_request", "reauth_needed"]
    /// What the server says of the account or of the session, rather than of itself: never taken for a failure to read it.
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

    private nonisolated func proof(_ root: Data) -> String { Format.rootProof(root, userId: userId).base64URL }
    private nonisolated func proof(_ half: Format.Half) -> String { Format.halfProof(half.personal, userId: userId, keyId: half.keyId, id: half.id).base64URL }

    /// What the server says, remembered when there is news: the newest code of each key this device has, and how far it has
    /// got.
    private func told(_ local: Local, _ status: Status) throws -> Local {
        let next = local.hearing(status).following(status)
        return local.keys.isEmpty || next == local ? local : try save(next)
    }

    // MARK: The person's cloud

    struct Found {
        /// Against the copies of the account's key.
        var seen: Rules.Halves
        /// Every half that could be read.
        var halves: [Format.Half] = []
        /// Those that are of a copy the server has, of the account's key or of one given up, proven by the copy's check.
        var fitting: [Format.Half] = []
        /// Why it couldn't be read.
        var problem: (any Error)?
    }

    /// What a cloud answers, or `timeout` when it doesn't: nothing else has to wait with it.
    private nonisolated func patiently<T: Sendable>(_ work: @escaping @Sendable () async throws -> T) async throws -> T {
        try await inTime(patience, work)
    }

    /// The halves there, and how they stand against the copies the server has. Nothing is released to find out.
    private func halves(_ status: Status) async -> Found {
        guard let cloud else { return Found(seen: .noStore) }
        let (account, entries): (String, [PersonalEntry])
        do {
            account = self.account
            entries = try await patiently { [account] in try await cloud.list(account: account) }
        } catch {
            return Found(seen: .unreadable, problem: error)
        }
        let halves = entries.compactMap { Format.Half(entry: $0.text) }
        let fitting = halves.filter { half in
            guard let copy = status.keys.first(where: { $0.keyId == half.keyId })?.copies.first(where: { $0.id == half.id && $0.version == half.version }) else { return false }
            // The right names with another half would look like a way back that isn't: the check tells.
            return Format.check(Format.halfProof(half.personal, userId: userId, keyId: half.keyId, id: half.id)) == copy.check
        }
        let matching = fitting.filter { $0.keyId == status.key?.keyId }.map(\.id)
        let recent = halves.filter { !fitting.contains($0) && Rules.underWay($0.madeAt, now: status.now) }.count
        return Found(seen: .read(matching: matching, earlier: fitting.count - matching.count, others: halves.count - fitting.count, recent: recent, damaged: entries.count - halves.count),
                     halves: halves, fitting: fitting)
    }

    private enum Placed { case there, unseen(any Error), refused(any Error) }

    /// A half put in the cloud and read back from it: `there` to the letter, `unseen` when it was taken but doesn't show
    /// yet, `refused`.
    private func put(_ copy: MadeCopy) async -> Placed {
        guard let cloud else { return .refused(DirectKeysError("personal_failed")) }
        let (entry, account) = (PersonalEntry(id: copy.id, text: copy.entry), self.account)
        do {
            try await patiently { try await cloud.add(entry, account: account) }
        } catch {
            // One that didn't answer may have taken it: the same half is tried again later.
            return error as? PersonalStoreProblem == .timeout ? .unseen(error) : .refused(error)
        }
        do {
            return try await patiently { try await cloud.list(account: account) }.contains(entry) ? .there : .unseen(PersonalStoreProblem.pending)
        } catch {
            return .unseen(error)
        }
    }

    /// Takes a half out of the cloud: only one whose copy the server has just refused, or says that it destroyed. Any other
    /// stays, since alone it opens nothing.
    private func takeOut(_ id: String) async {
        guard let cloud else { return }
        let account = self.account
        try? await patiently { try await cloud.remove(id: id, account: account) }
    }

    /// Takes out what is left in the cloud of the copies that were destroyed.
    private func clear(_ found: Found, _ status: Status) async {
        for id in Rules.strays(found.halves.map(\.id), copies: status.keys.flatMap { $0.copies.map(\.id) }, ended: status.ended) { await takeOut(id) }
    }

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

    /// The half couldn't be put in the person's cloud, and why.
    private struct CloudFailed: Error { let why: any Error }

    /// The key being made, taken to the server: its half in the cloud first, so a copy the server has is one that opens.
    /// Only called while the server doesn't have the key.
    private func commitKey(_ before: Local, _ making: KeyMaking) async throws -> Known {
        var (local, m) = (before, making)
        if let copy = m.copy {
            if case .there = await put(copy) {} else {
                // Nowhere to put it now: the key goes without a copy, and one is added right after, or at the next start.
                m.copy = nil
                local.making = .key(m)
                try save(local)
            }
        }
        let answer: Server.Changed
        do {
            answer = try await server.set(Server.NewKey(proof: proof(m.root), copy: m.copy?.wire, replaces: m.replaces))
        } catch let error as DirectKeysError where Self.refused.contains(error.reason) && error.reason != "conflict" {
            // Refused: this one is over. A conflict isn't said to be until the server is looked at again.
            if let copy = m.copy { await takeOut(copy.id) }
            if m.brought { local = local.with(m.keyId, m.root) }
            local.making = nil
            try save(local)
            throw error
        }
        if let copy = m.copy { try prove(answer.copy, copy, m.keyId, m.root) }
        let status = try checked(answer.status)
        local = local.using(m.keyId, m.root)
        local.making = nil
        return (try save(local), status)
    }

    private func makeKey(_ before: Local, _ status: Status, _ root: Data, brought: Bool, replaces: String?) async throws -> Known {
        let id = Format.keyId(root, userId: userId)
        let making = KeyMaking(keyId: id, root: root, brought: brought, replaces: replaces, copy: try cloud.map { try newCopy(root, id, 1, madeAt: status.now, in: $0) })
        var local = before
        local.making = .key(making)
        return try await commitKey(try save(local), making)
    }

    /// The copy being made, taken to the server. Sent twice, it is answered the same: what the server kept, to be proven.
    private func commitCopy(_ before: Local, _ m: CopyMaking, _ ending: Ending) async throws -> Known {
        var local = before
        guard let root = local.root(m.keyId) else { throw DirectKeysError("no_key") }
        switch await put(m.copy) {
        case .there: break
        case .unseen(let why):
            // One that was taken but doesn't show yet is waited for: the next start goes on with this same copy.
            throw CloudFailed(why: why)
        case .refused(let why):
            local.making = nil
            try save(local)
            throw CloudFailed(why: why)
        }
        let answer: Server.Changed
        do {
            answer = try await server.add(Server.NewCopy(proof: proof(root), version: m.copy.version, copy: m.copy.wire, end: ending.copies, when: ending.now ? "now" : "later", drop: ending.drop))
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

    /// A copy with new halves, beside the others; those in `ending` go. Tried again over what another device changed
    /// meanwhile. Throws `personal_failed`, or for `ready` the cloud's own reason.
    private func addCopy(_ before: Local, _ now: Status, _ ending: Ending = .nothing) async throws -> Known {
        do {
            return try await addCopyOrWhy(before, now, ending)
        } catch is CloudFailed {
            throw DirectKeysError("personal_failed")
        }
    }

    private func addCopyOrWhy(_ before: Local, _ now: Status, _ ending: Ending) async throws -> Known {
        guard let cloud, let keyId = now.key?.keyId, let root = before.root(keyId) else { throw DirectKeysError("personal_failed") }
        var (local, status) = (before, now)
        for attempt in 1... {
            guard let key = status.key, key.keyId == keyId else { throw DirectKeysError("conflict", status: 409) }
            let making = CopyMaking(keyId: keyId, copy: try newCopy(root, keyId, key.version + 1, madeAt: status.now, in: cloud))
            local.making = .copy(making)
            try save(local)
            do {
                return try await commitCopy(local, making, ending)
            } catch let error as DirectKeysError where error.reason == "conflict" && attempt < Self.tries {
                (local, status) = (try load(), try await look())
            }
        }
        throw DirectKeysError("conflict", status: 409)
    }

    /// Finishes what a start before this one left halfway, or drops it when the account went another way. A copy that
    /// can't be finished now stays under way for the next start: a key in hand never waits for it. What the app was told
    /// had failed isn't done now: a rotation is finished by adding its copy, and ends no other. The half of what is dropped
    /// stays in the cloud unless it is sure that its copy will never be there: alone it opens nothing.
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
                        (local, status) = try await commitCopy(local, m, .nothing)
                    } else {
                        local.making = nil
                        try save(local)
                    }
                case .key(let m):
                    if let there = status.keys.first(where: { $0.keyId == m.keyId }) {
                        // It got there, and only the answer was lost: from here on the key is this device's, and its copy
                        // is proven like any other. Or another device brought the same key first, and the copy isn't
                        // there: one is added later.
                        let own = there.keyId == status.key?.keyId
                        local = local.with(m.keyId, m.root)
                        local.current = own ? m.keyId : nil
                        local.making = own ? m.copy.map { .copy(CopyMaking(keyId: m.keyId, copy: $0)) } : nil
                        try save(local)
                    } else if m.replaces == nil, status.key == nil {
                        (local, status) = try await commitKey(local, m)
                    } else {
                        // Another device's first key got there before this one, which can't any more. Or this was a start
                        // over that hasn't reached the server: it is asked for again or not at all, but it may still be on
                        // its way. Its key is kept, and never handed out as one.
                        if let copy = m.copy, m.replaces == nil { await takeOut(copy.id) }
                        local = local.with(m.keyId, m.root, unused: !m.brought)
                        local.making = nil
                        try save(local)
                    }
                }
            } catch is CloudFailed {
                return (try load(), status)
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

    // MARK: What is said to the app

    /// The account's other keys: those the server can still bring back, the last one given up first, and those only this
    /// device has.
    private nonisolated func older(_ local: Local, _ status: Status?, _ found: Found?) -> [OlderKey] {
        let there = (status?.givenUp ?? []).filter { $0.keyId != local.current }
        let here = local.keys.filter { key in key.id != local.current && key.unused != true && !there.contains { $0.keyId == key.id } }.reversed()
        return there.map { key in
            OlderKey(id: key.keyId, key: local.root(key.keyId).map { RootKey(id: key.keyId, root: $0) }, until: key.endsAt,
                     half: found?.fitting.contains { $0.keyId == key.keyId } ?? false, code: status.map { local.hasCode(key, $0) } ?? false)
        } + here.map { OlderKey(id: $0.id, key: RootKey(id: $0.id, root: $0.root), until: nil, half: false, code: false) }
    }

    private func locked(_ before: Local, _ status: Status, _ found: Found, _ why: LockedReason) throws -> Opened {
        let local = try told(before, status)
        return .locked(LockedKey(why: why, problem: local.behind(status) ? "behind" : nil, personalProblem: found.problem,
                                 code: status.keys.contains { local.hasCode($0, status) }, older: older(local, status, found)))
    }

    /// Says that the halves of the copies in use are here and good, once a day: or they would look like copies nobody uses.
    private func sayUsed(_ status: Status, _ found: Found) async {
        guard let key = status.key else { return }
        for copy in key.copies where copy.endsAt == nil && status.now - max(copy.createdAt, copy.releasedAt ?? 0, copy.usedAt ?? 0) >= Self.day {
            guard let half = found.fitting.first(where: { $0.id == copy.id && $0.keyId == key.keyId }) else { continue }
            // If it can't, it says so tomorrow.
            try? await server.used(Server.Asked(id: copy.id, proof: proof(half)))
        }
    }

    /// The key is here. Its copies are looked after too, but nothing that goes wrong with them may stand in its way.
    private func ready(_ before: Local, _ now: Status?, _ how: OpenKey.How, _ seen: Found? = nil, problem: String? = nil) async throws -> Opened {
        var (local, status, found) = (before, now, seen)
        var personal: OpenKey.Personal = cloud == nil ? .none : now == nil ? .unknown : .failed
        var why: (any Error)?
        if let known = now, let key = known.key, cloud != nil {
            do {
                let there: Found = if let seen { seen } else { await halves(known) }
                (found, why) = (there, there.problem)
                // One under way is finished before another is made, or a cloud that is slow to show them would fill up.
                let next = local.making != nil ? .leave : Rules.copyStep(halves: there.seen, copies: key.copies.map { ($0.id, $0.endsAt) }, now: known.now)
                switch next {
                case .leave: why = why ?? PersonalStoreProblem.pending
                case .add: (local, status) = try await addCopyOrWhy(local, known, .nothing)
                case .keep: await sayUsed(known, there)
                }
                if next != .leave, let status {
                    personal = next == .add ? .added : .kept
                    // A copy works, so what is left of those that were destroyed can go.
                    await clear(there, status)
                }
            } catch let error as CloudFailed {
                why = error.why
                local = try load()
            } catch let error as DirectKeysError where error.reason != "storage_failed" {
                why = error
                local = try load()
            }
        }
        if let status { local = try told(local, status) }
        guard let held = local.held else { throw DirectKeysError("no_key") }
        let behind = status.map(local.behind) ?? false
        return .open(OpenKey(key: held, how: how, checked: now != nil, problem: problem ?? (behind ? "behind" : nil), personal: personal, personalProblem: why,
                             code: status.flatMap { s in s.key.map { local.hasCode($0, s) } } ?? local.codeHeard, older: older(local, status, found), check: nil))
    }

    // MARK: Opening

    /// The keys behind those halves: each half's copy asked for with the proof of holding it, and opened with both.
    private func release(_ halves: [Format.Half]) async throws -> [(id: String, root: Data)] {
        let asked = halves.prefix(Self.maxAsked)
        let answer = try await server.release(Server.Release(copies: asked.map { Server.Asked(id: $0.id, proof: proof($0)) }, codes: []))
        var out: [(id: String, root: Data)] = []
        for half in asked {
            // Every field but half B and the seal is the half's own, from the person's cloud: the server can't say which
            // copy this is, and the key's id, which comes from the key, says that it is the one the half was made for.
            guard let copy = answer.copies.first(where: { $0.id == half.id }), let sealed = copy.sealed,
                  let other = copy.half.flatMap({ Data(base64URL: $0, count: Format.keyBytes) }),
                  let root = Format.open(sealed, personal: half.personal, server: other, at: place(half.keyId, half.id, half.version)),
                  Format.keyId(root, userId: userId) == half.keyId, !out.contains(where: { $0.id == half.keyId }) else { continue }
            out.append((half.keyId, root))
        }
        return out
    }

    private func asked(create: Bool, adopt: HeldKey?) async throws -> Opened {
        let decide = { (l: Local, s: Status) in try await self.decide(l, s, create: create, adopt: adopt) }
        return try await opening(inHand: true, decide, again: decide)
    }

    /// What this device has and the server says, as they are: for when another device changed the account in between.
    private func asIs(_ local: Local, _ status: Status) async throws -> Opened { try await decide(local, status, create: false, adopt: nil) }

    private func decide(_ before: Local, _ status: Status, create: Bool, adopt: HeldKey?) async throws -> Opened {
        var local = before
        if let held = local.held, local.forgotten(status) {
            local = try told(local, status)
            if let adopt, local.root(adopt.id) == nil { local = try save(local.with(adopt.id, adopt.root)) }
            return .open(OpenKey(key: held, how: .here, checked: false, problem: "behind", personal: cloud == nil ? .none : .unknown, personalProblem: nil,
                                 code: nil, older: older(local, status, nil), check: nil))
        }
        // The account's key may be an earlier one here: another device took it back, or the server was another for a while.
        if let key = status.key, local.current != key.keyId, let back = local.root(key.keyId) { local = try save(local.using(key.keyId, back)) }
        var mine = local.held
        // The account went on to another key: from now on the one here is an earlier one, whatever comes next. The other
        // may be the one the app brings.
        if let held = mine, let key = status.key, held.id != key.keyId {
            local.current = nil
            try save(local)
            if adopt?.id == key.keyId { mine = nil }
        }
        let found = await halves(status)
        // The app's own key is the first of an account that has none; not of one whose cloud says that it had another.
        let strange: Bool = if case .read(_, _, _, _, let damaged) = found.seen { damaged > 0 || found.halves.contains { $0.keyId != adopt?.id } } else { false }
        let own = mine.map { HeldKey(id: $0.id, root: $0.root) } ?? (status.key != nil || !strange ? adopt : nil)
        // And when the account has another, the app's stays here, among the older ones.
        if let adopt, adopt.id != (status.key?.keyId ?? own?.id), local.root(adopt.id) == nil { local = try save(local.with(adopt.id, adopt.root)) }
        let here: Rules.Here = own == nil ? .none : own?.id == status.key?.keyId ? .same : .other
        switch Rules.step(here: here, account: status.key == nil ? .none : .key, halves: found.seen, create: create) {
        case .use:
            guard let own else { throw DirectKeysError("offline") }
            if local.current != own.id { local = try save(local.using(own.id, own.root)) }
            return try await ready(local, status, mine == nil ? .adopted : .here, found)
        case .publish:
            guard let own else { throw DirectKeysError("offline") }
            // The server lost it, and is told so to the app; or the app brings one.
            let made = try await makeKey(local, status, own.root, brought: true, replaces: nil)
            return try await ready(made.local, made.status, mine == nil ? .adopted : .here, problem: mine == nil ? nil : "behind")
        case .create:
            let made = try await makeKey(local, status, Format.random(Format.keyBytes), brought: false, replaces: nil)
            return try await ready(made.local, made.status, .created)
        case .empty:
            return .empty(older: older(local, status, found))
        case .release(let ids):
            // The account's own first; those of keys given up come along if there is room.
            let its = { (half: Format.Half) in ids.contains(half.id) }
            let opened = try await release(found.fitting.filter(its) + found.fitting.filter { half in !its(half) && local.root(half.keyId) == nil })
            for key in opened { local = local.with(key.id, key.root) }
            if let key = status.key, opened.contains(where: { $0.id == key.keyId }) {
                local.current = key.keyId
                return try await ready(try save(local), status, .restored, found)
            }
            if !opened.isEmpty { try save(local) }
            return try locked(local, status, found, .mismatch)
        case .locked(let why):
            return try locked(local, status, found, why)
        case .wait:
            // The server was read, so it is another device making the account's first key: there will be one in a moment.
            throw DirectKeysError("under_way", passing: true)
        }
    }

    private func restore(symbols: String, _ before: Local, _ status: Status) async throws -> Opened {
        var local = before
        let keys = status.keys.compactMap { key in key.code.map { (key: key, at: place(key.keyId, $0.id, $0.version), made: $0.createdAt) } }.prefix(Self.maxAsked)
        guard !keys.isEmpty else { throw DirectKeysError("no_code") }
        let answer = try await server.release(Server.Release(
            copies: [], codes: keys.map { Server.Asked(id: $0.at.id, proof: Format.codeProof(symbols, userId: userId, keyId: $0.key.keyId, id: $0.at.id).base64URL) }))
        var opened: [String] = []
        for (key, at, made) in keys {
            guard let sealed = answer.codes.first(where: { $0.id == at.id })?.sealed, let root = Format.open(sealed, code: symbols, at: at),
                  Format.keyId(root, userId: userId) == key.keyId else { continue }
            opened.append(key.keyId)
            local = local.with(key.keyId, root).onPaper(key.keyId, at.id, at: made, status)
        }
        guard !opened.isEmpty else { throw DirectKeysError("code_wrong") }
        if let own = status.key?.keyId, opened.contains(own) {
            local.current = own
            return try await ready(try save(local), status, .code)
        }
        // The code of a key given up opens that one, kept among the older; the account's own is still to be opened another
        // way.
        return try await asIs(try save(local), status)
    }

    /// Runs `work` with what this device has and what the server says, and turns what can't be done now into a state.
    /// When another device changes the account in between, `again` runs over what that left. With `inHand`, a server that
    /// can't be read, or a session that ended, leaves the key this device has, unchecked.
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
                if error.reason == "storage_failed" { throw error }
                let local = try self.load()
                if error.reason == "reauth_needed" { return .signIn(older: self.older(local, nil, nil)) }
                guard error.passing || error.reason == "unauthorized" else { throw error }
                let here: Rules.Here = inHand && local.held != nil ? .other : .none
                if case .use = Rules.step(here: here, account: .unknown, halves: .unreadable, create: false) {
                    return try await self.ready(local, nil, .here, problem: error.reason)
                }
                let older = self.older(local, nil, nil)
                return error.reason == "unauthorized" ? .signIn(older: older) : .later(reason: error.reason, retryAfter: error.retryAfter, older: older)
            }
        }
    }

    /// For what needs the account's key on this device: it, and the server's status.
    private func withRoot() async throws -> (local: Local, status: Status, key: Status.Key, root: Data) {
        let (local, status) = try await settle(try load(), try await look())
        guard let key = status.key, local.current == key.keyId, let root = local.root(key.keyId) else { throw DirectKeysError("no_key") }
        return (local, status, key, root)
    }
}

/// A recovery code just made, to show once. It opens nothing until `DirectKeys.save(_:)`.
public struct RecoveryDraft: Sendable {
    let symbols: String
    /// Six groups of five: `7K2QX-9MZ4T-…`.
    public var code: String { RecoveryCode.write(symbols) }
}

extension RecoveryDraft: CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    /// Without the code, so one in a log opens nobody's key.
    public var description: String { "RecoveryDraft" }
    public var debugDescription: String { description }
    public var customMirror: Mirror { Mirror(self, children: EmptyCollection<Mirror.Child>()) }
}

// MARK: What this device keeps

struct HeldKey: Codable, Equatable {
    /// A recovery code: when it was made (the server's clock), and the name of the server's last change when it was heard of.
    struct Paper: Codable, Equatable {
        let id: String
        let at: Int
        let mark: String
    }

    let id: String
    let root: Data
    /// The newest recovery code of it that this device has heard of.
    var code: Paper?
    /// Codes this device sent, and never heard whether they were taken: nobody knows if they are on the person's paper.
    var asked: [String]?
    /// Made for a request the server never answered. It sealed nothing, and is kept in case that got there.
    var unused: Bool?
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
}

extension HeldKey: Discreet { var shown: String { "HeldKey(id: \(id))" } }
extension MadeCopy: Discreet { var shown: String { "MadeCopy(id: \(id))" } }
extension KeyMaking: Discreet { var shown: String { "KeyMaking(keyId: \(keyId))" } }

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
    /// The last this device saw of the server it knows.
    var seen: Rules.LastSeen?

    var held: RootKey? { keys.first { $0.id == current }.map { RootKey(id: $0.id, root: $0.root) } }
    func root(_ id: String) -> Data? { keys.first { $0.id == id }?.root }

    /// The key added to what this device has; `unused` until it is known to be somebody's.
    func with(_ id: String, _ root: Data, unused: Bool = false) -> Local {
        var next = self
        if let at = keys.firstIndex(where: { $0.id == id }) {
            if !unused { next.keys[at].unused = nil }
        } else {
            next.keys.append(HeldKey(id: id, root: root, unused: unused ? true : nil))
        }
        return next
    }

    /// The same, and it is the account's.
    func using(_ id: String, _ root: Data) -> Local {
        var next = with(id, root)
        next.current = id
        return next
    }

    /// The same, with that key changed.
    func on(_ id: String, _ change: (inout HeldKey) -> Void) -> Local {
        var next = self
        if let at = keys.firstIndex(where: { $0.id == id }) { change(&next.keys[at]) }
        return next
    }

    /// The server doesn't go on from what this device saw: a backup took its place, or another server.
    func behind(_ status: Status) -> Bool { !Rules.goesOn(seen, change: status.change, marks: status.marks) }

    /// The key in use here is nowhere on the server, which has had the one it shows since before this device last looked: it
    /// was given this one, and lost it. So the account's key is still this one, and nothing is done with a server that
    /// doesn't know.
    func forgotten(_ status: Status) -> Bool {
        guard let seen, let held, let key = status.key else { return false }
        return key.since <= seen.at && !status.keys.contains { $0.keyId == held.id }
    }

    /// Whether the recovery code the server has of that key is one the person has on paper: the last this device has heard
    /// of, or one that came after it, there or by the clock. A server that went back may show one that was replaced; and one
    /// this device sent, and never heard whether it was taken, may have been thrown away.
    func hasCode(_ key: Status.Key, _ status: Status) -> Bool {
        guard let code = key.code else { return false }
        guard let mine = keys.first(where: { $0.id == key.keyId }) else { return true }
        if mine.asked?.contains(code.id) == true { return false }
        guard let last = mine.code else { return true }
        return code.id == last.id || status.marks.contains(last.mark) || code.createdAt > last.at
    }

    /// The same from what this device last heard, before anybody is asked.
    var codeHeard: Bool? { keys.first { $0.id == current }?.code != nil ? true : seen == nil ? nil : false }

    /// The person has this one: they saved it here, or just typed it.
    func onPaper(_ key: String, _ id: String, at: Int, _ status: Status) -> Local {
        on(key) { held in
            held.code = HeldKey.Paper(id: id, at: at, mark: status.marks.last ?? "")
            held.asked = held.asked?.filter { $0 != id }
        }
    }

    /// With the newest code of each key this device has.
    func hearing(_ status: Status) -> Local {
        status.keys.reduce(self) { next, key in
            guard let code = key.code, hasCode(key, status), keys.first(where: { $0.id == key.keyId })?.code?.id != code.id else { return next }
            return next.onPaper(key.keyId, code.id, at: code.createdAt, status)
        }
    }

    /// With how far the server has got.
    func following(_ status: Status) -> Local {
        var next = self
        next.seen = Rules.follow(seen, now: status.now, change: status.change, marks: status.marks)
        return next
    }
}

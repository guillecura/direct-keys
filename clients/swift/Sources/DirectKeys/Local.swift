import Foundation

// What this device keeps, in the one blob of its store: a format too (docs/FORMAT.md), the same in the three clients, which
// read each other's (vectors/kept.json). A text outlives the version that wrote it, so whatever isn't a key and can't be
// understood is dropped: what this device remembers of the server and of the paper is heard again at the next look. Never a
// key: one that can't be read leaves the whole of it as it is.

/// A key as this device keeps it.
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
    var asked: [String] = []
    /// Made for a request the server never answered. It sealed nothing, and is kept in case that got there.
    var unused = false
    /// It was the account's on the server this device knew, or this device made it so in the place of another:
    /// `Rules.stands`.
    var known = false
    /// It is the first that the account had on that server, and since when it is the account's.
    var first: Int?

    init(id: String, root: Data, unused: Bool = false) {
        (self.id, self.root, self.unused) = (id, root, unused)
    }

    enum CodingKeys: String, CodingKey { case id, root, code, asked, unused, known, first }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        (id, root) = (try c.id(.id), try c.root(.root))
        code = c.maybe(.code)
        asked = c.maybe(.asked) ?? []
        (unused, known, first) = (c.maybe(.unused) ?? false, c.maybe(.known) ?? false, c.maybe(.first))
    }

    func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(root.base64URL, forKey: .root)
        try c.encodeIfPresent(code, forKey: .code)
        if !asked.isEmpty { try c.encode(asked, forKey: .asked) }
        if unused { try c.encode(true, forKey: .unused) }
        if known { try c.encode(true, forKey: .known) }
        try c.encodeIfPresent(first, forKey: .first)
    }
}

extension HeldKey.Paper {
    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(id: try c.id(.id), at: try c.decode(Int.self, forKey: .at), mark: c.maybe(.mark) ?? "")
    }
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
    var isWhole: Bool { Format.isId(id) && version > 0 }
}

struct KeyMaking: Equatable {
    let keyId: String
    let root: Data
    /// The app had it, or this device did: it may have sealed something already.
    let brought: Bool
    /// The account's key that it takes the place of; nil when there was none.
    let replaces: String?
    var copy: MadeCopy?
}

struct CopyMaking: Equatable {
    let keyId: String
    let copy: MadeCopy
}

extension HeldKey: Discreet { var shown: String { "HeldKey(id: \(id))" } }
extension MadeCopy: Discreet { var shown: String { "MadeCopy(id: \(id))" } }
extension KeyMaking: Discreet { var shown: String { "KeyMaking(keyId: \(keyId))" } }

/// Something under way, written down before it starts, so a device that stops halfway goes on with the same one.
enum Making: Encodable, Equatable {
    case key(KeyMaking)
    case copy(CopyMaking)

    enum CodingKeys: String, CodingKey { case what, keyId, root, brought, replaces, copy }

    func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .key(let m):
            try c.encode("key", forKey: .what)
            try c.encode(m.keyId, forKey: .keyId)
            try c.encode(m.root.base64URL, forKey: .root)
            try c.encode(m.brought, forKey: .brought)
            try c.encode(m.replaces, forKey: .replaces)
            try c.encode(m.copy, forKey: .copy)
        case .copy(let m):
            try c.encode("copy", forKey: .what)
            try c.encode(m.keyId, forKey: .keyId)
            try c.encode(m.copy, forKey: .copy)
        }
    }
}

struct Local: Codable, Equatable {
    /// The account's key as this device last knew it; nil when the account moved to one it can't open.
    var current: String?
    var keys: [HeldKey] = []
    var making: Making?
    /// The last this device saw of the server it knows.
    var seen: Rules.LastSeen?

    enum CodingKeys: String, CodingKey { case v, current, keys, making, seen }

    func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(1, forKey: .v)
        try c.encode(current, forKey: .current)
        try c.encode(keys, forKey: .keys)
        try c.encode(making, forKey: .making)
        try c.encode(seen, forKey: .seen)
    }

    var held: RootKey? { using.map { RootKey(id: $0.id, root: $0.root) } }
    private var using: HeldKey? { keys.first { $0.id == current } }
    func root(_ id: String) -> Data? { keys.first { $0.id == id }?.root }

    /// The key added to what this device has; `unused` until it is known to be somebody's.
    func with(_ id: String, _ root: Data, unused: Bool = false) -> Local {
        var next = self
        if let at = keys.firstIndex(where: { $0.id == id }) {
            if !unused { next.keys[at].unused = false }
        } else {
            next.keys.append(HeldKey(id: id, root: root, unused: unused))
        }
        return next
    }

    /// The same, and it is the account's.
    func using(_ id: String, _ root: Data) -> Local {
        var next = with(id, root)
        next.current = id
        return next
    }

    /// The same, by what the person did on this device: it is the account's, whatever a server that never heard of it shows.
    func choosing(_ id: String, _ root: Data) -> Local {
        using(id, root).on(id) { ($0.known, $0.first) = (true, nil) }
    }

    /// The key that this device has just made the account's: chosen, when it was in the place of another.
    func made(_ m: KeyMaking) -> Local { m.replaces == nil ? using(m.keyId, m.root) : choosing(m.keyId, m.root) }

    /// The same, with that key changed.
    func on(_ id: String, _ change: (inout HeldKey) -> Void) -> Local {
        var next = self
        if let at = keys.firstIndex(where: { $0.id == id }) { change(&next.keys[at]) }
        return next
    }

    /// The server doesn't go on from what this device saw: a backup took its place, or another server.
    func behind(_ status: Status) -> Bool { !Rules.goesOn(seen, change: status.change, marks: status.marks) }

    /// The key in use here is nowhere on the server, which never had it, or lost it (`Rules.stands`): so the account's key is
    /// still this one, and nothing is done with a server that doesn't know.
    func forgotten(_ status: Status) -> Bool {
        guard let mine = using, let key = status.key else { return false }
        return !status.keys.contains { $0.keyId == mine.id } && !status.endedKeys.contains(mine.id)
            && Rules.stands(known: mine.known, first: mine.first, seen, since: key.since)
    }

    /// The server's keys that aren't the one in use here: those given up, and first of all its own when it has forgotten
    /// this one.
    func others(_ status: Status) -> [Status.Key] { (forgotten(status) ? status.keys : status.givenUp).filter { $0.keyId != current } }

    /// Whether the recovery code the server has of that key is one the person has on paper: the last this device has heard
    /// of, or one that came after it, there or by the clock. A server that went back may show one that was replaced; and one
    /// this device sent, and never heard whether it was taken, may have been thrown away.
    func hasCode(_ key: Status.Key, _ status: Status) -> Bool {
        guard let code = key.code else { return false }
        guard let mine = keys.first(where: { $0.id == key.keyId }) else { return true }
        if mine.asked.contains(code.id) { return false }
        guard let last = mine.code else { return true }
        return code.id == last.id || status.marks.contains(last.mark) || code.createdAt > last.at
    }

    /// The same from what this device last heard, before anybody is asked.
    var codeHeard: Bool? { using?.code != nil ? true : seen == nil ? nil : false }

    /// The person has this one: they saved it here, or just typed it.
    func onPaper(_ key: String, _ id: String, at: Int, _ status: Status) -> Local {
        on(key) { held in
            held.code = HeldKey.Paper(id: id, at: at, mark: status.marks.last ?? "")
            held.asked.removeAll { $0 == id }
        }
    }

    /// With how far the server has got.
    func following(_ status: Status) -> Local {
        var next = self
        let ways = status.key.map { key in (key.code.map { [$0.id] } ?? []) + key.copies.filter { $0.endsAt == nil }.map(\.id) } ?? []
        next.seen = Rules.follow(seen, now: status.now, change: status.change, marks: status.marks, ways: ways)
        return next
    }

    /// After hearing the server: how far it has got, the newest code of each key this device has, and which one is the
    /// account's, if this is the server it knows; and since when, if that is the first the account has had there.
    func hearing(_ status: Status) -> Local {
        let next = status.keys.reduce(following(status)) { next, key in
            guard let code = key.code, hasCode(key, status), keys.first(where: { $0.id == key.keyId })?.code?.id != code.id else { return next }
            return next.onPaper(key.keyId, code.id, at: code.createdAt, status)
        }
        guard let own = status.key, !next.behind(status) else { return next }
        let first = status.givenUp.isEmpty && status.endedKeys.isEmpty ? own.since : nil
        return next.on(own.keyId) { if !$0.known { ($0.known, $0.first) = (true, first) } }
    }
}

extension Local {
    /// Throws for another version's, or for a key that can't be read: that is never "no key", and is never written over.
    init(from decoder: any Decoder) throws {
        self.init()
        let c = try decoder.container(keyedBy: CodingKeys.self)
        guard try c.decode(Int.self, forKey: .v) == 1 else { throw DecodingError.dataCorruptedError(forKey: .v, in: c, debugDescription: "another version's") }
        keys = try c.decode([HeldKey].self, forKey: .keys)
        seen = c.maybe(.seen)
        if let m = try? c.nestedContainer(keyedBy: Making.CodingKeys.self, forKey: .making) {
            let copy = (m.maybe(.copy) as MadeCopy?).flatMap { $0.isWhole ? $0 : nil }
            if m.contains(.root) {
                let (id, root, brought) = (try m.id(.keyId), try m.root(.root), m.maybe(.brought) as Bool?)
                let (none, replaces) = ((try? m.decodeNil(forKey: .replaces)) ?? false, try? m.id(.replaces))
                if let brought, none || replaces != nil {
                    making = .key(KeyMaking(keyId: id, root: root, brought: brought, replaces: replaces, copy: copy))
                } else if self.root(id) == nil {
                    // How it was to be finished can't be understood, and the key can: it stays.
                    keys.append(HeldKey(id: id, root: root, unused: brought == false))
                }
            } else if let copy, let id = try? m.id(.keyId), self.root(id) != nil {
                making = .copy(CopyMaking(keyId: id, copy: copy))
            }
        }
        current = (c.maybe(.current) as String?).flatMap { root($0) == nil ? nil : $0 }
    }
}

extension KeyedDecodingContainer {
    /// What is there, if it can be understood.
    func maybe<T: Decodable>(_ key: Key) -> T? { (try? decodeIfPresent(T.self, forKey: key)) ?? nil }

    func id(_ key: Key) throws -> String {
        let id = try decode(String.self, forKey: key)
        guard Format.isId(id) else { throw DecodingError.dataCorruptedError(forKey: key, in: self, debugDescription: "not an id") }
        return id
    }

    /// A root key, in base64url; or in the base64 that this client wrote before 0.1.0.
    func root(_ key: Key) throws -> Data {
        let text = try decode(String.self, forKey: key)
        guard let root = Data(base64URL: text, count: Format.keyBytes) ?? Data(base64Encoded: text), root.count == Format.keyBytes else {
            throw DecodingError.dataCorruptedError(forKey: key, in: self, debugDescription: "not a key")
        }
        return root
    }
}

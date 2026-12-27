import CryptoKit
import Foundation

/// The format, version 1 (docs/FORMAT.md): how the root key is sealed by two halves, and by a recovery code; what
/// proves holding a half, a code or the root key without giving it; and how a half is written in the person's cloud.
/// The server's TypeScript and the Android client do the same byte for byte, and vectors/v1.json holds the three to it.
///
/// Everything is CryptoKit's: HKDF-SHA-256, AES-256-GCM, SHA-256 and its random keys.
enum Format {
    /// The root key, each half, a proof and a check: 32 bytes.
    static let keyBytes = 32
    /// An id: 16 bytes, 22 characters of base64url. A copy's and a code's are random; a key's comes from the key (`keyId`).
    static let idBytes = 16
    /// A nonce, the sealed key and its tag.
    static let sealedBytes = 12 + 32 + 16
    static let sealedPrefix = "dk1."
    static let entryPrefix = "dk1a"
    static let salt = Data("direct-keys/v1".utf8)

    static func random(_ count: Int) -> Data {
        SymmetricKey(size: SymmetricKeySize(bitCount: count * 8)).withUnsafeBytes { Data($0) }
    }

    static func newId() -> String { random(idBytes).base64URL }
    static func isId(_ text: String) -> Bool { Data(base64URL: text, count: idBytes) != nil }

    /// What a key is for, as bytes: a label and its fields, each with its length in front (four bytes, big-endian), so
    /// no two lists of fields are ever the same bytes.
    static func context(_ label: String, _ fields: [String]) -> Data {
        var out = Data()
        for field in ["direct-keys/v1/\(label)"] + fields {
            let bytes = Data(field.utf8)
            withUnsafeBytes(of: UInt32(bytes.count).bigEndian) { out.append(contentsOf: $0) }
            out.append(bytes)
        }
        return out
    }

    static func hkdf(_ secret: Data, info: Data, count: Int = 32, salt: Data = Format.salt) -> Data {
        HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: secret), salt: salt, info: info, outputByteCount: count)
            .withUnsafeBytes { Data($0) }
    }

    static func sha256(_ data: Data) -> Data { Data(SHA256.hash(data: data)) }

    /// AES-256-GCM: the nonce, the ciphertext and the tag. The nonce is random unless a test fixes it.
    static func sealBox(_ plain: Data, key: Data, aad: Data, nonce: Data? = nil) throws -> Data {
        let key = SymmetricKey(data: key)
        let box = if let nonce {
            try AES.GCM.seal(plain, using: key, nonce: AES.GCM.Nonce(data: nonce), authenticating: aad)
        } else {
            try AES.GCM.seal(plain, using: key, authenticating: aad)
        }
        return Data(box.nonce) + box.ciphertext + box.tag
    }

    /// What `sealBox` sealed; nil when the key, the associated data or a single bit is another.
    static func openBox(_ box: Data, key: Data, aad: Data) -> Data? {
        guard let box = try? AES.GCM.SealedBox(combined: box) else { return nil }
        return try? AES.GCM.open(box, using: SymmetricKey(data: key), authenticating: aad)
    }

    /// A sealed root key's place: whose it is, which key, which copy (or code) of it, and at which change of the
    /// account's.
    struct Place {
        let userId: String
        let keyId: String
        /// The copy's id, or the recovery code's.
        let id: String
        let version: Int

        func context(_ label: String) -> Data { Format.context(label, [userId, keyId, id, String(version)]) }
    }

    // MARK: Sealed by two halves

    /// HKDF-SHA-256 over both halves, the person's first. One alone, or the two swapped, gives another key.
    static func wrappingKey(personal: Data, server: Data, at place: Place) -> Data {
        precondition(personal.count == keyBytes && server.count == keyBytes, "a half is 32 bytes")
        return hkdf(personal + server, info: place.context("halves"))
    }

    static func seal(_ root: Data, personal: Data, server: Data, at place: Place, nonce: Data? = nil) throws -> String {
        precondition(root.count == keyBytes, "a root key is 32 bytes")
        let key = wrappingKey(personal: personal, server: server, at: place)
        return sealedPrefix + (try sealBox(root, key: key, aad: place.context("root"), nonce: nonce)).base64URL
    }

    /// The root key, or nil: another half, another person, another copy or version, or a bit changed.
    static func open(_ sealed: String, personal: Data, server: Data, at place: Place) -> Data? {
        guard let box = sealedBytes(sealed), personal.count == keyBytes, server.count == keyBytes else { return nil }
        return openBox(box, key: wrappingKey(personal: personal, server: server, at: place), aad: place.context("root"))
    }

    // MARK: Sealed by the recovery code

    /// The key a recovery code gives: HKDF over its 26 symbols. The code carries 130 random bits, so there is no
    /// guesser to slow down with a password hash.
    static func codeKey(_ symbols: String, at place: Place) -> Data {
        hkdf(Data(symbols.utf8), info: place.context("code"))
    }

    static func seal(_ root: Data, code symbols: String, at place: Place, nonce: Data? = nil) throws -> String {
        precondition(root.count == keyBytes, "a root key is 32 bytes")
        return sealedPrefix + (try sealBox(root, key: codeKey(symbols, at: place), aad: place.context("root-by-code"), nonce: nonce)).base64URL
    }

    static func open(_ sealed: String, code symbols: String, at place: Place) -> Data? {
        guard let box = sealedBytes(sealed) else { return nil }
        return openBox(box, key: codeKey(symbols, at: place), aad: place.context("root-by-code"))
    }

    private static func sealedBytes(_ sealed: String) -> Data? {
        guard sealed.hasPrefix(sealedPrefix) else { return nil }
        return Data(base64URL: String(sealed.dropFirst(sealedPrefix.count)), count: sealedBytes)
    }

    // MARK: Proofs

    /// A proof of holding a secret without giving it: a value derived from it one way, for one place. The server keeps
    /// its SHA-256 (`check`).
    static func halfProof(_ personal: Data, userId: String, keyId: String, id: String) -> Data {
        hkdf(personal, info: context("proof/half", [userId, keyId, id]))
    }

    static func codeProof(_ symbols: String, userId: String, keyId: String, id: String) -> Data {
        hkdf(Data(symbols.utf8), info: context("proof/code", [userId, keyId, id]))
    }

    static func rootProof(_ root: Data, userId: String) -> Data { hkdf(root, info: context("proof/root", [userId])) }

    static func check(_ proof: Data) -> String { sha256(proof).base64URL }

    /// A key's id: the first 16 bytes of its proof's SHA-256. It comes from the key and nobody chooses it, so the same key
    /// is never there under two ids, nor two keys under one.
    static func keyId(_ root: Data, userId: String) -> String { sha256(rootProof(root, userId: userId)).prefix(idBytes).base64URL }

    // MARK: The app's own keys, and the person's cloud

    static func appKey(_ root: Data, name: String) -> Data { hkdf(root, info: context("app", [name])) }

    /// The name a person's halves go under in their cloud: a hash, so the entry says nothing of whose account it is.
    static func accountTag(namespace: String, userId: String) -> String {
        sha256(context("account", [namespace, userId])).prefix(idBytes).base64URL
    }

    /// Half A as it is kept in the person's cloud: which copy it opens, when it was made (the server's clock,
    /// milliseconds), and the half.
    struct Half: Equatable {
        let keyId: String
        let id: String
        let version: Int
        let madeAt: Int
        let personal: Data

        /// One line of text, with a checksum that tells a damaged entry from one that belongs to another copy.
        var entry: String {
            let body = [entryPrefix, keyId, id, String(version), String(madeAt), personal.base64URL].joined(separator: ".")
            return "\(body).\(Self.checksum(body))"
        }

        init(keyId: String, id: String, version: Int, madeAt: Int, personal: Data) {
            self.keyId = keyId
            self.id = id
            self.version = version
            self.madeAt = madeAt
            self.personal = personal
        }

        /// Nil for an entry cut short, altered, or of a format this version doesn't know.
        init?(entry: String) {
            let parts = entry.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
            guard parts.count == 7, parts[0] == entryPrefix, Self.checksum(parts[0..<6].joined(separator: ".")) == parts[6],
                  isId(parts[1]), isId(parts[2]), let version = Self.number(parts[3]), version > 0, let madeAt = Self.number(parts[4]),
                  let personal = Data(base64URL: parts[5], count: keyBytes) else { return nil }
            self.init(keyId: parts[1], id: parts[2], version: version, madeAt: madeAt, personal: personal)
        }

        private static func checksum(_ body: String) -> String { sha256(Data(body.utf8)).prefix(6).base64URL }

        /// Digits alone, up to fifteen, and none in front for nothing: `Int("+1")` is a number too.
        private static func number(_ text: String) -> Int? {
            guard (1...15).contains(text.utf8.count), text.utf8.allSatisfy({ (48...57).contains($0) }), text == "0" || !text.hasPrefix("0") else { return nil }
            return Int(text)
        }
    }
}

extension Format.Half: Discreet { var shown: String { "Half(id: \(id))" } }

/// Shows in a log, a crash report or the debugger what it is, and nothing of what it holds: a key, or half of one.
protocol Discreet: CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    var shown: String { get }
}

extension Discreet {
    var description: String { shown }
    var debugDescription: String { shown }
    var customMirror: Mirror { Mirror(self, children: EmptyCollection<Mirror.Child>()) }
}

extension Data {
    /// base64url without padding.
    var base64URL: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    /// base64url read back, strictly: exactly `count` bytes, no padding, no other alphabet, and the one way of writing
    /// them, so two texts never mean the same bytes.
    init?(base64URL text: String, count: Int) {
        guard text.utf8.count == (count * 4 + 2) / 3 else { return nil }
        let standard = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        let padding = String(repeating: "=", count: (4 - text.utf8.count % 4) % 4)
        guard let data = Data(base64Encoded: standard + padding), data.count == count, data.base64URL.utf8.elementsEqual(text.utf8) else { return nil }
        self = data
    }
}

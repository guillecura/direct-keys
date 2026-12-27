import Foundation

/// The calls to a direct-keys server (docs/API.md), over URLSession.
struct Server: Sendable {
    /// The server's address with its base path: `https://api.example.com/keys`.
    let url: URL
    let session: URLSession
    /// Whatever the server's `authorize` reads: the app's own session.
    let headers: @Sendable () async throws -> [String: String]

    /// A copy as a device sends it, and as the server answers what it kept (`place` and `proof` left out).
    struct Copy: Codable, Sendable {
        let id: String
        var place: String?
        let half: String
        var proof: String?
        let sealed: String
    }

    struct Code: Encodable { let id: String; let proof: String; let sealed: String }
    struct Asked: Encodable { let id: String; let proof: String }

    // The proof says which key each is about: nobody else does.
    struct NewKey: Encodable { let proof: String; let copy: Copy?; let replaces: String? }
    struct NewCode: Encodable { let proof: String; let version: Int; let code: Code }
    struct Release: Encodable { let copies: [Asked]; let codes: [Asked] }

    struct NewCopy: Encodable {
        let proof: String
        let version: Int
        let copy: Copy
        let end: Ending.Copies
        let when: String
        let drop: [String]
    }

    struct Changed: Decodable { let status: Status; let copy: Copy? }
    private struct Done: Decodable {}

    struct Released: Decodable {
        struct Copy: Decodable { let id: String; let half: String?; let sealed: String? }
        struct Code: Decodable { let id: String; let sealed: String? }
        let copies: [Copy]
        let codes: [Code]
    }

    private struct Failure: Decodable { let error: String }

    func status() async throws -> Status { try await call("GET", "", body: nil) }
    func set(_ key: NewKey) async throws -> Changed { try await call("POST", "key", body: key) }
    func add(_ copy: NewCopy) async throws -> Changed { try await call("POST", "copies", body: copy) }
    func set(_ code: NewCode) async throws -> Changed { try await call("POST", "code", body: code) }
    func release(_ release: Release) async throws -> Released { try await call("POST", "release", body: release) }
    func used(_ copy: Asked) async throws { let _: Done = try await call("POST", "used", body: copy) }

    /// One request; anything but a 2xx throws the server's reason. No answer at all is `offline`, and one that isn't a
    /// direct-keys server's is `bad_response`: neither says anything about the account.
    private func call<T: Decodable>(_ method: String, _ path: String, body: (any Encodable)?) async throws -> T {
        var request = URLRequest(url: path.isEmpty ? url : url.appendingPathComponent(path), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.httpMethod = method
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }
        let answer: (data: Data, response: URLResponse)
        do {
            // The app's own session may need the network too, to renew itself: failing there is not having asked, and
            // it is waited for no longer than the rest.
            for (name, value) in try await inTime(request.timeoutInterval, headers) { request.setValue(value, forHTTPHeaderField: name) }
            request.setValue("application/json", forHTTPHeaderField: "Accept")
            answer = try await session.data(for: request, delegate: StaysPut())
        } catch {
            throw DirectKeysError("offline")
        }
        guard let http = answer.response as? HTTPURLResponse else { throw DirectKeysError("bad_response") }
        guard (200..<300).contains(http.statusCode) else {
            let reason = (try? JSONDecoder().decode(Failure.self, from: answer.data))?.error ?? "http_\(http.statusCode)"
            throw DirectKeysError(reason, status: http.statusCode, retryAfter: http.value(forHTTPHeaderField: "Retry-After").flatMap(TimeInterval.init))
        }
        do {
            return try JSONDecoder().decode(T.self, from: answer.data)
        } catch {
            throw DirectKeysError("bad_response", status: http.statusCode)
        }
    }
}

/// What `work` gives, or `timeout` when it takes longer than that many seconds: it may hang for ever, and goes on by
/// itself, but nothing else waits with it.
func inTime<T: Sendable>(_ seconds: TimeInterval, _ work: @escaping @Sendable () async throws -> T) async throws -> T {
    try await withCheckedThrowingContinuation { continuation in
        let once = Once(continuation)
        let timer = Task {
            try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            once.finish(.failure(PersonalStoreProblem.timeout))
        }
        Task {
            do { once.finish(.success(try await work())) } catch { once.finish(.failure(error)) }
            timer.cancel()
        }
    }
}

/// A continuation that is resumed once: by whichever comes first.
private final class Once<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<T, any Error>?

    init(_ continuation: CheckedContinuation<T, any Error>) { self.continuation = continuation }

    func finish(_ result: Result<T, any Error>) {
        let first = lock.withLock { let c = continuation; continuation = nil; return c }
        first?.resume(with: result)
    }
}

/// An address that moved is a setting to fix, not one to follow with a half in hand.
private final class StaysPut: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? { nil }
}

/// What a new copy takes the place of. Only the call that asked for it does: finishing one later ends nothing.
struct Ending {
    enum Copies: Encodable {
        case these([String])
        case all

        func encode(to encoder: any Encoder) throws {
            var c = encoder.singleValueContainer()
            switch self {
            case .these(let ids): try c.encode(ids)
            case .all: try c.encode("all")
            }
        }
    }

    let copies: Copies
    /// At once, and not after their wait.
    var now = false
    /// The proofs of the keys given up that go with them.
    var drop: [String] = []

    static let nothing = Ending(copies: .these([]))
}

extension Server.Copy: Discreet { var shown: String { "Copy(id: \(id))" } }

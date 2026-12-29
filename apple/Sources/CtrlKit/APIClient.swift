import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public enum CtrlAPIError: Error, Equatable, Sendable {
    case invalidURL(String)
    case encoding(String)
    case decoding(String)
    case transport(String)
    case invalidResponse
    case status(Int, String)

    public var statusCode: Int? {
        if case .status(let code, _) = self {
            return code
        }
        return nil
    }

    public var body: String? {
        if case .status(_, let body) = self {
            return body
        }
        return nil
    }
}

extension CtrlAPIError: LocalizedError {
    public var errorDescription: String? {
        switch self {
        case .invalidURL(let value):
            return "invalid URL: \(value)"
        case .encoding(let message):
            return "request encoding failed: \(message)"
        case .decoding(let message):
            return "response decoding failed: \(message)"
        case .transport(let message):
            return "transport failed: \(message)"
        case .invalidResponse:
            return "invalid response"
        case .status(let code, let body):
            return body.isEmpty ? "HTTP \(code)" : "HTTP \(code): \(body)"
        }
    }
}

public typealias APITransport = @Sendable (URLRequest) async throws -> (Data, URLResponse)

public typealias APISleep = @Sendable (Int) async throws -> Void

public struct APIRetryPolicy: Equatable, Sendable {
    public var maxAttempts: Int
    public var baseDelayMs: Int
    public var maxDelayMs: Int
    public var retryableStatuses: Set<Int>

    public init(
        maxAttempts: Int = 3,
        baseDelayMs: Int = 300,
        maxDelayMs: Int = 5_000,
        retryableStatuses: Set<Int> = [408, 429, 500, 502, 503, 504]
    ) {
        self.maxAttempts = max(1, maxAttempts)
        self.baseDelayMs = max(0, baseDelayMs)
        self.maxDelayMs = max(0, maxDelayMs)
        self.retryableStatuses = retryableStatuses
    }

    public static let `default` = APIRetryPolicy()

    public static let none = APIRetryPolicy(maxAttempts: 1)

    public func delayMs(forAttempt attempt: Int) -> Int {
        guard baseDelayMs > 0, maxDelayMs > 0 else { return 0 }
        var value = min(baseDelayMs, maxDelayMs)
        let steps = max(0, min(attempt - 1, 30))
        for _ in 0..<steps {
            if value >= maxDelayMs {
                return maxDelayMs
            }
            let doubled = value.multipliedReportingOverflow(by: 2)
            if doubled.overflow || doubled.partialValue >= maxDelayMs {
                return maxDelayMs
            }
            value = doubled.partialValue
        }
        return min(value, maxDelayMs)
    }
}

public struct CtrlAPIClient: Sendable {
    public var baseURL: URL
    public var token: String?
    public let session: URLSession
    private let transport: APITransport
    private let sleep: APISleep

    public static let apiVersion = "v1"
    public static let apiRoot = "/api/v1"

    public init(
        baseURL: URL,
        token: String? = nil,
        session: URLSession? = nil,
        transport: APITransport? = nil,
        sleep: APISleep? = nil
    ) {
        self.baseURL = baseURL
        self.token = token
        let resolvedSession = session ?? .shared
        self.session = resolvedSession
        self.transport = transport ?? { request in
            try await resolvedSession.data(for: request)
        }
        self.sleep = sleep ?? { ms in
            if ms > 0 {
                try await Task.sleep(nanoseconds: UInt64(ms) * 1_000_000)
            }
        }
    }

    public static func percentEncodedRFC3986(_ value: String) -> String {
        let allowed: Set<UInt8> = Set(Array("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~".utf8))
        var encoded = ""
        for byte in value.utf8 {
            if allowed.contains(byte) {
                encoded.append(Character(UnicodeScalar(byte)))
            } else {
                encoded.append("%")
                encoded.append(hexDigit(byte >> 4))
                encoded.append(hexDigit(byte & 0x0f))
            }
        }
        return encoded
    }

    private static func hexDigit(_ value: UInt8) -> Character {
        let digits = Array("0123456789ABCDEF")
        return digits[Int(value & 0x0f)]
    }

    public func mediaPath(name: String) -> String {
        let cleaned = name.hasPrefix("/") ? String(name.dropFirst()) : name
        return "/media/\(Self.percentEncodedRFC3986(cleaned))"
    }

    public func mediaURL(name: String) -> URL {
        let path = mediaPath(name: name)
        let components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)
        if let scheme = components?.scheme, let host = components?.host {
            var origin = URLComponents()
            origin.scheme = scheme
            origin.host = host
            origin.port = components?.port
            let base = origin.string ?? "\(scheme)://\(host)"
            if let url = URL(string: base + path) {
                return url
            }
        }
        return URL(string: path, relativeTo: baseURL)?.absoluteURL ?? baseURL
    }

    public func url(path: String, query: [URLQueryItem] = []) -> URL? {
        let resolved = resolvePath(path)
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)
        if components == nil {
            components = URLComponents()
        }
        components?.percentEncodedPath = resolved
        components?.queryItems = query.isEmpty ? nil : query
        components?.fragment = nil
        return components?.url
    }

    public func buildRequest(
        method: String,
        path: String,
        query: [URLQueryItem] = [],
        headers: [String: String] = [:],
        body: Data? = nil
    ) -> URLRequest {
        let target = url(path: path, query: query) ?? baseURL
        var request = URLRequest(url: target)
        request.httpMethod = method.uppercased()
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        for (key, value) in headers {
            request.setValue(value, forHTTPHeaderField: key)
        }
        applyAuthorization(to: &request)
        request.httpBody = body
        return request
    }

    public func buildRequest(
        method: String,
        path: String,
        query: [String: String]?,
        headers: [String: String] = [:],
        body: Data? = nil
    ) -> URLRequest {
        let items = (query ?? [:]).sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }
        return buildRequest(method: method, path: path, query: items, headers: headers, body: body)
    }

    public func uploadRequest(name: String, contentType: String, body: Data) -> URLRequest {
        buildRequest(
            method: "POST",
            path: "/api/v1/agent/files",
            headers: [
                "Content-Type": contentType,
                "x-file-name": Self.percentEncodedRFC3986(name)
            ],
            body: body
        )
    }

    public func rangeRequest(name: String, range: String) -> URLRequest {
        var request = URLRequest(url: mediaURL(name: name))
        request.httpMethod = "GET"
        request.setValue("*/*", forHTTPHeaderField: "Accept")
        request.setValue(range, forHTTPHeaderField: "Range")
        applyAuthorization(to: &request)
        return request
    }

    public func rangeRequest(name: String, range: Range<Int>) -> URLRequest {
        let upper = max(range.lowerBound, range.upperBound - 1)
        return rangeRequest(name: name, range: "bytes=\(range.lowerBound)-\(upper)")
    }

    public func authStatus(
        retryPolicy: APIRetryPolicy = .default,
        sleep: APISleep? = nil
    ) async throws -> AuthStatus {
        try await send(
            buildRequest(method: "GET", path: "/api/v1/auth/status"),
            retryPolicy: retryPolicy,
            sleep: sleep
        )
    }

    public func login(
        token: String,
        retryPolicy: APIRetryPolicy = .default,
        sleep: APISleep? = nil
    ) async throws -> AuthLoginResponse {
        let body = try encodeBody(AuthLoginRequest(token: token))
        return try await send(
            buildRequest(
                method: "POST",
                path: "/api/v1/auth/login",
                headers: ["Content-Type": "application/json"],
                body: body
            ),
            retryPolicy: retryPolicy,
            sleep: sleep
        )
    }

    public func logout(
        retryPolicy: APIRetryPolicy = .default,
        sleep: APISleep? = nil
    ) async throws -> AuthLogoutResponse {
        try await send(
            buildRequest(method: "POST", path: "/api/v1/auth/logout"),
            retryPolicy: retryPolicy,
            sleep: sleep
        )
    }

    public func registerPair(code: String) async throws -> PairRegisterResponse {
        let body = try encodeBody(PairRegisterRequest(code: code))
        return try await send(
            buildRequest(
                method: "POST",
                path: "/api/v1/auth/pair",
                headers: ["Content-Type": "application/json"],
                body: body
            )
        )
    }

    public func pollPair(code: String) async throws -> PairPollResponse {
        let encoded = Self.percentEncodedRFC3986(code)
        return try await send(buildRequest(method: "GET", path: "/api/v1/auth/pair/\(encoded)"))
    }

    public func onboarding() async throws -> OnboardingState {
        try await send(buildRequest(method: "GET", path: "/api/v1/onboarding"))
    }

    public func updateOnboarding(_ patch: OnboardingPatch) async throws -> OnboardingState {
        let body = try encodeBody(patch)
        return try await send(
            buildRequest(
                method: "PUT",
                path: "/api/v1/onboarding",
                headers: ["Content-Type": "application/json"],
                body: body
            )
        )
    }

    public func agentDetail() async throws -> AgentDetailResponse {
        try await send(buildRequest(method: "GET", path: "/api/v1/agent"))
    }

    public func time() async throws -> TimePayload {
        try await send(buildRequest(method: "GET", path: "/api/v1/time"))
    }

    public func agentEvents(
        since: Int? = nil,
        tail: Int? = nil,
        before: Int? = nil,
        around: Int? = nil,
        view: String? = nil
    ) async throws -> AgentEventsResponse {
        var query: [URLQueryItem] = []
        if let since { query.append(URLQueryItem(name: "since", value: String(since))) }
        if let tail { query.append(URLQueryItem(name: "tail", value: String(tail))) }
        if let before { query.append(URLQueryItem(name: "before", value: String(before))) }
        if let around { query.append(URLQueryItem(name: "around", value: String(around))) }
        if let view, !view.isEmpty { query.append(URLQueryItem(name: "view", value: view)) }
        return try await send(buildRequest(method: "GET", path: "/api/v1/agent/events", query: query))
    }

    public func focusList(
        view: String? = "panel",
        finished: Int? = 0,
        all: Bool? = nil,
        unread: Bool? = nil,
        state: String? = nil,
        limit: String? = nil,
        cursor: String? = nil,
        archived: Bool? = nil
    ) async throws -> FocusListResponse {
        var query: [URLQueryItem] = []
        if let view, !view.isEmpty { query.append(URLQueryItem(name: "view", value: view)) }
        if let finished { query.append(URLQueryItem(name: "finished", value: String(finished))) }
        if let all, all { query.append(URLQueryItem(name: "all", value: "1")) }
        if let unread, unread { query.append(URLQueryItem(name: "unread", value: "1")) }
        if let state, !state.isEmpty { query.append(URLQueryItem(name: "state", value: state)) }
        if let limit, !limit.isEmpty { query.append(URLQueryItem(name: "limit", value: limit)) }
        if let cursor, !cursor.isEmpty { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        if let archived, archived { query.append(URLQueryItem(name: "archived", value: "1")) }
        return try await send(buildRequest(method: "GET", path: "/api/v1/focus", query: query))
    }

    public func focusDetail(id: String) async throws -> FocusDetailResponse {
        let encoded = Self.percentEncodedRFC3986(id)
        return try await send(buildRequest(method: "GET", path: "/api/v1/focus/\(encoded)"))
    }

    public func focusEvents(id: String, limit: Int = 100) async throws -> FocusEventsResponse {
        let encoded = Self.percentEncodedRFC3986(id)
        return try await send(
            buildRequest(
                method: "GET",
                path: "/api/v1/focus/\(encoded)/events",
                query: [URLQueryItem(name: "limit", value: String(limit))]
            )
        )
    }

    public func postFocusAction(
        id: String,
        action: String,
        body: [String: JSONValue] = [:]
    ) async throws {
        let encodedId = Self.percentEncodedRFC3986(id)
        let encodedAction = Self.percentEncodedRFC3986(action)
        let payload = try JSONEncoder().encode(body)
        _ = try await sendRaw(
            buildRequest(
                method: "POST",
                path: "/api/v1/focus/\(encodedId)/\(encodedAction)",
                headers: ["Content-Type": "application/json"],
                body: payload
            )
        )
    }

    public func ackFocus(id: String) async throws {
        let encoded = Self.percentEncodedRFC3986(id)
        _ = try await sendRaw(
            buildRequest(method: "POST", path: "/api/v1/focus/\(encoded)/ack")
        )
    }

    public func answerQuestion(id: String, text: String) async throws {
        let encoded = Self.percentEncodedRFC3986(id)
        let payload = try JSONEncoder().encode(["text": text])
        _ = try await sendRaw(
            buildRequest(
                method: "POST",
                path: "/api/v1/questions/\(encoded)/answer",
                headers: ["Content-Type": "application/json"],
                body: payload
            )
        )
    }

    public func withdrawQuestion(id: String, reason: String = "closed in SwiftUI") async throws {
        let encoded = Self.percentEncodedRFC3986(id)
        let payload = try JSONEncoder().encode(["reason": reason])
        _ = try await sendRaw(
            buildRequest(
                method: "POST",
                path: "/api/v1/questions/\(encoded)/withdraw",
                headers: ["Content-Type": "application/json"],
                body: payload
            )
        )
    }

    public func settings() async throws -> SettingsResponse {
        try await send(buildRequest(method: "GET", path: "/api/v1/settings"))
    }

    public func writeSettings(values: [String: JSONValue]) async throws -> SettingsResponse {
        let body = try encodeBody(SettingsWriteRequest(values: values))
        return try await send(
            buildRequest(
                method: "POST",
                path: "/api/v1/settings",
                headers: ["Content-Type": "application/json"],
                body: body
            )
        )
    }

    public func writeSettings(_ request: SettingsWriteRequest) async throws -> SettingsResponse {
        try await writeSettings(values: request.values)
    }

    public func deleteSetting(key: String) async throws -> SettingsResponse {
        try await send(
            buildRequest(
                method: "DELETE",
                path: "/api/v1/settings",
                query: [URLQueryItem(name: "key", value: key)]
            )
        )
    }

    public func uploadFile(name: String, contentType: String, body: Data) async throws -> UploadResponse {
        try await send(uploadRequest(name: name, contentType: contentType, body: body))
    }

    public func agents() async throws -> AgentsResponse {
        try await send(buildRequest(method: "GET", path: "/api/v1/agents"))
    }

    public func sendAgentMessage(text: String, idempotencyKey: String? = nil) async throws -> AgentMessageResponse {
        let payload = AgentMessageRequest(text: text, idempotencyKey: idempotencyKey)
        let body = try encodeBody(payload)
        return try await send(
            buildRequest(
                method: "POST",
                path: "/api/v1/agent/messages",
                headers: ["Content-Type": "application/json"],
                body: body
            )
        )
    }

    public func sendMessage(text: String, idempotencyKey: String? = nil) async throws -> AgentMessageResponse {
        try await sendAgentMessage(text: text, idempotencyKey: idempotencyKey)
    }

    private struct IgnoredResponse: Decodable {
        init(from decoder: Decoder) throws {}
    }

    public func sendRaw(_ request: URLRequest) async throws {
        let _: IgnoredResponse = try await send(request, decoding: IgnoredResponse.self)
    }

    public func send<Response: Decodable>(
        _ request: URLRequest,
        decoding type: Response.Type = Response.self,
        retryPolicy: APIRetryPolicy = .default,
        decoder: JSONDecoder = JSONDecoder(),
        sleep: APISleep? = nil
    ) async throws -> Response {
        let maxAttempts = max(1, retryPolicy.maxAttempts)
        var attempt = 1
        while true {
            if Task.isCancelled {
                throw CancellationError()
            }
            do {
                let (data, response) = try await transport(request)
                if Task.isCancelled {
                    throw CancellationError()
                }
                return try decode(type, data: data, response: response, decoder: decoder)
            } catch is CancellationError {
                throw CancellationError()
            } catch let error as URLError where error.code == .cancelled {
                throw CancellationError()
            } catch let error as CtrlAPIError {
                if case .status(let code, _) = error,
                   retryPolicy.retryableStatuses.contains(code),
                   attempt < maxAttempts {
                    try await waitBeforeRetry(
                        attempt: attempt,
                        retryPolicy: retryPolicy,
                        sleep: sleep ?? self.sleep
                    )
                    attempt += 1
                    continue
                }
                throw error
            } catch {
                if Task.isCancelled {
                    throw CancellationError()
                }
                throw CtrlAPIError.transport(error.localizedDescription)
            }
        }
    }

    private func waitBeforeRetry(
        attempt: Int,
        retryPolicy: APIRetryPolicy,
        sleep: APISleep
    ) async throws {
        if Task.isCancelled {
            throw CancellationError()
        }
        let delay = retryPolicy.delayMs(forAttempt: attempt)
        do {
            try await sleep(delay)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            if Task.isCancelled {
                throw CancellationError()
            }
            throw error
        }
        if Task.isCancelled {
            throw CancellationError()
        }
    }

    public func decode<Response: Decodable>(
        _ type: Response.Type = Response.self,
        data: Data,
        response: URLResponse,
        decoder: JSONDecoder = JSONDecoder()
    ) throws -> Response {
        guard let http = response as? HTTPURLResponse else {
            throw CtrlAPIError.invalidResponse
        }
        return try decode(type, data: data, statusCode: http.statusCode, decoder: decoder)
    }

    public func decode<Response: Decodable>(
        _ type: Response.Type = Response.self,
        data: Data,
        statusCode: Int,
        decoder: JSONDecoder = JSONDecoder()
    ) throws -> Response {
        guard (200..<300).contains(statusCode) else {
            throw CtrlAPIError.status(statusCode, String(decoding: data, as: UTF8.self))
        }
        do {
            return try decoder.decode(type, from: data)
        } catch {
            throw CtrlAPIError.decoding(String(describing: error))
        }
    }

    private func applyAuthorization(to request: inout URLRequest) {
        guard let token, !token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        if request.value(forHTTPHeaderField: "Authorization") == nil {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
    }

    private func resolvePath(_ path: String) -> String {
        let leading = path.hasPrefix("/") ? path : "/" + path
        if leading.hasPrefix("/api/") || leading == "/api" || leading.hasPrefix("/media/") || leading == "/media" {
            return leading
        }
        return "/api/v1" + leading
    }

    private func encodeBody<T: Encodable>(_ value: T) throws -> Data {
        do {
            return try JSONEncoder().encode(value)
        } catch {
            throw CtrlAPIError.encoding(String(describing: error))
        }
    }
}

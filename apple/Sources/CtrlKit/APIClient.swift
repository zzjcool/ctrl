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

public struct CtrlAPIClient: Sendable {
    public var baseURL: URL
    public var token: String?
    public let session: URLSession

    public static let apiVersion = "v1"
    public static let apiRoot = "/api/v1"

    public init(baseURL: URL, token: String? = nil, session: URLSession? = nil) {
        self.baseURL = baseURL
        self.token = token
        self.session = session ?? .shared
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

    public func authStatus() async throws -> AuthStatus {
        try await send(buildRequest(method: "GET", path: "/api/v1/auth/status"))
    }

    public func login(token: String) async throws -> AuthLoginResponse {
        let body = try encodeBody(AuthLoginRequest(token: token))
        return try await send(
            buildRequest(
                method: "POST",
                path: "/api/v1/auth/login",
                headers: ["Content-Type": "application/json"],
                body: body
            )
        )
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

    public func send<Response: Decodable>(
        _ request: URLRequest,
        decoding type: Response.Type = Response.self,
        decoder: JSONDecoder = JSONDecoder()
    ) async throws -> Response {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw CtrlAPIError.transport(error.localizedDescription)
        }
        return try decode(type, data: data, response: response, decoder: decoder)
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

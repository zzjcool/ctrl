import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

private func splitPathQuery(_ raw: String) -> (path: String, query: [URLQueryItem]) {
    guard let mark = raw.firstIndex(of: "?") else { return (raw, []) }
    let path = String(raw[..<mark])
    let queryText = String(raw[raw.index(after: mark)...])
    var items: [URLQueryItem] = []
    for pair in queryText.split(separator: "&", omittingEmptySubsequences: true) {
        let part = String(pair)
        let nameRaw: String
        let valueRaw: String?
        if let equals = part.firstIndex(of: "=") {
            nameRaw = String(part[..<equals])
            valueRaw = String(part[part.index(after: equals)...])
        } else {
            nameRaw = part
            valueRaw = nil
        }
        let name = nameRaw.removingPercentEncoding ?? nameRaw
        let value = valueRaw.map { $0.removingPercentEncoding ?? $0 }
        items.append(URLQueryItem(name: name, value: value))
    }
    return (path, items)
}

extension CtrlAPIClient {
    /// Authorized GET that decodes the response straight into `JSONValue`.
    /// A query string embedded in `path` is split off and re-encoded before
    /// attaching it, because `buildRequest(path:)` puts `path` into
    /// `percentEncodedPath` where `?` is invalid.
    public func getJSON(path: String, acceptLanguage: String? = nil) async throws -> JSONValue {
        let parts = splitPathQuery(path)
        var headers: [String: String] = [:]
        if let acceptLanguage, !acceptLanguage.isEmpty {
            headers["Accept-Language"] = acceptLanguage
        }
        var request = buildRequest(method: "GET", path: parts.path, headers: headers)
        if !parts.query.isEmpty {
            let encodedQuery = parts.query.map { item -> String in
                let name = Self.percentEncodedRFC3986(item.name)
                guard let value = item.value else { return name }
                return "\(name)=\(Self.percentEncodedRFC3986(value))"
            }.joined(separator: "&")
            if let base = request.url,
               var components = URLComponents(url: base, resolvingAgainstBaseURL: false) {
                components.percentEncodedQuery = encodedQuery
                if let url = components.url {
                    request.url = url
                }
            }
        }
        return try await send(request, decoding: JSONValue.self)
    }

    /// Authorized POST with a JSON object body that decodes into `JSONValue`.
    public func postJSON(
        path: String,
        body: [String: JSONValue],
        acceptLanguage: String? = nil
    ) async throws -> JSONValue {
        let data: Data
        do {
            data = try JSONEncoder().encode(body)
        } catch {
            throw CtrlAPIError.encoding(String(describing: error))
        }
        var headers: [String: String] = ["Content-Type": "application/json"]
        if let acceptLanguage, !acceptLanguage.isEmpty {
            headers["Accept-Language"] = acceptLanguage
        }
        let request = buildRequest(
            method: "POST",
            path: path,
            headers: headers,
            body: data
        )
        return try await send(request, decoding: JSONValue.self, retryPolicy: .none)
    }

    /// POST /api/v1/focus with a caller-built body (text/title legacy shot or actor open shot).
    public func createFocus(
        body: [String: JSONValue],
        acceptLanguage: String? = nil
    ) async throws -> JSONValue {
        try await postJSON(path: "/api/v1/focus", body: body, acceptLanguage: acceptLanguage)
    }

    /// POST /api/v1/focus/{id}/messages with `{text, mode}` (and optional `reopen`).
    public func postFocusMessage(
        id: String,
        text: String,
        mode: String = "normal",
        reopen: Bool? = nil,
        acceptLanguage: String? = nil
    ) async throws -> JSONValue {
        var body: [String: JSONValue] = [
            "text": .string(text),
            "mode": .string(mode)
        ]
        if let reopen {
            body["reopen"] = .bool(reopen)
        }
        let encoded = CtrlAPIClient.percentEncodedRFC3986(id)
        return try await postJSON(
            path: "/api/v1/focus/\(encoded)/messages",
            body: body,
            acceptLanguage: acceptLanguage
        )
    }
}

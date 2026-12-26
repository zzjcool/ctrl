#if canImport(SwiftUI)
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Observation
import SwiftUI
import CtrlKit

enum AuthState: String {
    case unknown
    case checking
    case authenticated
    case required
    case failed

    var label: String {
        switch self {
        case .unknown: return "unknown"
        case .checking: return "checking"
        case .authenticated: return "authenticated"
        case .required: return "token required"
        case .failed: return "unreachable"
        }
    }
}

enum SSEState: String {
    case disconnected
    case connecting
    case connected
    case reconnecting

    var label: String {
        switch self {
        case .disconnected: return "disconnected"
        case .connecting: return "connecting"
        case .connected: return "connected"
        case .reconnecting: return "reconnecting"
        }
    }
}

enum AppModelError: LocalizedError {
    case notConfigured
    case invalidResponse

    var errorDescription: String? {
        switch self {
        case .notConfigured: return "Server is not configured"
        case .invalidResponse: return "Invalid server response"
        }
    }
}

struct FocusSummary: Identifiable, Hashable, Sendable {
    let id: String
    let title: String
    let text: String
    let state: String
    let updatedAt: String
    let unread: Bool
    let kind: String?
    let parent: String?

    init(
        id: String,
        text: String,
        title: String?,
        state: String,
        updatedAt: String,
        unread: Bool,
        kind: String?,
        parent: String?
    ) {
        self.id = id
        self.text = text
        let trimmed = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if trimmed.isEmpty {
            let firstLine = text.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? text
            self.title = firstLine.isEmpty ? id : String(firstLine.prefix(120))
        } else {
            self.title = trimmed
        }
        self.state = state
        self.updatedAt = updatedAt
        self.unread = unread
        self.kind = kind
        self.parent = parent
    }
}

struct FocusMessageItem: Identifiable, Hashable, Sendable {
    let id: String
    let role: String
    let text: String
    let at: String
}

struct FocusDetail: Hashable, Sendable {
    let summary: FocusSummary
    let messages: [FocusMessageItem]
    let rawText: String?
}

struct SessionMessageItem: Identifiable, Hashable, Sendable {
    let id: String
    let role: String
    let text: String
    let ts: String
    let kind: String?
}

struct SettingRow: Identifiable, Hashable, Sendable {
    let key: String
    let label: String
    let group: String
    let valueText: String
    let notes: String
    let kind: String
    let overridden: Bool

    var id: String { key }
}

struct UploadedMedia: Hashable, Sendable {
    let id: String
    let path: String
    let bytes: Int
    let kind: String?

    var name: String {
        URL(fileURLWithPath: path).lastPathComponent
    }
}

struct RangeProbeResult: Hashable, Sendable {
    let statusCode: Int
    let contentType: String?
    let contentRange: String?
    let acceptRanges: String?
    let byteCount: Int
    let elapsedMs: Int
    let etag: String?
}

private struct ImageUploadPayload: Decodable, Sendable {
    var id: String
    var path: String
    var bytes: Int
    var width: Int?
    var height: Int?
}

private struct FocusEventsPayload: Decodable, Sendable {
    var messages: [FocusEventMessagePayload]?
}

private struct FocusEventMessagePayload: Decodable, Sendable {
    var id: String?
    var sender: String?
    var text: String?
    var createdAt: String?
}

@Observable
@MainActor
final class AppModel {
    private static let serverURLKey = "ctrl.apple.serverURL"
    private static let tokenKey = "ctrl.apple.token"
    private static let defaultBaseURL = "http://127.0.0.1:7333"

    var baseURLText: String
    var token: String
    var authStatus: AuthState = .unknown
    var sseState: SSEState = .disconnected
    var serverNow: Date?
    var clockOffsetMs: Double = 0
    var timeRTTMs: Double?
    var lastTimeSync: Date?
    var sseLastTopic: String?
    var sseLastFrameAt: Date?
    var sseLastError: String?
    var focuses: [FocusSummary] = []
    var unreadCount = 0
    var focusDetail: FocusDetail?
    var isLoadingFocusDetail = false
    var settings: [SettingRow] = []
    var sessionMessages: [SessionMessageItem] = []
    var isLoadingSessions = false
    var isLoadingFocuses = false
    var isLoadingSettings = false
    var isConnecting = false
    var lastError: String?

    @ObservationIgnored private var client: CtrlAPIClient?
    @ObservationIgnored private var stream: SSEClient?
    @ObservationIgnored private var timeSync: ServerTimeSync?
    @ObservationIgnored private var activeBaseURL: URL?
    @ObservationIgnored private var didBootstrap = false

    init() {
        let defaults = UserDefaults.standard
        let savedURL = defaults.string(forKey: Self.serverURLKey)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.baseURLText = savedURL.isEmpty ? Self.defaultBaseURL : savedURL
        self.token = defaults.string(forKey: Self.tokenKey) ?? ""
    }

    var serverTimeText: String {
        guard lastTimeSync != nil || serverNow != nil else {
            return "not synced"
        }
        let now = Date().addingTimeInterval(clockOffsetMs / 1000.0)
        return ISO8601DateFormatter().string(from: now)
    }

    var clockOffsetText: String {
        String(format: "%+.0f ms", clockOffsetMs)
    }

    var timeRTTText: String {
        guard let timeRTTMs else { return "-" }
        return String(format: "%.0f ms", timeRTTMs)
    }

    var sseLastFrameText: String {
        guard let sseLastFrameAt else { return "-" }
        return ISO8601DateFormatter().string(from: sseLastFrameAt)
    }

    func authorizationHeaders() -> [String: String] {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [:] }
        return ["Authorization": "Bearer \(trimmed)"]
    }

    func bootstrap() async {
        guard !didBootstrap else { return }
        didBootstrap = true
        await connect()
    }

    func saveConfigurationAndConnect() async {
        let defaults = UserDefaults.standard
        defaults.set(baseURLText, forKey: Self.serverURLKey)
        defaults.set(token, forKey: Self.tokenKey)
        await connect()
    }

    func connect() async {
        await disconnectStream()
        guard let url = normalizedBaseURL() else {
            authStatus = .failed
            sseState = .disconnected
            lastError = "Invalid server URL"
            return
        }
        isConnecting = true
        lastError = nil
        authStatus = .checking
        let trimmedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        let newClient = CtrlAPIClient(baseURL: url, token: trimmedToken.isEmpty ? nil : trimmedToken)
        client = newClient
        activeBaseURL = url
        defer { isConnecting = false }

        do {
            let status = try await newClient.authStatus()
            if status.authenticated {
                authStatus = .authenticated
            } else if status.required {
                authStatus = .required
            } else {
                authStatus = .authenticated
            }
        } catch {
            authStatus = .failed
            lastError = error.localizedDescription
        }

        await syncServerTime(using: newClient)
        await loadFocuses()
        await loadSettings()
        await startStream(client: newClient, token: trimmedToken)
    }

    func loadFocuses() async {
        guard let client else { return }
        isLoadingFocuses = true
        defer { isLoadingFocuses = false }
        do {
            let response = try await client.focusList()
            focuses = response.items.map { item in
                FocusSummary(
                    id: item.id,
                    text: item.text,
                    title: item.title,
                    state: item.state,
                    updatedAt: item.updatedAt ?? "",
                    unread: item.unread ?? false,
                    kind: item.key ?? item.actorState,
                    parent: nil
                )
            }
            unreadCount = response.unreadCount ?? focuses.filter(\.unread).count
        } catch {
            lastError = error.localizedDescription
        }
    }

    func loadFocusDetail(id: String) async {
        guard let client else { return }
        if focusDetail?.summary.id != id {
            focusDetail = nil
        }
        isLoadingFocusDetail = true
        defer { isLoadingFocusDetail = false }
        do {
            let item = try await client.focusDetail(id: id).item
            let summary = FocusSummary(
                id: item.id,
                text: item.text,
                title: item.title,
                state: item.state,
                updatedAt: item.updatedAt ?? "",
                unread: item.unread ?? false,
                kind: item.key ?? item.actorState,
                parent: nil
            )
            let messages = await loadFocusMessages(client: client, id: id)
            focusDetail = FocusDetail(summary: summary, messages: messages, rawText: item.text)
        } catch {
            lastError = error.localizedDescription
        }
    }

    func loadSettings() async {
        guard let client else { return }
        isLoadingSettings = true
        defer { isLoadingSettings = false }
        do {
            let response = try await client.settings()
            settings = response.settings.map { item in
                var valueText = formatJSONValue(item.value)
                if let unit = item.unit, !unit.isEmpty {
                    valueText += " \(unit)"
                }
                return SettingRow(
                    key: item.key,
                    label: item.label,
                    group: item.group,
                    valueText: valueText,
                    notes: item.notes,
                    kind: item.kind,
                    overridden: item.overridden
                )
            }.sorted { $0.key < $1.key }
        } catch {
            lastError = error.localizedDescription
        }
    }

    func refreshSessions() async {
        guard let client else { return }
        isLoadingSessions = true
        defer { isLoadingSessions = false }
        do {
            let response = try await client.agentEvents(tail: 100)
            sessionMessages = response.events.compactMap { event in
                guard let text = eventText(event), !text.isEmpty else { return nil }
                return SessionMessageItem(
                    id: event.id,
                    role: eventRole(event),
                    text: text,
                    ts: event.ts,
                    kind: event.type
                )
            }
        } catch {
            lastError = error.localizedDescription
        }
    }

    func uploadImage(data: Data, mimeType: String) async throws -> UploadedMedia {
        guard let client else { throw AppModelError.notConfigured }
        let request = client.buildRequest(
            method: "POST",
            path: "/api/v1/agent/images",
            headers: ["Content-Type": mimeType],
            body: data
        )
        let saved = try await client.send(request, decoding: ImageUploadPayload.self)
        return UploadedMedia(id: saved.id, path: saved.path, bytes: saved.bytes, kind: "image")
    }

    func uploadFile(data: Data, name: String, mimeType: String) async throws -> UploadedMedia {
        guard let client else { throw AppModelError.notConfigured }
        let saved = try await client.uploadFile(name: name, contentType: mimeType, body: data)
        return UploadedMedia(id: saved.id, path: saved.path, bytes: saved.bytes, kind: saved.kind)
    }

    func mediaURL(for pathOrName: String) -> URL? {
        resolveMediaURL(pathOrName)
    }

    func resolveMediaURL(_ input: String) -> URL? {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let absolute = URL(string: trimmed),
           let scheme = absolute.scheme?.lowercased(),
           scheme == "http" || scheme == "https" {
            return absolute
        }
        guard let base = activeBaseURL ?? normalizedBaseURL() else { return nil }
        if trimmed.hasPrefix("/api/") {
            let baseString = base.absoluteString.hasSuffix("/") ? String(base.absoluteString.dropLast()) : base.absoluteString
            return URL(string: baseString + trimmed)
        }
        let rawName: String
        if trimmed.hasPrefix("/media/") {
            rawName = String(trimmed.dropFirst("/media/".count))
        } else if trimmed.hasPrefix("media/") {
            rawName = String(trimmed.dropFirst("media/".count))
        } else if trimmed.contains("/") {
            rawName = URL(fileURLWithPath: trimmed).lastPathComponent
        } else {
            rawName = trimmed
        }
        let name = rawName.contains("/") ? URL(fileURLWithPath: rawName).lastPathComponent : rawName
        guard !name.isEmpty else { return nil }
        if let client {
            return client.mediaURL(name: name)
        }
        let baseString = base.absoluteString.hasSuffix("/") ? String(base.absoluteString.dropLast()) : base.absoluteString
        return URL(string: baseString + "/media/" + CtrlAPIClient.percentEncodedRFC3986(name))
    }

    func probeRange(url: URL, bytes: Int) async throws -> RangeProbeResult {
        let bounded = max(1, bytes)
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.setValue("bytes=0-\(bounded - 1)", forHTTPHeaderField: "Range")
        for (name, value) in authorizationHeaders() {
            request.setValue(value, forHTTPHeaderField: name)
        }
        let started = Date()
        let (data, response) = try await URLSession.shared.data(for: request)
        let elapsedMs = Int(Date().timeIntervalSince(started) * 1000.0)
        guard let http = response as? HTTPURLResponse else {
            throw AppModelError.invalidResponse
        }
        return RangeProbeResult(
            statusCode: http.statusCode,
            contentType: http.value(forHTTPHeaderField: "content-type"),
            contentRange: http.value(forHTTPHeaderField: "content-range"),
            acceptRanges: http.value(forHTTPHeaderField: "accept-ranges"),
            byteCount: data.count,
            elapsedMs: elapsedMs,
            etag: http.value(forHTTPHeaderField: "etag")
        )
    }

    private func normalizedBaseURL() -> URL? {
        let raw = baseURLText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host,
              !host.isEmpty else {
            return nil
        }
        return url
    }

    private func syncServerTime(using client: CtrlAPIClient) async {
        let sync = ServerTimeSync(client: client)
        timeSync = sync
        let accepted = await sync.sync()
        if accepted || sync.isSynced {
            let serverMs = sync.now()
            let localMs = Date().timeIntervalSince1970 * 1000.0
            clockOffsetMs = serverMs - localMs
            timeRTTMs = sync.rttMs
            serverNow = Date(timeIntervalSince1970: serverMs / 1000.0)
            lastTimeSync = Date()
        } else {
            timeRTTMs = nil
            if let message = sync.error, (lastError ?? "").isEmpty {
                lastError = message
            }
        }
    }

    private func startStream(client: CtrlAPIClient, token: String) async {
        guard let endpoint = client.url(path: "/api/v1/stream") else {
            sseLastError = "Invalid stream URL"
            return
        }
        let stream = SSEClient(endpoint: endpoint, token: token.isEmpty ? nil : token)
        self.stream = stream
        sseState = .connecting
        sseLastError = nil
        _ = await stream.start(
            onFrame: { [weak self] frame in
                Task { @MainActor [weak self] in
                    self?.handleFrame(frame)
                }
            },
            onState: { [weak self] state in
                Task { @MainActor [weak self] in
                    self?.applyStreamState(state)
                }
            }
        )
    }

    private func disconnectStream() async {
        if let stream {
            await stream.stop()
        }
        stream = nil
        sseLastError = nil
    }

    private func applyStreamState(_ state: SSEConnectionState) {
        switch state {
        case .idle:
            sseState = .disconnected
        case .connecting:
            sseState = .connecting
        case .open:
            sseState = .connected
            sseLastError = nil
        case .retrying(let attempt, let delayMs):
            sseState = .reconnecting
            sseLastError = "retry \(attempt) in \(delayMs) ms"
        case .closed:
            sseState = .disconnected
        }
    }

    private func handleFrame(_ frame: SSEFrame) {
        let envelope = try? frame.decodeEvent()
        let topic = envelope?.topic ?? frame.event ?? "message"
        sseLastTopic = topic
        sseLastFrameAt = Date()
        if topic == "focus.update" {
            Task {
                try? await Task.sleep(for: .milliseconds(250))
                await loadFocuses()
            }
        } else if topic == "turn.state" || topic == "events.append" || topic == "turn.delta" {
            Task {
                try? await Task.sleep(for: .milliseconds(250))
                await refreshSessions()
            }
        }
    }

    private func loadFocusMessages(client: CtrlAPIClient, id: String) async -> [FocusMessageItem] {
        let encoded = CtrlAPIClient.percentEncodedRFC3986(id)
        let request = client.buildRequest(
            method: "GET",
            path: "/api/v1/focus/\(encoded)/events",
            query: [URLQueryItem(name: "limit", value: "100")]
        )
        do {
            let payload = try await client.send(request, decoding: FocusEventsPayload.self)
            return (payload.messages ?? []).enumerated().map { index, message in
                FocusMessageItem(
                    id: message.id ?? "message-\(index)",
                    role: message.sender ?? "message",
                    text: message.text ?? "",
                    at: message.createdAt ?? ""
                )
            }
        } catch {
            return []
        }
    }

    private func eventText(_ event: AgentEvent) -> String? {
        let candidates: [String?] = [
            event.data?["text"]?.stringValue,
            event.data?["content"]?.stringValue,
            event.data?["message"]?.stringValue,
            event.data?["preview"]?.stringValue
        ]
        for candidate in candidates {
            if let value = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty {
                return value
            }
        }
        if let raw = event.data?.stringValue, !raw.isEmpty {
            return raw
        }
        return nil
    }

    private func eventRole(_ event: AgentEvent) -> String {
        let type = event.type.lowercased()
        if type.contains("user") {
            return "user"
        }
        if type.contains("assistant") {
            return "assistant"
        }
        if type.contains("tool") {
            return "tool"
        }
        if type.contains("system") {
            return "system"
        }
        return "event"
    }

    private func formatJSONValue(_ value: JSONValue) -> String {
        switch value {
        case .null:
            return "-"
        case .bool(let flag):
            return flag ? "true" : "false"
        case .number(let number):
            if number.rounded() == number {
                return String(Int(number))
            }
            return String(number)
        case .string(let text):
            return text
        case .array(let items):
            return "[\(items.count)]"
        case .object(let object):
            return "{\(object.count)}"
        }
    }
}
#else
final class AppModelPlaceholder {
    let isAvailable = false
}
#endif

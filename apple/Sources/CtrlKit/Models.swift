import Foundation

public enum JSONValue: Codable, Equatable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
            return
        }
        if let value = try? container.decode(Bool.self) {
            self = .bool(value)
            return
        }
        if let value = try? container.decode(Double.self) {
            self = .number(value)
            return
        }
        if let value = try? container.decode(String.self) {
            self = .string(value)
            return
        }
        if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
            return
        }
        if let value = try? container.decode([String: JSONValue].self) {
            self = .object(value)
            return
        }
        throw DecodingError.dataCorruptedError(in: container, debugDescription: "unsupported JSON value")
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null:
            try container.encodeNil()
        case .bool(let value):
            try container.encode(value)
        case .number(let value):
            try container.encode(value)
        case .string(let value):
            try container.encode(value)
        case .array(let value):
            try container.encode(value)
        case .object(let value):
            try container.encode(value)
        }
    }

    public var isNull: Bool {
        if case .null = self { return true }
        return false
    }

    public var boolValue: Bool? {
        if case .bool(let value) = self { return value }
        return nil
    }

    public var numberValue: Double? {
        if case .number(let value) = self { return value }
        return nil
    }

    public var intValue: Int? {
        guard case .number(let value) = self else { return nil }
        return Int(exactly: value)
    }

    public var stringValue: String? {
        if case .string(let value) = self { return value }
        return nil
    }

    public var arrayValue: [JSONValue]? {
        if case .array(let value) = self { return value }
        return nil
    }

    public var objectValue: [String: JSONValue]? {
        if case .object(let value) = self { return value }
        return nil
    }

    public subscript(key: String) -> JSONValue? {
        guard case .object(let value) = self else { return nil }
        return value[key]
    }

    public subscript(index: Int) -> JSONValue? {
        guard case .array(let value) = self, value.indices.contains(index) else { return nil }
        return value[index]
    }
}

public struct AuthStatus: Codable, Equatable, Sendable {
    public var required: Bool
    public var authenticated: Bool

    public init(required: Bool, authenticated: Bool) {
        self.required = required
        self.authenticated = authenticated
    }
}

public struct AuthLoginRequest: Codable, Equatable, Sendable {
    public var token: String

    public init(token: String) {
        self.token = token
    }
}

public struct AuthLoginResponse: Codable, Equatable, Sendable {
    public var ok: Bool
    public var required: Bool

    public init(ok: Bool, required: Bool) {
        self.ok = ok
        self.required = required
    }
}

public struct TimePayload: Codable, Equatable, Sendable {
    public var serverNow: String
    public var nowMs: Int64

    public init(serverNow: String, nowMs: Int64) {
        self.serverNow = serverNow
        self.nowMs = nowMs
    }
}

public struct AgentEvent: Codable, Equatable, Sendable {
    public var id: String
    public var seq: Int
    public var ts: String
    public var type: String
    public var v: Int
    public var data: JSONValue?

    public init(id: String, seq: Int, ts: String, type: String, v: Int, data: JSONValue? = nil) {
        self.id = id
        self.seq = seq
        self.ts = ts
        self.type = type
        self.v = v
        self.data = data
    }
}

public struct AgentEventsResponse: Codable, Equatable, Sendable {
    public var events: [AgentEvent]
    public var total: Int
    public var since: Int
    public var cards: [JSONValue]?
    public var turn: JSONValue?
    public var read: JSONValue?
    public var media: [String: JSONValue]?

    public init(
        events: [AgentEvent],
        total: Int,
        since: Int,
        cards: [JSONValue]? = nil,
        turn: JSONValue? = nil,
        read: JSONValue? = nil,
        media: [String: JSONValue]? = nil
    ) {
        self.events = events
        self.total = total
        self.since = since
        self.cards = cards
        self.turn = turn
        self.read = read
        self.media = media
    }
}

public struct FocusUsage: Codable, Equatable, Sendable {
    public var calls: Int?
    public var promptTokens: Int?
    public var completionTokens: Int?
    public var cachedTokens: Int?
    public var steps: Int?
    public var cacheRate: Double?
    public var thoughtTokens: Int?
    public var totalTokens: Int?
    public var durationMs: Double?
    public var avgMs: Double?
    public var ttftMs: Double?
    public var okCalls: Int?
    public var errorCalls: Int?

    public init(
        calls: Int? = nil,
        promptTokens: Int? = nil,
        completionTokens: Int? = nil,
        cachedTokens: Int? = nil,
        steps: Int? = nil,
        cacheRate: Double? = nil,
        thoughtTokens: Int? = nil,
        totalTokens: Int? = nil,
        durationMs: Double? = nil,
        avgMs: Double? = nil,
        ttftMs: Double? = nil,
        okCalls: Int? = nil,
        errorCalls: Int? = nil
    ) {
        self.calls = calls
        self.promptTokens = promptTokens
        self.completionTokens = completionTokens
        self.cachedTokens = cachedTokens
        self.steps = steps
        self.cacheRate = cacheRate
        self.thoughtTokens = thoughtTokens
        self.totalTokens = totalTokens
        self.durationMs = durationMs
        self.avgMs = avgMs
        self.ttftMs = ttftMs
        self.okCalls = okCalls
        self.errorCalls = errorCalls
    }
}

public struct FocusItem: Codable, Equatable, Sendable {
    public var id: String
    public var text: String
    public var title: String?
    public var state: String
    public var actorState: String?
    public var actorStatus: String?
    public var deployRequired: Bool?
    public var key: String?
    public var roleId: String?
    public var roleName: String?
    public var stageSummary: String?
    public var stages: [String]?
    public var stageCurrent: String?
    public var updatedAt: String?
    public var seq: Int?
    public var unread: Bool?
    public var children: [String]?
    public var stats: JSONValue?
    public var usage: JSONValue?

    public init(
        id: String,
        text: String,
        title: String? = nil,
        state: String,
        actorState: String? = nil,
        actorStatus: String? = nil,
        deployRequired: Bool? = nil,
        key: String? = nil,
        roleId: String? = nil,
        roleName: String? = nil,
        stageSummary: String? = nil,
        stages: [String]? = nil,
        stageCurrent: String? = nil,
        updatedAt: String? = nil,
        seq: Int? = nil,
        unread: Bool? = nil,
        children: [String]? = nil,
        stats: JSONValue? = nil,
        usage: JSONValue? = nil
    ) {
        self.id = id
        self.text = text
        self.title = title
        self.state = state
        self.actorState = actorState
        self.actorStatus = actorStatus
        self.deployRequired = deployRequired
        self.key = key
        self.roleId = roleId
        self.roleName = roleName
        self.stageSummary = stageSummary
        self.stages = stages
        self.stageCurrent = stageCurrent
        self.updatedAt = updatedAt
        self.seq = seq
        self.unread = unread
        self.children = children
        self.stats = stats
        self.usage = usage
    }
}

public struct FocusListResponse: Codable, Equatable, Sendable {
    public var items: [FocusItem]
    public var unreadCount: Int?

    public init(items: [FocusItem], unreadCount: Int? = nil) {
        self.items = items
        self.unreadCount = unreadCount
    }
}

public struct FocusDetailResponse: Codable, Equatable, Sendable {
    public var item: FocusItem

    public init(item: FocusItem) {
        self.item = item
    }
}

public struct SettingView: Codable, Equatable, Sendable {
    public var key: String
    public var group: String
    public var block: String
    public var tier: String
    public var kind: String
    public var value: JSONValue
    public var fallback: JSONValue
    public var min: Double?
    public var max: Double?
    public var options: [String]?
    public var unit: String?
    public var label: String
    public var notes: String
    public var overridden: Bool
    public var valueUnknown: Bool?
    public var restartRequired: Bool?

    public init(
        key: String,
        group: String,
        block: String,
        tier: String,
        kind: String,
        value: JSONValue,
        fallback: JSONValue,
        min: Double? = nil,
        max: Double? = nil,
        options: [String]? = nil,
        unit: String? = nil,
        label: String,
        notes: String,
        overridden: Bool,
        valueUnknown: Bool? = nil,
        restartRequired: Bool? = nil
    ) {
        self.key = key
        self.group = group
        self.block = block
        self.tier = tier
        self.kind = kind
        self.value = value
        self.fallback = fallback
        self.min = min
        self.max = max
        self.options = options
        self.unit = unit
        self.label = label
        self.notes = notes
        self.overridden = overridden
        self.valueUnknown = valueUnknown
        self.restartRequired = restartRequired
    }
}

public struct SettingsResponse: Codable, Equatable, Sendable {
    public var settings: [SettingView]

    public init(settings: [SettingView]) {
        self.settings = settings
    }
}

public struct SettingsWriteRequest: Codable, Equatable, Sendable {
    public var values: [String: JSONValue]

    public init(values: [String: JSONValue]) {
        self.values = values
    }
}

public struct UploadResponse: Codable, Equatable, Sendable {
    public var id: String
    public var path: String
    public var bytes: Int
    public var kind: String
    public var width: Int?
    public var height: Int?

    public init(
        id: String,
        path: String,
        bytes: Int,
        kind: String,
        width: Int? = nil,
        height: Int? = nil
    ) {
        self.id = id
        self.path = path
        self.bytes = bytes
        self.kind = kind
        self.width = width
        self.height = height
    }
}

public struct AgentSummary: Codable, Equatable, Sendable {
    public var name: String
    public var model: String
    public var running: Bool
    public var lastActiveAt: String?

    public init(name: String, model: String, running: Bool, lastActiveAt: String? = nil) {
        self.name = name
        self.model = model
        self.running = running
        self.lastActiveAt = lastActiveAt
    }
}

public struct AgentsResponse: Codable, Equatable, Sendable {
    public var agents: [AgentSummary]

    public init(agents: [AgentSummary]) {
        self.agents = agents
    }
}

public struct AgentMessageRequest: Codable, Equatable, Sendable {
    public var text: String
    public var idempotencyKey: String?

    public init(text: String, idempotencyKey: String? = nil) {
        self.text = text
        self.idempotencyKey = idempotencyKey
    }
}

public struct AgentMessageResponse: Codable, Equatable, Sendable {
    public var accepted: Bool
    public var seq: Int
    public var pending: Int
    public var running: Bool
    public var deduped: Bool

    public init(accepted: Bool, seq: Int, pending: Int, running: Bool, deduped: Bool) {
        self.accepted = accepted
        self.seq = seq
        self.pending = pending
        self.running = running
        self.deduped = deduped
    }
}

public struct SSEHello: Codable, Equatable, Sendable {
    public var ok: Bool
    public var at: String
    public var heartbeatMs: Int
    public var topics: [String]
    public var logId: String

    public init(ok: Bool, at: String, heartbeatMs: Int, topics: [String], logId: String) {
        self.ok = ok
        self.at = at
        self.heartbeatMs = heartbeatMs
        self.topics = topics
        self.logId = logId
    }
}

public struct StreamEnvelope: Codable, Equatable, Sendable {
    public var topic: String
    public var at: String
    public var data: JSONValue

    public init(topic: String, at: String, data: JSONValue) {
        self.topic = topic
        self.at = at
        self.data = data
    }
}

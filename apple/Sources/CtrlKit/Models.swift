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
    public var machineId: String?
    public var machineName: String?
    public var cwd: String?
    public var stageSummary: String?
    public var stages: [String]?
    public var stageCurrent: String?
    public var updatedAt: String?
    public var seq: Int?
    public var unread: Bool?
    public var children: [String]?
    public var stats: JSONValue?
    public var usage: JSONValue?
    public var questions: JSONValue?
    public var blockedBy: JSONValue?
    public var asking: Bool?
    public var ready: Bool?
    public var noticeSeq: Int?
    public var source: String?
    public var jobs: JSONValue?
    public var triggerId: String?
    public var triggerName: String?
    public var reason: String?
    public var why: String?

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
        machineId: String? = nil,
        machineName: String? = nil,
        cwd: String? = nil,
        stageSummary: String? = nil,
        stages: [String]? = nil,
        stageCurrent: String? = nil,
        updatedAt: String? = nil,
        seq: Int? = nil,
        unread: Bool? = nil,
        children: [String]? = nil,
        stats: JSONValue? = nil,
        usage: JSONValue? = nil,
        questions: JSONValue? = nil,
        blockedBy: JSONValue? = nil,
        asking: Bool? = nil,
        ready: Bool? = nil,
        noticeSeq: Int? = nil,
        source: String? = nil,
        jobs: JSONValue? = nil,
        triggerId: String? = nil,
        triggerName: String? = nil,
        reason: String? = nil,
        why: String? = nil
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
        self.machineId = machineId
        self.machineName = machineName
        self.cwd = cwd
        self.stageSummary = stageSummary
        self.stages = stages
        self.stageCurrent = stageCurrent
        self.updatedAt = updatedAt
        self.seq = seq
        self.unread = unread
        self.children = children
        self.stats = stats
        self.usage = usage
        self.questions = questions
        self.blockedBy = blockedBy
        self.asking = asking
        self.ready = ready
        self.noticeSeq = noticeSeq
        self.source = source
        self.jobs = jobs
        self.triggerId = triggerId
        self.triggerName = triggerName
        self.reason = reason
        self.why = why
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

public struct AuthLogoutResponse: Codable, Equatable, Sendable {
    public var ok: Bool

    public init(ok: Bool = true) {
        self.ok = ok
    }
}

public struct PairRegisterRequest: Codable, Equatable, Sendable {
    public var code: String

    public init(code: String) {
        self.code = code
    }
}

public struct PairRegisterResponse: Codable, Equatable, Sendable {
    public var status: String
    public var code: String
    public var expiresInMs: Int

    public init(status: String = "pending", code: String = "", expiresInMs: Int = 0) {
        self.status = status
        self.code = code
        self.expiresInMs = expiresInMs
    }
}

public struct PairPollResponse: Codable, Equatable, Sendable {
    public var status: String
    public var token: String?

    public init(status: String, token: String? = nil) {
        self.status = status
        self.token = token
    }
}

public struct OnboardingSignals: Codable, Equatable, Sendable {
    public var providers: Int
    public var sessions: Int
    public var events: Int
    public var focus: Int
    public var memories: Int
    public var proposals: Int
    public var settings: Int
    public var configFile: Bool

    public init(
        providers: Int = 0,
        sessions: Int = 0,
        events: Int = 0,
        focus: Int = 0,
        memories: Int = 0,
        proposals: Int = 0,
        settings: Int = 0,
        configFile: Bool = false
    ) {
        self.providers = providers
        self.sessions = sessions
        self.events = events
        self.focus = focus
        self.memories = memories
        self.proposals = proposals
        self.settings = settings
        self.configFile = configFile
    }

    private enum CodingKeys: String, CodingKey {
        case providers
        case sessions
        case events
        case focus
        case memories
        case proposals
        case settings
        case configFile
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        providers = try container.decodeIfPresent(Int.self, forKey: .providers) ?? 0
        sessions = try container.decodeIfPresent(Int.self, forKey: .sessions) ?? 0
        events = try container.decodeIfPresent(Int.self, forKey: .events) ?? 0
        focus = try container.decodeIfPresent(Int.self, forKey: .focus) ?? 0
        memories = try container.decodeIfPresent(Int.self, forKey: .memories) ?? 0
        proposals = try container.decodeIfPresent(Int.self, forKey: .proposals) ?? 0
        settings = try container.decodeIfPresent(Int.self, forKey: .settings) ?? 0
        configFile = try container.decodeIfPresent(Bool.self, forKey: .configFile) ?? false
    }
}

public struct OnboardingState: Codable, Equatable, Sendable {
    public var version: Int
    public var status: String
    public var needsOnboarding: Bool
    public var step: String
    public var providerSkipped: Bool
    public var firstRun: Bool
    public var providerConfigured: Bool
    public var dataDir: String
    public var workspace: String
    public var container: Bool
    public var completedAt: String?
    public var skippedAt: String?
    public var updatedAt: String?
    public var signals: OnboardingSignals

    public init(
        version: Int = 1,
        status: String = "pending",
        needsOnboarding: Bool = false,
        step: String = "welcome",
        providerSkipped: Bool = false,
        firstRun: Bool = false,
        providerConfigured: Bool = false,
        dataDir: String = "",
        workspace: String = "",
        container: Bool = false,
        completedAt: String? = nil,
        skippedAt: String? = nil,
        updatedAt: String? = nil,
        signals: OnboardingSignals = OnboardingSignals()
    ) {
        self.version = version
        self.status = status
        self.needsOnboarding = needsOnboarding
        self.step = step
        self.providerSkipped = providerSkipped
        self.firstRun = firstRun
        self.providerConfigured = providerConfigured
        self.dataDir = dataDir
        self.workspace = workspace
        self.container = container
        self.completedAt = completedAt
        self.skippedAt = skippedAt
        self.updatedAt = updatedAt
        self.signals = signals
    }

    private enum CodingKeys: String, CodingKey {
        case version
        case status
        case needsOnboarding
        case step
        case providerSkipped
        case firstRun
        case providerConfigured
        case dataDir
        case workspace
        case container
        case completedAt
        case skippedAt
        case updatedAt
        case signals
    }

    public init(from decoder: Decoder) throws {
        let keyed = try decoder.container(keyedBy: CodingKeys.self)
        version = try keyed.decodeIfPresent(Int.self, forKey: .version) ?? 1
        status = try keyed.decodeIfPresent(String.self, forKey: .status) ?? "pending"
        needsOnboarding = try keyed.decodeIfPresent(Bool.self, forKey: .needsOnboarding) ?? false
        step = try keyed.decodeIfPresent(String.self, forKey: .step) ?? "welcome"
        providerSkipped = try keyed.decodeIfPresent(Bool.self, forKey: .providerSkipped) ?? false
        firstRun = try keyed.decodeIfPresent(Bool.self, forKey: .firstRun) ?? false
        providerConfigured = try keyed.decodeIfPresent(Bool.self, forKey: .providerConfigured) ?? false
        dataDir = try keyed.decodeIfPresent(String.self, forKey: .dataDir) ?? ""
        workspace = try keyed.decodeIfPresent(String.self, forKey: .workspace) ?? ""
        container = try keyed.decodeIfPresent(Bool.self, forKey: .container) ?? false
        completedAt = try keyed.decodeIfPresent(String.self, forKey: .completedAt)
        skippedAt = try keyed.decodeIfPresent(String.self, forKey: .skippedAt)
        updatedAt = try keyed.decodeIfPresent(String.self, forKey: .updatedAt)
        signals = try keyed.decodeIfPresent(OnboardingSignals.self, forKey: .signals) ?? OnboardingSignals()
    }
}

public struct OnboardingPatch: Codable, Equatable, Sendable {
    public var status: String?
    public var step: String?
    public var providerSkipped: Bool?

    public init(status: String? = nil, step: String? = nil, providerSkipped: Bool? = nil) {
        self.status = status
        self.step = step
        self.providerSkipped = providerSkipped
    }
}

public struct AgentDetailResponse: Codable, Equatable, Sendable {
    public var agent: String?
    public var session: JSONValue?
    public var resumePoint: JSONValue?
    public var turn: JSONValue?
    public var memory: JSONValue?
    public var selfEdit: JSONValue?
    public var proposals: JSONValue?
    public var jobs: JSONValue?
    public var scheduler: JSONValue?
    public var heartbeat: JSONValue?
    public var context: JSONValue?
    public var restartPending: Bool?
    public var restartDeferred: JSONValue?

    public init(
        agent: String? = nil,
        session: JSONValue? = nil,
        resumePoint: JSONValue? = nil,
        turn: JSONValue? = nil,
        memory: JSONValue? = nil,
        selfEdit: JSONValue? = nil,
        proposals: JSONValue? = nil,
        jobs: JSONValue? = nil,
        scheduler: JSONValue? = nil,
        heartbeat: JSONValue? = nil,
        context: JSONValue? = nil,
        restartPending: Bool? = nil,
        restartDeferred: JSONValue? = nil
    ) {
        self.agent = agent
        self.session = session
        self.resumePoint = resumePoint
        self.turn = turn
        self.memory = memory
        self.selfEdit = selfEdit
        self.proposals = proposals
        self.jobs = jobs
        self.scheduler = scheduler
        self.heartbeat = heartbeat
        self.context = context
        self.restartPending = restartPending
        self.restartDeferred = restartDeferred
    }
}

public struct FocusMessage: Codable, Equatable, Sendable {
    public var id: String?
    public var focusId: String?
    public var seq: Int?
    public var sender: String?
    public var mode: String?
    public var text: String?
    public var meta: JSONValue?
    public var createdAt: String?

    public init(
        id: String? = nil,
        focusId: String? = nil,
        seq: Int? = nil,
        sender: String? = nil,
        mode: String? = nil,
        text: String? = nil,
        meta: JSONValue? = nil,
        createdAt: String? = nil
    ) {
        self.id = id
        self.focusId = focusId
        self.seq = seq
        self.sender = sender
        self.mode = mode
        self.text = text
        self.meta = meta
        self.createdAt = createdAt
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case focusId
        case seq
        case sender
        case mode
        case text
        case meta
        case createdAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try? container.decodeIfPresent(String.self, forKey: .id)
        focusId = try? container.decodeIfPresent(String.self, forKey: .focusId)
        seq = try? container.decodeIfPresent(Int.self, forKey: .seq)
        sender = try? container.decodeIfPresent(String.self, forKey: .sender)
        mode = try? container.decodeIfPresent(String.self, forKey: .mode)
        text = try? container.decodeIfPresent(String.self, forKey: .text)
        meta = try? container.decodeIfPresent(JSONValue.self, forKey: .meta)
        createdAt = try? container.decodeIfPresent(String.self, forKey: .createdAt)
    }
}

public struct FocusCheck: Codable, Equatable, Sendable {
    public var kind: String
    public var label: String?
    public var run: String?
    public var cwd: String?
    public var path: String?
    public var url: String?
    public var expect: String?
    public var sha: String?
    public var timeoutMs: Int?

    public init(
        kind: String,
        label: String? = nil,
        run: String? = nil,
        cwd: String? = nil,
        path: String? = nil,
        url: String? = nil,
        expect: String? = nil,
        sha: String? = nil,
        timeoutMs: Int? = nil
    ) {
        self.kind = kind
        self.label = label
        self.run = run
        self.cwd = cwd
        self.path = path
        self.url = url
        self.expect = expect
        self.sha = sha
        self.timeoutMs = timeoutMs
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: DynamicCodingKey.self)
        kind = (try? container.decodeIfPresent(String.self, forKey: DynamicCodingKey("kind"))) ?? ""
        label = try? container.decodeIfPresent(String.self, forKey: DynamicCodingKey("label"))
        run = try? container.decodeIfPresent(String.self, forKey: DynamicCodingKey("run"))
        cwd = try? container.decodeIfPresent(String.self, forKey: DynamicCodingKey("cwd"))
        path = try? container.decodeIfPresent(String.self, forKey: DynamicCodingKey("path"))
        url = try? container.decodeIfPresent(String.self, forKey: DynamicCodingKey("url"))
        expect = try? container.decodeIfPresent(String.self, forKey: DynamicCodingKey("expect"))
        sha = try? container.decodeIfPresent(String.self, forKey: DynamicCodingKey("sha"))
        timeoutMs = try? container.decodeIfPresent(Int.self, forKey: DynamicCodingKey("timeoutMs"))
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: DynamicCodingKey.self)
        try container.encode(kind, forKey: DynamicCodingKey("kind"))
        try container.encodeIfPresent(label, forKey: DynamicCodingKey("label"))
        try container.encodeIfPresent(run, forKey: DynamicCodingKey("run"))
        try container.encodeIfPresent(cwd, forKey: DynamicCodingKey("cwd"))
        try container.encodeIfPresent(path, forKey: DynamicCodingKey("path"))
        try container.encodeIfPresent(url, forKey: DynamicCodingKey("url"))
        try container.encodeIfPresent(expect, forKey: DynamicCodingKey("expect"))
        try container.encodeIfPresent(sha, forKey: DynamicCodingKey("sha"))
        try container.encodeIfPresent(timeoutMs, forKey: DynamicCodingKey("timeoutMs"))
    }
}

struct DynamicCodingKey: CodingKey {
    var stringValue: String
    var intValue: Int?

    init(_ string: String) {
        self.stringValue = string
        self.intValue = nil
    }

    init?(stringValue: String) {
        self.stringValue = stringValue
        self.intValue = nil
    }

    init?(intValue: Int) {
        self.stringValue = String(intValue)
        self.intValue = intValue
    }
}

public struct FocusEventsResponse: Codable, Equatable, Sendable {
    public var id: String?
    public var title: String?
    public var goal: String?
    public var state: String?
    public var actorState: String?
    public var actorStatus: String?
    public var stageSummary: String?
    public var stages: [String]?
    public var stageCurrent: String?
    public var deliverable: String?
    public var evidence: [String]?
    public var checks: [FocusCheck]?
    public var model: String?
    public var roleId: String?
    public var roleName: String?
    public var machineId: String?
    public var machineName: String?
    public var cwd: String?
    public var repo: String?
    public var usage: JSONValue?
    public var activity: JSONValue?
    public var messages: [FocusMessage]
    public var raw: [String: JSONValue]

    public init(
        id: String? = nil,
        title: String? = nil,
        goal: String? = nil,
        state: String? = nil,
        actorState: String? = nil,
        actorStatus: String? = nil,
        stageSummary: String? = nil,
        stages: [String]? = nil,
        stageCurrent: String? = nil,
        deliverable: String? = nil,
        evidence: [String]? = nil,
        checks: [FocusCheck]? = nil,
        model: String? = nil,
        roleId: String? = nil,
        roleName: String? = nil,
        machineId: String? = nil,
        machineName: String? = nil,
        cwd: String? = nil,
        repo: String? = nil,
        usage: JSONValue? = nil,
        activity: JSONValue? = nil,
        messages: [FocusMessage] = [],
        raw: [String: JSONValue] = [:]
    ) {
        self.id = id
        self.title = title
        self.goal = goal
        self.state = state
        self.actorState = actorState
        self.actorStatus = actorStatus
        self.stageSummary = stageSummary
        self.stages = stages
        self.stageCurrent = stageCurrent
        self.deliverable = deliverable
        self.evidence = evidence
        self.checks = checks
        self.model = model
        self.roleId = roleId
        self.roleName = roleName
        self.machineId = machineId
        self.machineName = machineName
        self.cwd = cwd
        self.repo = repo
        self.usage = usage
        self.activity = activity
        self.messages = messages
        self.raw = raw
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case title
        case goal
        case state
        case actorState
        case actorStatus
        case stageSummary
        case stages
        case stageCurrent
        case deliverable
        case evidence
        case checks
        case model
        case roleId
        case roleName
        case machineId
        case machineName
        case cwd
        case repo
        case usage
        case activity
        case messages
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try? container.decodeIfPresent(String.self, forKey: .id)
        title = try? container.decodeIfPresent(String.self, forKey: .title)
        goal = try? container.decodeIfPresent(String.self, forKey: .goal)
        state = try? container.decodeIfPresent(String.self, forKey: .state)
        actorState = try? container.decodeIfPresent(String.self, forKey: .actorState)
        actorStatus = try? container.decodeIfPresent(String.self, forKey: .actorStatus)
        stageSummary = try? container.decodeIfPresent(String.self, forKey: .stageSummary)
        stages = try? container.decodeIfPresent([String].self, forKey: .stages)
        stageCurrent = try? container.decodeIfPresent(String.self, forKey: .stageCurrent)
        deliverable = try? container.decodeIfPresent(String.self, forKey: .deliverable)
        evidence = try? container.decodeIfPresent([String].self, forKey: .evidence)
        checks = try? container.decodeIfPresent([FocusCheck].self, forKey: .checks)
        model = try? container.decodeIfPresent(String.self, forKey: .model)
        roleId = try? container.decodeIfPresent(String.self, forKey: .roleId)
        roleName = try? container.decodeIfPresent(String.self, forKey: .roleName)
        machineId = try? container.decodeIfPresent(String.self, forKey: .machineId)
        machineName = try? container.decodeIfPresent(String.self, forKey: .machineName)
        cwd = try? container.decodeIfPresent(String.self, forKey: .cwd)
        repo = try? container.decodeIfPresent(String.self, forKey: .repo)
        usage = try? container.decodeIfPresent(JSONValue.self, forKey: .usage)
        activity = try? container.decodeIfPresent(JSONValue.self, forKey: .activity)
        messages = (try? container.decodeIfPresent([FocusMessage].self, forKey: .messages)) ?? []
        if let single = try? decoder.singleValueContainer(),
           let object = try? single.decode([String: JSONValue].self) {
            raw = object
        } else {
            raw = [:]
        }
    }

    public func encode(to encoder: Encoder) throws {
        if !raw.isEmpty {
            try raw.encode(to: encoder)
            return
        }
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(id, forKey: .id)
        try container.encodeIfPresent(title, forKey: .title)
        try container.encodeIfPresent(goal, forKey: .goal)
        try container.encodeIfPresent(state, forKey: .state)
        try container.encodeIfPresent(actorState, forKey: .actorState)
        try container.encodeIfPresent(actorStatus, forKey: .actorStatus)
        try container.encodeIfPresent(stageSummary, forKey: .stageSummary)
        try container.encodeIfPresent(stages, forKey: .stages)
        try container.encodeIfPresent(stageCurrent, forKey: .stageCurrent)
        try container.encodeIfPresent(deliverable, forKey: .deliverable)
        try container.encodeIfPresent(evidence, forKey: .evidence)
        try container.encodeIfPresent(checks, forKey: .checks)
        try container.encodeIfPresent(model, forKey: .model)
        try container.encodeIfPresent(roleId, forKey: .roleId)
        try container.encodeIfPresent(roleName, forKey: .roleName)
        try container.encodeIfPresent(machineId, forKey: .machineId)
        try container.encodeIfPresent(machineName, forKey: .machineName)
        try container.encodeIfPresent(cwd, forKey: .cwd)
        try container.encodeIfPresent(repo, forKey: .repo)
        try container.encodeIfPresent(usage, forKey: .usage)
        try container.encodeIfPresent(activity, forKey: .activity)
        try container.encode(messages, forKey: .messages)
    }
}

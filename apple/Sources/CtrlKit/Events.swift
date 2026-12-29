import Foundation

public actor AgentEventPager {
    public let client: CtrlAPIClient
    public let pageSize: Int
    public let view: String
    public private(set) var events: [AgentEvent] = []
    public private(set) var total: Int = 0
    public private(set) var hasMoreOlder: Bool = false
    public private(set) var isLoading: Bool = false

    public init(client: CtrlAPIClient, pageSize: Int = 50, view: String = "conversation") {
        self.client = client
        self.pageSize = max(1, pageSize)
        self.view = view
    }

    public func loadLatest() async throws {
        guard !isLoading else { return }
        isLoading = true
        defer { isLoading = false }
        let response = try await client.agentEvents(tail: pageSize, view: view)
        events = Self.merge(existing: [], incoming: response.events)
        total = max(response.total, events.count)
        hasMoreOlder = events.first.map { $0.seq > 1 } ?? false
    }

    public func loadOlder() async throws {
        guard !isLoading else { return }
        guard let oldest = events.first?.seq, oldest > 1, hasMoreOlder else {
            hasMoreOlder = false
            return
        }
        isLoading = true
        defer { isLoading = false }
        let response = try await client.agentEvents(tail: pageSize, before: oldest, view: view)
        let previousCount = events.count
        events = Self.merge(existing: events, incoming: response.events)
        total = max(total, response.total, events.count)
        let nextOldest = events.first?.seq ?? oldest
        let progressed = events.count > previousCount || nextOldest < oldest
        hasMoreOlder = !response.events.isEmpty && nextOldest > 1 && progressed
    }

    public func loadSince() async throws {
        guard !isLoading else { return }
        isLoading = true
        defer { isLoading = false }
        let existingMax = events.last?.seq ?? 0
        let since = existingMax + 1
        let response = try await client.agentEvents(since: since, view: view)
        let incoming = Self.newerOnly(response.events, after: existingMax)
        events = Self.merge(existing: events, incoming: incoming)
        total = max(total, response.total, events.count)
        hasMoreOlder = events.first.map { $0.seq > 1 } ?? false
    }

    public static func newerOnly(_ incoming: [AgentEvent], after existingMax: Int) -> [AgentEvent] {
        guard existingMax > 0 else { return incoming }
        return incoming.filter { $0.seq > existingMax }
    }

    public func ingest(_ event: AgentEvent) {
        events = Self.merge(existing: events, incoming: [event])
        total = max(total, events.count, event.seq)
        if let oldest = events.first?.seq {
            hasMoreOlder = oldest > 1
        }
    }

    public func reset() {
        events = []
        total = 0
        hasMoreOlder = false
        isLoading = false
    }

    private static func merge(existing: [AgentEvent], incoming: [AgentEvent]) -> [AgentEvent] {
        var bySeq: [Int: AgentEvent] = [:]
        for event in existing {
            bySeq[event.seq] = event
        }
        for event in incoming {
            bySeq[event.seq] = event
        }
        return bySeq.values.sorted { $0.seq < $1.seq }
    }
}

public enum TimelineKind: String, CaseIterable, Hashable, Sendable {
    case user
    case assistant
    case thinking
    case toolCall
    case toolResult
    case error
    case compaction
    case memoryWrite
    case system
    case unknown
}

public struct TimelineItem: Identifiable, Equatable, Sendable {
    public var id: String
    public var seq: Int
    public var ts: String
    public var kind: TimelineKind
    public var title: String
    public var text: String
    public var detail: String?
    public var toolName: String?
    public var toolStatus: String?
    public var collapsed: Bool
    public var callId: String?
    public var durationMs: Double?

    public init(
        id: String,
        seq: Int,
        ts: String,
        kind: TimelineKind,
        title: String,
        text: String,
        detail: String? = nil,
        toolName: String? = nil,
        toolStatus: String? = nil,
        collapsed: Bool = false,
        callId: String? = nil,
        durationMs: Double? = nil
    ) {
        self.id = id
        self.seq = seq
        self.ts = ts
        self.kind = kind
        self.title = title
        self.text = text
        self.detail = detail
        self.toolName = toolName
        self.toolStatus = toolStatus
        self.collapsed = collapsed
        self.callId = callId
        self.durationMs = durationMs
    }
}

public enum TimelineProjection {
    public static func project(_ events: [AgentEvent]) -> [TimelineItem] {
        var knownCallIds: Set<String> = []
        var resultByCallId: [String: JSONValue] = [:]
        for event in events {
            if event.type == "tool_call" {
                if let callId = nonEmpty(event.data?["callId"]?.stringValue) {
                    knownCallIds.insert(callId)
                }
            } else if event.type == "assistant_message", let calls = event.data?["toolCalls"]?.arrayValue {
                for call in calls {
                    if let callId = nonEmpty(call["callId"]?.stringValue) {
                        knownCallIds.insert(callId)
                    }
                }
            } else if event.type == "tool_result" {
                if let callId = nonEmpty(event.data?["callId"]?.stringValue) {
                    resultByCallId[callId] = event.data
                }
            }
        }

        var items: [TimelineItem] = []
        var toolIndexByCallId: [String: Int] = [:]

        for event in events {
            let baseId = baseId(for: event)
            let data = event.data
            switch event.type {
            case "user_message":
                items.append(
                    TimelineItem(
                        id: baseId,
                        seq: event.seq,
                        ts: event.ts,
                        kind: .user,
                        title: "User",
                        text: data?["text"]?.stringValue ?? "",
                        collapsed: false
                    )
                )
            case "assistant_message":
                let text = data?["text"]?.stringValue ?? ""
                let thinking = data?["thinking"]?.stringValue ?? ""
                let toolCalls = data?["toolCalls"]?.arrayValue ?? []
                if !text.isEmpty || (thinking.isEmpty && toolCalls.isEmpty) {
                    items.append(
                        TimelineItem(
                            id: baseId,
                            seq: event.seq,
                            ts: event.ts,
                            kind: .assistant,
                            title: "Assistant",
                            text: text,
                            collapsed: false
                        )
                    )
                }
                if !thinking.isEmpty {
                    items.append(
                        TimelineItem(
                            id: "\(baseId)-thinking",
                            seq: event.seq,
                            ts: event.ts,
                            kind: .thinking,
                            title: "Thinking",
                            text: thinking,
                            collapsed: true
                        )
                    )
                }
                for (index, call) in toolCalls.enumerated() {
                    let callId = nonEmpty(call["callId"]?.stringValue)
                    let name = nonEmpty(call["name"]?.stringValue) ?? "tool"
                    let identifier = callId.map { "\(baseId)-tool-\($0)" } ?? "\(baseId)-tool-\(index)"
                    if let callId, toolIndexByCallId[callId] != nil {
                        continue
                    }
                    var item = TimelineItem(
                        id: identifier,
                        seq: event.seq,
                        ts: event.ts,
                        kind: .toolCall,
                        title: name,
                        text: argsSummary(call["args"]),
                        detail: detailText(args: call["args"]),
                        toolName: name,
                        toolStatus: nil,
                        collapsed: true,
                        callId: callId
                    )
                    if let callId, let result = resultByCallId[callId] {
                        applyToolResult(result, to: &item)
                    }
                    if let callId {
                        toolIndexByCallId[callId] = items.count
                    }
                    items.append(item)
                }
            case "tool_call":
                let callId = nonEmpty(data?["callId"]?.stringValue)
                let name = nonEmpty(data?["name"]?.stringValue) ?? "tool"
                if let callId, let existingIndex = toolIndexByCallId[callId] {
                    items[existingIndex].title = name
                    items[existingIndex].toolName = name
                    items[existingIndex].text = argsSummary(data?["args"])
                    items[existingIndex].detail = detailText(args: data?["args"])
                    if let result = resultByCallId[callId] {
                        applyToolResult(result, to: &items[existingIndex])
                    }
                    continue
                }
                var item = TimelineItem(
                    id: baseId,
                    seq: event.seq,
                    ts: event.ts,
                    kind: .toolCall,
                    title: name,
                    text: argsSummary(data?["args"]),
                    detail: detailText(args: data?["args"]),
                    toolName: name,
                    toolStatus: nil,
                    collapsed: true,
                    callId: callId
                )
                if let callId, let result = resultByCallId[callId] {
                    applyToolResult(result, to: &item)
                }
                if let callId {
                    toolIndexByCallId[callId] = items.count
                }
                items.append(item)
            case "tool_result":
                let callId = nonEmpty(data?["callId"]?.stringValue)
                if let callId, knownCallIds.contains(callId) {
                    continue
                }
                let name = nonEmpty(data?["name"]?.stringValue) ?? "tool"
                let output = data?["output"]?.stringValue ?? renderJSON(data?["output"])
                var item = TimelineItem(
                    id: baseId,
                    seq: event.seq,
                    ts: event.ts,
                    kind: .toolResult,
                    title: name,
                    text: outputSummary(output),
                    detail: nil,
                    toolName: name,
                    toolStatus: nil,
                    collapsed: true,
                    callId: callId
                )
                applyToolResult(data, to: &item)
                items.append(item)
            case "error":
                let fatal = data?["fatal"]?.boolValue ?? false
                items.append(
                    TimelineItem(
                        id: baseId,
                        seq: event.seq,
                        ts: event.ts,
                        kind: .error,
                        title: "Error",
                        text: data?["message"]?.stringValue ?? "",
                        detail: fatal ? "fatal" : nil,
                        collapsed: false
                    )
                )
            case "compaction":
                let firstKept = data?["firstKeptSeq"]?.intValue
                items.append(
                    TimelineItem(
                        id: baseId,
                        seq: event.seq,
                        ts: event.ts,
                        kind: .compaction,
                        title: "Compaction",
                        text: data?["summary"]?.stringValue ?? "",
                        detail: firstKept.map { "kept from seq \($0)" },
                        collapsed: true
                    )
                )
            case "memory_write":
                let kind = nonEmpty(data?["kind"]?.stringValue)
                let memoryId = nonEmpty(data?["memoryId"]?.stringValue)
                let detail = [kind, memoryId].compactMap { $0 }.joined(separator: " · ")
                items.append(
                    TimelineItem(
                        id: baseId,
                        seq: event.seq,
                        ts: event.ts,
                        kind: .memoryWrite,
                        title: "Memory write",
                        text: data?["text"]?.stringValue ?? "",
                        detail: detail.isEmpty ? nil : detail,
                        collapsed: false
                    )
                )
            case "memory_recall":
                let query = data?["query"]?.stringValue ?? ""
                let text = nonEmpty(data?["text"]?.stringValue) ?? query
                let ids = data?["memoryIds"]?.arrayValue?.compactMap { $0.stringValue } ?? []
                let detail = [query, ids.joined(separator: ",")].filter { !$0.isEmpty }.joined(separator: " · ")
                items.append(
                    TimelineItem(
                        id: baseId,
                        seq: event.seq,
                        ts: event.ts,
                        kind: .system,
                        title: "Memory recall",
                        text: text,
                        detail: detail.isEmpty ? nil : detail,
                        collapsed: false
                    )
                )
            case "focus_notice":
                let title = nonEmpty(data?["title"]?.stringValue) ?? "Focus notice"
                let summary = data?["summary"]?.stringValue ?? ""
                let focusId = nonEmpty(data?["focusId"]?.stringValue)
                let kind = nonEmpty(data?["kind"]?.stringValue)
                let detail = [focusId, kind].compactMap { $0 }.joined(separator: " · ")
                items.append(
                    TimelineItem(
                        id: baseId,
                        seq: event.seq,
                        ts: event.ts,
                        kind: .system,
                        title: title,
                        text: summary,
                        detail: detail.isEmpty ? nil : detail,
                        collapsed: false
                    )
                )
            case "session_created":
                let cwd = data?["cwd"]?.stringValue
                let model = data?["model"]?.stringValue
                let text = [model, cwd].compactMap { $0 }.joined(separator: " · ")
                items.append(
                    TimelineItem(
                        id: baseId,
                        seq: event.seq,
                        ts: event.ts,
                        kind: .system,
                        title: "Session created",
                        text: text,
                        collapsed: false
                    )
                )
            case "assistant_pending":
                let model = data?["model"]?.stringValue
                let step = data?["step"]?.intValue
                let parts = [model, step.map { "step \($0)" }].compactMap { $0 }
                items.append(
                    TimelineItem(
                        id: baseId,
                        seq: event.seq,
                        ts: event.ts,
                        kind: .system,
                        title: "Assistant pending",
                        text: parts.joined(separator: " · "),
                        collapsed: false
                    )
                )
            default:
                items.append(
                    TimelineItem(
                        id: baseId,
                        seq: event.seq,
                        ts: event.ts,
                        kind: .unknown,
                        title: event.type.isEmpty ? "Unknown event" : event.type,
                        text: data.map { clip(renderJSON($0), maxLength: 500) } ?? "",
                        detail: event.type.isEmpty ? nil : event.type,
                        collapsed: true
                    )
                )
            }
        }
        return items
    }

    private static func baseId(for event: AgentEvent) -> String {
        if let id = nonEmpty(event.id) {
            return id
        }
        return "seq-\(event.seq)"
    }

    private static func nonEmpty(_ value: String?) -> String? {
        guard let value, !value.isEmpty else { return nil }
        return value
    }

    private static func applyToolResult(_ data: JSONValue?, to item: inout TimelineItem) {
        let ok = data?["ok"]?.boolValue ?? false
        let status = ok ? "ok" : "failed"
        let name = nonEmpty(data?["name"]?.stringValue)
        let output = data?["output"]?.stringValue ?? renderJSON(data?["output"])
        let summary = outputSummary(output)
        let duration = data?["durationMs"]?.numberValue
        item.toolStatus = status
        if let name {
            item.toolName = name
        }
        item.durationMs = duration
        var parts: [String] = []
        if !summary.isEmpty {
            parts.append(summary)
        }
        if let duration {
            parts.append("\(durationText(duration))ms")
        }
        if !parts.isEmpty {
            item.detail = parts.joined(separator: " · ")
        }
    }

    private static func durationText(_ value: Double) -> String {
        if value.rounded() == value {
            return String(Int(value))
        }
        return String(value)
    }

    private static func argsSummary(_ value: JSONValue?) -> String {
        guard let value else { return "" }
        return clip(renderJSON(value), maxLength: 240)
    }

    private static func detailText(args: JSONValue?) -> String? {
        guard let args else { return nil }
        let rendered = clip(renderJSON(args), maxLength: 2000)
        return rendered.isEmpty ? nil : rendered
    }

    private static func outputSummary(_ output: String) -> String {
        let firstLine = output
            .split(whereSeparator: { $0 == "\n" || $0 == "\r" })
            .map(String.init)
            .first { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
        let source = (firstLine ?? output).trimmingCharacters(in: .whitespaces)
        return clip(source, maxLength: 240)
    }

    private static func clip(_ value: String, maxLength: Int) -> String {
        guard value.count > maxLength else { return value }
        return String(value.prefix(maxLength)) + "…"
    }

    private static func renderJSON(_ value: JSONValue?) -> String {
        guard let value else { return "" }
        switch value {
        case .null:
            return "null"
        case .bool(let flag):
            return flag ? "true" : "false"
        case .number(let number):
            if let whole = Int(exactly: number) {
                return String(whole)
            }
            return String(number)
        case .string(let text):
            return "\"\(escape(text))\""
        case .array(let entries):
            return "[" + entries.map { renderJSON($0) }.joined(separator: ",") + "]"
        case .object(let dictionary):
            let fields = dictionary
                .sorted { $0.key < $1.key }
                .map { "\"\(escape($0.key))\":\(renderJSON($0.value))" }
            return "{" + fields.joined(separator: ",") + "}"
        }
    }

    private static func escape(_ value: String) -> String {
        var result = ""
        for character in value {
            switch character {
            case "\\":
                result += "\\\\"
            case "\"":
                result += "\\\""
            case "\n":
                result += "\\n"
            case "\r":
                result += "\\r"
            case "\t":
                result += "\\t"
            default:
                result.append(character)
            }
        }
        return result
    }
}

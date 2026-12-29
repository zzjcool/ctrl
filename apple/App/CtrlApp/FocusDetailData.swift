#if canImport(SwiftUI)
import Foundation
import CtrlKit

enum FocusDetailTab: String, CaseIterable, Identifiable, Hashable {
    case deliver
    case evidence
    case talk
    case run

    var id: String { rawValue }

    var titleKey: String {
        switch self {
        case .deliver: return "deck.tab.deliver"
        case .evidence: return "deck.tab.evidence"
        case .talk: return "deck.tab.talk"
        case .run: return "deck.tab.run"
        }
    }
}

enum FocusDeckLayout: String {
    case narrow
    case compact
    case wide

    static func resolve(width: CGFloat) -> FocusDeckLayout {
        if !width.isFinite || width <= 0 { return .wide }
        if width <= 640 { return .narrow }
        if width <= 980 { return .compact }
        return .wide
    }
}

enum FocusPrimaryAction: String {
    case ack
    case answer
    case reopen
    case complete
    case drop

    var titleKey: String {
        switch self {
        case .ack: return "deck.markRead"
        case .answer: return "deck.answer"
        case .reopen: return "deck.reopen"
        case .complete: return "deck.markComplete"
        case .drop: return "deck.drop"
        }
    }
}

enum FocusDrawerMetrics {
    static let cornerRadius: CGFloat = 20
    static let headerHeight: CGFloat = 72
    static let handleAreaHeight: CGFloat = 24
    static let headerRowHeight: CGFloat = 48
    static let detailTopbarHeight: CGFloat = 56
    static let tabsHeight: CGFloat = 44
    static let handleWidth: CGFloat = 36
    static let handleHeight: CGFloat = 4
    static let handleTop: CGFloat = 16
    static let touchTarget: CGFloat = 44

    static func drawerHeight(screenHeight: CGFloat) -> CGFloat {
        min(max(screenHeight, 0) * 0.8, 680)
    }

    static func scrimOpacity(dark: Bool) -> Double {
        dark ? 0.6 : 0.42
    }
}

struct FocusEvidenceItem: Identifiable, Hashable {
    let id: String
    let text: String?
    let refKind: String?
    let refId: String?
}

struct FocusJobItem: Identifiable, Hashable {
    let id: String
    let state: String
    let task: String
    let startedAt: String?
    let elapsedMs: Double?
}

struct FocusBlockedRef: Identifiable, Hashable {
    let id: String
    let kind: String
    let refId: String
    let met: Bool
    let detail: String?
}

struct FocusRevisionItem: Identifiable, Hashable {
    let id: String
    let status: String
    let kind: String
    let text: String
    let deliveredJobId: String?
    let seq: Int?
}

struct FocusQuestionItem: Identifiable, Hashable {
    let id: String
    let text: String
    let options: [String]
    let status: String
    let answer: String?
    let askedAt: String?
    let closedAt: String?

    var isOpen: Bool {
        let normalized = status.lowercased()
        return normalized == "open" || normalized == "asking" || normalized.isEmpty
    }
}

struct FocusActivityItem: Identifiable, Hashable {
    let id: String
    let ts: String
    let kind: String
    let text: String
}

struct FocusUsageModelRow: Identifiable, Hashable {
    let id: String
    let model: String
    let calls: Int
    let totalTokens: Int
    let cacheRate: Double
}

struct FocusUsageAgentRow: Identifiable, Hashable {
    let id: String
    let agentKind: String
    let calls: Int
    let totalTokens: Int
    let cacheRate: Double
}

struct FocusStageProgress: Equatable {
    let names: [String]
    let index: Int
    let percent: Int

    var currentName: String {
        guard names.indices.contains(index) else { return names.last ?? "" }
        return names[index]
    }

    var valueText: String {
        guard !names.isEmpty else { return "—" }
        return "\(index + 1)/\(names.count) · \(currentName)"
    }

    var titleText: String {
        names.joined(separator: " → ")
    }
}

struct FocusDetailSnapshot: Identifiable, Equatable {
    let focusID: String
    let item: FocusItem?
    let events: FocusEventsResponse?
    let merged: [String: JSONValue]

    var id: String { focusID }

    init(focusID: String, item: FocusItem?, events: FocusEventsResponse?) {
        self.focusID = focusID
        self.item = item
        self.events = events
        var dict = events?.raw ?? [:]
        if dict["id"]?.stringValue == nil { dict["id"] = .string(focusID) }
        if dict["title"]?.stringValue == nil, let title = item?.title { dict["title"] = .string(title) }
        if dict["text"]?.stringValue == nil, let text = item?.text { dict["text"] = .string(text) }
        if dict["state"]?.stringValue == nil, let state = item?.state { dict["state"] = .string(state) }
        if dict["actorState"]?.stringValue == nil, let value = item?.actorState { dict["actorState"] = .string(value) }
        if dict["actorStatus"]?.stringValue == nil, let value = item?.actorStatus { dict["actorStatus"] = .string(value) }
        if dict["deployRequired"] == nil, let value = item?.deployRequired { dict["deployRequired"] = .bool(value) }
        if dict["key"]?.stringValue == nil, let value = item?.key { dict["key"] = .string(value) }
        if dict["roleId"]?.stringValue == nil, let value = item?.roleId { dict["roleId"] = .string(value) }
        if dict["roleName"]?.stringValue == nil, let value = item?.roleName { dict["roleName"] = .string(value) }
        if dict["machineId"]?.stringValue == nil, let value = item?.machineId { dict["machineId"] = .string(value) }
        if dict["machineName"]?.stringValue == nil, let value = item?.machineName { dict["machineName"] = .string(value) }
        if dict["cwd"]?.stringValue == nil, let value = item?.cwd { dict["cwd"] = .string(value) }
        if dict["stageSummary"]?.stringValue == nil, let value = item?.stageSummary { dict["stageSummary"] = .string(value) }
        if dict["stages"] == nil, let value = item?.stages { dict["stages"] = .array(value.map { .string($0) }) }
        if dict["stageCurrent"]?.stringValue == nil, let value = item?.stageCurrent { dict["stageCurrent"] = .string(value) }
        if dict["updatedAt"]?.stringValue == nil, let value = item?.updatedAt { dict["updatedAt"] = .string(value) }
        if dict["seq"] == nil, let value = item?.seq { dict["seq"] = .number(Double(value)) }
        if dict["unread"] == nil, let value = item?.unread { dict["unread"] = .bool(value) }
        if dict["children"] == nil, let value = item?.children { dict["children"] = .array(value.map { .string($0) }) }
        if dict["stats"] == nil, let value = item?.stats { dict["stats"] = value }
        if dict["usage"] == nil, let value = item?.usage { dict["usage"] = value }
        if dict["questions"] == nil, let value = item?.questions { dict["questions"] = value }
        if dict["blockedBy"] == nil, let value = item?.blockedBy { dict["blockedBy"] = value }
        if dict["asking"] == nil, let value = item?.asking { dict["asking"] = .bool(value) }
        if dict["ready"] == nil, let value = item?.ready { dict["ready"] = .bool(value) }
        if dict["noticeSeq"] == nil, let value = item?.noticeSeq { dict["noticeSeq"] = .number(Double(value)) }
        if dict["source"]?.stringValue == nil, let value = item?.source { dict["source"] = .string(value) }
        if dict["triggerId"]?.stringValue == nil, let value = item?.triggerId { dict["triggerId"] = .string(value) }
        if dict["triggerName"]?.stringValue == nil, let value = item?.triggerName { dict["triggerName"] = .string(value) }
        if dict["reason"]?.stringValue == nil, let value = item?.reason { dict["reason"] = .string(value) }
        if dict["why"]?.stringValue == nil, let value = item?.why { dict["why"] = .string(value) }
        if dict["jobs"]?.arrayValue?.isEmpty ?? true, let value = item?.jobs { dict["jobs"] = value }
        merged = dict
    }

    private func rawString(_ key: String) -> String? {
        guard let value = merged[key]?.stringValue else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private func rawBool(_ key: String) -> Bool? {
        merged[key]?.boolValue
    }

    private func rawInt(_ key: String) -> Int? {
        if let value = merged[key]?.intValue { return value }
        if let number = merged[key]?.numberValue, number.isFinite { return Int(number.rounded()) }
        return nil
    }

    private func rawDouble(_ key: String) -> Double? {
        if let number = merged[key]?.numberValue, number.isFinite { return number }
        if let int = merged[key]?.intValue { return Double(int) }
        return nil
    }

    private func rawArray(_ key: String) -> [JSONValue] {
        merged[key]?.arrayValue ?? []
    }

    private func rawObject(_ key: String) -> [String: JSONValue] {
        merged[key]?.objectValue ?? [:]
    }

    var title: String {
        if let title = rawString("title") { return title }
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let firstLine = body.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? body
        let cleaned = firstLine.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.isEmpty { return focusID }
        return AppFormat.clipped(cleaned, limit: 60)
    }

    var text: String {
        rawString("text") ?? item?.text ?? ""
    }

    var goal: String {
        rawString("goal") ?? ""
    }

    var state: String {
        let base = rawString("state") ?? item?.state ?? "open"
        let actorState = actorState
        let actorStatusValue = actorStatus
        if actorState == "active" {
            return actorStatusValue == "running" ? "doing" : "waiting"
        }
        if actorState == "waiting_human" { return "blocked" }
        if actorState == "stopped" { return "stopped" }
        if actorState == "queued" { return "queued" }
        if actorState == "done" || actorState == "dropped" { return actorState }
        let normalized = base.lowercased()
        if normalized == "stopped" { return "stopped" }
        return normalized
    }

    var actorState: String { rawString("actorState") ?? "" }
    var actorStatus: String { rawString("actorStatus") ?? "" }
    var isTerminal: Bool {
        FocusStatusRules.isTerminal(state: state, actorState: actorState)
    }

    var isUnreadDelivered: Bool {
        FocusStatusRules.isUnreadDelivered(state: state, actorState: actorState, unread: unread)
    }

    var isStopped: Bool {
        FocusStatusRules.isStopped(state: state, actorState: actorState)
    }

    var blockedRefInfos: [FocusBlockedRefInfo] {
        blockedBy.map { ref in
            let status = questions.first(where: { $0.id == ref.refId })?.status
            return FocusBlockedRefInfo(kind: ref.kind, met: ref.met, questionStatus: status, questionText: nil, questionOptions: [])
        }
    }

    var needsHuman: Bool {
        FocusStatusRules.needsHuman(state: state, actorState: actorState, asking: asking, blockedBy: blockedRefInfos)
    }

    var unread: Bool {
        if let value = rawBool("unread") { return value }
        return item?.unread ?? false
    }

    var deployRequired: Bool {
        if let value = rawBool("deployRequired") { return value }
        return item?.deployRequired ?? false
    }

    var source: String { rawString("source") ?? "" }
    var kindValue: String { rawString("kind") ?? "" }
    var triggerName: String { rawString("triggerName") ?? rawString("triggerId") ?? "" }
    var parentId: String { rawString("parentId") ?? rawString("parent") ?? "" }
    var roleId: String { rawString("roleId") ?? "" }
    var roleName: String { rawString("roleName") ?? "" }
    var modelName: String { rawString("model") ?? "" }
    var machineId: String { rawString("machineId") ?? "" }
    var machineName: String { rawString("machineName") ?? "" }
    var cwd: String { rawString("cwd") ?? "" }
    var repo: String { rawString("repo") ?? "" }
    var sessionDir: String { rawString("sessionDir") ?? "" }
    var stageSummary: String { rawString("stageSummary") ?? "" }
    var stageCurrent: String { rawString("stageCurrent") ?? "" }
    var updatedAt: String { rawString("updatedAt") ?? "" }
    var deliveredAt: String { rawString("deliveredAt") ?? "" }
    var ackedAt: String { rawString("ackedAt") ?? "" }
    var ackedBy: String { rawString("ackedBy") ?? "" }
    var noticeSummary: String { rawString("noticeSummary") ?? "" }
    var why: String { rawString("why") ?? "" }
    var reason: String { rawString("reason") ?? "" }
    var accept: String { rawString("accept") ?? "" }
    var checkpoint: String { rawString("checkpoint") ?? "" }
    var watchdogNote: String { rawString("watchdogNote") ?? "" }
    var nextCheckAt: String { rawString("nextCheckAt") ?? "" }
    var keyValue: String { rawString("key") ?? "" }
    var waitingOnFocus: String { rawString("waitingOnFocus") ?? rawString("waitingOn") ?? "" }
    var seq: Int? { rawInt("seq") }
    var noticeSeq: Int? { rawInt("noticeSeq") }
    var relayCount: Int { rawInt("relayCount") ?? 0 }
    var watchdogRenewals: Int { rawInt("watchdogRenewals") ?? 0 }
    var tokenBudget: Int? { rawInt("tokenBudget") }
    var maxSteps: Int? { rawInt("maxSteps") }
    var ready: Bool? { rawBool("ready") }
    var asking: Bool { rawBool("asking") ?? false }

    var originSeqs: [Int] {
        rawArray("originSeqs").compactMap { entry in
            if let int = entry.intValue { return int }
            if let number = entry.numberValue { return Int(number) }
            return nil
        }
    }

    var stages: [String] {
        let rawStages = rawArray("stages")
        if !rawStages.isEmpty {
            return rawStages.compactMap { entry in
                if let text = entry.stringValue { return text }
                if let title = entry["title"]?.stringValue { return title }
                if let name = entry["name"]?.stringValue { return name }
                return nil
            }
        }
        return item?.stages ?? []
    }

    var stageProgress: FocusStageProgress? {
        let names = stages
        if names.isEmpty { return nil }
        let current = stageCurrent
        let index = names.firstIndex(of: current) ?? (isTerminal ? names.count - 1 : 0)
        let clamped = min(max(index, 0), names.count - 1)
        let percent = Int((Double(clamped) / Double(names.count) * 100).rounded())
        return FocusStageProgress(names: names, index: clamped, percent: percent)
    }

    var deliverable: String { rawString("deliverable") ?? "" }

    var evidence: [FocusEvidenceItem] {
        let raw = rawArray("evidence")
        if !raw.isEmpty {
            var result: [FocusEvidenceItem] = []
            for (index, entry) in raw.enumerated() {
                if let text = entry.stringValue {
                    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty {
                        result.append(FocusEvidenceItem(id: "ev-\(index)", text: trimmed, refKind: nil, refId: nil))
                    }
                } else if let object = entry.objectValue {
                    let kind = object["kind"]?.stringValue ?? ""
                    let refId = object["id"]?.stringValue ?? ""
                    if !kind.isEmpty && !refId.isEmpty {
                        result.append(FocusEvidenceItem(id: "ev-\(index)", text: nil, refKind: kind, refId: refId))
                    }
                }
            }
            return result
        }
        return (events?.evidence ?? []).map { text in
            FocusEvidenceItem(id: "ev-\(text.hashValue)", text: text, refKind: nil, refId: nil)
        }
    }

    var checks: [FocusCheck] {
        if let checks = events?.checks, !checks.isEmpty { return checks }
        let raw = rawArray("checks")
        var result: [FocusCheck] = []
        let decoder = JSONDecoder()
        for entry in raw {
            if let text = entry.stringValue {
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    result.append(FocusCheck(kind: "", label: trimmed))
                }
                continue
            }
            if let data = try? JSONEncoder().encode(entry),
               let check = try? decoder.decode(FocusCheck.self, from: data) {
                result.append(check)
            }
        }
        return result
    }

    var messages: [FocusMessage] {
        events?.messages ?? []
    }

    var activity: [FocusActivityItem] {
        let raw = rawArray("activity")
        if !raw.isEmpty {
            return raw.enumerated().compactMap { index, entry in
                guard let object = entry.objectValue else { return nil }
                let ts = object["ts"]?.stringValue ?? ""
                let kind = object["kind"]?.stringValue ?? ""
                let name = object["toolName"]?.stringValue ?? object["name"]?.stringValue ?? object["text"]?.stringValue ?? ""
                guard !ts.isEmpty || !kind.isEmpty || !name.isEmpty else { return nil }
                return FocusActivityItem(id: "act-\(index)", ts: ts, kind: kind, text: name)
            }
        }
        if let array = events?.activity?.arrayValue {
            return array.enumerated().compactMap { index, entry in
                guard let object = entry.objectValue else { return nil }
                let ts = object["ts"]?.stringValue ?? ""
                let kind = object["kind"]?.stringValue ?? ""
                let name = object["toolName"]?.stringValue ?? object["name"]?.stringValue ?? object["text"]?.stringValue ?? ""
                guard !ts.isEmpty || !kind.isEmpty || !name.isEmpty else { return nil }
                return FocusActivityItem(id: "act-\(index)", ts: ts, kind: kind, text: name)
            }
        }
        return []
    }

    var jobs: [FocusJobItem] {
        rawArray("jobs").enumerated().compactMap { index, entry in
            guard let object = entry.objectValue else { return nil }
            let id = object["id"]?.stringValue ?? (object["id"]?.intValue.map(String.init) ?? "")
            if id.isEmpty { return nil }
            let state = object["state"]?.stringValue ?? ""
            let task = object["task"]?.stringValue ?? ""
            let startedAt = object["startedAt"]?.stringValue
            let elapsedMs = object["elapsedMs"]?.numberValue
            return FocusJobItem(id: id, state: state, task: task, startedAt: startedAt, elapsedMs: elapsedMs)
        }
    }

    var proposals: [String] {
        rawArray("proposals").compactMap { entry in
            if let id = entry.stringValue { return id }
            if let id = entry["id"]?.stringValue { return id }
            return nil
        }
    }

    var children: [String] {
        let raw = rawArray("children")
        if !raw.isEmpty { return raw.compactMap { $0.stringValue } }
        return item?.children ?? []
    }

    var blockedBy: [FocusBlockedRef] {
        rawArray("blockedBy").enumerated().compactMap { index, entry in
            guard let object = entry.objectValue else { return nil }
            let kind = object["kind"]?.stringValue ?? ""
            let refId = object["id"]?.stringValue ?? (object["id"]?.intValue.map(String.init) ?? "")
            guard !kind.isEmpty || !refId.isEmpty else { return nil }
            let met = object["met"]?.boolValue ?? false
            return FocusBlockedRef(
                id: "blk-\(index)-\(kind)-\(refId)",
                kind: kind,
                refId: refId,
                met: met,
                detail: object["detail"]?.stringValue
            )
        }
    }

    var unmetBlockedCount: Int {
        blockedBy.filter { !$0.met }.count
    }

    var revisions: [FocusRevisionItem] {
        rawArray("revisions").enumerated().compactMap { index, entry in
            guard let object = entry.objectValue else { return nil }
            let status = object["status"]?.stringValue ?? ""
            let kind = object["kind"]?.stringValue ?? ""
            let text = object["text"]?.stringValue ?? ""
            let jobId = object["deliveredJobId"]?.stringValue
            let seq = object["seq"]?.intValue
            return FocusRevisionItem(
                id: "rev-\(index)",
                status: status,
                kind: kind,
                text: text,
                deliveredJobId: jobId,
                seq: seq
            )
        }
    }

    var questions: [FocusQuestionItem] {
        var result: [FocusQuestionItem] = rawArray("questions").enumerated().compactMap { index, entry in
            guard let object = entry.objectValue else { return nil }
            let id = object["id"]?.stringValue ?? "q-\(index)"
            let text = object["text"]?.stringValue ?? ""
            let options = (object["options"]?.arrayValue ?? []).compactMap { $0.stringValue }
            let status = object["status"]?.stringValue ?? "open"
            return FocusQuestionItem(
                id: id,
                text: text,
                options: options,
                status: status,
                answer: object["answer"]?.stringValue,
                askedAt: object["askedAt"]?.stringValue,
                closedAt: object["closedAt"]?.stringValue
            )
        }
        // blockedBy user refs can carry the full question object; merge them like web detailQuestionList.
        for entry in rawArray("blockedBy") {
            guard let object = entry.objectValue else { continue }
            let kind = object["kind"]?.stringValue ?? ""
            guard kind == "user" else { continue }
            let id = object["id"]?.stringValue ?? (object["id"]?.intValue.map(String.init) ?? "")
            guard !id.isEmpty, let question = object["question"]?.objectValue else { continue }
            let text = question["text"]?.stringValue ?? ""
            guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
            let met = object["met"]?.boolValue ?? false
            let options = (question["options"]?.arrayValue ?? []).compactMap { $0.stringValue }
            let rawStatus = question["status"]?.stringValue ?? ""
            let status = rawStatus.isEmpty ? (met ? "answered" : "open") : (met && rawStatus == "open" ? "answered" : rawStatus)
            let item = FocusQuestionItem(
                id: id,
                text: text,
                options: options,
                status: status,
                answer: question["answer"]?.stringValue,
                askedAt: question["askedAt"]?.stringValue,
                closedAt: question["closedAt"]?.stringValue
            )
            if let index = result.firstIndex(where: { $0.id == id }) {
                let existing = result[index]
                result[index] = FocusQuestionItem(
                    id: id,
                    text: existing.text.isEmpty ? item.text : existing.text,
                    options: existing.options.isEmpty ? item.options : existing.options,
                    status: item.status == "open" && met ? "answered" : (item.status.isEmpty ? existing.status : item.status),
                    answer: item.answer ?? existing.answer,
                    askedAt: existing.askedAt ?? item.askedAt,
                    closedAt: existing.closedAt ?? item.closedAt
                )
            } else {
                result.append(item)
            }
        }
        return result
    }

    var openQuestions: [FocusQuestionItem] {
        questions.filter { $0.isOpen }
    }

    var closedQuestions: [FocusQuestionItem] {
        questions.filter { !$0.isOpen }
    }

    var hasOpenQuestion: Bool {
        if isStopped { return false }
        if state == "blocked" && needsHuman { return true }
        return !openQuestions.isEmpty || asking
    }

    var usageValue: JSONValue? {
        if let raw = merged["usage"], !raw.isNull { return raw }
        return events?.usage
    }

    var usage: FocusUsage? {
        guard let raw = usageValue else { return nil }
        if let data = try? JSONEncoder().encode(raw) {
            return try? JSONDecoder().decode(FocusUsage.self, from: data)
        }
        return nil
    }

    var totalTokens: Int {
        let usage = usage
        if let total = usage?.totalTokens, total > 0 { return total }
        return (usage?.promptTokens ?? 0) + (usage?.completionTokens ?? 0)
    }

    var cacheRate: Double {
        if let rate = usage?.cacheRate, rate.isFinite { return rate }
        let prompt = usage?.promptTokens ?? 0
        if prompt > 0, let cached = usage?.cachedTokens { return Double(cached) / Double(prompt) }
        return 0
    }

    var usageModels: [FocusUsageModelRow] {
        let list = rawObject("usage")["models"]?.arrayValue ?? []
        return list.enumerated().compactMap { index, entry in
            guard let object = entry.objectValue else { return nil }
            let model = object["model"]?.stringValue ?? "—"
            let calls = object["calls"]?.intValue ?? 0
            let total = object["totalTokens"]?.intValue ?? ((object["promptTokens"]?.intValue ?? 0) + (object["completionTokens"]?.intValue ?? 0))
            let cache = object["cacheRate"]?.numberValue ?? 0
            return FocusUsageModelRow(id: "model-\(index)-\(model)", model: model, calls: calls, totalTokens: total, cacheRate: cache)
        }
    }

    var usageAgents: [FocusUsageAgentRow] {
        let list = rawObject("usage")["byAgent"]?.arrayValue ?? []
        return list.enumerated().compactMap { index, entry in
            guard let object = entry.objectValue else { return nil }
            let kind = object["agentKind"]?.stringValue ?? "—"
            let calls = object["calls"]?.intValue ?? 0
            let total = object["totalTokens"]?.intValue ?? ((object["promptTokens"]?.intValue ?? 0) + (object["completionTokens"]?.intValue ?? 0))
            let cache = object["cacheRate"]?.numberValue ?? 0
            return FocusUsageAgentRow(id: "agent-\(index)-\(kind)", agentKind: kind, calls: calls, totalTokens: total, cacheRate: cache)
        }
    }

    var limits: [String: JSONValue] {
        rawObject("limits")
    }

    var leaseLine: String {
        guard let lease = merged["lease"]?.objectValue else { return "" }
        let jobId = lease["jobId"]?.stringValue ?? ""
        if jobId.isEmpty { return "" }
        let until = lease["until"]?.stringValue ?? "-"
        let attempt = lease["attempt"]?.intValue
        return "\(jobId) · until \(until)\(attempt.map { " · attempt \($0)" } ?? "")"
    }

    var heartbeatLine: String {
        var parts: [String] = []
        if !nextCheckAt.isEmpty { parts.append(nextCheckAt) }
        if watchdogRenewals > 0 { parts.append("renewed \(watchdogRenewals)") }
        if !watchdogNote.isEmpty { parts.append(AppFormat.clipped(watchdogNote, limit: 40)) }
        return parts.joined(separator: " · ")
    }

    var primaryAction: FocusPrimaryAction? {
        let state = state
        if unread && isTerminal { return .ack }
        if isStopped { return .reopen }
        if state == "blocked" && hasOpenQuestion { return .answer }
        if state == "done" || state == "dropped" || state == "failed" { return .reopen }
        if state == "doing" || state == "waiting" || state == "review" { return .complete }
        if state == "blocked" { return .drop }
        if state == "open" || state == "queued" { return .drop }
        return nil
    }

    var availableActions: [FocusPrimaryAction] {
        if isStopped { return [.reopen] }
        switch state {
        case "blocked":
            var actions: [FocusPrimaryAction] = []
            if hasOpenQuestion { actions.append(.answer) }
            actions.append(.drop)
            return actions
        case "doing", "waiting", "review":
            return [.complete, .drop]
        case "done", "dropped", "failed":
            return [.reopen]
        case "open", "queued":
            return [.drop]
        default:
            return []
        }
    }

    var tabCounts: [FocusDetailTab: Int] {
        [
            .deliver: 0,
            .evidence: evidence.count,
            .talk: messages.count,
            .run: jobs.count
        ]
    }

    func countText(for tab: FocusDetailTab) -> String? {
        let value = tabCounts[tab] ?? 0
        return value > 0 ? String(value) : nil
    }

    var stateLabelKey: String {
        switch state {
        case "doing": return "deck.state.doing"
        case "open": return "deck.state.open"
        case "queued": return "deck.state.queued"
        case "blocked": return "deck.state.blocked"
        case "waiting": return "deck.state.waiting"
        case "review": return "deck.state.review"
        case "done": return "deck.state.done"
        case "dropped": return "deck.state.dropped"
        case "failed": return "deck.state.failed"
        case "stopped": return "deck.state.stopped"
        default: return "deck.state.open"
        }
    }

    func statusDisplayLabel(language: CtrlLanguage) -> String {
        FocusStatusRules.statusLabel(
            state: state,
            actorState: actorState,
            unread: unread,
            asking: asking,
            blockedBy: blockedRefInfos,
            reason: reason,
            why: why,
            language: language
        )
    }

    /// Machine chip label; local machines are intentionally omitted like Web focusMachineInfo.
    var machineChipLabel: String {
        let name = machineName.trimmingCharacters(in: .whitespacesAndNewlines)
        let id = machineId.trimmingCharacters(in: .whitespacesAndNewlines)
        let localNames: Set<String> = ["local", "本机", "Local"]
        let isLocalName = name.isEmpty || localNames.contains(name)
        if id == "local" || (id.isEmpty && isLocalName) {
            return ""
        }
        if !name.isEmpty && !localNames.contains(name) {
            return name
        }
        return id
    }

    func cwdShort(max limit: Int = 36) -> String {
        let raw = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard raw.count > limit, limit > 8 else { return raw }
        let head = max(4, Int(ceil(Double(limit - 1) / 2.0)))
        let tail = max(4, limit - 1 - head)
        return "\(raw.prefix(head))…\(raw.suffix(tail))"
    }

    var stateToken: String {
        switch state {
        case "doing": return "accent"
        case "blocked": return "danger"
        case "review", "waiting": return "conn-warn"
        case "done": return "conn-ok"
        case "dropped", "failed", "stopped": return "fg-faint"
        case "queued": return "series-4"
        default: return "fg-dim"
        }
    }

    var roleDisplay: String {
        let name = roleName
        if !name.isEmpty { return name }
        return roleId
    }

    var signalsRows: [(key: String, value: String)] {
        var rows: [(String, String)] = []
        let scheduler = ready == false ? "notReady" : (isTerminal ? "ended" : "ready")
        rows.append(("deck.scheduler", scheduler))
        if unmetBlockedCount > 0 {
            rows.append(("deck.blocked", "unmet:\(unmetBlockedCount)"))
        }
        if !why.isEmpty {
            rows.append(("deck.reason", why))
        }
        if isStopped && !reason.isEmpty && reason != why {
            rows.append(("deck.reason", reason))
        }
        if !checks.isEmpty {
            rows.append(("deck.acceptance", "items:\(checks.count)"))
        }
        rows.append(("deck.evidence", "items2:\(evidence.count)"))
        rows.append(("deck.deploy", deployRequired ? "required" : "notNeeded"))
        if !jobs.isEmpty {
            let running = jobs.filter { $0.state == "running" }.count
            rows.append(("deck.job", "jobs:\(running):\(jobs.count)"))
        }
        if !source.isEmpty {
            rows.append(("deck.source", source))
        }
        return rows
    }

    func metaRows(language: CtrlLanguage) -> [(key: String, value: String, isMarkdown: Bool)] {
        var rows: [(String, String, Bool)] = []
        let statusText = "\(statusDisplayLabel(language: language)) · \(state)"
        rows.append((CtrlStrings.text("deck.meta.status", language: language), statusText, false))
        if let progress = stageProgress {
            rows.append((CtrlStrings.text("deck.meta.stage", language: language), progress.valueText, false))
        } else if !stageCurrent.isEmpty {
            rows.append((CtrlStrings.text("deck.meta.stage", language: language), stageCurrent, false))
        }
        if !updatedAt.isEmpty {
            rows.append((CtrlStrings.text("deck.meta.updated", language: language), AppFormat.absoluteTime(updatedAt), false))
        }
        if !machineChipLabel.isEmpty {
            rows.append((CtrlStrings.text("deck.meta.machine", language: language), machineChipLabel, false))
        }
        if !repo.isEmpty {
            rows.append((CtrlStrings.text("deck.meta.directory", language: language), repo, false))
        }
        if !cwd.isEmpty {
            rows.append((CtrlStrings.text("deck.meta.cwd", language: language), cwd, false))
        }
        if !sessionDir.isEmpty {
            rows.append((CtrlStrings.text("deck.meta.sessionDir", language: language), sessionDir, false))
        }
        if !modelName.isEmpty {
            rows.append((CtrlStrings.text("deck.meta.model", language: language), modelName, false))
        }
        if !source.isEmpty {
            rows.append((CtrlStrings.text("deck.meta.source", language: language), source, false))
        }
        if !leaseLine.isEmpty {
            rows.append((CtrlStrings.text("deck.meta.lease", language: language), leaseLine, false))
        }
        if relayCount > 0 {
            rows.append((CtrlStrings.text("deck.meta.relay", language: language), "\(relayCount)", false))
        }
        if !heartbeatLine.isEmpty {
            rows.append((CtrlStrings.text("deck.meta.heartbeat", language: language), heartbeatLine, false))
        }
        if !limits.isEmpty {
            let text = limits.keys.sorted().map { "\($0): \(FocusFieldFormatter.jsonText(limits[$0]!))" }.joined(separator: ", ")
            rows.append((CtrlStrings.text("deck.meta.limits", language: language), text, false))
        }
        if totalTokens > 0 {
            rows.append((CtrlStrings.text("deck.meta.cacheRate", language: language), "\(Int((cacheRate * 100).rounded()))%", false))
        }
        if let duration = usage?.durationMs, duration > 0 {
            rows.append((CtrlStrings.text("deck.meta.duration", language: language), AppFormat.durationMs(duration), false))
        }
        if !accept.isEmpty {
            rows.append((CtrlStrings.text("deck.meta.acceptance", language: language), accept, true))
        }
        if !why.isEmpty {
            rows.append((CtrlStrings.text("deck.meta.stuckAt", language: language), why, true))
        }
        if !reason.isEmpty {
            let reasonKey = isStopped ? "deck.meta.stopReason" : "deck.meta.dropReason"
            rows.append((CtrlStrings.text(reasonKey, language: language), reason, true))
        }
        if !checkpoint.isEmpty {
            let checkpointText = checkpoint
            rows.append((CtrlStrings.text("deck.meta.checkpoint", language: language), checkpointText, true))
        }
        return rows.filter { !$0.1.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }
}

enum FocusFieldFormatter {
    static func jsonText(_ value: JSONValue?) -> String {
        guard let value else { return "—" }
        switch value {
        case .null: return "—"
        case .bool(let flag): return flag ? "true" : "false"
        case .number(let number):
            if number.rounded() == number { return String(Int(number)) }
            return String(number)
        case .string(let text):
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? "—" : trimmed
        case .array, .object:
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
            guard let data = try? encoder.encode(value), let text = String(data: data, encoding: .utf8) else {
                return "—"
            }
            return text
        }
    }

    static func tokens(_ value: Int) -> String {
        if value >= 1_000_000 {
            return String(format: "%.1fM", Double(value) / 1_000_000)
        }
        if value >= 1_000 {
            return String(format: "%.1fk", Double(value) / 1_000)
        }
        return String(value)
    }

    static func time(_ value: String) -> String {
        AppFormat.absoluteTime(value)
    }
}

struct FocusFieldRow: Identifiable, Hashable {
    let key: String
    let value: String
    var id: String { key }
}

struct FocusFieldGroup: Identifiable, Hashable {
    let titleKey: String
    let rows: [FocusFieldRow]
    var id: String { titleKey }
}

enum FocusFieldsCatalog {
    static let canonicalGroups: [(titleKey: String, keys: [String])] = [
        ("deck.group.identity", ["focusId", "title", "state", "unread", "roleId", "roleName", "source", "kind", "triggerName", "parent", "children", "originSeqs", "seq"]),
        ("deck.group.links", ["jobId", "questionId", "proposalId"]),
        ("deck.group.task", ["goal", "text"]),
        ("deck.group.stages", ["stages", "stageCurrent", "stageSummary", "actorState", "actorStatus", "model", "repo", "cwd", "sessionDir", "activeSubagents"]),
        ("deck.group.deliverables", ["deliverable", "evidence"]),
        ("deck.group.verification", ["checks", "deployRequired"]),
        ("deck.group.questions", ["questions", "blockedBy", "ready", "asking", "waitingOnFocus"]),
        ("deck.group.scheduling", ["jobs", "proposals", "limits", "tokenBudget", "maxSteps"]),
        ("deck.group.time", ["updatedAt", "deliveredAt", "ackedAt", "ackedBy", "noticeSeq", "noticeSummary", "lease", "relayCount", "watchdogRenewals", "nextCheckAt", "watchdogNote", "checkpoint"]),
        ("deck.group.reason", ["why", "reason", "accept", "revisions"]),
        ("deck.group.usage", ["usage", "stats"])
    ]

    static let extraGroup: (titleKey: String, keys: [String]) = (
        "deck.group.extra",
        ["key", "dependsOn", "waitingOn", "queuedAt", "queuePosition", "plan", "stage", "childProgress", "messages", "activity"]
    )

    static var canonicalFieldCount: Int {
        canonicalGroups.reduce(0) { $0 + $1.keys.count }
    }

    static var allGroups: [(titleKey: String, keys: [String])] {
        canonicalGroups + [extraGroup]
    }

    static func groups(for snapshot: FocusDetailSnapshot, language: CtrlLanguage) -> [FocusFieldGroup] {
        allGroups.map { group in
            FocusFieldGroup(
                titleKey: group.titleKey,
                rows: group.keys.map { key in
                    FocusFieldRow(key: key, value: value(for: key, snapshot: snapshot, language: language))
                }
            )
        }
    }

    static func filtered(_ groups: [FocusFieldGroup], query: String) -> [FocusFieldGroup] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if needle.isEmpty { return groups }
        return groups.compactMap { group in
            let rows = group.rows.filter { row in
                row.key.lowercased().contains(needle) || row.value.lowercased().contains(needle)
            }
            if rows.isEmpty { return nil }
            return FocusFieldGroup(titleKey: group.titleKey, rows: rows)
        }
    }

    static func canonicalMatches(in groups: [FocusFieldGroup]) -> Int {
        let canonicalKeys = Set(canonicalGroups.flatMap { $0.keys })
        return groups.reduce(0) { partial, group in
            partial + group.rows.filter { canonicalKeys.contains($0.key) }.count
        }
    }

    static func isMonospacedValue(for key: String, value: String) -> Bool {
        let monoKeys: Set<String> = [
            "focusId", "roleId", "parent", "children", "originSeqs", "seq",
            "jobId", "questionId", "proposalId", "stages", "activeSubagents",
            "proposals", "repo", "cwd", "sessionDir", "limits", "stats",
            "updatedAt", "deliveredAt", "ackedAt", "ackedBy", "nextCheckAt", "lease",
            "head", "key", "blockedBy", "revisions", "jobs", "messages", "activity",
            "checks", "questions", "evidence", "dependsOn", "waitingOn", "queuedAt",
            "childProgress", "usage"
        ]
        if monoKeys.contains(key) { return true }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("[") || trimmed.hasPrefix("{") { return true }
        if key.lowercased().hasSuffix("id") { return true }
        return false
    }

    static func value(for key: String, snapshot: FocusDetailSnapshot, language: CtrlLanguage) -> String {
        let dash = "—"
        let raw = snapshot.merged[key]
        switch key {
        case "focusId":
            return snapshot.focusID
        case "title":
            return snapshot.title
        case "state":
            let state = snapshot.actorState.isEmpty ? snapshot.state : snapshot.actorState
            let status = snapshot.actorStatus.isEmpty ? "" : " · \(snapshot.actorStatus)"
            return state.isEmpty ? dash : "\(state)\(status)"
        case "unread":
            return CtrlStrings.text(snapshot.unread ? "deck.field.unread" : "deck.field.read", language: language)
        case "source":
            let source = snapshot.source
            if source == "focus_actor" { return CtrlStrings.text("deck.field.actor", language: language) }
            return source.isEmpty ? dash : source
        case "kind":
            return snapshot.kindValue.isEmpty ? "focus" : snapshot.kindValue
        case "triggerName":
            return snapshot.triggerName.isEmpty ? dash : snapshot.triggerName
        case "parent":
            return snapshot.parentId.isEmpty ? dash : snapshot.parentId
        case "children":
            return snapshot.children.isEmpty ? dash : snapshot.children.joined(separator: ", ")
        case "originSeqs":
            return snapshot.originSeqs.isEmpty ? dash : snapshot.originSeqs.map(String.init).joined(separator: ", ")
        case "seq":
            return snapshot.seq.map(String.init) ?? dash
        case "jobId":
            let ids = snapshot.jobs.map(\.id)
            return ids.isEmpty ? dash : ids.joined(separator: ", ")
        case "questionId":
            let ids = snapshot.questions.map(\.id)
            return ids.isEmpty ? dash : ids.joined(separator: ", ")
        case "proposalId":
            return snapshot.proposals.isEmpty ? dash : snapshot.proposals.joined(separator: ", ")
        case "goal":
            return snapshot.goal.isEmpty ? dash : snapshot.goal
        case "text":
            return snapshot.text.isEmpty ? dash : snapshot.text
        case "stages":
            return snapshot.stages.isEmpty ? dash : snapshot.stages.joined(separator: " → ")
        case "stageCurrent":
            return snapshot.stageCurrent.isEmpty ? dash : snapshot.stageCurrent
        case "stageSummary":
            return snapshot.stageSummary.isEmpty ? dash : snapshot.stageSummary
        case "actorState":
            return snapshot.actorState.isEmpty ? dash : snapshot.actorState
        case "actorStatus":
            return snapshot.actorStatus.isEmpty ? dash : snapshot.actorStatus
        case "model":
            return snapshot.modelName.isEmpty ? dash : snapshot.modelName
        case "repo":
            return snapshot.repo.isEmpty ? dash : snapshot.repo
        case "cwd":
            return snapshot.cwd.isEmpty ? dash : snapshot.cwd
        case "sessionDir":
            return snapshot.sessionDir.isEmpty ? dash : snapshot.sessionDir
        case "activeSubagents":
            return raw.map(FocusFieldFormatter.jsonText) ?? dash
        case "deliverable":
            return snapshot.deliverable.isEmpty ? dash : snapshot.deliverable
        case "evidence":
            if snapshot.evidence.isEmpty { return dash }
            return snapshot.evidence.map { entry in
                if let text = entry.text { return text }
                return "\(entry.refKind ?? "") \(entry.refId ?? "")".trimmingCharacters(in: .whitespaces)
            }.joined(separator: "\n")
        case "checks":
            if snapshot.checks.isEmpty { return dash }
            return snapshot.checks.map { check in
                let label = check.label ?? check.kind
                let target = check.run ?? check.path ?? check.url ?? check.sha ?? ""
                return target.isEmpty ? label : "\(label): \(target)"
            }.joined(separator: "\n")
        case "deployRequired":
            return CtrlStrings.text(snapshot.deployRequired ? "deck.field.deployRequired" : "deck.field.noDeploy", language: language)
        case "questions":
            if snapshot.questions.isEmpty { return dash }
            return snapshot.questions.map { "\($0.id) · \($0.status) · \($0.text)" }.joined(separator: "\n")
        case "blockedBy":
            if snapshot.blockedBy.isEmpty { return dash }
            return snapshot.blockedBy.map { "\($0.kind) \($0.refId) · \(CtrlStrings.text($0.met ? "deck.met" : "deck.notMet", language: language))" }.joined(separator: "\n")
        case "ready":
            guard let ready = snapshot.ready else { return dash }
            return CtrlStrings.text(ready ? "deck.field.ready" : "deck.notReady", language: language)
        case "asking":
            return raw?.boolValue.map { $0 ? "true" : "false" } ?? dash
        case "waitingOnFocus":
            return snapshot.waitingOnFocus.isEmpty ? dash : snapshot.waitingOnFocus
        case "jobs":
            if snapshot.jobs.isEmpty { return dash }
            return snapshot.jobs.map { "\($0.id) · \($0.state) · \($0.task)" }.joined(separator: "\n")
        case "proposals":
            return snapshot.proposals.isEmpty ? dash : snapshot.proposals.joined(separator: ", ")
        case "limits":
            return snapshot.limits.isEmpty ? dash : FocusFieldFormatter.jsonText(.object(snapshot.limits))
        case "tokenBudget":
            return snapshot.tokenBudget.map(String.init) ?? dash
        case "maxSteps":
            return snapshot.maxSteps.map(String.init) ?? dash
        case "updatedAt":
            return snapshot.updatedAt.isEmpty ? dash : FocusFieldFormatter.time(snapshot.updatedAt)
        case "deliveredAt":
            return snapshot.deliveredAt.isEmpty ? dash : FocusFieldFormatter.time(snapshot.deliveredAt)
        case "ackedAt":
            return snapshot.ackedAt.isEmpty ? dash : FocusFieldFormatter.time(snapshot.ackedAt)
        case "ackedBy":
            return snapshot.ackedBy.isEmpty ? dash : snapshot.ackedBy
        case "noticeSeq":
            return snapshot.noticeSeq.map(String.init) ?? dash
        case "noticeSummary":
            return snapshot.noticeSummary.isEmpty ? dash : snapshot.noticeSummary
        case "lease":
            return snapshot.leaseLine.isEmpty ? dash : snapshot.leaseLine
        case "relayCount":
            return String(snapshot.relayCount)
        case "watchdogRenewals":
            return String(snapshot.watchdogRenewals)
        case "nextCheckAt":
            return snapshot.nextCheckAt.isEmpty ? dash : FocusFieldFormatter.time(snapshot.nextCheckAt)
        case "watchdogNote":
            return snapshot.watchdogNote.isEmpty ? dash : snapshot.watchdogNote
        case "checkpoint":
            return snapshot.checkpoint.isEmpty ? dash : snapshot.checkpoint
        case "why":
            return snapshot.why.isEmpty ? dash : snapshot.why
        case "reason":
            return snapshot.reason.isEmpty ? dash : snapshot.reason
        case "accept":
            return snapshot.accept.isEmpty ? dash : snapshot.accept
        case "revisions":
            if snapshot.revisions.isEmpty { return dash }
            return snapshot.revisions.map { "\($0.status) · \($0.kind) · \($0.text)" }.joined(separator: "\n")
        case "usage":
            guard snapshot.usageValue != nil else { return dash }
            var parts: [String] = []
            if snapshot.totalTokens > 0 {
                parts.append(CtrlStrings.text("deck.field.tokens", language: language).replacingOccurrences(of: "{0}", with: FocusFieldFormatter.tokens(snapshot.totalTokens)))
            }
            if snapshot.cacheRate > 0 {
                parts.append(CtrlStrings.text("deck.field.cache", language: language).replacingOccurrences(of: "{0}", with: String(Int((snapshot.cacheRate * 100).rounded()))))
            }
            if let calls = snapshot.usage?.calls {
                parts.append(CtrlStrings.text("deck.field.calls", language: language).replacingOccurrences(of: "{0}", with: String(calls)))
            }
            if let steps = snapshot.usage?.steps {
                parts.append(CtrlStrings.text("deck.field.steps", language: language).replacingOccurrences(of: "{0}", with: String(steps)))
            }
            if let duration = snapshot.usage?.durationMs, duration > 0 {
                parts.append(AppFormat.durationMs(duration))
            }
            return parts.isEmpty ? FocusFieldFormatter.jsonText(snapshot.usageValue) : parts.joined(separator: " · ")
        case "stats":
            return FocusFieldFormatter.jsonText(snapshot.merged["stats"])
        case "stage":
            return snapshot.stageCurrent.isEmpty ? dash : snapshot.stageCurrent
        case "messages":
            if snapshot.messages.isEmpty { return dash }
            return snapshot.messages.suffix(40).map { "\($0.sender ?? "system") · \($0.text ?? "")" }.joined(separator: "\n")
        case "activity":
            if snapshot.activity.isEmpty { return dash }
            return snapshot.activity.suffix(40).map { "\($0.ts) · \($0.kind) · \($0.text)" }.joined(separator: "\n")
        default:
            return raw.map(FocusFieldFormatter.jsonText) ?? dash
        }
    }
}

#else
struct FocusDetailDataPlaceholder {}
#endif

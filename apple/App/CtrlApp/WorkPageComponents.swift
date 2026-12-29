#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

// MARK: - Shared copy

func workT(_ language: CtrlLanguage, _ zh: String, _ en: String) -> String {
    language == .zhCN ? zh : en
}

// MARK: - Formatting

enum WorkFormat {
    static let dash = "—"

    static func groupedInt(_ value: Int) -> String {
        let negative = value < 0
        let digits = Array(String(abs(value)))
        var out = ""
        for (index, digit) in digits.enumerated() {
            if index > 0 && (digits.count - index) % 3 == 0 {
                out.append(",")
            }
            out.append(digit)
        }
        return negative ? "-\(out)" : out
    }

    static func count(_ value: Double?) -> String {
        guard let value, value.isFinite else { return dash }
        let rounded = value.rounded()
        if abs(value - rounded) < 0.0001 {
            return groupedInt(Int(rounded))
        }
        return String(format: "%.1f", value)
    }

    static func count(_ value: Int?) -> String {
        guard let value else { return dash }
        return groupedInt(value)
    }

    static func token(_ value: Double?) -> String {
        guard let value, value.isFinite else { return dash }
        let absValue = abs(value)
        if absValue >= 1_000_000_000 {
            let scaled = value / 1_000_000_000
            return String(format: absValue >= 10_000_000_000 ? "%.0fB" : "%.1fB", scaled)
        }
        if absValue >= 1_000_000 {
            let scaled = value / 1_000_000
            return String(format: absValue >= 10_000_000 ? "%.0fM" : "%.1fM", scaled)
        }
        if absValue >= 1_000 {
            let scaled = value / 1_000
            return String(format: absValue >= 10_000 ? "%.0fk" : "%.1fk", scaled)
        }
        return groupedInt(Int(value.rounded()))
    }

    static func bytes(_ value: Double?) -> String {
        guard let value, value.isFinite else { return dash }
        let absValue = abs(value)
        if absValue >= 1_073_741_824 {
            return String(format: "%.1f GB", value / 1_073_741_824)
        }
        if absValue >= 1_048_576 {
            return String(format: "%.1f MB", value / 1_048_576)
        }
        if absValue >= 1_024 {
            return String(format: "%.1f KB", value / 1_024)
        }
        return "\(Int(value.rounded())) B"
    }

    static func rate(_ value: Double?) -> String {
        guard let value, value.isFinite, value >= 0 else { return dash }
        if value < 1_024 {
            return "\(Int(value.rounded())) B/s"
        }
        let kb = value / 1_024
        if kb < 999.5 {
            return "\(Int(kb.rounded())) KB/s"
        }
        return "\(Int((value / 1_048_576).rounded())) MB/s"
    }

    static func ratio(_ value: Double?) -> String {
        guard let value, value.isFinite else { return dash }
        let pct = min(100, max(0, value * 100))
        return String(format: "%.1f%%", pct)
    }

    static func percent(_ value: Double?) -> String {
        guard let value, value.isFinite else { return dash }
        return String(format: "%.1f%%", min(100, max(0, value)))
    }

    static func wholePercent(_ value: Double?) -> String {
        guard let value, value.isFinite else { return dash }
        return "\(Int(min(100, max(0, value)).rounded()))%"
    }

    static func millis(_ value: Double?) -> String {
        guard let value, value.isFinite, value >= 0 else { return dash }
        if value < 1_000 {
            return "\(Int(value.rounded()))ms"
        }
        if value < 10_000 {
            return String(format: "%.1fs", value / 1_000)
        }
        if value < 60_000 {
            return "\(Int((value / 1_000).rounded()))s"
        }
        let total = Int((value / 1_000).rounded())
        let hours = total / 3_600
        let minutes = (total % 3_600) / 60
        let seconds = total % 60
        if hours > 0 {
            return String(format: "%dh%02dm", hours, minutes)
        }
        return String(format: "%dm%02ds", minutes, seconds)
    }

    static func isoDate(_ raw: String?) -> Date? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return AppFormat.parseDate(trimmed)
    }

    static func stamp(_ raw: String?, timeZone: String? = nil) -> String {
        guard let date = isoDate(raw) else { return dash }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        if let timeZone, !timeZone.isEmpty, let zone = TimeZone(identifier: timeZone) {
            formatter.timeZone = zone
        }
        formatter.dateFormat = "yyyy-MM-dd HH:mm:ss"
        return formatter.string(from: date)
    }

    static func shortStamp(_ raw: String?) -> String {
        guard let date = isoDate(raw) else { return dash }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "MM-dd HH:mm"
        return formatter.string(from: date)
    }

    static func clockStamp(_ raw: String?) -> String {
        guard let date = isoDate(raw) else { return dash }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "HH:mm:ss"
        return formatter.string(from: date)
    }

    static func ago(_ raw: String?, language: CtrlLanguage) -> String {
        guard let date = isoDate(raw) else { return dash }
        let diff = Date().timeIntervalSince(date)
        if diff < 0 {
            return shortStamp(raw)
        }
        if diff < 45 {
            return workT(language, "刚刚", "Just now")
        }
        if diff < 3_600 {
            let minutes = max(1, Int(diff / 60))
            return workT(language, "\(minutes) 分钟前", "\(minutes) min ago")
        }
        if diff < 86_400 {
            let hours = max(1, Int(diff / 3_600))
            return workT(language, "\(hours) 小时前", "\(hours)h ago")
        }
        let days = max(1, Int(diff / 86_400))
        return workT(language, "\(days) 天前", "\(days) days ago")
    }

    static func metricKind(_ metric: String) -> String {
        if metric.hasSuffix("Rate") { return "ratio" }
        if metric.hasSuffix("Ms") { return "ms" }
        return "integer"
    }

    static func metricValue(_ metric: String, _ value: Double?) -> String {
        switch metricKind(metric) {
        case "ratio":
            return ratio(value)
        case "ms":
            return millis(value)
        default:
            return count(value)
        }
    }

    static func metricPair(_ metric: String, value: Double?, threshold: Double?) -> String {
        "\(metricValue(metric, value)) / \(metricValue(metric, threshold))"
    }

    static func scheduleDescription(kind: String, expr: String, language: CtrlLanguage) -> String {
        let raw = expr.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.isEmpty {
            return workT(language, "未设置表达式", "No expression set")
        }
        if kind == "once" {
            return workT(language, "一次性运行", "One-time run")
        }
        if kind == "every" {
            let lower = raw.lowercased()
            let token = lower.hasPrefix("every") ? String(lower.dropFirst(5)).trimmingCharacters(in: .whitespaces) : lower
            if let last = token.last, "smhd".contains(last) {
                let numberPart = String(token.dropLast()).trimmingCharacters(in: .whitespaces)
                if let amount = Int(numberPart) {
                    let unitZh: String
                    let unitEn: String
                    switch String(last) {
                    case "s": unitZh = "秒"; unitEn = "seconds"
                    case "m": unitZh = "分钟"; unitEn = "minutes"
                    case "h": unitZh = "小时"; unitEn = "hours"
                    case "d": unitZh = "天"; unitEn = "days"
                    default: return workT(language, "固定间隔", "Fixed interval")
                    }
                    return workT(language, "每 \(amount) \(unitZh)", "Every \(amount) \(unitEn)")
                }
            }
            return workT(language, "固定间隔", "Fixed interval")
        }
        let lower = raw.lowercased()
        switch lower {
        case "@hourly": return workT(language, "每小时整点", "Every hour on the hour")
        case "@daily": return workT(language, "每天 00:00", "Daily at 00:00")
        case "@weekly": return workT(language, "每周日 00:00", "Sundays at 00:00")
        case "@monthly": return workT(language, "每月 1 日 00:00", "Monthly on the 1st at 00:00")
        default: break
        }
        let fields = raw.split(whereSeparator: { $0 == " " || $0 == "\t" }).map(String.init)
        guard fields.count == 5 else {
            return workT(language, "cron 计划", "cron schedule")
        }
        let minute = fields[0]
        let hour = fields[1]
        let dom = fields[2]
        let month = fields[3]
        let dow = fields[4]
        func two(_ value: String) -> String {
            guard let number = Int(value) else { return value }
            return String(format: "%02d", number)
        }
        if minute == "*" && hour == "*" && dom == "*" && month == "*" && dow == "*" {
            return workT(language, "每分钟", "Every minute")
        }
        if minute.hasPrefix("*/"), hour == "*", dom == "*", month == "*", dow == "*" {
            let count = String(minute.dropFirst(2))
            return workT(language, "每 \(count) 分钟", "Every \(count) minutes")
        }
        let numeric: (String) -> Bool = { Int($0) != nil }
        if numeric(minute), numeric(hour), dom == "*", month == "*", dow == "*" {
            let time = "\(two(hour)):\(two(minute))"
            return workT(language, "每天 \(time)", "Daily at \(time)")
        }
        if numeric(minute), numeric(hour), dom == "*", month == "*", dow == "1-5" {
            let time = "\(two(hour)):\(two(minute))"
            return workT(language, "工作日 \(time)", "Weekdays \(time)")
        }
        if numeric(minute), numeric(hour), numeric(dom), month == "*", dow == "*" {
            let time = "\(two(hour)):\(two(minute))"
            return workT(language, "每月 \(dom) 日 \(time)", "Monthly on day \(dom) at \(time)")
        }
        return "cron \(raw)"
    }
}

// MARK: - Defensive JSON parsing

enum WorkParse {
    static func object(_ value: JSONValue?) -> [String: JSONValue]? {
        guard case .object(let dictionary)? = value else { return nil }
        return dictionary
    }

    static func array(_ value: JSONValue?) -> [JSONValue]? {
        guard case .array(let items)? = value else { return nil }
        return items
    }

    static func rawString(_ value: JSONValue?) -> String {
        guard let value else { return "" }
        switch value {
        case .string(let text):
            return text
        case .number(let number):
            if number.rounded() == number { return String(Int(number)) }
            return String(number)
        case .bool(let flag):
            return flag ? "true" : "false"
        default:
            return ""
        }
    }

    static func string(_ value: JSONValue?) -> String {
        rawString(value).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func optional(_ value: JSONValue?) -> String? {
        let text = string(value)
        return text.isEmpty ? nil : text
    }

    static func rawText(_ value: JSONValue?) -> String {
        rawString(value)
    }

    static func double(_ value: JSONValue?) -> Double? {
        guard let value else { return nil }
        switch value {
        case .number(let number):
            return number.isFinite ? number : nil
        case .string(let text):
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, let number = Double(trimmed), number.isFinite else { return nil }
            return number
        default:
            return nil
        }
    }

    static func int(_ value: JSONValue?) -> Int? {
        guard let number = double(value), let exact = Int(exactly: number.rounded()) else { return nil }
        return exact
    }

    static func bool(_ value: JSONValue?) -> Bool? {
        guard let value else { return nil }
        switch value {
        case .bool(let flag):
            return flag
        case .number(let number):
            return number != 0
        case .string(let text):
            let lower = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if lower == "true" || lower == "1" { return true }
            if lower == "false" || lower == "0" { return false }
            return nil
        default:
            return nil
        }
    }

    static func strings(_ value: JSONValue?) -> [String] {
        guard let items = array(value) else { return [] }
        var seen = Set<String>()
        var result: [String] = []
        for item in items {
            let text = string(item)
            if !text.isEmpty && seen.insert(text).inserted {
                result.append(text)
            }
        }
        return result
    }

    static func stringArrayRaw(_ value: JSONValue?) -> [String] {
        guard let items = array(value) else { return [] }
        return items.map { string($0) }.filter { !$0.isEmpty }
    }

    static func dateString(_ value: JSONValue?) -> String? {
        optional(value)
    }
}

// MARK: - Models

struct WorkRole: Identifiable, Equatable {
    let id: String
    let name: String
    let description: String
    let workdir: String
    let systemPrompt: String
    let skills: [String]
    let mcpServers: [String]
    let extensions: [String]
    let machines: [String]
}

struct WorkMachineHealth: Equatable {
    let os: String?
    let arch: String?
    let latencyMs: Double?
    let error: String?
    let checkedAt: String?
}

struct WorkMachine: Identifiable, Equatable {
    let id: String
    let name: String
    let kind: String
    let state: String
    let tags: [String]
    let host: String?
    let port: Int?
    let username: String?
    let authType: String?
    let roleCount: Int
    let disabled: Bool
    let builtin: Bool
    let health: WorkMachineHealth?
    let associatedRoleNames: [String]
}

struct WorkMachineMetrics: Equatable {
    let available: Bool
    let cpuPercent: Double?
    let memPercent: Double?
    let memUsedBytes: Double?
    let memTotalBytes: Double?
    let netRxBps: Double?
    let netTxBps: Double?
    let error: String?
}

struct WorkCapability: Identifiable, Equatable {
    let id: String
    let kind: String
    let name: String
    let description: String
    let sourceType: String
    let enabled: Bool
    let validationOK: Bool?
    let validationError: String?
    let validationWarnings: [String]
    let refs: Int

    var healthKind: String {
        if !enabled { return "off" }
        guard let validationOK else { return "unchecked" }
        return validationOK ? "ok" : "error"
    }
}

struct WorkTriggerTemplate: Equatable {
    let title: String
    let goal: String
    let role: String
    let machine: String
    let stages: [String]
}

struct WorkTrigger: Identifiable, Equatable {
    let id: String
    let name: String
    let kind: String
    let expr: String
    let timezone: String
    let timezoneInherited: Bool
    let enabled: Bool
    let template: WorkTriggerTemplate
    let nextRunAt: String?
    let lastRunAt: String?
    let lastStatus: String?
    let lastError: String?
    let failureStreak: Int
}

struct WorkMemory: Identifiable, Equatable {
    let id: String
    let kind: String
    let text: String
    let state: String
    let createdAt: String
    let note: String?
    let refs: [Int]
    let tags: [String]
    let importance: Double?
    let pinned: Bool
    let pointer: Bool
    let intoId: String?
    let reasonText: String?

    var isActive: Bool {
        state == "raw" || state == "live"
    }
}

struct WorkMemoryWrite: Identifiable, Equatable {
    let id: String
    let op: String
    let at: String
    let target: String
    let summary: String
}

struct WorkMemoryHit: Identifiable, Equatable {
    let id: String
    let seq: Int
    let type: String
    let ts: String
    let snippet: String
}

struct WorkVerdictItem: Equatable {
    let metric: String
    let label: String
    let value: Double?
    let threshold: Double?
    let direction: String
    let breached: Bool
    let detail: String?
    let since: String?
    let knownBad: String?
}

struct WorkVerdict: Equatable {
    let level: String?
    let items: [WorkVerdictItem]
}

struct WorkUsageBucket: Equatable {
    let calls: Double?
    let promptTokens: Double?
    let completionTokens: Double?
    let cachedTokens: Double?
    let ms: Double?
}

struct WorkObserveCost: Equatable {
    let today: WorkUsageBucket?
    let yesterday: WorkUsageBucket?
    let avg7d: WorkUsageBucket?
    let notes: [String]

    var cacheRate: Double? {
        guard let prompt = today?.promptTokens, let cached = today?.cachedTokens, prompt > 0 else { return nil }
        return min(1, max(0, cached / prompt))
    }

    var todayTokens: Double? {
        guard let today, today.promptTokens != nil || today.completionTokens != nil else { return nil }
        return (today.promptTokens ?? 0) + (today.completionTokens ?? 0)
    }
}

struct WorkLoopLag: Equatable {
    let enabled: Bool
    let samples: Double?
    let p50Ms: Double?
    let p95Ms: Double?
    let p99Ms: Double?
    let maxMs: Double?
    let over200: Double?
    let blockedCount: Double?
    let lastBlockedAt: String?
}

struct WorkSlowOp: Equatable, Identifiable {
    var id: String { op }
    let op: String
    let count: Double?
    let totalMs: Double?
    let avgMs: Double?
    let maxMs: Double?
    let lastMs: Double?
    let lastAt: String?
}

struct WorkSlowOps: Equatable {
    let enabled: Bool
    let thresholdMs: Double?
    let total: Double?
    let ops: [WorkSlowOp]
}

struct WorkEventReadBucket: Equatable {
    let reads: Double?
    let rows: Double?
    let ms: Double?
    let sqlMs: Double?
}

struct WorkEventReads: Equatable {
    let uptimeMs: Double?
    let incremental: Bool
    let hit: WorkEventReadBucket?
    let full: WorkEventReadBucket?
    let incr: WorkEventReadBucket?
    let window: WorkEventReadBucket?
}

struct WorkObserveLatency: Equatable {
    let loopLag: WorkLoopLag?
    let slowOps: WorkSlowOps?
    let eventReads: WorkEventReads?
}

struct WorkObserveMemory: Equatable {
    let memories: Double?
    let raw: Double?
    let edges: Double?
    let summaries: Double?
    let compactionRunning: Bool
    let compactionFailures: Double?
    let needsAttention: Bool
    let lastStopped: String?
    let lastStartedAt: String?
    let rawCount: Double?
    let liveCount: Double?
    let ratio: Double?
}

struct WorkQueueWorkers: Equatable {
    let total: Double?
    let succeeded: Double?
    let failed: Double?
    let timedOut: Double?
    let killed: Double?
    let running: Double?
    let queued: Double?
    let successRate: Double?
    let timeoutRate: Double?
}

struct WorkJobsDirs: Equatable {
    let total: Double?
    let orphan: Double?
    let totalBytes: Double?
    let unrecorded: Double?
    let preLedger: Double?
}

struct WorkQueueGit: Equatable {
    let worktrees: Double?
    let selfBranches: Double?
    let workerBranches: Double?
    let pendingEdits: Double?
}

struct WorkQueueDisk: Equatable {
    let memoryDbBytes: Double?
    let storeSqliteBytes: Double?
    let eventsJsonlBytes: Double?
    let jobsBytes: Double?
    let worktreesBytes: Double?
}

struct WorkObserveQueue: Equatable {
    let cachedAt: String?
    let stale: Bool
    let workers: WorkQueueWorkers?
    let jobsDirs: WorkJobsDirs?
    let git: WorkQueueGit?
    let disk: WorkQueueDisk?
    let error: String?
}

struct WorkAnomalyCount: Identifiable, Equatable {
    let id: String
    let label: String
    let count: Double?
    let lastAt: String?
    let sample: String?
}

struct WorkObserveAnomalies: Equatable {
    let from: String?
    let to: String?
    let truncated: Bool
    let counts: [WorkAnomalyCount]
}

struct WorkObserve: Equatable {
    let generatedAt: String?
    let days: Int?
    let verdict: WorkVerdict?
    let cost: WorkObserveCost?
    let latency: WorkObserveLatency?
    let memory: WorkObserveMemory?
    let queue: WorkObserveQueue?
    let anomalies: WorkObserveAnomalies?
    let hasData: Bool
}

struct WorkHostSample: Equatable {
    let at: String?
    let cpuPercent: Double?
    let cores: Double?
    let memoryUsedBytes: Double?
    let memoryTotalBytes: Double?
    let memoryPercent: Double?
    let rxBytesPerSec: Double?
    let txBytesPerSec: Double?
    let ctrlRssBytes: Double?
}

struct WorkHostToday: Equatable {
    let date: String?
    let focusDone: Double?
    let focusDropped: Double?
    let focusActive: Double?
    let focusDispatched: Double?
    let workersTotal: Double?
    let workersRunning: Double?
    let workersSucceeded: Double?
    let workersFailed: Double?
    let workersTimeout: Double?
    let workersKilled: Double?
    let workersDispatched: Double?
}

struct WorkHost: Equatable {
    let generatedAt: String?
    let sample: WorkHostSample?
    let today: WorkHostToday?
}

struct WorkProposal: Identifiable, Equatable {
    let id: String
    let task: String
    let branch: String
    let base: String
    let status: String
    let summary: String
    let diffstat: String
    let error: String
    let focusId: String
    let jobId: String
    let createdAt: String
}

// MARK: - Parsers

enum WorkParsers {
    static func roles(_ value: JSONValue?) -> [WorkRole] {
        let root = WorkParse.object(value) ?? [:]
        let list = WorkParse.array(root["roles"]) ?? WorkParse.array(value) ?? []
        var seen = Set<String>()
        var result: [WorkRole] = []
        for (index, item) in list.enumerated() {
            guard let object = WorkParse.object(item) else { continue }
            let rawID = WorkParse.string(object["id"])
            let name = WorkParse.string(object["name"])
            let fallbackID = name.isEmpty ? "role-\(index)" : "role-\(name)-\(index)"
            var id = rawID.isEmpty ? fallbackID : rawID
            if !seen.insert(id).inserted {
                id = "\(id)-\(index)"
                _ = seen.insert(id)
            }
            result.append(
                WorkRole(
                    id: id,
                    name: name.isEmpty ? (rawID.isEmpty ? "—" : rawID) : name,
                    description: WorkParse.string(object["description"]),
                    workdir: WorkParse.string(object["workdir"]),
                    systemPrompt: WorkParse.rawText(object["systemPrompt"]).trimmingCharacters(in: .whitespacesAndNewlines),
                    skills: WorkParse.strings(object["skills"]),
                    mcpServers: WorkParse.strings(object["mcpServers"]),
                    extensions: WorkParse.strings(object["extensions"]),
                    machines: WorkParse.strings(object["machines"])
                )
            )
        }
        return result
    }

    static func machines(_ value: JSONValue?, language: CtrlLanguage) -> [WorkMachine] {
        let root = WorkParse.object(value) ?? [:]
        let list = WorkParse.array(root["machines"]) ?? WorkParse.array(value) ?? []
        var result: [WorkMachine] = []
        var seen = Set<String>()
        for (index, item) in list.enumerated() {
            guard let object = WorkParse.object(item) else { continue }
            let id = WorkParse.optional(object["id"]) ?? "machine-\(index)"
            if seen.contains(id) { continue }
            _ = seen.insert(id)
            let kind = WorkParse.optional(object["kind"]) ?? (id == "local" ? "local" : "ssh")
            let policy = WorkParse.object(object["policy"]) ?? [:]
            let disabled = WorkParse.bool(policy["disabled"]) == true || WorkParse.string(object["state"]) == "disabled"
            let roleCountRaw = WorkParse.int(object["roleCount"])
            let associatedRoles = WorkParse.array(object["associatedRoles"]) ?? []
            let roleNames = associatedRoles.compactMap { entry -> String? in
                guard let roleObj = WorkParse.object(entry) else { return nil }
                return WorkParse.optional(roleObj["name"]) ?? WorkParse.optional(roleObj["id"])
            }
            let healthObject = WorkParse.object(object["health"])
            let health: WorkMachineHealth? = healthObject.map { h in
                WorkMachineHealth(
                    os: WorkParse.optional(h["os"]),
                    arch: WorkParse.optional(h["arch"]),
                    latencyMs: WorkParse.double(h["latencyMs"]),
                    error: WorkParse.optional(h["error"]),
                    checkedAt: WorkParse.optional(h["checkedAt"])
                )
            }
            let rawName = WorkParse.string(object["name"])
            let displayName: String
            if kind == "local" || id == "local" {
                displayName = workT(language, "本机", "Local machine")
            } else {
                displayName = rawName.isEmpty ? id : rawName
            }
            result.append(
                WorkMachine(
                    id: id,
                    name: displayName,
                    kind: kind,
                    state: WorkParse.optional(object["state"]) ?? "unknown",
                    tags: WorkParse.strings(object["tags"]),
                    host: WorkParse.optional(object["host"]),
                    port: WorkParse.int(object["port"]),
                    username: WorkParse.optional(object["username"]),
                    authType: WorkParse.optional(object["authType"]),
                    roleCount: roleCountRaw ?? roleNames.count,
                    disabled: disabled,
                    builtin: WorkParse.bool(object["builtin"]) == true || id == "local",
                    health: health,
                    associatedRoleNames: roleNames
                )
            )
        }
        if !result.contains(where: { $0.id == "local" || $0.kind == "local" }) {
            result.insert(
                WorkMachine(
                    id: "local",
                    name: workT(language, "本机", "Local machine"),
                    kind: "local",
                    state: "online",
                    tags: [],
                    host: nil,
                    port: nil,
                    username: nil,
                    authType: "local",
                    roleCount: 0,
                    disabled: false,
                    builtin: true,
                    health: nil,
                    associatedRoleNames: []
                ),
                at: 0
            )
        }
        return result.sorted { left, right in
            let leftLocal = left.id == "local" || left.kind == "local"
            let rightLocal = right.id == "local" || right.kind == "local"
            if leftLocal != rightLocal { return leftLocal }
            let order = left.name.localizedCaseInsensitiveCompare(right.name)
            if order != .orderedSame { return order == .orderedAscending }
            return left.id < right.id
        }
    }

    static func machineMetrics(_ value: JSONValue?) -> WorkMachineMetrics? {
        guard let object = WorkParse.object(value) else { return nil }
        return WorkMachineMetrics(
            available: WorkParse.bool(object["available"]) == true,
            cpuPercent: WorkParse.double(object["cpuPercent"]),
            memPercent: WorkParse.double(object["memPercent"]),
            memUsedBytes: WorkParse.double(object["memUsedBytes"]),
            memTotalBytes: WorkParse.double(object["memTotalBytes"]),
            netRxBps: WorkParse.double(object["netRxBps"]),
            netTxBps: WorkParse.double(object["netTxBps"]),
            error: WorkParse.optional(object["error"])
        )
    }

    static func capabilities(_ value: JSONValue?) -> (items: [WorkCapability], warnings: [String]) {
        let root = WorkParse.object(value) ?? [:]
        let list = WorkParse.array(root["capabilities"]) ?? WorkParse.array(value) ?? []
        var seen = Set<String>()
        var items: [WorkCapability] = []
        for (index, item) in list.enumerated() {
            guard let object = WorkParse.object(item) else { continue }
            let rawID = WorkParse.string(object["id"])
            let id = rawID.isEmpty ? "cap-\(index)" : rawID
            if !seen.insert(id).inserted { continue }
            let kind = WorkParse.string(object["kind"])
            let nameRaw = WorkParse.string(object["name"])
            let sourceObject = WorkParse.object(object["source"])
            let sourceType = sourceObject.map { WorkParse.string($0["type"]) } ?? WorkParse.string(object["source"])
            let validationObject = WorkParse.object(object["validation"])
            let validationOK = validationObject.flatMap { WorkParse.bool($0["ok"]) }
            let validationError = validationObject.flatMap { WorkParse.optional($0["error"]) }
            let validationWarnings = validationObject.flatMap { WorkParse.strings($0["warnings"]) } ?? []
            items.append(
                WorkCapability(
                    id: id,
                    kind: kind,
                    name: nameRaw.isEmpty ? id : nameRaw,
                    description: WorkParse.string(object["description"]),
                    sourceType: sourceType,
                    enabled: WorkParse.bool(object["enabled"]) != false,
                    validationOK: validationOK,
                    validationError: validationError,
                    validationWarnings: validationWarnings,
                    refs: WorkParse.int(object["refs"]) ?? 0
                )
            )
        }
        var warnings = WorkParse.strings(root["errors"]) + WorkParse.strings(root["warnings"])
        let errorObjects = WorkParse.array(root["errors"]) ?? []
        for entry in errorObjects {
            guard let obj = WorkParse.object(entry) else { continue }
            let source = WorkParse.string(obj["source"])
            let message = WorkParse.string(obj["message"])
            if !message.isEmpty {
                warnings.append(source.isEmpty ? message : "\(source): \(message)")
            }
        }
        var seenWarnings = Set<String>()
        warnings = warnings.filter { !$0.isEmpty && seenWarnings.insert($0).inserted }
        return (items, warnings)
    }

    static func triggers(_ value: JSONValue?) -> [WorkTrigger] {
        let root = WorkParse.object(value) ?? [:]
        let list = WorkParse.array(root["items"]) ?? WorkParse.array(value) ?? []
        var seen = Set<String>()
        var result: [WorkTrigger] = []
        for (index, item) in list.enumerated() {
            guard let object = WorkParse.object(item) else { continue }
            let rawID = WorkParse.string(object["id"])
            let id = rawID.isEmpty ? "trigger-\(index)" : rawID
            if !seen.insert(id).inserted { continue }
            let templateObject = WorkParse.object(object["template"]) ?? [:]
            let timezone = WorkParse.optional(object["timezone"]) ?? WorkParse.optional(object["effectiveTimezone"]) ?? ""
            let name = WorkParse.string(object["name"])
            let kindRaw = WorkParse.string(object["kind"])
            let kind = (kindRaw == "every" || kindRaw == "once") ? kindRaw : "cron"
            result.append(
                WorkTrigger(
                    id: id,
                    name: name.isEmpty ? id : name,
                    kind: kind,
                    expr: WorkParse.string(object["expr"]),
                    timezone: timezone,
                    timezoneInherited: WorkParse.bool(object["timezoneInherited"]) == true,
                    enabled: WorkParse.bool(object["enabled"]) != false,
                    template: WorkTriggerTemplate(
                        title: WorkParse.string(templateObject["title"]),
                        goal: WorkParse.string(templateObject["goal"]),
                        role: WorkParse.string(templateObject["role"]),
                        machine: WorkParse.string(templateObject["machine"]),
                        stages: WorkParse.strings(templateObject["stages"])
                    ),
                    nextRunAt: WorkParse.optional(object["nextRunAt"]),
                    lastRunAt: WorkParse.optional(object["lastRunAt"]),
                    lastStatus: WorkParse.optional(object["lastStatus"]),
                    lastError: WorkParse.optional(object["lastError"]),
                    failureStreak: WorkParse.int(object["failureStreak"]) ?? 0
                )
            )
        }
        return result.sorted { left, right in
            let leftDate = WorkFormat.isoDate(left.nextRunAt)
            let rightDate = WorkFormat.isoDate(right.nextRunAt)
            if leftDate != rightDate {
                if let leftDate, let rightDate { return leftDate < rightDate }
                return leftDate != nil
            }
            let order = left.name.localizedCaseInsensitiveCompare(right.name)
            if order != .orderedSame { return order == .orderedAscending }
            return left.id < right.id
        }
    }

    static func memories(_ value: JSONValue?) -> [WorkMemory] {
        let root = WorkParse.object(value) ?? [:]
        let list = WorkParse.array(root["memories"]) ?? WorkParse.array(value) ?? []
        var seen = Set<String>()
        var result: [WorkMemory] = []
        for item in list {
            guard let object = WorkParse.object(item) else { continue }
            let id = WorkParse.string(object["id"])
            guard !id.isEmpty, seen.insert(id).inserted else { continue }
            let note = WorkParse.optional(object["note"])
            let rawText = WorkParse.rawText(object["text"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let text = rawText.isEmpty ? (note ?? "") : rawText
            guard !text.isEmpty else { continue }
            let pointer = WorkParse.bool(object["pointer"]) == true || WorkParse.string(object["kind"]) == "pointer"
            let kindRaw = WorkParse.string(object["kind"])
            let kind = kindRaw.isEmpty ? (pointer ? "pointer" : "note") : kindRaw
            let refs: [Int] = (WorkParse.array(object["refs"]) ?? []).compactMap { entry in
                guard let number = WorkParse.double(entry), number >= 0 else { return nil }
                return Int(number.rounded())
            }
            let stateRaw = WorkParse.string(object["state"])
            let state = stateRaw.isEmpty ? (pointer ? "live" : "raw") : stateRaw
            let reasonText: String?
            if let reason = WorkParse.object(object["reason"]) {
                var parts: [String] = []
                let op = WorkParse.string(reason["op"])
                let reasonNote = WorkParse.string(reason["note"])
                if !op.isEmpty || !reasonNote.isEmpty {
                    parts.append([op, reasonNote].filter { !$0.isEmpty }.joined(separator: " · "))
                }
                let evidence = WorkParse.strings(reason["evidence"])
                if !evidence.isEmpty {
                    parts.append("evidence: \(evidence.joined(separator: ", "))")
                }
                reasonText = parts.isEmpty ? nil : parts.joined(separator: " · ")
            } else {
                reasonText = nil
            }
            result.append(
                WorkMemory(
                    id: id,
                    kind: kind,
                    text: text,
                    state: state,
                    createdAt: WorkParse.optional(object["createdAt"]) ?? WorkParse.optional(object["created_at"]) ?? "",
                    note: note,
                    refs: refs,
                    tags: WorkParse.strings(object["tags"]),
                    importance: WorkParse.double(object["importance"]),
                    pinned: WorkParse.bool(object["pinned"]) == true,
                    pointer: pointer,
                    intoId: WorkParse.optional(object["intoId"]),
                    reasonText: reasonText
                )
            )
        }
        return result
    }

    static func memoryWrites(_ value: JSONValue?) -> [WorkMemoryWrite] {
        let root = WorkParse.object(value) ?? [:]
        let list = WorkParse.array(root["ops"]) ?? WorkParse.array(value) ?? []
        var result: [WorkMemoryWrite] = []
        for (index, item) in list.enumerated() {
            guard let object = WorkParse.object(item) else { continue }
            let id = WorkParse.optional(object["id"]) ?? "write-\(index)"
            let op = WorkParse.string(object["op"])
            let at = WorkParse.string(object["at"])
            let file = WorkParse.string(object["file"])
            let targets = WorkParse.strings(object["targets"])
            let createdId = WorkParse.string(object["createdId"])
            let target: String
            if !file.isEmpty {
                target = (file as NSString).lastPathComponent
            } else if !targets.isEmpty {
                target = targets.joined(separator: ", ")
            } else if !createdId.isEmpty {
                target = createdId
            } else {
                target = "—"
            }
            var summaryParts: [String] = []
            if let diff = WorkParse.object(object["diff"]) {
                let added = WorkParse.array(diff["added"])?.count ?? 0
                let removed = WorkParse.array(diff["removed"])?.count ?? 0
                summaryParts.append("+\(added) −\(removed)")
            }
            let states = WorkParse.array(object["states"]) ?? []
            for stateItem in states {
                guard let stateObj = WorkParse.object(stateItem), let stateID = WorkParse.optional(stateObj["id"]) else { continue }
                let from = WorkParse.string(stateObj["from"])
                let to = WorkParse.string(stateObj["to"])
                summaryParts.append("\(stateID): \(from) → \(to)")
            }
            if WorkParse.bool(object["isRollback"]) == true {
                summaryParts.append("rollback")
            } else if let rolledBackAt = WorkParse.optional(object["rolledBackAt"]) {
                summaryParts.append("rolled back \(WorkFormat.shortStamp(rolledBackAt))")
            }
            result.append(
                WorkMemoryWrite(
                    id: id,
                    op: op,
                    at: at,
                    target: target,
                    summary: summaryParts.joined(separator: " · ")
                )
            )
        }
        return result
    }

    static func memoryHits(_ value: JSONValue?) -> (hits: [WorkMemoryHit], hasMore: Bool) {
        let root = WorkParse.object(value) ?? [:]
        let list = WorkParse.array(root["hits"]) ?? []
        var hits: [WorkMemoryHit] = []
        for (index, item) in list.enumerated() {
            guard let object = WorkParse.object(item) else { continue }
            let seq = WorkParse.int(object["seq"]) ?? index
            let snippet = WorkParse.string(object["snippet"])
            hits.append(
                WorkMemoryHit(
                    id: "hit-\(seq)-\(index)",
                    seq: seq,
                    type: WorkParse.string(object["type"]),
                    ts: WorkParse.string(object["ts"]),
                    snippet: snippet
                )
            )
        }
        return (hits, WorkParse.bool(root["hasMore"]) == true)
    }

    static func observe(_ value: JSONValue?) -> WorkObserve? {
        guard let root = WorkParse.object(value) else { return nil }
        let verdictObject = WorkParse.object(root["verdict"])
        let verdict: WorkVerdict? = verdictObject.map { obj in
            let items = (WorkParse.array(obj["items"]) ?? []).compactMap { entry -> WorkVerdictItem? in
                guard let item = WorkParse.object(entry) else { return nil }
                let metric = WorkParse.string(item["metric"])
                let label = WorkParse.optional(item["label"]) ?? metric
                return WorkVerdictItem(
                    metric: metric,
                    label: label.isEmpty ? "—" : label,
                    value: WorkParse.double(item["value"]),
                    threshold: WorkParse.double(item["threshold"]),
                    direction: WorkParse.string(item["direction"]),
                    breached: WorkParse.bool(item["breached"]) == true,
                    detail: WorkParse.optional(item["detail"]),
                    since: WorkParse.optional(item["since"]),
                    knownBad: WorkParse.optional(item["knownBad"])
                )
            }
            return WorkVerdict(level: WorkParse.optional(obj["level"]), items: items)
        }
        let costObject = WorkParse.object(root["cost"])
        let cost: WorkObserveCost? = costObject.map { obj in
            func bucket(_ raw: JSONValue?) -> WorkUsageBucket? {
                guard let bucketObject = WorkParse.object(raw) else { return nil }
                return WorkUsageBucket(
                    calls: WorkParse.double(bucketObject["calls"]),
                    promptTokens: WorkParse.double(bucketObject["promptTokens"]),
                    completionTokens: WorkParse.double(bucketObject["completionTokens"]),
                    cachedTokens: WorkParse.double(bucketObject["cachedTokens"]),
                    ms: WorkParse.double(bucketObject["ms"])
                )
            }
            return WorkObserveCost(
                today: bucket(obj["today"]),
                yesterday: bucket(obj["yesterday"]),
                avg7d: bucket(obj["avg7d"]),
                notes: WorkParse.strings(obj["notes"])
            )
        }
        let latencyObject = WorkParse.object(root["latency"])
        let latency: WorkObserveLatency? = latencyObject.map { obj in
            let lagObj = WorkParse.object(obj["loopLag"])
            let lag: WorkLoopLag? = lagObj.map { l in
                WorkLoopLag(
                    enabled: WorkParse.bool(l["enabled"]) == true,
                    samples: WorkParse.double(l["samples"]),
                    p50Ms: WorkParse.double(l["p50Ms"]),
                    p95Ms: WorkParse.double(l["p95Ms"]),
                    p99Ms: WorkParse.double(l["p99Ms"]),
                    maxMs: WorkParse.double(l["maxMs"]),
                    over200: WorkParse.double(l["over200"]),
                    blockedCount: WorkParse.double(l["blockedCount"]),
                    lastBlockedAt: WorkParse.optional(l["lastBlockedAt"])
                )
            }
            let slowObj = WorkParse.object(obj["slowOps"])
            let slow: WorkSlowOps? = slowObj.map { s in
                let ops = (WorkParse.array(s["ops"]) ?? []).compactMap { entry -> WorkSlowOp? in
                    guard let opObj = WorkParse.object(entry) else { return nil }
                    let op = WorkParse.string(opObj["op"])
                    guard !op.isEmpty else { return nil }
                    return WorkSlowOp(
                        op: op,
                        count: WorkParse.double(opObj["count"]),
                        totalMs: WorkParse.double(opObj["totalMs"]),
                        avgMs: WorkParse.double(opObj["avgMs"]),
                        maxMs: WorkParse.double(opObj["maxMs"]),
                        lastMs: WorkParse.double(opObj["lastMs"]),
                        lastAt: WorkParse.optional(opObj["lastAt"])
                    )
                }
                return WorkSlowOps(
                    enabled: WorkParse.bool(s["enabled"]) == true,
                    thresholdMs: WorkParse.double(s["thresholdMs"]),
                    total: WorkParse.double(s["total"]),
                    ops: ops
                )
            }
            let readsObj = WorkParse.object(obj["eventReads"])
            let reads: WorkEventReads? = readsObj.map { r in
                func readBucket(_ raw: JSONValue?) -> WorkEventReadBucket? {
                    guard let b = WorkParse.object(raw) else { return nil }
                    return WorkEventReadBucket(
                        reads: WorkParse.double(b["reads"]),
                        rows: WorkParse.double(b["rows"]),
                        ms: WorkParse.double(b["ms"]),
                        sqlMs: WorkParse.double(b["sqlMs"])
                    )
                }
                return WorkEventReads(
                    uptimeMs: WorkParse.double(r["uptimeMs"]),
                    incremental: WorkParse.bool(r["incremental"]) == true,
                    hit: readBucket(r["hit"]),
                    full: readBucket(r["full"]),
                    incr: readBucket(r["incr"]),
                    window: readBucket(r["window"])
                )
            }
            return WorkObserveLatency(loopLag: lag, slowOps: slow, eventReads: reads)
        }
        let memoryObject = WorkParse.object(root["memory"])
        let memory: WorkObserveMemory? = memoryObject.map { obj in
            let compaction = WorkParse.object(obj["compaction"]) ?? [:]
            let last = WorkParse.object(compaction["last"])
            let metrics = WorkParse.object(obj["metrics"]) ?? [:]
            let rawMetrics = WorkParse.object(metrics["raw"]) ?? [:]
            let liveMetrics = WorkParse.object(metrics["live"]) ?? [:]
            let ratio = WorkParse.object(metrics["ratio"]) ?? [:]
            return WorkObserveMemory(
                memories: WorkParse.double(obj["memories"]),
                raw: WorkParse.double(obj["raw"]),
                edges: WorkParse.double(obj["edges"]),
                summaries: WorkParse.double(obj["summaries"]),
                compactionRunning: WorkParse.bool(compaction["running"]) == true,
                compactionFailures: WorkParse.double(compaction["failures"]),
                needsAttention: WorkParse.bool(compaction["needsAttention"]) == true,
                lastStopped: last.flatMap { WorkParse.optional($0["stopped"]) },
                lastStartedAt: last.flatMap { WorkParse.optional($0["startedAt"]) },
                rawCount: WorkParse.double(rawMetrics["count"]),
                liveCount: WorkParse.double(liveMetrics["count"]),
                ratio: WorkParse.double(ratio["value"])
            )
        }
        let queueObject = WorkParse.object(root["queue"])
        let queue: WorkObserveQueue? = queueObject.map { obj in
            let workersObj = WorkParse.object(obj["workers"])
            let workers: WorkQueueWorkers? = workersObj.map { w in
                WorkQueueWorkers(
                    total: WorkParse.double(w["total"]),
                    succeeded: WorkParse.double(w["succeeded"]),
                    failed: WorkParse.double(w["failed"]),
                    timedOut: WorkParse.double(w["timedOut"]),
                    killed: WorkParse.double(w["killed"]),
                    running: WorkParse.double(w["running"]),
                    queued: WorkParse.double(w["queued"]),
                    successRate: WorkParse.double(w["successRate"]),
                    timeoutRate: WorkParse.double(w["timeoutRate"])
                )
            }
            let dirsObj = WorkParse.object(obj["jobsDirs"])
            let dirs: WorkJobsDirs? = dirsObj.map { d in
                WorkJobsDirs(
                    total: WorkParse.double(d["total"]),
                    orphan: WorkParse.double(d["orphan"]),
                    totalBytes: WorkParse.double(d["totalBytes"]),
                    unrecorded: WorkParse.double(d["unrecorded"]),
                    preLedger: WorkParse.double(d["preLedger"])
                )
            }
            let gitObj = WorkParse.object(obj["git"])
            let git: WorkQueueGit? = gitObj.map { g in
                WorkQueueGit(
                    worktrees: WorkParse.double(g["worktrees"]),
                    selfBranches: WorkParse.double(g["selfBranches"]),
                    workerBranches: WorkParse.double(g["workerBranches"]),
                    pendingEdits: WorkParse.double(g["pendingEdits"])
                )
            }
            let diskObj = WorkParse.object(obj["disk"])
            let disk: WorkQueueDisk? = diskObj.map { d in
                WorkQueueDisk(
                    memoryDbBytes: WorkParse.double(d["memoryDbBytes"]),
                    storeSqliteBytes: WorkParse.double(d["storeSqliteBytes"]),
                    eventsJsonlBytes: WorkParse.double(d["eventsJsonlBytes"]),
                    jobsBytes: WorkParse.double(d["jobsBytes"]),
                    worktreesBytes: WorkParse.double(d["worktreesBytes"])
                )
            }
            return WorkObserveQueue(
                cachedAt: WorkParse.optional(obj["cachedAt"]),
                stale: WorkParse.bool(obj["stale"]) == true,
                workers: workers,
                jobsDirs: dirs,
                git: git,
                disk: disk,
                error: WorkParse.optional(obj["error"])
            )
        }
        let anomalyObj = WorkParse.object(root["anomalies"])
        let anomalies: WorkObserveAnomalies? = anomalyObj.map { obj in
            let window = WorkParse.object(obj["window"]) ?? [:]
            let counts = (WorkParse.array(obj["counts"]) ?? []).enumerated().compactMap { index, entry -> WorkAnomalyCount? in
                guard let item = WorkParse.object(entry) else { return nil }
                let key = WorkParse.string(item["key"])
                let label = WorkParse.optional(item["label"]) ?? key
                return WorkAnomalyCount(
                    id: key.isEmpty ? "anomaly-\(index)" : key,
                    label: label.isEmpty ? "—" : label,
                    count: WorkParse.double(item["count"]),
                    lastAt: WorkParse.optional(item["lastAt"]),
                    sample: WorkParse.optional(item["sample"])
                )
            }
            return WorkObserveAnomalies(
                from: WorkParse.optional(window["from"]),
                to: WorkParse.optional(window["to"]),
                truncated: WorkParse.bool(obj["truncated"]) == true,
                counts: counts
            )
        }
        let hasData = verdict != nil || cost != nil || latency != nil || memory != nil || queue != nil || anomalies != nil
        return WorkObserve(
            generatedAt: WorkParse.optional(root["generatedAt"]),
            days: WorkParse.int(root["days"]),
            verdict: verdict,
            cost: cost,
            latency: latency,
            memory: memory,
            queue: queue,
            anomalies: anomalies,
            hasData: hasData
        )
    }

    static func host(_ value: JSONValue?) -> WorkHost? {
        guard let root = WorkParse.object(value) else { return nil }
        let sampleObj = WorkParse.object(root["sample"])
        let sample: WorkHostSample? = sampleObj.map { s in
            let cpu = WorkParse.object(s["cpu"]) ?? [:]
            let memory = WorkParse.object(s["memory"]) ?? [:]
            let network = WorkParse.object(s["network"]) ?? [:]
            let process = WorkParse.object(s["process"]) ?? [:]
            return WorkHostSample(
                at: WorkParse.optional(s["at"]),
                cpuPercent: WorkParse.double(cpu["percent"]),
                cores: WorkParse.double(cpu["cores"]),
                memoryUsedBytes: WorkParse.double(memory["usedBytes"]),
                memoryTotalBytes: WorkParse.double(memory["totalBytes"]),
                memoryPercent: WorkParse.double(memory["percent"]),
                rxBytesPerSec: WorkParse.double(network["rxBytesPerSec"]),
                txBytesPerSec: WorkParse.double(network["txBytesPerSec"]),
                ctrlRssBytes: WorkParse.double(process["rssBytes"])
            )
        }
        let todayObj = WorkParse.object(root["today"])
        let today: WorkHostToday? = todayObj.map { t in
            let focus = WorkParse.object(t["focus"]) ?? [:]
            let workers = WorkParse.object(t["workers"]) ?? [:]
            return WorkHostToday(
                date: WorkParse.optional(t["date"]),
                focusDone: WorkParse.double(focus["done"]),
                focusDropped: WorkParse.double(focus["dropped"]),
                focusActive: WorkParse.double(focus["active"]),
                focusDispatched: WorkParse.double(focus["dispatched"]),
                workersTotal: WorkParse.double(workers["total"]),
                workersRunning: WorkParse.double(workers["running"]),
                workersSucceeded: WorkParse.double(workers["succeeded"]),
                workersFailed: WorkParse.double(workers["failed"]),
                workersTimeout: WorkParse.double(workers["timeout"]),
                workersKilled: WorkParse.double(workers["killed"]),
                workersDispatched: WorkParse.double(workers["dispatched"])
            )
        }
        return WorkHost(
            generatedAt: WorkParse.optional(root["generatedAt"]),
            sample: sample,
            today: today
        )
    }

    static func proposals(_ value: JSONValue?) -> [WorkProposal] {
        let root = WorkParse.object(value) ?? [:]
        let list = WorkParse.array(root["proposals"]) ?? WorkParse.array(value) ?? []
        var seen = Set<String>()
        var result: [WorkProposal] = []
        for (index, item) in list.enumerated() {
            guard let obj = WorkParse.object(item) else { continue }
            let rawID = WorkParse.string(obj["id"])
            let id = rawID.isEmpty ? "proposal-\(index)" : rawID
            if !seen.insert(id).inserted { continue }
            result.append(
                WorkProposal(
                    id: id,
                    task: WorkParse.string(obj["task"]),
                    branch: WorkParse.string(obj["branch"]),
                    base: WorkParse.string(obj["base"]),
                    status: WorkParse.string(obj["status"]),
                    summary: WorkParse.string(obj["summary"]),
                    diffstat: WorkParse.string(obj["diffstat"]),
                    error: WorkParse.string(obj["error"]),
                    focusId: WorkParse.string(obj["focusId"]),
                    jobId: WorkParse.string(obj["jobId"]),
                    createdAt: WorkParse.string(obj["createdAt"])
                )
            )
        }
        return result
    }
}

// MARK: - Shared components

struct WorkCard<Content: View>: View {
    var fill: String = "card-bg"
    var padding: CGFloat = 12
    var radius: CGFloat = 12
    let content: () -> Content
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    init(
        fill: String = "card-bg",
        padding: CGFloat = 12,
        radius: CGFloat = 12,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.fill = fill
        self.padding = padding
        self.radius = radius
        self.content = content
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        content()
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(padding)
            .background(shape.fill(CtrlDesign.color(fill, palette: palette, dark: dark)))
            .overlay(
                shape
                    .strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
                    .allowsHitTesting(false)
            )
            .clipShape(shape)
    }
}

struct WorkChip: View {
    let text: String
    var fillToken: String = "bg"
    var textToken: String = "fg-muted"
    var mono: Bool = false
    var borderToken: String? = nil
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        Text(text)
            .ctrlFont(mono ? .monoSmall : .micro)
            .foregroundStyle(CtrlDesign.color(textToken, palette: palette, dark: dark))
            .lineLimit(1)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(CtrlDesign.color(fillToken, palette: palette, dark: dark))
            )
            .overlay {
                if let borderToken {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(CtrlDesign.color(borderToken, palette: palette, dark: dark), lineWidth: 1)
                }
            }
    }
}

struct WorkSearchField: View {
    let placeholder: String
    @Binding var text: String
    var clearLabel: String = "Clear"
    var onSubmit: (() -> Void)? = nil
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .ctrlSymbol(size: 14, weight: .medium)
                .foregroundStyle(c("fg-muted"))
                .accessibilityHidden(true)
            TextField("", text: $text, prompt: Text(placeholder))
                .textFieldStyle(.plain)
                .ctrlFont(.small)
                .foregroundStyle(c("fg"))
                .onSubmit {
                    onSubmit?()
                }
            if !text.isEmpty {
                Button {
                    text = ""
                    onSubmit?()
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .ctrlSymbol(size: 14, weight: .regular)
                        .foregroundStyle(c("fg-faint"))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(clearLabel))
            }
        }
        .padding(.horizontal, 10)
        .frame(minHeight: 38)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(c("bg"))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(c("line-strong"), lineWidth: 1)
                .allowsHitTesting(false)
        )
    }
}

struct WorkErrorNote: View {
    let message: String
    let retryTitle: String
    let onRetry: () -> Void
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    var body: some View {
        HStack(alignment: .center, spacing: 8) {
            Text(message)
                .ctrlFont(.small)
                .foregroundStyle(c("fail"))
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Button {
                onRetry()
            } label: {
                Text(retryTitle)
                    .ctrlFont(.microMedium)
                    .foregroundStyle(c("fg"))
                    .padding(.horizontal, 10)
                    .frame(minHeight: 32)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(c("bg"))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(c("line-strong"), lineWidth: 1)
                    )
            }
            .buttonStyle(.plain)
        }
    }
}

struct WorkEmptyNote: View {
    let message: String
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        Text(message)
            .ctrlFont(.small)
            .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 8)
    }
}

struct WorkSkeletonList: View {
    var count: Int = 3

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(0..<max(1, count), id: \.self) { _ in
                WorkCard {
                    VStack(alignment: .leading, spacing: 8) {
                        CtrlSkeletonBlock(height: 14, width: 160)
                        CtrlSkeletonBlock(height: 10)
                        CtrlSkeletonBlock(height: 10, width: 112)
                    }
                }
            }
        }
        .accessibilityHidden(true)
    }
}

struct WorkFlowLayout: Layout {
    var spacing: CGFloat = 8
    var lineSpacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var totalWidth: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > maxWidth {
                x = 0
                y += rowHeight + lineSpacing
                rowHeight = 0
            }
            totalWidth = max(totalWidth, x + size.width)
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
        let height = subviews.isEmpty ? 0 : y + rowHeight
        return CGSize(width: proposal.width ?? totalWidth, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var rowHeight: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX {
                x = bounds.minX
                y += rowHeight + lineSpacing
                rowHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), anchor: .topLeading, proposal: ProposedViewSize(size))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}

struct WorkFilterButton: View {
    let title: String
    var count: String? = nil
    let selected: Bool
    let action: () -> Void
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Text(title)
                    .ctrlFont(selected ? .smallSemibold : .smallMedium)
                    .foregroundStyle(c(selected ? "fg" : "fg-muted"))
                if let count {
                    Text(count)
                        .ctrlFont(.micro)
                        .monospacedDigit()
                        .foregroundStyle(c(selected ? "fg" : "fg-faint"))
                }
            }
            .padding(.horizontal, 10)
            .frame(minHeight: 36)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(selected ? c("panel-2") : Color.clear)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(selected ? c("accent") : c("line"), lineWidth: 1)
                    .allowsHitTesting(false)
            )
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct WorkScopeTab: View {
    let title: String
    let selected: Bool
    let action: () -> Void
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    var body: some View {
        Button(action: action) {
            Text(title)
                .ctrlFont(selected ? .smallSemibold : .smallMedium)
                .foregroundStyle(c(selected ? "fg" : "fg-muted"))
                .padding(.horizontal, 8)
                .frame(minHeight: 44)
                .overlay(alignment: .bottom) {
                    Rectangle()
                        .fill(selected ? c("accent") : Color.clear)
                        .frame(height: 2)
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct WorkStatBlock: View {
    let label: String
    let value: String
    var note: String? = nil
    var emphasis: Bool = false
    var toneToken: String? = nil
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 4) {
                if let toneToken {
                    Circle()
                        .fill(c(toneToken))
                        .frame(width: 8, height: 8)
                        .accessibilityHidden(true)
                }
                Text(label)
                    .ctrlFont(.micro)
                    .foregroundStyle(c("fg-muted"))
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Text(value)
                .ctrlFont(.smallSemibold)
                .monospacedDigit()
                .foregroundStyle(c("fg"))
                .lineLimit(1)
            if let note, !note.isEmpty {
                Text(note)
                    .ctrlFont(.micro)
                    .foregroundStyle(c("fg-faint"))
                    .lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(8)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(emphasis ? c("accent-soft") : Color.clear)
        )
    }
}

struct WorkInfoLine: View {
    let label: String
    let value: String
    var mono: Bool = true
    var valueToken: String = "fg"
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(label)
                .ctrlFont(.micro)
                .foregroundStyle(c("fg-muted"))
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            Text(value)
                .ctrlFont(mono ? .monoSmall : .micro)
                .foregroundStyle(c(valueToken))
                .monospacedDigit()
                .multilineTextAlignment(.trailing)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}
#else
enum WorkPageComponentsPlaceholder {}
#endif

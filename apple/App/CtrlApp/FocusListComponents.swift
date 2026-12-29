#if canImport(SwiftUI)
import SwiftUI
import Foundation
import Observation
import CtrlKit

struct FocusListMachine: Identifiable, Hashable {
    let id: String
    let name: String
}

struct FocusListRole: Identifiable, Hashable {
    let id: String
    let name: String
    let machines: [String]?
}

struct FocusListExtra: Equatable {
    var noticeSummary: String? = nil
    var deliveredAt: String? = nil
}

enum FocusListString: String {
    case searchPlaceholder
    case addPlaceholder
    case addLabel
    case roleNone
    case cwdPlaceholder
    case cwdLabel
    case locationHint
    case save
    case saving
    case waitingGroup
    case runningGroup
    case queuedGroup
    case reviewGroup
    case unreadGroup
    case runningLoading
    case reviewLoading
    case markAllRead
    case doneGroup
    case expand
    case collapse
    case allLoaded
    case loading
    case errorFallback
    case doneLoadError
    case empty
    case noFocusOnThisMachine
    case viewAllMachines
    case clearSearch
    case retry
    case offline
    case queuedStarts
    case enterTitle
    case ackFailed
    case statusOpen
    case statusQueued
    case statusWaiting
    case statusDoing
    case statusBlocked
    case statusReview
    case statusDone
    case statusDropped
    case statusFailed
    case statusPaused
    case statusStopped
    case statusStoppedStepLimit
    case statusStoppedBudget
    case statusBlockedFallback
    case statusUnknown

    var zh: String {
        switch self {
        case .searchPlaceholder: return "搜 Focus：标题、ID、角色、阶段、状态…（/）"
        case .addPlaceholder: return "加一条 Focus，Enter 保存"
        case .addLabel: return "新建 Focus"
        case .roleNone: return "不选角色（本机）"
        case .cwdPlaceholder: return "工作目录（可选，默认本机工作区）"
        case .cwdLabel: return "远程工作目录（绝对路径）"
        case .locationHint: return "远程机器需要角色允许；远程工作目录需手填绝对路径"
        case .save: return "保存"
        case .saving: return "保存中…"
        case .waitingGroup: return "等你处理"
        case .runningGroup: return "在跑"
        case .queuedGroup: return "排队中"
        case .reviewGroup: return "待复核"
        case .unreadGroup: return "刚交付 · 未读"
        case .runningLoading: return "在跑 —"
        case .reviewLoading: return "待复核 —"
        case .markAllRead: return "全部已读"
        case .doneGroup: return "已完成"
        case .expand: return "展开"
        case .collapse: return "收起"
        case .allLoaded: return "已全部加载"
        case .loading: return "正在加载…"
        case .errorFallback: return "Focus 列表加载失败，请稍后重试。"
        case .doneLoadError: return "已完成列表加载失败，向下滚动重试"
        case .empty: return "没有 Focus，在上方输入，回车就建一条"
        case .noFocusOnThisMachine: return "这台机器还没有 Focus"
        case .viewAllMachines: return "查看全部机器"
        case .clearSearch: return "清空搜索"
        case .retry: return "重试"
        case .offline: return "离线"
        case .queuedStarts: return "等待空位后启动"
        case .enterTitle: return "请先填写要做什么"
        case .ackFailed: return "全部标为已读失败：{0}"
        case .statusOpen: return "待做"
        case .statusQueued: return "排队中"
        case .statusWaiting: return "等待中"
        case .statusDoing: return "在跑"
        case .statusBlocked: return "等你处理"
        case .statusReview: return "待复核"
        case .statusDone: return "已完成"
        case .statusDropped: return "已放弃"
        case .statusFailed: return "已失败"
        case .statusPaused: return "已暂停"
        case .statusStopped: return "已停止"
        case .statusStoppedStepLimit: return "已停止 · 步数超限"
        case .statusStoppedBudget: return "已停止 · 预算耗尽"
        case .statusBlockedFallback: return "已阻塞"
        case .statusUnknown: return "未知"
        }
    }

    var en: String {
        switch self {
        case .searchPlaceholder: return "Search Focus: title, ID, role, stage, status… (/)"
        case .addPlaceholder: return "Add a Focus, press Enter to save"
        case .addLabel: return "New Focus"
        case .roleNone: return "No role (local)"
        case .cwdPlaceholder: return "Working directory (optional, defaults to local workspace)"
        case .cwdLabel: return "Remote working directory (absolute path)"
        case .locationHint: return "Remote machines require an allowed role; remote working directories must be absolute paths"
        case .save: return "Save"
        case .saving: return "Saving…"
        case .waitingGroup: return "Waiting for you"
        case .runningGroup: return "Running"
        case .queuedGroup: return "Queued"
        case .reviewGroup: return "Needs review"
        case .unreadGroup: return "Just delivered · Unread"
        case .runningLoading: return "Running —"
        case .reviewLoading: return "Needs review —"
        case .markAllRead: return "Mark all read"
        case .doneGroup: return "Done"
        case .expand: return "Expand"
        case .collapse: return "Collapse"
        case .allLoaded: return "All loaded"
        case .loading: return "Loading…"
        case .errorFallback: return "Failed to load Focus list. Please try again later."
        case .doneLoadError: return "Failed to load done list. Scroll down to retry"
        case .empty: return "No Focus yet. Type above and press Enter to create one."
        case .noFocusOnThisMachine: return "No Focus on this machine yet"
        case .viewAllMachines: return "View all machines"
        case .clearSearch: return "Clear search"
        case .retry: return "Retry"
        case .offline: return "Offline"
        case .queuedStarts: return "Starts when a slot opens"
        case .enterTitle: return "Enter what to do first"
        case .ackFailed: return "Failed to mark all as read: {0}"
        case .statusOpen: return "To do"
        case .statusQueued: return "Queued"
        case .statusWaiting: return "Waiting"
        case .statusDoing: return "Running"
        case .statusBlocked: return "Waiting for you"
        case .statusReview: return "Needs review"
        case .statusDone: return "Done"
        case .statusDropped: return "Dropped"
        case .statusFailed: return "Failed"
        case .statusPaused: return "Paused"
        case .statusStopped: return "Stopped"
        case .statusStoppedStepLimit: return "Stopped · step limit reached"
        case .statusStoppedBudget: return "Stopped · budget exhausted"
        case .statusBlockedFallback: return "Blocked"
        case .statusUnknown: return "Unknown"
        }
    }

    func text(_ language: CtrlLanguage) -> String {
        language == .zhCN ? zh : en
    }

    static func noMatch(_ query: String, _ language: CtrlLanguage) -> String {
        language == .zhCN ? "没有匹配“\(query)”的 Focus" : "No Focus matches “\(query)”"
    }
}

struct FocusBlockedRefInfo: Equatable {
    let kind: String
    let met: Bool
    let questionStatus: String?
    let questionText: String?
    let questionOptions: [String]
}

struct FocusStatusRules {
    static func norm(_ value: String?) -> String {
        (value ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    static func isStopped(state: String?, actorState: String?) -> Bool {
        norm(state) == "stopped" || norm(actorState) == "stopped"
    }

    static func isStopped(focus: FocusItem) -> Bool {
        isStopped(state: focus.state, actorState: focus.actorState)
    }

    static func isTerminal(state: String?, actorState: String?) -> Bool {
        let value = norm(state)
        return value == "done" || value == "dropped" || value == "failed" || value == "stopped" || norm(actorState) == "stopped"
    }

    static func isFinished(state: String?) -> Bool {
        let value = norm(state)
        return value == "done" || value == "dropped" || value == "failed"
    }

    static func isUnreadDelivered(state: String?, actorState: String?, unread: Bool) -> Bool {
        guard unread else { return false }
        let value = norm(state)
        return value == "done" || value == "dropped" || value == "failed"
    }

    static func isUnreadDelivered(focus: FocusItem) -> Bool {
        isUnreadDelivered(state: focus.state, actorState: focus.actorState, unread: focus.unread == true)
    }

    static func parseBlockedRefs(_ value: JSONValue?) -> [FocusBlockedRefInfo] {
        let array = value?.arrayValue ?? []
        return array.compactMap { entry in
            guard let object = entry.objectValue else { return nil }
            let kind = object["kind"]?.stringValue ?? ""
            let met = object["met"]?.boolValue ?? false
            guard !kind.isEmpty else { return nil }
            let question = object["question"]?.objectValue
            let qStatus = question?["status"]?.stringValue
            let qText = question?["text"]?.stringValue
            let qOptions = (question?["options"]?.arrayValue ?? []).compactMap { $0.stringValue }
            return FocusBlockedRefInfo(kind: kind, met: met, questionStatus: qStatus, questionText: qText, questionOptions: qOptions)
        }
    }

    static func blockedRefs(focus: FocusItem) -> [FocusBlockedRefInfo] {
        parseBlockedRefs(focus.blockedBy)
    }

    static func needsHuman(state: String?, actorState: String?, asking: Bool, blockedBy: [FocusBlockedRefInfo]) -> Bool {
        if isStopped(state: state, actorState: actorState) { return false }
        if asking { return true }
        let value = norm(state)
        guard value == "blocked" || value == "waiting_human" || value == "blocked_user" else { return false }
        return blockedBy.contains { $0.kind == "user" && !$0.met }
    }

    static func needsHuman(focus: FocusItem) -> Bool {
        needsHuman(state: focus.state, actorState: focus.actorState, asking: focus.asking == true, blockedBy: blockedRefs(focus: focus))
    }

    static func asksUser(state: String?, actorState: String?, blockedBy: [FocusBlockedRefInfo]) -> Bool {
        if norm(state) != "blocked" || norm(actorState) == "stopped" { return false }
        return blockedBy.contains { ref in
            guard ref.kind == "user", !ref.met, let status = ref.questionStatus else { return false }
            let normalized = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return normalized.isEmpty || normalized == "open"
        }
    }

    static func asksUser(focus: FocusItem) -> Bool {
        asksUser(state: focus.state, actorState: focus.actorState, blockedBy: blockedRefs(focus: focus))
    }

    static func stoppedLabel(reason: String?, why: String?, language: CtrlLanguage) -> String {
        let text = [reason, why]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        if text.range(of: #"focus steps|step budget|步数|steps .*reached limit"#, options: [.regularExpression, .caseInsensitive]) != nil {
            return FocusListString.statusStoppedStepLimit.text(language)
        }
        if text.range(of: #"focus tokens|token budget|global tokens|budget exceeded|预算"#, options: [.regularExpression, .caseInsensitive]) != nil {
            return FocusListString.statusStoppedBudget.text(language)
        }
        return FocusListString.statusStopped.text(language)
    }

    static func statusLabel(
        state: String?,
        actorState: String?,
        unread: Bool,
        asking: Bool,
        blockedBy: [FocusBlockedRefInfo],
        reason: String?,
        why: String?,
        language: CtrlLanguage
    ) -> String {
        let rawState = norm(state)
        let hasHuman = needsHuman(state: state, actorState: actorState, asking: asking, blockedBy: blockedBy)
        if isUnreadDelivered(state: state, actorState: actorState, unread: unread) && !asksUser(state: state, actorState: actorState, blockedBy: blockedBy) {
            return FocusListString.unreadGroup.text(language)
        }
        if isStopped(state: state, actorState: actorState) {
            return stoppedLabel(reason: reason, why: why, language: language)
        }
        if (rawState == "blocked" || rawState == "waiting_human" || rawState == "blocked_user") && !hasHuman && !asking {
            return FocusListString.statusBlockedFallback.text(language)
        }
        if rawState == "blocked" && hasHuman {
            return FocusListString.statusBlocked.text(language)
        }
        switch rawState {
        case "open": return FocusListString.statusOpen.text(language)
        case "queued": return FocusListString.statusQueued.text(language)
        case "waiting": return FocusListString.statusWaiting.text(language)
        case "doing": return FocusListString.statusDoing.text(language)
        case "blocked": return FocusListString.statusBlocked.text(language)
        case "review": return FocusListString.statusReview.text(language)
        case "done": return FocusListString.statusDone.text(language)
        case "dropped": return FocusListString.statusDropped.text(language)
        case "failed": return FocusListString.statusFailed.text(language)
        case "paused": return FocusListString.statusPaused.text(language)
        case "stopped": return FocusListString.statusStopped.text(language)
        default:
            let trimmed = (state ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? FocusListString.statusUnknown.text(language) : trimmed
        }
    }

    static func statusLabel(focus: FocusItem, language: CtrlLanguage) -> String {
        statusLabel(
            state: focus.state,
            actorState: focus.actorState,
            unread: focus.unread == true,
            asking: focus.asking == true,
            blockedBy: blockedRefs(focus: focus),
            reason: focus.reason,
            why: focus.why,
            language: language
        )
    }

    static func statusToken(state: String?, actorState: String?, unread: Bool, asking: Bool, blockedBy: [FocusBlockedRefInfo]) -> String {
        if isStopped(state: state, actorState: actorState) { return "fg-faint" }
        if isUnreadDelivered(state: state, actorState: actorState, unread: unread) && !asksUser(state: state, actorState: actorState, blockedBy: blockedBy) { return "ok" }
        let hasHuman = needsHuman(state: state, actorState: actorState, asking: asking, blockedBy: blockedBy)
        let rawState = norm(state)
        if (rawState == "blocked" || rawState == "waiting_human" || rawState == "blocked_user") && !hasHuman && !asking { return "warn" }
        switch FocusListState.kind(state ?? "") {
        case .doing, .queued, .open:
            return "accent"
        case .waiting, .blocked, .review, .paused:
            return "warn"
        case .done:
            return "ok"
        case .dropped, .failed:
            return "fail"
        default:
            return "fg-muted"
        }
    }

    static func statusToken(focus: FocusItem) -> String {
        statusToken(
            state: focus.state,
            actorState: focus.actorState,
            unread: focus.unread == true,
            asking: focus.asking == true,
            blockedBy: blockedRefs(focus: focus)
        )
    }
}

enum FocusListState {
    enum Kind {
        case open
        case queued
        case waiting
        case doing
        case blocked
        case review
        case done
        case stopped
        case dropped
        case failed
        case paused
        case other
    }

    static func normalized(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    static func kind(_ raw: String) -> Kind {
        switch normalized(raw) {
        case "open":
            return .open
        case "queued", "pending":
            return .queued
        case "waiting", "waiting_human", "waiting-human", "blocked_user", "ask_user":
            return .waiting
        case "active", "running", "doing", "in_progress", "in-progress":
            return .doing
        case "blocked":
            return .blocked
        case "review":
            return .review
        case "done", "completed", "closed":
            return .done
        case "stopped":
            return .stopped
        case "dropped", "cancelled", "canceled", "deleted":
            return .dropped
        case "failed", "error":
            return .failed
        case "paused":
            return .paused
        default:
            return .other
        }
    }

    static func isFinished(_ raw: String) -> Bool {
        switch kind(raw) {
        case .done, .dropped, .failed:
            return true
        default:
            return false
        }
    }

    static func isUnreadDelivered(_ focus: FocusItem) -> Bool {
        FocusStatusRules.isUnreadDelivered(focus: focus)
    }

    static func isWaiting(_ raw: String) -> Bool {
        kind(raw) == .waiting
    }

    static func isRunning(_ raw: String) -> Bool {
        kind(raw) == .doing
    }

    static func statusLabel(_ focus: FocusItem, language: CtrlLanguage) -> String {
        FocusStatusRules.statusLabel(focus: focus, language: language)
    }

    static func statusToken(_ focus: FocusItem) -> String {
        FocusStatusRules.statusToken(focus: focus)
    }
}

struct FocusListStageInfo: Equatable {
    let names: [String]
    let at: Int
    let finished: Bool
    let percent: Int
    let name: String

    static func make(for focus: FocusItem) -> FocusListStageInfo? {
        let names = (focus.stages ?? [])
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard !names.isEmpty else { return nil }
        let rawCurrent = focus.stageCurrent?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let found = rawCurrent.isEmpty ? nil : names.firstIndex(of: rawCurrent)
        let at = found ?? 0
        let finished = FocusListState.isFinished(focus.state)
        let percent = finished ? 100 : Int((Double(at) / Double(names.count) * 100.0).rounded())
        let name = finished ? (names.last ?? names[0]) : names[at]
        return FocusListStageInfo(names: names, at: at, finished: finished, percent: percent, name: name)
    }
}

enum FocusListFormat {
    static func normalizedSearch(_ raw: String) -> String {
        raw.precomposedStringWithCompatibilityMapping.lowercased()
    }

    static func summary(for focus: FocusItem) -> String? {
        let heading = AppFormat.focusTitle(focus)
        let lines = focus.text
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        var kept: [String] = []
        for line in lines {
            if line.isEmpty || line.hasPrefix("#") { continue }
            if (line.hasSuffix("：") || line.hasSuffix(":")) && line.count <= 12 { continue }
            if line == heading { continue }
            if heading.hasSuffix("…") {
                let prefix = String(heading.dropLast())
                if !prefix.isEmpty && line.hasPrefix(prefix) { continue }
            }
            kept.append(line)
        }
        let joined = kept.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        return joined.isEmpty ? nil : joined
    }

    static func roleLabel(for focus: FocusItem) -> String? {
        let name = focus.roleName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !name.isEmpty { return name }
        let id = focus.roleId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return id.isEmpty ? nil : id
    }

    static func localMachineNames(_ language: CtrlLanguage) -> Set<String> {
        let local = language == .zhCN ? "本机" : "local"
        return ["local", "本机", local.lowercased(), "local machine"]
    }

    static func machineKey(for focus: FocusItem, language: CtrlLanguage) -> String {
        let id = focus.machineId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let name = focus.machineName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let locals = localMachineNames(language)
        if locals.contains(name.lowercased()) { return "local" }
        if id.isEmpty { return name.isEmpty ? "local" : name }
        if id.lowercased() == "local" { return "local" }
        return id
    }

    static func machine(for focus: FocusItem, language: CtrlLanguage) -> (id: String, name: String)? {
        let key = machineKey(for: focus, language: language)
        if key == "local" || key.isEmpty { return nil }
        let name = focus.machineName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return (id: key, name: name.isEmpty ? key : name)
    }

    static func machineFooterLabel(for focus: FocusItem, language: CtrlLanguage) -> String? {
        let name = focus.machineName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !name.isEmpty { return name }
        let id = focus.machineId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if id.isEmpty { return nil }
        if id.lowercased() == "local" || localMachineNames(language).contains(id.lowercased()) {
            return language == .zhCN ? "本机" : "Local"
        }
        return id
    }

    static func cwdShort(_ raw: String, max limit: Int = 36) -> String {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard value.count > limit, limit > 8 else { return value }
        let head = max(4, Int(ceil(Double(limit - 1) / 2.0)))
        let tail = max(4, limit - 1 - head)
        return "\(value.prefix(head))…\(value.suffix(tail))"
    }

    static func timeLabel(for focus: FocusItem, language: CtrlLanguage) -> String {
        let value = AppFormat.relativeTime(focus.updatedAt, language: language)
        return value == AppFormat.dash ? "" : value
    }

    static func searchText(for focus: FocusItem, language: CtrlLanguage) -> String {
        var parts: [String] = []
        func push(_ value: String?) {
            guard let value else { return }
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { parts.append(trimmed) }
        }
        push(AppFormat.focusTitle(focus))
        push(focus.title)
        push(focus.id)
        push(focus.text)
        push(focus.key)
        push(focus.roleId)
        push(focus.roleName)
        push(focus.machineId)
        push(focus.machineName)
        push(focus.cwd)
        push(focus.stageSummary)
        push(focus.stageCurrent)
        push(focus.stages?.joined(separator: " "))
        push(focus.state)
        push(FocusListState.statusLabel(focus, language: language))
        return normalizedSearch(parts.joined(separator: "\n"))
    }
}

struct FocusListSelectLabel: View {
    let title: String
    var height: CGFloat = 44
    var fillToken: String = "bg"
    var fontSize: CGFloat = 16
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        HStack(spacing: 8) {
            Text(title)
                .font(.system(size: fontSize))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .lineLimit(1)
                .truncationMode(.tail)
            Spacer(minLength: 0)
            Image(systemName: "chevron.down")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                .accessibilityHidden(true)
        }
        .padding(.horizontal, 12)
        .frame(maxWidth: .infinity, minHeight: height)
        .background(
            RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                .fill(CtrlDesign.color(fillToken, palette: palette, dark: dark))
        )
        .overlay(
            RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                .strokeBorder(CtrlDesign.color("line-strong", palette: palette, dark: dark), lineWidth: 1)
                .allowsHitTesting(false)
        )
        .contentShape(RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous))
    }
}

struct FocusListStatusChip: View {
    let label: String
    let token: String
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        let tint = CtrlDesign.color(token, palette: palette, dark: dark)
        let textColor = token == "accent"
            ? tint
            : CtrlDesign.color("fg-muted", palette: palette, dark: dark)
        HStack(spacing: 4) {
            Circle()
                .fill(tint)
                .frame(width: 8, height: 8)
                .accessibilityHidden(true)
            Text(label)
                .font(.system(size: 12))
                .foregroundStyle(textColor)
                .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .frame(minHeight: 24)
        .overlay(
            Capsule()
                .strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
                .allowsHitTesting(false)
        )
        .fixedSize(horizontal: true, vertical: false)
    }
}

struct FocusListStageBar: View {
    let info: FocusListStageInfo
    let terminal: Bool
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        HStack(spacing: 2) {
            ForEach(info.names.indices, id: \.self) { index in
                RoundedRectangle(cornerRadius: 2, style: .continuous)
                    .fill(CtrlDesign.color(filled(index) ? "accent" : "line-strong", palette: palette, dark: dark))
                    .frame(height: 4)
                    .frame(maxWidth: .infinity)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(info.name))
    }

    private func filled(_ index: Int) -> Bool {
        if terminal { return true }
        return index <= info.at
    }
}

struct FocusListPanelNote: View {
    let text: String
    var isFail: Bool = false
    var actionTitle: String? = nil
    var action: (() -> Void)? = nil
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(text)
                .font(.system(size: 14, design: .monospaced))
                .lineSpacing(2)
                .foregroundStyle(CtrlDesign.color(isFail ? "fail" : "fg-muted", palette: palette, dark: dark))
                .fixedSize(horizontal: false, vertical: true)
            if let actionTitle, let action {
                Button(action: action) {
                    Text(actionTitle)
                        .font(.system(size: 14))
                        .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                        .padding(.vertical, 4)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 8)
    }
}

struct FocusListPanelEmpty: View {
    let text: String
    var actionTitle: String? = nil
    var action: (() -> Void)? = nil
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(text)
                .font(.system(size: 14))
                .lineSpacing(3)
                .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                .fixedSize(horizontal: false, vertical: true)
            if let actionTitle, let action {
                Button(action: action) {
                    Text(actionTitle)
                        .font(.system(size: 14))
                        .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                        .padding(.vertical, 4)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 8)
    }
}

struct FocusListSkeletonRow: View {
    var showWorkers: Bool = false
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            CtrlSkeletonBlock(height: 18, width: 220, radius: 4)
            VStack(alignment: .leading, spacing: 6) {
                CtrlSkeletonBlock(height: 10, radius: 4)
                CtrlSkeletonBlock(height: 10, width: 180, radius: 4)
            }
            HStack(spacing: 2) {
                ForEach(0..<4, id: \.self) { index in
                    RoundedRectangle(cornerRadius: 1, style: .continuous)
                        .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                        .frame(height: 2)
                        .frame(maxWidth: .infinity)
                        .opacity(index < 2 ? 0.9 : 0.5)
                }
            }
            if showWorkers {
                HStack(spacing: 8) {
                    Circle()
                        .fill(CtrlDesign.color("line-strong", palette: palette, dark: dark))
                        .frame(width: 8, height: 8)
                    CtrlSkeletonBlock(height: 10, width: 150, radius: 4)
                }
                .frame(height: 24)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack(spacing: 8) {
                CtrlSkeletonBlock(height: 10, width: 120, radius: 4)
                Spacer(minLength: 0)
                CtrlSkeletonBlock(height: 10, width: 48, radius: 4)
            }
        }
        .padding(16)
        .background(
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .fill(CtrlDesign.color("card-bg", palette: palette, dark: dark))
        )
        .accessibilityHidden(true)
    }
}

struct FocusRow: View {
    let focus: FocusItem
    var selected: Bool = false
    var isDone: Bool = false
    var summaryOverride: String? = nil
    var timeOverride: String? = nil
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hovered = false

    private var language: CtrlLanguage {
        model.effectiveLanguage
    }

    private var isUnread: Bool {
        FocusListState.isUnreadDelivered(focus)
    }

    private var terminal: Bool {
        FocusListState.isFinished(focus.state) || FocusStatusRules.isStopped(focus: focus)
    }

    private var stoppedReason: String {
        guard FocusStatusRules.isStopped(focus: focus) else { return "" }
        let reason = focus.reason?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !reason.isEmpty { return reason }
        return focus.why?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    private var triggerLabel: String? {
        let name = focus.triggerName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !name.isEmpty { return name }
        let id = focus.triggerId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return id.isEmpty ? nil : id
    }

    private var isQueued: Bool {
        FocusListState.kind(focus.state) == .queued
    }

    private var stageInfo: FocusListStageInfo? {
        guard !isQueued else { return nil }
        return FocusListStageInfo.make(for: focus)
    }

    private var statusLabel: String {
        FocusListState.statusLabel(focus, language: language)
    }

    private var statusToken: String {
        FocusListState.statusToken(focus)
    }

    private var titleColor: Color {
        CtrlDesign.color(isDone ? "fg-muted" : "fg", palette: palette, dark: dark)
    }

    private var mutedColor: Color {
        CtrlDesign.color("fg-muted", palette: palette, dark: dark)
    }

    private var faintColor: Color {
        CtrlDesign.color("fg-faint", palette: palette, dark: dark)
    }

    private var accentColor: Color {
        CtrlDesign.color("accent", palette: palette, dark: dark)
    }

    private var lineColor: Color {
        CtrlDesign.color("line", palette: palette, dark: dark)
    }

    private var footerText: String {
        var parts: [String] = []
        if let role = FocusListFormat.roleLabel(for: focus) {
            parts.append(role)
        }
        if let machine = FocusListFormat.machineFooterLabel(for: focus, language: language) {
            parts.append(machine)
        }
        let time = timeLabel
        if !time.isEmpty {
            parts.append(time)
        }
        return parts.joined(separator: " · ")
    }

    private var timeLabel: String {
        let value = AppFormat.relativeTime(timeOverride ?? focus.updatedAt, language: language)
        return value == AppFormat.dash ? "" : value
    }

    private var summaryText: String? {
        if let override = summaryOverride?.trimmingCharacters(in: .whitespacesAndNewlines), !override.isEmpty {
            return override
        }
        return FocusListFormat.summary(for: focus)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            titleRow
            if let summary = summaryText, !summary.isEmpty {
                Text(summary)
                    .font(.system(size: 12))
                    .lineSpacing(2)
                    .foregroundStyle(mutedColor)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if isQueued {
                Text(FocusListString.queuedStarts.text(language))
                    .font(.system(size: 12))
                    .foregroundStyle(mutedColor)
                    .lineLimit(1)
            }
            if !stoppedReason.isEmpty {
                Text(stoppedReason)
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(mutedColor)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("focus-stopped-reason-\(focus.id)")
            }
            tagsRow
            if let stageInfo {
                stageView(stageInfo)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .fill(
                    CtrlDesign.color(
                        selected || hovered ? "card-bg-hover" : "card-bg",
                        palette: palette,
                        dark: dark
                    )
                )
        )
        .overlay(
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .strokeBorder(
                    selected ? accentColor.opacity(0.55) : Color.clear,
                    lineWidth: 1
                )
                .allowsHitTesting(false)
        )
        .contentShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
        .onHover { hovering in
            hovered = hovering
        }
        .animation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.quick), value: hovered)
    }

    private var titleRow: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            if isUnread {
                Circle()
                    .fill(accentColor)
                    .frame(width: 8, height: 8)
                    .accessibilityHidden(true)
            }
            Text(AppFormat.focusTitle(focus))
                .font(.system(size: 16, weight: .bold))
                .foregroundStyle(titleColor)
                .lineLimit(2)
                .multilineTextAlignment(.leading)
            Spacer(minLength: 0)
        }
        .contextMenu {
            Button(model.localized("actions.copyTitle")) {
                CtrlPasteboard.copy(AppFormat.focusTitle(focus))
            }
            Button(model.localized("actions.copyID")) {
                CtrlPasteboard.copy(focus.id)
            }
        }
    }

    private func stageView(_ info: FocusListStageInfo) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            FocusListStageBar(info: info, terminal: terminal)
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(info.name)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    .lineLimit(1)
                Text("\(info.percent)%")
                    .font(.system(size: 12, weight: .bold))
                    .monospacedDigit()
                    .foregroundStyle(terminal ? faintColor : accentColor)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if !timeLabel.isEmpty {
                    Text(timeLabel)
                        .font(.system(size: 12))
                        .foregroundStyle(mutedColor)
                        .lineLimit(1)
                }
            }
        }
    }

    private var tagsRow: some View {
        FocusTagFlowLayout(spacing: 8, lineSpacing: 4) {
            if let role = FocusListFormat.roleLabel(for: focus), !role.isEmpty {
                FocusTagChip(
                    kind: .role,
                    label: role,
                    value: role,
                    language: language,
                    maxWidth: 112
                )
            }
            if let trigger = triggerLabel, !trigger.isEmpty {
                FocusTagChip(
                    kind: .trigger,
                    label: language == .zhCN ? "触发器 \(trigger)" : "Trigger \(trigger)",
                    value: trigger,
                    language: language
                )
            }
            if let machine = FocusListFormat.machineFooterLabel(for: focus, language: language), !machine.isEmpty {
                let isLocal = FocusListFormat.machine(for: focus, language: language) == nil
                FocusTagChip(
                    kind: .machine,
                    label: machine,
                    value: machine,
                    language: language,
                    localMachine: isLocal,
                    maxWidth: 160
                )
            }
            if let cwd = focus.cwd?.trimmingCharacters(in: .whitespacesAndNewlines), !cwd.isEmpty {
                FocusTagChip(
                    kind: .cwd,
                    label: FocusListFormat.cwdShort(cwd, max: 36),
                    value: cwd,
                    language: language,
                    maxWidth: 216
                )
            }
            FocusTagChip(
                kind: .state,
                label: statusLabel,
                value: statusLabel,
                language: language,
                state: FocusStatusRules.norm(focus.state),
                unread: isUnread,
                token: statusToken
            )
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var accessibilitySummary: String {
        var parts: [String] = [AppFormat.focusTitle(focus), statusLabel]
        if let role = FocusListFormat.roleLabel(for: focus) {
            parts.append(role)
        }
        if let machine = FocusListFormat.machineFooterLabel(for: focus, language: language) {
            parts.append(machine)
        }
        if let trigger = triggerLabel {
            parts.append(language == .zhCN ? "触发器 \(trigger)" : "Trigger \(trigger)")
        }
        if let cwd = focus.cwd?.trimmingCharacters(in: .whitespacesAndNewlines), !cwd.isEmpty {
            parts.append(cwd)
        }
        if !stoppedReason.isEmpty {
            parts.append(stoppedReason)
        }
        if let info = stageInfo {
            parts.append(info.name)
        }
        let relative = timeLabel
        if !relative.isEmpty {
            parts.append(relative)
        }
        if isUnread {
            parts.append(model.localized("a11y.unreadBadge"))
        }
        return parts.joined(separator: ", ")
    }
}

struct FocusTagFlowLayout: Layout {
    var spacing: CGFloat = 8
    var lineSpacing: CGFloat = 4

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var widest: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(ProposedViewSize(width: nil, height: nil))
            if x > 0 && x + size.width > maxWidth {
                x = 0
                y += rowHeight + lineSpacing
                rowHeight = 0
            }
            x += size.width + spacing
            widest = max(widest, x - spacing)
            rowHeight = max(rowHeight, size.height)
        }
        return CGSize(width: min(widest, maxWidth.isFinite ? maxWidth : widest), height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let maxWidth = bounds.width
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(ProposedViewSize(width: nil, height: nil))
            if x > 0 && x + size.width > maxWidth {
                x = 0
                y += rowHeight + lineSpacing
                rowHeight = 0
            }
            view.place(at: CGPoint(x: bounds.minX + x, y: bounds.minY + y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}

enum FocusTagGlyphName {
    static func stateIcon(_ state: String) -> String {
        switch FocusStatusRules.norm(state) {
        case "open": return "circle"
        case "queued", "waiting": return "clock"
        case "doing", "active", "running": return "play"
        case "blocked": return "pause"
        case "review": return "eye"
        case "done": return "state-check"
        case "dropped": return "ban"
        case "failed": return "state-x"
        default: return "circle"
        }
    }
}

struct FocusTagGlyph: View {
    let name: String
    let tint: Color
    var size: CGFloat = 16

    var body: some View {
        Canvas { context, canvasSize in
            let scale = min(canvasSize.width, canvasSize.height) / 24.0
            context.scaleBy(x: scale, y: scale)
            let style = StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round)
            func stroke(_ path: Path) {
                context.stroke(path, with: .color(tint), style: style)
            }
            switch name {
            case "roles":
                stroke(Path(ellipseIn: CGRect(x: 8.5, y: 4.5, width: 7, height: 7)))
                var shoulders = Path()
                shoulders.move(to: CGPoint(x: 5, y: 20))
                shoulders.addCurve(to: CGPoint(x: 12, y: 14.5), control1: CGPoint(x: 5, y: 16.7), control2: CGPoint(x: 8.1, y: 14.5))
                shoulders.addCurve(to: CGPoint(x: 19, y: 20), control1: CGPoint(x: 15.9, y: 14.5), control2: CGPoint(x: 19, y: 16.7))
                stroke(shoulders)
            case "machine":
                stroke(Path(roundedRect: CGRect(x: 4, y: 4, width: 16, height: 7), cornerRadius: 2))
                stroke(Path(roundedRect: CGRect(x: 4, y: 13, width: 16, height: 7), cornerRadius: 2))
                var lines = Path()
                lines.move(to: CGPoint(x: 8, y: 7.5)); lines.addLine(to: CGPoint(x: 16, y: 7.5))
                lines.move(to: CGPoint(x: 8, y: 16.5)); lines.addLine(to: CGPoint(x: 16, y: 16.5))
                stroke(lines)
            case "folder":
                var path = Path()
                path.move(to: CGPoint(x: 3.5, y: 7.5))
                path.addQuadCurve(to: CGPoint(x: 5.5, y: 5.5), control: CGPoint(x: 3.5, y: 5.5))
                path.addLine(to: CGPoint(x: 9.2, y: 5.5))
                path.addLine(to: CGPoint(x: 11, y: 7.5))
                path.addLine(to: CGPoint(x: 18.5, y: 7.5))
                path.addQuadCurve(to: CGPoint(x: 20.5, y: 9.5), control: CGPoint(x: 20.5, y: 7.5))
                path.addLine(to: CGPoint(x: 20.5, y: 17))
                path.addQuadCurve(to: CGPoint(x: 18.5, y: 19), control: CGPoint(x: 20.5, y: 19))
                path.addLine(to: CGPoint(x: 5.5, y: 19))
                path.addQuadCurve(to: CGPoint(x: 3.5, y: 17), control: CGPoint(x: 3.5, y: 19))
                path.closeSubpath()
                stroke(path)
            case "trigger":
                var path = Path()
                path.move(to: CGPoint(x: 13.2, y: 2.8))
                path.addLine(to: CGPoint(x: 5.8, y: 13.2))
                path.addLine(to: CGPoint(x: 11, y: 13.2))
                path.addLine(to: CGPoint(x: 10.8, y: 21.2))
                path.addLine(to: CGPoint(x: 18.2, y: 10.8))
                path.addLine(to: CGPoint(x: 13, y: 10.8))
                path.closeSubpath()
                stroke(path)
            case "play":
                var path = Path()
                path.move(to: CGPoint(x: 8.5, y: 5.6))
                path.addLine(to: CGPoint(x: 18.9, y: 11.5))
                path.addLine(to: CGPoint(x: 8.5, y: 18.4))
                path.closeSubpath()
                stroke(path)
            case "pause":
                var path = Path()
                path.move(to: CGPoint(x: 9, y: 5.5)); path.addLine(to: CGPoint(x: 9, y: 18.5))
                path.move(to: CGPoint(x: 15, y: 5.5)); path.addLine(to: CGPoint(x: 15, y: 18.5))
                stroke(path)
            case "clock":
                stroke(Path(ellipseIn: CGRect(x: 4.5, y: 4.5, width: 15, height: 15)))
                var path = Path()
                path.move(to: CGPoint(x: 12, y: 7.5)); path.addLine(to: CGPoint(x: 12, y: 12)); path.addLine(to: CGPoint(x: 15, y: 13.8))
                stroke(path)
            case "eye":
                var path = Path()
                path.move(to: CGPoint(x: 2.5, y: 12))
                path.addCurve(to: CGPoint(x: 12, y: 6), control1: CGPoint(x: 5.4, y: 7.9), control2: CGPoint(x: 8.5, y: 6))
                path.addCurve(to: CGPoint(x: 21.5, y: 12), control1: CGPoint(x: 15.5, y: 6), control2: CGPoint(x: 18.6, y: 7.9))
                path.addCurve(to: CGPoint(x: 12, y: 18), control1: CGPoint(x: 18.6, y: 16.1), control2: CGPoint(x: 15.5, y: 18))
                path.addCurve(to: CGPoint(x: 2.5, y: 12), control1: CGPoint(x: 8.5, y: 18), control2: CGPoint(x: 5.4, y: 16.1))
                path.closeSubpath()
                stroke(path)
                stroke(Path(ellipseIn: CGRect(x: 9.25, y: 9.25, width: 5.5, height: 5.5)))
            case "state-check":
                var path = Path()
                path.move(to: CGPoint(x: 5, y: 12.5))
                path.addLine(to: CGPoint(x: 9.2, y: 16.7))
                path.addLine(to: CGPoint(x: 19, y: 7))
                stroke(path)
            case "ban":
                stroke(Path(ellipseIn: CGRect(x: 4.5, y: 4.5, width: 15, height: 15)))
                var path = Path()
                path.move(to: CGPoint(x: 6.7, y: 6.7)); path.addLine(to: CGPoint(x: 17.3, y: 17.3))
                stroke(path)
            case "state-x":
                var path = Path()
                path.move(to: CGPoint(x: 6.5, y: 6.5)); path.addLine(to: CGPoint(x: 17.5, y: 17.5))
                path.move(to: CGPoint(x: 17.5, y: 6.5)); path.addLine(to: CGPoint(x: 6.5, y: 17.5))
                stroke(path)
            default:
                stroke(Path(ellipseIn: CGRect(x: 4.5, y: 4.5, width: 15, height: 15)))
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

struct FocusTagTipPayload: Equatable, Identifiable {
    let id: String
    let title: String
    let desc: String
    let anchor: CGRect
    let pinned: Bool
    let shownAt: Date
}

@Observable
@MainActor
final class FocusTagTipCenter {
    static let shared = FocusTagTipCenter()
    var active: FocusTagTipPayload?
    private var hideTask: Task<Void, Never>?

    func show(id: String, title: String, desc: String, anchor: CGRect, pinned: Bool) {
        hideTask?.cancel()
        active = FocusTagTipPayload(id: id, title: title, desc: desc, anchor: anchor, pinned: pinned, shownAt: Date())
        guard !pinned else { return }
        hideTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            guard !Task.isCancelled else { return }
            if let current = self?.active, current.id == id, current.pinned == false {
                self?.active = nil
            }
        }
    }

    func hoverEnter(id: String, title: String, desc: String, anchor: CGRect) {
        if let current = active, current.pinned, current.id != id { return }
        hideTask?.cancel()
        hideTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 120_000_000)
            guard !Task.isCancelled else { return }
            self?.show(id: id, title: title, desc: desc, anchor: anchor, pinned: false)
        }
    }

    func hoverExit(id: String) {
        if let current = active, current.id == id, current.pinned == false {
            hide()
        }
    }

    func focusEnter(id: String, title: String, desc: String, anchor: CGRect) {
        if let current = active, current.pinned, current.id != id { return }
        show(id: id, title: title, desc: desc, anchor: anchor, pinned: false)
    }

    func focusExit(id: String) {
        if let current = active, current.id == id, current.pinned == false {
            hide()
        }
    }

    func toggle(id: String, title: String, desc: String, anchor: CGRect) {
        if let current = active, current.id == id {
            hide()
        } else {
            show(id: id, title: title, desc: desc, anchor: anchor, pinned: true)
        }
    }

    func longPress(id: String, title: String, desc: String, anchor: CGRect) {
        show(id: id, title: title, desc: desc, anchor: anchor, pinned: true)
    }

    func hide() {
        hideTask?.cancel()
        hideTask = nil
        active = nil
    }

    func hideIfStale() {
        guard let current = active, Date().timeIntervalSince(current.shownAt) > 0.25 else { return }
        hide()
    }
}

struct FocusTagChip: View {
    enum Kind {
        case role
        case trigger
        case machine
        case cwd
        case state
    }

    let kind: Kind
    let label: String
    var value: String = ""
    let language: CtrlLanguage
    var state: String = ""
    var unread: Bool = false
    var localMachine: Bool = false
    var token: String = "fg-muted"
    var maxWidth: CGFloat? = nil
    var plain: Bool = false

    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var frame: CGRect = .zero
    @State private var hovering = false
    @State private var focused = false
    @State private var suppressTap = false
    @FocusState private var isFocused: Bool

    private var tipId: String {
        "focus-tag-\(kindKey)-\(value)-\(label)"
    }

    private var kindKey: String {
        switch kind {
        case .role: return "role"
        case .trigger: return "trigger"
        case .machine: return "machine"
        case .cwd: return "cwd"
        case .state: return "state"
        }
    }

    private var glyphName: String {
        switch kind {
        case .role: return "roles"
        case .trigger: return "trigger"
        case .machine: return "machine"
        case .cwd: return "folder"
        case .state: return FocusTagGlyphName.stateIcon(state)
        }
    }

    private var mono: Bool {
        kind == .machine || kind == .cwd
    }

    private var lineColor: Color {
        CtrlDesign.color("line", palette: palette, dark: dark)
    }

    private var iconColor: Color {
        if kind == .state {
            return tokenColor
        }
        return CtrlDesign.color("fg-muted", palette: palette, dark: dark)
    }

    private var tokenColor: Color {
        switch token {
        case "accent": return CtrlDesign.color("accent", palette: palette, dark: dark)
        case "warn", "conn-warn": return CtrlDesign.color("conn-warn", palette: palette, dark: dark)
        case "ok", "conn-ok": return CtrlDesign.color("ok", palette: palette, dark: dark)
        case "fail", "danger": return CtrlDesign.color("fail", palette: palette, dark: dark)
        default: return CtrlDesign.color("fg-faint", palette: palette, dark: dark)
        }
    }

    private var textColor: Color {
        if kind == .state && token == "accent" {
            return CtrlDesign.color("accent", palette: palette, dark: dark)
        }
        return CtrlDesign.color("fg-muted", palette: palette, dark: dark)
    }

    private var copy: (title: String, desc: String) {
        FocusTagCopy.copy(kind: kind, value: value.isEmpty ? label : value, label: label, state: state, unread: unread, localMachine: localMachine, language: language)
    }

    private var accessibilityLabelText: String {
        if kind == .state {
            return FocusTagCopy.stateAria(label: label, isRunning: FocusStatusRules.norm(state) == "doing", language: language)
        }
        return copy.title
    }

    var body: some View {
        Button(action: handleTap) {
            HStack(spacing: 4) {
                FocusTagGlyph(name: glyphName, tint: iconColor, size: 16)
                Text(label)
                    .font(.system(size: 12, weight: .regular, design: mono ? .monospaced : .default))
                    .foregroundStyle(textColor)
                    .lineLimit(1)
                    .truncationMode(kind == .cwd ? .middle : .tail)
            }
            .padding(.horizontal, 8)
            .frame(height: 24)
            .frame(maxWidth: maxWidth, alignment: .leading)
            .background(
                Capsule(style: .continuous)
                    .fill(plain ? Color.clear : CtrlDesign.color("panel", palette: palette, dark: dark).opacity(0))
            )
            .overlay(
                Capsule(style: .continuous)
                    .strokeBorder(lineColor, lineWidth: 1)
                    .allowsHitTesting(false)
            )
        }
        .buttonStyle(.plain)
        .focused($isFocused)
        .background(
            GeometryReader { geo in
                Color.clear
                    .onAppear { frame = geo.frame(in: .named("ctrlRoot")) }
                    .onChange(of: geo.frame(in: .named("ctrlRoot"))) { _, newFrame in
                        frame = newFrame
                    }
            }
        )
        .onHover { next in
            hovering = next
            if next {
                FocusTagTipCenter.shared.hoverEnter(id: tipId, title: copy.title, desc: copy.desc, anchor: frame)
            } else {
                FocusTagTipCenter.shared.hoverExit(id: tipId)
            }
        }
        .onChange(of: isFocused) { _, next in
            if next {
                if !hovering {
                    FocusTagTipCenter.shared.focusEnter(id: tipId, title: copy.title, desc: copy.desc, anchor: frame)
                }
            } else {
                FocusTagTipCenter.shared.focusExit(id: tipId)
            }
        }
        .onLongPressGesture(minimumDuration: 0.48) {
            suppressTap = true
            FocusTagTipCenter.shared.longPress(id: tipId, title: copy.title, desc: copy.desc, anchor: frame)
        }
        .accessibilityIdentifier("focus-tag-\(kindKey)")
        .accessibilityLabel(Text(accessibilityLabelText))
    }

    private func handleTap() {
        if suppressTap {
            suppressTap = false
            return
        }
        FocusTagTipCenter.shared.toggle(id: tipId, title: copy.title, desc: copy.desc, anchor: frame)
    }
}

enum FocusTagCopy {
    static func stateIconState(_ state: String) -> String {
        state
    }

    static func stateAria(label: String, isRunning: Bool, language: CtrlLanguage) -> String {
        if language == .zhCN {
            return "状态：\(label) · 查看\(isRunning ? "实时数据" : "用量")"
        }
        return "Status: \(label) · View \(isRunning ? "live data" : "usage")"
    }

    static func stateBaseLabel(_ state: String, language: CtrlLanguage) -> String {
        switch FocusStatusRules.norm(state) {
        case "open": return FocusListString.statusOpen.text(language)
        case "queued": return FocusListString.statusQueued.text(language)
        case "waiting": return FocusListString.statusWaiting.text(language)
        case "doing", "active", "running": return FocusListString.statusDoing.text(language)
        case "blocked": return FocusListString.statusBlocked.text(language)
        case "review": return FocusListString.statusReview.text(language)
        case "stopped": return FocusListString.statusStopped.text(language)
        case "done": return FocusListString.statusDone.text(language)
        case "dropped": return FocusListString.statusDropped.text(language)
        case "failed": return FocusListString.statusFailed.text(language)
        default: return FocusListString.statusUnknown.text(language)
        }
    }

    static func stateDesc(_ state: String, unread: Bool, language: CtrlLanguage) -> String {
        if language == .zhCN {
            if unread { return "Focus 已完成并交付，尚未标记已读" }
            switch FocusStatusRules.norm(state) {
            case "open": return "Focus 等待开始"
            case "queued": return "Focus 正在排队，等待空闲槽位"
            case "waiting": return "Focus 正在等待"
            case "doing", "active", "running": return "Focus 正在运行"
            case "blocked": return "Focus 等待你处理"
            case "review": return "Focus 等待复核"
            case "done": return "Focus 已完成"
            case "dropped": return "Focus 已放弃"
            case "failed": return "Focus 已失败"
            default: return "此 Focus 的当前状态"
            }
        }
        if unread { return "Focus is delivered and not marked read yet" }
        switch FocusStatusRules.norm(state) {
        case "open": return "Focus is waiting to start"
        case "queued": return "Focus is queued for a free slot"
        case "waiting": return "Focus is waiting"
        case "doing", "active", "running": return "Focus is running"
        case "blocked": return "Focus is waiting for you"
        case "review": return "Focus is ready for review"
        case "done": return "Focus is done"
        case "dropped": return "Focus was dropped"
        case "failed": return "Focus failed"
        default: return "Current status of this Focus"
        }
    }

    static func copy(kind: FocusTagChip.Kind, value: String, label: String, state: String, unread: Bool, localMachine: Bool, language: CtrlLanguage) -> (title: String, desc: String) {
        switch kind {
        case .role:
            if language == .zhCN {
                return ("角色：\(value)", "负责执行此 Focus 的角色")
            }
            return ("Role: \(value)", "The role that runs this Focus")
        case .trigger:
            if language == .zhCN {
                return ("触发器：\(value)", "创建此 Focus 的触发器")
            }
            return ("Trigger: \(value)", "The trigger that created this Focus")
        case .machine:
            let display = localMachine ? (language == .zhCN ? "本机" : "Local machine") : value
            if language == .zhCN {
                return ("运行机器：\(display)", localMachine ? "在 ctrl 所在的本机执行" : "此 Focus 的执行机器")
            }
            return ("Machine: \(display)", localMachine ? "Runs on the local machine hosting ctrl" : "The machine this Focus runs on")
        case .cwd:
            if language == .zhCN {
                return ("工作目录：\(value)", "Focus 默认执行目录")
            }
            return ("Working directory: \(value)", "Default working directory for this Focus")
        case .state:
            let stateLabel = unread ? FocusListString.unreadGroup.text(language) : stateBaseLabel(state.isEmpty ? label : state, language: language)
            let title = language == .zhCN ? "状态：\(stateLabel)" : "Status: \(stateLabel)"
            return (title, stateDesc(state, unread: unread, language: language))
        }
    }
}

struct FocusTagTooltipOverlay: View {
    let center: FocusTagTipCenter
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        GeometryReader { geo in
            if let tip = center.active {
                let maxWidth = min(320, max(160, geo.size.width - 16))
                let estimatedHeight: CGFloat = 58
                let anchor = tip.anchor
                let above = anchor.minY - 8 - estimatedHeight
                let top = above >= 8 ? above : min(max(8, anchor.maxY + 8), max(8, geo.size.height - estimatedHeight - 8))
                let rawLeft = anchor.midX - maxWidth / 2
                let left = min(max(8, rawLeft), max(8, geo.size.width - maxWidth - 8))
                VStack(alignment: .leading, spacing: 4) {
                    Text(tip.title)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("focus-tag-tip-title")
                    Text(tip.desc)
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("focus-tag-tip-desc")
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .frame(maxWidth: maxWidth, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(CtrlDesign.color("panel", palette: palette, dark: dark))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
                )
                .shadow(color: Color.black.opacity(dark ? 0.42 : 0.16), radius: 10, x: 0, y: 6)
                .offset(x: left, y: top)
                .allowsHitTesting(false)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("focus-tag-tip")
                .transition(.opacity)
            }
        }
        .allowsHitTesting(false)
    }
}

#endif

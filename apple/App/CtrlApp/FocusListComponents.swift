#if canImport(SwiftUI)
import SwiftUI
import Foundation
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

enum FocusListState {
    enum Kind {
        case open
        case queued
        case waiting
        case doing
        case blocked
        case review
        case done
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
        focus.unread == true && isFinished(focus.state)
    }

    static func isWaiting(_ raw: String) -> Bool {
        kind(raw) == .waiting
    }

    static func isRunning(_ raw: String) -> Bool {
        kind(raw) == .doing
    }

    static func statusLabel(_ focus: FocusItem, language: CtrlLanguage) -> String {
        if isUnreadDelivered(focus) {
            return FocusListString.unreadGroup.text(language)
        }
        switch kind(focus.state) {
        case .open:
            return FocusListString.statusOpen.text(language)
        case .queued:
            return FocusListString.statusQueued.text(language)
        case .waiting:
            return FocusListString.statusWaiting.text(language)
        case .doing:
            return FocusListString.statusDoing.text(language)
        case .blocked:
            return FocusListString.statusBlocked.text(language)
        case .review:
            return FocusListString.statusReview.text(language)
        case .done:
            return FocusListString.statusDone.text(language)
        case .dropped:
            return FocusListString.statusDropped.text(language)
        case .failed:
            return FocusListString.statusFailed.text(language)
        case .paused:
            return FocusListString.statusPaused.text(language)
        case .other:
            let raw = focus.state.trimmingCharacters(in: .whitespacesAndNewlines)
            return raw.isEmpty ? FocusListString.statusUnknown.text(language) : raw
        }
    }

    static func statusToken(_ focus: FocusItem) -> String {
        if isUnreadDelivered(focus) {
            return "accent"
        }
        switch kind(focus.state) {
        case .doing, .queued, .open:
            return "accent"
        case .waiting, .blocked, .review, .paused:
            return "warn"
        case .done:
            return "ok"
        case .dropped, .failed:
            return "fail"
        case .other:
            return "fg-muted"
        }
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
        FocusListState.isFinished(focus.state)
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
        VStack(alignment: .leading, spacing: 12) {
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
            if let stageInfo {
                stageView(stageInfo)
            }
            tagsRow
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
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(accessibilitySummary))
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
        HStack(spacing: 8) {
            if let role = FocusListFormat.roleLabel(for: focus), !role.isEmpty {
                Text(role)
                    .font(.system(size: 12))
                    .foregroundStyle(mutedColor)
                    .lineLimit(1)
            }
            if let machine = FocusListFormat.machineFooterLabel(for: focus, language: language), !machine.isEmpty {
                Text(machine)
                    .font(.system(size: 12))
                    .foregroundStyle(mutedColor)
                    .lineLimit(1)
            }
            if let cwd = focus.cwd?.trimmingCharacters(in: .whitespacesAndNewlines), !cwd.isEmpty {
                Text(cwd)
                    .font(.system(size: 12))
                    .foregroundStyle(mutedColor)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            Spacer(minLength: 4)
            FocusListStatusChip(label: statusLabel, token: statusToken)
        }
    }

    private var accessibilitySummary: String {
        var parts: [String] = [AppFormat.focusTitle(focus), statusLabel]
        if let role = FocusListFormat.roleLabel(for: focus) {
            parts.append(role)
        }
        if let machine = FocusListFormat.machineFooterLabel(for: focus, language: language) {
            parts.append(machine)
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
#endif

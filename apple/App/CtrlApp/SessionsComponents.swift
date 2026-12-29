#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit
import UniformTypeIdentifiers

// MARK: - Shared copy/time helpers

@MainActor
enum SessionsText {
    static func t(_ model: AppModel, _ zh: String, _ en: String) -> String {
        model.effectiveLanguage == .enUS ? en : zh
    }

    static func searchPill(_ model: AppModel) -> String {
        model.effectiveLanguage == .enUS ? "Search Ctrl K" : "搜索 Ctrl K"
    }
}

@MainActor
enum SessionsTime {
    static func dayKey(_ value: String?) -> String {
        guard let date = AppFormat.parseDate(value) else { return "" }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.string(from: date)
    }

    static func dayLabel(_ value: String?, language: CtrlLanguage) -> String {
        guard let date = AppFormat.parseDate(value) else {
            return language == .enUS ? "Today" : "今天"
        }
        let calendar = Calendar.current
        let now = Date()
        let zh = language != .enUS
        if calendar.isDate(date, inSameDayAs: now) {
            return zh ? "今天" : "Today"
        }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now),
           calendar.isDate(date, inSameDayAs: yesterday) {
            return zh ? "昨天" : "Yesterday"
        }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        let sameYear = calendar.component(.year, from: date) == calendar.component(.year, from: now)
        formatter.dateFormat = sameYear ? "MM-dd" : "yyyy-MM-dd"
        return formatter.string(from: date)
    }

    static func duration(_ value: Double?) -> String? {
        guard let value, value.isFinite, value >= 0 else { return nil }
        if value < 1000 {
            return "\(Int(value.rounded()))ms"
        }
        if value < 10_000 {
            return String(format: "%.1fs", value / 1000)
        }
        if value < 60_000 {
            return "\(Int((value / 1000).rounded()))s"
        }
        let total = Int((value / 1000).rounded())
        let minutes = total / 60
        let seconds = total % 60
        let hours = minutes / 60
        if hours > 0 {
            return String(format: "%dh%02dm", hours, minutes % 60)
        }
        return String(format: "%dm%02ds", minutes, seconds)
    }
}

// MARK: - Entry builder

struct TimelineDisplayEntry: Identifiable {
    enum Content {
        case day(String)
        case row(item: TimelineItem, thinking: TimelineItem?)
    }

    let id: String
    let content: Content
}

@MainActor
enum TimelineEntryBuilder {
    static func build(items: [TimelineItem], language: CtrlLanguage) -> [TimelineDisplayEntry] {
        var entries: [TimelineDisplayEntry] = []
        var lastDay: String?
        var index = 0
        while index < items.count {
            let item = items[index]
            var main = item
            var thinking: TimelineItem?
            var step = 1

            if item.kind == .assistant,
               index + 1 < items.count,
               items[index + 1].kind == .thinking,
               items[index + 1].seq == item.seq {
                thinking = items[index + 1]
                step = 2
            } else if item.kind == .thinking,
                      index + 1 < items.count,
                      items[index + 1].kind == .assistant,
                      items[index + 1].seq == item.seq {
                thinking = item
                main = items[index + 1]
                step = 2
            } else if item.kind == .thinking {
                thinking = item
            }

            let day = SessionsTime.dayKey(main.ts)
            if day != lastDay {
                let label = SessionsTime.dayLabel(main.ts, language: language)
                entries.append(
                    TimelineDisplayEntry(
                        id: "sep-\(day)-\(main.seq)",
                        content: .day(label)
                    )
                )
                lastDay = day
            }
            entries.append(
                TimelineDisplayEntry(
                    id: main.id,
                    content: .row(item: main, thinking: thinking)
                )
            )
            index += step
        }
        return entries
    }
}

// MARK: - Focus notice semantics

struct FocusNoticeData: Equatable {
    let focusId: String?
    let kind: String
    let title: String
    let summary: String
}

@MainActor
enum TimelineSemantics {
    private static let systemTitles: Set<String> = [
        "Session created",
        "Assistant pending",
        "Memory recall"
    ]
    private static let noticeKinds: Set<String> = [
        "done", "review", "blocked_user", "failed", "dropped", "stalled"
    ]

    static func focusNotice(for item: TimelineItem, focuses: [FocusItem]) -> FocusNoticeData? {
        guard item.kind == .system else { return nil }
        let rawTitle = item.title.trimmingCharacters(in: .whitespacesAndNewlines)
        if systemTitles.contains(rawTitle) {
            return nil
        }

        let detail = item.detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let components = detail
            .split(separator: "·")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        var focusId: String?
        var kind: String?
        if components.count >= 2 {
            if !components[0].isEmpty { focusId = components[0] }
            if !components[1].isEmpty { kind = components[1] }
        } else if components.count == 1 {
            let only = components[0]
            if noticeKinds.contains(only) {
                kind = only
            } else if !only.isEmpty {
                focusId = only
            }
        }

        let summary = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = rawTitle.isEmpty ? summary : rawTitle

        if focusId == nil, !title.isEmpty,
           let match = focuses.first(where: { AppFormat.focusTitle($0) == title || $0.id == title }) {
            focusId = match.id
            if kind == nil {
                kind = noticeKind(forState: match.state)
            }
        }
        if focusId == nil, rawTitle.lowercased() != "focus notice", detail.isEmpty, summary.isEmpty {
            return nil
        }
        return FocusNoticeData(
            focusId: focusId,
            kind: kind ?? "done",
            title: title.isEmpty ? summary : title,
            summary: title.isEmpty ? "" : (summary == title ? "" : summary)
        )
    }

    private static func noticeKind(forState state: String) -> String {
        switch state.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "done", "completed", "closed":
            return "done"
        case "review":
            return "review"
        case "blocked", "waiting", "waiting_human", "waiting-human", "blocked_user", "ask_user":
            return "blocked_user"
        case "failed", "error":
            return "failed"
        case "dropped", "cancelled", "canceled", "deleted":
            return "dropped"
        default:
            return "done"
        }
    }

    static func noticeLabel(_ kind: String, zh: Bool) -> String {
        switch kind {
        case "done":
            return zh ? "已交付" : "Delivered"
        case "review":
            return zh ? "待验收" : "Awaiting acceptance"
        case "blocked_user":
            return zh ? "等你回答" : "Waiting for your answer"
        case "failed":
            return zh ? "失败" : "Failed"
        case "dropped":
            return zh ? "已放弃" : "Dropped"
        case "stalled":
            return zh ? "系统通知" : "System notice"
        default:
            return zh ? "交付" : "Delivery"
        }
    }

    static func noticeToken(_ kind: String) -> String {
        switch kind {
        case "done":
            return "conn-ok"
        case "review", "blocked_user":
            return "conn-warn"
        case "failed":
            return "danger"
        case "dropped", "stalled":
            return "fg-faint"
        default:
            return "fg-faint"
        }
    }

    static func noticeTime(_ item: TimelineItem) -> String {
        AppFormat.shortClock(item.ts)
    }
}

// MARK: - Shared primitives

struct SessionCopyButton: View {
    let text: String
    let accessibilityLabel: String
    var iconSize: CGFloat = 11
    var frameSize: CGFloat = 24
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var copied = false

    var body: some View {
        Button {
            CtrlPasteboard.copy(text)
            copied = true
            Task { @MainActor in
                try? await Task.sleep(nanoseconds: 1_200_000_000)
                copied = false
            }
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                .font(.system(size: iconSize, weight: .medium))
                .foregroundStyle(
                    CtrlDesign.color(copied ? "accent" : "fg-muted", palette: palette, dark: dark)
                )
                .frame(width: frameSize, height: frameSize)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(copied ? (accessibilityLabel.isEmpty ? "Copied" : accessibilityLabel) : accessibilityLabel))
    }
}

struct SessionRowMetaView: View {
    let timeText: String
    let copyText: String
    let accessibilityLabel: String
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        HStack(spacing: 4) {
            Text(timeText)
                .font(.system(size: 12, weight: .regular, design: .monospaced))
                .monospacedDigit()
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .lineLimit(1)
            if !copyText.isEmpty {
                SessionCopyButton(text: copyText, accessibilityLabel: accessibilityLabel)
            }
            Spacer(minLength: 0)
        }
        .frame(minHeight: 24)
    }
}

struct TimelineDaySeparator: View {
    let label: String
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        HStack(spacing: 12) {
            Text(label)
                .font(.system(size: 12, weight: .regular, design: .monospaced))
                .tracking(0.6)
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .lineLimit(1)
                .frame(minHeight: 19, alignment: .center)
            Rectangle()
                .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                .frame(height: 1)
        }
        .padding(.top, 24)
        .padding(.bottom, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

struct SessionNoticeChip: View {
    let label: String
    let token: String

    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        HStack(spacing: 4) {
            Circle()
                .fill(CtrlDesign.color(token, palette: palette, dark: dark))
                .frame(width: 8, height: 8)
            Text(label)
                .font(.system(size: 12, weight: .regular))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .frame(height: 24)
        .background(
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .fill(Color.clear)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
        )
        .fixedSize(horizontal: true, vertical: false)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(label))
    }
}

struct ToolStatusChip: View {
    let label: String
    let token: String
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        let tint = CtrlDesign.color(token, palette: palette, dark: dark)
        Text(label)
            .font(.system(size: 12, weight: .medium, design: .monospaced))
            .foregroundStyle(tint)
            .lineLimit(1)
            .padding(.horizontal, 8)
            .frame(height: 24)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Color.clear)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(
                        token == "fg-dim"
                            ? CtrlDesign.color("line-strong", palette: palette, dark: dark)
                            : tint.opacity(0.45),
                        lineWidth: 1
                    )
            )
            .fixedSize(horizontal: true, vertical: false)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(label))
    }
}

// MARK: - Timeline row

struct SessionTimelineRow: View {
    let item: TimelineItem
    let thinking: TimelineItem?
    let compact: Bool

    @Environment(AppModel.self) private var model
    @Environment(AppCommands.self) private var commands: AppCommands?
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        let notice = TimelineSemantics.focusNotice(for: item, focuses: model.focuses)
        VStack(alignment: .leading, spacing: 4) {
            rowBody(notice: notice)
            SessionRowMetaView(
                timeText: AppFormat.shortClock(item.ts),
                copyText: metaCopyText(notice: notice),
                accessibilityLabel: SessionsText.t(model, "复制", "Copy")
            )
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 8)
        .contextMenu {
            if !item.text.isEmpty {
                Button(SessionsText.t(model, "复制", "Copy")) {
                    CtrlPasteboard.copy(item.text)
                }
            }
            if let detail = item.detail, !detail.isEmpty {
                Button("\(SessionsText.t(model, "复制", "Copy")) · \(SessionsText.t(model, "详情", "Details"))") {
                    CtrlPasteboard.copy(detail)
                }
            }
            if !item.title.isEmpty && item.title != item.text {
                Button(SessionsText.t(model, "复制标题", "Copy title")) {
                    CtrlPasteboard.copy(item.title)
                }
            }
        }
        .accessibilityElement(children: .contain)
    }

    private func metaCopyText(notice: FocusNoticeData?) -> String {
        if let notice {
            let parts = [notice.title, notice.summary].filter { !$0.isEmpty }
            return parts.joined(separator: " ")
        }
        if !item.text.isEmpty { return item.text }
        if let detail = item.detail, !detail.isEmpty { return detail }
        return item.title
    }

    @ViewBuilder
    private func rowBody(notice: FocusNoticeData?) -> some View {
        if let notice {
            FocusNoticeTimelineRow(notice: notice, item: item, compact: compact)
        } else {
            switch item.kind {
            case .user:
                UserTimelineRow(text: item.text)
            case .assistant:
                AssistantTimelineRow(text: item.text, thinking: thinking)
            case .thinking:
                ThinkingTimelineRow(text: thinking?.text ?? item.text)
            case .toolCall, .toolResult:
                ToolTimelineRow(item: item, compact: compact)
            case .error:
                ErrorTimelineRow(item: item)
            case .compaction:
                CompactionTimelineRow(item: item)
            case .system:
                SystemNoteTimelineRow(item: item)
            case .memoryWrite:
                MemoryWriteTimelineRow(item: item)
            case .unknown:
                UnknownTimelineRow(item: item)
            }
        }
    }
}

struct UserTimelineRow: View {
    let text: String
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        HStack(alignment: .top, spacing: 4) {
            Text("›")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
            Text(text.isEmpty ? "—" : text)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .lineSpacing(6.6)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(minHeight: 26, alignment: .topLeading)
        .accessibilityElement(children: .combine)
    }
}

struct ThinkingFoldView: View {
    let text: String
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.easeOut)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                    Text(SessionsText.t(model, "查看思考", "View thinking"))
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .lineLimit(1)
                }
                .padding(.horizontal, 8)
                .frame(minHeight: 28)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(SessionsText.t(model, "查看思考", "View thinking")))
            .accessibilityAddTraits(expanded ? .isSelected : [])

            if expanded {
                Text(text)
                    .font(.system(size: 14, weight: .regular))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .lineSpacing(4)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, 4)
                    .padding(.bottom, 6)
            }
        }
    }
}

struct AssistantTimelineRow: View {
    let text: String
    let thinking: TimelineItem?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let thinking, !thinking.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                ThinkingFoldView(text: thinking.text)
            }
            if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                CtrlMarkdownView(text)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct ThinkingTimelineRow: View {
    let text: String
    var body: some View {
        if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            ThinkingFoldView(text: text)
        }
    }
}

struct ToolTimelineRow: View {
    let item: TimelineItem
    let compact: Bool

    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expanded = true
    @State private var fullText = false

    private var toolName: String {
        let raw = item.toolName ?? item.title
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "tool" : trimmed
    }

    private var argsText: String {
        let text = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if item.kind == .toolCall {
            if item.toolStatus == nil, let detail = item.detail?.trimmingCharacters(in: .whitespacesAndNewlines), !detail.isEmpty {
                return detail
            }
            return text
        }
        return ""
    }

    private var outputText: String {
        let text = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let detail = item.detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if item.kind == .toolResult {
            return text.isEmpty ? detail : text
        }
        if item.toolStatus != nil {
            return detail
        }
        return ""
    }

    private var statusLabel: String {
        switch item.toolStatus ?? "" {
        case "ok":
            return SessionsText.t(model, "已完成", "Done")
        case "failed":
            return SessionsText.t(model, "失败", "Failed")
        default:
            return SessionsText.t(model, "运行中", "Running")
        }
    }

    private var statusToken: String {
        switch item.toolStatus ?? "" {
        case "ok":
            return "conn-ok"
        case "failed":
            return "danger"
        default:
            return "fg-dim"
        }
    }

    private var iconName: String {
        let name = toolName.lowercased()
        if name.contains("read") || name.contains("cat") || name.contains("file") { return "doc.text" }
        if name.contains("bash") || name.contains("shell") || name.contains("exec") { return "terminal" }
        if name.contains("edit") || name.contains("write") || name.contains("patch") { return "square.and.pencil" }
        if name.contains("grep") || name.contains("search") || name.contains("find") { return "magnifyingglass" }
        if name.contains("glob") || name.contains("ls") || name.contains("list") { return "folder" }
        if name.contains("job") || name.contains("worker") || name.contains("task") { return "person.2" }
        return "wrench.and.screwdriver"
    }

    private var durationText: String {
        SessionsTime.duration(item.durationMs) ?? "—"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.easeOut)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: iconName)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .frame(width: 24, height: 24)
                    Text(toolName)
                        .font(.system(size: 14, weight: .semibold, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer(minLength: 8)
                    ToolStatusChip(label: statusLabel, token: statusToken)
                    Text(durationText)
                        .font(.system(size: 12, weight: .regular, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                        .lineLimit(1)
                    Image(systemName: expanded ? "chevron.up" : "chevron.down")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                }
                .frame(minHeight: 24)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("\(toolName), \(statusLabel)"))

            if expanded && (!argsText.isEmpty || !outputText.isEmpty) {
                Rectangle()
                    .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                    .frame(height: 1)
                    .padding(.top, 8)
                VStack(alignment: .leading, spacing: 8) {
                    if !argsText.isEmpty {
                        field(
                            title: SessionsText.t(model, "参数", "Args"),
                            text: argsText,
                            copyLabel: SessionsText.t(model, "复制参数", "Copy arguments")
                        )
                    }
                    if !argsText.isEmpty && !outputText.isEmpty {
                        Rectangle()
                            .fill(CtrlDesign.color("line", palette: palette, dark: dark).opacity(0.65))
                            .frame(height: 1)
                    }
                    if !outputText.isEmpty {
                        field(
                            title: SessionsText.t(model, "输出", "Output"),
                            text: outputText,
                            copyLabel: SessionsText.t(model, "复制输出", "Copy output")
                        )
                    }
                }
                .padding(.top, 8)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(CtrlDesign.color("card-bg", palette: palette, dark: dark))
        )
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private func field(title: String, text: String, copyLabel: String) -> some View {
        let long = text.count > 140 || text.contains("\n")
        return VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(title)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .lineLimit(1)
                    .frame(width: 36, alignment: .leading)
                Text(text)
                    .font(.system(size: 12, weight: .regular, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .lineSpacing(2)
                    .lineLimit(fullText ? nil : (long ? 2 : 1))
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                SessionCopyButton(
                    text: text,
                    accessibilityLabel: copyLabel,
                    iconSize: 10,
                    frameSize: 20
                )
            }
            if long {
                Button {
                    fullText.toggle()
                } label: {
                    Text(fullText ? SessionsText.t(model, "收起", "Collapse") : SessionsText.t(model, "展开全部", "Show all"))
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                        .frame(minHeight: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.leading, 44)
                .accessibilityLabel(Text(fullText ? SessionsText.t(model, "收起", "Collapse") : SessionsText.t(model, "展开全部", "Show all")))
            }
        }
    }
}

struct FocusNoticeTimelineRow: View {
    let notice: FocusNoticeData
    let item: TimelineItem
    let compact: Bool

    @Environment(AppModel.self) private var model
    @Environment(AppCommands.self) private var commands: AppCommands?
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private var chipLabel: String {
        TimelineSemantics.noticeLabel(notice.kind, zh: model.effectiveLanguage != .enUS)
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 12) {
                Text(notice.title.isEmpty ? "—" : notice.title)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                SessionNoticeChip(
                    label: chipLabel,
                    token: TimelineSemantics.noticeToken(notice.kind)
                )
            }
            if !notice.summary.isEmpty && notice.summary != notice.title {
                Text(notice.summary)
                    .font(.system(size: 12, weight: .regular))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .lineSpacing(2)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack(spacing: 12) {
                Text(TimelineSemantics.noticeTime(item))
                    .font(.system(size: 12, weight: .regular, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .lineLimit(1)
                Text("seq \(item.seq)")
                    .font(.system(size: 12, weight: .regular, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .lineLimit(1)
                Text(notice.kind)
                    .font(.system(size: 12, weight: .regular, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .lineLimit(1)
                if let focusId = notice.focusId, !focusId.isEmpty {
                    Text(focusId)
                        .font(.system(size: 12, weight: .regular, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                Spacer(minLength: 0)
            }
            .frame(minHeight: 24)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .fill(CtrlDesign.color("card-bg", palette: palette, dark: dark))
        )
        .contentShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
    }

    var body: some View {
        if let focusId = notice.focusId, !focusId.isEmpty {
            Button {
                commands?.openFocus(focusId)
            } label: {
                card
            }
            .buttonStyle(SessionNoticeButtonStyle())
            .accessibilityLabel(Text("\(chipLabel): \(notice.title)"))
        } else {
            card
                .accessibilityElement(children: .contain)
        }
    }
}

private struct SessionNoticeButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.86 : 1)
    }
}

struct ErrorTimelineRow: View {
    let item: TimelineItem
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(CtrlDesign.color("danger", palette: palette, dark: dark))
                .frame(width: 18, height: 20)
            VStack(alignment: .leading, spacing: 4) {
                Text(item.text.isEmpty ? model.localized("errors.title") : item.text)
                    .font(.system(size: 14, weight: .regular))
                    .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                    .lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let detail = item.detail, !detail.isEmpty {
                    Text(detail)
                        .font(.system(size: 12, weight: .regular, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(CtrlDesign.wash("danger", 0.10, palette: palette, dark: dark))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(
                    CtrlDesign.color("danger", palette: palette, dark: dark).opacity(0.25),
                    lineWidth: 1
                )
        )
        .accessibilityElement(children: .combine)
    }
}

struct CompactionTimelineRow: View {
    let item: TimelineItem
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private var noteLine: String {
        let detail = item.detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if detail.hasPrefix("kept from seq ") {
            let seq = String(detail.dropFirst("kept from seq ".count))
            return SessionsText.t(model, "上下文已压缩（保留自 seq \(seq)）", "Context compacted (kept from seq \(seq))")
        }
        if !detail.isEmpty {
            return "\(SessionsText.t(model, "上下文已压缩", "Context compacted")) · \(detail)"
        }
        return SessionsText.t(model, "上下文已压缩", "Context compacted")
    }

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "arrow.triangle.merge")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                .frame(width: 16, height: 18)
            VStack(alignment: .leading, spacing: 2) {
                Text(noteLine)
                    .font(.system(size: 12, weight: .regular, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .fixedSize(horizontal: false, vertical: true)
                let summary = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
                if !summary.isEmpty {
                    Text(summary)
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .lineSpacing(2)
                        .lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

struct SystemNoteTimelineRow: View {
    let item: TimelineItem
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "info.circle")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                .frame(width: 16, height: 18)
            VStack(alignment: .leading, spacing: 2) {
                Text(item.title)
                    .font(.system(size: 12, weight: .regular, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .lineLimit(2)
                if !item.text.isEmpty {
                    Text(item.text)
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .lineSpacing(2)
                        .lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

struct UnknownTimelineRow: View {
    let item: TimelineItem
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "questionmark.circle")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                .frame(width: 16, height: 18)
            VStack(alignment: .leading, spacing: 2) {
                Text(item.title.isEmpty ? SessionsText.t(model, "未知事件", "Unknown event") : item.title)
                    .font(.system(size: 12, weight: .regular, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .lineLimit(2)
                if !item.text.isEmpty {
                    Text(item.text)
                        .font(.system(size: 12, weight: .regular, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

struct MemoryWriteTimelineRow: View {
    let item: TimelineItem
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "brain.head.profile")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .frame(width: 16, height: 18)
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    Text(SessionsText.t(model, "记忆写入", "Memory write"))
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    if let detail = item.detail, !detail.isEmpty {
                        Text(detail)
                            .font(.system(size: 12, weight: .regular, design: .monospaced))
                            .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                            .lineLimit(1)
                    }
                }
                if !item.text.isEmpty {
                    Text(item.text)
                        .font(.system(size: 14, weight: .regular))
                        .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

// MARK: - Composer

struct SessionComposerView: View {
    let compact: Bool
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var draft = ""
    @State private var expanded = false
    @State private var isSending = false
    @State private var showFileImporter = false
    @State private var isUploadingAttachment = false
    @State private var attachmentError: String?
    @FocusState private var inputFocused: Bool

    private var canSend: Bool {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        return !text.isEmpty && !model.isOffline && !isSending && !isUploadingAttachment && !model.isSendingAgentMessage
    }

    private var boxShape: RoundedRectangle {
        RoundedRectangle(cornerRadius: compact ? 16 : 24, style: .continuous)
    }

    var body: some View {
        if compact {
            compactComposer
        } else {
            desktopComposer
        }
    }

    private var desktopComposer: some View {
        VStack(spacing: 0) {
            VStack(spacing: 12) {
                composerBox
                if let error = sendErrorText ?? attachmentError {
                    sendErrorView(error)
                        .frame(maxWidth: 720, alignment: .leading)
                }
                Text(SessionsText.t(
                    model,
                    "Enter 发送 · Shift+Enter 换行 · 可粘贴或拖入图片/视频/文件",
                    "Enter to send · Shift+Enter for a new line · Paste or drop images/videos/files"
                ))
                .font(.system(size: 12, weight: .regular))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .lineLimit(1)
                .frame(maxWidth: 720, minHeight: 19)
                .multilineTextAlignment(.center)
            }
            .padding(.top, 12)
            .padding(.horizontal, 28)
            .padding(.bottom, 24)
            .frame(maxWidth: .infinity)
        }
        .background(CtrlDesign.color("bg", palette: palette, dark: dark))
        .overlay(alignment: .top) {
            Rectangle()
                .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                .frame(height: 1)
        }
    }

    private var compactComposer: some View {
        VStack(spacing: 0) {
            if let error = sendErrorText ?? attachmentError {
                sendErrorView(error)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 4)
            }
            composerBox
                .padding(.top, 12)
                .padding(.horizontal, 16)
                .padding(.bottom, compact ? 0 : 12)
        }
        .frame(minHeight: 80, alignment: .top)
        .background(CtrlDesign.color("bg-soft", palette: palette, dark: dark))
    }

    private var composerBox: some View {
        HStack(spacing: 8) {
            TextField(
                "",
                text: $draft,
                prompt: Text(SessionsText.t(model, "输入消息…", "Message…"))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark)),
                axis: .vertical
            )
            .textFieldStyle(.plain)
            .font(.system(size: 16, weight: .regular))
            .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
            .lineSpacing(6.4)
            .lineLimit(expanded ? 8 : 3)
            .frame(minHeight: expanded ? 96 : 26, alignment: .topLeading)
            .padding(.top, 4)
            .padding(.bottom, 8)
            .padding(.leading, 4)
            .focused($inputFocused)
            .onSubmit {
                send()
            }
            .accessibilityIdentifier("ctrl-composer-input")
            .accessibilityLabel(Text(SessionsText.t(model, "输入消息", "Message input")))
            #if os(iOS)
            .submitLabel(.send)
            #endif

            attachmentButton
                .accessibilityIdentifier("ctrl-composer-attach")

            iconButton(
                systemName: expanded ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right",
                label: expanded
                    ? SessionsText.t(model, "收起编辑区", "Collapse editor")
                    : SessionsText.t(model, "展开编辑区", "Expand editor"),
                action: {
                    withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.easeOut)) {
                        expanded.toggle()
                    }
                }
            )
            .accessibilityIdentifier("ctrl-composer-expand")

            sendButton
        }
        .padding(.horizontal, 12)
        .frame(minHeight: compact ? 68 : 66)
        .frame(maxWidth: compact ? .infinity : 720)
        .background(
            boxShape
                .fill(compact
                    ? CtrlDesign.color("bg-soft", palette: palette, dark: dark)
                    : CtrlDesign.color("bg", palette: palette, dark: dark).opacity(0.97))
        )
        .overlay {
            if !compact {
                boxShape
                    .strokeBorder(
                        CtrlDesign.color(inputFocused ? "accent" : "line", palette: palette, dark: dark),
                        lineWidth: 1
                    )
                    .allowsHitTesting(false)
            }
        }
        .shadow(
            color: compact ? Color.clear : Color.black.opacity(0.1),
            radius: compact ? CGFloat(0) : CGFloat(16),
            x: 0,
            y: compact ? CGFloat(0) : CGFloat(8)
        )
        .frame(maxWidth: compact ? .infinity : 720)
        .fileImporter(
            isPresented: $showFileImporter,
            allowedContentTypes: [.data, .image, .movie, .audio, .pdf, .plainText],
            allowsMultipleSelection: false
        ) { result in
            handlePickedFile(result)
        }
    }

    private var sendButton: some View {
        Button {
            send()
        } label: {
            Image(systemName: "arrow.up")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(
                    CtrlDesign.color(canSend ? "bg" : "fg-muted", palette: palette, dark: dark)
                )
                .frame(width: compact ? 44 : 40, height: compact ? 44 : 40)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(
                            canSend
                                ? CtrlDesign.color("fg", palette: palette, dark: dark)
                                : CtrlDesign.color("line", palette: palette, dark: dark)
                        )
                )
                .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(!canSend)
        .accessibilityIdentifier("ctrl-composer-send")
        .accessibilityLabel(Text(SessionsText.t(model, "发送", "Send")))
    }

    private var attachmentButton: some View {
        Button(action: attachTapped) {
            Group {
                if isUploadingAttachment {
                    ProgressView()
                        .controlSize(.small)
                        .tint(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                } else {
                    Image(systemName: "paperclip")
                        .font(.system(size: 16, weight: .medium))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                }
            }
            .frame(width: compact ? 44 : 40, height: compact ? 44 : 40)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isUploadingAttachment)
        .accessibilityLabel(Text(SessionsText.t(model, "添加附件", "Add attachment")))
    }

    private func iconButton(systemName: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .frame(width: compact ? 44 : 40, height: compact ? 44 : 40)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(label))
    }

    private var sendErrorText: String? {
        guard let error = model.agentSendError?.trimmingCharacters(in: .whitespacesAndNewlines), !error.isEmpty else {
            return nil
        }
        return error
    }

    private func sendErrorView(_ error: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(CtrlDesign.color("danger", palette: palette, dark: dark))
            Text(error)
                .font(.system(size: 12, weight: .regular))
                .foregroundStyle(CtrlDesign.color("danger", palette: palette, dark: dark))
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }

    private func attachTapped() {
        attachmentError = nil
        showFileImporter = true
    }

    private func handlePickedFile(_ result: Result<[URL], Error>) {
        guard case .success(let urls) = result, let url = urls.first else { return }
        let name = url.lastPathComponent
        let contentType = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        isUploadingAttachment = true
        attachmentError = nil
        Task { @MainActor in
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            guard let data = try? Data(contentsOf: url), !data.isEmpty else {
                isUploadingAttachment = false
                attachmentError = SessionsText.t(model, "无法读取所选文件", "Could not read the selected file")
                return
            }
            let response = await model.uploadAttachment(name: name, contentType: contentType, data: data)
            isUploadingAttachment = false
            if let response {
                let kind = response.kind.lowercased() == "image" ? "image" : "file"
                let marker = "[\(kind):\(response.path)]"
                if draft.isEmpty {
                    draft = marker
                } else if draft.hasSuffix(" ") {
                    draft += marker
                } else {
                    draft += " " + marker
                }
                inputFocused = true
            } else {
                attachmentError = SessionsText.t(model, "附件上传失败", "Attachment upload failed")
            }
        }
    }

    private func send() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !model.isOffline, !isSending, !model.isSendingAgentMessage else { return }
        isSending = true
        Task { @MainActor in
            let ok = await model.sendAgentMessage(text: text)
            isSending = false
            if ok {
                draft = ""
                expanded = false
                attachmentError = nil
                inputFocused = false
            }
        }
    }
}

#else
enum SessionsComponentsPlaceholder {}
#endif

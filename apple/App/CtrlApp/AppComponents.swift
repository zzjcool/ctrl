#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

enum AppFormat {
    static let dash = "—"

    static func text(_ value: String?) -> String {
        guard let value else { return dash }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? dash : trimmed
    }

    static func isoTimestamp(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }

    static func parseDate(_ value: String?) -> Date? {
        guard let value else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = fractional.date(from: trimmed) {
            return date
        }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: trimmed)
    }

    static func dateTime(_ date: Date?) -> String {
        guard let date else { return dash }
        return isoTimestamp(date)
    }

    static func durationMs(_ value: Double?) -> String {
        guard let value, value.isFinite else { return dash }
        if value >= 1000 {
            return String(format: "%.1fs", value / 1000)
        }
        return "\(Int(value.rounded())) ms"
    }

    static func durationSeconds(_ value: Int?) -> String {
        guard let value, value >= 0 else { return dash }
        let days = value / 86_400
        let hours = (value % 86_400) / 3_600
        let minutes = (value % 3_600) / 60
        let seconds = value % 60
        if days > 0 {
            return "\(days)d \(hours)h \(minutes)m"
        }
        if hours > 0 {
            return "\(hours)h \(minutes)m"
        }
        if minutes > 0 {
            return "\(minutes)m \(seconds)s"
        }
        return "\(seconds)s"
    }

    static func countdown(_ seconds: Int) -> String {
        let bounded = max(0, seconds)
        return String(format: "%d:%02d", bounded / 60, bounded % 60)
    }

    static func clipped(_ value: String, limit: Int) -> String {
        guard limit > 0 else { return "" }
        let singleLine = value
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\r", with: " ")
        guard singleLine.count > limit else { return singleLine }
        return String(singleLine.prefix(limit)) + "…"
    }

    static func jsonValue(_ value: JSONValue?) -> String {
        guard let value else { return dash }
        switch value {
        case .null:
            return dash
        case .bool(let flag):
            return flag ? "true" : "false"
        case .number(let number):
            if number.rounded() == number {
                return String(Int(number))
            }
            return String(number)
        case .string(let text):
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? dash : trimmed
        case .array(let items):
            return "\(items.count)"
        case .object:
            return dash
        }
    }

    static func focusTitle(_ item: FocusItem) -> String {
        let trimmed = item.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !trimmed.isEmpty {
            return trimmed
        }
        let firstLine = item.text
            .split(separator: "\n", maxSplits: 1)
            .first
            .map(String.init) ?? item.text
        let cleaned = firstLine.trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? item.id : String(cleaned.prefix(120))
    }

    static func focusSummary(_ item: FocusItem) -> String? {
        let stage = item.stageSummary?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !stage.isEmpty {
            return stage
        }
        let body = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = focusTitle(item)
        if body.isEmpty || body == title {
            return nil
        }
        return body
    }

    static func roleLabel(_ item: FocusItem) -> String? {
        let name = item.roleName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return name.isEmpty ? nil : name
    }

    static func machineLabel(_ item: FocusItem, localLabel: String) -> String? {
        let name = item.machineName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !name.isEmpty {
            return name
        }
        let id = item.machineId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if id.isEmpty || id == "local" {
            return localLabel
        }
        return id
    }

    static func stateKey(_ state: String) -> String {
        switch state.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "open":
            return "state.open"
        case "active", "running", "doing", "in_progress", "in-progress":
            return "state.running"
        case "done", "completed", "closed":
            return "state.done"
        case "blocked":
            return "state.blocked"
        case "waiting", "waiting_human", "waiting-human", "blocked_user", "ask_user":
            return "state.waitingHuman"
        case "review":
            return "state.review"
        case "queued", "pending":
            return "state.queued"
        case "paused":
            return "state.paused"
        case "dropped", "cancelled", "canceled", "deleted":
            return "state.dropped"
        case "failed", "error":
            return "state.failed"
        default:
            return "state.unknown"
        }
    }

    static func stateToken(_ state: String) -> String {
        switch state.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "open":
            return "fg-dim"
        case "active", "running", "doing", "in_progress", "in-progress":
            return "accent"
        case "done", "completed", "closed":
            return "conn-ok"
        case "blocked", "blocked_user", "waiting_human", "waiting-human", "ask_user":
            return "danger"
        case "waiting", "review":
            return "conn-warn"
        case "dropped", "failed", "cancelled", "canceled", "deleted":
            return "fg-faint"
        default:
            return "fg-dim"
        }
    }

    static func shortClock(_ value: String?) -> String {
        guard let date = parseDate(value) else { return dash }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        let calendar = Calendar.current
        if calendar.isDateInToday(date) {
            formatter.dateFormat = "HH:mm"
        } else {
            formatter.dateFormat = "MM-dd HH:mm"
        }
        return formatter.string(from: date)
    }

    static func relativeTime(_ value: String?, language: CtrlLanguage) -> String {
        guard let date = parseDate(value) else { return dash }
        let now = Date()
        let interval = now.timeIntervalSince(date)
        if abs(interval) < 45 {
            return CtrlStrings.text("time.justNow", language: language)
        }
        if abs(interval) > 7 * 86_400 {
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "en_US_POSIX")
            let sameYear = Calendar.current.component(.year, from: Date()) == Calendar.current.component(.year, from: date)
            formatter.dateFormat = sameYear ? "MM-dd" : "yyyy-MM-dd"
            return formatter.string(from: date)
        }
        let formatter = RelativeDateTimeFormatter()
        formatter.locale = Locale(identifier: language.rawValue)
        formatter.unitsStyle = .full
        return formatter.localizedString(for: date, relativeTo: now)
    }

    static func integer(_ value: JSONValue?) -> Int? {
        if let direct = value?.intValue {
            return direct
        }
        if let number = value?.numberValue {
            return Int(number.rounded())
        }
        return nil
    }
}

enum AppStrings {
    static let fallbackCatalog: [String: [String: String]] = [
        "session.id": ["zh-CN": "会话 ID", "en-US": "Session ID"],
        "session.uptime": ["zh-CN": "运行时长", "en-US": "Uptime"],
        "session.turn": ["zh-CN": "回合", "en-US": "Turn"],
        "session.memory": ["zh-CN": "记忆", "en-US": "Memory"],
        "focus.role": ["zh-CN": "角色", "en-US": "Role"],
        "focus.stages": ["zh-CN": "阶段", "en-US": "Stages"],
        "focus.goal": ["zh-CN": "目标", "en-US": "Goal"],
        "focus.deliverable": ["zh-CN": "交付物", "en-US": "Deliverable"],
        "focus.body": ["zh-CN": "正文", "en-US": "Body"],
        "focus.plain": ["zh-CN": "纯文本", "en-US": "Plain text"],
        "focus.usage": ["zh-CN": "用量", "en-US": "Usage"],
        "timeline.user": ["zh-CN": "用户", "en-US": "User"],
        "timeline.assistant": ["zh-CN": "助手", "en-US": "Assistant"],
        "timeline.thinking": ["zh-CN": "思考", "en-US": "Thinking"],
        "timeline.compaction": ["zh-CN": "压缩", "en-US": "Compaction"],
        "timeline.memoryWrite": ["zh-CN": "记忆写入", "en-US": "Memory write"],
        "timeline.system": ["zh-CN": "系统", "en-US": "System"],
        "timeline.details": ["zh-CN": "详情", "en-US": "Details"],
        "timeline.toolOutput": ["zh-CN": "输出", "en-US": "Output"],
        "timeline.arguments": ["zh-CN": "参数", "en-US": "Arguments"],
        "timeline.duration": ["zh-CN": "耗时", "en-US": "Duration"],
        "pair.open": ["zh-CN": "打开配对页面", "en-US": "Open pairing page"],
        "pair.expires": ["zh-CN": "有效期", "en-US": "Expires"],
        "settings.signOutMessage": ["zh-CN": "清除访问令牌并断开连接？", "en-US": "Clear the access token and disconnect?"],
        "settings.agentSession": ["zh-CN": "代理与会话", "en-US": "Agent & session"]
    ]

    static func fallback(_ key: String, language: CtrlLanguage) -> String {
        guard let entry = fallbackCatalog[key] else { return key }
        if let value = entry[language.rawValue], !value.isEmpty {
            return value
        }
        if let value = entry[CtrlLanguage.fallback.rawValue], !value.isEmpty {
            return value
        }
        return key
    }
}

struct NoticeBanner: View {
    @Environment(AppModel.self) private var model: AppModel?
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let message: String
    let token: String
    let iconName: String
    let retry: (() -> Void)?

    init(message: String, token: String, iconName: String, retry: (() -> Void)? = nil) {
        self.message = message
        self.token = token
        self.iconName = iconName
        self.retry = retry
    }

    var body: some View {
        HStack(alignment: .top, spacing: CtrlDesign.s3) {
            CtrlIconTile(systemName: iconName, token: token, size: 28)
            Text(message)
                .ctrlFont(.small)
                .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 4)
            if let retry {
                Button(action: retry) {
                    Text(model?.localized("actions.retry") ?? "Retry")
                }
                .buttonStyle(CtrlTextButtonStyle(palette: palette, dark: dark))
                .accessibilityLabel(Text(model?.localized("actions.retry") ?? "Retry"))
            }
        }
        .padding(CtrlDesign.s3)
        .background(
            RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                .fill(CtrlDesign.wash(token, dark ? 0.12 : 0.07, palette: palette, dark: dark))
        )
        .overlay(
            RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                .strokeBorder(CtrlDesign.wash(token, dark ? 0.28 : 0.20, palette: palette, dark: dark), lineWidth: 1)
        )
        .transition(CtrlDesign.transition(reduceMotion: reduceMotion))
    }
}

struct ErrorBanner: View {
    let message: String
    let retry: (() -> Void)?

    init(message: String, retry: (() -> Void)? = nil) {
        self.message = message
        self.retry = retry
    }

    var body: some View {
        NoticeBanner(message: message, token: "danger", iconName: "exclamationmark.triangle", retry: retry)
            .accessibilityElement(children: .contain)
    }
}

struct OfflineBanner: View {
    @Environment(AppModel.self) private var model
    let retry: () -> Void

    init(retry: @escaping () -> Void) {
        self.retry = retry
    }

    var body: some View {
        NoticeBanner(
            message: "\(model.localized("state.offline")) · \(model.localized("errors.transport"))",
            token: "conn-warn",
            iconName: "wifi.slash",
            retry: retry
        )
    }
}

struct StatusLine: View {
    let label: String
    let value: String
    let token: String
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    init(label: String, value: String, token: String = "fg") {
        self.label = label
        self.value = value
        self.token = token
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: CtrlDesign.s3) {
            Text(label)
                .ctrlFont(.small)
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                .layoutPriority(1)
            Spacer(minLength: CtrlDesign.s2)
            Text(value)
                .ctrlFont(.smallMedium)
                .foregroundStyle(CtrlDesign.color(token, palette: palette, dark: dark))
                .monospacedDigit()
                .multilineTextAlignment(.trailing)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(minHeight: 32)
    }
}

struct PillBadge: View {
    let text: String
    let token: String
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    init(text: String, token: String) {
        self.text = text
        self.token = token
    }

    var body: some View {
        Text(text)
            .ctrlFont(.microMedium)
            .foregroundStyle(CtrlDesign.color(token, palette: palette, dark: dark))
            .padding(.horizontal, CtrlDesign.s2)
            .padding(.vertical, CtrlDesign.s1)
            .background(
                Capsule().fill(CtrlDesign.wash(token, dark ? 0.16 : 0.10, palette: palette, dark: dark))
            )
            .overlay(
                Capsule().strokeBorder(
                    CtrlDesign.wash(token, dark ? 0.28 : 0.20, palette: palette, dark: dark),
                    lineWidth: 1
                )
            )
            .accessibilityLabel(Text(text))
    }
}

struct LoadingStateView: View {
    let label: String
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    init(label: String) {
        self.label = label
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            HStack(spacing: CtrlDesign.s2) {
                ProgressView()
                    .controlSize(.small)
                    .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
                Text(label)
                    .ctrlFont(.micro)
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            }
            CtrlSkeletonBlock(height: 12)
            CtrlSkeletonBlock(height: 12, width: 220)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, CtrlDesign.s3)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(label))
    }
}

struct ConnectionStatusBadge: View {
    let compact: Bool
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    init(compact: Bool = false) {
        self.compact = compact
    }

    private var authToken: String {
        CtrlDesign.token(for: model.authState)
    }

    private var sseToken: String {
        CtrlDesign.token(for: model.sseState)
    }

    private var ssePulsing: Bool {
        model.sseState == .connecting || model.sseState == .reconnecting
    }

    var body: some View {
        Group {
            if compact {
                HStack(spacing: 6) {
                    CtrlStatusDot(
                        token: authToken,
                        size: 7,
                        pulsing: model.authState == .checking
                    )
                    CtrlStatusDot(
                        token: sseToken,
                        size: 7,
                        pulsing: ssePulsing
                    )
                    if model.isOffline {
                        CtrlStatusDot(token: "conn-down", size: 7)
                    }
                    Text(model.sseStateLabel)
                        .ctrlFont(.microMedium)
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                        .lineLimit(1)
                }
                .padding(.horizontal, 10)
                .frame(minHeight: 28)
                .background(
                    Capsule().fill(CtrlDesign.card(palette: palette, dark: dark))
                )
                .overlay(
                    Capsule().strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
                )
            } else {
                HStack(spacing: CtrlDesign.s3) {
                    HStack(spacing: 6) {
                        CtrlStatusDot(token: authToken, size: 7, pulsing: model.authState == .checking)
                        Text(model.authStateLabel)
                            .ctrlFont(.micro)
                            .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                            .lineLimit(1)
                    }
                    HStack(spacing: 6) {
                        CtrlStatusDot(token: sseToken, size: 7, pulsing: ssePulsing)
                        Text(model.sseStateLabel)
                            .ctrlFont(.micro)
                            .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                            .lineLimit(1)
                    }
                    if model.isOffline {
                        CtrlStatusDot(token: "conn-down", size: 7)
                    }
                }
                .frame(minHeight: 44, alignment: .trailing)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(model.localized("a11y.status")))
        .accessibilityValue(Text(statusAccessibilityValue))
    }

    private var statusAccessibilityValue: String {
        var parts = [model.authStateLabel, model.sseStateLabel]
        if model.isOffline {
            parts.append(model.localized("state.offline"))
        }
        return parts.joined(separator: ", ")
    }
}

struct SidebarConnectionBadge: View {
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private var host: String {
        model.serverURL.host ?? model.serverURL.absoluteString
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            HStack(spacing: CtrlDesign.s2) {
                CtrlIconTile(systemName: "server.rack", token: "accent", size: 28)
                VStack(alignment: .leading, spacing: 1) {
                    Text(model.localized("sidebar.connection"))
                        .ctrlFont(.tinyMedium)
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    Text(host)
                        .ctrlFont(.monoSmall)
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            statusLine(token: CtrlDesign.token(for: model.authState), label: model.authStateLabel, pulsing: model.authState == .checking)
            statusLine(
                token: CtrlDesign.token(for: model.sseState),
                label: model.sseStateLabel,
                pulsing: model.sseState == .connecting || model.sseState == .reconnecting
            )
            if model.isOffline {
                Text(model.localized("state.offline"))
                    .ctrlFont(.micro)
                    .foregroundStyle(CtrlDesign.color("conn-warn", palette: palette, dark: dark))
            }
        }
        .padding(CtrlDesign.s3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                .fill(CtrlDesign.inset(palette: palette, dark: dark))
        )
        .overlay(
            RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                .strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
        )
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(model.localized("a11y.status")))
    }

    private func statusLine(token: String, label: String, pulsing: Bool) -> some View {
        HStack(spacing: 6) {
            CtrlStatusDot(token: token, size: 7, pulsing: pulsing)
            Text(label)
                .ctrlFont(.micro)
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                .lineLimit(1)
        }
    }
}
#else
enum AppComponentsPlaceholder {
    static let available = false
}
#endif

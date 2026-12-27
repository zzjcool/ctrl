#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

enum AppFormat {
    static let dash = "-"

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

    static func dateTime(_ date: Date?) -> String {
        guard let date else { return dash }
        return isoTimestamp(date)
    }

    static func durationMs(_ value: Double?) -> String {
        guard let value, value.isFinite else { return dash }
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
            return "\(hours)h \(minutes)m \(seconds)s"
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
            return text
        case .array(let items):
            return "[\(items.count)]"
        case .object(let object):
            return "{\(object.count)}"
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

    static func stateToken(_ state: String) -> String {
        switch state.lowercased() {
        case "open", "active", "running", "doing", "in_progress", "in-progress":
            return "accent"
        case "done", "completed", "closed":
            return "conn-ok"
        case "blocked", "waiting":
            return "conn-warn"
        case "dropped", "failed", "cancelled", "canceled", "deleted":
            return "fg-faint"
        default:
            return "fg-dim"
        }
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
    @Environment(AppModel.self) private var model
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
        HStack(alignment: .top, spacing: CtrlDesign.space("2")) {
            Image(systemName: iconName)
                .foregroundStyle(CtrlDesign.color(token, palette: palette, dark: dark))
                .accessibilityHidden(true)
            Text(message)
                .font(CtrlDesign.font("small"))
                .foregroundStyle(CtrlDesign.color(token, palette: palette, dark: dark))
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
            if let retry {
                Button(action: retry) {
                    Text(model.localized("actions.retry"))
                        .frame(minHeight: 44)
                }
                .buttonStyle(.bordered)
                .accessibilityLabel(Text(model.localized("actions.retry")))
            }
        }
        .padding(CtrlDesign.space("3"))
        .background(CtrlDesign.color("panel-2", palette: palette, dark: dark))
        .overlay(
            RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous)
                .stroke(CtrlDesign.color("line-strong", palette: palette, dark: dark), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous))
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
        NoticeBanner(message: message, token: "danger", iconName: "exclamationmark.triangle.fill", retry: retry)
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
        HStack(alignment: .firstTextBaseline, spacing: CtrlDesign.space("2")) {
            Text(label)
                .font(CtrlDesign.font("small"))
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            Spacer(minLength: CtrlDesign.space("2"))
            Text(value)
                .font(CtrlDesign.mono(12))
                .foregroundStyle(CtrlDesign.color(token, palette: palette, dark: dark))
                .multilineTextAlignment(.trailing)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        }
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
            .font(CtrlDesign.font("micro"))
            .foregroundStyle(CtrlDesign.color(token, palette: palette, dark: dark))
            .padding(.horizontal, CtrlDesign.space("2"))
            .padding(.vertical, 3)
            .background(CtrlDesign.color("panel-2", palette: palette, dark: dark))
            .clipShape(Capsule())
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
        VStack(spacing: CtrlDesign.space("2")) {
            ProgressView()
                .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
            Text(label)
                .font(CtrlDesign.font("small"))
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
        }
        .frame(maxWidth: .infinity)
        .padding(CtrlDesign.space("4"))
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

    var body: some View {
        HStack(spacing: CtrlDesign.space("2")) {
            statusIcon(systemName: authIconName, token: CtrlDesign.token(for: model.authState))
            statusIcon(systemName: sseIconName, token: CtrlDesign.token(for: model.sseState))
            if model.isOffline {
                statusIcon(systemName: "wifi.slash", token: "conn-down")
            }
            if !compact {
                Text(model.authStateLabel)
                    .font(CtrlDesign.font("micro"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                Text(model.sseStateLabel)
                    .font(CtrlDesign.font("micro"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(model.localized("a11y.status")))
        .accessibilityValue(Text(statusAccessibilityValue))
    }

    private var authIconName: String {
        switch model.authState {
        case .authenticated:
            return "lock.open.fill"
        case .checking, .unknown:
            return "lock"
        case .required, .failed:
            return "lock.fill"
        }
    }

    private var sseIconName: String {
        switch model.sseState {
        case .connected:
            return "antenna.radiowaves.left.and.right"
        case .connecting, .reconnecting:
            return "arrow.triangle.2.circlepath"
        case .disconnected:
            return "wifi.slash"
        }
    }

    private var statusAccessibilityValue: String {
        var parts = [model.authStateLabel, model.sseStateLabel]
        if model.isOffline {
            parts.append(model.localized("state.offline"))
        }
        return parts.joined(separator: ", ")
    }

    private func statusIcon(systemName: String, token: String) -> some View {
        Image(systemName: systemName)
            .font(.caption)
            .foregroundStyle(CtrlDesign.color(token, palette: palette, dark: dark))
            .accessibilityHidden(true)
    }
}

struct SidebarConnectionBadge: View {
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
            Text(model.serverURL.absoluteString)
                .font(CtrlDesign.mono(10))
                .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                .lineLimit(1)
            HStack(spacing: CtrlDesign.space("2")) {
                Circle()
                    .fill(CtrlDesign.color(CtrlDesign.token(for: model.authState), palette: palette, dark: dark))
                    .frame(width: 8, height: 8)
                    .accessibilityHidden(true)
                Text(model.authStateLabel)
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            }
            HStack(spacing: CtrlDesign.space("2")) {
                Circle()
                    .fill(CtrlDesign.color(CtrlDesign.token(for: model.sseState), palette: palette, dark: dark))
                    .frame(width: 8, height: 8)
                    .accessibilityHidden(true)
                Text(model.sseStateLabel)
                    .font(CtrlDesign.font("micro"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            }
            if model.isOffline {
                Text(model.localized("state.offline"))
                    .font(CtrlDesign.font("micro"))
                    .foregroundStyle(CtrlDesign.color("conn-warn", palette: palette, dark: dark))
            }
        }
        .frame(minHeight: 44, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(model.localized("a11y.status")))
    }
}
#else
enum AppComponentsPlaceholder {
    static let available = false
}
#endif

#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

struct SessionsView: View {
    var onOpenNav: (() -> Void)? = nil

    @Environment(AppModel.self) private var model
    @Environment(AppCommands.self) private var commands: AppCommands?
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    #endif

    init(onOpenNav: (() -> Void)? = nil) {
        self.onOpenNav = onOpenNav
    }

    private var isCompactClass: Bool {
        #if os(iOS)
        return horizontalSizeClass == .compact
        #else
        return false
        #endif
    }

    var body: some View {
        GeometryReader { proxy in
            let compact = isCompactClass || proxy.size.width < 700
            ZStack {
                (compact
                    ? CtrlDesign.color("bg-soft", palette: palette, dark: dark)
                    : CtrlDesign.color("bg", palette: palette, dark: dark))
                    .ignoresSafeArea()
                if compact {
                    compactStage
                } else {
                    regularStage
                }
            }
            .frame(width: proxy.size.width, height: proxy.size.height)
        }
        .task {
            if model.agentDetail == nil && model.timelineItems.isEmpty {
                await model.refreshSessions()
            }
        }
    }

    private var timeLanguage: CtrlLanguage {
        model.effectiveLanguage
    }

    private var entries: [TimelineDisplayEntry] {
        TimelineEntryBuilder.build(items: model.timelineItems, language: timeLanguage)
    }

    // MARK: - Desktop / regular layout

    private var regularStage: some View {
        VStack(spacing: 0) {
            desktopTopBar
                .frame(height: 48)
            TimelineScrollSection(compact: false, entries: entries)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            SessionComposerView(compact: false)
        }
        .background(CtrlDesign.color("bg", palette: palette, dark: dark))
    }

    private var desktopTopBar: some View {
        HStack(spacing: 12) {
            Text(model.agentNameText)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .lineLimit(1)
            HStack(spacing: 16) {
                barLabeledItem(
                    label: "events",
                    value: model.sessionEventCountText
                )
                barIconItem(icon: "person.2", value: "\(workerCount)")
                barIconItem(icon: "clock", value: "\(focusCount)")
                barIconItem(icon: "waveform.path.ecg", value: "0 tok/s")
            }
            .lineLimit(1)
            Spacer(minLength: 8)
            searchPill
        }
        .padding(.horizontal, 16)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(CtrlDesign.color("bg", palette: palette, dark: dark))
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                .frame(height: 1)
        }
        .accessibilityElement(children: .contain)
    }

    private func barLabeledItem(label: String, value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
            Text(label)
                .font(.system(size: 12, weight: .regular))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
            Text(value)
                .font(.system(size: 12, weight: .regular, design: .monospaced))
                .monospacedDigit()
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
        }
    }

    private func barIconItem(icon: String, value: String) -> some View {
        HStack(spacing: 4) {
            Image(systemName: icon)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
            Text(value)
                .font(.system(size: 12, weight: .regular, design: .monospaced))
                .monospacedDigit()
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
        }
    }

    private var searchPill: some View {
        Button {
            commands?.openPalette()
        } label: {
            Text(SessionsText.searchPill(model))
                .font(.system(size: 12, weight: .regular))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .lineLimit(1)
                .frame(width: 93, height: 28)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(CtrlDesign.color("bg-soft", palette: palette, dark: dark))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
                )
                .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(SessionsText.t(model, "打开命令面板", "Open command palette")))
    }

    // MARK: - Mobile compact layout

    private var compactStage: some View {
        ZStack(alignment: .bottom) {
            VStack(spacing: 0) {
                TimelineScrollSection(compact: true, entries: entries)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                SessionComposerView(compact: true)
                mobileStatusBar
            }
            navToggleButton
                .padding(.bottom, 32)
        }
        .background(CtrlDesign.color("bg-soft", palette: palette, dark: dark))
    }

    private var navToggleButton: some View {
        Button {
            onOpenNav?()
        } label: {
            ZStack {
                if model.unreadCount > 0 {
                    Circle()
                        .fill(CtrlDesign.color("danger", palette: palette, dark: dark))
                        .frame(width: 6, height: 6)
                } else {
                    Image(systemName: "chevron.up")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                }
            }
            .frame(width: 180, height: 24)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("ctrl-nav-toggle")
        .accessibilityLabel(Text(navToggleLabel))
    }

    private var navToggleLabel: String {
        if model.unreadCount > 0 {
            return SessionsText.t(model, "导航（\(model.unreadCount) 项待处理）", "Navigation (\(model.unreadCount) pending)")
        }
        return SessionsText.t(model, "导航", "Navigation")
    }

    private var mobileStatusBar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 5) {
                Circle()
                    .fill(CtrlDesign.color(CtrlDesign.token(for: model.sseState), palette: palette, dark: dark))
                    .frame(width: 6, height: 6)
                Text("\(model.sseStateLabel) · \(model.agentNameText)")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
            HStack(spacing: 10) {
                HStack(spacing: 3) {
                    Image(systemName: "person.2")
                        .font(.system(size: 12, weight: .medium))
                    Text("\(workerCount)")
                        .font(.system(size: 12, weight: .regular, design: .monospaced))
                        .monospacedDigit()
                }
                HStack(spacing: 3) {
                    Image(systemName: "clock")
                        .font(.system(size: 12, weight: .medium))
                    Text("\(focusCount)")
                        .font(.system(size: 12, weight: .regular, design: .monospaced))
                        .monospacedDigit()
                }
                HStack(spacing: 3) {
                    Image(systemName: "waveform.path.ecg")
                        .font(.system(size: 12, weight: .medium))
                    Text("0 tok/s")
                        .font(.system(size: 11, weight: .regular, design: .monospaced))
                        .monospacedDigit()
                }
                Button {
                    commands?.openPalette()
                } label: {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .frame(width: 28, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(SessionsText.t(model, "搜索", "Search")))
            }
            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
            .lineLimit(1)
        }
        .padding(.horizontal, 16)
        .frame(height: 32)
        .frame(maxWidth: .infinity)
        .background(CtrlDesign.color("bg-soft", palette: palette, dark: dark))
        .accessibilityElement(children: .contain)
    }

    // MARK: - Counts derived from available model state

    private var runningFocusCount: Int {
        model.focuses.filter { focus in
            switch focus.state.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            case "active", "running", "doing", "in_progress", "in-progress":
                return true
            default:
                return false
            }
        }.count
    }

    private var workerCount: Int {
        if let jobs = model.agentDetail?.jobs {
            let items = jobs.arrayValue ?? jobs["items"]?.arrayValue
            if let items {
                let active = items.filter { item in
                    let state = (item["state"]?.stringValue ?? item["status"]?.stringValue ?? "")
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                        .lowercased()
                    return ["running", "queued", "active", "doing"].contains(state)
                }.count
                if active > 0 { return active }
            }
        }
        let activeTools = model.timelineItems.filter { item in
            item.kind == .toolCall && item.toolStatus == nil
        }.count
        if activeTools > 0 { return activeTools }
        return runningFocusCount
    }

    private var focusCount: Int {
        runningFocusCount
    }
}

// MARK: - Timeline scroll section

private struct TimelineBottomMaxYKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = nextValue()
    }
}

private struct TimelineScrollSection: View {
    let compact: Bool
    let entries: [TimelineDisplayEntry]

    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var atBottom = true
    @State private var anchorSeq: Int? = nil

    private let bottomAnchorID = "ctrl-timeline-bottom"
    private let scrollSpaceName = "ctrl-timeline-scroll"

    var body: some View {
        GeometryReader { viewport in
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        topNotices
                        timelineContent
                        Color.clear
                            .frame(height: 56)
                        Color.clear
                            .frame(height: 1)
                            .id(bottomAnchorID)
                            .background(
                                GeometryReader { geo in
                                    Color.clear.preference(
                                        key: TimelineBottomMaxYKey.self,
                                        value: geo.frame(in: .named(scrollSpaceName)).maxY
                                    )
                                }
                            )
                    }
                    .padding(.horizontal, compact ? 16 : 24)
                    .padding(.top, 4)
                    .frame(maxWidth: compact ? .infinity : 720, alignment: .leading)
                    .frame(maxWidth: .infinity, alignment: .center)
                }
                .coordinateSpace(name: scrollSpaceName)
                .ctrlDismissKeyboardOnScroll()
                .overlay(alignment: .bottom) {
                    if !atBottom {
                        jumpPill(proxy: proxy)
                    }
                }
                .onPreferenceChange(TimelineBottomMaxYKey.self) { maxY in
                    let isBottom = maxY <= viewport.size.height + 4
                    if isBottom != atBottom {
                        atBottom = isBottom
                    }
                }
                .onPreferenceChange(TimelineRowTopKey.self) { tops in
                    updateAnchor(tops: tops, viewportHeight: viewport.size.height)
                }
                .onChange(of: viewport.size) { oldSize, newSize in
                    guard oldSize != .zero, newSize != oldSize else { return }
                    let keepBottom = atBottom
                    let seq = anchorSeq
                    DispatchQueue.main.async {
                        if keepBottom {
                            scrollToBottom(proxy: proxy, animated: false)
                        } else if let seq {
                            proxy.scrollTo("timeline-row-\(seq)", anchor: .top)
                        }
                    }
                }
                .onChange(of: model.timelineItems.last) { oldValue, newValue in
                    guard newValue != nil else { return }
                    if oldValue == nil || atBottom {
                        scrollToBottom(proxy: proxy, animated: false)
                    }
                }
                .onAppear {
                    if !entries.isEmpty {
                        proxy.scrollTo(bottomAnchorID, anchor: .bottom)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    @ViewBuilder
    private var topNotices: some View {
        if model.isOffline {
            SessionInlineBanner(
                message: "\(model.localized("state.offline")) · \(model.localized("errors.transport"))",
                token: "conn-warn",
                icon: "wifi.slash",
                retryTitle: model.localized("actions.retry")
            ) {
                Task { await model.refreshSessions() }
            }
        }
        ForEach(Array(sessionErrors.enumerated()), id: \.offset) { _, message in
            SessionInlineBanner(
                message: message,
                token: "danger",
                icon: "exclamationmark.triangle",
                retryTitle: model.localized("actions.retry")
            ) {
                Task { await model.refreshSessions() }
            }
        }
    }

    private var sessionErrors: [String] {
        var messages: [String] = []
        for candidate in [model.agentDetailError, model.sessionsError] {
            guard let value = candidate?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !value.isEmpty,
                  !messages.contains(value) else { continue }
            messages.append(value)
        }
        return messages
    }

    @ViewBuilder
    private var timelineContent: some View {
        if model.isLoadingSessions && model.timelineItems.isEmpty {
            timelineSkeleton
        } else if model.timelineItems.isEmpty {
            emptyState
        } else {
            if model.hasMoreOlder || model.isLoadingOlder {
                earlierButton
            }
            ForEach(entries) { entry in
                switch entry.content {
                case .day(let label):
                    TimelineDaySeparator(label: label)
                case .row(let item, let thinking):
                    SessionTimelineRow(item: item, thinking: thinking, compact: compact)
                        .id("timeline-row-\(item.seq)")
                        .background(
                            GeometryReader { geo in
                                Color.clear.preference(
                                    key: TimelineRowTopKey.self,
                                    value: [item.seq: geo.frame(in: .named(scrollSpaceName)).minY]
                                )
                            }
                        )
                }
            }
        }
    }

    private var timelineSkeleton: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(0..<3, id: \.self) { _ in
                VStack(alignment: .leading, spacing: 8) {
                    CtrlSkeletonBlock(height: 12, width: 110)
                    CtrlSkeletonBlock(height: 14)
                    CtrlSkeletonBlock(height: 14, width: 240)
                }
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(model.localized("timeline.loading")))
    }

    private var emptyState: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(model.localized("timeline.empty"))
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
            Text(model.localized("sessions.configureServer"))
                .font(.system(size: 12, weight: .regular))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .fixedSize(horizontal: false, vertical: true)
            Button {
                Task { await model.refreshSessions() }
            } label: {
                Text(model.localized("actions.retry"))
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(model.localized("actions.retry")))
        }
        .padding(.top, 24)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var earlierButton: some View {
        Button {
            Task { await model.loadOlderEvents() }
        } label: {
            HStack(spacing: 6) {
                if model.isLoadingOlder {
                    ProgressView()
                        .controlSize(.small)
                        .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
                } else {
                    Image(systemName: "chevron.up")
                        .font(.system(size: 11, weight: .semibold))
                }
                Text(model.localized("timeline.earlier"))
            }
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
            .frame(maxWidth: .infinity, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(model.isLoadingOlder)
        .accessibilityLabel(Text(model.localized("timeline.earlier")))
    }

    private func jumpPill(proxy: ScrollViewProxy) -> some View {
        Button {
            atBottom = true
            scrollToBottom(proxy: proxy, animated: true)
        } label: {
            Text(SessionsText.t(model, "回到最新 ↓", "Back to latest ↓"))
                .font(.system(size: 12, weight: .medium, design: .monospaced))
                .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                .padding(.horizontal, 16)
                .frame(minHeight: 44)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(CtrlDesign.color("bg", palette: palette, dark: dark).opacity(0.94))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(CtrlDesign.color("line-strong", palette: palette, dark: dark), lineWidth: 1)
                )
                .shadow(color: Color.black.opacity(dark ? 0.35 : 0.12), radius: 10, x: 0, y: 6)
        }
        .buttonStyle(.plain)
        .padding(.bottom, 12)
        .accessibilityIdentifier("ctrl-jump-latest")
        .accessibilityLabel(Text(SessionsText.t(model, "回到最新", "Back to latest")))
    }

    private func updateAnchor(tops: [Int: CGFloat], viewportHeight: CGFloat) {
        guard !tops.isEmpty, viewportHeight > 0 else { return }
        if let picked = TimelineAnchor.pick(tops: tops, viewportHeight: viewportHeight) {
            anchorSeq = picked
        }
    }

    private func scrollToBottom(proxy: ScrollViewProxy, animated: Bool) {
        let anchorAction = {
            proxy.scrollTo(bottomAnchorID, anchor: .bottom)
        }
        if animated && !reduceMotion {
            withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.easeOut)) {
                anchorAction()
            }
        } else {
            anchorAction()
        }
    }
}

private struct SessionInlineBanner: View {
    let message: String
    let token: String
    let icon: String
    let retryTitle: String
    let retry: () -> Void

    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: icon)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(CtrlDesign.color(token, palette: palette, dark: dark))
                .frame(width: 18, height: 20)
            Text(message)
                .font(.system(size: 13, weight: .regular))
                .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button(action: retry) {
                Text(retryTitle)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                    .frame(minHeight: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(CtrlDesign.wash(token, 0.10, palette: palette, dark: dark))
        )
        .padding(.vertical, 8)
        .accessibilityElement(children: .contain)
    }
}

#else
struct SessionsViewPlaceholder {}
#endif

private struct TimelineRowTopKey: PreferenceKey {
    static let defaultValue: [Int: CGFloat] = [:]
    static func reduce(value: inout [Int: CGFloat], nextValue: () -> [Int: CGFloat]) {
        value.merge(nextValue(), uniquingKeysWith: { _, latest in latest })
    }
}

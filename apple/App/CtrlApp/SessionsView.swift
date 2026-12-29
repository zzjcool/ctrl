#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

struct SessionsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: CtrlDesign.s4) {
                pageHeader
                if model.isOffline {
                    OfflineBanner {
                        Task { await model.refreshSessions() }
                    }
                }
                summaryBlock
                ForEach(Array(sessionErrors.enumerated()), id: \.offset) { _, message in
                    ErrorBanner(message: message, retry: {
                        Task { await model.refreshSessions() }
                    })
                }
                timelineContent
            }
            .frame(maxWidth: CtrlDesign.contentMax, alignment: .leading)
            .padding(.horizontal, CtrlDesign.pagePadding)
            .padding(.top, CtrlDesign.s2)
            .padding(.bottom, CtrlDesign.s8)
            .frame(maxWidth: .infinity, alignment: .center)
        }
        .safeAreaPadding(.bottom, CtrlDesign.s2)
        .background(CtrlDesign.color("bg", palette: palette, dark: dark))
        .refreshable {
            await model.refreshSessions()
        }
        .ctrlRootNavigationBar()
        .task {
            if model.agentDetail == nil && model.timelineItems.isEmpty {
                await model.refreshSessions()
            }
        }
    }

    private var pageHeader: some View {
        HStack(alignment: .center, spacing: CtrlDesign.s2) {
            Text(model.localized("sessions.title"))
                .ctrlFont(.title)
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            Spacer(minLength: CtrlDesign.s2)
            CtrlIconButton(
                systemName: "arrow.clockwise",
                accessibilityLabel: model.localized("accessibility.refreshButton"),
                token: "fg-dim",
                size: 18
            ) {
                Task { await model.refreshSessions() }
            }
            .disabled(model.isLoadingSessions)
        }
        .frame(minHeight: 44)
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

    private var summaryBlock: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            HStack(alignment: .center, spacing: CtrlDesign.s2) {
                Text(model.agentNameText)
                    .ctrlFont(.heading)
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    .lineLimit(1)
                    .textSelection(.enabled)
                Spacer(minLength: CtrlDesign.s2)
                streamingStatus
            }
            HStack(alignment: .firstTextBaseline, spacing: CtrlDesign.s2) {
                Text(model.sessionModelText)
                    .ctrlFont(.small)
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .lineLimit(1)
                    .textSelection(.enabled)
                    .layoutPriority(1)
                Text(model.sessionCwdText)
                    .ctrlFont(.small)
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .textSelection(.enabled)
                Spacer(minLength: 0)
            }
            .accessibilityElement(children: .combine)
            HStack(spacing: CtrlDesign.s3) {
                Text("\(model.localized("timeline.events")) \(model.sessionEventCountText)")
                    .ctrlFont(.monoSmall)
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                Text("\(model.localized("session.uptime")) \(model.sessionUptimeText)")
                    .ctrlFont(.monoSmall)
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                Spacer(minLength: 0)
            }
            .accessibilityElement(children: .combine)
        }
        .padding(.vertical, CtrlDesign.s3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .bottom) {
            CtrlHairline()
        }
        .accessibilityElement(children: .contain)
    }

    private var streamingStatus: some View {
        let label = model.turnRunning ? model.localized("state.running") : model.sseStateLabel
        let token = model.turnRunning ? "accent" : CtrlDesign.token(for: model.sseState)
        return HStack(spacing: CtrlDesign.s2) {
            CtrlStatusDot(
                token: token,
                size: 8,
                pulsing: model.turnRunning
                    || model.sseState == .connecting
                    || model.sseState == .reconnecting
            )
            Text(label)
                .ctrlFont(.micro)
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                .lineLimit(1)
        }
        .animation(CtrlDesign.animation(reduceMotion: reduceMotion), value: model.turnRunning)
        .animation(CtrlDesign.animation(reduceMotion: reduceMotion), value: model.sseState)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(model.localized("a11y.status")))
        .accessibilityValue(Text(label))
    }

    private var timelineHeader: some View {
        HStack(alignment: .firstTextBaseline, spacing: CtrlDesign.s2) {
            Text(model.localized("timeline.title"))
                .ctrlFont(.smallMedium)
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            if !model.timelineItems.isEmpty {
                Text("\(model.timelineItems.count) / \(max(model.agentEventsTotal, model.timelineItems.count))")
                    .ctrlFont(.monoSmall)
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .accessibilityLabel(Text(model.localized("timeline.events")))
            }
            Spacer(minLength: 0)
        }
    }

    @ViewBuilder
    private var timelineContent: some View {
        timelineHeader
        if model.isLoadingSessions && model.timelineItems.isEmpty {
            timelineSkeleton
        } else if model.timelineItems.isEmpty {
            CtrlEmptyState(
                systemImage: "list.bullet.rectangle",
                title: model.localized("timeline.empty"),
                message: model.localized("sessions.configureServer"),
                actionTitle: model.localized("actions.retry"),
                action: {
                    Task { await model.refreshSessions() }
                }
            )
        } else {
            if model.hasMoreOlder || model.isLoadingOlder {
                earlierButton
            }
            ForEach(model.timelineItems) { item in
                TimelineRow(item: item)
            }
        }
    }

    private var timelineSkeleton: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s4) {
            ForEach(0..<3, id: \.self) { index in
                VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                    CtrlSkeletonBlock(height: 12, width: index == 0 ? 112 : 148)
                    CtrlSkeletonBlock(height: 12)
                    CtrlSkeletonBlock(height: 12, width: index == 1 ? 240 : 180)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(model.localized("timeline.loading")))
    }

    private var earlierButton: some View {
        Button {
            Task { await model.loadOlderEvents() }
        } label: {
            HStack(spacing: CtrlDesign.s2) {
                if model.isLoadingOlder {
                    ProgressView()
                        .controlSize(.small)
                        .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
                }
                Text(model.localized("timeline.earlier"))
            }
        }
        .buttonStyle(CtrlSecondaryButtonStyle(palette: palette, dark: dark, fullWidth: true))
        .disabled(model.isLoadingOlder)
        .accessibilityLabel(Text(model.localized("timeline.earlier")))
    }
}

struct TimelineRow: View {
    let item: TimelineItem
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var expanded: Bool

    init(item: TimelineItem) {
        self.item = item
        let detail = item.detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self._expanded = State(initialValue: item.kind == .toolResult && !detail.isEmpty)
    }

    var body: some View {
        rowContent
            .frame(maxWidth: .infinity, alignment: .leading)
            .contextMenu {
                if !item.text.isEmpty {
                    Button(model.localized("actions.copy")) {
                        CtrlPasteboard.copy(item.text)
                    }
                }
                if let detail = item.detail, !detail.isEmpty {
                    Button("\(model.localized("actions.copy")) · \(model.localized("timeline.details"))") {
                        CtrlPasteboard.copy(detail)
                    }
                }
                if !item.title.isEmpty && item.title != item.text {
                    Button(model.localized("actions.copyTitle")) {
                        CtrlPasteboard.copy(item.title)
                    }
                }
            }
            .accessibilityElement(children: .contain)
    }

    private var timeText: String {
        AppFormat.shortClock(item.ts)
    }

    @ViewBuilder
    private var rowContent: some View {
        switch item.kind {
        case .user:
            userRow
        case .assistant:
            assistantRow
        case .thinking:
            thinkingRow
        case .toolCall, .toolResult:
            toolRow
        case .error:
            errorRow
        case .compaction:
            compactionRow
        case .system:
            systemRow
        case .memoryWrite:
            memoryRow
        case .unknown:
            unknownRow
        }
    }

    private var userRow: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            HStack(alignment: .top, spacing: CtrlDesign.s2) {
                Text("›")
                    .ctrlFont(.body)
                    .fontWeight(.semibold)
                    .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                    .accessibilityHidden(true)
                Text(item.text)
                    .ctrlFont(.body)
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    .fontWeight(.semibold)
                    .lineSpacing(4)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            Text(timeText)
                .ctrlFont(.monoSmall)
                .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text("\(model.localized("timeline.user")): \(item.text)"))
    }

    private var assistantRow: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            CtrlMarkdownView(item.text)
            Text(timeText)
                .ctrlFont(.monoSmall)
                .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
        }
    }

    private var thinkingRow: some View {
        CtrlDisclosure(expanded: $expanded) {
            HStack(spacing: CtrlDesign.s2) {
                Image(systemName: "sparkles")
                    .ctrlSymbol()
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .accessibilityHidden(true)
                Text(model.localized("timeline.thinking"))
                    .ctrlFont(.smallMedium)
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                Spacer(minLength: CtrlDesign.s2)
                Text(timeText)
                    .ctrlFont(.monoSmall)
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel(Text("\(model.localized("timeline.thinking")), \(timeText)"))
        } content: {
            Text(item.text)
                .ctrlFont(.small)
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.bottom, CtrlDesign.s1)
        }
        .padding(.vertical, CtrlDesign.s1)
    }

    private var toolRow: some View {
        CtrlCard(fill: "card-bg", padding: CtrlDesign.s3) {
            VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                HStack(alignment: .center, spacing: CtrlDesign.s2) {
                    Image(systemName: "wrench.and.screwdriver")
                        .ctrlSymbol()
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                        .accessibilityHidden(true)
                    Text(item.toolName ?? item.title)
                        .ctrlFont(.monoMedium)
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                        .lineLimit(1)
                    Spacer(minLength: CtrlDesign.s2)
                    if let duration = item.durationMs {
                        Text(AppFormat.durationMs(duration))
                            .ctrlFont(.monoSmall)
                            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    }
                    HStack(spacing: CtrlDesign.s1) {
                        CtrlStatusDot(token: toolStatusToken, size: 8)
                        Text(toolStatusText)
                            .ctrlFont(.micro)
                            .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                            .lineLimit(1)
                    }
                }
                .accessibilityElement(children: .combine)
                .accessibilityLabel(Text("\(item.toolName ?? item.title), \(toolStatusText)"))
                if !item.text.isEmpty {
                    Text(item.text)
                        .ctrlFont(.monoSmall)
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                        .lineLimit(2)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if let code = disclosureCode {
                    CtrlDisclosure(expanded: $expanded) {
                        HStack(spacing: CtrlDesign.s2) {
                            Text(model.localized(disclosureTitleKey))
                                .ctrlFont(.micro)
                                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                            Spacer(minLength: 0)
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityLabel(Text(model.localized(disclosureTitleKey)))
                    } content: {
                        CtrlCodeBlock(language: "", code: code)
                            .padding(.top, CtrlDesign.s1)
                            .padding(.bottom, CtrlDesign.s2)
                    }
                }
            }
        }
    }

    private var disclosureTitleKey: String {
        item.kind == .toolCall ? "timeline.arguments" : "timeline.toolOutput"
    }

    private var disclosureCode: String? {
        if let detail = item.detail, !detail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return detail
        }
        let text = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? nil : item.text
    }

    private var toolStatusText: String {
        switch item.toolStatus ?? "" {
        case "ok":
            return model.localized("state.done")
        case "failed":
            return model.localized("state.failed")
        default:
            return model.localized("state.running")
        }
    }

    private var toolStatusToken: String {
        switch item.toolStatus ?? "" {
        case "ok":
            return "conn-ok"
        case "failed":
            return "danger"
        default:
            return "conn-warn"
        }
    }

    private var errorRow: some View {
        CtrlCard(fill: "surface-soft", padding: CtrlDesign.s3) {
            HStack(alignment: .top, spacing: CtrlDesign.s2) {
                Image(systemName: "exclamationmark.triangle")
                    .ctrlSymbol()
                    .foregroundStyle(CtrlDesign.color("danger", palette: palette, dark: dark))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: CtrlDesign.s1) {
                    Text(model.localized("errors.title"))
                        .ctrlFont(.smallSemibold)
                        .foregroundStyle(CtrlDesign.color("danger", palette: palette, dark: dark))
                    if !item.text.isEmpty {
                        Text(item.text)
                            .ctrlFont(.small)
                            .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    if let detail = item.detail, !detail.isEmpty {
                        Text(detail)
                            .ctrlFont(.monoSmall)
                            .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text("\(model.localized("errors.title")): \(item.text)"))
    }

    private var compactionRow: some View {
        quietDisclosureRow(
            title: model.localized("timeline.compaction"),
            systemImage: "arrow.triangle.merge",
            text: item.text,
            detail: item.detail
        )
    }

    private var systemRow: some View {
        quietDisclosureRow(
            title: model.localized("timeline.system"),
            systemImage: "gearshape",
            bodyTitle: item.title,
            text: item.text,
            detail: item.detail
        )
    }

    private var unknownRow: some View {
        let title = item.title.isEmpty ? model.localized("state.unknown") : item.title
        return quietDisclosureRow(
            title: title,
            systemImage: "questionmark.circle",
            text: item.text,
            detail: item.detail
        )
    }

    private var memoryRow: some View {
        CtrlCard(fill: "surface-soft", padding: CtrlDesign.s3) {
            VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                HStack(spacing: CtrlDesign.s2) {
                    Image(systemName: "brain.head.profile")
                        .ctrlSymbol()
                        .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                        .accessibilityHidden(true)
                    Text(model.localized("timeline.memoryWrite"))
                        .ctrlFont(.smallMedium)
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    Spacer(minLength: CtrlDesign.s2)
                    Text(timeText)
                        .ctrlFont(.monoSmall)
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                }
                if !item.text.isEmpty {
                    Text(item.text)
                        .ctrlFont(.small)
                        .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if let detail = item.detail, !detail.isEmpty {
                    Text(detail)
                        .ctrlFont(.monoSmall)
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text("\(model.localized("timeline.memoryWrite")): \(item.text)"))
    }

    private func quietDisclosureRow(
        title: String,
        systemImage: String,
        bodyTitle: String? = nil,
        text: String,
        detail: String?
    ) -> some View {
        CtrlDisclosure(expanded: $expanded) {
            HStack(spacing: CtrlDesign.s2) {
                Image(systemName: systemImage)
                    .ctrlSymbol()
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .accessibilityHidden(true)
                Text(title)
                    .ctrlFont(.smallMedium)
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                Spacer(minLength: CtrlDesign.s2)
                Text(timeText)
                    .ctrlFont(.monoSmall)
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel(Text("\(title), \(timeText)"))
        } content: {
            VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                if let bodyTitle, !bodyTitle.isEmpty {
                    Text(bodyTitle)
                        .ctrlFont(.small)
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if !text.isEmpty {
                    Text(text)
                        .ctrlFont(.small)
                        .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if let detail, !detail.isEmpty {
                    Text(detail)
                        .ctrlFont(.monoSmall)
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(.top, CtrlDesign.s1)
            .padding(.bottom, CtrlDesign.s2)
        }
        .padding(.vertical, CtrlDesign.s1)
    }
}
#else
struct SessionsViewPlaceholder {}
#endif

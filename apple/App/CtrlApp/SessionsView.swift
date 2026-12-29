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
            LazyVStack(alignment: .leading, spacing: CtrlDesign.s3) {
                #if os(macOS)
                pageHeader
                #endif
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
            .padding(.top, CtrlDesign.s4)
            .padding(.bottom, CtrlDesign.s8)
            .frame(maxWidth: .infinity, alignment: .center)
        }
        .safeAreaPadding(.bottom, CtrlDesign.s2)
        .background(CtrlDesign.page(palette: palette, dark: dark))
        .ctrlScrollEdgeEffect()
        .refreshable {
            await model.refreshSessions()
        }
        .navigationTitle(model.localized("sessions.title"))
        .toolbar {
            ToolbarItem(placement: .ctrlTrailing) {
                Button {
                    Task { await model.refreshSessions() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .disabled(model.isLoadingSessions)
                .accessibilityLabel(Text(model.localized("accessibility.refreshButton")))
            }
        }
        .task {
            if model.agentDetail == nil && model.timelineItems.isEmpty {
                await model.refreshSessions()
            }
        }
    }

    private var pageHeader: some View {
        HStack(alignment: .center, spacing: CtrlDesign.s3) {
            CtrlIconTile(systemName: "bubble.left.and.bubble.right", token: "accent", size: 38)
            Text(model.localized("sessions.title"))
                .ctrlFont(.display)
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            Spacer(minLength: 0)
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
        CtrlCard(padding: CtrlDesign.s4, radius: 14) {
            VStack(alignment: .leading, spacing: CtrlDesign.s3) {
                HStack(alignment: .center, spacing: CtrlDesign.s2) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(model.localized("nav.agent"))
                            .ctrlFont(.microMedium)
                            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                            .lineLimit(1)
                        Text(model.agentNameText)
                            .ctrlFont(.heading)
                            .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                            .lineLimit(1)
                            .textSelection(.enabled)
                    }
                    Spacer(minLength: CtrlDesign.s2)
                    streamingStatus
                }
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: CtrlDesign.s2) {
                        modelTag
                        cwdLine
                    }
                    VStack(alignment: .leading, spacing: CtrlDesign.s1) {
                        modelTag
                        cwdLine
                    }
                }
                HStack(spacing: CtrlDesign.s5) {
                    statItem(label: model.localized("timeline.events"), value: model.sessionEventCountText)
                    statItem(label: model.localized("session.uptime"), value: model.sessionUptimeText)
                    Spacer(minLength: 0)
                }
            }
        }
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder
    private var modelTag: some View {
        if model.sessionModelText != AppFormat.dash {
            CtrlTag(text: model.sessionModelText, token: "fg-dim", systemImage: "cpu")
                .textSelection(.enabled)
        }
    }

    private var cwdLine: some View {
        HStack(spacing: 4) {
            Image(systemName: "folder")
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .accessibilityHidden(true)
            Text(model.sessionCwdText)
                .ctrlFont(.monoSmall)
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                .lineLimit(1)
                .truncationMode(.middle)
                .textSelection(.enabled)
        }
        .accessibilityElement(children: .combine)
    }

    private func statItem(label: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .ctrlFont(.microMedium)
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .lineLimit(1)
            Text(value)
                .ctrlFont(.monoSmall)
                .monospacedDigit()
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .lineLimit(1)
        }
        .accessibilityElement(children: .combine)
    }

    private var streamingStatus: some View {
        let label = model.turnRunning ? model.localized("state.running") : model.sseStateLabel
        let token = model.turnRunning ? "accent" : CtrlDesign.token(for: model.sseState)
        return CtrlStatusBadge(
            label: label,
            token: token,
            pulsing: model.turnRunning
                || model.sseState == .connecting
                || model.sseState == .reconnecting
        )
        .animation(CtrlDesign.animation(reduceMotion: reduceMotion), value: model.turnRunning)
        .animation(CtrlDesign.animation(reduceMotion: reduceMotion), value: model.sseState)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(model.localized("a11y.status")))
        .accessibilityValue(Text(label))
    }

    private var timelineHeader: some View {
        CtrlSectionHeader(
            title: model.localized("timeline.title"),
            count: "\(model.timelineItems.count) / \(max(model.agentEventsTotal, model.timelineItems.count))"
        )
    }

    @ViewBuilder
    private var timelineContent: some View {
        timelineHeader
        if model.isLoadingSessions && model.timelineItems.isEmpty {
            timelineSkeleton
        } else if model.timelineItems.isEmpty {
            CtrlEmptyState(
                systemImage: "list.bullet.rectangle",
                token: "fg-muted",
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
        VStack(alignment: .leading, spacing: CtrlDesign.s3) {
            ForEach(0..<3, id: \.self) { _ in
                CtrlSkeletonCard()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(model.localized("timeline.loading")))
    }

    private var earlierButton: some View {
        CtrlGlassContainer {
            Button {
                Task { await model.loadOlderEvents() }
            } label: {
                HStack(spacing: CtrlDesign.s2) {
                    if model.isLoadingOlder {
                        ProgressView()
                            .controlSize(.small)
                            .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
                    } else {
                        Image(systemName: "chevron.up")
                            .ctrlSymbol(size: 11, weight: .semibold)
                    }
                    Text(model.localized("timeline.earlier"))
                }
                .ctrlFont(.smallMedium)
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .padding(.horizontal, CtrlDesign.s4)
                .frame(maxWidth: .infinity, minHeight: CtrlDesign.controlHeight)
                .ctrlGlassCapsule(interactive: true)
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .disabled(model.isLoadingOlder)
            .accessibilityLabel(Text(model.localized("timeline.earlier")))
        }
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
            HStack(alignment: .top, spacing: CtrlDesign.s3) {
                CtrlIconTile(systemName: "person.fill", token: "accent", size: 24)
                Text(item.text)
                    .ctrlFont(.bodyMedium)
                    .fontWeight(.medium)
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    .lineSpacing(5)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack(spacing: CtrlDesign.s2) {
                Text(model.localized("timeline.user"))
                    .ctrlFont(.microMedium)
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                Spacer(minLength: CtrlDesign.s2)
                Text(timeText)
                    .ctrlFont(.monoMeta)
                    .monospacedDigit()
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            }
            .padding(.leading, 36)
        }
        .padding(CtrlDesign.s3)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(CtrlDesign.wash("accent", dark ? 0.20 : 0.10, palette: palette, dark: dark))
        )
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text("\(model.localized("timeline.user")): \(item.text)"))
    }

    private var assistantRow: some View {
        CtrlCard(padding: CtrlDesign.s3, radius: 14) {
            HStack(alignment: .top, spacing: CtrlDesign.s2) {
                CtrlIconTile(systemName: "sparkles", token: "accent", size: 24)
                VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                    HStack(alignment: .center, spacing: CtrlDesign.s2) {
                        Text(model.localized("timeline.assistant"))
                            .ctrlFont(.microMedium)
                            .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                        Spacer(minLength: CtrlDesign.s2)
                        Text(timeText)
                            .ctrlFont(.monoMeta)
                            .monospacedDigit()
                            .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    }
                    CtrlMarkdownView(item.text)
                }
            }
        }
    }

    private var thinkingRow: some View {
        CtrlDisclosure(expanded: $expanded) {
            HStack(spacing: CtrlDesign.s2) {
                Image(systemName: "sparkles")
                    .ctrlSymbol(size: 12, weight: .semibold)
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .accessibilityHidden(true)
                Text(model.localized("timeline.thinking"))
                    .ctrlFont(.smallMedium)
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                Spacer(minLength: CtrlDesign.s2)
                Text(timeText)
                    .ctrlFont(.monoMeta)
                    .monospacedDigit()
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel(Text("\(model.localized("timeline.thinking")), \(timeText)"))
        } content: {
            Text(item.text)
                .ctrlFont(.small)
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                .lineSpacing(4)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(CtrlDesign.s3)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(CtrlDesign.inset(palette: palette, dark: dark))
                )
                .padding(.bottom, CtrlDesign.s1)
        }
    }

    private var toolRow: some View {
        CtrlCard(padding: CtrlDesign.s3, radius: 14) {
            VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                HStack(alignment: .center, spacing: CtrlDesign.s2) {
                    CtrlIconTile(systemName: "wrench.and.screwdriver", token: "accent", size: 24)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(item.toolName ?? item.title)
                            .ctrlFont(.monoMedium)
                            .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                            .lineLimit(1)
                        if let duration = item.durationMs {
                            Text(AppFormat.durationMs(duration))
                                .ctrlFont(.monoMeta)
                                .monospacedDigit()
                                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        }
                    }
                    Spacer(minLength: CtrlDesign.s2)
                    CtrlStatusBadge(label: toolStatusText, token: toolStatusToken)
                }
                .accessibilityElement(children: .combine)
                .accessibilityLabel(Text("\(item.toolName ?? item.title), \(toolStatusText)"))
                if !item.text.isEmpty {
                    Text(item.text)
                        .ctrlFont(.monoSmall)
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                        .lineLimit(3)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(CtrlDesign.s2)
                        .background(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .fill(CtrlDesign.inset(palette: palette, dark: dark))
                        )
                }
                if let code = disclosureCode {
                    CtrlDisclosure(expanded: $expanded) {
                        HStack(spacing: CtrlDesign.s2) {
                            Text(model.localized(disclosureTitleKey))
                                .ctrlFont(.tinyMedium)
                                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                            Spacer(minLength: 0)
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityLabel(Text(model.localized(disclosureTitleKey)))
                    } content: {
                        CtrlCodeBlock(language: item.kind == .toolCall ? "json" : "", code: code)
                            .padding(.top, CtrlDesign.s1)
                            .padding(.bottom, CtrlDesign.s2)
                    }
                    .padding(.top, CtrlDesign.s1)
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
        HStack(alignment: .top, spacing: CtrlDesign.s3) {
            CtrlIconTile(systemName: "exclamationmark.triangle", token: "danger", size: 24)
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
        .padding(CtrlDesign.s3)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(CtrlDesign.wash("danger", dark ? 0.20 : 0.10, palette: palette, dark: dark))
        )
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
        CtrlCard(padding: CtrlDesign.s3, radius: 14) {
            VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                HStack(spacing: CtrlDesign.s2) {
                    CtrlIconTile(systemName: "brain.head.profile", token: "accent", size: 24)
                    Text(model.localized("timeline.memoryWrite"))
                        .ctrlFont(.smallMedium)
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    Spacer(minLength: CtrlDesign.s2)
                    Text(timeText)
                        .ctrlFont(.monoMeta)
                        .monospacedDigit()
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
                    .ctrlSymbol(size: 12, weight: .semibold)
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .accessibilityHidden(true)
                Text(title)
                    .ctrlFont(.microMedium)
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                Spacer(minLength: CtrlDesign.s2)
                Text(timeText)
                    .ctrlFont(.monoMeta)
                    .monospacedDigit()
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel(Text("\(title), \(timeText)"))
        } content: {
            VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                CtrlHairline()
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
                .padding(CtrlDesign.s3)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(CtrlDesign.inset(palette: palette, dark: dark))
                )
                .padding(.top, CtrlDesign.s1)
            }
            .padding(.bottom, CtrlDesign.s2)
        }
    }
}
#else
struct SessionsViewPlaceholder {}
#endif

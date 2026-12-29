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
        List {
            if model.isOffline {
                Section {
                    OfflineBanner {
                        Task { await model.refreshSessions() }
                    }
                }
                .listRowBackground(CtrlDesign.color("bg", palette: palette, dark: dark))
            }

            Section {
                summaryContent
            }
            .listRowBackground(CtrlDesign.color("bg", palette: palette, dark: dark))

            Section {
                timelineContent
            } header: {
                timelineHeader
            }
            .listRowBackground(CtrlDesign.color("bg", palette: palette, dark: dark))
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(CtrlDesign.color("bg", palette: palette, dark: dark))
        .refreshable {
            await model.refreshSessions()
        }
        .toolbar {
            ToolbarItem(placement: .ctrlTrailing) {
                Button {
                    Task { await model.refreshSessions() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .frame(minWidth: 44, minHeight: 44)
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

    private var summaryContent: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("3")) {
            HStack(alignment: .firstTextBaseline, spacing: CtrlDesign.space("2")) {
                Text(model.localized("sessions.title"))
                    .font(CtrlDesign.font("title"))
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                Spacer(minLength: CtrlDesign.space("2"))
                streamingIndicator
            }
            if let error = model.agentDetailError, !error.isEmpty {
                ErrorBanner(message: error, retry: {
                    Task { await model.refreshSessions() }
                })
            }
            if model.isLoadingSessions && model.agentDetail == nil {
                LoadingStateView(label: model.localized("sessions.loading"))
            } else {
                summaryGrid
            }
            timeSummary
        }
        .padding(.vertical, CtrlDesign.space("2"))
    }

    private var streamingIndicator: some View {
        HStack(spacing: CtrlDesign.space("2")) {
            if model.turnRunning {
                ProgressView()
                    .controlSize(.small)
                    .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
                Text(model.localized("state.running"))
            } else {
                Circle()
                    .fill(CtrlDesign.color(CtrlDesign.token(for: model.sseState), palette: palette, dark: dark))
                    .frame(width: 8, height: 8)
                    .accessibilityHidden(true)
                Text(model.sseStateLabel)
            }
        }
        .font(CtrlDesign.font("micro"))
        .foregroundStyle(CtrlDesign.color(model.turnRunning ? "accent" : "fg-dim", palette: palette, dark: dark))
        .animation(CtrlDesign.animation(reduceMotion: reduceMotion), value: model.turnRunning)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(model.localized("a11y.status")))
        .accessibilityValue(Text(model.turnRunning ? model.localized("state.running") : model.sseStateLabel))
    }

    private var summaryGrid: some View {
        LazyVGrid(
            columns: [GridItem(.adaptive(minimum: 140), spacing: CtrlDesign.space("3"))],
            alignment: .leading,
            spacing: CtrlDesign.space("3")
        ) {
            summaryCell(labelKey: "nav.agent", value: model.agentNameText)
            summaryCell(labelKey: "onboarding.provider", value: model.sessionModelText)
            summaryCell(labelKey: "onboarding.workspace", value: model.sessionCwdText)
            summaryCell(labelKey: "session.uptime", value: model.sessionUptimeText)
            summaryCell(labelKey: "timeline.events", value: model.sessionEventCountText)
            summaryCell(
                labelKey: "session.turn",
                value: model.sessionTurnText,
                token: model.turnRunning ? "conn-warn" : "fg-dim"
            )
            summaryCell(labelKey: "session.memory", value: model.sessionMemoryText)
            summaryCell(labelKey: "session.id", value: model.sessionIdText)
        }
    }

    private func summaryCell(labelKey: String, value: String, token: String = "fg") -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(model.localized(labelKey))
                .font(CtrlDesign.font("micro"))
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            Text(value)
                .font(CtrlDesign.mono(12))
                .foregroundStyle(CtrlDesign.color(token, palette: palette, dark: dark))
                .lineLimit(3)
                .textSelection(.enabled)
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private var timeSummary: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
            TimelineView(.periodic(from: Date(), by: 1)) { _ in
                StatusLine(
                    label: model.localized("sessions.serverTime"),
                    value: model.serverTimeText,
                    token: "fg"
                )
            }
            StatusLine(
                label: model.localized("sessions.clockOffset"),
                value: model.clockOffsetText,
                token: "fg-dim"
            )
            StatusLine(
                label: model.localized("sessions.rtt"),
                value: model.timeRTTText,
                token: "fg-dim"
            )
            if let error = model.timeSyncError, !error.isEmpty {
                Text(error)
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("conn-warn", palette: palette, dark: dark))
            }
        }
        .padding(CtrlDesign.space("3"))
        .background(CtrlDesign.color("panel-2", palette: palette, dark: dark))
        .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous))
    }

    private var timelineHeader: some View {
        HStack(alignment: .firstTextBaseline, spacing: CtrlDesign.space("2")) {
            Text(model.localized("timeline.title"))
                .font(CtrlDesign.font("title"))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            Spacer(minLength: CtrlDesign.space("2"))
            if !model.timelineItems.isEmpty {
                Text("\(model.timelineItems.count) / \(max(model.agentEventsTotal, model.timelineItems.count))")
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .accessibilityLabel(Text(model.localized("timeline.events")))
            }
        }
        .textCase(nil)
    }

    @ViewBuilder
    private var timelineContent: some View {
        if model.isLoadingSessions && model.timelineItems.isEmpty {
            LoadingStateView(label: model.localized("timeline.loading"))
        } else if let error = model.sessionsError, model.timelineItems.isEmpty {
            ErrorBanner(message: error, retry: {
                Task { await model.refreshSessions() }
            })
        } else if model.timelineItems.isEmpty {
            ContentUnavailableView {
                Label {
                    Text(model.localized("timeline.empty"))
                } icon: {
                    Image(systemName: "list.bullet.rectangle")
                }
            } description: {
                Text(model.localized("sessions.configureServer"))
            } actions: {
                Button {
                    Task { await model.refreshSessions() }
                } label: {
                    Text(model.localized("actions.retry"))
                        .frame(minHeight: 44)
                }
                .buttonStyle(.bordered)
            }
        } else {
            if let error = model.sessionsError, !error.isEmpty {
                ErrorBanner(message: error, retry: {
                    Task { await model.refreshSessions() }
                })
            }
            if model.hasMoreOlder || model.isLoadingOlder {
                Button {
                    Task { await model.loadOlderEvents() }
                } label: {
                    HStack(spacing: CtrlDesign.space("2")) {
                        if model.isLoadingOlder {
                            ProgressView()
                                .controlSize(.small)
                                .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
                        }
                        Text(model.localized("timeline.earlier"))
                    }
                    .frame(maxWidth: .infinity, minHeight: 44)
                }
                .buttonStyle(.bordered)
                .disabled(model.isLoadingOlder)
                .accessibilityLabel(Text(model.localized("timeline.earlier")))
            }
            ForEach(model.timelineItems) { item in
                TimelineRow(item: item)
                    .listRowBackground(CtrlDesign.color("bg", palette: palette, dark: dark))
                    .listRowSeparator(.hidden)
            }
        }
    }
}

struct TimelineRow: View {
    let item: TimelineItem
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
            rowContent
        }
        .padding(CtrlDesign.space("3"))
        .background(CtrlDesign.color(backgroundToken, palette: palette, dark: dark))
        .overlay(
            RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous)
                .stroke(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous))
        .contextMenu {
            if !item.text.isEmpty {
                Button(model.localized("actions.copy")) {
                    CtrlPasteboard.copy(item.text)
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

    private var backgroundToken: String {
        switch item.kind {
        case .user, .assistant, .toolCall, .toolResult, .memoryWrite:
            return "card-bg"
        case .thinking, .error, .compaction, .system, .unknown:
            return "panel-2"
        }
    }

    @ViewBuilder
    private var rowContent: some View {
        switch item.kind {
        case .user:
            textRow(titleKey: "timeline.user", titleToken: "accent")
        case .assistant:
            textRow(titleKey: "timeline.assistant", titleToken: "fg")
        case .thinking:
            thinkingRow
        case .toolCall, .toolResult:
            toolRow
        case .error:
            errorRow
        case .compaction:
            compactionRow
        case .memoryWrite:
            memoryRow
        case .system:
            systemRow
        case .unknown:
            unknownRow
        }
    }

    private func textRow(titleKey: String, titleToken: String) -> some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
            HStack(spacing: CtrlDesign.space("2")) {
                Text(model.localized(titleKey))
                    .font(CtrlDesign.font("micro"))
                    .foregroundStyle(CtrlDesign.color(titleToken, palette: palette, dark: dark))
                Spacer(minLength: CtrlDesign.space("2"))
                Text(AppFormat.text(item.ts))
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            }
            if !item.text.isEmpty {
                Text(item.text)
                    .font(CtrlDesign.font("body"))
                    .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let detail = item.detail, !detail.isEmpty {
                Text(detail)
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text("\(model.localized(titleKey)): \(item.text)"))
    }

    private var thinkingRow: some View {
        DisclosureGroup(isExpanded: $expanded) {
            Text(item.text)
                .font(CtrlDesign.font("small"))
                .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, CtrlDesign.space("2"))
        } label: {
            HStack(spacing: CtrlDesign.space("2")) {
                Image(systemName: "brain")
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .accessibilityHidden(true)
                Text(model.localized("timeline.thinking"))
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                Spacer(minLength: CtrlDesign.space("2"))
                Text(AppFormat.text(item.ts))
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            }
            .frame(minHeight: 44)
        }
        .tint(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
        .accessibilityLabel(Text(model.localized("timeline.thinking")))
    }

    private var toolRow: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
            HStack(spacing: CtrlDesign.space("2")) {
                Image(systemName: "wrench.and.screwdriver")
                    .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                    .accessibilityHidden(true)
                Text(item.toolName ?? item.title)
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    .lineLimit(1)
                Spacer(minLength: CtrlDesign.space("2"))
                PillBadge(text: toolStatusText, token: toolStatusToken)
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel(Text("\(item.toolName ?? item.title), \(toolStatusText)"))
            HStack(spacing: CtrlDesign.space("2")) {
                if let duration = item.durationMs {
                    Text(AppFormat.durationMs(duration))
                        .font(CtrlDesign.mono(10))
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                }
                if !item.text.isEmpty {
                    Text(item.text)
                        .font(CtrlDesign.mono(10))
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                        .lineLimit(2)
                }
                Spacer(minLength: 0)
                Text(AppFormat.text(item.ts))
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            }
            if let detail = item.detail, !detail.isEmpty {
                DisclosureGroup(isExpanded: $expanded) {
                    Text(detail)
                        .font(CtrlDesign.mono(11))
                        .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.top, CtrlDesign.space("2"))
                } label: {
                    Text(model.localized(item.kind == .toolCall ? "timeline.arguments" : "timeline.toolOutput"))
                        .font(CtrlDesign.font("micro"))
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                        .frame(minHeight: 44, alignment: .leading)
                }
                .tint(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                .accessibilityLabel(Text(model.localized(item.kind == .toolCall ? "timeline.arguments" : "timeline.toolOutput")))
            }
        }
    }

    private var toolStatusText: String {
        switch item.toolStatus {
        case "ok":
            return model.localized("state.done")
        case "failed":
            return model.localized("state.failed")
        default:
            return model.localized("state.running")
        }
    }

    private var toolStatusToken: String {
        switch item.toolStatus {
        case "ok":
            return "conn-ok"
        case "failed":
            return "danger"
        default:
            return "conn-warn"
        }
    }

    private var errorRow: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
            HStack(spacing: CtrlDesign.space("2")) {
                Image(systemName: "exclamationmark.octagon.fill")
                    .foregroundStyle(CtrlDesign.color("danger", palette: palette, dark: dark))
                    .accessibilityHidden(true)
                Text(model.localized("errors.title"))
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("danger", palette: palette, dark: dark))
                Spacer(minLength: CtrlDesign.space("2"))
                Text(AppFormat.text(item.ts))
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            }
            if !item.text.isEmpty {
                Text(item.text)
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let detail = item.detail, !detail.isEmpty {
                Text(detail)
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text("\(model.localized("errors.title")): \(item.text)"))
    }

    private var compactionRow: some View {
        DisclosureGroup(isExpanded: $expanded) {
            VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
                if !item.text.isEmpty {
                    Text(item.text)
                        .font(CtrlDesign.font("small"))
                        .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if let detail = item.detail, !detail.isEmpty {
                    Text(detail)
                        .font(CtrlDesign.mono(10))
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                }
            }
            .padding(.top, CtrlDesign.space("2"))
        } label: {
            HStack(spacing: CtrlDesign.space("2")) {
                Image(systemName: "arrow.triangle.merge")
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .accessibilityHidden(true)
                Text(model.localized("timeline.compaction"))
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                Spacer(minLength: CtrlDesign.space("2"))
                Text(AppFormat.text(item.ts))
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            }
            .frame(minHeight: 44)
        }
        .tint(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
        .accessibilityLabel(Text(model.localized("timeline.compaction")))
    }

    private var memoryRow: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
            HStack(spacing: CtrlDesign.space("2")) {
                Image(systemName: "brain.head.profile")
                    .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                    .accessibilityHidden(true)
                Text(model.localized("timeline.memoryWrite"))
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                Spacer(minLength: CtrlDesign.space("2"))
                Text(AppFormat.text(item.ts))
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            }
            if !item.text.isEmpty {
                Text(item.text)
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let detail = item.detail, !detail.isEmpty {
                Text(detail)
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text("\(model.localized("timeline.memoryWrite")): \(item.text)"))
    }

    private var systemRow: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
            HStack(spacing: CtrlDesign.space("2")) {
                Text(model.localized("timeline.system"))
                    .font(CtrlDesign.font("micro"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                Spacer(minLength: CtrlDesign.space("2"))
                Text(AppFormat.text(item.ts))
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            }
            Text(item.title)
                .font(CtrlDesign.font("small"))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            if !item.text.isEmpty {
                Text(item.text)
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let detail = item.detail, !detail.isEmpty {
                Text(detail)
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(item.title))
    }

    private var unknownRow: some View {
        DisclosureGroup(isExpanded: $expanded) {
            VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
                if !item.text.isEmpty {
                    Text(item.text)
                        .font(CtrlDesign.mono(11))
                        .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if let detail = item.detail, !detail.isEmpty {
                    Text(detail)
                        .font(CtrlDesign.mono(10))
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                }
            }
            .padding(.top, CtrlDesign.space("2"))
        } label: {
            HStack(spacing: CtrlDesign.space("2")) {
                Image(systemName: "questionmark.circle")
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .accessibilityHidden(true)
                Text(item.title.isEmpty ? model.localized("state.unknown") : item.title)
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                Spacer(minLength: CtrlDesign.space("2"))
                Text(AppFormat.text(item.ts))
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            }
            .frame(minHeight: 44)
        }
        .tint(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
        .accessibilityLabel(Text(item.title.isEmpty ? model.localized("state.unknown") : item.title))
    }
}
#else
struct SessionsViewPlaceholder {}
#endif

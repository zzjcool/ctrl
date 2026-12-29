#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

enum FocusDetailTab: Hashable {
    case overview
    case stages
    case checks
    case delivery
    case evidence
}

struct FocusDetailView: View {
    let focusID: String
    let initialTab: FocusDetailTab
    @State private var currentTab: FocusDetailTab
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    init(focusID: String, initialTab: FocusDetailTab = .overview) {
        self.focusID = focusID
        self.initialTab = initialTab
        self._currentTab = State(initialValue: initialTab)
    }

    var body: some View {
        Group {
            if let item = model.focusDetailItem, item.id == focusID {
                content(item: item, events: model.focusEvents)
            } else if model.isLoadingFocusDetail {
                skeletonView
            } else {
                errorState
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(CtrlDesign.color("bg", palette: palette, dark: dark))
        .navigationTitle(model.localized("focus.detail"))
        .ctrlDetailNavigationBar(palette: palette, dark: dark)
        .toolbar {
            ToolbarItem(placement: .ctrlTrailing) {
                CtrlIconButton(
                    systemName: "arrow.clockwise",
                    accessibilityLabel: model.localized("accessibility.refreshButton"),
                    action: {
                        Task { await model.loadFocusDetail(id: focusID) }
                    }
                )
                .disabled(model.isLoadingFocusDetail)
            }
        }
        .task(id: focusID) {
            await model.loadFocusDetail(id: focusID)
        }
    }

    private var errorState: some View {
        ScrollView {
            CtrlEmptyState(
                systemImage: "exclamationmark.triangle",
                title: model.localized("errors.title"),
                message: model.focusDetailError ?? model.localized("errors.generic"),
                actionTitle: model.localized("actions.retry"),
                action: {
                    Task { await model.loadFocusDetail(id: focusID) }
                }
            )
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(maxWidth: CtrlDesign.contentMax, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .center)
            .padding(.horizontal, CtrlDesign.pagePadding)
            .padding(.vertical, CtrlDesign.s4)
        }
        .background(CtrlDesign.color("bg", palette: palette, dark: dark))
    }

    private var skeletonView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CtrlDesign.s4) {
                CtrlSkeletonBlock(height: 22, width: 220)
                HStack(spacing: CtrlDesign.s2) {
                    CtrlSkeletonBlock(height: 24, width: 88)
                    CtrlSkeletonBlock(height: 24, width: 64)
                }
                CtrlSkeletonBlock(height: 12, width: 260)
                CtrlSkeletonBlock(height: 12)
                CtrlSkeletonBlock(height: 38)
                CtrlSkeletonCard()
                CtrlSkeletonBlock(height: 12, width: 160)
                CtrlSkeletonBlock(height: 12)
                CtrlSkeletonBlock(height: 12, width: 240)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(maxWidth: CtrlDesign.contentMax, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .center)
            .padding(.horizontal, CtrlDesign.pagePadding)
            .padding(.vertical, CtrlDesign.s4)
        }
        .background(CtrlDesign.color("bg", palette: palette, dark: dark))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(model.localized("focus.loading")))
    }

    private func content(item: FocusItem, events: FocusEventsResponse?) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CtrlDesign.s4) {
                if let error = model.focusDetailError, !error.isEmpty {
                    ErrorBanner(message: error, retry: {
                        Task { await model.loadFocusDetail(id: focusID) }
                    })
                }
                header(item: item, events: events)
                CtrlTabs(items: tabItems, selection: $currentTab)
                tabContent(item: item, events: events)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(maxWidth: CtrlDesign.contentMax, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .center)
            .padding(.horizontal, CtrlDesign.pagePadding)
            .padding(.vertical, CtrlDesign.s4)
        }
        .background(CtrlDesign.color("bg", palette: palette, dark: dark))
        .refreshable {
            await model.loadFocusDetail(id: focusID)
        }
    }

    private var tabItems: [CtrlTabItem<FocusDetailTab>] {
        [
            CtrlTabItem(value: .overview, label: model.localized("focus.detailOverview")),
            CtrlTabItem(value: .stages, label: model.localized("focus.stages")),
            CtrlTabItem(value: .checks, label: model.localized("focus.checks")),
            CtrlTabItem(value: .delivery, label: model.localized("focus.detailDelivery")),
            CtrlTabItem(value: .evidence, label: model.localized("focus.evidence"))
        ]
    }

    private func header(item: FocusItem, events: FocusEventsResponse?) -> some View {
        let state = events?.state ?? item.state
        let stateKey = AppFormat.stateKey(state)
        let running = stateKey == "state.running"
        let role = resolvedRole(item: item, events: events)
        let machine = resolvedMachine(item: item, events: events)
        let modelName = trimmed(events?.model)
        return VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            Text(resolvedTitle(item: item, events: events))
                .ctrlFont(.title)
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            HStack(spacing: CtrlDesign.s2) {
                CtrlStatusBadge(
                    label: model.localized(stateKey),
                    token: AppFormat.stateToken(state),
                    pulsing: running
                )
                if let role {
                    Text(role)
                        .ctrlFont(.microMedium)
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .lineLimit(1)
                        .padding(.horizontal, CtrlDesign.s2)
                        .padding(.vertical, CtrlDesign.s1)
                        .background(CtrlDesign.color("surface-soft", palette: palette, dark: dark))
                        .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.rXS, style: .continuous))
                        .accessibilityLabel(Text(role))
                }
                Spacer(minLength: 0)
            }
            HStack(spacing: CtrlDesign.s2) {
                if let machine {
                    HStack(spacing: CtrlDesign.s1) {
                        Image(systemName: "desktopcomputer")
                            .ctrlSymbol()
                            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                            .accessibilityHidden(true)
                        Text(machine)
                            .ctrlFont(.micro)
                            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                            .lineLimit(1)
                    }
                }
                if let modelName {
                    Text(modelName)
                        .ctrlFont(.monoSmall)
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                        .lineLimit(1)
                }
                Spacer(minLength: CtrlDesign.s2)
                Text(AppFormat.relativeTime(item.updatedAt, language: model.effectiveLanguage))
                    .ctrlFont(.monoSmall)
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .lineLimit(1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func tabContent(item: FocusItem, events: FocusEventsResponse?) -> some View {
        switch currentTab {
        case .overview:
            overviewTab(item: item, events: events)
        case .stages:
            stagesTab(item: item, events: events)
        case .checks:
            checksTab(events: events)
        case .delivery:
            deliveryTab(events: events)
        case .evidence:
            evidenceSection(events: events)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func overviewTab(item: FocusItem, events: FocusEventsResponse?) -> some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s4) {
            goalSection(item: item, events: events)
            messagesSection(events: events)
            usageSection(item: item, events: events)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func hasStages(item: FocusItem, events: FocusEventsResponse?) -> Bool {
        let stages = events?.stages ?? item.stages ?? []
        if !stages.isEmpty {
            return true
        }
        if trimmed(events?.stageCurrent ?? item.stageCurrent) != nil {
            return true
        }
        return trimmed(events?.stageSummary ?? item.stageSummary) != nil
    }

    private func stagesTab(item: FocusItem, events: FocusEventsResponse?) -> some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s4) {
            if hasStages(item: item, events: events) {
                stagesSection(item: item, events: events)
            } else {
                emptyTabText("focus.noStages")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func checksTab(events: FocusEventsResponse?) -> some View {
        let checks = events?.checks ?? []
        return VStack(alignment: .leading, spacing: CtrlDesign.s4) {
            if checks.isEmpty {
                emptyTabText("focus.noChecks")
            } else {
                checksSection(events: events)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func emptyTabText(_ key: String) -> some View {
        Text(model.localized(key))
            .ctrlFont(.micro)
            .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, CtrlDesign.s3)
    }

    @ViewBuilder
    private func stagesSection(item: FocusItem, events: FocusEventsResponse?) -> some View {
        let stages = events?.stages ?? item.stages ?? []
        let current = events?.stageCurrent ?? item.stageCurrent
        let summary = events?.stageSummary ?? item.stageSummary
        let currentTrimmed = trimmed(current)
        let summaryTrimmed = trimmed(summary)
        let displayedStages = stages.isEmpty ? (currentTrimmed.map { [$0] } ?? []) : stages
        let currentIndex = currentTrimmed.flatMap { target in
            displayedStages.firstIndex {
                $0.trimmingCharacters(in: .whitespacesAndNewlines) == target
            }
        }
        let completedCount = currentIndex.map { $0 + 1 } ?? 0
        let progress = displayedStages.isEmpty ? 0 : Double(completedCount) / Double(displayedStages.count)

        if !displayedStages.isEmpty || summaryTrimmed != nil {
            VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                CtrlSectionHeader(title: model.localized("focus.stages"))
                if !displayedStages.isEmpty {
                    HStack(spacing: CtrlDesign.s2) {
                        GeometryReader { proxy in
                            ZStack(alignment: .leading) {
                                RoundedRectangle(cornerRadius: 2, style: .continuous)
                                    .fill(CtrlDesign.color("surface-soft", palette: palette, dark: dark))
                                RoundedRectangle(cornerRadius: 2, style: .continuous)
                                    .fill(CtrlDesign.color("accent", palette: palette, dark: dark))
                                    .frame(width: proxy.size.width * CGFloat(min(max(progress, 0), 1)))
                            }
                        }
                        .frame(height: 4)
                        Text("\(completedCount) / \(displayedStages.count)")
                            .ctrlFont(.monoSmall)
                            .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                            .monospacedDigit()
                    }
                }
                if let summaryTrimmed {
                    Text(summaryTrimmed)
                        .ctrlFont(.small)
                        .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if !displayedStages.isEmpty {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(displayedStages.enumerated()), id: \.offset) { index, stage in
                            let isCurrent = currentTrimmed != nil && stage.trimmingCharacters(in: .whitespacesAndNewlines) == currentTrimmed
                            HStack(spacing: CtrlDesign.s2) {
                                CtrlStatusDot(token: isCurrent ? "accent" : "fg-faint", size: 8)
                                Text(stage)
                                    .ctrlFont(isCurrent ? .smallSemibold : .small)
                                    .foregroundStyle(
                                        CtrlDesign.color(
                                            isCurrent ? "fg" : "fg-dim",
                                            palette: palette,
                                            dark: dark
                                        )
                                    )
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .frame(minHeight: 32)
                            .accessibilityElement(children: .combine)
                            .accessibilityLabel(
                                Text(isCurrent ? "\(stage), \(model.localized("state.active"))" : stage)
                            )
                            if index < displayedStages.count - 1 {
                                CtrlHairline()
                            }
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func goalSection(item: FocusItem, events: FocusEventsResponse?) -> some View {
        let goal = events?.goal ?? ""
        if trimmed(goal) != nil {
            VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                CtrlSectionHeader(title: model.localized("focus.goal"))
                CtrlMarkdownView(goal)
            }
        } else if trimmed(item.text) != nil {
            VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                CtrlSectionHeader(title: model.localized("focus.body"))
                CtrlMarkdownView(item.text)
            }
        }
    }

    @ViewBuilder
    private func checksSection(events: FocusEventsResponse?) -> some View {
        let checks = events?.checks ?? []
        if !checks.isEmpty {
            VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                CtrlSectionHeader(title: model.localized("focus.checks"), count: String(checks.count))
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(checks.enumerated()), id: \.offset) { index, check in
                        checkRow(check)
                        if index < checks.count - 1 {
                            CtrlHairline()
                        }
                    }
                }
            }
        }
    }

    private func checkRow(_ check: FocusCheck) -> some View {
        let kind = trimmed(check.kind)?.lowercased() ?? ""
        let primary = trimmed(check.label) ?? trimmed(check.kind) ?? AppFormat.dash
        let detail = checkDetail(check)
        return HStack(alignment: .top, spacing: CtrlDesign.s2) {
            Image(systemName: checkIcon(kind))
                .ctrlSymbol()
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                .frame(width: 18, alignment: .leading)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(primary)
                    .ctrlFont(.smallMedium)
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    .fixedSize(horizontal: false, vertical: true)
                if let detail {
                    Text(detail)
                        .ctrlFont(.monoSmall)
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .lineLimit(2)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, CtrlDesign.s2)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(detail.map { "\(primary), \($0)" } ?? primary))
    }

    private func checkIcon(_ kind: String) -> String {
        switch kind {
        case "command":
            return "terminal"
        case "file":
            return "doc.text"
        case "url":
            return "link"
        case "git":
            return "arrow.triangle.branch"
        case "deploy":
            return "shippingbox"
        default:
            return "checkmark.circle"
        }
    }

    private func checkDetail(_ check: FocusCheck) -> String? {
        if let run = trimmed(check.run) {
            return run
        }
        if let path = trimmed(check.path) {
            return path
        }
        if let url = trimmed(check.url) {
            return url
        }
        if let sha = trimmed(check.sha) {
            return sha
        }
        return nil
    }

    @ViewBuilder
    private func usageSection(item: FocusItem, events: FocusEventsResponse?) -> some View {
        let usage = item.usage ?? events?.usage
        let metrics = usageMetrics(usage)
        if !metrics.isEmpty {
            VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                CtrlSectionHeader(title: model.localized("focus.usage"))
                LazyVGrid(
                    columns: [GridItem(.adaptive(minimum: 140), spacing: CtrlDesign.s3)],
                    alignment: .leading,
                    spacing: CtrlDesign.s2
                ) {
                    ForEach(metrics) { metric in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(metric.label)
                                .ctrlFont(.micro)
                                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                                .lineLimit(1)
                            Text(metric.value)
                                .ctrlFont(.monoMedium)
                                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                                .monospacedDigit()
                        }
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .accessibilityElement(children: .combine)
                        .accessibilityLabel(Text("\(metric.label), \(metric.value)"))
                    }
                }
            }
        }
    }

    private func usageMetrics(_ usage: JSONValue?) -> [UsageMetric] {
        guard let usage else { return [] }
        var result: [UsageMetric] = []
        let leadingCountFields = [
            "calls",
            "totalTokens",
            "promptTokens",
            "completionTokens",
            "cachedTokens",
            "steps"
        ]
        for key in leadingCountFields {
            if let value = AppFormat.integer(usage[key]) {
                result.append(
                    UsageMetric(
                        id: key,
                        label: model.localized("focus.usage.\(key)"),
                        value: String(value)
                    )
                )
            }
        }
        if let rate = usage["cacheRate"]?.numberValue, rate.isFinite {
            let percent = rate <= 1 ? rate * 100 : rate
            result.append(
                UsageMetric(
                    id: "cacheRate",
                    label: model.localized("focus.usage.cacheRate"),
                    value: String(format: "%.0f%%", percent)
                )
            )
        }
        let durationFields = ["durationMs", "avgMs", "ttftMs"]
        for key in durationFields {
            if let value = usage[key]?.numberValue {
                result.append(
                    UsageMetric(
                        id: key,
                        label: model.localized("focus.usage.\(key)"),
                        value: AppFormat.durationMs(value)
                    )
                )
            }
        }
        let trailingCountFields = ["okCalls", "errorCalls"]
        for key in trailingCountFields {
            if let value = AppFormat.integer(usage[key]) {
                result.append(
                    UsageMetric(
                        id: key,
                        label: model.localized("focus.usage.\(key)"),
                        value: String(value)
                    )
                )
            }
        }
        return result
    }

    private func deliveryTab(events: FocusEventsResponse?) -> some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s4) {
            deliverableSection(events: events)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func deliverableSection(events: FocusEventsResponse?) -> some View {
        let deliverable = events?.deliverable ?? ""
        let hasDeliverable = trimmed(deliverable) != nil
        return VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            HStack(alignment: .center, spacing: CtrlDesign.s2) {
                Text(model.localized("focus.deliverable"))
                    .ctrlFont(.microMedium)
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                Spacer(minLength: CtrlDesign.s2)
                if hasDeliverable {
                    Button {
                        CtrlPasteboard.copy(deliverable)
                    } label: {
                        Text(model.localized("actions.copy"))
                    }
                    .buttonStyle(CtrlTextButtonStyle(palette: palette, dark: dark))
                    .accessibilityLabel(Text(model.localized("actions.copy")))
                }
            }
            if hasDeliverable {
                CtrlMarkdownView(deliverable)
            } else {
                Text(model.localized("focus.noDeliverable"))
                    .ctrlFont(.micro)
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            }
        }
    }

    @ViewBuilder
    private func evidenceSection(events: FocusEventsResponse?) -> some View {
        let evidence = events?.evidence ?? []
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            CtrlSectionHeader(title: model.localized("focus.evidence"), count: String(evidence.count))
            if evidence.isEmpty {
                Text(model.localized("focus.noEvidence"))
                    .ctrlFont(.micro)
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(evidence.enumerated()), id: \.offset) { index, entry in
                        CtrlMarkdownView(entry)
                        if index < evidence.count - 1 {
                            CtrlHairline()
                                .padding(.vertical, CtrlDesign.s2)
                        }
                    }
                }
            }
        }
    }

    private func messagesSection(events: FocusEventsResponse?) -> some View {
        let messages = events?.messages ?? []
        return VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            CtrlSectionHeader(
                title: model.localized("focus.detailMessages"),
                count: String(messages.count)
            )
            if messages.isEmpty {
                emptyTabText("focus.noMessages")
            } else {
                VStack(alignment: .leading, spacing: CtrlDesign.s3) {
                    ForEach(Array(messages.enumerated()), id: \.offset) { _, message in
                        FocusMessageRow(message: message)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func resolvedTitle(item: FocusItem, events: FocusEventsResponse?) -> String {
        if let title = trimmed(events?.title) {
            return title
        }
        return AppFormat.focusTitle(item)
    }

    private func resolvedRole(item: FocusItem, events: FocusEventsResponse?) -> String? {
        if let name = trimmed(events?.roleName) {
            return name
        }
        return AppFormat.roleLabel(item)
    }

    private func resolvedMachine(item: FocusItem, events: FocusEventsResponse?) -> String? {
        let localLabel = model.localized("focus.localMachine")
        if let name = trimmed(events?.machineName) {
            return name
        }
        if let id = trimmed(events?.machineId) {
            return id == "local" ? localLabel : id
        }
        return AppFormat.machineLabel(item, localLabel: localLabel)
    }

    private func trimmed(_ value: String?) -> String? {
        guard let value else { return nil }
        let result = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return result.isEmpty ? nil : result
    }
}

struct UsageMetric: Identifiable, Hashable, Sendable {
    let id: String
    let label: String
    let value: String
}

struct FocusMessageRow: View {
    let message: FocusMessage
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        let sender = senderInfo
        CtrlCard(fill: "card-bg", padding: 12) {
            VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                HStack(alignment: .firstTextBaseline, spacing: CtrlDesign.s2) {
                    Text(sender.label)
                        .ctrlFont(.microMedium)
                        .foregroundStyle(
                            CtrlDesign.color(
                                sender.isHuman ? "accent" : "fg-dim",
                                palette: palette,
                                dark: dark
                            )
                        )
                        .lineLimit(1)
                    if let mode = modeText {
                        Text(mode)
                            .ctrlFont(.micro)
                            .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                            .lineLimit(1)
                    }
                    Spacer(minLength: CtrlDesign.s2)
                    Text(AppFormat.shortClock(message.createdAt))
                        .ctrlFont(.monoSmall)
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                        .lineLimit(1)
                }
                CtrlMarkdownView(AppFormat.text(message.text))
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text("\(sender.label): \(AppFormat.text(message.text))"))
    }

    private var senderInfo: (label: String, isHuman: Bool) {
        let raw = message.sender?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let normalized = raw.lowercased()
        if normalized == "human" {
            return (model.localized("timeline.user"), true)
        }
        if normalized == "main" {
            return ("Main", false)
        }
        if raw.isEmpty {
            return (AppFormat.dash, false)
        }
        let capitalized = String(raw.prefix(1)).uppercased() + String(raw.dropFirst())
        return (capitalized, false)
    }

    private var modeText: String? {
        guard let raw = message.mode?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        if raw.lowercased() == "normal" {
            return nil
        }
        return raw
    }
}
#else
struct FocusDetailPlaceholder {}
#endif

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
        .background(CtrlDesign.page(palette: palette, dark: dark).ignoresSafeArea())
        .navigationTitle(model.localized("focus.detail"))
        .ctrlDetailNavigationBar(palette: palette, dark: dark)
        .toolbar {
            ToolbarItem(placement: .ctrlTrailing) {
                Button {
                    Task { await model.loadFocusDetail(id: focusID) }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .accessibilityLabel(Text(model.localized("accessibility.refreshButton")))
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
                token: "danger",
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
        .background(CtrlDesign.page(palette: palette, dark: dark))
        .ctrlScrollEdgeEffect()
    }

    private var skeletonView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CtrlDesign.s4) {
                CtrlCard(padding: CtrlDesign.s4, radius: CtrlDesign.rMD) {
                    VStack(alignment: .leading, spacing: CtrlDesign.s3) {
                        HStack(spacing: CtrlDesign.s3) {
                            CtrlSkeletonBlock(height: 44, width: 44, radius: CtrlDesign.rSM)
                            VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                                CtrlSkeletonBlock(height: 22, width: 240)
                                CtrlSkeletonBlock(height: 24, width: 150)
                            }
                        }
                        CtrlSkeletonBlock(height: 10, width: 280)
                    }
                }
                CtrlSkeletonBlock(height: 44)
                CtrlSkeletonCard()
                CtrlSkeletonBlock(height: 10, width: 160)
                CtrlSkeletonBlock(height: 10)
                CtrlSkeletonBlock(height: 10, width: 240)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(maxWidth: CtrlDesign.contentMax, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .center)
            .padding(.horizontal, CtrlDesign.pagePadding)
            .padding(.vertical, CtrlDesign.s4)
        }
        .background(CtrlDesign.page(palette: palette, dark: dark))
        .ctrlScrollEdgeEffect()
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
            .padding(.top, CtrlDesign.s4)
            .padding(.bottom, CtrlDesign.s8)
        }
        .background(CtrlDesign.page(palette: palette, dark: dark))
        .refreshable {
            await model.loadFocusDetail(id: focusID)
        }
        .ctrlScrollEdgeEffect()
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

    private func stateIcon(_ state: String) -> String {
        switch state.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "active", "running", "doing", "in_progress", "in-progress":
            return "bolt.fill"
        case "blocked", "blocked_user", "waiting_human", "waiting-human", "ask_user", "waiting", "review":
            return "hand.raised.fill"
        case "done", "completed", "closed":
            return "checkmark"
        default:
            return "circle"
        }
    }

    private func header(item: FocusItem, events: FocusEventsResponse?) -> some View {
        let state = events?.state ?? item.state
        let stateKey = AppFormat.stateKey(state)
        let running = stateKey == "state.running"
        let role = resolvedRole(item: item, events: events)
        let machine = resolvedMachine(item: item, events: events)
        let modelName = trimmed(events?.model)
        let title = resolvedTitle(item: item, events: events)
        let stageSummary = trimmed(events?.stageSummary ?? item.stageSummary)
        return CtrlCard(padding: CtrlDesign.s4, radius: CtrlDesign.rMD) {
            VStack(alignment: .leading, spacing: CtrlDesign.s3) {
                HStack(alignment: .top, spacing: CtrlDesign.s3) {
                    CtrlIconTile(systemName: stateIcon(state), token: AppFormat.stateToken(state), size: 44)
                    VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                        ViewThatFits(in: .horizontal) {
                            HStack(alignment: .center, spacing: CtrlDesign.s2) {
                                CtrlStatusBadge(
                                    label: model.localized(stateKey),
                                    token: AppFormat.stateToken(state),
                                    pulsing: running
                                )
                                if let role {
                                    CtrlTag(text: role, token: "fg-dim", systemImage: "person.fill")
                                }
                                Spacer(minLength: 0)
                            }
                            VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                                CtrlStatusBadge(
                                    label: model.localized(stateKey),
                                    token: AppFormat.stateToken(state),
                                    pulsing: running
                                )
                                if let role {
                                    CtrlTag(text: role, token: "fg-dim", systemImage: "person.fill")
                                }
                            }
                        }
                        Text(title)
                            .font(.title2.weight(.semibold))
                            .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    copyIDButton
                }
                metadataRow(item: item, machine: machine, modelName: modelName, stageSummary: stageSummary)
            }
        }
        .contextMenu {
            Button(model.localized("actions.copyTitle")) {
                CtrlPasteboard.copy(title)
            }
            Button(model.localized("actions.copyID")) {
                CtrlPasteboard.copy(focusID)
            }
        }
    }

    private var copyIDButton: some View {
        Button {
            CtrlPasteboard.copy(focusID)
        } label: {
            Image(systemName: "doc.on.doc")
        }
        .ctrlNativeGlassButton(.standard)
        .controlSize(.small)
        .accessibilityLabel(Text(model.localized("actions.copyID")))
    }

    private func metadataRow(
        item: FocusItem,
        machine: String?,
        modelName: String?,
        stageSummary: String?
    ) -> some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .center, spacing: CtrlDesign.s3) {
                    machineMeta(machine)
                    modelMeta(modelName)
                    Spacer(minLength: CtrlDesign.s2)
                    relativeMeta(item)
                }
                VStack(alignment: .leading, spacing: CtrlDesign.s1) {
                    machineMeta(machine)
                    modelMeta(modelName)
                    relativeMeta(item)
                }
            }
            if let stageSummary {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Image(systemName: "list.bullet.rectangle")
                        .ctrlSymbol(size: 11, weight: .medium)
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                        .accessibilityHidden(true)
                    Text(stageSummary)
                        .ctrlFont(.small)
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }

    @ViewBuilder
    private func machineMeta(_ machine: String?) -> some View {
        if let machine {
            HStack(spacing: 4) {
                Image(systemName: "desktopcomputer")
                    .font(.system(size: 11, weight: .medium))
                    .accessibilityHidden(true)
                Text(machine)
                    .ctrlFont(.micro)
                    .lineLimit(1)
            }
            .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
        }
    }

    @ViewBuilder
    private func modelMeta(_ modelName: String?) -> some View {
        if let modelName {
            HStack(spacing: 4) {
                Image(systemName: "cpu")
                    .font(.system(size: 11, weight: .medium))
                    .accessibilityHidden(true)
                Text(modelName)
                    .ctrlFont(.monoMeta)
                    .monospacedDigit()
                    .lineLimit(1)
            }
            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
        }
    }

    private func relativeMeta(_ item: FocusItem) -> some View {
        HStack(spacing: 4) {
            Image(systemName: "clock")
                .font(.system(size: 11, weight: .medium))
                .accessibilityHidden(true)
            Text(AppFormat.relativeTime(item.updatedAt, language: model.effectiveLanguage))
                .ctrlFont(.monoMeta)
                .monospacedDigit()
                .lineLimit(1)
        }
        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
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
        VStack(alignment: .leading, spacing: CtrlDesign.s5) {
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
                emptyStateCard(systemImage: "list.number", key: "focus.noStages")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func checksTab(events: FocusEventsResponse?) -> some View {
        let checks = events?.checks ?? []
        return VStack(alignment: .leading, spacing: CtrlDesign.s4) {
            if checks.isEmpty {
                emptyStateCard(systemImage: "checkmark.seal", key: "focus.noChecks")
            } else {
                checksSection(events: events)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func emptyStateCard(systemImage: String, key: String) -> some View {
        CtrlCard(padding: CtrlDesign.s5, radius: CtrlDesign.rMD) {
            VStack(spacing: CtrlDesign.s2) {
                Image(systemName: systemImage)
                    .ctrlSymbol(size: 24, weight: .medium)
                    .symbolRenderingMode(.hierarchical)
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .accessibilityHidden(true)
                Text(model.localized(key))
                    .ctrlFont(.small)
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            }
            .frame(maxWidth: .infinity)
        }
    }

    @ViewBuilder
    private func sectionPanel<Content: View>(
        title: String,
        count: String? = nil,
        @ViewBuilder content: @escaping () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            CtrlSectionHeader(title: title, count: count)
            CtrlCard(padding: CtrlDesign.s4, radius: CtrlDesign.rMD) {
                content()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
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
        let clamped = min(max(progress, 0), 1)

        sectionPanel(title: model.localized("focus.stages")) {
            VStack(alignment: .leading, spacing: CtrlDesign.s3) {
                if !displayedStages.isEmpty {
                    HStack(alignment: .firstTextBaseline, spacing: CtrlDesign.s2) {
                        Text("\(completedCount) / \(displayedStages.count)")
                            .ctrlFont(.smallSemibold)
                            .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                            .monospacedDigit()
                        Spacer(minLength: CtrlDesign.s2)
                        Text("\(Int((clamped * 100).rounded()))%")
                            .ctrlFont(.monoMedium)
                            .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                            .monospacedDigit()
                    }
                    ProgressView(value: clamped)
                        .progressViewStyle(.linear)
                        .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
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
                            let isDone = currentIndex.map { index < $0 } ?? false
                            HStack(spacing: CtrlDesign.s3) {
                                stageMarker(index: index, isCurrent: isCurrent, isDone: isDone)
                                Text(stage)
                                    .ctrlFont(isCurrent ? .smallSemibold : .small)
                                    .foregroundStyle(
                                        CtrlDesign.color(
                                            isCurrent ? "accent" : (isDone ? "fg-dim" : "fg-muted"),
                                            palette: palette,
                                            dark: dark
                                        )
                                    )
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .frame(minHeight: 40)
                            .accessibilityElement(children: .combine)
                            .accessibilityLabel(
                                Text(isCurrent ? "\(stage), \(model.localized("state.active"))" : stage)
                            )
                            if index < displayedStages.count - 1 {
                                CtrlHairline()
                                    .padding(.leading, 36)
                            }
                        }
                    }
                    .padding(.top, CtrlDesign.s1)
                }
            }
        }
    }

    private func stageMarker(index: Int, isCurrent: Bool, isDone: Bool) -> some View {
        ZStack {
            if isDone {
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 22, weight: .semibold))
                    .foregroundStyle(CtrlDesign.color("conn-ok", palette: palette, dark: dark))
            } else if isCurrent {
                Circle()
                    .fill(CtrlDesign.color("accent", palette: palette, dark: dark))
                Text("\(index + 1)")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(CtrlDesign.color("on-accent", palette: palette, dark: dark))
                    .monospacedDigit()
            } else {
                Circle()
                    .strokeBorder(CtrlDesign.color("line-strong", palette: palette, dark: dark), lineWidth: 1)
                Text("\(index + 1)")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .monospacedDigit()
            }
        }
        .frame(width: 24, height: 24)
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private func goalSection(item: FocusItem, events: FocusEventsResponse?) -> some View {
        let goal = events?.goal ?? ""
        if trimmed(goal) != nil {
            sectionPanel(title: model.localized("focus.goal")) {
                CtrlMarkdownView(goal)
            }
        } else if trimmed(item.text) != nil {
            sectionPanel(title: model.localized("focus.body")) {
                CtrlMarkdownView(item.text)
            }
        }
    }

    @ViewBuilder
    private func checksSection(events: FocusEventsResponse?) -> some View {
        let checks = events?.checks ?? []
        if !checks.isEmpty {
            sectionPanel(title: model.localized("focus.checks"), count: String(checks.count)) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(checks.enumerated()), id: \.offset) { index, check in
                        checkRow(check)
                        if index < checks.count - 1 {
                            CtrlHairline()
                                .padding(.leading, 36)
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
        return HStack(alignment: .top, spacing: CtrlDesign.s3) {
            Image(systemName: checkIcon(kind))
                .ctrlSymbol(size: 16, weight: .semibold)
                .symbolRenderingMode(.hierarchical)
                .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                .frame(width: 24, height: 24)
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
                CtrlCard(padding: CtrlDesign.s4, radius: CtrlDesign.rMD) {
                    LazyVGrid(
                        columns: [GridItem(.adaptive(minimum: 128), spacing: CtrlDesign.s3)],
                        alignment: .leading,
                        spacing: CtrlDesign.s3
                    ) {
                        ForEach(metrics) { metric in
                            VStack(alignment: .leading, spacing: 4) {
                                Text(metric.label)
                                    .ctrlFont(.micro)
                                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                                    .lineLimit(1)
                                Text(metric.value)
                                    .font(.system(.title3, design: .monospaced, weight: .semibold))
                                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                                    .monospacedDigit()
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.7)
                            }
                            .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
                            .accessibilityElement(children: .combine)
                            .accessibilityLabel(Text("\(metric.label), \(metric.value)"))
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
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
                CtrlSectionHeader(title: model.localized("focus.deliverable"))
                Spacer(minLength: CtrlDesign.s2)
                if hasDeliverable {
                    Button {
                        CtrlPasteboard.copy(deliverable)
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "doc.on.doc")
                                .ctrlSymbol(size: CtrlDesign.iconTiny, weight: .medium)
                            Text(model.localized("actions.copy"))
                                .ctrlFont(.tinyMedium)
                        }
                    }
                    .ctrlNativeGlassButton(.standard)
                    .controlSize(.small)
                    .accessibilityLabel(Text(model.localized("actions.copy")))
                }
            }
            CtrlCard(padding: CtrlDesign.s4, radius: CtrlDesign.rMD) {
                if hasDeliverable {
                    CtrlMarkdownView(deliverable)
                } else {
                    Text(model.localized("focus.noDeliverable"))
                        .ctrlFont(.small)
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                }
            }
        }
    }

    @ViewBuilder
    private func evidenceSection(events: FocusEventsResponse?) -> some View {
        let evidence = events?.evidence ?? []
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            CtrlSectionHeader(title: model.localized("focus.evidence"), count: String(evidence.count))
            if evidence.isEmpty {
                emptyStateCard(systemImage: "doc.text.magnifyingglass", key: "focus.noEvidence")
            } else {
                CtrlCard(padding: CtrlDesign.s4, radius: CtrlDesign.rMD) {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(evidence.enumerated()), id: \.offset) { index, entry in
                            HStack(alignment: .top, spacing: CtrlDesign.s3) {
                                Text(String(format: "%02d", index + 1))
                                    .ctrlFont(.monoMeta)
                                    .monospacedDigit()
                                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                                    .frame(width: 20, alignment: .leading)
                                    .padding(.top, 3)
                                CtrlMarkdownView(entry)
                            }
                            if index < evidence.count - 1 {
                                CtrlHairline()
                                    .padding(.vertical, CtrlDesign.s3)
                            }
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
                emptyStateCard(systemImage: "bubble.left.and.bubble.right", key: "focus.noMessages")
            } else {
                CtrlCard(padding: CtrlDesign.s4, radius: CtrlDesign.rMD) {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(messages.enumerated()), id: \.offset) { index, message in
                            FocusMessageRow(message: message)
                            if index < messages.count - 1 {
                                CtrlHairline()
                                    .padding(.vertical, CtrlDesign.s3)
                            }
                        }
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
        HStack(alignment: .top, spacing: CtrlDesign.s3) {
            CtrlIconTile(
                systemName: sender.isHuman ? "person.fill" : "sparkles",
                token: sender.isHuman ? "accent" : "fg-muted",
                size: 28
            )
            VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                HStack(alignment: .center, spacing: CtrlDesign.s2) {
                    Text(sender.label)
                        .ctrlFont(.smallSemibold)
                        .foregroundStyle(
                            CtrlDesign.color(sender.isHuman ? "accent" : "fg", palette: palette, dark: dark)
                        )
                        .lineLimit(1)
                    if let mode = modeText {
                        CtrlTag(text: mode, token: "fg-dim")
                    }
                    Spacer(minLength: CtrlDesign.s2)
                    Text(AppFormat.shortClock(message.createdAt))
                        .ctrlFont(.monoMeta)
                        .monospacedDigit()
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                        .lineLimit(1)
                }
                CtrlMarkdownView(AppFormat.text(message.text))
            }
            .frame(maxWidth: .infinity, alignment: .leading)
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
            return (model.localized("timeline.main"), false)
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

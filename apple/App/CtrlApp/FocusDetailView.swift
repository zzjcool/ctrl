#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

struct FocusDetailView: View {
    let focusID: String
    var initialTab: FocusDetailTab? = nil
    var isDrawer: Bool = false
    var onBack: (() -> Void)? = nil
    var onPresentFields: ((FocusDetailSnapshot) -> Void)? = nil

    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var currentTab: FocusDetailTab = .deliver
    @State private var tabLoaded = false
    @State private var showDropPrompt = false
    @State private var dropReason = ""

    init(
        focusID: String,
        initialTab: FocusDetailTab? = nil,
        isDrawer: Bool = false,
        onBack: (() -> Void)? = nil,
        onPresentFields: ((FocusDetailSnapshot) -> Void)? = nil
    ) {
        self.focusID = focusID
        self.initialTab = initialTab
        self.isDrawer = isDrawer
        self.onBack = onBack
        self.onPresentFields = onPresentFields
        self._currentTab = State(initialValue: initialTab ?? .deliver)
        self._tabLoaded = State(initialValue: initialTab != nil)
    }

    private var topbarHeight: CGFloat {
        isDrawer ? FocusDrawerMetrics.detailTopbarHeight : 48
    }

    private var language: CtrlLanguage {
        model.effectiveLanguage
    }

    var body: some View {
        Group {
            if let snapshot {
                loadedContent(snapshot: snapshot)
            } else if model.isLoadingFocusDetail || model.focusDetailItem?.id != focusID {
                loadingContent
            } else {
                errorContent
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(isDrawer ? Color.clear : CtrlDesign.page(palette: palette, dark: dark))
        .task(id: focusID) {
            if !tabLoaded {
                currentTab = initialTab ?? model.rememberedFocusTab(for: focusID)
                tabLoaded = true
            }
            await model.loadFocusDetail(id: focusID)
        }
        .onChange(of: currentTab) { _, newValue in
            model.rememberFocusTab(newValue, for: focusID)
        }
        .alert(Text(model.localized("deck.dropReason")), isPresented: $showDropPrompt) {
            TextField(model.localized("deck.dropReason"), text: $dropReason)
            Button(model.localized("deck.cancel"), role: .cancel) {}
            Button(model.localized("deck.confirm")) {
                let value = dropReason.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !value.isEmpty else { return }
                Task { await runAction(.drop, reason: value) }
            }
        } message: {
            Text(model.localized("deck.dropReason"))
        }
    }

    private var snapshot: FocusDetailSnapshot? {
        guard let item = model.focusDetailItem, item.id == focusID else { return nil }
        let events = model.focusEvents?.id == focusID ? model.focusEvents : nil
        return FocusDetailSnapshot(focusID: focusID, item: item, events: events)
    }

    private func loadedContent(snapshot: FocusDetailSnapshot) -> some View {
        GeometryReader { geo in
            let layout = FocusDeckLayout.resolve(width: geo.size.width)
            VStack(spacing: 0) {
                topbar(snapshot: snapshot, layout: layout)
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
                        VStack(alignment: .leading, spacing: 12) {
                            headline(snapshot: snapshot)
                            ribbon(snapshot: snapshot, layout: layout)
                        }
                        .padding(.horizontal, 16)
                        .padding(.top, 12)
                        Section {
                            deckBody(snapshot: snapshot, layout: layout)
                                .padding(.horizontal, 16)
                                .padding(.top, 12)
                                .padding(.bottom, isDrawer ? 40 : 28)
                        } header: {
                            tabsBar(snapshot: snapshot)
                        }
                    }
                }
                .ctrlScrollEdgeEffect()
                .refreshable {
                    await model.loadFocusDetail(id: focusID)
                }
            }
        }
    }

    private var loadingContent: some View {
        VStack(spacing: 0) {
            loadingTopbar
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    CtrlSkeletonBlock(height: 24, width: 160)
                    CtrlSkeletonBlock(height: 28, width: 260)
                    CtrlSkeletonBlock(height: 12, width: 200)
                    CtrlSkeletonCard()
                    CtrlSkeletonBlock(height: 44)
                    CtrlSkeletonCard()
                    CtrlSkeletonBlock(height: 10, width: 220)
                    CtrlSkeletonBlock(height: 10)
                }
                .padding(16)
            }
            .ctrlScrollEdgeEffect()
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(model.localized("deck.loadingDetail")))
    }

    private var loadingTopbar: some View {
        HStack(spacing: 8) {
            if !isDrawer, let onBack {
                FocusGlassIconButton(systemName: "chevron.left", label: model.localized("deck.backToList"), action: onBack)
            }
            Text(model.localized("deck.loading"))
                .ctrlFont(.microMedium)
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 12)
        .frame(height: topbarHeight)
        .ctrlGlass(radius: 0, style: .clear)
        .overlay(alignment: .bottom) { CtrlHairline() }
    }

    private var errorContent: some View {
        VStack(spacing: 0) {
            topbar(snapshot: nil, layout: .narrow)
            ScrollView {
                CtrlEmptyState(
                    systemImage: "exclamationmark.triangle",
                    token: "danger",
                    title: model.localized("deck.errorTitle"),
                    message: model.focusDetailError ?? model.localized("errors.generic"),
                    actionTitle: model.localized("deck.retry"),
                    action: {
                        Task { await model.loadFocusDetail(id: focusID) }
                    }
                )
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16)
            }
        }
    }

    private func topbar(snapshot: FocusDetailSnapshot?, layout: FocusDeckLayout) -> some View {
        HStack(spacing: 6) {
            if !isDrawer, let onBack {
                FocusGlassIconButton(systemName: "chevron.left", label: model.localized("deck.backToList"), action: onBack)
                    .accessibilityIdentifier("focus-detail-back")
            }
            Button {
                CtrlPasteboard.copy(focusID)
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "doc.on.doc")
                        .font(.system(size: 11, weight: .semibold))
                        .accessibilityHidden(true)
                    Text(shortFocusID)
                        .font(.system(size: 12, weight: .medium, design: .monospaced))
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                .padding(.horizontal, 10)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
                .ctrlGlassInteractiveCapsule()
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(model.localized("deck.copyId")))
            .accessibilityIdentifier("focus-detail-copy-id")
            Spacer(minLength: 4)
            if !isDrawer, layout != .narrow {
                FocusGlassTextButton(title: model.localized("deck.copy"), action: {
                    CtrlPasteboard.copy(focusID)
                })
                .accessibilityLabel(Text(model.localized("deck.copyId")))
                FocusGlassTextButton(title: model.localized("deck.tab.talk"), action: {
                    switchTab(.talk)
                })
                .accessibilityLabel(Text(model.localized("deck.chatWithAgent")))
                .accessibilityIdentifier("focus-topbar-chat")
            }
            if let snapshot {
                FocusGlassTextButton(title: fieldsTitle) {
                    onPresentFields?(snapshot)
                }
                .accessibilityLabel(Text(model.localized("deck.openAllFields")))
                .accessibilityIdentifier("focus-detail-all-fields")
                if let primary = snapshot.primaryAction {
                    Button {
                        handlePrimary(primary, snapshot: snapshot)
                    } label: {
                        Text(model.localized(primary.titleKey))
                            .ctrlFont(.smallSemibold)
                            .lineLimit(1)
                            .padding(.horizontal, 10)
                            .frame(minHeight: 30)
                    }
                    .ctrlNativeGlassButton(.prominent)
                    .tint(CtrlDesign.color(primary == .drop ? "danger" : "accent", palette: palette, dark: dark))
                    .disabled(model.isFocusActionBusy)
                    .accessibilityIdentifier("focus-detail-primary")
                }
            } else {
                FocusGlassTextButton(title: fieldsTitle) {}
                    .disabled(true)
            }
        }
        .padding(.horizontal, 12)
        .frame(height: topbarHeight)
        .frame(maxWidth: .infinity, alignment: .leading)
        .ctrlGlass(radius: 0, style: .clear)
        .overlay(alignment: .bottom) { CtrlHairline() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-detail-topbar")
    }

    private var fieldsTitle: String {
        "\(model.localized("deck.allFields")) \(FocusFieldsCatalog.canonicalFieldCount)"
    }

    private var shortFocusID: String {
        let value = focusID.trimmingCharacters(in: .whitespacesAndNewlines)
        return value.count > 12 ? String(value.prefix(12)) : value
    }

    private func headline(snapshot: FocusDetailSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                FocusStateChip(
                    label: model.localized(snapshot.stateLabelKey),
                    token: snapshot.stateToken,
                    pulsing: snapshot.state == "doing"
                )
                if !snapshot.roleDisplay.isEmpty {
                    FocusRoleChip(text: snapshot.roleDisplay)
                }
                Button {
                    switchTab(.talk)
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "bubble.left.and.bubble.right")
                            .font(.system(size: 11, weight: .semibold))
                            .accessibilityHidden(true)
                        Text(model.localized("deck.chatWithAgent"))
                            .ctrlFont(.microMedium)
                            .lineLimit(1)
                    }
                    .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                    .padding(.horizontal, 6)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("focus-chat-link")
                Spacer(minLength: 0)
            }
            Text(snapshot.title)
                .font(.system(size: 18, weight: .semibold))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("focus-detail-title")
            headlineMeta(snapshot: snapshot)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func headlineMeta(snapshot: FocusDetailSnapshot) -> some View {
        let relative = AppFormat.relativeTime(snapshot.updatedAt, language: language)
        var parts: [(String, String)] = []
        if !snapshot.source.isEmpty {
            let source = snapshot.source == "focus_actor" ? model.localized("deck.field.actor") : snapshot.source
            parts.append((model.localized("deck.source"), source))
        }
        let updated = snapshot.updatedAt.isEmpty ? "—" : relative
        parts.append((model.localized("deck.updated"), updated))
        if !snapshot.machineName.isEmpty {
            parts.append((model.localized("deck.meta.machine"), snapshot.machineName))
        }
        return ViewThatFits(in: .horizontal) {
            HStack(alignment: .center, spacing: 12) {
                ForEach(Array(parts.enumerated()), id: \.offset) { _, item in
                    metaItem(key: item.0, value: item.1)
                }
                Spacer(minLength: 0)
            }
            VStack(alignment: .leading, spacing: 3) {
                ForEach(Array(parts.enumerated()), id: \.offset) { _, item in
                    metaItem(key: item.0, value: item.1)
                }
            }
        }
    }

    private func metaItem(key: String, value: String) -> some View {
        HStack(spacing: 4) {
            Text(key)
                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            Text(value)
                .font(.system(size: 12, weight: .regular, design: .monospaced))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .lineLimit(1)
        }
    }

    private func ribbon(snapshot: FocusDetailSnapshot, layout: FocusDeckLayout) -> some View {
        FocusRibbonCard(snapshot: snapshot, layout: layout, language: language)
    }

    private func tabsBar(snapshot: FocusDetailSnapshot) -> some View {
        FocusTabsBar(
            snapshot: snapshot,
            selection: $currentTab,
            language: language,
            onSelect: { tab in
                switchTab(tab)
            }
        )
    }

    private func switchTab(_ tab: FocusDetailTab) {
        withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.quick)) {
            currentTab = tab
        }
    }

    @ViewBuilder
    private func deckBody(snapshot: FocusDetailSnapshot, layout: FocusDeckLayout) -> some View {
        if layout == .narrow {
            narrowBody(snapshot: snapshot)
        } else if layout == .compact {
            compactBody(snapshot: snapshot)
        } else {
            wideBody(snapshot: snapshot)
        }
    }

    private func narrowBody(snapshot: FocusDetailSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            mainColumn(snapshot: snapshot, layout: .narrow)
            if currentTab == .run {
                FocusWorkersPanel(snapshot: snapshot, language: language)
                rightColumn(snapshot: snapshot, layout: .narrow)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func compactBody(snapshot: FocusDetailSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 12) {
                    FocusSignalsPanel(snapshot: snapshot, language: language)
                    FocusWorkersPanel(snapshot: snapshot, language: language)
                }
                .frame(width: 200)
                mainColumn(snapshot: snapshot, layout: .compact)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if currentTab == .run {
                rightColumn(snapshot: snapshot, layout: .compact)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func wideBody(snapshot: FocusDetailSnapshot) -> some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 12) {
                FocusSignalsPanel(snapshot: snapshot, language: language)
                FocusWorkersPanel(snapshot: snapshot, language: language)
            }
            .frame(width: 220)
            mainColumn(snapshot: snapshot, layout: .wide)
                .frame(maxWidth: .infinity, alignment: .leading)
            rightColumn(snapshot: snapshot, layout: .wide)
                .frame(width: 280)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func mainColumn(snapshot: FocusDetailSnapshot, layout: FocusDeckLayout) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            if let error = model.focusActionError, !error.isEmpty {
                ErrorBanner(message: error)
            }
            if !snapshot.openQuestions.isEmpty {
                FocusQuestionsCard(
                    snapshot: snapshot,
                    focusID: focusID,
                    language: language
                )
            }
            switch currentTab {
            case .deliver:
                FocusDeliverTab(snapshot: snapshot, language: language)
            case .evidence:
                FocusEvidenceTab(snapshot: snapshot, language: language)
            case .talk:
                FocusTalkTab(snapshot: snapshot, language: language)
            case .run:
                FocusRunSections(snapshot: snapshot, language: language, pool: model.focuses, currentTab: $currentTab)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func rightColumn(snapshot: FocusDetailSnapshot, layout: FocusDeckLayout) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            FocusTelemetryPanel(snapshot: snapshot, language: language)
            FocusActionsPanel(
                snapshot: snapshot,
                language: language,
                busy: model.isFocusActionBusy,
                onAction: { action in
                    handleActionFromPanel(action, snapshot: snapshot)
                }
            )
            FocusReceiptPanel(
                snapshot: snapshot,
                language: language,
                busy: model.isFocusActionBusy,
                onAck: { Task { await runAction(.ack, reason: "") } },
                onViewChat: { switchTab(.talk) }
            )
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func handlePrimary(_ action: FocusPrimaryAction, snapshot: FocusDetailSnapshot) {
        switch action {
        case .ack:
            Task { await runAction(.ack, reason: "") }
        case .answer:
            switchTab(.talk)
        case .complete:
            Task { await runAction(.complete, reason: "") }
        case .reopen:
            Task { await runAction(.reopen, reason: "") }
        case .drop:
            dropReason = ""
            showDropPrompt = true
        }
    }

    private func handleActionFromPanel(_ action: FocusPrimaryAction, snapshot: FocusDetailSnapshot) {
        switch action {
        case .ack:
            Task { await runAction(.ack, reason: "") }
        case .answer:
            switchTab(.talk)
        case .complete:
            Task { await runAction(.complete, reason: "") }
        case .reopen:
            Task { await runAction(.reopen, reason: "") }
        case .drop:
            dropReason = ""
            showDropPrompt = true
        }
    }

    private func runAction(_ action: FocusPrimaryAction, reason: String) async {
        var body: [String: JSONValue] = [:]
        var endpoint = action.rawValue
        switch action {
        case .ack:
            endpoint = "ack"
        case .complete:
            endpoint = "complete"
        case .reopen:
            endpoint = "reopen"
        case .drop:
            endpoint = "drop"
            body["reason"] = .string(reason)
        case .answer:
            return
        }
        _ = await model.performFocusAction(id: focusID, action: endpoint, body: body)
    }
}

private struct FocusGlassIconButton: View {
    let systemName: String
    let label: String
    let action: () -> Void
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
                .ctrlGlassInteractiveCircle()
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(label))
    }
}

private struct FocusGlassTextButton: View {
    let title: String
    let action: () -> Void
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        Button(action: action) {
            Text(title)
                .ctrlFont(.microMedium)
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .lineLimit(1)
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
                .ctrlGlassInteractiveCapsule()
        }
        .buttonStyle(.plain)
    }
}

private struct FocusStateChip: View {
    let label: String
    let token: String
    var pulsing: Bool = false
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        let tint = CtrlDesign.color(token, palette: palette, dark: dark)
        HStack(spacing: 5) {
            CtrlStatusDot(token: token, size: 7, pulsing: pulsing)
            Text(label)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(tint)
                .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .frame(height: 24)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(tint.opacity(dark ? 0.24 : 0.12))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(tint.opacity(dark ? 0.5 : 0.35), lineWidth: 1)
        )
        .fixedSize(horizontal: true, vertical: false)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(label))
    }
}

private struct FocusRoleChip: View {
    let text: String
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        Text(text)
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            .lineLimit(1)
            .padding(.horizontal, 8)
            .frame(height: 24)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(CtrlDesign.card(palette: palette, dark: dark))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
            )
            .fixedSize(horizontal: true, vertical: false)
    }
}

private struct FocusRibbonCard: View {
    let snapshot: FocusDetailSnapshot
    let layout: FocusDeckLayout
    let language: CtrlLanguage
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private struct Cell: Identifiable {
        let id: String
        let label: String
        let value: String
        let sub: String

        var title: String
    }

    private var cells: [Cell] {
        var dirty: [String] = []
        if snapshot.unread { dirty.append(model.localized("deck.unread")) }
        if snapshot.state == "blocked" { dirty.append(model.localized("deck.waitingForAnswer")) }
        if snapshot.actorStatus == "running" { dirty.append(model.localized("deck.running")) }
        let statusSub = dirty.isEmpty ? snapshot.state : dirty.joined(separator: " · ")

        let stage = snapshot.stageProgress
        let stageValue = stage?.valueText ?? (snapshot.stageCurrent.isEmpty ? "—" : snapshot.stageCurrent)
        let stageSub = stage.map { "\($0.percent)%" } ?? ""

        let usage = snapshot.usage
        let stepsText: String
        if let steps = usage?.steps {
            stepsText = model.localized("deck.stepsRun").replacingOccurrences(of: "{0}", with: String(steps))
        } else if let calls = usage?.calls {
            stepsText = "\(calls) calls"
        } else {
            stepsText = "—"
        }
        var runSub = ""
        if snapshot.totalTokens > 0 {
            runSub = "\(FocusFieldFormatter.tokens(snapshot.totalTokens)) Token · \(AppFormat.durationMs(usage?.durationMs))"
        } else if let duration = usage?.durationMs, duration > 0 {
            runSub = AppFormat.durationMs(duration)
        } else {
            runSub = model.localized("deck.noTelemetryShort")
        }

        let updated = snapshot.updatedAt.isEmpty ? "—" : AppFormat.relativeTime(snapshot.updatedAt, language: language)
        let updatedSub = snapshot.updatedAt.isEmpty ? "" : AppFormat.absoluteTime(snapshot.updatedAt)
        let role = snapshot.roleDisplay.isEmpty ? "—" : snapshot.roleDisplay
        let roleSub = !snapshot.modelName.isEmpty ? snapshot.modelName : (snapshot.actorStatus.isEmpty ? snapshot.state : snapshot.actorStatus)

        return [
            Cell(id: "status", label: model.localized("deck.status"), value: model.localized(snapshot.stateLabelKey), sub: statusSub, title: model.localized(snapshot.stateLabelKey)),
            Cell(id: "stage", label: model.localized("deck.stage"), value: stageValue, sub: stageSub, title: stage?.titleText ?? stageValue),
            Cell(id: "run", label: model.localized("deck.run"), value: stepsText, sub: runSub, title: runSub),
            Cell(id: "updated", label: model.localized("deck.updated"), value: updated, sub: updatedSub, title: updatedSub),
            Cell(id: "role", label: model.localized("deck.role"), value: role, sub: roleSub, title: role)
        ]
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        Group {
            switch layout {
            case .wide:
                HStack(spacing: 0) {
                    ForEach(Array(visibleCells.enumerated()), id: \.element.id) { index, cell in
                        if index > 0 { ribbonDivider }
                        ribbonCell(cell, compact: false)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            case .compact:
                HStack(spacing: 0) {
                    ForEach(Array(visibleCells.prefix(3).enumerated()), id: \.element.id) { index, cell in
                        if index > 0 { ribbonDivider }
                        ribbonCell(cell, compact: false)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            case .narrow:
                VStack(spacing: 0) {
                    if let stage = cells.first(where: { $0.id == "stage" }) {
                        HStack(alignment: .center, spacing: 8) {
                            Text(stage.label)
                                .ctrlFont(.micro)
                                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                            Text(stage.value)
                                .ctrlFont(.smallSemibold)
                                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                                .lineLimit(1)
                                .minimumScaleFactor(0.8)
                            Spacer(minLength: 4)
                            if !stage.sub.isEmpty {
                                Text(stage.sub)
                                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                                    .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                            }
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .accessibilityElement(children: .combine)
                    }
                    CtrlHairline()
                    HStack(spacing: 0) {
                        if let status = cells.first(where: { $0.id == "status" }) {
                            ribbonCell(status, compact: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        ribbonDivider
                        if let run = cells.first(where: { $0.id == "run" }) {
                            ribbonCell(run, compact: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
            }
        }
        .background(shape.fill(CtrlDesign.card(palette: palette, dark: dark)))
        .overlay(
            shape.strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
                .allowsHitTesting(false)
        )
        .clipShape(shape)
        .accessibilityElement(children: .contain)
    }

    private var visibleCells: [Cell] {
        cells
    }

    private var ribbonDivider: some View {
        Rectangle()
            .fill(CtrlDesign.color("line", palette: palette, dark: dark))
            .frame(width: 1)
            .accessibilityHidden(true)
    }

    private func ribbonCell(_ cell: Cell, compact: Bool) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(cell.label)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .lineLimit(1)
            Text(cell.value)
                .ctrlFont(.smallSemibold)
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .lineLimit(compact ? 1 : 2)
                .minimumScaleFactor(0.82)
                .fixedSize(horizontal: false, vertical: !compact)
            if !cell.sub.isEmpty {
                Text(cell.sub)
                    .font(.system(size: 11, weight: .regular, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .lineLimit(compact ? 1 : 2)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text("\(cell.label), \(cell.value)"))
    }
}

private struct FocusOptionalGlass<S: InsettableShape>: ViewModifier {
    let enabled: Bool
    let shape: S
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        if enabled {
            if #available(iOS 26.0, macOS 26.0, *), !CtrlGlassRuntime.snapshotFallback, !reduceTransparency {
                content.glassEffect(reduceMotion ? .regular : .regular.interactive(true), in: shape)
            } else {
                content.overlay(shape.strokeBorder(Color.white.opacity(0.28), lineWidth: 1))
            }
        } else {
            content
        }
    }
}

private struct FocusTabsBar: View {
    let snapshot: FocusDetailSnapshot
    @Binding var selection: FocusDetailTab
    let language: CtrlLanguage
    let onSelect: (FocusDetailTab) -> Void
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        CtrlGlassContainer(spacing: 4) {
            HStack(spacing: 2) {
                ForEach(FocusDetailTab.allCases) { tab in
                    tabButton(tab)
                }
            }
            .padding(.horizontal, 4)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(height: 44)
        .background(CtrlDesign.page(palette: palette, dark: dark))
        .overlay(alignment: .bottom) {
            CtrlHairline()
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text(CtrlStrings.text("focus.detail", language: language)))
    }

    private func tabButton(_ tab: FocusDetailTab) -> some View {
        let selected = selection == tab
        let label = localized(tab.titleKey)
        let count = snapshot.countText(for: tab)
        return Button {
            onSelect(tab)
        } label: {
            HStack(spacing: 4) {
                Text(label)
                    .font(.system(size: 14, weight: selected ? .semibold : .medium))
                    .foregroundStyle(
                        CtrlDesign.color(selected ? "fg" : "fg-muted", palette: palette, dark: dark)
                    )
                    .lineLimit(1)
                if let count {
                    Text(count)
                        .font(.system(size: 11, weight: .regular, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color(selected ? "fg-dim" : "fg-faint", palette: palette, dark: dark))
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
            .frame(minWidth: 44)
            .contentShape(Rectangle())
            .background {
                if selected {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(CtrlDesign.color("accent", palette: palette, dark: dark).opacity(dark ? 0.16 : 0.09))
                }
            }
            .modifier(
                FocusOptionalGlass(
                    enabled: selected,
                    shape: RoundedRectangle(cornerRadius: 10, style: .continuous)
                )
            )
            .overlay(alignment: .bottom) {
                Rectangle()
                    .fill(selected ? CtrlDesign.color("accent", palette: palette, dark: dark) : Color.clear)
                    .frame(height: 2)
                    .clipShape(RoundedRectangle(cornerRadius: 1, style: .continuous))
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(label))
        .accessibilityValue(Text(count ?? ""))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("focus-tab-\(tab.rawValue)")
    }

    private func localized(_ key: String) -> String {
        CtrlStrings.text(key, language: language)
    }
}

private struct FocusCard<Content: View>: View {
    var title: String? = nil
    var count: String? = nil
    var strong: Bool = false
    var copyAction: (() -> Void)? = nil
    var copyLabel: String? = nil
    let content: () -> Content
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    init(
        title: String? = nil,
        count: String? = nil,
        strong: Bool = false,
        copyAction: (() -> Void)? = nil,
        copyLabel: String? = nil,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.title = title
        self.count = count
        self.strong = strong
        self.copyAction = copyAction
        self.copyLabel = copyLabel
        self.content = content
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        VStack(alignment: .leading, spacing: 8) {
            if title != nil || copyAction != nil {
                HStack(alignment: .center, spacing: 8) {
                    if let title {
                        Text(title)
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                            .lineLimit(1)
                        if let count {
                            Text(count)
                                .font(.system(size: 11, weight: .medium, design: .monospaced))
                                .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                        }
                    }
                    Spacer(minLength: 4)
                    if let copyAction, let copyLabel {
                        Button(action: copyAction) {
                            HStack(spacing: 4) {
                                Image(systemName: "doc.on.doc")
                                    .font(.system(size: 11, weight: .semibold))
                                    .accessibilityHidden(true)
                                Text(copyLabel)
                                    .ctrlFont(.microMedium)
                            }
                            .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                            .padding(.horizontal, 8)
                            .frame(minHeight: 32)
                            .frame(minWidth: 44)
                            .contentShape(Rectangle())
                        }
                        .ctrlNativeGlassButton(.standard)
                        .controlSize(.small)
                        .accessibilityLabel(Text(copyLabel))
                    }
                }
            }
            content()
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(shape.fill(CtrlDesign.card(palette: palette, dark: dark)))
        .overlay(
            shape.strokeBorder(
                CtrlDesign.color(strong ? "line-strong" : "line", palette: palette, dark: dark),
                lineWidth: 1
            )
            .allowsHitTesting(false)
        )
        .clipShape(shape)
    }
}

private struct FocusDeliverTab: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var taskExpanded = false
    @State private var evidenceExpanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            deliverableCard
            if snapshot.text.trimmingCharacters(in: .whitespacesAndNewlines).count > 240 {
                taskFoldCard
            }
            if hasProgress {
                FocusProgressCard(snapshot: snapshot, language: language)
            }
            if !snapshot.goal.isEmpty, snapshot.goal.trimmingCharacters(in: .whitespacesAndNewlines) != snapshot.text.trimmingCharacters(in: .whitespacesAndNewlines) {
                FocusCard(title: localized("deck.goal")) {
                    CtrlMarkdownView(snapshot.goal)
                }
            }
            if !snapshot.checks.isEmpty || snapshot.deployRequired {
                FocusChecksCard(snapshot: snapshot, language: language)
            }
            if !snapshot.evidence.isEmpty || !snapshot.checks.isEmpty {
                FocusEvidenceCard(snapshot: snapshot, language: language)
            }
        }
    }

    private var hasProgress: Bool {
        snapshot.stageProgress != nil || !snapshot.stageSummary.isEmpty || !snapshot.actorState.isEmpty || !snapshot.actorStatus.isEmpty || snapshot.usageValue != nil || !snapshot.modelName.isEmpty
    }

    private var deliverableCard: some View {
        let text = snapshot.deliverable.trimmingCharacters(in: .whitespacesAndNewlines)
        return FocusCard(
            title: localized("deck.deliverable"),
            strong: true,
            copyAction: text.isEmpty ? nil : { CtrlPasteboard.copy(snapshot.deliverable) },
            copyLabel: localized("deck.copy")
        ) {
            VStack(alignment: .leading, spacing: 12) {
                if text.isEmpty {
                    Text(localized("deck.noDeliverable"))
                        .ctrlFont(.small)
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                } else {
                    CtrlMarkdownView(snapshot.deliverable)
                    if let preview = FocusHTMLPreview.reference(in: snapshot.deliverable) {
                        FocusHTMLPreviewCard(reference: preview, label: localized("deck.htmlPreview"), copyLabel: localized("deck.copy"))
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-deliverable-card")
    }

    private var taskFoldCard: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.quick)) {
                    taskExpanded.toggle()
                }
            } label: {
                HStack(spacing: 8) {
                    Text(localized("deck.fullTask"))
                        .ctrlFont(.smallMedium)
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    Spacer(minLength: 0)
                    Image(systemName: taskExpanded ? "chevron.up" : "chevron.down")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .accessibilityHidden(true)
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("focus-task-fold")
            if taskExpanded {
                CtrlHairline()
                CtrlMarkdownView(snapshot.text)
                    .padding(12)
            }
        }
        .background(shape.fill(CtrlDesign.card(palette: palette, dark: dark)))
        .overlay(shape.strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1))
        .clipShape(shape)
    }

    private func localized(_ key: String) -> String {
        CtrlStrings.text(key, language: language)
    }
}

private struct FocusEvidenceTab: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !snapshot.checks.isEmpty || snapshot.deployRequired {
                FocusChecksCard(snapshot: snapshot, language: language)
            }
            if snapshot.evidence.isEmpty {
                FocusCard(title: CtrlStrings.text("deck.evidence", language: language)) {
                    Text(CtrlStrings.text("deck.noEvidence", language: language))
                        .ctrlFont(.small)
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                }
            } else {
                FocusEvidenceCard(snapshot: snapshot, language: language)
            }
        }
    }
}

private struct FocusProgressCard: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        FocusCard(title: CtrlStrings.text("deck.progress", language: language)) {
            VStack(alignment: .leading, spacing: 10) {
                progressLine
                if !snapshot.stageSummary.isEmpty {
                    CtrlMarkdownView(snapshot.stageSummary)
                }
                if let progress = snapshot.stageProgress {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 8) {
                            Text(progress.valueText)
                                .ctrlFont(.smallSemibold)
                                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 4)
                            Text("\(progress.percent)%")
                                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                                .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                        }
                        ProgressView(value: Double(progress.percent), total: 100)
                            .progressViewStyle(.linear)
                            .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
                        ForEach(Array(progress.names.enumerated()), id: \.offset) { index, name in
                            stageRow(index: index, name: name, current: index == progress.index, done: index < progress.index, total: progress.names.count)
                        }
                    }
                    .padding(.top, 2)
                }
            }
        }
    }

    @ViewBuilder
    private var progressLine: some View {
        let hasActor = !snapshot.actorState.isEmpty || !snapshot.actorStatus.isEmpty
        let hasUsage = snapshot.usageValue != nil
        let hasModel = !snapshot.modelName.isEmpty
        if hasActor || hasUsage || hasModel {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .center, spacing: 8) {
                    actorLine
                    usageLine
                    modelLine
                    Spacer(minLength: 0)
                }
                VStack(alignment: .leading, spacing: 4) {
                    actorLine
                    usageLine
                    modelLine
                }
            }
        }
    }

    @ViewBuilder
    private var actorLine: some View {
        if !snapshot.actorState.isEmpty || !snapshot.actorStatus.isEmpty {
            HStack(spacing: 5) {
                CtrlStatusDot(
                    token: snapshot.state == "doing" ? "accent" : snapshot.stateToken,
                    size: 7,
                    pulsing: snapshot.actorStatus == "running" && !snapshot.isTerminal
                )
                Text(actorWord)
                    .ctrlFont(.smallSemibold)
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            }
        }
    }

    @ViewBuilder
    private var usageLine: some View {
        if snapshot.usageValue != nil {
            let steps = snapshot.usage?.steps ?? 0
            let tokens = snapshot.totalTokens
            let cache = Int((snapshot.cacheRate * 100).rounded())
            Text("\(steps) · \(FocusFieldFormatter.tokens(tokens)) Token · \(cache)%")
                .font(.system(size: 11, weight: .regular, design: .monospaced))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .lineLimit(1)
        }
    }

    @ViewBuilder
    private var modelLine: some View {
        if !snapshot.modelName.isEmpty {
            Text(snapshot.modelName)
                .font(.system(size: 11, weight: .regular, design: .monospaced))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .lineLimit(1)
        }
    }

    private var actorWord: String {
        switch snapshot.actorState {
        case "queued": return CtrlStrings.text("deck.state.queued", language: language)
        case "waiting_human": return CtrlStrings.text("deck.waitingForAnswer", language: language)
        case "done": return CtrlStrings.text("deck.state.done", language: language)
        case "dropped": return CtrlStrings.text("deck.state.dropped", language: language)
        case "active":
            if snapshot.actorStatus == "running" { return CtrlStrings.text("deck.running", language: language) }
            if snapshot.actorStatus == "idle" { return CtrlStrings.text("focus.idle", language: language) }
            return snapshot.actorStatus.isEmpty ? CtrlStrings.text("deck.state.doing", language: language) : snapshot.actorStatus
        default:
            return snapshot.actorStatus.isEmpty ? CtrlStrings.text(snapshot.stateLabelKey, language: language) : snapshot.actorStatus
        }
    }

    private func stageRow(index: Int, name: String, current: Bool, done: Bool, total: Int) -> some View {
        VStack(spacing: 0) {
            HStack(alignment: .center, spacing: 10) {
                ZStack {
                    if done {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 18, weight: .semibold))
                            .foregroundStyle(CtrlDesign.color("conn-ok", palette: palette, dark: dark))
                    } else if current {
                        Circle()
                            .fill(CtrlDesign.color("accent", palette: palette, dark: dark))
                        Text("\(index + 1)")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(CtrlDesign.color("on-accent", palette: palette, dark: dark))
                    } else {
                        Circle()
                            .strokeBorder(CtrlDesign.color("line-strong", palette: palette, dark: dark), lineWidth: 1)
                        Text("\(index + 1)")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    }
                }
                .frame(width: 22, height: 22)
                .accessibilityHidden(true)
                Text(name)
                    .ctrlFont(current ? .smallSemibold : .small)
                    .foregroundStyle(
                        CtrlDesign.color(current ? "accent" : (done ? "fg-dim" : "fg-muted"), palette: palette, dark: dark)
                    )
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(minHeight: 36)
            if index < total - 1 {
                CtrlHairline()
                    .padding(.leading, 32)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

private struct FocusChecksCard: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        FocusCard(title: CtrlStrings.text("deck.acceptance", language: language), count: snapshot.checks.isEmpty ? nil : String(snapshot.checks.count)) {
            VStack(alignment: .leading, spacing: 0) {
                if snapshot.checks.isEmpty {
                    Text(CtrlStrings.text("deck.noChecks", language: language))
                        .ctrlFont(.small)
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                }
                ForEach(Array(snapshot.checks.enumerated()), id: \.offset) { index, check in
                    checkRow(check)
                    if index < snapshot.checks.count - 1 {
                        CtrlHairline()
                            .padding(.vertical, 8)
                    }
                }
                if snapshot.deployRequired {
                    if !snapshot.checks.isEmpty { CtrlHairline().padding(.vertical, 8) }
                    Text(CtrlStrings.text("deck.deployRequired", language: language))
                        .ctrlFont(.small)
                        .foregroundStyle(CtrlDesign.color("conn-warn", palette: palette, dark: dark))
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private func checkRow(_ check: FocusCheck) -> some View {
        let kind = check.kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let primary = (check.label ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let label = primary.isEmpty ? (check.run ?? check.path ?? check.url ?? check.sha ?? "—") : primary
        let target = checkTarget(check, fallbackUsed: primary.isEmpty)
        let expect = check.expect?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top, spacing: 8) {
                if !kind.isEmpty {
                    Text(checkKindLabel(kind))
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .padding(.horizontal, 6)
                        .frame(height: 22)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(CtrlDesign.inset(palette: palette, dark: dark))
                        )
                }
                Text(label)
                    .ctrlFont(.smallMedium)
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let target, !target.isEmpty {
                Text(target)
                    .font(.system(size: 12, weight: .regular, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(CtrlDesign.inset(palette: palette, dark: dark))
                    )
            }
            if !expect.isEmpty {
                Text("=> \(expect)")
                    .font(.system(size: 11, weight: .regular, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func checkTarget(_ check: FocusCheck, fallbackUsed: Bool) -> String? {
        guard !fallbackUsed else { return nil }
        return check.run ?? check.path ?? check.url ?? check.sha
    }

    private func checkKindLabel(_ kind: String) -> String {
        switch kind {
        case "command": return CtrlStrings.text("deck.check.command", language: language)
        case "file": return CtrlStrings.text("deck.check.file", language: language)
        case "url": return CtrlStrings.text("deck.check.url", language: language)
        case "git": return CtrlStrings.text("deck.check.git", language: language)
        case "deploy": return CtrlStrings.text("deck.check.deploy", language: language)
        default: return kind
        }
    }
}

private struct FocusEvidenceCard: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var expanded = false

    private var evidenceText: String {
        snapshot.evidence.map { entry in
            if let text = entry.text { return text }
            return "\(entry.refKind ?? "") \(entry.refId ?? "")".trimmingCharacters(in: .whitespaces)
        }.joined(separator: "\n")
    }

    var body: some View {
        FocusCard(
            title: CtrlStrings.text("deck.evidence", language: language),
            count: String(snapshot.evidence.count),
            copyAction: snapshot.evidence.isEmpty ? nil : { CtrlPasteboard.copy(evidenceText) },
            copyLabel: CtrlStrings.text("deck.copy", language: language)
        ) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(snapshot.evidence.enumerated()), id: \.element.id) { index, entry in
                    if index == 0 || expanded || index < 4 {
                        evidenceRow(index: index, entry: entry)
                        if index < snapshot.evidence.count - 1, expanded || index < 3 {
                            CtrlHairline().padding(.vertical, 8)
                        }
                    }
                }
                if snapshot.evidence.count > 4 {
                    Button {
                        expanded.toggle()
                    } label: {
                        Text(
                            expanded
                                ? CtrlStrings.text("deck.collapseEvidence", language: language)
                                : CtrlStrings.text("deck.evidenceCount", language: language)
                                    .replacingOccurrences(of: "{0}", with: String(snapshot.evidence.count))
                        )
                        .ctrlFont(.smallMedium)
                        .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                        .frame(minHeight: 44)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("focus-evidence-more")
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-evidence-card")
    }

    @ViewBuilder
    private func evidenceRow(index: Int, entry: FocusEvidenceItem) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Text(String(format: "%02d", index + 1))
                .font(.system(size: 11, weight: .medium, design: .monospaced))
                .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                .frame(width: 22, alignment: .leading)
                .padding(.top, 2)
            if let text = entry.text {
                CtrlMarkdownView(text)
            } else if let kind = entry.refKind, let refId = entry.refId {
                Button {
                    CtrlPasteboard.copy(refId)
                } label: {
                    Text("\(kind) \(refId)")
                        .font(.system(size: 12, weight: .medium, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                        .padding(.horizontal, 8)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text("\(kind) \(refId)"))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private enum FocusHTMLPreview {
    static func reference(in deliverable: String) -> String? {
        let lower = deliverable.lowercased()
        if lower.contains("```html") || lower.contains("<!doctype html") {
            if let path = firstHTMLPath(in: deliverable) { return path }
            return "HTML"
        }
        return firstHTMLPath(in: deliverable)
    }

    private static func firstHTMLPath(in text: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: "[A-Za-z0-9_./-]+\\.html", options: []) else { return nil }
        let range = NSRange(text.startIndex..., in: text)
        guard let match = regex.firstMatch(in: text, options: [], range: range), let swiftRange = Range(match.range, in: text) else {
            return nil
        }
        return String(text[swiftRange])
    }
}

private struct FocusHTMLPreviewCard: View {
    let reference: String
    let label: String
    let copyLabel: String
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        HStack(alignment: .center, spacing: 10) {
            Image(systemName: "globe")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(label)
                    .ctrlFont(.microMedium)
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                Text(reference)
                    .font(.system(size: 12, weight: .medium, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    .lineLimit(4)
                    .textSelection(.enabled)
            }
            Spacer(minLength: 4)
            Button {
                CtrlPasteboard.copy(reference)
            } label: {
                Image(systemName: "doc.on.doc")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(copyLabel))
        }
        .padding(10)
        .background(shape.fill(CtrlDesign.inset(palette: palette, dark: dark)))
        .overlay(shape.strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1))
        .accessibilityElement(children: .contain)
    }
}

private struct FocusTalkTab: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var activityExpanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            FocusCard {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 8) {
                        Text(
                            CtrlStrings.text("deck.messagesCount", language: language)
                                .replacingOccurrences(of: "{0}", with: String(snapshot.messages.count))
                        )
                        .ctrlFont(.microMedium)
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        Spacer(minLength: 4)
                        Text(CtrlStrings.text("deck.openFullChat", language: language))
                            .ctrlFont(.microMedium)
                            .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                            .padding(.horizontal, 8)
                            .frame(minHeight: 44)
                    }
                    if snapshot.messages.isEmpty {
                        Text(CtrlStrings.text("deck.noMessages", language: language))
                            .ctrlFont(.small)
                            .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    } else {
                        let recent = Array(snapshot.messages.suffix(40))
                        ForEach(Array(recent.enumerated()), id: \.offset) { index, message in
                            messageRow(message)
                            if index < recent.count - 1 {
                                CtrlHairline().padding(.vertical, 8)
                            }
                        }
                    }
                }
            }
            .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-talk-card")
            if !snapshot.activity.isEmpty {
                activityCard
            }
        }
    }

    private func messageRow(_ message: FocusMessage) -> some View {
        let sender = senderInfo(message)
        let modeText = message.mode?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Text(sender.label)
                    .ctrlFont(.smallSemibold)
                    .foregroundStyle(CtrlDesign.color(sender.isHuman ? "accent" : "fg", palette: palette, dark: dark))
                if !modeText.isEmpty && modeText.lowercased() != "normal" {
                    Text(modeText)
                        .ctrlFont(.tinyMedium)
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(CtrlDesign.inset(palette: palette, dark: dark)))
                }
                Spacer(minLength: 4)
                Text(AppFormat.shortClock(message.createdAt))
                    .font(.system(size: 11, weight: .regular, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .lineLimit(1)
            }
            CtrlMarkdownView(AppFormat.text(message.text))
        }
        .accessibilityElement(children: .combine)
    }

    private func senderInfo(_ message: FocusMessage) -> (label: String, isHuman: Bool) {
        let raw = message.sender?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        switch raw.lowercased() {
        case "human":
            return (CtrlStrings.text("deck.user", language: language), true)
        case "main":
            return (CtrlStrings.text("deck.mainAgent", language: language), false)
        case "subagent":
            return (CtrlStrings.text("deck.subagent", language: language), false)
        case "system":
            return (CtrlStrings.text("deck.system", language: language), false)
        case "":
            return ("—", false)
        default:
            return (raw.prefix(1).uppercased() + raw.dropFirst(), false)
        }
    }

    private var activityCard: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return VStack(alignment: .leading, spacing: 0) {
            Button {
                activityExpanded.toggle()
            } label: {
                HStack(spacing: 8) {
                    Text(
                        CtrlStrings.text("deck.recentActivity", language: language)
                            .replacingOccurrences(of: "{0}", with: String(snapshot.activity.count))
                    )
                    .ctrlFont(.smallMedium)
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    Spacer(minLength: 0)
                    Image(systemName: activityExpanded ? "chevron.up" : "chevron.down")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .accessibilityHidden(true)
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if activityExpanded {
                CtrlHairline()
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(snapshot.activity.suffix(12).reversed().enumerated()), id: \.element.id) { index, entry in
                        HStack(alignment: .top, spacing: 8) {
                            Text(AppFormat.shortClock(entry.ts))
                                .font(.system(size: 11, weight: .regular, design: .monospaced))
                                .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                                .frame(width: 66, alignment: .leading)
                            if !entry.kind.isEmpty {
                                Text(entry.kind)
                                    .ctrlFont(.tinyMedium)
                                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                            }
                            Text(entry.text)
                                .ctrlFont(.micro)
                                .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        if index < min(snapshot.activity.count, 12) - 1 {
                            CtrlHairline()
                        }
                    }
                }
                .padding(12)
            }
        }
        .background(shape.fill(CtrlDesign.card(palette: palette, dark: dark)))
        .overlay(shape.strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1))
        .clipShape(shape)
    }
}

private struct FocusRunSections: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    let pool: [FocusItem]
    @Binding var currentTab: FocusDetailTab
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !snapshot.metaRows(language: language).isEmpty {
                FocusMetaCard(snapshot: snapshot, language: language)
            }
            if hasDelivery {
                FocusDeliveryCard(snapshot: snapshot, language: language, onJump: {
                    currentTab = .talk
                })
            }
            if !snapshot.revisions.isEmpty {
                FocusRevisionsCard(snapshot: snapshot, language: language)
            }
            if hasBlocked {
                FocusBlockedCard(snapshot: snapshot, language: language)
            }
            if !snapshot.children.isEmpty {
                FocusChildrenCard(snapshot: snapshot, language: language, pool: pool)
            }
            if !snapshot.jobs.isEmpty {
                FocusJobsCard(snapshot: snapshot, language: language)
            }
        }
    }

    private var hasDelivery: Bool {
        !snapshot.deliveredAt.isEmpty || !snapshot.noticeSummary.isEmpty || snapshot.noticeSeq != nil
    }

    private var hasBlocked: Bool {
        !snapshot.blockedBy.isEmpty || !snapshot.isTerminal
    }
}

private struct FocusMetaCard: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        let rows = snapshot.metaRows(language: language)
        FocusCard(title: CtrlStrings.text("deck.info", language: language)) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
                    HStack(alignment: .top, spacing: 10) {
                        Text(row.key)
                            .ctrlFont(.micro)
                            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                            .frame(width: 84, alignment: .leading)
                        Group {
                            if row.isMarkdown {
                                CtrlMarkdownView(row.value)
                            } else {
                                Text(row.value)
                                    .ctrlFont(.small)
                                    .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                                    .textSelection(.enabled)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(.vertical, 7)
                    if index < rows.count - 1 {
                        CtrlHairline()
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-meta-card")
    }
}

private struct FocusDeliveryCard: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    let onJump: () -> Void
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        FocusCard(title: CtrlStrings.text("deck.delivery", language: language)) {
            VStack(alignment: .leading, spacing: 8) {
                if !snapshot.deliveredAt.isEmpty {
                    let line: String = {
                        if snapshot.unread && snapshot.isTerminal {
                            return CtrlStrings.text("deck.unreadDelivery", language: language)
                        }
                        if !snapshot.ackedAt.isEmpty {
                            return CtrlStrings.text("deck.readDelivery", language: language)
                        }
                        return CtrlStrings.text("deck.delivered", language: language)
                    }()
                    HStack(spacing: 6) {
                        CtrlStatusDot(token: snapshot.unread ? "accent" : "conn-ok", size: 7)
                        Text(line)
                            .ctrlFont(.smallMedium)
                            .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    }
                    Text(AppFormat.absoluteTime(snapshot.deliveredAt))
                        .font(.system(size: 11, weight: .regular, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    if !snapshot.ackedAt.isEmpty {
                        Text(
                            CtrlStrings.text("deck.readAt", language: language)
                                .replacingOccurrences(of: "{0}", with: AppFormat.absoluteTime(snapshot.ackedAt))
                        )
                        .font(.system(size: 11, weight: .regular, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    }
                }
                if !snapshot.noticeSummary.isEmpty {
                    CtrlMarkdownView(snapshot.noticeSummary)
                }
                if let seq = snapshot.noticeSeq {
                    Button(action: onJump) {
                        Text(
                            CtrlStrings.text("deck.viewChatSeq", language: language)
                                .replacingOccurrences(of: "{0}", with: String(seq))
                        )
                        .ctrlFont(.microMedium)
                        .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                        .padding(.horizontal, 10)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .ctrlNativeGlassButton(.standard)
                    .accessibilityIdentifier("focus-delivery-jump")
                }
            }
        }
    }
}

private struct FocusRevisionsCard: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        FocusCard(title: CtrlStrings.text("deck.revisions", language: language), count: String(snapshot.revisions.count)) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(snapshot.revisions.enumerated()), id: \.element.id) { index, revision in
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(spacing: 6) {
                            Text(revisionLabel(revision.status))
                                .ctrlFont(.tinyMedium)
                                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                                .padding(.horizontal, 6)
                                .frame(height: 22)
                                .background(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .fill(CtrlDesign.inset(palette: palette, dark: dark))
                                )
                            if !revision.kind.isEmpty {
                                Text(revisionKindLabel(revision.kind))
                                    .ctrlFont(.micro)
                                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                            }
                            if let jobId = revision.deliveredJobId, !jobId.isEmpty {
                                Text("job \(jobId)")
                                    .font(.system(size: 11, weight: .regular, design: .monospaced))
                                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                                    .lineLimit(1)
                            }
                            if let seq = revision.seq {
                                Text("seq \(seq)")
                                    .font(.system(size: 11, weight: .regular, design: .monospaced))
                                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                            }
                        }
                        if !revision.text.isEmpty {
                            Text(revision.text)
                                .ctrlFont(.small)
                                .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(.vertical, 8)
                    if index < snapshot.revisions.count - 1 {
                        CtrlHairline()
                    }
                }
            }
        }
    }

    private func revisionLabel(_ status: String) -> String {
        switch status {
        case "pending": return CtrlStrings.text("deck.revision.pending", language: language)
        case "steered": return CtrlStrings.text("deck.revision.steered", language: language)
        case "consumed": return CtrlStrings.text("deck.revision.consumed", language: language)
        case "superseded": return CtrlStrings.text("deck.revision.superseded", language: language)
        default: return status
        }
    }

    private func revisionKindLabel(_ kind: String) -> String {
        switch kind {
        case "append": return CtrlStrings.text("deck.revision.append", language: language)
        case "redirect": return CtrlStrings.text("deck.revision.redirect", language: language)
        default: return kind
        }
    }
}

private struct FocusBlockedCard: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        FocusCard(title: CtrlStrings.text(snapshot.isTerminal ? "deck.blockingRecords" : "deck.waitingOn", language: language)) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(snapshot.blockedBy.enumerated()), id: \.element.id) { index, ref in
                    HStack(alignment: .top, spacing: 8) {
                        CtrlStatusDot(token: ref.met ? "conn-ok" : "danger", size: 7)
                            .padding(.top, 5)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("\(ref.kind) \(ref.refId)")
                                .font(.system(size: 12, weight: .medium, design: .monospaced))
                                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                            Text(CtrlStrings.text(ref.met ? "deck.met" : "deck.notMet", language: language))
                                .ctrlFont(.micro)
                                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                            if let detail = ref.detail, !detail.isEmpty {
                                Text(detail)
                                    .ctrlFont(.micro)
                                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                    .padding(.vertical, 7)
                    if index < snapshot.blockedBy.count - 1 || !snapshot.isTerminal {
                        CtrlHairline()
                    }
                }
                if !snapshot.isTerminal {
                    let readyText = snapshot.ready == false
                        ? CtrlStrings.text("deck.notYetResolved", language: language)
                        : CtrlStrings.text("deck.readyToDispatch", language: language)
                    Text(
                        CtrlStrings.text("deck.scheduling", language: language)
                            .replacingOccurrences(of: "{0}", with: readyText)
                    )
                    .ctrlFont(.small)
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .padding(.vertical, 7)
                }
            }
        }
    }
}

private struct FocusChildrenCard: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    let pool: [FocusItem]
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        FocusCard(title: CtrlStrings.text("deck.subItems", language: language), count: String(snapshot.children.count)) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(snapshot.children.enumerated()), id: \.offset) { index, childId in
                    let child = pool.first { $0.id == childId }
                    HStack(alignment: .top, spacing: 8) {
                        Text(childId)
                            .font(.system(size: 12, weight: .medium, design: .monospaced))
                            .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Text(child?.state ?? CtrlStrings.text("deck.childrenEmpty", language: language))
                            .ctrlFont(.micro)
                            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        Spacer(minLength: 4)
                        if let child {
                            Text(AppFormat.focusTitle(child))
                                .ctrlFont(.micro)
                                .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                                .lineLimit(2)
                                .multilineTextAlignment(.trailing)
                        }
                    }
                    .padding(.vertical, 7)
                    .frame(minHeight: 44)
                    if index < snapshot.children.count - 1 {
                        CtrlHairline()
                    }
                }
            }
        }
    }
}

private struct FocusJobsCard: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var expandedJobs: Set<String> = []

    var body: some View {
        let anyRunning = snapshot.jobs.contains { $0.state == "running" }
        let title = CtrlStrings.text(anyRunning ? "deck.runningJobs" : "deck.jobHistory", language: language)
        FocusCard(title: title, count: String(snapshot.jobs.count)) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(snapshot.jobs.enumerated()), id: \.element.id) { index, job in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .top, spacing: 8) {
                            CtrlStatusDot(token: job.state == "running" ? "accent" : "fg-faint", size: 7, pulsing: job.state == "running")
                                .padding(.top, 5)
                            Text(shortJobID(job.id))
                                .font(.system(size: 12, weight: .medium, design: .monospaced))
                                .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                                .lineLimit(1)
                            Text(job.state)
                                .ctrlFont(.micro)
                                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                            Spacer(minLength: 4)
                            if !job.task.isEmpty {
                                Button {
                                    if expandedJobs.contains(job.id) {
                                        expandedJobs.remove(job.id)
                                    } else {
                                        expandedJobs.insert(job.id)
                                    }
                                } label: {
                                    Text(CtrlStrings.text("deck.fullTaskText", language: language))
                                        .ctrlFont(.tinyMedium)
                                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                                        .padding(.horizontal, 6)
                                        .frame(minHeight: 44)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        Text(AppFormat.clipped(job.task, limit: 48))
                            .ctrlFont(.small)
                            .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if expandedJobs.contains(job.id) {
                            Text(job.task)
                                .ctrlFont(.micro)
                                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                                .fixedSize(horizontal: false, vertical: true)
                                .padding(8)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .fill(CtrlDesign.inset(palette: palette, dark: dark))
                                )
                        }
                    }
                    .padding(.vertical, 8)
                    if index < snapshot.jobs.count - 1 {
                        CtrlHairline()
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-jobs-card")
    }

    private func shortJobID(_ id: String) -> String {
        let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.count > 10 ? String(trimmed.prefix(10)) : trimmed
    }
}

private struct FocusSignalsPanel: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        FocusCard(title: CtrlStrings.text("deck.signals", language: language)) {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                    HStack(alignment: .top, spacing: 8) {
                        Text(row.0)
                            .ctrlFont(.micro)
                            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        Spacer(minLength: 4)
                        Text(row.1)
                            .ctrlFont(.microMedium)
                            .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                            .multilineTextAlignment(.trailing)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-signals-panel")
    }

    private var rows: [(String, String)] {
        snapshot.signalsRows.map { row in
            (localize(row.key), localizeValue(row.key, row.value))
        }
    }

    private func localize(_ key: String) -> String {
        CtrlStrings.text(key, language: language)
    }

    private func localizeValue(_ key: String, _ value: String) -> String {
        if key == "deck.scheduler" {
            switch value {
            case "notReady": return localize("deck.notReady")
            case "ended": return localize("deck.ended")
            default: return localize("deck.field.ready")
            }
        }
        if key == "deck.blocked", value.hasPrefix("unmet:") {
            let count = value.replacingOccurrences(of: "unmet:", with: "")
            return localize("deck.blockedCount").replacingOccurrences(of: "{0}", with: count)
        }
        if key == "deck.acceptance", value.hasPrefix("items:") {
            let count = value.replacingOccurrences(of: "items:", with: "")
            return localize("deck.acceptanceCount").replacingOccurrences(of: "{0}", with: count)
        }
        if key == "deck.evidence", value.hasPrefix("items2:") {
            let count = value.replacingOccurrences(of: "items2:", with: "")
            return localize("deck.evidenceItems").replacingOccurrences(of: "{0}", with: count)
        }
        if key == "deck.deploy" {
            return localize(value == "required" ? "deck.deploymentRequired" : "deck.noDeploymentNeeded")
        }
        if key == "deck.job", value.hasPrefix("jobs:") {
            let parts = value.replacingOccurrences(of: "jobs:", with: "").split(separator: ":").map(String.init)
            let running = parts.first ?? "0"
            let total = parts.count > 1 ? parts[1] : "0"
            return localize("deck.jobsSummary")
                .replacingOccurrences(of: "{0}", with: running)
                .replacingOccurrences(of: "{1}", with: total)
        }
        return value
    }
}

private struct FocusWorkersPanel: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        let title = CtrlStrings.text("deck.workers", language: language)
            .replacingOccurrences(of: "{0}", with: String(snapshot.jobs.count))
        FocusCard(title: title) {
            if snapshot.jobs.isEmpty {
                Text(CtrlStrings.text("deck.noWorkerAgent", language: language))
                    .ctrlFont(.micro)
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(snapshot.jobs.enumerated()), id: \.element.id) { index, job in
                        HStack(alignment: .top, spacing: 8) {
                            CtrlStatusDot(token: job.state == "running" ? "accent" : "fg-faint", size: 7, pulsing: job.state == "running")
                                .padding(.top, 5)
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(shortID(job.id))
                                        .font(.system(size: 11, weight: .medium, design: .monospaced))
                                        .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                                        .lineLimit(1)
                                    Text(job.state)
                                        .ctrlFont(.micro)
                                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                                        .lineLimit(1)
                                }
                                Text(job.task)
                                    .ctrlFont(.micro)
                                    .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                                    .fixedSize(horizontal: false, vertical: true)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }
                        .padding(.vertical, 6)
                        .frame(minHeight: 44)
                        if index < snapshot.jobs.count - 1 {
                            CtrlHairline()
                        }
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-workers-panel")
    }

    private func shortID(_ id: String) -> String {
        let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.count > 10 ? String(trimmed.prefix(10)) : trimmed
    }
}

private struct FocusTelemetryPanel: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var expandedModels = false
    @State private var expandedAgents = false
    @State private var expandedLimits = false

    private let columns = [GridItem(.adaptive(minimum: 78), spacing: 8, alignment: .leading)]

    var body: some View {
        FocusCard(title: CtrlStrings.text("deck.telemetry", language: language)) {
            if snapshot.usageValue == nil {
                Text(CtrlStrings.text("deck.noTelemetryData", language: language))
                    .ctrlFont(.micro)
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
            } else {
                VStack(alignment: .leading, spacing: 10) {
                    LazyVGrid(columns: columns, alignment: .leading, spacing: 8) {
                        metric(title: CtrlStrings.text("deck.telemetry.steps", language: language), value: String(snapshot.usage?.steps ?? 0))
                        metric(title: CtrlStrings.text("deck.telemetry.calls", language: language), value: String(snapshot.usage?.calls ?? 0))
                        metric(title: CtrlStrings.text("deck.telemetry.token", language: language), value: FocusFieldFormatter.tokens(snapshot.totalTokens))
                        metric(title: CtrlStrings.text("deck.telemetry.cache", language: language), value: "\(Int((snapshot.cacheRate * 100).rounded()))%")
                        metric(title: CtrlStrings.text("deck.telemetry.duration", language: language), value: AppFormat.durationMs(snapshot.usage?.durationMs))
                        metric(title: CtrlStrings.text("deck.telemetry.average", language: language), value: averageValue)
                    }
                    if !snapshot.modelName.isEmpty {
                        Text(snapshot.modelName)
                            .font(.system(size: 11, weight: .regular, design: .monospaced))
                            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                            .lineLimit(2)
                    }
                    if !snapshot.usageModels.isEmpty {
                        fold(
                            title: CtrlStrings.text("deck.byModel", language: language)
                                .replacingOccurrences(of: "{0}", with: String(snapshot.usageModels.count)),
                            expanded: $expandedModels
                        ) {
                            ForEach(snapshot.usageModels) { row in
                                miniRow(
                                    key: row.model,
                                    value: CtrlStrings.text("deck.modelRow", language: language)
                                        .replacingOccurrences(of: "{0}", with: String(row.calls))
                                        .replacingOccurrences(of: "{1}", with: FocusFieldFormatter.tokens(row.totalTokens))
                                        .replacingOccurrences(of: "{2}", with: String(Int((row.cacheRate * 100).rounded())))
                                )
                            }
                        }
                    }
                    if !snapshot.usageAgents.isEmpty {
                        fold(
                            title: CtrlStrings.text("deck.byAgent", language: language)
                                .replacingOccurrences(of: "{0}", with: String(snapshot.usageAgents.count)),
                            expanded: $expandedAgents
                        ) {
                            ForEach(snapshot.usageAgents) { row in
                                miniRow(
                                    key: row.agentKind,
                                    value: CtrlStrings.text("deck.modelRow", language: language)
                                        .replacingOccurrences(of: "{0}", with: String(row.calls))
                                        .replacingOccurrences(of: "{1}", with: FocusFieldFormatter.tokens(row.totalTokens))
                                        .replacingOccurrences(of: "{2}", with: String(Int((row.cacheRate * 100).rounded())))
                                )
                            }
                        }
                    }
                    if !snapshot.limits.isEmpty || snapshot.tokenBudget != nil || snapshot.maxSteps != nil {
                        fold(title: CtrlStrings.text("deck.limits", language: language), expanded: $expandedLimits) {
                            if let budget = snapshot.tokenBudget {
                                miniRow(key: "tokenBudget", value: String(budget))
                            }
                            if let maxSteps = snapshot.maxSteps {
                                miniRow(key: "maxSteps", value: String(maxSteps))
                            }
                            ForEach(snapshot.limits.keys.sorted(), id: \.self) { key in
                                miniRow(key: key, value: FocusFieldFormatter.jsonText(snapshot.limits[key]))
                            }
                        }
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-telemetry-panel")
    }

    private var averageValue: String {
        guard let avg = snapshot.usage?.avgMs, avg.isFinite else { return "—" }
        return "\(Int(avg.rounded()))ms"
    }

    private func metric(title: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
                .ctrlFont(.micro)
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .lineLimit(1)
            Text(value)
                .font(.system(size: 14, weight: .semibold, design: .monospaced))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .lineLimit(1)
                .minimumScaleFactor(0.75)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private func fold<Content: View>(title: String, expanded: Binding<Bool>, @ViewBuilder content: @escaping () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                expanded.wrappedValue.toggle()
            } label: {
                HStack(spacing: 6) {
                    Text(title)
                        .ctrlFont(.microMedium)
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    Spacer(minLength: 0)
                    Image(systemName: expanded.wrappedValue ? "chevron.up" : "chevron.down")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .accessibilityHidden(true)
                }
                .frame(minHeight: 36)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if expanded.wrappedValue {
                VStack(alignment: .leading, spacing: 4) {
                    content()
                }
            }
        }
    }

    private func miniRow(key: String, value: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Text(key)
                .font(.system(size: 11, weight: .regular, design: .monospaced))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .lineLimit(2)
            Spacer(minLength: 4)
            Text(value)
                .font(.system(size: 11, weight: .regular, design: .monospaced))
                .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                .multilineTextAlignment(.trailing)
                .lineLimit(2)
        }
    }
}

private struct FocusActionsPanel: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    let busy: Bool
    let onAction: (FocusPrimaryAction) -> Void
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        let actions = snapshot.availableActions
        if !actions.isEmpty {
            FocusCard(title: CtrlStrings.text("deck.actions", language: language)) {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(actions, id: \.rawValue) { action in
                        Button {
                            onAction(action)
                        } label: {
                            Text(CtrlStrings.text(action.titleKey, language: language))
                                .ctrlFont(.smallMedium)
                                .foregroundStyle(
                                    CtrlDesign.color(action == .drop ? "danger" : "fg", palette: palette, dark: dark)
                                )
                                .padding(.horizontal, 12)
                                .frame(minHeight: 44)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                        .ctrlNativeGlassButton(.standard)
                        .disabled(busy)
                        .accessibilityIdentifier("focus-action-\(action.rawValue)")
                    }
                }
            }
            .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-actions-panel")
        }
    }
}

private struct FocusReceiptPanel: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    let busy: Bool
    let onAck: () -> Void
    let onViewChat: () -> Void
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        FocusCard(title: CtrlStrings.text("deck.receipt", language: language)) {
            VStack(alignment: .leading, spacing: 8) {
                if snapshot.deliveredAt.isEmpty {
                    Text(
                        CtrlStrings.text(
                            snapshot.isTerminal ? "deck.noReceipt" : "deck.notYetDelivered",
                            language: language
                        )
                    )
                    .ctrlFont(.micro)
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                } else {
                    HStack(spacing: 6) {
                        CtrlStatusDot(token: snapshot.unread ? "accent" : "conn-ok", size: 7)
                        Text(
                            CtrlStrings.text(
                                snapshot.isTerminal
                                    ? (snapshot.unread ? "deck.unreadDelivery" : "deck.readDelivery")
                                    : "deck.delivered",
                                language: language
                            )
                        )
                        .ctrlFont(.smallMedium)
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    }
                    Text(AppFormat.absoluteTime(snapshot.deliveredAt))
                        .font(.system(size: 11, weight: .regular, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    if !snapshot.ackedAt.isEmpty {
                        Text(
                            CtrlStrings.text("deck.readAt", language: language)
                                .replacingOccurrences(of: "{0}", with: AppFormat.absoluteTime(snapshot.ackedAt))
                        )
                        .font(.system(size: 11, weight: .regular, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    }
                }
                if let seq = snapshot.noticeSeq {
                    Button(action: onViewChat) {
                        Text(
                            CtrlStrings.text("deck.viewChatSeq", language: language)
                                .replacingOccurrences(of: "{0}", with: String(seq))
                        )
                        .ctrlFont(.microMedium)
                        .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                        .frame(minHeight: 44)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                if snapshot.unread {
                    Button(action: onAck) {
                        Text(CtrlStrings.text("deck.markRead", language: language))
                            .ctrlFont(.microMedium)
                            .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                            .padding(.horizontal, 10)
                            .frame(minHeight: 44)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .ctrlNativeGlassButton(.standard)
                    .disabled(busy)
                    .accessibilityIdentifier("focus-receipt-ack")
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-receipt-panel")
    }
}

private struct FocusQuestionsCard: View {
    let snapshot: FocusDetailSnapshot
    let focusID: String
    let language: CtrlLanguage
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var drafts: [String: String] = [:]

    var body: some View {
        FocusCard(title: CtrlStrings.text("deck.questions", language: language), count: String(snapshot.openQuestions.count)) {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(snapshot.openQuestions) { question in
                    VStack(alignment: .leading, spacing: 8) {
                        Text(question.text)
                            .ctrlFont(.smallMedium)
                            .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                            .fixedSize(horizontal: false, vertical: true)
                        if !question.options.isEmpty {
                            ForEach(question.options, id: \.self) { option in
                                Button {
                                    Task {
                                        _ = await model.answerQuestion(id: question.id, text: option, focusID: focusID)
                                    }
                                } label: {
                                    Text(option)
                                        .ctrlFont(.small)
                                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                                        .padding(.horizontal, 10)
                                        .frame(minHeight: 44)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .contentShape(Rectangle())
                                }
                                .ctrlNativeGlassButton(.standard)
                                .disabled(model.isFocusActionBusy)
                            }
                        }
                        HStack(spacing: 8) {
                            TextField(
                                CtrlStrings.text("deck.questionPlaceholder", language: language),
                                text: Binding(
                                    get: { drafts[question.id] ?? "" },
                                    set: { drafts[question.id] = $0 }
                                )
                            )
                            .textFieldStyle(.plain)
                            .ctrlFont(.small)
                            .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                            .padding(.horizontal, 10)
                            .frame(minHeight: 44)
                            .background(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .fill(CtrlDesign.card(palette: palette, dark: dark))
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
                            )
                            .accessibilityIdentifier("focus-question-input-\(question.id)")
                            Button {
                                let text = (drafts[question.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                                guard !text.isEmpty else { return }
                                Task {
                                    if await model.answerQuestion(id: question.id, text: text, focusID: focusID) {
                                        drafts[question.id] = ""
                                    }
                                }
                            } label: {
                                Text(CtrlStrings.text("deck.questionReply", language: language))
                                    .ctrlFont(.microMedium)
                                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                                    .padding(.horizontal, 10)
                                    .frame(minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .ctrlNativeGlassButton(.prominent)
                            .disabled(model.isFocusActionBusy)
                            .accessibilityIdentifier("focus-question-answer-\(question.id)")
                        }
                        Button {
                            Task {
                                _ = await model.withdrawQuestion(id: question.id, focusID: focusID)
                            }
                        } label: {
                            Text(CtrlStrings.text("deck.questionWithdraw", language: language))
                                .ctrlFont(.microMedium)
                                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                                .frame(minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(model.isFocusActionBusy)
                    }
                    .padding(.vertical, 4)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-questions-card")
    }
}
#else
struct FocusDetailPlaceholder {}
#endif

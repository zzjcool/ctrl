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

    private var language: CtrlLanguage {
        model.effectiveLanguage
    }

    var body: some View {
        Group {
            if let snapshot {
                loadedContent(snapshot: snapshot)
            } else if let error = model.focusDetailError, !error.isEmpty {
                errorContent(message: error)
            } else if model.isLoadingFocusDetail || model.focusDetailItem?.id != focusID {
                loadingContent
            } else {
                errorContent(message: model.localized("errors.generic"))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(CtrlDesign.page(palette: palette, dark: dark))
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
                            FocusRibbonCard(snapshot: snapshot, layout: layout, language: language)
                        }
                        .padding(.horizontal, FocusDeckMetrics.horizontalPadding)
                        .padding(.top, 12)

                        Section {
                            deckBody(snapshot: snapshot, layout: layout)
                                .padding(.horizontal, FocusDeckMetrics.horizontalPadding)
                                .padding(.top, 12)
                                .padding(.bottom, isDrawer ? 40 : 32)
                        } header: {
                            tabsBar(snapshot: snapshot)
                                .padding(.horizontal, FocusDeckMetrics.horizontalPadding)
                                .background(CtrlDesign.page(palette: palette, dark: dark))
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
            HStack(spacing: 8) {
                if !isDrawer, onBack != nil {
                    CtrlSkeletonBlock(height: 36, width: 36, radius: 8)
                }
                CtrlSkeletonBlock(height: 36, width: 130, radius: 8)
                Spacer(minLength: 4)
                CtrlSkeletonBlock(height: 36, width: 96, radius: 8)
                CtrlSkeletonBlock(height: 36, width: 76, radius: 8)
            }
            .padding(.horizontal, FocusDeckMetrics.horizontalPadding)
            .frame(height: FocusDeckMetrics.topbarHeight)
            .overlay(alignment: .bottom) {
                Rectangle()
                    .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                    .frame(height: 1)
                    .padding(.horizontal, FocusDeckMetrics.horizontalPadding)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    CtrlSkeletonBlock(height: 24, width: 160)
                    CtrlSkeletonBlock(height: 28, width: 260)
                    CtrlSkeletonBlock(height: 12, width: 200)
                    skeletonCard(height: 120)
                    skeletonCard(height: 76)
                    skeletonCard(height: 160)
                }
                .padding(.horizontal, FocusDeckMetrics.horizontalPadding)
                .padding(.top, 12)
                .padding(.bottom, 32)
            }
            .ctrlScrollEdgeEffect()
        }
        .background(CtrlDesign.page(palette: palette, dark: dark))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(model.localized("deck.loadingDetail")))
    }

    private func skeletonCard(height: CGFloat) -> some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return VStack(alignment: .leading, spacing: 8) {
            CtrlSkeletonBlock(height: 12, width: 80)
            CtrlSkeletonBlock(height: 10)
            CtrlSkeletonBlock(height: 10, width: 180)
        }
        .padding(12)
        .frame(maxWidth: .infinity, minHeight: height, alignment: .topLeading)
        .background(shape.fill(CtrlDesign.page(palette: palette, dark: dark)))
        .overlay(shape.strokeBorder(CtrlDesign.color("line-strong", palette: palette, dark: dark), lineWidth: 1))
    }

    private func errorContent(message: String) -> some View {
        VStack(spacing: 0) {
            topbar(snapshot: nil, layout: .narrow)
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    Text(model.localized("deck.errorTitle"))
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    Text(message)
                        .font(.system(size: 14))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .fixedSize(horizontal: false, vertical: true)
                    Button {
                        Task { await model.loadFocusDetail(id: focusID) }
                    } label: {
                        Text(model.localized("deck.retry"))
                    }
                    .buttonStyle(FocusFlatButtonStyle(kind: .primary, height: 36))
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .fill(CtrlDesign.page(palette: palette, dark: dark))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .strokeBorder(CtrlDesign.color("line-strong", palette: palette, dark: dark), lineWidth: 1)
                )
                .padding(FocusDeckMetrics.horizontalPadding)
            }
        }
        .background(CtrlDesign.page(palette: palette, dark: dark))
    }

    // MARK: - Topbar

    private func topbar(snapshot: FocusDetailSnapshot?, layout: FocusDeckLayout) -> some View {
        HStack(spacing: 4) {
            if !isDrawer, let onBack {
                Button(action: onBack) {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 14, weight: .semibold))
                        .frame(width: 36, height: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(
                    FocusFlatButtonStyle(
                        kind: .quiet,
                        height: 36,
                        minWidth: 36,
                        horizontalPadding: 0,
                        fontWeight: .semibold
                    )
                )
                .accessibilityLabel(Text(model.localized("deck.backToList")))
                .accessibilityIdentifier("focus-detail-back")
            }

            Button {
                CtrlPasteboard.copy(focusID)
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "doc.on.doc")
                        .font(.system(size: 12, weight: .medium))
                        .accessibilityHidden(true)
                    Text(shortFocusID)
                        .font(.system(size: 14, weight: .medium, design: .monospaced))
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            .buttonStyle(
                FocusFlatButtonStyle(
                    kind: .quiet,
                    height: 36,
                    horizontalPadding: 12,
                    fontWeight: .medium
                )
            )
            .accessibilityLabel(
                Text(
                    model.localized("deck.copyIdFull")
                        .replacingOccurrences(of: "{0}", with: focusID)
                )
            )
            .accessibilityIdentifier("focus-detail-copy-id")

            Spacer(minLength: 4)

            if !isDrawer, layout != .narrow {
                Button {
                    switchTab(.talk)
                } label: {
                    Text(model.localized("deck.tab.talk"))
                }
                .buttonStyle(
                    FocusFlatButtonStyle(
                        kind: .quiet,
                        height: 36,
                        horizontalPadding: 12,
                        fontWeight: .medium
                    )
                )
                .accessibilityLabel(Text(model.localized("deck.chatWithAgent")))
                .accessibilityIdentifier("focus-topbar-chat")
            }

            Button {
                if let snapshot { onPresentFields?(snapshot) }
            } label: {
                HStack(spacing: 4) {
                    Text(model.localized("deck.allFields"))
                    Text(String(FocusFieldsCatalog.canonicalFieldCount))
                        .font(.system(size: 12, weight: .regular, design: .monospaced))
                }
            }
            .buttonStyle(
                FocusFlatButtonStyle(
                    kind: .quiet,
                    height: 36,
                    horizontalPadding: 12,
                    fontWeight: .medium
                )
            )
            .disabled(snapshot == nil)
            .accessibilityLabel(Text(model.localized("deck.openAllFields")))
            .accessibilityIdentifier("focus-detail-all-fields")

            if let snapshot, let primary = snapshot.primaryAction {
                Button {
                    handlePrimary(primary, snapshot: snapshot)
                } label: {
                    Text(model.localized(primary.titleKey))
                }
                .buttonStyle(
                    FocusFlatButtonStyle(
                        kind: .primary,
                        height: 36,
                        horizontalPadding: 12,
                        fontWeight: .semibold
                    )
                )
                .disabled(model.isFocusActionBusy)
                .accessibilityIdentifier("focus-detail-primary")
            }
        }
        .padding(.horizontal, FocusDeckMetrics.horizontalPadding)
        .frame(height: FocusDeckMetrics.topbarHeight)
        .background(CtrlDesign.page(palette: palette, dark: dark))
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                .frame(height: 1)
                .padding(.horizontal, FocusDeckMetrics.horizontalPadding)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-detail-topbar")
    }

    private var shortFocusID: String {
        let value = focusID.trimmingCharacters(in: .whitespacesAndNewlines)
        return value.count > 12 ? String(value.prefix(12)) : value
    }

    // MARK: - Headline

    private func headline(snapshot: FocusDetailSnapshot) -> some View {
        let taskText = snapshot.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let showTaskInline = !taskText.isEmpty && taskText.count <= 240
        let pathText = snapshot.cwd.isEmpty ? snapshot.repo : snapshot.cwd
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                FocusStatusChip(
                    label: snapshot.statusDisplayLabel(language: language),
                    token: badgeToken(snapshot),
                    pulsing: snapshot.state == "doing" || snapshot.actorStatus == "running"
                )
                .accessibilityIdentifier("focus-detail-badge")
                if !snapshot.roleDisplay.isEmpty {
                    FocusTagChip(
                        kind: .role,
                        label: snapshot.roleDisplay,
                        value: snapshot.roleDisplay,
                        language: language,
                        maxWidth: 112
                    )
                }
                if !snapshot.machineChipLabel.isEmpty {
                    FocusTagChip(
                        kind: .machine,
                        label: snapshot.machineChipLabel,
                        value: snapshot.machineChipLabel,
                        language: language,
                        maxWidth: 160
                    )
                }
                Spacer(minLength: 0)
            }
            .frame(minHeight: 24)

            HStack(spacing: 8) {
                if !pathText.isEmpty {
                    FocusTagChip(
                        kind: .cwd,
                        label: snapshot.cwdShort(max: 36),
                        value: pathText,
                        language: language,
                        maxWidth: 216
                    )
                }
                Button {
                    switchTab(.talk)
                } label: {
                    HStack(spacing: 4) {
                        Text(model.localized("deck.chatWithAgent"))
                            .font(.system(size: 12, weight: .medium))
                        Image(systemName: "arrow.right")
                            .font(.system(size: 10, weight: .semibold))
                            .accessibilityHidden(true)
                    }
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("focus-chat-link")
                Spacer(minLength: 0)
            }

            Text(snapshot.title)
                .font(.system(size: 20, weight: .semibold))
                .lineSpacing(2)
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("focus-detail-title")

            metaLine(snapshot)

            if snapshot.isStopped {
                let stoppedReason = snapshot.reason.trimmingCharacters(in: .whitespacesAndNewlines)
                let stoppedWhy = snapshot.why.trimmingCharacters(in: .whitespacesAndNewlines)
                let reasonText = stoppedReason.isEmpty ? stoppedWhy : stoppedReason
                if !reasonText.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(model.localized("deck.meta.stopReason"))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        Text(reasonText)
                            .font(.system(size: 12, weight: .regular, design: .monospaced))
                            .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                            .accessibilityIdentifier("focus-detail-stop-reason")
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(CtrlDesign.inset(palette: palette, dark: dark))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
                    )
                }
            }

            if !snapshot.cwd.isEmpty {
                Text(snapshot.cwd)
                    .font(.system(size: 12, weight: .regular, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
                    .accessibilityLabel(Text(snapshot.cwd))
            }

            if showTaskInline {
                FocusMarkdownView(
                    text: snapshot.text,
                    fontSize: 16,
                    lineHeightFactor: 1.6,
                    headingSize: 17,
                    inlineCodeSize: 13,
                    fenceFontSize: 12.5,
                    blockSpacing: 8,
                    language: language
                )
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func badgeToken(_ snapshot: FocusDetailSnapshot) -> String {
        switch snapshot.state {
        case "doing":
            return "accent"
        case "blocked", "review", "waiting":
            return "conn-warn"
        case "done":
            return "conn-ok"
        case "failed":
            return "danger"
        case "stopped":
            return "fg-faint"
        default:
            return "fg-faint"
        }
    }

    private func metaLine(_ snapshot: FocusDetailSnapshot) -> some View {
        let muted = CtrlDesign.color("fg-muted", palette: palette, dark: dark)
        let valueColor = CtrlDesign.color("fg-body", palette: palette, dark: dark)
        var result = Text("")
        var first = true
        func appendPart(_ key: String, _ value: String) {
            if !first {
                result = result + Text("   ").foregroundStyle(muted)
            }
            first = false
            result = result
                + Text("\(key) ")
                    .font(.system(size: 12))
                    .foregroundStyle(muted)
                + Text(value)
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(valueColor)
        }
        if !snapshot.source.isEmpty {
            appendPart(model.localized("deck.source"), snapshot.source)
        }
        let updated = snapshot.updatedAt.isEmpty
            ? "—"
            : AppFormat.relativeTime(snapshot.updatedAt, language: language)
        appendPart(model.localized("deck.updated"), updated)
        let machine = snapshot.machineChipLabel
        if !machine.isEmpty {
            appendPart(model.localized("deck.meta.machine"), machine)
        }
        return result
            .font(.system(size: 12))
            .lineSpacing(2)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: - Tabs / deck body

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
        switch layout {
        case .narrow:
            narrowBody(snapshot: snapshot)
        case .compact:
            compactBody(snapshot: snapshot)
        case .wide:
            wideBody(snapshot: snapshot)
        }
    }

    private func narrowBody(snapshot: FocusDetailSnapshot) -> some View {
        VStack(alignment: .leading, spacing: FocusDeckMetrics.sectionSpacing) {
            mainColumn(snapshot: snapshot, layout: .narrow)
            if currentTab == .run {
                FocusWorkersPanel(snapshot: snapshot, language: language)
                rightColumn(snapshot: snapshot, layout: .narrow)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func compactBody(snapshot: FocusDetailSnapshot) -> some View {
        VStack(alignment: .leading, spacing: FocusDeckMetrics.sectionSpacing) {
            HStack(alignment: .top, spacing: FocusDeckMetrics.sectionSpacing) {
                VStack(alignment: .leading, spacing: FocusDeckMetrics.sectionSpacing) {
                    FocusSignalsPanel(snapshot: snapshot, language: language)
                    FocusWorkersPanel(snapshot: snapshot, language: language)
                }
                .frame(width: 200)
                mainColumn(snapshot: snapshot, layout: .compact)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if currentTab == .run {
                HStack(alignment: .top, spacing: FocusDeckMetrics.sectionSpacing) {
                    FocusTelemetryPanel(snapshot: snapshot, language: language)
                        .frame(maxWidth: .infinity, alignment: .topLeading)
                    VStack(alignment: .leading, spacing: FocusDeckMetrics.sectionSpacing) {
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
                    .frame(maxWidth: .infinity, alignment: .topLeading)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func wideBody(snapshot: FocusDetailSnapshot) -> some View {
        HStack(alignment: .top, spacing: FocusDeckMetrics.sectionSpacing) {
            VStack(alignment: .leading, spacing: FocusDeckMetrics.sectionSpacing) {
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
        VStack(alignment: .leading, spacing: FocusDeckMetrics.sectionSpacing) {
            if let error = model.focusActionError, !error.isEmpty {
                actionErrorBanner(error)
            }
            if shouldShowQuestions(snapshot) {
                FocusQuestionsCard(snapshot: snapshot, focusID: focusID, language: language)
            }
            switch currentTab {
            case .deliver:
                FocusDeliverTab(snapshot: snapshot, language: language)
            case .evidence:
                FocusEvidenceTab(snapshot: snapshot, language: language)
            case .talk:
                FocusTalkTab(snapshot: snapshot, focusID: focusID, language: language)
            case .run:
                FocusRunSections(
                    snapshot: snapshot,
                    language: language,
                    pool: model.focuses,
                    currentTab: $currentTab
                )
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func shouldShowQuestions(_ snapshot: FocusDetailSnapshot) -> Bool {
        guard !snapshot.questions.isEmpty else { return false }
        if snapshot.isStopped { return false }
        if !snapshot.isTerminal && !snapshot.openQuestions.isEmpty { return true }
        if currentTab == .talk { return true }
        return (snapshot.state == "blocked" && snapshot.needsHuman) || snapshot.state == "waiting"
    }

    private func rightColumn(snapshot: FocusDetailSnapshot, layout: FocusDeckLayout) -> some View {
        VStack(alignment: .leading, spacing: FocusDeckMetrics.sectionSpacing) {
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

    private func actionErrorBanner(_ message: String) -> some View {
        let danger = CtrlDesign.color("danger", palette: palette, dark: dark)
        return HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(danger)
                .accessibilityHidden(true)
            Text(message)
                .font(.system(size: 12))
                .foregroundStyle(danger)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(CtrlDesign.page(palette: palette, dark: dark))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(danger.opacity(dark ? 0.55 : 0.35), lineWidth: 1)
        )
    }

    // MARK: - Actions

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
        handlePrimary(action, snapshot: snapshot)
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

// MARK: - Small chips / ribbon / tabs

private struct FocusStatusChip: View {
    let label: String
    let token: String
    var pulsing: Bool = false
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        HStack(spacing: 4) {
            CtrlStatusDot(token: token, size: 8, pulsing: pulsing)
            Text(label)
                .font(.system(size: 12, weight: .semibold))
                .lineLimit(1)
        }
        .foregroundStyle(
            CtrlDesign.color(token == "accent" ? "fg-body" : "fg-muted", palette: palette, dark: dark)
        )
        .padding(.horizontal, 8)
        .frame(height: 24)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(Color.clear)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
        )
        .fixedSize(horizontal: true, vertical: false)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(label))
    }
}

private struct FocusChipText: View {
    let text: String
    let mono: Bool
    let maxWidth: CGFloat
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        Text(text)
            .font(.system(size: 12, weight: mono ? .regular : .medium, design: mono ? .monospaced : .default))
            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
            .lineLimit(1)
            .truncationMode(.tail)
            .padding(.horizontal, 8)
            .frame(height: 24)
            .frame(maxWidth: maxWidth, alignment: .leading)
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
            )
            .fixedSize(horizontal: false, vertical: true)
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
        let percent: Int
    }

    private var cells: [Cell] {
        var dirty: [String] = []
        if snapshot.unread { dirty.append(model.localized("deck.unread")) }
        if snapshot.state == "blocked" && snapshot.needsHuman { dirty.append(model.localized("deck.waitingForAnswer")) }
        if snapshot.actorStatus == "running" { dirty.append(model.localized("deck.running")) }
        let statusSub = dirty.isEmpty ? (snapshot.state.isEmpty ? "—" : snapshot.state) : dirty.joined(separator: " · ")

        let stage = snapshot.stageProgress
        let stageValue = stage?.valueText ?? (snapshot.stageCurrent.isEmpty ? "—" : snapshot.stageCurrent)
        let stageSub = stage.map { "\($0.percent)%" } ?? ""

        let usage = snapshot.usage
        let stepsText: String
        if let steps = usage?.steps {
            stepsText = model.localized("deck.stepsRun").replacingOccurrences(of: "{0}", with: String(steps))
        } else if let calls = usage?.calls {
            stepsText = FocusDeckText.pick(language, zh: "\(calls) 次调用", en: "\(calls) calls")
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

        let updated = snapshot.updatedAt.isEmpty
            ? "—"
            : AppFormat.relativeTime(snapshot.updatedAt, language: language)
        let updatedSub = snapshot.updatedAt.isEmpty ? "" : AppFormat.absoluteTime(snapshot.updatedAt)
        let role = snapshot.roleDisplay.isEmpty ? "—" : snapshot.roleDisplay
        let roleSub = !snapshot.modelName.isEmpty ? snapshot.modelName : snapshot.actorStatus

        return [
            Cell(
                id: "status",
                label: model.localized("deck.status"),
                value: snapshot.statusDisplayLabel(language: language),
                sub: statusSub,
                percent: 0
            ),
            Cell(
                id: "stage",
                label: model.localized("deck.stage"),
                value: stageValue,
                sub: stageSub,
                percent: stage?.percent ?? 0
            ),
            Cell(
                id: "run",
                label: model.localized("deck.run"),
                value: stepsText,
                sub: runSub,
                percent: 0
            ),
            Cell(
                id: "updated",
                label: model.localized("deck.updated"),
                value: updated,
                sub: updatedSub,
                percent: 0
            ),
            Cell(
                id: "role",
                label: model.localized("deck.role"),
                value: role,
                sub: roleSub,
                percent: 0
            )
        ]
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        Group {
            switch layout {
            case .narrow:
                narrowRibbon
            case .compact:
                horizontalRibbon(Array(cells.prefix(3)))
            case .wide:
                horizontalRibbon(cells)
            }
        }
        .background(shape.fill(CtrlDesign.page(palette: palette, dark: dark)))
        .overlay(
            shape.strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
                .allowsHitTesting(false)
        )
        .clipShape(shape)
        .accessibilityElement(children: .contain)
    }

    private var narrowRibbon: some View {
        let stage = cells.first(where: { $0.id == "stage" })
        let status = cells.first(where: { $0.id == "status" })
        let run = cells.first(where: { $0.id == "run" })
        return VStack(spacing: 0) {
            if let stage {
                narrowStageRow(stage)
            }
            Rectangle()
                .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                .frame(height: 1)
            HStack(spacing: 0) {
                if let status {
                    narrowCell(status, height: 77)
                }
                Rectangle()
                    .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                    .frame(width: 1, height: 77)
                if let run {
                    narrowCell(run, height: 77)
                }
            }
        }
    }

    private func narrowStageRow(_ cell: Cell) -> some View {
        let percent = max(0, min(100, cell.percent))
        return HStack(spacing: 8) {
            ZStack {
                Circle()
                    .stroke(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 2.5)
                Circle()
                    .trim(from: 0, to: max(0.001, CGFloat(percent) / 100.0))
                    .stroke(
                        CtrlDesign.color("accent", palette: palette, dark: dark),
                        style: StrokeStyle(lineWidth: 2.5, lineCap: .round)
                    )
                    .rotationEffect(.degrees(-90))
            }
            .frame(width: 24, height: 24)
            .accessibilityHidden(true)

            Text(cell.label)
                .font(.system(size: 12, weight: .regular))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .lineLimit(1)
            Text(cell.value)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            Spacer(minLength: 4)
            if !cell.sub.isEmpty {
                Text(cell.sub)
                    .font(.system(size: 12, weight: .regular, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .lineLimit(1)
            }
            Image(systemName: "chevron.down")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                .accessibilityHidden(true)
        }
        .padding(.horizontal, 12)
        .frame(height: 36)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text("\(cell.label), \(cell.value), \(cell.sub)"))
    }

    private func narrowCell(_ cell: Cell, height: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(cell.label)
                .font(.system(size: 12, weight: .regular))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .lineLimit(1)
            Text(cell.value)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            if !cell.sub.isEmpty {
                Text(cell.sub)
                    .font(.system(size: 12, weight: .regular, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
        }
        .padding(.vertical, 8)
        .padding(.horizontal, 12)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .frame(height: height, alignment: .topLeading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text("\(cell.label), \(cell.value)"))
    }

    private func horizontalRibbon(_ list: [Cell]) -> some View {
        HStack(alignment: .top, spacing: 0) {
            ForEach(Array(list.enumerated()), id: \.element.id) { index, cell in
                if index > 0 {
                    Rectangle()
                        .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                        .frame(width: 1)
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text(cell.label)
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .lineLimit(1)
                    Text(cell.value)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                    if !cell.sub.isEmpty {
                        Text(cell.sub)
                            .font(.system(size: 12, weight: .regular, design: .monospaced))
                            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                            .lineLimit(1)
                            .minimumScaleFactor(0.75)
                    }
                }
                .padding(.vertical, 8)
                .padding(.horizontal, 12)
                .frame(maxWidth: .infinity, alignment: .topLeading)
                .frame(minHeight: 77, alignment: .topLeading)
                .accessibilityElement(children: .combine)
                .accessibilityLabel(Text("\(cell.label), \(cell.value)"))
            }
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

    var body: some View {
        HStack(spacing: 4) {
            ForEach(FocusDetailTab.allCases) { tab in
                tabButton(tab)
            }
            Spacer(minLength: 0)
        }
        .frame(height: FocusDeckMetrics.tabHeight)
        .background(alignment: .bottom) {
            ZStack(alignment: .bottom) {
                CtrlDesign.page(palette: palette, dark: dark)
                Rectangle()
                    .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                    .frame(height: 1)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text(CtrlStrings.text("focus.detail", language: language)))
    }

    private func tabButton(_ tab: FocusDetailTab) -> some View {
        let selected = selection == tab
        let label = CtrlStrings.text(tab.titleKey, language: language)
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
                        .font(.system(size: 12, weight: .regular, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 12)
            .frame(height: FocusDeckMetrics.tabHeight)
            .frame(minWidth: 44)
            .contentShape(Rectangle())
            .overlay(alignment: .bottom) {
                Rectangle()
                    .fill(selected ? CtrlDesign.color("accent", palette: palette, dark: dark) : Color.clear)
                    .frame(height: 2)
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(label))
        .accessibilityValue(Text(count ?? ""))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("focus-tab-\(tab.rawValue)")
    }
}

// MARK: - Deliver tab

private struct FocusDeliverTab: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        VStack(alignment: .leading, spacing: FocusDeckMetrics.sectionSpacing) {
            if !snapshot.deliverable.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                deliverableCard
            }
            if snapshot.text.trimmingCharacters(in: .whitespacesAndNewlines).count > 240 {
                FocusTaskFoldCard(snapshot: snapshot, language: language)
            }
            if hasProgress {
                FocusProgressCard(snapshot: snapshot, language: language)
            }
            if !snapshot.goal.isEmpty,
               snapshot.goal.trimmingCharacters(in: .whitespacesAndNewlines)
                != snapshot.text.trimmingCharacters(in: .whitespacesAndNewlines) {
                FocusSectionCard(title: CtrlStrings.text("deck.goal", language: language)) {
                    FocusMarkdownView(
                        text: snapshot.goal,
                        fontSize: 16,
                        lineHeightFactor: 1.7,
                        headingSize: 17,
                        inlineCodeSize: 13,
                        fenceFontSize: 12.5,
                        blockSpacing: 8,
                        language: language
                    )
                }
            }
            if !snapshot.checks.isEmpty || snapshot.deployRequired {
                FocusChecksCard(snapshot: snapshot, language: language)
            }
            if !snapshot.evidence.isEmpty {
                FocusEvidenceCard(snapshot: snapshot, language: language)
            }
        }
    }

    private var hasProgress: Bool {
        snapshot.stageProgress != nil
            || !snapshot.stageSummary.isEmpty
            || !snapshot.stageCurrent.isEmpty
            || !snapshot.actorState.isEmpty
            || !snapshot.actorStatus.isEmpty
            || snapshot.usageValue != nil
            || !snapshot.modelName.isEmpty
    }

    private var deliverableCard: some View {
        let text = snapshot.deliverable.trimmingCharacters(in: .whitespacesAndNewlines)
        return FocusSectionCard(
            title: CtrlStrings.text("deck.deliverable", language: language),
            copyAction: text.isEmpty ? nil : { CtrlPasteboard.copy(snapshot.deliverable) },
            copyLabel: CtrlStrings.text("deck.copy", language: language),
            copyA11yLabel: CtrlStrings.text("deck.copyFull", language: language)
                .replacingOccurrences(of: "{0}", with: CtrlStrings.text("deck.deliverable", language: language))
        ) {
            VStack(alignment: .leading, spacing: 12) {
                if text.isEmpty {
                    Text(CtrlStrings.text("deck.noDeliverable", language: language))
                        .font(.system(size: 12))
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                } else {
                    FocusMarkdownView(
                        text: snapshot.deliverable,
                        fontSize: 16,
                        lineHeightFactor: 1.7,
                        headingSize: 17,
                        inlineCodeSize: 13,
                        fenceFontSize: 12.5,
                        blockSpacing: 8,
                        language: language
                    )
                    if let preview = FocusHTMLPreview.reference(in: snapshot.deliverable) {
                        FocusHTMLPreviewCard(
                            reference: preview,
                            label: CtrlStrings.text("deck.htmlPreview", language: language),
                            copyLabel: CtrlStrings.text("deck.copy", language: language)
                        )
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-deliverable-card")
    }
}

private struct FocusTaskFoldCard: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expanded = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.quick)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: 8) {
                    Text(CtrlStrings.text("deck.fullTask", language: language))
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    Spacer(minLength: 0)
                    Image(systemName: expanded ? "chevron.up" : "chevron.down")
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
            if expanded {
                Rectangle()
                    .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                    .frame(height: 1)
                FocusMarkdownView(
                    text: snapshot.text,
                    fontSize: 16,
                    lineHeightFactor: 1.7,
                    headingSize: 17,
                    inlineCodeSize: 13,
                    fenceFontSize: 12.5,
                    blockSpacing: 8,
                    language: language
                )
                .padding(12)
            }
        }
        .background(shape.fill(CtrlDesign.page(palette: palette, dark: dark)))
        .overlay(shape.strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1))
        .clipShape(shape)
    }
}

private struct FocusProgressCard: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        FocusSectionCard(title: CtrlStrings.text("deck.progress", language: language)) {
            VStack(alignment: .leading, spacing: 8) {
                progressLine
                if !snapshot.stageSummary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    FocusMarkdownView(
                        text: snapshot.stageSummary,
                        fontSize: 14,
                        lineHeightFactor: 1.65,
                        headingSize: 15,
                        inlineCodeSize: 12,
                        fenceFontSize: 12,
                        blockSpacing: 6,
                        language: language
                    )
                }
                if let progress = snapshot.stageProgress {
                    stageBar(progress)
                    stageStatus(progress)
                } else if !snapshot.stageCurrent.isEmpty {
                    Text(snapshot.stageCurrent)
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                }
            }
        }
    }

    @ViewBuilder
    private var progressLine: some View {
        let hasActor = !snapshot.actorState.isEmpty || !snapshot.actorStatus.isEmpty
        let stat = progressStat
        if hasActor || stat != nil || !snapshot.modelName.isEmpty {
            HStack(alignment: .center, spacing: 8) {
                if hasActor {
                    CtrlStatusDot(
                        token: dotToken,
                        size: 8,
                        pulsing: snapshot.actorStatus == "running" && !snapshot.isTerminal
                    )
                    Text(actorWord)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                        .lineLimit(1)
                }
                if let stat {
                    Text(stat)
                        .font(.system(size: 12, weight: .regular, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                }
                Spacer(minLength: 0)
            }
            if !snapshot.modelName.isEmpty {
                Text(snapshot.modelName)
                    .font(.system(size: 12, weight: .regular, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .lineLimit(1)
            }
        }
    }

    private var dotToken: String {
        if snapshot.actorStatus == "running" && !snapshot.isTerminal { return "accent" }
        return snapshot.stateToken
    }

    private var progressStat: String? {
        guard snapshot.usageValue != nil else { return nil }
        let steps = snapshot.usage?.steps ?? 0
        let tokens = snapshot.totalTokens
        let cache = Int((snapshot.cacheRate * 100).rounded())
        var parts: [String] = []
        if snapshot.usage?.steps != nil {
            parts.append(
                CtrlStrings.text("deck.stepsRun", language: language)
                    .replacingOccurrences(of: "{0}", with: String(steps))
            )
        }
        if tokens > 0 {
            parts.append("\(FocusFieldFormatter.tokens(tokens)) Token")
            parts.append(
                FocusDeckText.pick(language, zh: "缓存 \(cache)%", en: "cache \(cache)%")
            )
        } else if let calls = snapshot.usage?.calls {
            parts.append(FocusDeckText.pick(language, zh: "\(calls) 次调用", en: "\(calls) calls"))
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private var actorWord: String {
        switch snapshot.actorState {
        case "queued":
            return CtrlStrings.text("deck.state.queued", language: language)
        case "waiting_human":
            return snapshot.needsHuman
                ? CtrlStrings.text("deck.waitingForAnswer", language: language)
                : FocusListString.statusBlockedFallback.text(language)
        case "stopped":
            return FocusListString.statusStopped.text(language)
        case "done":
            return CtrlStrings.text("deck.state.done", language: language)
        case "dropped":
            return CtrlStrings.text("deck.state.dropped", language: language)
        case "active":
            if snapshot.actorStatus == "running" {
                return CtrlStrings.text("deck.running", language: language)
            }
            if snapshot.actorStatus == "idle" {
                return FocusDeckText.pick(language, zh: "空闲", en: "Idle")
            }
            return snapshot.actorStatus.isEmpty
                ? CtrlStrings.text("deck.state.doing", language: language)
                : snapshot.actorStatus
        default:
            return snapshot.actorStatus.isEmpty
                ? snapshot.statusDisplayLabel(language: language)
                : snapshot.actorStatus
        }
    }

    private func stageBar(_ progress: FocusStageProgress) -> some View {
        HStack(alignment: .top, spacing: 4) {
            ForEach(Array(progress.names.enumerated()), id: \.offset) { index, name in
                let done = index < progress.index
                let current = index == progress.index
                VStack(alignment: .leading, spacing: 4) {
                    RoundedRectangle(cornerRadius: 2, style: .continuous)
                        .fill(
                            done || current
                                ? CtrlDesign.color("accent", palette: palette, dark: dark)
                                : CtrlDesign.color("line-strong", palette: palette, dark: dark)
                        )
                        .frame(height: 4)
                    Text(name)
                        .font(.system(size: 12, weight: current ? .semibold : .regular))
                        .foregroundStyle(
                            CtrlDesign.color(
                                current ? "accent" : (done ? "fg-body" : "fg-faint"),
                                palette: palette,
                                dark: dark
                            )
                        )
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .center)
                }
                .frame(maxWidth: .infinity, alignment: .top)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func stageStatus(_ progress: FocusStageProgress) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(progress.currentName)
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                .lineLimit(1)
            Spacer(minLength: 4)
            Text("\(progress.percent)%")
                .font(.system(size: 12, weight: .regular, design: .monospaced))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
        }
    }
}

private struct FocusChecksCard: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        FocusSectionCard(
            title: CtrlStrings.text("deck.acceptance", language: language),
            count: snapshot.checks.isEmpty ? nil : String(snapshot.checks.count)
        ) {
            VStack(alignment: .leading, spacing: 8) {
                if snapshot.checks.isEmpty {
                    Text(CtrlStrings.text("deck.noChecks", language: language))
                        .font(.system(size: 12))
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                }
                ForEach(Array(snapshot.checks.enumerated()), id: \.offset) { _, check in
                    checkRow(check)
                }
                if snapshot.deployRequired {
                    Text(CtrlStrings.text("deck.deployRequired", language: language))
                        .font(.system(size: 12))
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
        let target = primary.isEmpty ? nil : (check.run ?? check.path ?? check.url ?? check.sha)
        let expect = check.expect?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if !kind.isEmpty {
                    Text(checkKindLabel(kind))
                        .font(.system(size: 12, weight: .medium, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                        .lineLimit(1)
                        .frame(minWidth: 32, alignment: .leading)
                }
                FocusInlineTextView(
                    raw: label,
                    fontSize: 14,
                    weight: .semibold,
                    colorToken: "fg"
                )
            }
            if let target, !target.isEmpty {
                Text(target)
                    .font(.system(size: 12, weight: .regular, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 2)
                    .background(
                        RoundedRectangle(cornerRadius: 4, style: .continuous)
                            .fill(CtrlDesign.inset(palette: palette, dark: dark))
                    )
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if !expect.isEmpty {
                Text("=> \(expect)")
                    .font(.system(size: 12, weight: .regular, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .combine)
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

private struct FocusEvidenceTab: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        VStack(alignment: .leading, spacing: FocusDeckMetrics.sectionSpacing) {
            if !snapshot.checks.isEmpty || snapshot.deployRequired {
                FocusChecksCard(snapshot: snapshot, language: language)
            }
            if snapshot.evidence.isEmpty {
                FocusSectionCard(title: CtrlStrings.text("deck.evidence", language: language)) {
                    Text(CtrlStrings.text("deck.noEvidence", language: language))
                        .font(.system(size: 12))
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                }
            } else {
                FocusEvidenceCard(snapshot: snapshot, language: language)
            }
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

    private var visibleCount: Int {
        expanded ? snapshot.evidence.count : min(4, snapshot.evidence.count)
    }

    var body: some View {
        FocusSectionCard(
            title: CtrlStrings.text("deck.evidence", language: language),
            count: String(snapshot.evidence.count),
            copyAction: snapshot.evidence.isEmpty ? nil : { CtrlPasteboard.copy(evidenceText) },
            copyLabel: CtrlStrings.text("deck.copy", language: language),
            copyA11yLabel: CtrlStrings.text("deck.copyFull", language: language)
                .replacingOccurrences(of: "{0}", with: CtrlStrings.text("deck.evidence", language: language))
        ) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(snapshot.evidence.enumerated()), id: \.element.id) { index, entry in
                    if index < visibleCount {
                        evidenceRow(index: index, entry: entry)
                        if index < visibleCount - 1 {
                            Rectangle()
                                .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                                .frame(height: 1)
                                .padding(.vertical, 8)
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
                        .font(.system(size: 14, weight: .medium))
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
        HStack(alignment: .top, spacing: 8) {
            Text(String(format: "%02d", index + 1))
                .font(.system(size: 12, weight: .medium, design: .monospaced))
                .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                .frame(width: 22, alignment: .leading)
                .padding(.top, 2)
            if let text = entry.text {
                FocusMarkdownView(
                    text: text,
                    fontSize: 14,
                    lineHeightFactor: 1.65,
                    headingSize: 15,
                    inlineCodeSize: 12,
                    fenceFontSize: 12,
                    blockSpacing: 6,
                    language: language
                )
            } else if let kind = entry.refKind, let refId = entry.refId {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(kind)
                        .font(.system(size: 12, weight: .medium, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .padding(.horizontal, 8)
                        .frame(height: 22)
                        .background(
                            RoundedRectangle(cornerRadius: 4, style: .continuous)
                                .fill(CtrlDesign.inset(palette: palette, dark: dark))
                        )
                    Text(refId)
                        .font(.system(size: 12, weight: .medium, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .textSelection(.enabled)
                    Spacer(minLength: 4)
                    Button {
                        CtrlPasteboard.copy(refId)
                    } label: {
                        Text(CtrlStrings.text("deck.copy", language: language))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                            .padding(.horizontal, 4)
                            .frame(minHeight: 32)
                            .frame(minWidth: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(
                        Text(FocusDeckText.pick(language, zh: "复制 \(kind)", en: "Copy \(kind)"))
                    )
                }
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
        guard let match = regex.firstMatch(in: text, options: [], range: range),
              let swiftRange = Range(match.range, in: text) else {
            return nil
        }
        return String(text[swiftRange])
    }
}

private struct FocusHTMLPreviewCard: View {
    let reference: String
    let label: String
    let copyLabel: String
    @Environment(AppModel.self) private var model
    @Environment(PreviewCoordinator.self) private var previewCoordinator: PreviewCoordinator?
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private var actionLabel: String {
        FocusDeckText.pick(model.effectiveLanguage, zh: "预览", en: "Preview")
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        Button {
            guard let previewCoordinator else { return }
            Task {
                let header = await model.previewAuthorizationHeader()
                previewCoordinator.open(
                    reference,
                    serverBaseURL: URL(string: model.serverURLText),
                    authorizationHeader: header
                )
            }
        } label: {
            HStack(alignment: .center, spacing: 8) {
                Image(systemName: "globe")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(label)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    Text(reference)
                        .font(.system(size: 12, weight: .medium, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                        .lineLimit(4)
                        .multilineTextAlignment(.leading)
                }
                Spacer(minLength: 4)
                Text(actionLabel)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                Image(systemName: "chevron.right")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .accessibilityHidden(true)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(shape.fill(CtrlDesign.color("card-bg", palette: palette, dark: dark)))
            .overlay(shape.strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1))
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .contextMenu {
            Button(copyLabel) {
                CtrlPasteboard.copy(reference)
            }
        }
        .accessibilityIdentifier("focus-preview-open")
        .accessibilityLabel(Text("\(label) \(reference) \(actionLabel)"))
    }
}

// MARK: - Talk tab

private struct FocusTalkTab: View {
    let snapshot: FocusDetailSnapshot
    let focusID: String
    let language: CtrlLanguage
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var activityExpanded = false
    @State private var draft = ""
    @State private var sending = false

    private var placeholder: String {
        FocusDeckText.pick(language, zh: "对这个 Focus 的 agent 说…", en: "Message the agent for this Focus…")
    }

    var body: some View {
        FocusSectionCard {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .center, spacing: 8) {
                    Text(
                        CtrlStrings.text("deck.messagesCount", language: language)
                            .replacingOccurrences(of: "{0}", with: String(snapshot.messages.count))
                    )
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    Spacer(minLength: 4)
                    Text(CtrlStrings.text("deck.openFullChat", language: language))
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                }

                if snapshot.messages.isEmpty {
                    Text(CtrlStrings.text("deck.noMessages", language: language))
                        .font(.system(size: 14))
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                } else {
                    let recent = Array(snapshot.messages.suffix(40))
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(recent.enumerated()), id: \.offset) { index, message in
                            messageRow(message)
                            if index < recent.count - 1 {
                                Rectangle()
                                    .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                                    .frame(height: 1)
                                    .padding(.vertical, 8)
                            }
                        }
                    }
                }

                if !snapshot.activity.isEmpty {
                    activitySection
                }

                Rectangle()
                    .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                    .frame(height: 1)

                composer
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-talk-card")
    }

    private func messageRow(_ message: FocusMessage) -> some View {
        let sender = senderInfo(message)
        let modeText = message.mode?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Text(sender.label)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(
                        CtrlDesign.color(sender.isHuman ? "accent" : "fg-body", palette: palette, dark: dark)
                    )
                    .lineLimit(1)
                if !modeText.isEmpty && modeText.lowercased() != "normal" {
                    Text(modeText)
                        .font(.system(size: 12, weight: .regular, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                Text(AppFormat.shortClock(message.createdAt))
                    .font(.system(size: 12, weight: .regular, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .lineLimit(1)
            }
            FocusMarkdownView(
                text: AppFormat.text(message.text),
                fontSize: 16,
                lineHeightFactor: 1.6,
                headingSize: 17,
                inlineCodeSize: 13,
                fenceFontSize: 12,
                blockSpacing: 6,
                language: language
            )
        }
        .accessibilityElement(children: .contain)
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

    private var activitySection: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                activityExpanded.toggle()
            } label: {
                HStack(spacing: 8) {
                    Text(
                        CtrlStrings.text("deck.recentActivity", language: language)
                            .replacingOccurrences(of: "{0}", with: String(snapshot.activity.count))
                    )
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    Spacer(minLength: 0)
                    Image(systemName: activityExpanded ? "chevron.up" : "chevron.down")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .accessibilityHidden(true)
                }
                .frame(minHeight: 36)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if activityExpanded {
                Rectangle()
                    .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                    .frame(height: 1)
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(snapshot.activity.suffix(12).reversed().enumerated()), id: \.element.id) { _, entry in
                        HStack(alignment: .top, spacing: 8) {
                            Text(AppFormat.shortClock(entry.ts))
                                .font(.system(size: 12, weight: .regular, design: .monospaced))
                                .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                                .frame(width: 66, alignment: .leading)
                            if !entry.kind.isEmpty {
                                Text(entry.kind)
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                            }
                            Text(entry.text)
                                .font(.system(size: 12))
                                .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
                .padding(.top, 8)
            }
        }
    }

    private var composer: some View {
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        return HStack(alignment: .bottom, spacing: 8) {
            TextField(placeholder, text: $draft, axis: .vertical)
                .textFieldStyle(.plain)
                .font(.system(size: 14))
                .lineLimit(1...4)
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .padding(.horizontal, 12)
                .padding(.vertical, 12)
                .frame(minHeight: 44, alignment: .topLeading)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(CtrlDesign.page(palette: palette, dark: dark))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(CtrlDesign.color("line-strong", palette: palette, dark: dark), lineWidth: 1)
                )
                .accessibilityLabel(Text(placeholder))
                .accessibilityIdentifier("focus-talk-input")

            Button {
                send()
            } label: {
                HStack(spacing: 4) {
                    if sending {
                        ProgressView()
                            .controlSize(.small)
                            .tint(Color.white)
                    }
                    Text(
                        sending
                            ? FocusDeckText.pick(language, zh: "发送中…", en: "Sending…")
                            : FocusDeckText.pick(language, zh: "发送", en: "Send")
                    )
                }
            }
            .buttonStyle(
                FocusFlatButtonStyle(
                    kind: .primary,
                    height: 44,
                    horizontalPadding: 12,
                    fontWeight: .semibold
                )
            )
            .disabled(sending || trimmed.isEmpty)
            .accessibilityIdentifier("focus-talk-send")
        }
    }

    private func send() {
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !sending else { return }
        sending = true
        Task { @MainActor in
            let ok = await model.sendFocusMessage(id: focusID, text: trimmed)
            sending = false
            if ok {
                draft = ""
            }
        }
    }
}

// MARK: - Questions

private struct FocusQuestionsCard: View {
    let snapshot: FocusDetailSnapshot
    let focusID: String
    let language: CtrlLanguage
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var drafts: [String: String] = [:]

    private var openQuestions: [FocusQuestionItem] {
        snapshot.isTerminal ? [] : snapshot.openQuestions
    }

    private var closedQuestions: [FocusQuestionItem] {
        snapshot.closedQuestions
    }

    private var heading: String {
        if !openQuestions.isEmpty {
            return CtrlStrings.text("deck.waitingForAnswer", language: language)
        }
        let anyAnswered = closedQuestions.contains { $0.status.lowercased() == "answered" || !($0.answer ?? "").isEmpty }
        if anyAnswered {
            return FocusDeckText.pick(language, zh: "已回答", en: "Answered")
        }
        return CtrlStrings.text("deck.questions", language: language)
    }

    var body: some View {
        FocusSectionCard(title: heading) {
            VStack(alignment: .leading, spacing: 12) {
                ForEach(Array(openQuestions.enumerated()), id: \.element.id) { index, question in
                    openQuestionView(question)
                    if index < openQuestions.count - 1 || !closedQuestions.isEmpty {
                        Rectangle()
                            .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                            .frame(height: 1)
                    }
                }
                ForEach(Array(closedQuestions.enumerated()), id: \.element.id) { index, question in
                    closedQuestionView(question)
                    if index < closedQuestions.count - 1 {
                        Rectangle()
                            .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                            .frame(height: 1)
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-questions-card")
    }

    private func openQuestionView(_ question: FocusQuestionItem) -> some View {
        let busy = model.isFocusActionBusy
        let draft = drafts[question.id] ?? ""
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let placeholder: String = question.options.isEmpty
            ? CtrlStrings.text("deck.questionPlaceholder", language: language)
            : FocusDeckText.pick(language, zh: "或者自己写一句", en: "Or write your own answer")
        return VStack(alignment: .leading, spacing: 8) {
            FocusInlineTextView(
                raw: question.text,
                fontSize: 16,
                weight: .semibold,
                colorToken: "fg"
            )

            if !question.options.isEmpty {
                VStack(spacing: 8) {
                    ForEach(Array(question.options.enumerated()), id: \.offset) { index, option in
                        Button {
                            answer(question, text: option)
                        } label: {
                            Text(option)
                                .font(.system(size: 14, weight: .medium))
                                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                                .multilineTextAlignment(.leading)
                                .fixedSize(horizontal: false, vertical: true)
                                .padding(.horizontal, 12)
                                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .background(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(CtrlDesign.page(palette: palette, dark: dark))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
                        )
                        .disabled(busy)
                        .opacity(busy ? 0.5 : 1)
                        .accessibilityIdentifier("focus-question-option-\(question.id)-\(index)")
                    }
                }
            }

            HStack(alignment: .center, spacing: 8) {
                TextField(
                    placeholder,
                    text: Binding(
                        get: { drafts[question.id] ?? "" },
                        set: { drafts[question.id] = $0 }
                    )
                )
                .textFieldStyle(.plain)
                .font(.system(size: 14))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .focusFieldSurface(height: 44, radius: 8, borderToken: "line")
                .accessibilityLabel(Text(placeholder))
                .accessibilityIdentifier("focus-question-input-\(question.id)")

                Button {
                    answer(question, text: trimmed)
                } label: {
                    Text(CtrlStrings.text("deck.questionReply", language: language))
                }
                .buttonStyle(
                    FocusFlatButtonStyle(
                        kind: .primary,
                        height: 44,
                        horizontalPadding: 12,
                        fontWeight: .semibold
                    )
                )
                .disabled(busy || trimmed.isEmpty)
                .accessibilityIdentifier("focus-question-answer-\(question.id)")
            }

            Button {
                Task {
                    _ = await model.withdrawQuestion(id: question.id, focusID: focusID)
                }
            } label: {
                Text(CtrlStrings.text("deck.questionWithdraw", language: language))
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .frame(minHeight: 36)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(busy)
        }
        .padding(.leading, 12)
        .overlay(alignment: .leading) {
            Rectangle()
                .fill(CtrlDesign.color("accent", palette: palette, dark: dark))
                .frame(width: 2)
        }
        .accessibilityElement(children: .contain)
    }

    private func closedQuestionView(_ question: FocusQuestionItem) -> some View {
        let status = question.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let stateWord: String
        if status == "withdrawn" {
            stateWord = FocusDeckText.pick(language, zh: "已撤回", en: "Withdrawn")
        } else {
            stateWord = FocusDeckText.pick(language, zh: "已回答", en: "Answered")
        }
        let answer = (question.answer ?? "")
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let said = answer.isEmpty
            ? stateWord
            : (language == .zhCN ? "\(stateWord)：\(answer)" : "\(stateWord): \(answer)")
        return VStack(alignment: .leading, spacing: 4) {
            FocusInlineTextView(
                raw: question.text,
                fontSize: 14,
                weight: .medium,
                colorToken: "fg-muted"
            )
            Text(said)
                .font(.system(size: 12))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.leading, 12)
        .overlay(alignment: .leading) {
            Rectangle()
                .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                .frame(width: 2)
        }
        .accessibilityElement(children: .combine)
    }

    private func answer(_ question: FocusQuestionItem, text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !model.isFocusActionBusy else { return }
        Task {
            if await model.answerQuestion(id: question.id, text: trimmed, focusID: focusID) {
                drafts[question.id] = ""
            }
        }
    }
}

// MARK: - Run tab

private struct FocusRunSections: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    let pool: [FocusItem]
    @Binding var currentTab: FocusDetailTab
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        VStack(alignment: .leading, spacing: FocusDeckMetrics.sectionSpacing) {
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
        FocusSectionCard(title: CtrlStrings.text("deck.info", language: language)) {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                    HStack(alignment: .top, spacing: 12) {
                        Text(row.key)
                            .font(.system(size: 12))
                            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                            .frame(width: 84, alignment: .leading)
                        Group {
                            if row.isMarkdown {
                                FocusMarkdownView(
                                    text: row.value,
                                    fontSize: 12,
                                    lineHeightFactor: 1.65,
                                    headingSize: 13,
                                    inlineCodeSize: 12,
                                    fenceFontSize: 12,
                                    blockSpacing: 4,
                                    language: language
                                )
                            } else {
                                Text(row.value)
                                    .font(.system(size: 12))
                                    .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                                    .textSelection(.enabled)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .accessibilityElement(children: .combine)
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
        FocusSectionCard(title: CtrlStrings.text("deck.delivery", language: language)) {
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
                    HStack(spacing: 8) {
                        CtrlStatusDot(token: snapshot.unread ? "accent" : "conn-ok", size: 8)
                        Text(line)
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    }
                    Text(AppFormat.absoluteTime(snapshot.deliveredAt))
                        .font(.system(size: 12, weight: .regular, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    if !snapshot.ackedAt.isEmpty {
                        Text(
                            CtrlStrings.text("deck.readAt", language: language)
                                .replacingOccurrences(of: "{0}", with: AppFormat.absoluteTime(snapshot.ackedAt))
                        )
                        .font(.system(size: 12, weight: .regular, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    }
                }
                if !snapshot.noticeSummary.isEmpty {
                    FocusMarkdownView(
                        text: snapshot.noticeSummary,
                        fontSize: 14,
                        lineHeightFactor: 1.65,
                        headingSize: 15,
                        inlineCodeSize: 12,
                        fenceFontSize: 12,
                        blockSpacing: 6,
                        language: language
                    )
                }
                if let seq = snapshot.noticeSeq {
                    Button(action: onJump) {
                        Text(
                            CtrlStrings.text("deck.viewChatSeq", language: language)
                                .replacingOccurrences(of: "{0}", with: String(seq))
                        )
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                        .frame(minHeight: 36)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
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
        FocusSectionCard(
            title: CtrlStrings.text("deck.revisions", language: language),
            count: String(snapshot.revisions.count)
        ) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(snapshot.revisions.enumerated()), id: \.element.id) { index, revision in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(revisionLabel(revision.status))
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(
                                    CtrlDesign.color(
                                        revision.status == "superseded" ? "fg-faint" : (revision.status == "pending" ? "fg-muted" : "fg"),
                                        palette: palette,
                                        dark: dark
                                    )
                                )
                            if !revision.kind.isEmpty {
                                Text(revisionKindLabel(revision.kind))
                                    .font(.system(size: 12, design: .monospaced))
                                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                            }
                            if let jobId = revision.deliveredJobId, !jobId.isEmpty {
                                Text("job \(jobId)")
                                    .font(.system(size: 12, design: .monospaced))
                                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                                    .lineLimit(1)
                            }
                            if let seq = revision.seq {
                                Text("seq \(seq)")
                                    .font(.system(size: 12, design: .monospaced))
                                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                            }
                        }
                        if !revision.text.isEmpty {
                            FocusInlineTextView(
                                raw: revision.text,
                                fontSize: 14,
                                colorToken: "fg-body"
                            )
                        }
                    }
                    .padding(.leading, 12)
                    .overlay(alignment: .leading) {
                        Rectangle()
                            .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                            .frame(width: 2)
                    }
                    .padding(.vertical, 8)
                    if index < snapshot.revisions.count - 1 {
                        Rectangle()
                            .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                            .frame(height: 1)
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
        FocusSectionCard(
            title: CtrlStrings.text(snapshot.isTerminal ? "deck.blockingRecords" : "deck.waitingOn", language: language)
        ) {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(snapshot.blockedBy) { ref in
                    HStack(alignment: .top, spacing: 8) {
                        CtrlStatusDot(token: ref.met ? "conn-ok" : "danger", size: 8)
                            .padding(.top, 4)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("\(ref.kind) \(ref.refId)")
                                .font(.system(size: 12, weight: .medium, design: .monospaced))
                                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                            Text(CtrlStrings.text(ref.met ? "deck.met" : "deck.notMet", language: language))
                                .font(.system(size: 12))
                                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                            if let detail = ref.detail, !detail.isEmpty {
                                Text(detail)
                                    .font(.system(size: 12))
                                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                    .accessibilityElement(children: .combine)
                }
                if !snapshot.isTerminal {
                    let readyText = snapshot.ready == false
                        ? CtrlStrings.text("deck.notYetResolved", language: language)
                        : CtrlStrings.text("deck.readyToDispatch", language: language)
                    Text(
                        CtrlStrings.text("deck.scheduling", language: language)
                            .replacingOccurrences(of: "{0}", with: readyText)
                    )
                    .font(.system(size: 14))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .fixedSize(horizontal: false, vertical: true)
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
        FocusSectionCard(
            title: CtrlStrings.text("deck.subItems", language: language),
            count: String(snapshot.children.count)
        ) {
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
                            .font(.system(size: 12))
                            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        Spacer(minLength: 4)
                        if let child {
                            Text(AppFormat.focusTitle(child))
                                .font(.system(size: 12))
                                .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                                .lineLimit(2)
                                .multilineTextAlignment(.trailing)
                        }
                    }
                    .padding(.vertical, 8)
                    .frame(minHeight: 44)
                    .accessibilityElement(children: .combine)
                    if index < snapshot.children.count - 1 {
                        Rectangle()
                            .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                            .frame(height: 1)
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
        FocusSectionCard(title: title, count: String(snapshot.jobs.count)) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(snapshot.jobs.enumerated()), id: \.element.id) { index, job in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .top, spacing: 8) {
                            CtrlStatusDot(token: job.state == "running" ? "accent" : "fg-faint", size: 8, pulsing: job.state == "running")
                                .padding(.top, 4)
                            Text(shortJobID(job.id))
                                .font(.system(size: 12, weight: .medium, design: .monospaced))
                                .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                                .lineLimit(1)
                            Text(job.state)
                                .font(.system(size: 12))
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
                                        .font(.system(size: 12, weight: .medium))
                                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                                        .padding(.horizontal, 6)
                                        .frame(minHeight: 36)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        Text(AppFormat.clipped(job.task, limit: 48))
                            .font(.system(size: 14))
                            .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if expandedJobs.contains(job.id) {
                            Text(job.task)
                                .font(.system(size: 12, design: .monospaced))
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
                    .accessibilityElement(children: .contain)
                    if index < snapshot.jobs.count - 1 {
                        Rectangle()
                            .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                            .frame(height: 1)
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

// MARK: - Side panels

private struct FocusSignalsPanel: View {
    let snapshot: FocusDetailSnapshot
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        FocusSectionCard(title: CtrlStrings.text("deck.signals", language: language)) {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                    HStack(alignment: .top, spacing: 8) {
                        Text(row.0)
                            .font(.system(size: 12))
                            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        Spacer(minLength: 4)
                        Text(row.1)
                            .font(.system(size: 12, weight: .medium))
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
        FocusSectionCard(title: title) {
            if snapshot.jobs.isEmpty {
                Text(CtrlStrings.text("deck.noWorkerAgent", language: language))
                    .font(.system(size: 12))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(snapshot.jobs.enumerated()), id: \.element.id) { index, job in
                        HStack(alignment: .top, spacing: 8) {
                            CtrlStatusDot(
                                token: job.state == "running" ? "accent" : "fg-faint",
                                size: 8,
                                pulsing: job.state == "running"
                            )
                            .padding(.top, 4)
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(shortID(job.id))
                                        .font(.system(size: 12, weight: .medium, design: .monospaced))
                                        .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                                        .lineLimit(1)
                                    Text(job.state)
                                        .font(.system(size: 12))
                                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                                        .lineLimit(1)
                                }
                                Text(job.task)
                                    .font(.system(size: 12))
                                    .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                                    .fixedSize(horizontal: false, vertical: true)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }
                        .padding(.vertical, 8)
                        .frame(minHeight: 44)
                        .accessibilityElement(children: .combine)
                        if index < snapshot.jobs.count - 1 {
                            Rectangle()
                                .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                                .frame(height: 1)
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

    private let columns = [
        GridItem(.flexible(), spacing: 8, alignment: .leading),
        GridItem(.flexible(), spacing: 8, alignment: .leading),
        GridItem(.flexible(), spacing: 8, alignment: .leading)
    ]

    var body: some View {
        FocusSectionCard(title: CtrlStrings.text("deck.telemetry", language: language)) {
            if snapshot.usageValue == nil {
                Text(CtrlStrings.text("deck.noTelemetryData", language: language))
                    .font(.system(size: 12))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    LazyVGrid(columns: columns, alignment: .leading, spacing: 8) {
                        metric(
                            title: CtrlStrings.text("deck.telemetry.steps", language: language),
                            value: String(snapshot.usage?.steps ?? 0)
                        )
                        metric(
                            title: CtrlStrings.text("deck.telemetry.calls", language: language),
                            value: String(snapshot.usage?.calls ?? 0)
                        )
                        metric(
                            title: CtrlStrings.text("deck.telemetry.token", language: language),
                            value: FocusFieldFormatter.tokens(snapshot.totalTokens)
                        )
                        metric(
                            title: CtrlStrings.text("deck.telemetry.cache", language: language),
                            value: "\(Int((snapshot.cacheRate * 100).rounded()))%"
                        )
                        metric(
                            title: CtrlStrings.text("deck.telemetry.duration", language: language),
                            value: AppFormat.durationMs(snapshot.usage?.durationMs)
                        )
                        metric(
                            title: CtrlStrings.text("deck.telemetry.average", language: language),
                            value: averageValue
                        )
                    }
                    if !snapshot.modelName.isEmpty {
                        Text(snapshot.modelName)
                            .font(.system(size: 12, design: .monospaced))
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
                .font(.system(size: 12))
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

    private func fold<Content: View>(
        title: String,
        expanded: Binding<Bool>,
        @ViewBuilder content: @escaping () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Rectangle()
                .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                .frame(height: 1)
            Button {
                expanded.wrappedValue.toggle()
            } label: {
                HStack(spacing: 8) {
                    Text(title)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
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
                .font(.system(size: 12, design: .monospaced))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .lineLimit(2)
            Spacer(minLength: 4)
            Text(value)
                .font(.system(size: 12, design: .monospaced))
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
            FocusSectionCard(title: CtrlStrings.text("deck.actions", language: language)) {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(actions, id: \.rawValue) { action in
                        Button {
                            onAction(action)
                        } label: {
                            Text(CtrlStrings.text(action.titleKey, language: language))
                                .font(.system(size: 14, weight: .medium))
                                .foregroundStyle(
                                    CtrlDesign.color(action == .drop ? "danger" : "fg", palette: palette, dark: dark)
                                )
                                .padding(.horizontal, 12)
                                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .background(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(CtrlDesign.page(palette: palette, dark: dark))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .strokeBorder(
                                    CtrlDesign.color(action == .drop ? "danger" : "line-strong", palette: palette, dark: dark).opacity(action == .drop ? 0.6 : 1),
                                    lineWidth: 1
                                )
                        )
                        .disabled(busy)
                        .opacity(busy ? 0.5 : 1)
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
        FocusSectionCard(title: CtrlStrings.text("deck.receipt", language: language)) {
            VStack(alignment: .leading, spacing: 8) {
                if snapshot.deliveredAt.isEmpty {
                    Text(
                        CtrlStrings.text(
                            snapshot.isTerminal ? "deck.noReceipt" : "deck.notYetDelivered",
                            language: language
                        )
                    )
                    .font(.system(size: 12))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                } else {
                    HStack(spacing: 8) {
                        CtrlStatusDot(token: snapshot.unread ? "accent" : "conn-ok", size: 8)
                        Text(
                            CtrlStrings.text(
                                snapshot.isTerminal
                                    ? (snapshot.unread ? "deck.unreadDelivery" : "deck.readDelivery")
                                    : "deck.delivered",
                                language: language
                            )
                        )
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    }
                    Text(AppFormat.absoluteTime(snapshot.deliveredAt))
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    if !snapshot.ackedAt.isEmpty {
                        Text(
                            CtrlStrings.text("deck.readAt", language: language)
                                .replacingOccurrences(of: "{0}", with: AppFormat.absoluteTime(snapshot.ackedAt))
                        )
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    }
                }
                if let seq = snapshot.noticeSeq {
                    Button(action: onViewChat) {
                        Text(
                            CtrlStrings.text("deck.viewChatSeq", language: language)
                                .replacingOccurrences(of: "{0}", with: String(seq))
                        )
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                        .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                if snapshot.unread {
                    Button(action: onAck) {
                        Text(CtrlStrings.text("deck.markRead", language: language))
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            .padding(.horizontal, 12)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(CtrlDesign.page(palette: palette, dark: dark))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(CtrlDesign.color("line-strong", palette: palette, dark: dark), lineWidth: 1)
                    )
                    .disabled(busy)
                    .opacity(busy ? 0.5 : 1)
                    .accessibilityIdentifier("focus-receipt-ack")
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-receipt-panel")
    }
}
#else
struct FocusDetailPlaceholder {}
#endif

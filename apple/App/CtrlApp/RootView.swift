#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit
#if canImport(UIKit)
import UIKit
#endif

enum AppSection: String, CaseIterable, Identifiable, Hashable {
    case sessions
    case focus
    case roles
    case machines
    case capabilities
    case triggers
    case memory
    case observe
    case settings

    var id: String { rawValue }

    var titleKey: String {
        switch self {
        case .sessions:
            return "nav.sessions"
        case .focus:
            return "nav.focus"
        case .roles:
            return "nav.roles"
        case .machines:
            return "nav.machines"
        case .capabilities:
            return "nav.capabilities"
        case .triggers:
            return "nav.triggers"
        case .memory:
            return "nav.memory"
        case .observe:
            return "nav.observe"
        case .settings:
            return "nav.settings"
        }
    }

    var systemImage: String {
        switch self {
        case .sessions:
            return "bubble.left.and.bubble.right"
        case .focus:
            return "clock"
        case .roles:
            return "person.2"
        case .machines:
            return "server.rack"
        case .capabilities:
            return "square.grid.2x2"
        case .triggers:
            return "clock"
        case .memory:
            return "book"
        case .observe:
            return "waveform.path.ecg"
        case .settings:
            return "gearshape"
        }
    }

    var token: String {
        switch self {
        case .sessions:
            return "accent"
        case .focus:
            return "series-4"
        case .roles:
            return "conn-ok"
        case .machines:
            return "conn-warn"
        case .capabilities:
            return "series-4"
        case .triggers:
            return "danger"
        case .memory:
            return "series-5"
        case .observe:
            return "accent"
        case .settings:
            return "series-5"
        }
    }

    func displayTitle(language: CtrlLanguage) -> String {
        switch self {
        case .sessions:
            return CtrlStrings.text("nav.sessions", language: language)
        case .focus:
            return "Focus"
        case .roles:
            return language == .zhCN ? "角色" : "Roles"
        case .machines:
            return language == .zhCN ? "机器" : "Machines"
        case .capabilities:
            return language == .zhCN ? "能力" : "Capabilities"
        case .triggers:
            return language == .zhCN ? "触发器" : "Triggers"
        case .memory:
            return language == .zhCN ? "记忆" : "Memory"
        case .observe:
            return language == .zhCN ? "观测" : "Observe"
        case .settings:
            return CtrlStrings.text("nav.settings", language: language)
        }
    }
}

enum AppSectionGroup: String, CaseIterable, Identifiable {
    case orchestrate
    case memory
    case observe
    case settings

    var id: String { rawValue }

    var sections: [AppSection] {
        switch self {
        case .orchestrate:
            return [.focus, .roles, .machines, .capabilities, .triggers]
        case .memory:
            return [.memory]
        case .observe:
            return [.observe]
        case .settings:
            return [.settings]
        }
    }

    func title(language: CtrlLanguage) -> String {
        switch self {
        case .orchestrate:
            return language == .zhCN ? "编排" : "Orchestration"
        case .memory:
            return language == .zhCN ? "记忆" : "Memory"
        case .observe:
            return language == .zhCN ? "观测" : "Observe"
        case .settings:
            return language == .zhCN ? "设置" : "Settings"
        }
    }
}

extension CtrlLanguage {
    func ctrlShellText(_ zh: String, _ en: String) -> String {
        self == .zhCN ? zh : en
    }
}

struct CtrlFocusMarks: View {
    let unreadCount: Int
    let pendingCount: Int
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        HStack(spacing: 4) {
            if unreadCount > 0 {
                Text(unreadCount > 99 ? "99+" : "\(unreadCount)")
                    .font(.system(size: 11, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(CtrlDesign.color("bg", palette: palette, dark: dark))
                    .padding(.horizontal, unreadCount > 99 ? 4 : 0)
                    .frame(minWidth: 18, minHeight: 18)
                    .background(
                        Capsule().fill(CtrlDesign.color("fg", palette: palette, dark: dark))
                    )
                    .accessibilityHidden(true)
            }
            if pendingCount > 0 {
                Circle()
                    .fill(CtrlDesign.color("danger", palette: palette, dark: dark))
                    .frame(width: 8, height: 8)
                    .accessibilityHidden(true)
            }
        }
    }
}

struct RootView: View {
    var bootstrapOnAppear: Bool = true
    @Environment(AppModel.self) private var model
    @Environment(AppCommands.self) private var commands
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    #endif
    @Environment(\.colorScheme) private var systemColorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var section: AppSection = .sessions
    @State private var selectedFocusID: String?
    @State private var railExpanded = false
    @State private var paletteOpen = false
    @State private var fieldsSnapshot: FocusDetailSnapshot?
    @State private var previewCoordinator = PreviewCoordinator()
    #if os(iOS)
    @State private var navSheetOpen = false
    #endif

    var body: some View {
        let palette = model.effectivePalette
        let dark = model.effectiveAppearance.resolvedDark(systemDark: systemColorScheme == .dark)
        Group {
            if model.authState == .authenticated {
                mainShell(palette: palette, dark: dark)
            } else if model.isBootstrapping {
                bootSplash(palette: palette, dark: dark)
            } else {
                UnlockView()
            }
        }
        .overlay {
            PreviewPanelHost()
                .environment(previewCoordinator)
                .environment(\.ctrlPalette, palette)
                .environment(\.ctrlDark, dark)
        }
        .overlay {
            if paletteOpen {
                CtrlCommandPalette(isPresented: $paletteOpen)
                    .environment(\.ctrlPalette, palette)
                    .environment(\.ctrlDark, dark)
            }
        }
        .overlay {
            if let snapshot = fieldsSnapshot {
                FocusFieldsOverlay(
                    snapshot: snapshot,
                    fullScreen: fieldsOverlayFullScreen,
                    onClose: { fieldsSnapshot = nil }
                )
                .environment(\.ctrlPalette, palette)
                .environment(\.ctrlDark, dark)
                .transition(.opacity)
            }
        }
        .overlay {
            FocusTagTooltipOverlay(center: FocusTagTipCenter.shared)
                .environment(\.ctrlPalette, palette)
                .environment(\.ctrlDark, dark)
        }
        .coordinateSpace(name: "ctrlRoot")
        .environment(\.ctrlPalette, palette)
        .environment(\.ctrlDark, dark)
        .environment(previewCoordinator)
        .preferredColorScheme(model.preferredColorScheme)
        .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
        .background(CtrlDesign.page(palette: palette, dark: dark).ignoresSafeArea())
        .task {
            if bootstrapOnAppear {
                await model.bootstrap()
            }
            await configurePreview()
        }
        .task(id: model.authState) {
            await configurePreview()
        }
        .onAppear {
            applyInitialCommands()
            if commands.paletteSerial > 0 {
                paletteOpen = true
            }
        }
        .onChange(of: commands.sectionSerial) { _, _ in
            applySectionCommand()
        }
        .onChange(of: commands.focusSerial) { _, _ in
            applyFocusCommand()
        }
        .onChange(of: commands.refreshSerial) { _, _ in
            model.handleRefreshCommand()
        }
        .onChange(of: commands.paletteSerial) { _, _ in
            withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.easeOut)) {
                paletteOpen = true
            }
        }
    }

    private var fieldsOverlayFullScreen: Bool {
        #if os(iOS)
        return true
        #else
        return false
        #endif
    }

    @ViewBuilder
    private func mainShell(palette: CtrlPalette, dark: Bool) -> some View {
        #if os(macOS)
        desktopShell(palette: palette, dark: dark)
        #else
        if horizontalSizeClass == .regular {
            desktopShell(palette: palette, dark: dark)
        } else {
            mobileShell(palette: palette, dark: dark)
        }
        #endif
    }

    // MARK: - Desktop / regular shell

    private func desktopShell(palette: CtrlPalette, dark: Bool) -> some View {
        HStack(spacing: 0) {
            CtrlRailView(
                section: $section,
                railExpanded: $railExpanded,
                onSelect: selectSection,
                onTimeline: closeWork
            )
            if section != .sessions {
                desktopWorkPanel(palette: palette, dark: dark)
                    .frame(width: 440)
            }
            SessionsView()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(CtrlDesign.page(palette: palette, dark: dark))
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(CtrlDesign.page(palette: palette, dark: dark))
        .ignoresSafeArea()
    }

    private func desktopWorkPanel(palette: CtrlPalette, dark: Bool) -> some View {
        let showsHeader = !(section == .focus && selectedFocusID != nil)
        return VStack(spacing: 0) {
            if showsHeader {
                CtrlWorkHeader(
                    title: section.displayTitle(language: model.effectiveLanguage),
                    onBack: closeWork
                )
            }
            desktopWorkContent(palette: palette, dark: dark)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(CtrlDesign.page(palette: palette, dark: dark))
        .overlay(alignment: .trailing) {
            Rectangle()
                .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                .frame(width: 1)
                .allowsHitTesting(false)
        }
    }

    @ViewBuilder
    private func desktopWorkContent(palette: CtrlPalette, dark: Bool) -> some View {
        switch section {
        case .sessions:
            EmptyView()
        case .focus:
            if let id = selectedFocusID {
                FocusDetailView(
                    focusID: id,
                    isDrawer: false,
                    onBack: {
                        withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.easeOut)) {
                            selectedFocusID = nil
                        }
                    },
                    onPresentFields: { snapshot in
                        fieldsSnapshot = snapshot
                    }
                )
            } else {
                FocusListView(
                    selectedID: selectedFocusID,
                    onSelect: { id in
                        withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.easeOut)) {
                            selectedFocusID = id
                        }
                    },
                    onClose: closeWork,
                    embedded: true
                )
            }
        case .settings:
            SettingsView()
        case .roles:
            RolesWorkPage()
        case .machines:
            MachinesWorkPage()
        case .capabilities:
            CapabilitiesWorkPage()
        case .triggers:
            TriggersWorkPage()
        case .memory:
            MemoryWorkPage()
        case .observe:
            ObserveWorkPage()
        }
    }

    // MARK: - Mobile compact shell

    #if os(iOS)
    private func mobileShell(palette: CtrlPalette, dark: Bool) -> some View {
        ZStack(alignment: .bottom) {
            SessionsView(onOpenNav: openNavSheet)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            FocusDrawerOverlay(
                section: $section,
                selectedFocusID: $selectedFocusID,
                onPresentFields: { snapshot in
                    fieldsSnapshot = snapshot
                }
            )
            .zIndex(20)
            CtrlNavSheetOverlay(
                isOpen: $navSheetOpen,
                onSelect: selectSection,
                onBackdropTap: { closeNavSheet() }
            )
            .zIndex(30)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(CtrlDesign.page(palette: palette, dark: dark).ignoresSafeArea())
    }

    private func openNavSheet() {
        #if canImport(UIKit)
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        #endif
        withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.easeOut)) {
            navSheetOpen = true
        }
    }

    private func closeNavSheet() {
        withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.easeOut)) {
            navSheetOpen = false
        }
    }
    #endif

    // MARK: - Navigation and command routing

    private func selectSection(_ item: AppSection) {
        #if os(iOS)
        navSheetOpen = false
        #endif
        withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.easeOut)) {
            if item == .sessions {
                section = .sessions
                selectedFocusID = nil
            } else {
                section = item
                selectedFocusID = nil
            }
        }
    }

    private func closeWork() {
        #if os(iOS)
        navSheetOpen = false
        #endif
        withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.easeOut)) {
            section = .sessions
            selectedFocusID = nil
        }
    }

    private func configurePreview() async {
        guard let url = URL(string: model.serverURLText) else { return }
        let header = await model.previewAuthorizationHeader()
        previewCoordinator.configure(serverBaseURL: url, authorizationHeader: header)
    }

    private func applyInitialCommands() {
        if let requested = commands.requestedSection {
            section = requested
            selectedFocusID = requested == .focus ? commands.requestedFocusID : nil
        } else if let id = commands.requestedFocusID {
            section = .focus
            selectedFocusID = id
        }
        #if os(iOS)
        navSheetOpen = false
        #endif
    }

    private func applySectionCommand() {
        guard let requested = commands.requestedSection else { return }
        let focusID = requested == .focus ? commands.requestedFocusID : nil
        applyCommand(section: requested, focusID: focusID)
    }

    private func applyFocusCommand() {
        guard let id = commands.requestedFocusID else { return }
        applyCommand(section: .focus, focusID: id)
    }

    private func applyCommand(section requested: AppSection, focusID: String?) {
        #if os(iOS)
        navSheetOpen = false
        #endif
        withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.easeOut)) {
            section = requested
            selectedFocusID = requested == .focus ? focusID : nil
        }
    }

    private func bootSplash(palette: CtrlPalette, dark: Bool) -> some View {
        VStack(spacing: CtrlDesign.s4) {
            CtrlBrandMark(size: 48)
            Text("ctrl")
                .ctrlFont(.display)
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            HStack(spacing: CtrlDesign.s2) {
                ProgressView()
                    .controlSize(.small)
                    .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
                Text(model.localized("a11y.loading"))
                    .ctrlFont(.micro)
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(CtrlDesign.page(palette: palette, dark: dark).ignoresSafeArea())
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(model.localized("a11y.loading")))
    }
}

// MARK: - Desktop rail

private struct CtrlRailView: View {
    @Binding var section: AppSection
    @Binding var railExpanded: Bool
    let onSelect: (AppSection) -> Void
    let onTimeline: () -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var language: CtrlLanguage { model.effectiveLanguage }

    private var pendingCount: Int {
        model.focuses.filter { FocusStatusRules.needsHuman(focus: $0) }.count
    }

    private var unreadCount: Int { model.unreadCount }

    private var pageColor: Color {
        CtrlDesign.page(palette: palette, dark: dark)
    }

    private var lineColor: Color {
        CtrlDesign.color("line", palette: palette, dark: dark)
    }

    private var fgColor: Color {
        CtrlDesign.color("fg", palette: palette, dark: dark)
    }

    private var mutedColor: Color {
        CtrlDesign.color("fg-muted", palette: palette, dark: dark)
    }

    private var accentColor: Color {
        CtrlDesign.color("accent", palette: palette, dark: dark)
    }

    private var accentSoftColor: Color {
        CtrlDesign.color("accent-soft", palette: palette, dark: dark)
    }

    private var mainGroups: [AppSectionGroup] {
        AppSectionGroup.allCases.filter { $0 != .settings }
    }

    var body: some View {
        VStack(spacing: 0) {
            railHeader
            if railExpanded {
                expandedBody
            } else {
                collapsedBody
            }
        }
        .frame(width: railExpanded ? 260 : 64, alignment: .top)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(CtrlDesign.sidebar(palette: palette, dark: dark))
        .overlay(alignment: .trailing) {
            Rectangle()
                .fill(lineColor)
                .frame(width: 1)
                .allowsHitTesting(false)
        }
        .clipped()
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text(model.localized("accessibility.navigation")))
    }

    @ViewBuilder
    private var railHeader: some View {
        if railExpanded {
            HStack(spacing: 8) {
                Button(action: onTimeline) {
                    HStack(spacing: 8) {
                        CtrlBrandMark(size: 32)
                        Text("ctrl")
                            .font(.system(size: 20, weight: .semibold))
                            .foregroundStyle(fgColor)
                            .lineLimit(1)
                    }
                    .frame(height: 48)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(model.localized("nav.sessions")))
                .accessibilityIdentifier("sidebar-sessions")

                Spacer(minLength: 0)

                Button {
                    setExpanded(false)
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(mutedColor)
                        .frame(width: 36, height: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(CtrlPressButtonStyle(palette: palette, dark: dark, radius: 8))
                .accessibilityLabel(Text(language.ctrlShellText("收起侧栏", "Collapse sidebar")))
                .accessibilityIdentifier("rail-collapse")
            }
            .padding(.horizontal, 16)
            .frame(height: 48)
            .frame(maxWidth: .infinity)
            .background(pageColor)
            .overlay(alignment: .bottom) {
                Rectangle()
                    .fill(lineColor)
                    .frame(height: 1)
            }
        } else {
            Button(action: onTimeline) {
                CtrlBrandMark(size: 32)
                    .frame(maxWidth: .infinity)
                    .frame(height: 48)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(model.localized("nav.sessions")))
            .accessibilityIdentifier("sidebar-sessions")
            .background(pageColor)
            .overlay(alignment: .bottom) {
                Rectangle()
                    .fill(lineColor)
                    .frame(height: 1)
            }
        }
    }

    private var collapsedBody: some View {
        VStack(spacing: 0) {
            Button {
                setExpanded(true)
            } label: {
                Image(systemName: "chevron.right")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(mutedColor)
                    .frame(width: 40, height: 40)
                    .contentShape(Rectangle())
            }
            .buttonStyle(CtrlPressButtonStyle(palette: palette, dark: dark, radius: 12))
            .frame(width: 40, height: 40)
            .frame(maxWidth: .infinity)
            .padding(.top, 4)
            .accessibilityLabel(Text(language.ctrlShellText("展开侧栏", "Expand sidebar")))
            .accessibilityIdentifier("rail-expand")

            ScrollView(.vertical, showsIndicators: false) {
                VStack(spacing: 0) {
                    ForEach(mainGroups) { group in
                        ForEach(group.sections) { item in
                            collapsedRow(item)
                        }
                    }
                }
                .padding(.horizontal, 8)
                .padding(.top, 4)
            }

            collapsedRow(.settings)
                .padding(.horizontal, 8)
                .padding(.bottom, 12)
        }
    }

    private var expandedBody: some View {
        VStack(spacing: 0) {
            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(mainGroups) { group in
                        expandedGroup(group)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 8)
            }
            expandedGroup(.settings)
                .padding(.horizontal, 16)
                .padding(.bottom, 12)
        }
    }

    private func expandedGroup(_ group: AppSectionGroup) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(group.title(language: language))
                .font(.system(size: 12, weight: .medium))
                .tracking(0.5)
                .foregroundStyle(mutedColor)
                .padding(.horizontal, 8)
                .padding(.top, 12)
                .padding(.bottom, 4)
            ForEach(group.sections) { item in
                expandedRow(item)
            }
        }
    }

    private func expandedRow(_ item: AppSection) -> some View {
        let selected = section == item
        let title = item.displayTitle(language: language)
        return Button {
            onSelect(item)
        } label: {
            HStack(spacing: 8) {
                Image(systemName: item.systemImage)
                    .font(.system(size: 18, weight: .regular))
                    .foregroundStyle(selected ? accentColor : mutedColor)
                    .frame(width: 20, height: 20)
                Text(title)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(fgColor)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if item == .focus {
                    CtrlFocusMarks(unreadCount: unreadCount, pendingCount: pendingCount)
                }
            }
            .padding(.horizontal, 8)
            .frame(height: 44)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(selected ? accentSoftColor : Color.clear)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(CtrlPressButtonStyle(palette: palette, dark: dark, radius: 8))
        .accessibilityIdentifier("sidebar-\(item.rawValue)")
        .accessibilityLabel(Text(title))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func collapsedRow(_ item: AppSection) -> some View {
        let selected = section == item
        let title = item.displayTitle(language: language)
        return Button {
            onSelect(item)
        } label: {
            ZStack {
                if selected {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(accentSoftColor)
                }
                Image(systemName: item.systemImage)
                    .font(.system(size: 21, weight: .regular))
                    .foregroundStyle(selected ? accentColor : mutedColor)
                    .frame(width: 24, height: 24)
            }
            .frame(width: 48, height: 44)
            .overlay(alignment: .topTrailing) {
                if item == .focus {
                    CtrlFocusMarks(unreadCount: unreadCount, pendingCount: pendingCount)
                        .padding(.top, 2)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(CtrlPressButtonStyle(palette: palette, dark: dark, radius: 8))
        .accessibilityIdentifier("sidebar-\(item.rawValue)")
        .accessibilityLabel(Text(title))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func setExpanded(_ expanded: Bool) {
        withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.easeOut)) {
            railExpanded = expanded
        }
    }
}

private struct CtrlWorkHeader: View {
    let title: String
    let onBack: () -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        HStack(spacing: 4) {
            Button(action: onBack) {
                Image(systemName: "chevron.left")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(CtrlPressButtonStyle(palette: palette, dark: dark, radius: 8))
            .accessibilityLabel(Text(model.localized("deck.back")))
            .accessibilityIdentifier("work-back")

            Text(title)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .lineLimit(1)
                .accessibilityIdentifier("work-name")

            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16)
        .frame(height: 48)
        .background(CtrlDesign.page(palette: palette, dark: dark))
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                .frame(height: 1)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("work-head")
    }
}

// MARK: - Command palette

private struct PaletteEntry: Identifiable {
    let id: String
    let title: String
    let subtitle: String?
    let systemImage: String
    let token: String
    let shortcut: String?
    let action: () -> Void
}

private struct PaletteSection: Identifiable {
    let id: String
    let title: String
    let entries: [PaletteEntry]
}

struct CtrlCommandPalette: View {
    @Binding var isPresented: Bool
    @Environment(AppModel.self) private var model
    @Environment(AppCommands.self) private var commands
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.colorScheme) private var systemColorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var query = ""
    @State private var selectionIndex = 0
    @FocusState private var searchFocused: Bool

    private var currentlyDark: Bool {
        model.effectiveAppearance.resolvedDark(systemDark: systemColorScheme == .dark)
    }

    private var nextPalette: CtrlPalette {
        let all = CtrlPalette.allCases
        guard let index = all.firstIndex(of: model.selectedPalettePreference) else {
            return .candy
        }
        return all[(index + 1) % all.count]
    }

    private func shortcut(for item: AppSection) -> String? {
        switch item {
        case .sessions: return "⌘1"
        case .focus: return "⌘2"
        case .roles: return "⌘4"
        case .machines: return "⌘5"
        case .capabilities: return "⌘6"
        case .triggers: return "⌘7"
        case .memory: return "⌘8"
        case .observe: return "⌘9"
        case .settings: return "⌘3"
        }
    }

    private var navigationEntries: [PaletteEntry] {
        AppSection.allCases.map { item in
            PaletteEntry(
                id: "nav.\(item.rawValue)",
                title: item.displayTitle(language: model.effectiveLanguage),
                subtitle: nil,
                systemImage: item.systemImage,
                token: item.token,
                shortcut: shortcut(for: item),
                action: {
                    commands.select(item)
                    dismiss()
                }
            )
        }
    }

    private var sections: [PaletteSection] {
        let navigation = PaletteSection(
            id: "navigation",
            title: model.localized("palette.section.navigation"),
            entries: navigationEntries
        )
        let actions = PaletteSection(
            id: "actions",
            title: model.localized("palette.section.actions"),
            entries: [
                PaletteEntry(
                    id: "action.refresh",
                    title: model.localized("palette.action.refresh"),
                    subtitle: nil,
                    systemImage: "arrow.clockwise",
                    token: "conn-ok",
                    shortcut: "⌘R",
                    action: {
                        commands.refresh()
                        dismiss()
                    }
                ),
                PaletteEntry(
                    id: "action.find",
                    title: model.localized("palette.action.find"),
                    subtitle: nil,
                    systemImage: "magnifyingglass",
                    token: "series-4",
                    shortcut: "⌘F",
                    action: {
                        commands.find()
                        dismiss()
                    }
                ),
                PaletteEntry(
                    id: "action.theme",
                    title: model.localized(currentlyDark ? "palette.action.light" : "palette.action.dark"),
                    subtitle: nil,
                    systemImage: currentlyDark ? "sun.max" : "moon",
                    token: "conn-warn",
                    shortcut: nil,
                    action: {
                        model.setTheme(currentlyDark ? .light : .dark)
                        dismiss()
                    }
                ),
                PaletteEntry(
                    id: "action.palette",
                    title: "\(model.localized("palette.action.palette")) · \(model.localized("palette.\(nextPalette.rawValue)"))",
                    subtitle: nil,
                    systemImage: "paintpalette",
                    token: "series-5",
                    shortcut: nil,
                    action: {
                        model.setPalette(nextPalette)
                        dismiss()
                    }
                )
            ]
        )
        let focusEntries = model.focuses.prefix(8).map { focus in
            let stateLabel = model.localized(AppFormat.stateKey(focus.state))
            var parts = [stateLabel]
            if let role = AppFormat.roleLabel(focus) {
                parts.append(role)
            }
            if let machine = AppFormat.machineLabel(focus, localLabel: model.localized("focus.localMachine")) {
                parts.append(machine)
            }
            return PaletteEntry(
                id: "focus.\(focus.id)",
                title: AppFormat.focusTitle(focus),
                subtitle: parts.joined(separator: " · "),
                systemImage: stateIcon(focus.state),
                token: AppFormat.stateToken(focus.state),
                shortcut: nil,
                action: {
                    commands.openFocus(focus.id)
                    dismiss()
                }
            )
        }
        let focusSection = PaletteSection(
            id: "focus",
            title: model.localized("palette.section.focus"),
            entries: Array(focusEntries)
        )
        let all = [navigation, actions, focusSection]
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !trimmed.isEmpty else {
            return all.map { section in
                PaletteSection(id: section.id, title: section.title, entries: Array(section.entries.prefix(section.id == "focus" ? 5 : section.entries.count)))
            }
        }
        return all.compactMap { section in
            let filtered = section.entries.filter { entry in
                let haystack = [entry.title, entry.subtitle ?? ""].joined(separator: " ").lowercased()
                return haystack.contains(trimmed)
            }
            return filtered.isEmpty ? nil : PaletteSection(id: section.id, title: section.title, entries: filtered)
        }
    }

    private var flatEntries: [PaletteEntry] {
        sections.flatMap(\.entries)
    }

    private func stateIcon(_ state: String) -> String {
        switch state.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "active", "running", "doing", "in_progress", "in-progress":
            return "bolt.fill"
        case "blocked", "blocked_user", "waiting_human", "waiting-human", "ask_user":
            return "hand.raised.fill"
        case "done", "completed", "closed":
            return "checkmark"
        case "waiting", "review":
            return "clock"
        default:
            return "circle"
        }
    }

    private var lineColor: Color {
        CtrlDesign.color("line", palette: palette, dark: dark)
    }

    var body: some View {
        ZStack(alignment: .top) {
            Color.black
                .opacity(FocusDrawerMetrics.scrimOpacity(dark: dark))
                .ignoresSafeArea()
                .contentShape(Rectangle())
                .onTapGesture { dismiss() }
            paletteCard
        }
        .transition(reduceMotion ? .identity : .opacity.combined(with: .scale(scale: 0.97, anchor: .top)))
        .zIndex(10)
    }

    private var paletteCard: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return VStack(spacing: 0) {
            HStack(spacing: CtrlDesign.s3) {
                Image(systemName: "magnifyingglass")
                    .ctrlSymbol(size: 16, weight: .medium)
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                TextField(
                    model.localized("palette.placeholder"),
                    text: $query,
                    prompt: Text(model.localized("palette.placeholder"))
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                )
                .textFieldStyle(.plain)
                .ctrlFont(.body)
                .focused($searchFocused)
                .onSubmit { activateSelected() }
                .onKeyPress(.downArrow) {
                    moveSelection(1)
                    return .handled
                }
                .onKeyPress(.upArrow) {
                    moveSelection(-1)
                    return .handled
                }
                .onKeyPress(.escape) {
                    dismiss()
                    return .handled
                }
                .accessibilityLabel(Text(model.localized("a11y.commandPalette")))
                Text("esc")
                    .ctrlFont(.monoMeta)
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(
                        Capsule().fill(CtrlDesign.color("bg-soft", palette: palette, dark: dark))
                    )
            }
            .padding(.horizontal, CtrlDesign.s4)
            .frame(minHeight: 54)
            Rectangle()
                .fill(lineColor)
                .frame(height: 1)
            paletteList
            Rectangle()
                .fill(lineColor)
                .frame(height: 1)
            HStack(spacing: CtrlDesign.s4) {
                paletteHint(icon: "arrow.up.arrow.down", text: model.localized("palette.hint.navigate"))
                paletteHint(icon: "return", text: model.localized("palette.hint.open"))
                Spacer(minLength: 0)
                paletteHint(icon: "escape", text: model.localized("palette.hint.close"))
            }
            .padding(.horizontal, CtrlDesign.s4)
            .padding(.vertical, CtrlDesign.s2)
        }
        .frame(maxWidth: 560)
        .background(shape.fill(CtrlDesign.page(palette: palette, dark: dark)))
        .overlay(
            shape
                .strokeBorder(CtrlDesign.color("line-strong", palette: palette, dark: dark), lineWidth: 1)
                .allowsHitTesting(false)
        )
        .clipShape(shape)
        .shadow(color: Color.black.opacity(dark ? 0.45 : 0.10), radius: 32, x: 0, y: 8)
        .padding(.top, 88)
        .padding(.horizontal, CtrlDesign.s4)
        .task {
            try? await Task.sleep(nanoseconds: 60_000_000)
            searchFocused = true
        }
        .onChange(of: query) { _, _ in
            selectionIndex = 0
        }
    }

    @ViewBuilder
    private var paletteList: some View {
        let sections = self.sections
        if flatEntries.isEmpty {
            VStack(spacing: CtrlDesign.s2) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 18, weight: .medium))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .frame(width: 36, height: 36)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(CtrlDesign.color("bg-soft", palette: palette, dark: dark))
                    )
                Text(model.localized("palette.empty"))
                    .ctrlFont(.small)
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, CtrlDesign.s6)
        } else {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    ForEach(sections) { section in
                        Text(section.title.uppercased())
                            .font(.system(size: 10, weight: .semibold))
                            .tracking(0.7)
                            .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                            .padding(.horizontal, CtrlDesign.s3)
                            .padding(.top, CtrlDesign.s3)
                            .padding(.bottom, CtrlDesign.s1)
                        ForEach(section.entries) { entry in
                            paletteRow(entry)
                        }
                    }
                }
                .padding(.horizontal, CtrlDesign.s2)
                .padding(.bottom, CtrlDesign.s2)
            }
            .frame(maxHeight: 400)
        }
    }

    private func paletteRow(_ entry: PaletteEntry) -> some View {
        let index = flatEntries.firstIndex(where: { $0.id == entry.id }) ?? 0
        let selected = index == min(selectionIndex, max(flatEntries.count - 1, 0))
        return Button {
            entry.action()
        } label: {
            HStack(spacing: CtrlDesign.s3) {
                Image(systemName: entry.systemImage)
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(CtrlDesign.color(entry.token, palette: palette, dark: dark))
                    .frame(width: 24, height: 24)
                VStack(alignment: .leading, spacing: 1) {
                    Text(entry.title)
                        .ctrlFont(.smallMedium)
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                        .lineLimit(1)
                    if let subtitle = entry.subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .ctrlFont(.micro)
                            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: CtrlDesign.s2)
                if let shortcut = entry.shortcut {
                    Text(shortcut)
                        .ctrlFont(.monoMeta)
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(
                            Capsule().fill(CtrlDesign.color("bg-soft", palette: palette, dark: dark))
                        )
                }
            }
            .padding(.horizontal, CtrlDesign.s2)
            .frame(minHeight: 44)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(
                        selected
                            ? CtrlDesign.color("accent-soft", palette: palette, dark: dark)
                            : Color.clear
                    )
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering in
            if hovering {
                selectionIndex = index
            }
        }
        .accessibilityLabel(Text(entry.title))
        .accessibilityIdentifier("palette-\(entry.id)")
    }

    private func paletteHint(icon: String, text: String) -> some View {
        HStack(spacing: 4) {
            Image(systemName: icon)
                .font(.system(size: 10, weight: .medium))
            Text(text)
                .ctrlFont(.tinyMedium)
        }
        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
    }

    private func moveSelection(_ delta: Int) {
        let count = flatEntries.count
        guard count > 0 else { return }
        selectionIndex = (selectionIndex + delta + count) % count
    }

    private func activateSelected() {
        let entries = flatEntries
        guard !entries.isEmpty else { return }
        let index = min(max(selectionIndex, 0), entries.count - 1)
        entries[index].action()
    }

    private func dismiss() {
        withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.easeOut)) {
            isPresented = false
        }
    }
}
#else
enum AppSectionFallback: String {
    case sessions
}
#endif

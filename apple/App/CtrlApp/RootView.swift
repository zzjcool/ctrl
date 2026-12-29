#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

enum AppSection: String, CaseIterable, Identifiable, Hashable {
    case sessions
    case focus
    case settings

    var id: String { rawValue }

    var titleKey: String {
        switch self {
        case .sessions:
            return "nav.sessions"
        case .focus:
            return "nav.focus"
        case .settings:
            return "nav.settings"
        }
    }

    var systemImage: String {
        switch self {
        case .sessions:
            return "bubble.left.and.bubble.right"
        case .focus:
            return "checklist"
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
        case .settings:
            return "series-5"
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(AppCommands.self) private var commands
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    #endif
    @Environment(\.colorScheme) private var systemColorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var section: AppSection = .sessions
    @State private var paletteOpen = false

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
            if paletteOpen {
                CtrlCommandPalette(isPresented: $paletteOpen)
            }
        }
        .environment(\.ctrlPalette, palette)
        .environment(\.ctrlDark, dark)
        .preferredColorScheme(model.preferredColorScheme)
        .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
        .background(CtrlDesign.page(palette: palette, dark: dark).ignoresSafeArea())
        .task {
            await model.bootstrap()
        }
        .onAppear {
            if let requested = commands.requestedSection {
                section = requested
            }
            if commands.paletteSerial > 0 {
                paletteOpen = true
            }
        }
        .onChange(of: commands.sectionSerial) { _, _ in
            if let requested = commands.requestedSection {
                withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.easeOut)) {
                    section = requested
                }
            }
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

    @ViewBuilder
    private func mainShell(palette: CtrlPalette, dark: Bool) -> some View {
        #if os(macOS)
        splitLayout(palette: palette, dark: dark)
        #else
        if horizontalSizeClass == .regular {
            splitLayout(palette: palette, dark: dark)
        } else {
            tabLayout(palette: palette, dark: dark)
        }
        #endif
    }

    private func splitLayout(palette: CtrlPalette, dark: Bool) -> some View {
        NavigationSplitView {
            CtrlSidebar(section: $section)
                .navigationSplitViewColumnWidth(min: 232, ideal: 256, max: 300)
        } detail: {
            macDetail(palette: palette, dark: dark)
        }
        .navigationSplitViewStyle(.balanced)
    }

    @ViewBuilder
    private func macDetail(palette: CtrlPalette, dark: Bool) -> some View {
        switch section {
        case .sessions:
            NavigationStack {
                SessionsView()
                    .toolbar {
                        ToolbarItem(placement: .primaryAction) {
                            ConnectionStatusBadge(compact: true)
                        }
                    }
            }
        case .focus:
            FocusWorkspaceView()
        case .settings:
            NavigationStack {
                SettingsView()
                    .toolbar {
                        ToolbarItem(placement: .primaryAction) {
                            ConnectionStatusBadge(compact: true)
                        }
                    }
            }
        }
    }

    #if os(iOS)
    private func tabLayout(palette: CtrlPalette, dark: Bool) -> some View {
        TabView(selection: $section) {
            ForEach(AppSection.allCases) { item in
                NavigationStack {
                    screen(for: item)
                }
                .tabItem {
                    Label {
                        Text(model.localized(item.titleKey))
                    } icon: {
                        Image(systemName: item.systemImage)
                    }
                }
                .tag(item)
            }
        }
        .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
        .toolbarBackground(CtrlDesign.page(palette: palette, dark: dark), for: .tabBar)
        .toolbarBackground(.visible, for: .tabBar)
    }
    #endif

    @ViewBuilder
    private func screen(for item: AppSection) -> some View {
        switch item {
        case .sessions:
            SessionsView()
        case .focus:
            FocusListView()
        case .settings:
            SettingsView()
        }
    }

    private func bootSplash(palette: CtrlPalette, dark: Bool) -> some View {
        VStack(spacing: CtrlDesign.s4) {
            CtrlBrandMark(size: 48)
            Text("Ctrl")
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

struct CtrlSidebar: View {
    @Environment(AppModel.self) private var model
    @Environment(AppCommands.self) private var commands
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Binding var section: AppSection

    private var waitingCount: Int {
        model.focuses.filter { focus in
            switch focus.state.lowercased() {
            case "blocked", "waiting", "waiting_human", "blocked_user", "ask_user":
                return true
            default:
                return false
            }
        }.count
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            brandHeader
            CtrlHairline()
            Text(model.localized("sidebar.workspace").uppercased())
                .font(.system(size: 10, weight: .semibold))
                .tracking(0.7)
                .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                .padding(.horizontal, CtrlDesign.s4)
                .padding(.top, CtrlDesign.s4)
                .padding(.bottom, CtrlDesign.s1)
            VStack(spacing: 4) {
                ForEach(AppSection.allCases) { item in
                    CtrlSidebarNavRow(
                        item: item,
                        selected: section == item,
                        label: model.localized(item.titleKey),
                        waitingCount: item == .focus ? waitingCount : 0,
                        unreadCount: item == .focus ? model.unreadCount : 0
                    ) {
                        withAnimation(CtrlDesign.easeOut) {
                            section = item
                        }
                    }
                }
            }
            .padding(.horizontal, 10)
            .padding(.top, CtrlDesign.s1)
            Spacer(minLength: 0)
            SidebarConnectionBadge()
                .padding(.horizontal, CtrlDesign.s3)
                .padding(.bottom, CtrlDesign.s3)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(CtrlDesign.sidebar(palette: palette, dark: dark))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text(model.localized("accessibility.navigation")))
    }

    private var brandHeader: some View {
        HStack(spacing: CtrlDesign.s2) {
            CtrlBrandMark(size: 32)
            VStack(alignment: .leading, spacing: 2) {
                Text("Ctrl")
                    .ctrlFont(.brand)
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                HStack(spacing: 5) {
                    CtrlStatusDot(
                        token: CtrlDesign.token(for: model.sseState),
                        size: 6,
                        pulsing: model.sseState == .connecting || model.sseState == .reconnecting
                    )
                    Text(model.sseStateLabel)
                        .ctrlFont(.tinyMedium)
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 0)
            Button {
                commands.openPalette()
            } label: {
                HStack(spacing: 3) {
                    Image(systemName: "command")
                        .font(.system(size: 10, weight: .semibold))
                    Text("K")
                        .ctrlFont(.tinyMedium)
                }
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                .padding(.horizontal, 8)
                .frame(height: 28)
                .background(Capsule().fill(CtrlDesign.inset(palette: palette, dark: dark)))
                .overlay(
                    Capsule().strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
                )
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(model.localized("palette.open")))
        }
        .padding(.horizontal, CtrlDesign.s4)
        .frame(height: 64)
    }
}

private struct CtrlSidebarNavRow: View {
    let item: AppSection
    let selected: Bool
    let label: String
    let waitingCount: Int
    let unreadCount: Int
    let action: () -> Void
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var hovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: CtrlDesign.s2) {
                CtrlIconTile(systemName: item.systemImage, token: item.token, size: 28)
                Text(label)
                    .ctrlFont(selected ? .smallSemibold : .smallMedium)
                    .foregroundStyle(CtrlDesign.color(selected ? "fg" : "fg-dim", palette: palette, dark: dark))
                    .lineLimit(1)
                Spacer(minLength: CtrlDesign.s2)
                if item == .focus {
                    if waitingCount > 0 {
                        CtrlStatusDot(token: "danger", size: 7)
                    }
                    if unreadCount > 0 {
                        Text(unreadCount > 99 ? "99+" : "\(unreadCount)")
                            .ctrlFont(.tinyMedium)
                            .monospacedDigit()
                            .foregroundStyle(CtrlDesign.color("bg", palette: palette, dark: dark))
                            .padding(.horizontal, 6)
                            .frame(minHeight: 18)
                            .background(CtrlDesign.color("fg", palette: palette, dark: dark))
                            .clipShape(Capsule())
                    }
                }
            }
            .padding(.horizontal, CtrlDesign.s2)
            .frame(minHeight: 44)
            .background(
                RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                    .fill(
                        selected
                            ? CtrlDesign.wash("accent", dark ? 0.16 : 0.10, palette: palette, dark: dark)
                            : (hovered ? CtrlDesign.inset(palette: palette, dark: dark) : Color.clear)
                    )
            )
            .overlay(
                RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                    .strokeBorder(
                        selected
                            ? CtrlDesign.wash("accent", dark ? 0.30 : 0.20, palette: palette, dark: dark)
                            : Color.clear,
                        lineWidth: 1
                    )
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering in
            hovered = hovering
        }
        .animation(CtrlDesign.quick, value: hovered)
        .accessibilityLabel(Text(label))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct FocusWorkspaceView: View {
    @Environment(AppModel.self) private var model
    @Environment(AppCommands.self) private var commands
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var selectedID: String?

    var body: some View {
        HStack(spacing: 0) {
            FocusListView(selectedID: selectedID, onSelect: { id in
                selectedID = id
            })
            .frame(width: CtrlDesign.focusListWidth)
            .background(CtrlDesign.page(palette: palette, dark: dark))
            CtrlHairline(vertical: true)
            Group {
                if let selectedID {
                    NavigationStack {
                        FocusDetailView(focusID: selectedID)
                    }
                } else {
                    CtrlEmptyState(
                        systemImage: "sidebar.left",
                        token: "accent",
                        title: model.localized("focus.detail"),
                        message: model.localized("focus.detailEmpty")
                    )
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(CtrlDesign.page(palette: palette, dark: dark))
        }
        .background(CtrlDesign.page(palette: palette, dark: dark))
        .task {
            applyRequestedFocusIfNeeded()
            if selectedID == nil, let first = model.focuses.first {
                selectedID = first.id
            }
        }
        .onChange(of: model.focuses.map(\.id)) { _, ids in
            if let current = selectedID, ids.contains(current) {
                return
            }
            selectedID = ids.first
        }
        .onChange(of: commands.focusSerial) { _, _ in
            applyRequestedFocusIfNeeded()
        }
    }

    private func applyRequestedFocusIfNeeded() {
        if let requested = commands.requestedFocusID {
            selectedID = requested
        }
    }
}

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

    private var sections: [PaletteSection] {
        let navigation = PaletteSection(
            id: "navigation",
            title: model.localized("palette.section.navigation"),
            entries: [
                PaletteEntry(
                    id: "nav.sessions",
                    title: model.localized("nav.sessions"),
                    subtitle: nil,
                    systemImage: AppSection.sessions.systemImage,
                    token: AppSection.sessions.token,
                    shortcut: "⌘1",
                    action: {
                        commands.select(.sessions)
                        dismiss()
                    }
                ),
                PaletteEntry(
                    id: "nav.focus",
                    title: model.localized("nav.focus"),
                    subtitle: nil,
                    systemImage: AppSection.focus.systemImage,
                    token: AppSection.focus.token,
                    shortcut: "⌘2",
                    action: {
                        commands.select(.focus)
                        dismiss()
                    }
                ),
                PaletteEntry(
                    id: "nav.settings",
                    title: model.localized("nav.settings"),
                    subtitle: nil,
                    systemImage: AppSection.settings.systemImage,
                    token: AppSection.settings.token,
                    shortcut: "⌘3",
                    action: {
                        commands.select(.settings)
                        dismiss()
                    }
                )
            ]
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

    var body: some View {
        ZStack(alignment: .top) {
            Color.black
                .opacity(dark ? 0.48 : 0.20)
                .ignoresSafeArea()
                .contentShape(Rectangle())
                .onTapGesture { dismiss() }
            paletteCard
        }
        .transition(reduceMotion ? .identity : .opacity.combined(with: .scale(scale: 0.97, anchor: .top)))
        .zIndex(10)
    }

    private var paletteCard: some View {
        VStack(spacing: 0) {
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
                    .background(Capsule().fill(CtrlDesign.inset(palette: palette, dark: dark)))
                    .overlay(Capsule().strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1))
            }
            .padding(.horizontal, CtrlDesign.s4)
            .frame(minHeight: 54)
            CtrlHairline()
            paletteList
            CtrlHairline()
            HStack(spacing: CtrlDesign.s4) {
                paletteHint(icon: "arrow.up.arrow.down", text: model.localized("palette.hint.navigate"))
                paletteHint(icon: "return", text: model.localized("palette.hint.open"))
                Spacer(minLength: 0)
                paletteHint(icon: "escape", text: model.localized("palette.hint.close"))
            }
            .padding(.horizontal, CtrlDesign.s4)
            .padding(.vertical, CtrlDesign.s2)
            .background(CtrlDesign.inset(palette: palette, dark: dark))
        }
        .frame(maxWidth: 560)
        .background(RoundedRectangle(cornerRadius: CtrlDesign.rSheet, style: .continuous).fill(CtrlDesign.card(palette: palette, dark: dark)))
        .overlay(
            RoundedRectangle(cornerRadius: CtrlDesign.rSheet, style: .continuous)
                .strokeBorder(CtrlDesign.color("line-strong", palette: palette, dark: dark), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.rSheet, style: .continuous))
        .shadow(color: CtrlDesign.shadow(palette: palette, dark: dark, strong: true), radius: 34, x: 0, y: 14)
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
                CtrlIconTile(systemName: "magnifyingglass", token: "fg-muted", size: 36)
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
                CtrlIconTile(systemName: entry.systemImage, token: entry.token, size: 28)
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
                        .background(Capsule().fill(CtrlDesign.inset(palette: palette, dark: dark)))
                }
            }
            .padding(.horizontal, CtrlDesign.s2)
            .frame(minHeight: 44)
            .background(
                RoundedRectangle(cornerRadius: CtrlDesign.rXS, style: .continuous)
                    .fill(
                        selected
                            ? CtrlDesign.wash("accent", dark ? 0.18 : 0.10, palette: palette, dark: dark)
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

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
}

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(AppCommands.self) private var commands
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    #endif
    @Environment(\.colorScheme) private var systemColorScheme
    @State private var section: AppSection = .sessions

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
        .environment(\.ctrlPalette, palette)
        .environment(\.ctrlDark, dark)
        .preferredColorScheme(model.preferredColorScheme)
        .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
        .background(CtrlDesign.color("bg", palette: palette, dark: dark).ignoresSafeArea())
        .task {
            await model.bootstrap()
        }
        .onAppear {
            if let requested = commands.requestedSection {
                section = requested
            }
        }
        .onChange(of: commands.sectionSerial) { _, _ in
            if let requested = commands.requestedSection {
                section = requested
            }
        }
        .onChange(of: commands.refreshSerial) { _, _ in
            model.handleRefreshCommand()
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

    private var sidebarSelection: Binding<AppSection?> {
        Binding(
            get: { section },
            set: { next in
                if let next {
                    section = next
                }
            }
        )
    }

    private func splitLayout(palette: CtrlPalette, dark: Bool) -> some View {
        NavigationSplitView {
            CtrlSidebar(section: $section)
                .navigationSplitViewColumnWidth(min: 220, ideal: 248, max: 300)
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
        .toolbarBackground(CtrlDesign.color("bg", palette: palette, dark: dark), for: .tabBar)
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
        .background(CtrlDesign.color("bg", palette: palette, dark: dark).ignoresSafeArea())
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(model.localized("a11y.loading")))
    }
}

struct CtrlSidebar: View {
    @Environment(AppModel.self) private var model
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
            HStack(spacing: CtrlDesign.s2) {
                Text("Ctrl")
                    .ctrlFont(.brand)
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                CtrlStatusDot(
                    token: CtrlDesign.token(for: model.sseState),
                    size: 8,
                    pulsing: model.sseState == .connecting || model.sseState == .reconnecting
                )
                Spacer(minLength: 0)
            }
            .padding(.horizontal, CtrlDesign.s4)
            .frame(height: 56)
            CtrlHairline()
            VStack(spacing: CtrlDesign.s1) {
                ForEach(AppSection.allCases) { item in
                    sidebarRow(item)
                }
            }
            .padding(.horizontal, CtrlDesign.s2)
            .padding(.top, CtrlDesign.s2)
            Spacer(minLength: 0)
            CtrlHairline()
            SidebarConnectionBadge()
                .padding(CtrlDesign.s4)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(CtrlDesign.color("bg", palette: palette, dark: dark))
    }

    private func sidebarRow(_ item: AppSection) -> some View {
        let selected = section == item
        return Button {
            section = item
        } label: {
            HStack(spacing: CtrlDesign.s3) {
                Image(systemName: item.systemImage)
                    .ctrlSymbol()
                    .symbolRenderingMode(.monochrome)
                    .frame(width: 20)
                    .foregroundStyle(
                        CtrlDesign.color(selected ? "accent" : "fg-dim", palette: palette, dark: dark)
                    )
                    .accessibilityHidden(true)
                Text(model.localized(item.titleKey))
                    .ctrlFont(selected ? .smallSemibold : .smallMedium)
                    .foregroundStyle(CtrlDesign.color(selected ? "fg" : "fg-dim", palette: palette, dark: dark))
                Spacer(minLength: CtrlDesign.s2)
                if item == .focus {
                    HStack(spacing: CtrlDesign.s1) {
                        if waitingCount > 0 {
                            CtrlStatusDot(token: "danger", size: 8)
                        }
                        if model.unreadCount > 0 {
                            Text(model.unreadCount > 99 ? "99+" : "\(model.unreadCount)")
                                .ctrlFont(.microMedium)
                                .monospacedDigit()
                                .foregroundStyle(CtrlDesign.color("bg", palette: palette, dark: dark))
                                .padding(.horizontal, 6)
                                .frame(minHeight: 18)
                                .background(CtrlDesign.color("fg", palette: palette, dark: dark))
                                .clipShape(Capsule())
                        }
                    }
                }
            }
            .padding(.horizontal, CtrlDesign.s2)
            .frame(minHeight: 44)
            .background(
                selected ? CtrlDesign.color("surface-soft", palette: palette, dark: dark) : Color.clear
            )
            .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.rXS, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(model.localized(item.titleKey)))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct FocusWorkspaceView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var selectedID: String?

    var body: some View {
        HStack(spacing: 0) {
            FocusListView(onSelect: { id in
                selectedID = id
            })
            .frame(width: CtrlDesign.focusListWidth)
            .background(CtrlDesign.color("bg", palette: palette, dark: dark))
            CtrlHairline(vertical: true)
            Group {
                if let selectedID {
                    NavigationStack {
                        FocusDetailView(focusID: selectedID)
                    }
                } else {
                    CtrlEmptyState(
                        systemImage: "sidebar.left",
                        title: model.localized("focus.detail"),
                        message: model.localized("focus.pullRefresh")
                    )
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(CtrlDesign.color("bg", palette: palette, dark: dark))
        }
        .background(CtrlDesign.color("bg", palette: palette, dark: dark))
        .task {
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
    }
}
#else
enum AppSectionFallback: String {
    case sessions
}
#endif

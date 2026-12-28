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
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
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
    }

    @ViewBuilder
    private func mainShell(palette: CtrlPalette, dark: Bool) -> some View {
        if horizontalSizeClass == .regular {
            splitLayout(palette: palette, dark: dark)
        } else {
            tabLayout
        }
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
            List(selection: sidebarSelection) {
                Section {
                    ForEach(AppSection.allCases) { item in
                        Label {
                            Text(model.localized(item.titleKey))
                        } icon: {
                            Image(systemName: item.systemImage)
                        }
                        .tag(item)
                        .frame(minHeight: 44, alignment: .leading)
                        .accessibilityLabel(Text(model.localized(item.titleKey)))
                    }
                } header: {
                    Text("Ctrl")
                }
                Section {
                    SidebarConnectionBadge()
                } header: {
                    Text(model.localized("settings.connection"))
                }
            }
            .listStyle(.sidebar)
            .navigationTitle("Ctrl")
            .navigationSplitViewColumnWidth(min: 220, ideal: 260, max: 320)
        } detail: {
            NavigationStack {
                screen(for: section)
                    .navigationTitle(model.localized(section.titleKey))
                    .toolbar {
                        ToolbarItem(placement: .topBarTrailing) {
                            ConnectionStatusBadge(compact: true)
                        }
                    }
            }
        }
        .navigationSplitViewStyle(.balanced)
    }

    private var tabLayout: some View {
        TabView(selection: $section) {
            ForEach(AppSection.allCases) { item in
                NavigationStack {
                    screen(for: item)
                        .navigationTitle(model.localized(item.titleKey))
                        .toolbar {
                            ToolbarItem(placement: .topBarTrailing) {
                                ConnectionStatusBadge(compact: true)
                            }
                        }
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
    }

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
        VStack(spacing: CtrlDesign.space("3")) {
            ProgressView()
                .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
            Text("Ctrl")
                .font(CtrlDesign.font("title"))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(CtrlDesign.color("bg", palette: palette, dark: dark).ignoresSafeArea())
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(model.localized("a11y.loading")))
    }
}
#else
enum AppSectionFallback: String {
    case sessions
}
#endif

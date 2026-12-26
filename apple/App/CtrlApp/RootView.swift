#if canImport(SwiftUI)
import SwiftUI

enum AppSection: String, CaseIterable, Identifiable, Hashable {
    case sessions
    case focuses
    case media
    case settings

    var id: String { rawValue }

    var title: String {
        switch self {
        case .sessions: return "Sessions"
        case .focuses: return "Focus"
        case .media: return "Media"
        case .settings: return "Settings"
        }
    }

    var systemImage: String {
        switch self {
        case .sessions: return "bubble.left.and.bubble.right"
        case .focuses: return "checklist"
        case .media: return "photo.on.rectangle.angled"
        case .settings: return "gearshape"
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.colorScheme) private var colorScheme
    @State private var section: AppSection = .sessions

    var body: some View {
        Group {
            if horizontalSizeClass == .regular {
                splitLayout
            } else {
                tabLayout
            }
        }
        .tint(CtrlDesign.color("accent", scheme: colorScheme))
        .background(CtrlDesign.color("bg", scheme: colorScheme))
        .task {
            await model.bootstrap()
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

    private var splitLayout: some View {
        NavigationSplitView {
            List(selection: sidebarSelection) {
                Section("Ctrl") {
                    ForEach(AppSection.allCases) { item in
                        Label(item.title, systemImage: item.systemImage)
                            .tag(item)
                    }
                }
                Section("Server") {
                    ConnectionBadge()
                }
            }
            .listStyle(.sidebar)
            .navigationTitle("Ctrl")
            .navigationSplitViewColumnWidth(min: 220, ideal: 260, max: 320)
        } detail: {
            NavigationStack {
                detailView
                    .navigationTitle(section.title)
            }
        }
        .navigationSplitViewStyle(.balanced)
    }

    private var tabLayout: some View {
        TabView(selection: $section) {
            ForEach(AppSection.allCases) { item in
                NavigationStack {
                    detailView(for: item)
                        .navigationTitle(item.title)
                }
                .tabItem {
                    Label(item.title, systemImage: item.systemImage)
                }
                .tag(item)
            }
        }
    }

    @ViewBuilder
    private var detailView: some View {
        detailView(for: section)
    }

    @ViewBuilder
    private func detailView(for item: AppSection) -> some View {
        switch item {
        case .sessions:
            SessionsView()
        case .focuses:
            FocusListView()
        case .media:
            MediaView()
        case .settings:
            SettingsView()
        }
    }
}

struct ConnectionBadge: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        HStack(spacing: CtrlDesign.space("2")) {
            Circle()
                .fill(statusColor)
                .frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 2) {
                Text(model.sseState.label)
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg", scheme: colorScheme))
                Text(model.authStatus.label)
                    .font(CtrlDesign.font("micro"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", scheme: colorScheme))
            }
        }
    }

    private var statusColor: Color {
        switch model.sseState {
        case .connected:
            return CtrlDesign.color("conn-ok", scheme: colorScheme)
        case .connecting, .reconnecting:
            return CtrlDesign.color("conn-warn", scheme: colorScheme)
        case .disconnected:
            return CtrlDesign.color("conn-down", scheme: colorScheme)
        }
    }
}

struct SessionsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        List {
            Section {
                HStack(spacing: CtrlDesign.space("3")) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Server time")
                            .font(CtrlDesign.font("micro"))
                            .foregroundStyle(CtrlDesign.color("fg-dim", scheme: colorScheme))
                        Text(model.serverTimeText)
                            .font(CtrlDesign.mono(13))
                            .foregroundStyle(CtrlDesign.color("fg", scheme: colorScheme))
                    }
                    Spacer()
                    Button {
                        Task { await model.refreshSessions() }
                    } label: {
                        Label("Refresh", systemImage: "arrow.clockwise")
                    }
                    .buttonStyle(.bordered)
                    .disabled(model.isLoadingSessions)
                }
            }

            if let error = model.lastError, !error.isEmpty {
                Section {
                    Text(error)
                        .font(CtrlDesign.font("small"))
                        .foregroundStyle(CtrlDesign.color("danger", scheme: colorScheme))
                }
            }

            Section("Session messages") {
                if model.sessionMessages.isEmpty {
                    ContentUnavailableView(
                        "No messages",
                        systemImage: "bubble.left.and.bubble.right",
                        description: Text("Configure the server in Settings, then refresh.")
                    )
                } else {
                    ForEach(model.sessionMessages) { message in
                        SessionMessageRow(message: message)
                    }
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(CtrlDesign.color("bg", scheme: colorScheme))
        .refreshable {
            await model.refreshSessions()
        }
        .onAppear {
            if model.sessionMessages.isEmpty {
                Task { await model.refreshSessions() }
            }
        }
    }
}

struct SessionMessageRow: View {
    let message: SessionMessageItem
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
            HStack(spacing: CtrlDesign.space("2")) {
                Text(message.role)
                    .font(CtrlDesign.font("micro"))
                    .foregroundStyle(CtrlDesign.color("accent", scheme: colorScheme))
                if let kind = message.kind, !kind.isEmpty {
                    Text(kind)
                        .font(CtrlDesign.font("micro"))
                        .foregroundStyle(CtrlDesign.color("fg-faint", scheme: colorScheme))
                }
                Spacer()
                Text(message.ts)
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-faint", scheme: colorScheme))
            }
            Text(message.text)
                .font(CtrlDesign.font("body"))
                .foregroundStyle(CtrlDesign.color("fg-body", scheme: colorScheme))
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(CtrlDesign.space("3"))
        .background(CtrlDesign.color("card-bg", scheme: colorScheme))
        .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous))
    }
}
#else
enum AppSectionFallback: String {
    case sessions
}
#endif

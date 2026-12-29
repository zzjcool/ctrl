#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

struct FocusListView: View {
    @Environment(AppModel.self) private var model
    @Environment(AppCommands.self) private var commands
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var query = ""
    @State private var unreadOnly = false
    @FocusState private var searchFocused: Bool

    var body: some View {
        List {
            if model.isOffline {
                Section {
                    OfflineBanner {
                        Task { await model.loadFocuses() }
                    }
                }
                .listRowBackground(CtrlDesign.color("bg", palette: palette, dark: dark))
            }
            Section {
                filterControls
            }
            .listRowBackground(CtrlDesign.color("bg", palette: palette, dark: dark))
            if let error = model.focusListError, !error.isEmpty {
                Section {
                    ErrorBanner(message: error, retry: {
                        Task { await model.loadFocuses() }
                    })
                }
                .listRowBackground(CtrlDesign.color("bg", palette: palette, dark: dark))
            }
            Section {
                focusContent
            } header: {
                HStack(alignment: .firstTextBaseline) {
                    Text(model.localized("focus.title"))
                        .font(CtrlDesign.font("title"))
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    Spacer(minLength: CtrlDesign.space("2"))
                    Text("\(filteredFocuses.count) / \(model.focuses.count)")
                        .font(CtrlDesign.mono(10))
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                }
                .textCase(nil)
            }
            .listRowBackground(CtrlDesign.color("bg", palette: palette, dark: dark))
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(CtrlDesign.color("bg", palette: palette, dark: dark))
        .ctrlSearchable(text: $query, prompt: model.localized("focus.filterPlaceholder"))
        .refreshable {
            await model.loadFocuses()
        }
        .toolbar {
            ToolbarItem(placement: .ctrlTrailing) {
                Button {
                    Task { await model.loadFocuses() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .frame(minWidth: 44, minHeight: 44)
                }
                .disabled(model.isLoadingFocuses)
                .accessibilityLabel(Text(model.localized("accessibility.refreshButton")))
            }
        }
        .navigationDestination(for: String.self) { focusID in
            FocusDetailView(focusID: focusID)
        }
        .task {
            if model.focuses.isEmpty && !model.isLoadingFocuses && model.focusListError == nil {
                await model.loadFocuses()
            }
        }
        .task(id: commands.pendingFind) {
            guard commands.pendingFind else { return }
            #if os(macOS)
            try? await Task.sleep(nanoseconds: 50_000_000)
            searchFocused = true
            #endif
            commands.pendingFind = false
        }
    }

    private var filterControls: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
            #if os(macOS)
            HStack(spacing: CtrlDesign.space("2")) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .accessibilityHidden(true)
                TextField(model.localized("focus.filterPlaceholder"), text: $query)
                    .textFieldStyle(.roundedBorder)
                    .focused($searchFocused)
                    .accessibilityLabel(Text(model.localized("focus.filterPlaceholder")))
                if !query.isEmpty {
                    Button {
                        query = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(model.localized("actions.dismiss")))
                }
            }
            #endif
            Toggle(isOn: $unreadOnly) {
                Text(model.localized("focus.unreadOnly"))
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            }
            .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
            HStack(spacing: CtrlDesign.space("3")) {
                Text("\(model.localized("focus.items")) \(model.focuses.count)")
                    .font(CtrlDesign.font("micro"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                Spacer(minLength: CtrlDesign.space("2"))
                Text("\(model.localized("focus.unreadCount")) \(model.unreadCount)")
                    .font(CtrlDesign.font("micro"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            }
        }
        .padding(.vertical, CtrlDesign.space("1"))
    }

    @ViewBuilder
    private var focusContent: some View {
        if model.isLoadingFocuses && model.focuses.isEmpty {
            LoadingStateView(label: model.localized("focus.loading"))
        } else if filteredFocuses.isEmpty {
            ContentUnavailableView {
                Label {
                    Text(model.localized("focus.empty"))
                } icon: {
                    Image(systemName: "checklist")
                }
            } description: {
                Text(model.localized("focus.pullRefresh"))
            } actions: {
                Button {
                    Task { await model.loadFocuses() }
                } label: {
                    Text(model.localized("actions.retry"))
                        .frame(minHeight: 44)
                }
                .buttonStyle(.bordered)
            }
        } else {
            ForEach(filteredFocuses, id: \.id) { focus in
                NavigationLink(value: focus.id) {
                    FocusRow(focus: focus)
                }
                .frame(minHeight: 44)
                .accessibilityHint(Text(model.localized("focus.detail")))
                .contextMenu {
                    Button(model.localized("actions.copyTitle")) {
                        CtrlPasteboard.copy(AppFormat.focusTitle(focus))
                    }
                    Button(model.localized("actions.copyID")) {
                        CtrlPasteboard.copy(focus.id)
                    }
                }
                .listRowBackground(CtrlDesign.color("bg", palette: palette, dark: dark))
            }
        }
    }

    private var filteredFocuses: [FocusItem] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return model.focuses.filter { focus in
            if unreadOnly && focus.unread != true {
                return false
            }
            if trimmed.isEmpty {
                return true
            }
            let haystack = [
                AppFormat.focusTitle(focus),
                focus.text,
                focus.state,
                focus.roleName ?? "",
                focus.roleId ?? "",
                focus.stageSummary ?? "",
                focus.key ?? ""
            ].joined(separator: " ").lowercased()
            return haystack.contains(trimmed)
        }
    }
}

struct FocusRow: View {
    let focus: FocusItem
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
            HStack(alignment: .firstTextBaseline, spacing: CtrlDesign.space("2")) {
                Circle()
                    .fill(stateColor)
                    .frame(width: 8, height: 8)
                    .accessibilityHidden(true)
                Text(AppFormat.focusTitle(focus))
                    .font(CtrlDesign.font("body"))
                    .fontWeight(focus.unread == true ? .semibold : .regular)
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    .lineLimit(2)
                Spacer(minLength: CtrlDesign.space("2"))
                if focus.unread == true {
                    Circle()
                        .fill(CtrlDesign.color("accent", palette: palette, dark: dark))
                        .frame(width: 8, height: 8)
                        .accessibilityLabel(Text(model.localized("a11y.unreadBadge")))
                }
            }
            HStack(spacing: CtrlDesign.space("2")) {
                PillBadge(
                    text: focus.state.isEmpty ? model.localized("state.unknown") : focus.state,
                    token: AppFormat.stateToken(focus.state)
                )
                if let role = roleText {
                    Text(role)
                        .font(CtrlDesign.font("micro"))
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                        .lineLimit(1)
                }
            }
            if let stage = focus.stageSummary, !stage.isEmpty {
                Text(stage)
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                    .lineLimit(2)
            }
            HStack(spacing: CtrlDesign.space("2")) {
                if let key = focus.key, !key.isEmpty {
                    Text(key)
                        .font(CtrlDesign.mono(10))
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                        .lineLimit(1)
                }
                Spacer(minLength: CtrlDesign.space("2"))
                Text(AppFormat.text(focus.updatedAt))
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            }
        }
        .frame(minHeight: 44, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(accessibilitySummary))
    }

    private var stateColor: Color {
        CtrlDesign.color(AppFormat.stateToken(focus.state), palette: palette, dark: dark)
    }

    private var roleText: String? {
        let name = focus.roleName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !name.isEmpty {
            return name
        }
        let id = focus.roleId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return id.isEmpty ? nil : id
    }

    private var accessibilitySummary: String {
        var parts: [String] = [AppFormat.focusTitle(focus)]
        parts.append(focus.state.isEmpty ? model.localized("state.unknown") : focus.state)
        if focus.unread == true {
            parts.append(model.localized("a11y.unreadBadge"))
        }
        if let role = roleText {
            parts.append(role)
        }
        if let stage = focus.stageSummary, !stage.isEmpty {
            parts.append(stage)
        }
        if let updated = focus.updatedAt, !updated.isEmpty {
            parts.append(updated)
        }
        return parts.joined(separator: ", ")
    }
}
#else
struct FocusListPlaceholder {}
#endif

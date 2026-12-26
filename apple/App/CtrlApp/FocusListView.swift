#if canImport(SwiftUI)
import SwiftUI

struct FocusListView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @State private var query = ""
    @State private var unreadOnly = false

    var body: some View {
        let filtered = filteredFocuses
        List {
            if let error = model.lastError, !error.isEmpty {
                Section {
                    Text(error)
                        .font(CtrlDesign.font("small"))
                        .foregroundStyle(CtrlDesign.color("danger", scheme: colorScheme))
                }
            }
            Section {
                Toggle("Unread only", isOn: $unreadOnly)
                    .font(CtrlDesign.font("small"))
                HStack {
                    Text("\(model.focuses.count) items")
                        .font(CtrlDesign.font("micro"))
                        .foregroundStyle(CtrlDesign.color("fg-dim", scheme: colorScheme))
                    Spacer()
                    Text("\(model.unreadCount) unread")
                        .font(CtrlDesign.font("micro"))
                        .foregroundStyle(CtrlDesign.color("fg-dim", scheme: colorScheme))
                }
            }
            Section("Focuses") {
                if filtered.isEmpty {
                    ContentUnavailableView(
                        "No focus items",
                        systemImage: "checklist",
                        description: Text("Pull to refresh or raise an item from the server.")
                    )
                } else {
                    ForEach(filtered) { focus in
                        NavigationLink(value: focus.id) {
                            FocusRow(focus: focus)
                        }
                    }
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(CtrlDesign.color("bg", scheme: colorScheme))
        .searchable(text: $query, prompt: "Filter focuses")
        .refreshable {
            await model.loadFocuses()
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await model.loadFocuses() }
                } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
                .disabled(model.isLoadingFocuses)
            }
        }
        .navigationDestination(for: String.self) { focusID in
            FocusDetailView(focusID: focusID)
        }
        .task {
            if model.focuses.isEmpty {
                await model.loadFocuses()
            }
        }
    }

    private var filteredFocuses: [FocusSummary] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return model.focuses.filter { focus in
            if unreadOnly && !focus.unread {
                return false
            }
            if trimmed.isEmpty {
                return true
            }
            return focus.title.lowercased().contains(trimmed) || focus.text.lowercased().contains(trimmed)
        }
    }
}

struct FocusRow: View {
    let focus: FocusSummary
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
            HStack(spacing: CtrlDesign.space("2")) {
                Circle()
                    .fill(stateColor)
                    .frame(width: 7, height: 7)
                Text(focus.title)
                    .font(.system(size: 15, weight: focus.unread ? .semibold : .regular))
                    .foregroundStyle(CtrlDesign.color("fg", scheme: colorScheme))
                    .lineLimit(1)
                if let kind = focus.kind, !kind.isEmpty {
                    Text(kind)
                        .font(CtrlDesign.font("micro"))
                        .foregroundStyle(CtrlDesign.color("fg-faint", scheme: colorScheme))
                }
                Spacer()
                if focus.unread {
                    Circle()
                        .fill(CtrlDesign.color("accent", scheme: colorScheme))
                        .frame(width: 7, height: 7)
                }
            }
            if focus.text != focus.title && !focus.text.isEmpty {
                Text(focus.text)
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", scheme: colorScheme))
                    .lineLimit(2)
            }
            HStack(spacing: CtrlDesign.space("2")) {
                Text(focus.state)
                    .font(CtrlDesign.font("micro"))
                    .foregroundStyle(stateColor)
                if let parent = focus.parent, !parent.isEmpty {
                    Text("parent \(parent)")
                        .font(CtrlDesign.mono(10))
                        .foregroundStyle(CtrlDesign.color("fg-faint", scheme: colorScheme))
                        .lineLimit(1)
                }
                Spacer()
                Text(focus.updatedAt)
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-faint", scheme: colorScheme))
            }
        }
        .padding(.vertical, 2)
    }

    private var stateColor: Color {
        switch focus.state.lowercased() {
        case "open", "active", "running", "in_progress":
            return CtrlDesign.color("accent", scheme: colorScheme)
        case "done", "completed", "closed":
            return CtrlDesign.color("conn-ok", scheme: colorScheme)
        case "blocked", "waiting":
            return CtrlDesign.color("conn-warn", scheme: colorScheme)
        case "dropped", "failed", "cancelled", "deleted":
            return CtrlDesign.color("fg-faint", scheme: colorScheme)
        default:
            return CtrlDesign.color("fg-dim", scheme: colorScheme)
        }
    }
}
#else
struct FocusListPlaceholder {}
#endif

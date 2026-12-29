#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

private enum FocusStateFilter: String, CaseIterable, Identifiable {
    case all
    case running
    case waiting
    case done

    var id: String { rawValue }

    var labelKey: String {
        switch self {
        case .all:
            return "focus.filterAll"
        case .running:
            return "focus.filterRunning"
        case .waiting:
            return "focus.filterWaiting"
        case .done:
            return "focus.filterDone"
        }
    }
}

private enum FocusStateBucket {
    case running
    case waiting
    case done
    case other

    static func bucket(for state: String) -> FocusStateBucket {
        switch state.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "active", "running", "doing", "in_progress", "in-progress":
            return .running
        case "blocked", "waiting", "waiting_human", "waiting-human", "blocked_user", "ask_user", "review":
            return .waiting
        case "done", "completed", "closed":
            return .done
        default:
            return .other
        }
    }
}

private struct FocusSectionGroup: Identifiable {
    let id: String
    let title: String
    let items: [FocusItem]
}

struct FocusListView: View {
    var onSelect: ((String) -> Void)? = nil
    @Environment(AppModel.self) private var model
    @Environment(AppCommands.self) private var commands
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var query = ""
    @State private var unreadOnly = false
    @State private var selectedMachine: String? = nil
    @State private var stateFilter: FocusStateFilter = .all
    @FocusState private var searchFocused: Bool

    init(onSelect: ((String) -> Void)? = nil) {
        self.onSelect = onSelect
    }

    var body: some View {
        Group {
            if onSelect == nil {
                scrollContent
                    .navigationDestination(for: String.self) { focusID in
                        FocusDetailView(focusID: focusID)
                    }
            } else {
                scrollContent
            }
        }
        .ctrlRootNavigationBar()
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

    private var scrollContent: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: CtrlDesign.s3) {
                pageHeader
                searchBox
                filterBar
                if model.isOffline {
                    OfflineBanner {
                        Task { await model.loadFocuses() }
                    }
                }
                if let error = model.focusListError, !error.isEmpty {
                    ErrorBanner(message: error, retry: {
                        Task { await model.loadFocuses() }
                    })
                }
                focusContent
            }
            .frame(maxWidth: CtrlDesign.contentMax, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .center)
            .padding(.horizontal, CtrlDesign.pagePadding)
            .padding(.top, CtrlDesign.s4)
            .padding(.bottom, CtrlDesign.s5)
        }
        .background(CtrlDesign.color("bg", palette: palette, dark: dark))
        .ctrlDismissKeyboardOnScroll()
        .refreshable {
            await model.loadFocuses()
        }
    }

    private var pageHeader: some View {
        HStack(alignment: .firstTextBaseline, spacing: CtrlDesign.s2) {
            Text(model.localized("focus.title"))
                .ctrlFont(.title)
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            Text("\(filteredFocuses.count) / \(model.focuses.count)")
                .ctrlFont(.monoSmall)
                .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            Spacer(minLength: CtrlDesign.s2)
            CtrlIconButton(
                systemName: "arrow.clockwise",
                accessibilityLabel: model.localized("accessibility.refreshButton"),
                action: {
                    Task { await model.loadFocuses() }
                }
            )
            .disabled(model.isLoadingFocuses)
        }
    }

    private var searchBox: some View {
        CtrlInputBox(palette: palette, dark: dark, focused: searchFocused) {
            HStack(spacing: CtrlDesign.s2) {
                Image(systemName: "magnifyingglass")
                    .ctrlSymbol()
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .accessibilityHidden(true)
                TextField(
                    model.localized("focus.filterPlaceholder"),
                    text: $query,
                    prompt: Text(model.localized("focus.filterPlaceholder"))
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                )
                .textFieldStyle(.plain)
                .focused($searchFocused)
                .submitLabel(.search)
                .accessibilityIdentifier("focus-search-field")
                .accessibilityLabel(Text(model.localized("a11y.focusSearch")))
                if !query.isEmpty {
                    Button {
                        query = ""
                    } label: {
                        Image(systemName: "xmark")
                            .ctrlSymbol(size: CtrlDesign.iconCompact)
                            .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(model.localized("focus.clearSearch")))
                }
            }
        }
    }

    private var filterBar: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            HStack(spacing: CtrlDesign.s2) {
                machineFilterMenu
                unreadChip
            }
            statusFilterRow
        }
    }

    private var machineFilterMenu: some View {
        Menu {
            Button {
                selectedMachine = nil
            } label: {
                machineMenuOptionLabel(
                    model.localized("focus.allMachines"),
                    selected: selectedMachine == nil
                )
            }
            ForEach(machineLabels, id: \.self) { label in
                Button {
                    selectedMachine = label
                } label: {
                    machineMenuOptionLabel(label, selected: selectedMachine == label)
                }
            }
        } label: {
            HStack(spacing: CtrlDesign.s2) {
                Image(systemName: "desktopcomputer")
                    .ctrlSymbol()
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .accessibilityHidden(true)
                Text(selectedMachine ?? model.localized("focus.allMachines"))
                    .ctrlFont(.smallMedium)
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    .lineLimit(1)
                Spacer(minLength: CtrlDesign.s2)
                Image(systemName: "chevron.down")
                    .ctrlSymbol(size: CtrlDesign.iconTiny, weight: .medium)
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, CtrlDesign.s3)
            .frame(minHeight: CtrlDesign.controlHeight)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(CtrlDesign.color("surface-soft", palette: palette, dark: dark))
            .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                    .stroke(CtrlDesign.color("line-strong", palette: palette, dark: dark), lineWidth: 1)
            )
            .contentShape(Rectangle())
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .accessibilityLabel(Text(model.localized("a11y.machineFilter")))
    }

    private func machineMenuOptionLabel(_ title: String, selected: Bool) -> some View {
        HStack(spacing: CtrlDesign.s2) {
            Text(title)
            if selected {
                Image(systemName: "checkmark")
                    .accessibilityHidden(true)
            }
        }
    }

    private var unreadChip: some View {
        CtrlFilterChip(
            label: model.localized("focus.filterUnread"),
            selected: unreadOnly,
            count: model.unreadCount > 0 ? String(model.unreadCount) : nil
        ) {
            unreadOnly.toggle()
        }
    }

    private var statusFilterRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: CtrlDesign.s2) {
                ForEach(FocusStateFilter.allCases) { filter in
                    CtrlFilterChip(
                        label: model.localized(filter.labelKey),
                        selected: stateFilter == filter,
                        count: String(statusCount(for: filter))
                    ) {
                        stateFilter = filter
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text(model.localized("a11y.focusFilter")))
    }

    @ViewBuilder
    private var focusContent: some View {
        if model.isLoadingFocuses && model.focuses.isEmpty {
            VStack(spacing: CtrlDesign.s2) {
                ForEach(0..<4, id: \.self) { _ in
                    CtrlSkeletonCard()
                }
            }
        } else if model.focuses.isEmpty {
            CtrlEmptyState(
                systemImage: "checklist",
                title: model.localized("focus.empty"),
                message: model.localized("focus.pullRefresh"),
                actionTitle: model.localized("actions.retry"),
                action: {
                    Task { await model.loadFocuses() }
                }
            )
        } else if filteredFocuses.isEmpty {
            CtrlEmptyState(
                systemImage: "magnifyingglass",
                title: model.localized("focus.noMatch"),
                actionTitle: model.localized(clearActionKey),
                action: {
                    resetFilters()
                }
            )
        } else {
            VStack(alignment: .leading, spacing: CtrlDesign.s4) {
                ForEach(focusGroups) { group in
                    VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                        CtrlSectionHeader(title: group.title, count: "\(group.items.count)")
                        ForEach(group.items, id: \.id) { focus in
                            focusCard(focus)
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func focusCard(_ focus: FocusItem) -> some View {
        if let onSelect {
            Button {
                onSelect(focus.id)
            } label: {
                FocusRow(focus: focus)
            }
            .buttonStyle(CtrlCardButtonStyle(palette: palette, dark: dark))
            .accessibilityIdentifier("focus-row-\(focus.id)")
            .accessibilityHint(Text(model.localized("focus.detail")))
            .contextMenu {
                Button(model.localized("actions.copyTitle")) {
                    CtrlPasteboard.copy(AppFormat.focusTitle(focus))
                }
                Button(model.localized("actions.copyID")) {
                    CtrlPasteboard.copy(focus.id)
                }
            }
        } else {
            NavigationLink(value: focus.id) {
                FocusRow(focus: focus)
            }
            .buttonStyle(CtrlCardButtonStyle(palette: palette, dark: dark))
            .accessibilityIdentifier("focus-row-\(focus.id)")
            .accessibilityHint(Text(model.localized("focus.detail")))
            .contextMenu {
                Button(model.localized("actions.copyTitle")) {
                    CtrlPasteboard.copy(AppFormat.focusTitle(focus))
                }
                Button(model.localized("actions.copyID")) {
                    CtrlPasteboard.copy(focus.id)
                }
            }
        }
    }

    private var clearActionKey: String {
        query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "focus.clearFilters"
            : "focus.clearSearch"
    }

    private var machineLabels: [String] {
        let localLabel = model.localized("focus.localMachine")
        var seen = Set<String>()
        var labels: [String] = []
        for focus in model.focuses {
            guard let label = AppFormat.machineLabel(focus, localLabel: localLabel) else { continue }
            if seen.insert(label).inserted {
                labels.append(label)
            }
        }
        return labels
    }

    private var baseFilteredFocuses: [FocusItem] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let localLabel = model.localized("focus.localMachine")
        return model.focuses.filter { focus in
            if unreadOnly && focus.unread != true {
                return false
            }
            if let selectedMachine,
               AppFormat.machineLabel(focus, localLabel: localLabel) != selectedMachine {
                return false
            }
            guard !trimmed.isEmpty else { return true }
            let stateLabel = model.localized(AppFormat.stateKey(focus.state))
            let haystack = [
                AppFormat.focusTitle(focus),
                focus.title ?? "",
                focus.text,
                focus.stageSummary ?? "",
                focus.roleName ?? "",
                focus.machineName ?? "",
                stateLabel
            ].joined(separator: " ").lowercased()
            return haystack.contains(trimmed)
        }
    }

    private var filteredFocuses: [FocusItem] {
        baseFilteredFocuses.filter { focus in
            switch stateFilter {
            case .all:
                return true
            case .running:
                return FocusStateBucket.bucket(for: focus.state) == .running
            case .waiting:
                return FocusStateBucket.bucket(for: focus.state) == .waiting
            case .done:
                return FocusStateBucket.bucket(for: focus.state) == .done
            }
        }
    }

    private func statusCount(for filter: FocusStateFilter) -> Int {
        let items = baseFilteredFocuses
        switch filter {
        case .all:
            return items.count
        case .running:
            return items.filter { FocusStateBucket.bucket(for: $0.state) == .running }.count
        case .waiting:
            return items.filter { FocusStateBucket.bucket(for: $0.state) == .waiting }.count
        case .done:
            return items.filter { FocusStateBucket.bucket(for: $0.state) == .done }.count
        }
    }

    private var focusGroups: [FocusSectionGroup] {
        let items = filteredFocuses
        if stateFilter != .all {
            guard !items.isEmpty else { return [] }
            return [
                FocusSectionGroup(
                    id: stateFilter.rawValue,
                    title: model.localized(stateFilter.labelKey),
                    items: items
                )
            ]
        }
        let waiting = items.filter { FocusStateBucket.bucket(for: $0.state) == .waiting }
        let running = items.filter { FocusStateBucket.bucket(for: $0.state) == .running }
        let done = items.filter { FocusStateBucket.bucket(for: $0.state) == .done }
        let other = items.filter { FocusStateBucket.bucket(for: $0.state) == .other }
        var groups: [FocusSectionGroup] = []
        if !waiting.isEmpty {
            groups.append(
                FocusSectionGroup(
                    id: "waiting",
                    title: model.localized("state.waitingHuman"),
                    items: waiting
                )
            )
        }
        if !running.isEmpty {
            groups.append(
                FocusSectionGroup(
                    id: "running",
                    title: model.localized("state.running"),
                    items: running
                )
            )
        }
        if !done.isEmpty {
            groups.append(
                FocusSectionGroup(
                    id: "done",
                    title: model.localized("state.done"),
                    items: done
                )
            )
        }
        if !other.isEmpty {
            groups.append(
                FocusSectionGroup(
                    id: "other",
                    title: model.localized("focus.items"),
                    items: other
                )
            )
        }
        return groups
    }

    private func resetFilters() {
        query = ""
        selectedMachine = nil
        stateFilter = .all
        unreadOnly = false
        searchFocused = false
    }
}

struct FocusRow: View {
    let focus: FocusItem
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            HStack(alignment: .firstTextBaseline, spacing: CtrlDesign.s2) {
                CtrlStatusDot(token: stateToken, size: 8, pulsing: isRunning)
                Text(AppFormat.focusTitle(focus))
                    .ctrlFont(focus.unread == true ? .smallSemibold : .smallMedium)
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    .lineLimit(2)
                Spacer(minLength: CtrlDesign.s2)
                Text(stateLabel)
                    .ctrlFont(.microMedium)
                    .foregroundStyle(CtrlDesign.color(stateToken, palette: palette, dark: dark))
                    .lineLimit(1)
                if focus.unread == true {
                    Circle()
                        .fill(CtrlDesign.color("accent", palette: palette, dark: dark))
                        .frame(width: 8, height: 8)
                        .accessibilityLabel(Text(model.localized("a11y.unreadBadge")))
                }
            }
            if let summary = AppFormat.focusSummary(focus) {
                Text(summary)
                    .ctrlFont(.small)
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .lineLimit(2)
            }
            HStack(alignment: .firstTextBaseline, spacing: CtrlDesign.s2) {
                if let role = AppFormat.roleLabel(focus) {
                    Text(role)
                        .ctrlFont(.micro)
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .lineLimit(1)
                }
                if let machine = machineLabel {
                    Text(machine)
                        .ctrlFont(.micro)
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .lineLimit(1)
                }
                Spacer(minLength: CtrlDesign.s2)
                Text(AppFormat.relativeTime(focus.updatedAt, language: model.effectiveLanguage))
                    .ctrlFont(.monoSmall)
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .lineLimit(1)
                    .layoutPriority(1)
            }
        }
        .padding(.vertical, CtrlDesign.s3)
        .padding(.horizontal, CtrlDesign.s4)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(accessibilitySummary))
    }

    private var stateLabel: String {
        model.localized(AppFormat.stateKey(focus.state))
    }

    private var stateToken: String {
        AppFormat.stateToken(focus.state)
    }

    private var isRunning: Bool {
        FocusStateBucket.bucket(for: focus.state) == .running
    }

    private var machineLabel: String? {
        AppFormat.machineLabel(focus, localLabel: model.localized("focus.localMachine"))
    }

    private var accessibilitySummary: String {
        var parts: [String] = [AppFormat.focusTitle(focus), stateLabel]
        if let role = AppFormat.roleLabel(focus) {
            parts.append(role)
        }
        if let machine = machineLabel {
            parts.append(machine)
        }
        let relative = AppFormat.relativeTime(focus.updatedAt, language: model.effectiveLanguage)
        if !relative.isEmpty && relative != AppFormat.dash {
            parts.append(relative)
        }
        if focus.unread == true {
            parts.append(model.localized("a11y.unreadBadge"))
        }
        return parts.joined(separator: ", ")
    }
}
#else
struct FocusListPlaceholder {}
#endif

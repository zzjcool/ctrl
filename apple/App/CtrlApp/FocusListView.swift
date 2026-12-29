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

private struct FocusRowButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.92 : 1)
    }
}

struct FocusListView: View {
    var selectedID: String? = nil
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

    init(selectedID: String? = nil, onSelect: ((String) -> Void)? = nil) {
        self.selectedID = selectedID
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
        .navigationTitle(model.localized("focus.title"))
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
            .padding(.horizontal, CtrlDesign.listPadding)
            .padding(.top, CtrlDesign.s4)
            .padding(.bottom, CtrlDesign.s7)
        }
        .background(CtrlDesign.page(palette: palette, dark: dark))
        .ctrlScrollEdgeEffect()
        .ctrlDismissKeyboardOnScroll()
        .refreshable {
            await model.loadFocuses()
        }
    }

    private var pageHeader: some View {
        HStack(alignment: .center, spacing: CtrlDesign.s3) {
            if onSelect != nil {
                CtrlIconTile(systemName: "checklist", token: "series-4", size: 38)
                HStack(alignment: .firstTextBaseline, spacing: CtrlDesign.s2) {
                    Text(model.localized("focus.title"))
                        .ctrlFont(.display)
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                    countBadge
                }
            } else {
                countBadge
            }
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
        .frame(minHeight: 44)
    }

    private var countBadge: some View {
        Text(countText)
            .ctrlFont(.monoMeta)
            .monospacedDigit()
            .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(Capsule().fill(Color.primary.opacity(0.06)))
            .lineLimit(1)
    }

    private var countText: String {
        if model.isLoadingFocuses && model.focuses.isEmpty {
            return "—"
        }
        return "\(filteredFocuses.count) / \(model.focuses.count)"
    }

    private var searchBox: some View {
        CtrlInputBox(palette: palette, dark: dark, focused: searchFocused) {
            HStack(spacing: CtrlDesign.s2) {
                Image(systemName: "magnifyingglass")
                    .ctrlSymbol(size: 15, weight: .medium)
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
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
                        Image(systemName: "xmark.circle.fill")
                            .ctrlSymbol(size: CtrlDesign.iconCompact)
                            .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("focus-search-clear")
                    .accessibilityLabel(Text(model.localized("focus.clearSearch")))
                } else {
                    #if os(macOS)
                    Text("⌘F")
                        .ctrlFont(.monoMeta)
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(CtrlDesign.inset(palette: palette, dark: dark)))
                        .accessibilityHidden(true)
                    #endif
                }
            }
        }
    }

    private var filterBar: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            ScrollView(.horizontal, showsIndicators: false) {
                CtrlGlassContainer(spacing: 8) {
                    HStack(spacing: CtrlDesign.s2) {
                        machineFilterMenu
                        unreadChip
                    }
                }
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
                    .ctrlSymbol(size: 13, weight: .medium)
                    .foregroundStyle(CtrlDesign.color("series-4", palette: palette, dark: dark))
                    .accessibilityHidden(true)
                Text(selectedMachine ?? model.localized("focus.allMachines"))
                    .ctrlFont(.smallMedium)
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .ctrlSymbol(size: 10, weight: .semibold)
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .accessibilityHidden(true)
            }
            .frame(minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .menuStyle(.button)
        .ctrlNativeGlassButton(.standard)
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
            CtrlGlassContainer(spacing: 8) {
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
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text(model.localized("a11y.focusFilter")))
    }

    @ViewBuilder
    private var focusContent: some View {
        if model.isLoadingFocuses && model.focuses.isEmpty {
            VStack(spacing: CtrlDesign.s3) {
                ForEach(0..<4, id: \.self) { _ in
                    CtrlSkeletonCard()
                }
            }
            .padding(.top, CtrlDesign.s1)
        } else if model.focuses.isEmpty {
            CtrlEmptyState(
                systemImage: "checklist",
                token: "series-4",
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
                token: "fg-muted",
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
                        CtrlSectionHeader(
                            title: group.title,
                            count: "\(group.items.count)",
                            token: groupToken(group.id)
                        )
                        ForEach(group.items, id: \.id) { focus in
                            focusCard(focus)
                        }
                    }
                }
            }
        }
    }

    private func groupToken(_ id: String) -> String {
        switch id {
        case "waiting", "waitingHuman":
            return "danger"
        case "running":
            return "accent"
        case "done":
            return "conn-ok"
        case "all":
            return "accent"
        default:
            return "fg-muted"
        }
    }

    @ViewBuilder
    private func focusCard(_ focus: FocusItem) -> some View {
        if let onSelect {
            Button {
                onSelect(focus.id)
            } label: {
                FocusRow(focus: focus, selected: selectedID == focus.id)
            }
            .buttonStyle(FocusRowButtonStyle())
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
                FocusRow(focus: focus, selected: false)
            }
            .buttonStyle(FocusRowButtonStyle())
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
                focus.id,
                focus.key ?? "",
                focus.cwd ?? "",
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
    var selected: Bool = false
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var hovered = false

    var body: some View {
        HStack(spacing: 0) {
            if isWaiting {
                RoundedRectangle(cornerRadius: 2, style: .continuous)
                    .fill(CtrlDesign.color("danger", palette: palette, dark: dark))
                    .frame(width: 3)
                    .padding(.vertical, CtrlDesign.s3)
            }
            VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                HStack(alignment: .top, spacing: CtrlDesign.s2) {
                    CtrlIconTile(systemName: stateIcon, token: stateToken, size: 32)
                    VStack(alignment: .leading, spacing: CtrlDesign.s1) {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text(AppFormat.focusTitle(focus))
                                .ctrlFont(focus.unread == true ? .heading : .bodyMedium)
                                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                                .lineLimit(2)
                                .fixedSize(horizontal: false, vertical: true)
                            if focus.unread == true {
                                Circle()
                                    .fill(CtrlDesign.color("accent", palette: palette, dark: dark))
                                    .frame(width: 6, height: 6)
                                    .accessibilityLabel(Text(model.localized("a11y.unreadBadge")))
                            }
                            Spacer(minLength: 0)
                        }
                        if let summary = AppFormat.focusSummary(focus) {
                            Text(summary)
                                .ctrlFont(.small)
                                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                                .lineLimit(2)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                metadataBlock
                    .padding(.leading, 40)
            }
            .padding(CtrlDesign.s3)
        }
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(CtrlDesign.card(palette: palette, dark: dark))
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(
                            selected
                                ? CtrlDesign.color("accent", palette: palette, dark: dark).opacity(0.12)
                                : (hovered ? CtrlDesign.wash("fg", 0.03, palette: palette, dark: dark) : Color.clear)
                        )
                )
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(
                    selected
                        ? CtrlDesign.color("accent", palette: palette, dark: dark).opacity(0.65)
                        : CtrlDesign.color("line", palette: palette, dark: dark),
                    lineWidth: selected ? 1 : 0.5
                )
                .allowsHitTesting(false)
        )
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .onHover { hovering in
            hovered = hovering
        }
        .animation(CtrlDesign.quick, value: hovered)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(accessibilitySummary))
    }

    private var metadataBlock: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: CtrlDesign.s2) {
                stateBadge
                roleLabel
                machineLine
                stageLine
                Spacer(minLength: CtrlDesign.s1)
                timeLabel
            }
            VStack(alignment: .leading, spacing: CtrlDesign.s1) {
                HStack(spacing: CtrlDesign.s2) {
                    stateBadge
                    roleLabel
                    Spacer(minLength: CtrlDesign.s1)
                    timeLabel
                }
                HStack(spacing: CtrlDesign.s2) {
                    machineLine
                    stageLine
                }
            }
        }
    }

    private var stateBadge: some View {
        CtrlStatusBadge(label: stateLabel, token: stateToken, pulsing: isRunning)
    }

    @ViewBuilder
    private var roleLabel: some View {
        if let role = AppFormat.roleLabel(focus) {
            metadataLabel(systemImage: "person.fill", text: role, token: "fg-muted")
        }
    }

    @ViewBuilder
    private var machineLine: some View {
        if let machine = machineLabel {
            metadataLabel(systemImage: "desktopcomputer", text: machine, token: "fg-muted")
        }
    }

    @ViewBuilder
    private var stageLine: some View {
        if let stage = stageLabel {
            metadataLabel(systemImage: "flag.fill", text: stage, token: "fg-muted")
        }
    }

    private func metadataLabel(systemImage: String, text: String, token: String) -> some View {
        HStack(spacing: 3) {
            Image(systemName: systemImage)
                .font(.system(size: 10, weight: .medium))
                .accessibilityHidden(true)
            Text(text)
                .ctrlFont(.micro)
                .lineLimit(1)
        }
        .foregroundStyle(CtrlDesign.color(token, palette: palette, dark: dark))
    }

    private var timeLabel: some View {
        HStack(spacing: 3) {
            Image(systemName: "clock")
                .font(.system(size: 10, weight: .medium))
                .accessibilityHidden(true)
            Text(AppFormat.relativeTime(focus.updatedAt, language: model.effectiveLanguage))
                .ctrlFont(.micro)
                .monospacedDigit()
                .lineLimit(1)
        }
        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
        .layoutPriority(1)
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

    private var isWaiting: Bool {
        FocusStateBucket.bucket(for: focus.state) == .waiting
    }

    private var stateIcon: String {
        switch FocusStateBucket.bucket(for: focus.state) {
        case .waiting:
            return "hand.raised.fill"
        case .running:
            return "bolt.fill"
        case .done:
            return "checkmark"
        case .other:
            return "circle"
        }
    }

    private var machineLabel: String? {
        AppFormat.machineLabel(focus, localLabel: model.localized("focus.localMachine"))
    }

    private var stageLabel: String? {
        let value = focus.stageCurrent?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return value.isEmpty ? nil : value
    }

    private var accessibilitySummary: String {
        var parts: [String] = [AppFormat.focusTitle(focus), stateLabel]
        if let role = AppFormat.roleLabel(focus) {
            parts.append(role)
        }
        if let machine = machineLabel {
            parts.append(machine)
        }
        if let stage = stageLabel {
            parts.append(stage)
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

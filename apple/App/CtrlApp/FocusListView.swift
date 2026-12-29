#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

private struct FocusRowButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.94 : 1)
    }
}

private struct FocusGroups {
    var waiting: [FocusItem] = []
    var running: [FocusItem] = []
    var queued: [FocusItem] = []
    var review: [FocusItem] = []
    var unread: [FocusItem] = []
    var rest: [FocusItem] = []
}

private struct FocusFinishedPage: Decodable {
    let items: [FocusItem]?
    let total: Int?
}

struct FocusListView: View {
    var selectedID: String? = nil
    var onSelect: ((String) -> Void)? = nil
    var onClose: (() -> Void)? = nil
    var embedded: Bool = false

    @Environment(AppModel.self) private var model
    @Environment(AppCommands.self) private var commands
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    #endif

    @State private var query = ""
    @State private var selectedMachine: String? = nil
    @State private var machines: [FocusListMachine] = []
    @State private var roles: [FocusListRole] = []
    @State private var optionsLoaded = false

    @State private var addTitle = ""
    @State private var addRoleId = ""
    @State private var addMachineId = "local"
    @State private var addCwd = ""
    @State private var localCreateError: String? = nil

    @State private var doneItems: [FocusItem] = []
    @State private var doneTotal: Int? = nil
    @State private var doneLoaded = false
    @State private var doneLoading = false
    @State private var doneError = false
    @State private var doneExpanded = false
    @State private var didStartLoad = false

    @State private var ackAllBusy = false
    @State private var ackAllError: String? = nil
    @State private var focusExtras: [String: FocusListExtra] = [:]

    @FocusState private var searchFocused: Bool
    @FocusState private var addTitleFocused: Bool

    init(
        selectedID: String? = nil,
        onSelect: ((String) -> Void)? = nil,
        onClose: (() -> Void)? = nil,
        embedded: Bool = false
    ) {
        self.selectedID = selectedID
        self.onSelect = onSelect
        self.onClose = onClose
        self.embedded = embedded
    }

    private var language: CtrlLanguage {
        model.effectiveLanguage
    }

    private var pageColor: Color {
        CtrlDesign.page(palette: palette, dark: dark)
    }

    private var fgColor: Color {
        CtrlDesign.color("fg", palette: palette, dark: dark)
    }

    private var mutedColor: Color {
        CtrlDesign.color("fg-muted", palette: palette, dark: dark)
    }

    private var faintColor: Color {
        CtrlDesign.color("fg-faint", palette: palette, dark: dark)
    }

    private var lineColor: Color {
        CtrlDesign.color("line", palette: palette, dark: dark)
    }

    private var lineStrongColor: Color {
        CtrlDesign.color("line-strong", palette: palette, dark: dark)
    }

    private var accentColor: Color {
        CtrlDesign.color("accent", palette: palette, dark: dark)
    }

    private var onAccentColor: Color {
        CtrlDesign.color("on-accent", palette: palette, dark: dark)
    }

    private var insetColor: Color {
        CtrlDesign.color("panel-2", palette: palette, dark: dark)
    }

    private var useStackedLocation: Bool {
        #if os(iOS)
        return horizontalSizeClass == .compact
        #else
        return false
        #endif
    }

    private var trimmedQuery: String {
        query.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var isSearching: Bool {
        !trimmedQuery.isEmpty
    }

    private var isFiltering: Bool {
        isSearching || selectedMachine != nil
    }

    private var searchTokens: [String] {
        let normalized = FocusListFormat.normalizedSearch(trimmedQuery)
        guard !normalized.isEmpty else { return [] }
        return normalized.split(whereSeparator: { $0.isWhitespace }).map(String.init)
    }

    private var unreadDeliveredIDs: [String] {
        model.focuses.filter { FocusListState.isUnreadDelivered($0) }.map(\.id)
    }

    private var unreadIDsKey: String {
        unreadDeliveredIDs.sorted().joined(separator: ",")
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                searchField
                machineFilterRow
                addForm
                content
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 32)
        }
        .background(pageColor)
        .ctrlScrollEdgeEffect()
        .ctrlDismissKeyboardOnScroll()
        .refreshable {
            await reloadAll()
        }
        .task {
            await initialLoad()
        }
        .task(id: unreadIDsKey) {
            await loadUnreadExtras()
        }
        .task(id: commands.pendingFind) {
            guard commands.pendingFind else { return }
            try? await Task.sleep(nanoseconds: 60_000_000)
            searchFocused = true
            commands.pendingFind = false
        }
        .onChange(of: addRoleId) { _, _ in
            normalizeAddMachineSelection()
        }
        .onChange(of: addTitle) { _, _ in
            if localCreateError != nil {
                localCreateError = nil
            }
        }
        .onChange(of: query) { _, newValue in
            let searching = !newValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            guard searching else { return }
            if !doneLoaded && !doneLoading {
                Task { await loadDoneItems() }
            }
            if !filteredDoneFocuses.isEmpty && !doneExpanded {
                doneExpanded = true
            }
        }
    }

    @MainActor
    private func initialLoad() async {
        if model.focuses.isEmpty && !model.isLoadingFocuses && model.focusListError == nil {
            await model.loadFocuses()
        }
        didStartLoad = true
        await loadFormOptions()
        await loadDoneItems()
    }

    @MainActor
    private func reloadAll() async {
        await model.loadFocuses()
        await loadUnreadExtras()
        await loadFormOptions(force: true)
        await loadDoneItems(force: true)
    }

    @MainActor
    private func loadUnreadExtras() async {
        let ids = unreadDeliveredIDs
        guard !ids.isEmpty else { return }
        for id in ids where focusExtras[id] == nil {
            if Task.isCancelled { return }
            let encoded = CtrlAPIClient.percentEncodedRFC3986(id)
            guard let raw = await model.webGet("/api/v1/focus/\(encoded)") else { continue }
            let item = raw["item"]
            let notice = item?["noticeSummary"]?.stringValue?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let delivered = item?["deliveredAt"]?.stringValue?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            focusExtras[id] = FocusListExtra(
                noticeSummary: notice.isEmpty ? nil : notice,
                deliveredAt: delivered.isEmpty ? nil : delivered
            )
        }
    }

    private var isInitialLoading: Bool {
        model.focuses.isEmpty
            && model.focusListError == nil
            && (model.isLoadingFocuses || !didStartLoad)
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(faintColor)
                .accessibilityHidden(true)
            TextField(
                "",
                text: $query,
                prompt: Text(FocusListString.searchPlaceholder.text(language))
                    .foregroundStyle(faintColor)
            )
            .textFieldStyle(.plain)
            .font(.system(size: 16))
            .foregroundStyle(fgColor)
            .focused($searchFocused)
            .submitLabel(.search)
            .autocorrectionDisabled()
            .onSubmit {
                searchFocused = false
            }
            .accessibilityIdentifier("focus-search-field")
            .accessibilityLabel(Text(model.localized("a11y.focusSearch")))
            if !query.isEmpty {
                Button {
                    query = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 16, weight: .medium))
                        .foregroundStyle(faintColor)
                        .frame(width: 32, height: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("focus-search-clear")
                .accessibilityLabel(Text(model.localized("focus.clearSearch")))
            }
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 44)
        .background(
            RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                .fill(pageColor)
        )
        .overlay(
            RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                .strokeBorder(searchFocused ? accentColor : lineStrongColor, lineWidth: searchFocused ? 1.5 : 1)
                .allowsHitTesting(false)
        )
        .animation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.quick), value: searchFocused)
    }

    private var machineFilterRow: some View {
        HStack(spacing: 8) {
            Text(model.localized("focus.machine"))
                .font(.system(size: 12))
                .foregroundStyle(mutedColor)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
            Menu {
                Button {
                    selectedMachine = nil
                } label: {
                    menuCheckLabel(model.localized("focus.allMachines"), selected: selectedMachine == nil)
                }
                Button {
                    selectedMachine = "local"
                } label: {
                    menuCheckLabel(model.localized("focus.localMachine"), selected: selectedMachine == "local")
                }
                ForEach(remoteMachineOptions) { machine in
                    Button {
                        selectedMachine = machine.id
                    } label: {
                        menuCheckLabel(machine.name, selected: selectedMachine == machine.id)
                    }
                }
            } label: {
                FocusListSelectLabel(
                    title: filterMachineTitle,
                    height: 44,
                    fillToken: "bg",
                    fontSize: 16
                )
            }
            .menuStyle(.button)
            .buttonStyle(.plain)
            .menuIndicator(.hidden)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityLabel(Text(model.localized("a11y.machineFilter")))
            .accessibilityIdentifier("focus-machine-filter")
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func menuCheckLabel(_ title: String, selected: Bool) -> some View {
        HStack(spacing: 8) {
            Text(title)
            if selected {
                Image(systemName: "checkmark")
                    .accessibilityHidden(true)
            }
        }
    }

    private var filterMachineTitle: String {
        guard let selectedMachine else {
            return model.localized("focus.allMachines")
        }
        if selectedMachine == "local" {
            return model.localized("focus.localMachine")
        }
        return remoteMachineOptions.first(where: { $0.id == selectedMachine })?.name ?? selectedMachine
    }

    private var addForm: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField(
                "",
                text: $addTitle,
                prompt: Text(FocusListString.addPlaceholder.text(language))
                    .foregroundStyle(faintColor)
            )
            .textFieldStyle(.plain)
            .font(.system(size: 16))
            .foregroundStyle(fgColor)
            .autocorrectionDisabled()
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
            .background(
                RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                    .fill(pageColor)
            )
            .overlay(
                RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                    .strokeBorder(addTitleFocused ? accentColor : Color.clear, lineWidth: 1)
                    .allowsHitTesting(false)
            )
            .padding(.trailing, 44)
            .focused($addTitleFocused)
            .submitLabel(.done)
            .onSubmit {
                submitAdd()
            }
            .overlay(alignment: .trailing) {
                Button {
                    submitAdd()
                } label: {
                    Text(FocusListString.save.text(language))
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(fgColor)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(model.isCreatingFocus)
                .opacity(model.isCreatingFocus ? 0.5 : 1)
                .accessibilityIdentifier("focus-submit")
            }
            .accessibilityIdentifier("focus-add-field")
            .accessibilityLabel(Text(FocusListString.addLabel.text(language)))

            VStack(spacing: 8) {
                roleMenu
                machineMenu
            }

            cwdField

            Text(FocusListString.locationHint.text(language))
                .font(.system(size: 12))
                .foregroundStyle(mutedColor)
                .fixedSize(horizontal: false, vertical: true)

            if let errorText = localCreateError ?? model.focusCreateError, !errorText.isEmpty {
                Text(errorText)
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("danger", palette: palette, dark: dark))
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("focus-create-error")
            }
        }
    }

    private var roleMenu: some View {
        Menu {
            Button {
                addRoleId = ""
            } label: {
                menuCheckLabel(FocusListString.roleNone.text(language), selected: addRoleId.isEmpty)
            }
            ForEach(roleOptions) { role in
                Button {
                    addRoleId = role.id
                } label: {
                    menuCheckLabel(role.name, selected: addRoleId == role.id)
                }
            }
        } label: {
            FocusListSelectLabel(title: selectedRoleTitle)
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .frame(maxWidth: .infinity)
        .accessibilityLabel(Text(language == .zhCN ? "角色" : "Role"))
        .accessibilityIdentifier("focus-role-select")
    }

    private var machineMenu: some View {
        Menu {
            Button {
                addMachineId = "local"
            } label: {
                menuCheckLabel(model.localized("focus.localMachine"), selected: addMachineId == "local")
            }
            ForEach(formMachineOptions) { machine in
                Button {
                    addMachineId = machine.id
                } label: {
                    menuCheckLabel(machine.name, selected: addMachineId == machine.id)
                }
            }
        } label: {
            FocusListSelectLabel(title: selectedFormMachineTitle)
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .frame(maxWidth: .infinity)
        .accessibilityLabel(Text(model.localized("focus.machine")))
        .accessibilityIdentifier("focus-machine-select")
    }

    private var cwdField: some View {
        TextField(
            "",
            text: $addCwd,
            prompt: Text(FocusListString.cwdPlaceholder.text(language))
                .foregroundStyle(faintColor)
        )
        .textFieldStyle(.plain)
        .font(.system(size: 16))
        .foregroundStyle(fgColor)
        .autocorrectionDisabled()
        .padding(.horizontal, 12)
        .frame(minHeight: 44)
        .background(
            RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                .fill(insetColor)
        )
        .overlay(
            RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                .strokeBorder(lineStrongColor, lineWidth: 1)
                .allowsHitTesting(false)
        )
        .accessibilityIdentifier("focus-cwd-field")
        .accessibilityLabel(Text(FocusListString.cwdLabel.text(language)))
    }

    private var selectedRoleTitle: String {
        if let role = roleOptions.first(where: { $0.id == addRoleId }) {
            return role.name
        }
        return FocusListString.roleNone.text(language)
    }

    private var selectedFormMachineTitle: String {
        if addMachineId == "local" {
            return language == .zhCN ? "本机（默认）" : "Local (default)"
        }
        return formMachineOptions.first(where: { $0.id == addMachineId })?.name
            ?? remoteMachineOptions.first(where: { $0.id == addMachineId })?.name
            ?? model.localized("focus.localMachine")
    }

    private var roleOptions: [FocusListRole] {
        if !roles.isEmpty { return roles }
        var seen = Set<String>()
        var result: [FocusListRole] = []
        for focus in model.focuses {
            let id = focus.roleId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let name = focus.roleName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !id.isEmpty, !name.isEmpty, seen.insert(id).inserted else { continue }
            result.append(FocusListRole(id: id, name: name, machines: nil))
        }
        return result
    }

    private var remoteMachineOptions: [FocusListMachine] {
        var result: [FocusListMachine] = []
        var seenIDs = Set<String>()
        var seenNames = Set<String>()
        func append(_ id: String, _ name: String) {
            let cleanID = id.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cleanID.isEmpty, cleanID != "local" else { return }
            let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
            let display = cleanName.isEmpty ? cleanID : cleanName
            let nameKey = display.lowercased()
            guard seenIDs.insert(cleanID).inserted, seenNames.insert(nameKey).inserted else { return }
            result.append(FocusListMachine(id: cleanID, name: display))
        }
        for machine in machines {
            append(machine.id, machine.name)
        }
        for focus in model.focuses + doneItems {
            let key = FocusListFormat.machineKey(for: focus, language: language)
            if key == "local" { continue }
            let apiName = machines.first(where: { $0.id == key })?.name
            let focusName = focus.machineName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let name = apiName ?? (focusName.isEmpty ? key : focusName)
            append(key, name)
        }
        return result
    }

    private var formMachineOptions: [FocusListMachine] {
        let all = remoteMachineOptions
        guard let role = roleOptions.first(where: { $0.id == addRoleId }), let allowed = role.machines else {
            return all
        }
        let allowedSet = Set(allowed)
        return all.filter { allowedSet.contains($0.id) }
    }

    private func normalizeAddMachineSelection() {
        guard addMachineId != "local" else { return }
        if !formMachineOptions.contains(where: { $0.id == addMachineId }) {
            addMachineId = "local"
        }
    }

    private func parseMachines(_ raw: JSONValue?) -> [FocusListMachine] {
        guard let raw, !raw.isNull else { return [] }
        let rows = raw["machines"]?.arrayValue ?? raw.arrayValue ?? []
        var result: [FocusListMachine] = []
        var seen = Set<String>()
        for row in rows {
            guard let id = row["id"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty else {
                continue
            }
            let nameRaw = row["name"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let name = nameRaw.isEmpty ? id : nameRaw
            if seen.insert(id).inserted {
                result.append(FocusListMachine(id: id, name: name))
            }
        }
        return result
    }

    private func parseRoles(_ raw: JSONValue?) -> [FocusListRole] {
        guard let raw, !raw.isNull else { return [] }
        let rows = raw["roles"]?.arrayValue ?? raw.arrayValue ?? []
        var result: [FocusListRole] = []
        var seen = Set<String>()
        for row in rows {
            guard let id = row["id"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty else {
                continue
            }
            let nameRaw = row["name"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let name = nameRaw.isEmpty ? id : nameRaw
            var allowedMachines: [String]? = nil
            if let machineArray = row["machines"]?.arrayValue {
                allowedMachines = machineArray.compactMap { entry in
                    let value = entry.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    return value.isEmpty ? nil : value
                }
            }
            if seen.insert(id).inserted {
                result.append(FocusListRole(id: id, name: name, machines: allowedMachines))
            }
        }
        return result
    }

    @MainActor
    private func loadFormOptions(force: Bool = false) async {
        if optionsLoaded && !force { return }
        let machinesRaw: JSONValue? = await model.webGet("/api/v1/machines")
        let rolesRaw: JSONValue? = await model.webGet("/api/v1/roles")
        if let machinesRaw, !machinesRaw.isNull {
            machines = parseMachines(machinesRaw)
        }
        if let rolesRaw, !rolesRaw.isNull {
            roles = parseRoles(rolesRaw)
        }
        optionsLoaded = true
        normalizeAddMachineSelection()
    }

    private func decodeFinishedPage(_ raw: JSONValue?) -> (items: [FocusItem], total: Int?)? {
        guard let raw, !raw.isNull else { return nil }
        guard let data = try? JSONEncoder().encode(raw) else { return nil }
        guard let page = try? JSONDecoder().decode(FocusFinishedPage.self, from: data) else { return nil }
        return (page.items ?? [], page.total)
    }

    @MainActor
    private func loadDoneItems(force: Bool = false) async {
        guard !doneLoading else { return }
        if doneLoaded && !force { return }
        guard let client = await model.webClient() else {
            doneError = true
            return
        }
        doneLoading = true
        doneError = false
        defer { doneLoading = false }
        do {
            let request = client.buildRequest(
                method: "GET",
                path: "/api/v1/focus",
                query: [
                    URLQueryItem(name: "view", value: "finished"),
                    URLQueryItem(name: "limit", value: "50")
                ]
            )
            let raw = try await client.send(request, decoding: JSONValue.self)
            guard let page = decodeFinishedPage(raw) else {
                doneError = true
                return
            }
            doneItems = page.items
            doneTotal = page.total
            doneLoaded = true
            doneError = false
            if isSearching && !filteredDoneFocuses.isEmpty && !doneExpanded {
                doneExpanded = true
            }
        } catch is CancellationError {
            return
        } catch {
            doneError = true
        }
    }

    private func submitAdd() {
        Task {
            await performSubmitAdd()
        }
    }

    @MainActor
    private func performSubmitAdd() async {
        let text = addTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else {
            localCreateError = FocusListString.enterTitle.text(language)
            return
        }
        guard !model.isCreatingFocus else { return }
        localCreateError = nil
        let role = addRoleId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cwd = addCwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let machine = addMachineId == "local" ? nil : addMachineId
        let created = await model.createFocus(
            text: text,
            roleId: role.isEmpty ? nil : role,
            machineId: machine,
            cwd: cwd.isEmpty ? nil : cwd
        )
        if created {
            addTitle = ""
            addCwd = ""
            localCreateError = nil
            addTitleFocused = false
        }
    }

    private func markAllRead() {
        guard !ackAllBusy else { return }
        Task {
            await performAckAllUnread()
        }
    }

    @MainActor
    private func performAckAllUnread() async {
        let ids = model.focuses.filter { FocusListState.isUnreadDelivered($0) }.map(\.id)
        guard !ids.isEmpty else { return }
        ackAllBusy = true
        ackAllError = nil
        defer { ackAllBusy = false }
        if let client = await model.webClient() {
            do {
                _ = try await client.postJSON(path: "/api/v1/focus/ack", body: [:])
                await model.loadFocuses()
                await loadDoneItems(force: true)
                return
            } catch is CancellationError {
                return
            } catch {
            }
        }
        for id in ids {
            let acked = await model.performFocusAction(id: id, action: "ack")
            if !acked {
                let detail = model.focusActionError ?? FocusListString.errorFallback.text(language)
                let template = FocusListString.ackFailed.text(language)
                ackAllError = template.replacingOccurrences(of: "{0}", with: detail)
                return
            }
        }
        await loadDoneItems(force: true)
    }

    private var offlineText: String {
        "\(model.localized("state.offline")) · \(model.localized("errors.transport"))"
    }

    private var retryTitle: String {
        model.localized("actions.retry")
    }

    private var focusGroups: FocusGroups {
        var groups = FocusGroups()
        for focus in model.focuses where matchesMachine(focus) && matchesSearch(focus) {
            if FocusListState.isUnreadDelivered(focus) {
                groups.unread.append(focus)
                continue
            }
            if FocusStatusRules.isStopped(focus: focus) {
                groups.rest.append(focus)
                continue
            }
            if FocusStatusRules.asksUser(focus: focus) {
                groups.waiting.append(focus)
                continue
            }
            switch FocusListState.kind(focus.state) {
            case .doing:
                groups.running.append(focus)
            case .queued:
                groups.queued.append(focus)
            case .review:
                groups.review.append(focus)
            case .done, .dropped, .failed:
                break
            case .waiting, .blocked, .stopped, .open, .paused, .other:
                groups.rest.append(focus)
            }
        }
        groups.unread.sort { unreadSortKey($0) > unreadSortKey($1) }
        return groups
    }

    private func unreadSortKey(_ focus: FocusItem) -> String {
        if let delivered = focusExtras[focus.id]?.deliveredAt, !delivered.isEmpty {
            return delivered
        }
        return focus.updatedAt ?? ""
    }

    private var fallbackFinishedFocuses: [FocusItem] {
        model.focuses.filter { focus in
            FocusListState.isFinished(focus.state) && !FocusListState.isUnreadDelivered(focus)
        }
    }

    private var mergedDoneFocuses: [FocusItem] {
        let unreadIDs = Set(model.focuses.filter { FocusListState.isUnreadDelivered($0) }.map(\.id))
        let activeIDs = Set(model.focuses.filter { !FocusListState.isFinished($0.state) }.map(\.id))
        var seen = Set<String>()
        var result: [FocusItem] = []
        for item in doneItems + fallbackFinishedFocuses {
            guard FocusListState.isFinished(item.state) else { continue }
            guard !unreadIDs.contains(item.id), !activeIDs.contains(item.id) else { continue }
            if seen.insert(item.id).inserted {
                result.append(item)
            }
        }
        return result
    }

    private var filteredDoneFocuses: [FocusItem] {
        mergedDoneFocuses.filter { matchesMachine($0) && matchesSearch($0) }
    }

    private var doneSectionCount: Int {
        if isFiltering {
            return filteredDoneFocuses.count
        }
        if doneLoaded || doneTotal != nil {
            return max(doneTotal ?? 0, mergedDoneFocuses.count)
        }
        return fallbackFinishedFocuses.count
    }

    private var hasVisibleContent: Bool {
        let groups = focusGroups
        return !groups.waiting.isEmpty
            || !groups.running.isEmpty
            || !groups.queued.isEmpty
            || !groups.review.isEmpty
            || !groups.unread.isEmpty
            || !groups.rest.isEmpty
            || doneSectionCount > 0
    }

    private func matchesMachine(_ focus: FocusItem) -> Bool {
        guard let selected = selectedMachine else { return true }
        let key = FocusListFormat.machineKey(for: focus, language: language)
        if selected == "local" {
            return key == "local"
        }
        if key == selected { return true }
        let focusId = focus.machineId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !focusId.isEmpty { return focusId == selected }
        if let option = remoteMachineOptions.first(where: { $0.id == selected }) {
            let focusName = focus.machineName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return !focusName.isEmpty && (focusName == option.name || focusName == selected)
        }
        return false
    }

    private func matchesSearch(_ focus: FocusItem) -> Bool {
        let tokens = searchTokens
        guard !tokens.isEmpty else { return true }
        var haystack = FocusListFormat.searchText(for: focus, language: language)
        if let summary = focusExtras[focus.id]?.noticeSummary, !summary.isEmpty {
            haystack += "\n" + FocusListFormat.normalizedSearch(summary)
        }
        return tokens.allSatisfy { haystack.contains($0) }
    }

    @ViewBuilder
    private var content: some View {
        if isInitialLoading {
            loadingContent
        } else if !hasVisibleContent {
            emptyContent
        } else {
            groupsContent
        }
    }

    private var loadingContent: some View {
        VStack(alignment: .leading, spacing: 12) {
            groupHeading(FocusListString.runningLoading.text(language), colorToken: "fg-faint")
            FocusListSkeletonRow(showWorkers: true)
            groupHeading(FocusListString.reviewLoading.text(language), colorToken: "fg-faint")
                .padding(.top, 4)
            FocusListSkeletonRow()
        }
        .padding(.top, 4)
    }

    @ViewBuilder
    private var emptyContent: some View {
        if model.focuses.isEmpty, let error = model.focusListError, !error.isEmpty {
            FocusListPanelNote(
                text: error,
                isFail: true,
                actionTitle: retryTitle,
                action: { Task { await reloadAll() } }
            )
        } else if model.focuses.isEmpty && model.isOffline {
            FocusListPanelNote(
                text: offlineText,
                actionTitle: retryTitle,
                action: { Task { await reloadAll() } }
            )
        } else if isSearching {
            FocusListPanelEmpty(
                text: FocusListString.noMatch(trimmedQuery, language),
                actionTitle: model.localized("focus.clearSearch"),
                action: { query = "" }
            )
        } else if selectedMachine != nil {
            FocusListPanelEmpty(
                text: FocusListString.noFocusOnThisMachine.text(language),
                actionTitle: FocusListString.viewAllMachines.text(language),
                action: { selectedMachine = nil }
            )
        } else {
            FocusListPanelEmpty(text: FocusListString.empty.text(language))
        }
    }

    private var groupsContent: some View {
        let groups = focusGroups
        return VStack(alignment: .leading, spacing: 12) {
            if let error = model.focusListError, !error.isEmpty {
                FocusListPanelNote(
                    text: error,
                    isFail: true,
                    actionTitle: retryTitle,
                    action: { Task { await reloadAll() } }
                )
            }
            if model.isOffline {
                FocusListPanelNote(
                    text: offlineText,
                    actionTitle: retryTitle,
                    action: { Task { await reloadAll() } }
                )
            }
            if !groups.waiting.isEmpty {
                groupSection(FocusListString.waitingGroup.text(language), items: groups.waiting)
            }
            if !groups.running.isEmpty {
                groupSection(FocusListString.runningGroup.text(language), items: groups.running)
            }
            if !groups.queued.isEmpty {
                groupSection(FocusListString.queuedGroup.text(language), items: groups.queued)
            }
            if !groups.review.isEmpty {
                groupSection(FocusListString.reviewGroup.text(language), items: groups.review)
            }
            if !groups.unread.isEmpty {
                unreadSection(groups.unread)
            }
            if !groups.rest.isEmpty {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(groups.rest, id: \.id) { focus in
                        focusCard(focus)
                    }
                }
            }
            if doneSectionCount > 0 || doneExpanded {
                doneSection
            }
        }
        .padding(.top, 4)
    }

    private func groupHeading(_ title: String, colorToken: String = "fg-muted") -> some View {
        Text(title)
            .font(.system(size: 12, weight: .semibold, design: .monospaced))
            .foregroundStyle(CtrlDesign.color(colorToken, palette: palette, dark: dark))
            .lineLimit(1)
            .accessibilityAddTraits(.isHeader)
    }

    private func groupSection(_ title: String, items: [FocusItem]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            groupHeading("\(title) \(items.count)")
            VStack(alignment: .leading, spacing: 12) {
                ForEach(items, id: \.id) { focus in
                    focusCard(focus)
                }
            }
        }
    }

    private func unreadSection(_ items: [FocusItem]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 8) {
                groupHeading("\(FocusListString.unreadGroup.text(language)) \(items.count)")
                Spacer(minLength: 0)
                Button {
                    markAllRead()
                } label: {
                    Text(FocusListString.markAllRead.text(language))
                        .font(.system(size: 12))
                        .foregroundStyle(mutedColor)
                        .frame(minHeight: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(ackAllBusy)
                .opacity(ackAllBusy ? 0.5 : 1)
                .accessibilityIdentifier("focus-unread-all")
            }
            if let ackAllError, !ackAllError.isEmpty {
                FocusListPanelNote(text: ackAllError, isFail: true)
            }
            VStack(alignment: .leading, spacing: 12) {
                ForEach(items, id: \.id) { focus in
                    focusCard(focus)
                }
            }
        }
    }

    private var doneTitle: String {
        language == .zhCN ? "已完成 \(doneSectionCount)" : "Done: \(doneSectionCount)"
    }

    private var doneSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                toggleDone()
            } label: {
                HStack(alignment: .center, spacing: 8) {
                    groupHeading(doneTitle, colorToken: "fg-muted")
                    Spacer(minLength: 0)
                    Text((doneExpanded ? FocusListString.collapse : FocusListString.expand).text(language))
                        .font(.system(size: 12, weight: .medium, design: .monospaced))
                        .foregroundStyle(faintColor)
                }
                .frame(minHeight: 32)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("focus-done-toggle")
            .accessibilityValue(Text(doneExpanded ? FocusListString.collapse.text(language) : FocusListString.expand.text(language)))

            if doneExpanded {
                if !filteredDoneFocuses.isEmpty {
                    VStack(alignment: .leading, spacing: 12) {
                        ForEach(filteredDoneFocuses, id: \.id) { focus in
                            focusCard(focus, isDone: true)
                        }
                    }
                    if doneError {
                        FocusListPanelNote(
                            text: FocusListString.doneLoadError.text(language),
                            actionTitle: retryTitle,
                            action: { Task { await loadDoneItems(force: true) } }
                        )
                    }
                    if doneLoaded && !doneLoading && !doneError && doneSectionCount <= mergedDoneFocuses.count {
                        Text(FocusListString.allLoaded.text(language))
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(faintColor)
                            .padding(.top, 4)
                    }
                } else if doneLoading {
                    FocusListSkeletonRow()
                } else if doneError {
                    FocusListPanelNote(
                        text: FocusListString.doneLoadError.text(language),
                        actionTitle: retryTitle,
                        action: { Task { await loadDoneItems(force: true) } }
                    )
                }
            }
        }
    }

    private func toggleDone() {
        if doneExpanded {
            doneExpanded = false
            return
        }
        doneExpanded = true
        if !doneLoaded || doneError {
            Task {
                await loadDoneItems(force: doneError)
            }
        }
    }

    @ViewBuilder
    private func focusCard(_ focus: FocusItem, isDone: Bool = false) -> some View {
        let extra = focusExtras[focus.id]
        FocusRow(
            focus: focus,
            selected: selectedID == focus.id,
            isDone: isDone,
            summaryOverride: extra?.noticeSummary,
            timeOverride: extra?.deliveredAt
        )
        .contentShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
        .onTapGesture {
            FocusTagTipCenter.shared.hide()
            onSelect?(focus.id)
        }
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("focus-row-\(focus.id)")
        .accessibilityHint(Text(model.localized("focus.detail")))
    }
}
#else
struct FocusListPlaceholder {}
#endif

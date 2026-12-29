#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

private func settingsL(_ zh: String, _ en: String, _ language: CtrlLanguage) -> String {
    language == .enUS ? en : zh
}

private func settingsSafeIdentifier(_ raw: String) -> String {
    String(raw.map { character in
        if character.isLetter || character.isNumber || character == "_" || character == "-" {
            return character
        }
        return "_"
    })
}

private enum SettingsRowPhase: Equatable {
    case idle
    case saving
    case saved(String)
}

private struct SettingsBlockGroup: Identifiable {
    let id: String
    let title: String
    let settings: [SettingView]
}

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var query = ""
    @State private var showAdvanced = false
    @State private var showSignOutConfirmation = false
    @FocusState private var searchFocused: Bool

    private let blockOrder = [
        "model",
        "provider",
        "memory",
        "jobs",
        "automation",
        "observe",
        "appearance",
        "other"
    ]

    private var language: CtrlLanguage { model.effectiveLanguage }

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    private var allSettings: [SettingView] {
        model.settingsResponse?.settings ?? []
    }

    private var normalizedQuery: String {
        query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private var isSearching: Bool {
        !normalizedQuery.isEmpty
    }

    private var hasSettingsError: Bool {
        !(model.settingsError ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var showSkeleton: Bool {
        model.settingsResponse == nil && !hasSettingsError && !model.isOffline
    }

    private var overriddenCount: Int {
        allSettings.filter { $0.overridden }.count
    }

    private var summaryCount: Int {
        if isSearching {
            return groups.reduce(0) { $0 + $1.settings.count }
        }
        if showAdvanced {
            return allSettings.count
        }
        return allSettings.filter { $0.tier.lowercased() != "advanced" }.count
    }

    private var groups: [SettingsBlockGroup] {
        let trimmedQuery = normalizedQuery
        var buckets: [String: [SettingView]] = [:]
        for setting in allSettings {
            if !trimmedQuery.isEmpty && !searchText(for: setting).contains(trimmedQuery) {
                continue
            }
            let block = canonicalBlock(for: setting)
            buckets[block, default: []].append(setting)
        }
        return blockOrder.compactMap { block in
            guard let items = buckets[block], !items.isEmpty else { return nil }
            return SettingsBlockGroup(id: block, title: blockTitle(block), settings: items)
        }
    }

    var body: some View {
        ZStack(alignment: .topLeading) {
            CtrlDesign.page(palette: palette, dark: dark)
                .ignoresSafeArea()

            VStack(spacing: 0) {
                topControls
                ScrollView {
                    scrollContent
                }
                .ctrlScrollEdgeEffect()
                .ctrlDismissKeyboardOnScroll()
                .refreshable {
                    await model.refreshSettingsData()
                }
            }
            .frame(maxWidth: 440, alignment: .topLeading)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .confirmationDialog(
            Text(model.localized("auth.signOut")),
            isPresented: $showSignOutConfirmation,
            titleVisibility: .visible
        ) {
            Button(role: .destructive) {
                Task { await model.signOut() }
            } label: {
                Text(model.localized("auth.signOut"))
            }
            Button(role: .cancel) {
            } label: {
                Text(model.localized("actions.cancel"))
            }
        } message: {
            Text(model.localized("settings.signOutMessage"))
        }
        .task {
            if model.agentDetail == nil && !model.isLoadingAgentDetail {
                await model.loadAgentDetail()
            }
            if model.settingsResponse == nil && !model.isLoadingSettings {
                await model.loadSettings()
            }
            if model.onboarding == nil && !model.isLoadingOnboarding {
                await model.loadOnboarding()
            }
        }
    }

    // MARK: - Top fixed controls

    private var topControls: some View {
        VStack(alignment: .leading, spacing: 0) {
            searchField
                .padding(.horizontal, 16)
                .padding(.top, 12)
            summaryRow
                .padding(.horizontal, 16)
                .padding(.top, 8)
            if model.isOffline {
                settingsBanner(
                    message: "\(model.localized("state.offline")) · \(model.localized("errors.transport"))",
                    icon: "wifi.slash",
                    token: "conn-warn",
                    retryTitle: model.localized("actions.retry"),
                    retryIdentifier: "settings-offline-retry"
                ) {
                    Task { await model.refreshSettingsData() }
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
            }
            if hasSettingsError, let error = model.settingsError {
                let bannerMessage = model.settingsResponse == nil
                    ? settingsL("设置列表加载失败：\(error)", "Failed to load settings: \(error)", language)
                    : error
                settingsBanner(
                    message: bannerMessage,
                    icon: "exclamationmark.triangle",
                    token: "danger",
                    retryTitle: model.localized("actions.retry"),
                    retryIdentifier: "settings-retry"
                ) {
                    Task { await model.loadSettings() }
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
            }
        }
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .ctrlSymbol(size: 15, weight: .medium)
                .foregroundStyle(c("fg-muted"))
                .accessibilityHidden(true)
            TextField(
                settingsL("搜索设置项…", "Search settings…", language),
                text: $query,
                prompt: Text(settingsL("搜索设置项…", "Search settings…", language))
                    .foregroundStyle(c("fg-faint"))
            )
            .textFieldStyle(.plain)
            .ctrlFont(.small)
            .foregroundStyle(c("fg"))
            .focused($searchFocused)
            .submitLabel(.search)
            .accessibilityIdentifier("settings-search-field")
            .accessibilityLabel(Text(settingsL("搜索设置项", "Search settings", language)))
            #if os(iOS)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            #endif
            if !query.isEmpty {
                Button {
                    query = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .ctrlSymbol(size: 15, weight: .medium)
                        .foregroundStyle(c("fg-faint"))
                        .frame(width: 32, height: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("settings-search-clear")
                .accessibilityLabel(Text(settingsL("清空搜索", "Clear search", language)))
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, 4)
        .frame(height: 44)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(c("bg-soft"))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(searchFocused ? c("accent") : c("line-strong"), lineWidth: searchFocused ? 1.5 : 1)
                .allowsHitTesting(false)
        )
    }

    private var summaryRow: some View {
        HStack(alignment: .center, spacing: 4) {
            Text(settingsL("\(summaryCount) 项", "\(summaryCount) items", language))
                .font(.system(size: 13))
                .monospacedDigit()
                .foregroundStyle(c("fg-muted"))
            Text("·")
                .font(.system(size: 13))
                .foregroundStyle(c("fg-faint"))
                .accessibilityHidden(true)
            Button {
                showAdvanced.toggle()
            } label: {
                Text(advancedToggleTitle)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(showAdvanced ? c("fg") : c("fg-muted"))
                    .frame(minHeight: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("settings-advanced-toggle")
            .accessibilityLabel(Text(advancedToggleTitle))
            .accessibilityAddTraits(showAdvanced ? .isSelected : [])
            Spacer(minLength: 8)
            Text(settingsL("已改 \(overriddenCount) 项", "\(overriddenCount) changed", language))
                .ctrlFont(.micro)
                .monospacedDigit()
                .foregroundStyle(c("fg-muted"))
                .accessibilityIdentifier("settings-changed-count")
        }
        .frame(minHeight: 28)
    }

    private var advancedToggleTitle: String {
        if showAdvanced {
            return settingsL("隐藏高级配置", "Hide advanced settings", language)
        }
        return settingsL("显示高级配置", "Show advanced settings", language)
    }

    // MARK: - Scroll content

    private var scrollContent: some View {
        VStack(alignment: .leading, spacing: 0) {
            if showSkeleton {
                SettingsSkeletonView()
            } else if allSettings.isEmpty {
                if !hasSettingsError && !model.isOffline {
                    Text(settingsL("没有可调的设置。", "No settings to adjust.", language))
                        .ctrlFont(.small)
                        .foregroundStyle(c("fg-muted"))
                        .padding(.vertical, 24)
                }
            } else if isSearching && groups.isEmpty {
                searchEmptyState
            } else {
                VStack(alignment: .leading, spacing: 24) {
                    if !isSearching {
                        providerStubSection
                    }
                    ForEach(groups) { group in
                        SettingsGroupSection(
                            group: group,
                            showAdvanced: showAdvanced,
                            isSearching: isSearching
                        )
                    }
                }
            }
            bottomSections
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, 24)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var providerStubSection: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .center, spacing: 8) {
                Text(settingsL("模型供应商与接入点", "Model providers & endpoints", language))
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(c("fg"))
                    .lineLimit(1)
                Text("0")
                    .ctrlFont(.monoSmall)
                    .monospacedDigit()
                    .foregroundStyle(c("fg-muted"))
                Spacer(minLength: 8)
                Text(settingsL("+ 添加供应商", "+ Add provider", language))
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(c("fg-muted"))
            }
            .frame(minHeight: 32)
            .padding(.bottom, 12)
            .overlay(alignment: .bottom) { CtrlHairline() }
            Text(settingsL("还没有配置接入点，点击“添加供应商”开始配置。", "No endpoint configured yet. Choose Add provider to start.", language))
                .ctrlFont(.micro)
                .foregroundStyle(c("fg-muted"))
                .padding(.vertical, 12)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("settings-provider-stub")
    }

    private var searchEmptyState: some View {
        HStack(spacing: 12) {
            Text(settingsL("没有匹配的设置项", "No matching settings", language))
                .ctrlFont(.small)
                .foregroundStyle(c("fg-muted"))
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            Button {
                query = ""
            } label: {
                Text(settingsL("重置", "Reset", language))
                    .ctrlFont(.smallMedium)
                    .foregroundStyle(c("accent"))
                    .padding(.horizontal, 8)
                    .frame(minHeight: 32)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("settings-search-reset")
            .accessibilityLabel(Text(settingsL("重置搜索", "Reset search", language)))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(c("surface-soft"))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(c("line"), lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("settings-search-empty")
    }

    private func settingsBanner(
        message: String,
        icon: String,
        token: String,
        retryTitle: String,
        retryIdentifier: String,
        retry: @escaping () -> Void
    ) -> some View {
        HStack(alignment: .center, spacing: 8) {
            Image(systemName: icon)
                .ctrlSymbol(size: 14, weight: .semibold)
                .foregroundStyle(c(token))
                .accessibilityHidden(true)
            Text(message)
                .ctrlFont(.micro)
                .foregroundStyle(c("fg-body"))
                .lineLimit(3)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            Button(action: retry) {
                Text(retryTitle)
                    .ctrlFont(.microMedium)
                    .foregroundStyle(c("accent"))
                    .padding(.horizontal, 8)
                    .frame(minHeight: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier(retryIdentifier)
            .accessibilityLabel(Text(retryTitle))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(c("surface-soft"))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(c("line"), lineWidth: 1)
        )
    }

    // MARK: - Bottom sections

    private var bottomSections: some View {
        VStack(alignment: .leading, spacing: 0) {
            CtrlHairline()
            infoSection
                .padding(.top, 16)
            signOutButton
                .padding(.top, 16)
            #if os(macOS)
            shortcutsSection
                .padding(.top, 24)
            #endif
        }
        .padding(.top, 24)
    }

    private var infoSection: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(model.localized("settings.serverInfo"))
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(c("fg"))
                Spacer(minLength: 0)
            }
            .frame(minHeight: 32)
            .padding(.bottom, 8)
            .overlay(alignment: .bottom) { CtrlHairline() }

            infoRow(
                label: model.localized("settings.serverURL"),
                value: model.serverURL.absoluteString,
                token: "fg-dim",
                mono: true
            )
            infoRow(
                label: model.localized("settings.auth"),
                value: model.authStateLabel,
                token: CtrlDesign.token(for: model.authState),
                mono: false,
                dotToken: CtrlDesign.token(for: model.authState),
                dotPulsing: model.authState == .checking
            )
            infoRow(
                label: model.localized("nav.agent"),
                value: model.agentNameText,
                token: "fg"
            )
            infoRow(
                label: model.localized("onboarding.provider"),
                value: model.sessionModelText,
                token: "fg-dim"
            )
            infoRow(
                label: model.localized("onboarding.workspace"),
                value: workspaceValue,
                token: "fg-dim",
                mono: true
            )
            infoRow(
                label: model.localized("session.uptime"),
                value: model.sessionUptimeText,
                token: "fg-dim"
            )
            infoRow(
                label: model.localized("timeline.events"),
                value: model.sessionEventCountText,
                token: "fg-dim"
            )
            infoRow(
                label: model.localized("settings.sse"),
                value: model.sseStateLabel,
                token: CtrlDesign.token(for: model.sseState),
                mono: false,
                dotToken: CtrlDesign.token(for: model.sseState),
                dotPulsing: model.sseState == .connecting || model.sseState == .reconnecting
            )
        }
    }

    private var workspaceValue: String {
        let sessionWorkspace = model.sessionCwdText
        if sessionWorkspace != AppFormat.dash {
            return sessionWorkspace
        }
        if let workspace = model.onboarding?.workspace.trimmingCharacters(in: .whitespacesAndNewlines),
           !workspace.isEmpty {
            return workspace
        }
        return sessionWorkspace
    }

    private func infoRow(
        label: String,
        value: String,
        token: String = "fg-dim",
        mono: Bool = true,
        dotToken: String? = nil,
        dotPulsing: Bool = false
    ) -> some View {
        HStack(alignment: .center, spacing: 12) {
            Text(label)
                .ctrlFont(.small)
                .foregroundStyle(c("fg"))
                .lineLimit(1)
                .layoutPriority(1)
            Spacer(minLength: 8)
            if let dotToken {
                HStack(spacing: 5) {
                    CtrlStatusDot(token: dotToken, size: 7, pulsing: dotPulsing)
                    Text(value)
                        .ctrlFont(.microMedium)
                        .foregroundStyle(c(dotToken))
                        .lineLimit(1)
                }
            } else {
                Text(value)
                    .ctrlFont(mono ? .monoSmall : .smallMedium)
                    .foregroundStyle(c(token))
                    .monospacedDigit()
                    .multilineTextAlignment(.trailing)
                    .lineLimit(2)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(minHeight: 36)
        .overlay(alignment: .bottom) { CtrlHairline() }
        .accessibilityElement(children: .combine)
    }

    private var signOutButton: some View {
        Button {
            showSignOutConfirmation = true
        } label: {
            HStack(spacing: 8) {
                if model.isSigningOut {
                    ProgressView()
                        .controlSize(.small)
                        .tint(c("danger"))
                } else {
                    Image(systemName: "rectangle.portrait.and.arrow.right")
                        .ctrlSymbol(size: 15, weight: .medium)
                        .foregroundStyle(c("danger"))
                }
                Text(model.localized("auth.signOut"))
                    .ctrlFont(.smallSemibold)
                    .foregroundStyle(c("danger"))
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .frame(maxWidth: .infinity, minHeight: 44)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(c("bg"))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(c("line-strong"), lineWidth: 1)
            )
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(model.isSigningOut)
        .accessibilityIdentifier("settings-sign-out")
        .accessibilityLabel(Text(model.localized("a11y.signOut")))
    }

    #if os(macOS)
    private var shortcutsSection: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(model.localized("settings.shortcuts"))
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(c("fg"))
                .frame(minHeight: 32)
                .padding(.bottom, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .overlay(alignment: .bottom) { CtrlHairline() }
            shortcutRow(label: model.localized("palette.title"), keys: ["⌘", "K"])
            shortcutRow(label: model.localized("actions.refresh"), keys: ["⌘", "R"])
            shortcutRow(label: model.localized("actions.find"), keys: ["⌘", "F"])
            shortcutRow(label: model.localized("nav.sessions"), keys: ["⌘", "1"])
            shortcutRow(label: model.localized("nav.focus"), keys: ["⌘", "2"])
            shortcutRow(label: model.localized("nav.settings"), keys: ["⌘", "3"])
        }
    }

    private func shortcutRow(label: String, keys: [String]) -> some View {
        HStack(spacing: 8) {
            Text(label)
                .ctrlFont(.micro)
                .foregroundStyle(c("fg-dim"))
            Spacer(minLength: 8)
            HStack(spacing: 4) {
                ForEach(keys, id: \.self) { key in
                    Text(key)
                        .ctrlFont(.monoMeta)
                        .foregroundStyle(c("fg-muted"))
                        .frame(minWidth: 24, minHeight: 24)
                        .padding(.horizontal, 4)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(c("surface-soft"))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .strokeBorder(c("line"), lineWidth: 1)
                        )
                }
            }
        }
        .frame(minHeight: 32)
        .overlay(alignment: .bottom) { CtrlHairline() }
        .accessibilityElement(children: .combine)
    }
    #endif

    // MARK: - Settings grouping

    private func canonicalBlock(for setting: SettingView) -> String {
        let block = setting.block.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let group = setting.group.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let key = setting.key.lowercased()
        if block == "model" {
            if group.contains("provider") || key.contains("provider") {
                return "provider"
            }
            return "model"
        }
        if ["appearance", "memory", "jobs", "automation", "observe"].contains(block) {
            return block
        }
        if block.contains("provider") || group.contains("provider") || key.contains("provider") {
            return "provider"
        }
        return "other"
    }

    private func blockTitle(_ block: String) -> String {
        switch block {
        case "appearance":
            return settingsL("外观", "Appearance", language)
        case "model":
            return settingsL("模型与推理", "Model & reasoning", language)
        case "provider":
            return settingsL("模型供应商与接入点", "Model providers & endpoints", language)
        case "memory":
            return settingsL("记忆与召回", "Memory & recall", language)
        case "jobs":
            return settingsL("并发与任务", "Concurrency & jobs", language)
        case "automation":
            return settingsL("自动调度", "Scheduling", language)
        case "observe":
            return settingsL("观测与告警", "Observe & alerts", language)
        default:
            return settingsL("其他", "Other", language)
        }
    }

    private func searchText(for setting: SettingView) -> String {
        let block = canonicalBlock(for: setting)
        let options = (setting.options ?? []).joined(separator: " ")
        let value = AppFormat.jsonValue(setting.valueUnknown == true ? setting.fallback : setting.value)
        let fallback = AppFormat.jsonValue(setting.fallback)
        return [
            setting.key,
            setting.label,
            setting.notes,
            setting.group,
            setting.block,
            blockTitle(block),
            value,
            fallback,
            options,
            setting.unit ?? ""
        ].joined(separator: " ").lowercased()
    }
}

// MARK: - Group section

private struct SettingsGroupSection: View {
    let group: SettingsBlockGroup
    let showAdvanced: Bool
    let isSearching: Bool

    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var folded = false
    @State private var advancedOpen = false

    private var language: CtrlLanguage { model.effectiveLanguage }

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    var body: some View {
        let basic = group.settings.filter { $0.tier.lowercased() != "advanced" }
        let advanced = group.settings.filter { $0.tier.lowercased() == "advanced" }
        let isFolded = isSearching ? false : folded

        VStack(alignment: .leading, spacing: 0) {
            groupHeader(isFolded: isFolded)
            if !isFolded {
                if isSearching {
                    ForEach(basic + advanced, id: \.key) { setting in
                        SettingsRowView(setting: setting)
                    }
                } else {
                    ForEach(basic, id: \.key) { setting in
                        SettingsRowView(setting: setting)
                    }
                    if !advanced.isEmpty {
                        advancedSummary(count: advanced.count)
                        if advancedOpen {
                            ForEach(advanced, id: \.key) { setting in
                                SettingsRowView(setting: setting)
                            }
                        }
                    }
                }
            }
        }
        .onAppear {
            advancedOpen = showAdvanced
        }
        .onChange(of: showAdvanced) { _, newValue in
            advancedOpen = newValue
        }
        .onChange(of: isSearching) { _, searching in
            if searching { folded = false }
        }
    }

    private func groupHeader(isFolded: Bool) -> some View {
        HStack(spacing: 8) {
            Text(group.title)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(c("fg"))
                .lineLimit(1)
            Text("\(group.settings.count)")
                .ctrlFont(.monoSmall)
                .monospacedDigit()
                .foregroundStyle(c("fg-muted"))
            Spacer(minLength: 8)
            Button {
                if !isSearching {
                    folded.toggle()
                }
            } label: {
                HStack(spacing: 4) {
                    Text(isFolded ? settingsL("展开", "Expand", language) : settingsL("收起", "Collapse", language))
                        .ctrlFont(.microMedium)
                    Image(systemName: "chevron.down")
                        .ctrlSymbol(size: 10, weight: .semibold)
                        .rotationEffect(.degrees(isFolded ? -90 : 0))
                }
                .foregroundStyle(c("fg-faint"))
                .frame(minHeight: 24)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isSearching)
            .accessibilityIdentifier("settings-group-\(group.id)-fold")
            .accessibilityLabel(
                Text(
                    group.title + " " + (isFolded ? settingsL("展开", "Expand", language) : settingsL("收起", "Collapse", language))
                )
            )
        }
        .frame(minHeight: 32)
        .padding(.bottom, 8)
        .overlay(alignment: .bottom) { CtrlHairline() }
    }

    private func advancedSummary(count: Int) -> some View {
        Button {
            advancedOpen.toggle()
        } label: {
            HStack(spacing: 4) {
                Text(settingsL("高级配置 \(count) 项", "\(count) advanced settings", language))
                    .ctrlFont(.micro)
                    .foregroundStyle(c("fg-muted"))
                Spacer(minLength: 8)
                Image(systemName: "chevron.down")
                    .ctrlSymbol(size: 10, weight: .semibold)
                    .foregroundStyle(c("fg-faint"))
                    .rotationEffect(.degrees(advancedOpen ? 180 : 0))
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("setting-\(group.id)-advanced")
        .overlay(alignment: .bottom) {
            if advancedOpen {
                CtrlHairline()
            }
        }
    }
}

// MARK: - Setting row

private struct SettingsRowView: View {
    let setting: SettingView

    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var draft: String
    @State private var notesExpanded = false
    @State private var phase: SettingsRowPhase = .idle
    @State private var rowError: String?
    @State private var isBusy = false
    @State private var savedToken = UUID()
    @State private var draftRevision = 0
    @State private var pendingEnum: String?
    @State private var pendingBool: Bool?
    @FocusState private var fieldFocused: Bool

    init(setting: SettingView) {
        self.setting = setting
        _draft = State(initialValue: Self.rawText(setting.value))
    }

    private var language: CtrlLanguage { model.effectiveLanguage }

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    private var kind: String {
        setting.kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private var isEnum: Bool { kind == "enum" }
    private var isInt: Bool { kind == "int" }
    private var isBool: Bool { kind == "bool" }

    private var controlWidth: CGFloat {
        if isBool { return 52 }
        if isInt { return 136 }
        return 176
    }

    private var currentRawValue: String {
        Self.rawText(setting.value)
    }

    private var displayValue: String {
        let raw = currentRawValue
        return raw.isEmpty ? "—" : raw
    }

    private var notesText: String {
        setting.notes.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var metaText: String {
        notesText.isEmpty ? hintText : notesText
    }

    private var notesContent: String {
        notesText.isEmpty ? hintText : notesText
    }

    private var rangeText: String {
        let low = setting.min
        let high = setting.max
        let bounds: String
        if let low, let high {
            bounds = "\(formatBound(low)) – \(formatBound(high))"
        } else if let low {
            bounds = "≥ \(formatBound(low))"
        } else if let high {
            bounds = "≤ \(formatBound(high))"
        } else {
            bounds = ""
        }
        guard !bounds.isEmpty else { return "" }
        if let unit = setting.unit, !unit.isEmpty {
            return "\(bounds) \(unit)"
        }
        return bounds
    }

    private var hintText: String {
        let fallbackText = Self.rawText(setting.fallback)
        let display = fallbackText.isEmpty
            ? settingsL("空", "Empty", language)
            : fallbackText
        let defaultText = settingsL("默认 \(display)", "Default \(display)", language)
        if rangeText.isEmpty {
            return defaultText
        }
        return "\(rangeText) · \(defaultText)"
    }

    private var numericPlaceholder: String {
        rangeText.isEmpty ? hintText : rangeText
    }

    private var boolValue: Bool {
        if let pendingBool { return pendingBool }
        if let value = setting.value.boolValue { return value }
        if let value = setting.value.numberValue { return value != 0 }
        if case .string(let raw) = setting.value {
            let lowered = raw.lowercased()
            return lowered == "1" || lowered == "true"
        }
        return setting.fallback.boolValue ?? false
    }

    private var enumOptions: [String] {
        var options = setting.options ?? []
        if options.isEmpty {
            switch setting.key {
            case "theme":
                options = ["auto", "light", "dark"]
            case "palette":
                options = ["candy", "terracotta", "forest", "dusk"]
            case "language":
                options = ["auto", "zh-CN", "en-US"]
            default:
                options = []
            }
        }
        let current = currentRawValue
        if !current.isEmpty && !options.contains(current) {
            options.append(current)
        }
        return options
    }

    private var effectiveEnumValue: String {
        if let pendingEnum { return pendingEnum }
        return currentRawValue
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    labelLine
                    keyAndNotes
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                VStack(alignment: .trailing, spacing: 4) {
                    control
                    rowFooter
                }
                .frame(width: controlWidth, alignment: .trailing)
            }
            if let rowError {
                errorLine(rowError)
            }
            if notesExpanded {
                expandedNotes
            }
        }
        .padding(.vertical, 12)
        .overlay(alignment: .bottom) { CtrlHairline() }
        .animation(.easeInOut(duration: 0.15), value: notesExpanded)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("setting-\(setting.key)")
    }

    private var labelLine: some View {
        HStack(alignment: .top, spacing: 4) {
            Text(setting.label)
                .ctrlFont(.smallSemibold)
                .foregroundStyle(c("fg"))
                .lineLimit(3)
                .fixedSize(horizontal: false, vertical: true)
                .layoutPriority(1)
            Button {
                notesExpanded.toggle()
            } label: {
                Image(systemName: "questionmark.circle")
                    .ctrlSymbol(size: 13, weight: .medium)
                    .foregroundStyle(c(notesExpanded ? "accent" : "fg-faint"))
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("setting-\(setting.key)-info")
            .accessibilityLabel(Text(settingsL("说明：\(setting.label)", "Description: \(setting.label)", language)))
            .accessibilityValue(Text(notesExpanded ? settingsL("已展开", "Expanded", language) : settingsL("已收起", "Collapsed", language)))
            #if os(macOS)
            .help(notesText.isEmpty ? hintText : "\(notesText)\n\(hintText)")
            #endif
            if setting.overridden {
                badge(settingsL("已改", "Modified", language), token: "accent", identifier: "setting-\(setting.key)-badge")
            }
            if setting.valueUnknown == true {
                badge(settingsL("当前值已不可用", "Current value is no longer available", language), token: "conn-warn", identifier: "setting-\(setting.key)-unknown")
            }
            if setting.restartRequired == true {
                badge(settingsL("需重启", "Restart required", language), token: "conn-warn", identifier: "setting-\(setting.key)-restart")
            }
        }
    }

    private var keyAndNotes: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(setting.key)
                .ctrlFont(.monoSmall)
                .foregroundStyle(c("fg-faint"))
                .lineLimit(1)
                .truncationMode(.middle)
            Text(metaText)
                .ctrlFont(.micro)
                .foregroundStyle(c("fg-muted"))
                .lineLimit(notesExpanded ? nil : 2)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var expandedNotes: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(notesContent)
                .ctrlFont(.micro)
                .foregroundStyle(c("fg-muted"))
                .lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
            if !notesText.isEmpty {
                Text(hintText)
                    .ctrlFont(.tiny)
                    .foregroundStyle(c("fg-faint"))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(c("surface-soft"))
        )
        .overlay(alignment: .leading) {
            Rectangle()
                .fill(c("line-strong"))
                .frame(width: 2)
        }
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .accessibilityIdentifier("setting-\(setting.key)-notes")
    }

    private func badge(_ text: String, token: String, identifier: String) -> some View {
        Text(text)
            .ctrlFont(.microMedium)
            .foregroundStyle(c(token))
            .lineLimit(1)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(CtrlDesign.wash(token, dark ? 0.18 : 0.10, palette: palette, dark: dark))
            )
            .fixedSize(horizontal: true, vertical: false)
            .accessibilityIdentifier(identifier)
    }

    @ViewBuilder
    private var control: some View {
        switch kind {
        case "enum":
            enumControl
        case "int":
            textFieldControl(numeric: true)
        case "bool":
            boolControl
        default:
            textFieldControl(numeric: false)
        }
    }

    private var enumControl: some View {
        Menu {
            ForEach(enumOptions, id: \.self) { option in
                Button {
                    selectEnum(option)
                } label: {
                    HStack(spacing: 8) {
                        Text(enumOptionLabel(option))
                        if option == effectiveEnumValue {
                            Image(systemName: "checkmark")
                        }
                    }
                }
                .accessibilityIdentifier("setting-\(setting.key)-option-\(settingsSafeIdentifier(option))")
            }
        } label: {
            HStack(spacing: 6) {
                Text(enumDisplayLabel)
                    .ctrlFont(.smallMedium)
                    .foregroundStyle(c("fg"))
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 0)
                Image(systemName: "chevron.down")
                    .ctrlSymbol(size: 10, weight: .semibold)
                    .foregroundStyle(c("fg-faint"))
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 10)
            .frame(height: 36)
            .frame(maxWidth: .infinity)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(c("bg"))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(c("line-strong"), lineWidth: 1)
                    .allowsHitTesting(false)
            )
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .disabled(isBusy)
        .accessibilityIdentifier("setting-\(setting.key)-control")
        .accessibilityLabel(Text(setting.label))
        .accessibilityValue(Text(enumDisplayLabel))
    }

    private var enumDisplayLabel: String {
        let raw = effectiveEnumValue
        if raw.isEmpty { return "—" }
        return enumOptionLabel(raw)
    }

    private func enumOptionLabel(_ raw: String) -> String {
        let base: String
        switch setting.key {
        case "theme":
            switch raw {
            case "auto": base = model.localized("theme.auto")
            case "light": base = model.localized("theme.light")
            case "dark": base = model.localized("theme.dark")
            default: base = raw
            }
        case "palette":
            switch raw {
            case "candy", "terracotta", "forest", "dusk":
                base = model.localized("palette.\(raw)")
            default:
                base = raw
            }
        case "language":
            switch raw {
            case "auto": base = model.localized("language.autoShort")
            case "zh-CN": base = model.localized("language.zhCNShort")
            case "en-US": base = settingsL("English", "English", language)
            default: base = raw
            }
        default:
            base = raw
        }
        if setting.valueUnknown == true && raw == currentRawValue {
            return base + settingsL("（当前值已不可用）", " (current value unavailable)", language)
        }
        return base
    }

    private var boolControl: some View {
        Toggle(isOn: Binding(
            get: { boolValue },
            set: { newValue in
                guard !isBusy else { return }
                pendingBool = newValue
                Task { await commit(.bool(newValue)) }
            }
        )) {
            EmptyView()
        }
        .labelsHidden()
        .toggleStyle(.switch)
        .tint(c("accent"))
        .disabled(isBusy)
        .frame(width: 52, height: 36, alignment: .trailing)
        .accessibilityIdentifier("setting-\(setting.key)-toggle")
        .accessibilityLabel(Text(setting.label))
    }

    private func textFieldControl(numeric: Bool) -> some View {
        HStack(spacing: 4) {
            TextField(
                numeric ? numericPlaceholder : hintText,
                text: $draft,
                prompt: Text(numeric ? numericPlaceholder : hintText)
                    .foregroundStyle(c("fg-faint"))
            )
            .textFieldStyle(.plain)
            .ctrlFont(.mono)
            .foregroundStyle(c("fg"))
            .focused($fieldFocused)
            .onSubmit {
                Task { await commitDraft(showValidation: true) }
            }
            #if os(iOS)
            .keyboardType(numeric ? .numbersAndPunctuation : .default)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            #endif
            .accessibilityIdentifier("setting-\(setting.key)-field")
            .accessibilityLabel(Text(setting.label))
            if let unit = setting.unit, !unit.isEmpty {
                Text(unit)
                    .ctrlFont(.micro)
                    .foregroundStyle(c("fg-faint"))
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }
        }
        .padding(.horizontal, 10)
        .frame(height: 36)
        .frame(maxWidth: .infinity)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(c("bg"))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(fieldFocused ? c("accent") : c("line-strong"), lineWidth: fieldFocused ? 1.5 : 1)
                .allowsHitTesting(false)
        )
        .disabled(isBusy)
        .onChange(of: draft) { _, _ in
            draftDidChange()
        }
        .onChange(of: fieldFocused) { _, focused in
            if !focused {
                Task { await commitDraft(showValidation: true) }
            }
        }
        .onChange(of: setting.value) { _, newValue in
            if !fieldFocused {
                let raw = Self.rawText(newValue)
                if raw != draft {
                    draft = raw
                }
            }
        }
    }

    @ViewBuilder
    private var rowFooter: some View {
        if isBusy {
            Text(settingsL("保存中…", "Saving…", language))
                .ctrlFont(.tiny)
                .foregroundStyle(c("fg-faint"))
                .accessibilityIdentifier("setting-\(setting.key)-saving")
        } else if case .saved(let message) = phase {
            Text(message)
                .ctrlFont(.tiny)
                .foregroundStyle(c("fg-muted"))
                .multilineTextAlignment(.trailing)
                .lineLimit(2)
                .accessibilityIdentifier("setting-\(setting.key)-saved")
        }
        if setting.overridden && !isBusy {
            Button {
                Task { await resetToDefault() }
            } label: {
                Text(settingsL("恢复默认", "Reset to default", language))
                    .ctrlFont(.microMedium)
                    .foregroundStyle(c("accent"))
                    .frame(minHeight: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("setting-\(setting.key)-reset")
            .accessibilityLabel(Text(settingsL("恢复默认 \(setting.label)", "Reset \(setting.label) to default", language)))
        }
    }

    private func errorLine(_ message: String) -> some View {
        HStack(alignment: .top, spacing: 6) {
            Circle()
                .fill(c("danger"))
                .frame(width: 6, height: 6)
                .padding(.top, 5)
                .accessibilityHidden(true)
            Text(message)
                .ctrlFont(.micro)
                .foregroundStyle(c("fg-dim"))
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("setting-\(setting.key)-error")
    }

    // MARK: - Editing

    private func selectEnum(_ option: String) {
        guard option != effectiveEnumValue, !isBusy else { return }
        pendingEnum = option
        Task {
            let ok = await commit(.string(option))
            if !ok {
                pendingEnum = nil
            }
        }
    }

    private func draftDidChange() {
        rowError = nil
        draftRevision += 1
        let revision = draftRevision
        let raw = draft
        guard !isBusy else { return }
        if isInt {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let parsed = Int(trimmed), boundsError(for: parsed) == nil else { return }
            if let current = setting.value.intValue, current == parsed { return }
        } else if isEnum || isBool {
            return
        } else if raw == currentRawValue {
            return
        }
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 650_000_000)
            guard revision == draftRevision, !isBusy, draft == raw else { return }
            await commitDraft(showValidation: false)
        }
    }

    private func commitDraft(showValidation: Bool) async {
        guard !isBusy else { return }
        if isInt {
            let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, let parsed = Int(trimmed) else {
                if showValidation {
                    rowError = settingsL("请输入数字", "Enter a number", language)
                }
                return
            }
            if let error = boundsError(for: parsed) {
                if showValidation {
                    rowError = error
                }
                return
            }
            if let current = setting.value.intValue, current == parsed {
                rowError = nil
                return
            }
            await commit(.number(Double(parsed)))
            return
        }
        let value = JSONValue.string(draft)
        if draft == currentRawValue {
            rowError = nil
            return
        }
        await commit(value)
    }

    @discardableResult
    private func commit(_ value: JSONValue) async -> Bool {
        guard !isBusy else { return false }
        isBusy = true
        phase = .saving
        rowError = nil
        let ok = await model.updateSetting(key: setting.key, value: value)
        if ok {
            applyLocalAppearanceIfNeeded(value)
            await model.loadSettings()
            pendingEnum = nil
            pendingBool = nil
            isBusy = false
            let message: String
            if setting.restartRequired == true {
                message = settingsL("已保存，重启 ctrl 后生效", "Saved — restart ctrl to take effect", language)
            } else {
                message = settingsL("已保存", "Saved", language)
            }
            flashSaved(message, duration: setting.restartRequired == true ? 4_200_000_000 : 2_400_000_000)
            return true
        }
        pendingEnum = nil
        pendingBool = nil
        isBusy = false
        phase = .idle
        if let message = model.settingsError?.trimmingCharacters(in: .whitespacesAndNewlines), !message.isEmpty {
            rowError = message
        } else {
            rowError = settingsL("保存失败，请重试", "Save failed. Please try again.", language)
        }
        return false
    }

    private func resetToDefault() async {
        guard !isBusy else { return }
        isBusy = true
        phase = .saving
        rowError = nil
        let ok = await model.deleteSetting(key: setting.key)
        if ok {
            applyLocalAppearanceIfNeeded(setting.fallback)
            await model.loadSettings()
            pendingEnum = nil
            pendingBool = nil
            isBusy = false
            flashSaved(settingsL("已恢复默认", "Restored to default", language), duration: 1_800_000_000)
            return
        }
        pendingEnum = nil
        pendingBool = nil
        isBusy = false
        phase = .idle
        if let message = model.settingsError?.trimmingCharacters(in: .whitespacesAndNewlines), !message.isEmpty {
            rowError = message
        } else {
            rowError = settingsL("恢复失败，请重试", "Failed to restore. Please try again.", language)
        }
    }

    private func flashSaved(_ message: String, duration: UInt64) {
        phase = .saved(message)
        let token = UUID()
        savedToken = token
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: duration)
            if savedToken == token, phase == .saved(message) {
                phase = .idle
            }
        }
    }

    private func applyLocalAppearanceIfNeeded(_ value: JSONValue) {
        guard case .string(let raw) = value else { return }
        switch setting.key {
        case "theme":
            model.setTheme(CtrlThemePreference(rawValue: raw.lowercased()) ?? .auto)
        case "palette":
            model.setPalette(CtrlPalette(rawValue: raw.lowercased()) ?? .candy)
        case "language":
            model.setLanguagePreference(raw)
        default:
            break
        }
    }

    private func boundsError(for value: Int) -> String? {
        let numeric = Double(value)
        let low = setting.min
        let high = setting.max
        if let low, let high, numeric < low || numeric > high {
            return settingsL(
                "需在 \(formatBound(low)) – \(formatBound(high)) 之间",
                "Must be between \(formatBound(low)) and \(formatBound(high))",
                language
            )
        }
        if let low, numeric < low {
            return settingsL(
                "需在 ≥ \(formatBound(low)) 之间",
                "Must be at least \(formatBound(low))",
                language
            )
        }
        if let high, numeric > high {
            return settingsL(
                "需在 ≤ \(formatBound(high)) 之间",
                "Must be ≤ \(formatBound(high))",
                language
            )
        }
        return nil
    }

    private func formatBound(_ value: Double) -> String {
        if value.rounded() == value {
            return String(Int(value))
        }
        return String(value)
    }

    private static func rawText(_ value: JSONValue) -> String {
        switch value {
        case .null:
            return ""
        case .bool(let flag):
            return flag ? "true" : "false"
        case .number(let number):
            if number.rounded() == number {
                return String(Int(number))
            }
            return String(number)
        case .string(let text):
            return text
        case .array, .object:
            return AppFormat.jsonValue(value)
        }
    }
}

// MARK: - Loading skeleton

private struct SettingsSkeletonView: View {
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            ForEach(0..<4, id: \.self) { groupIndex in
                VStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 8) {
                        CtrlSkeletonBlock(height: 12, width: groupIndex % 2 == 0 ? 84 : 108)
                        CtrlSkeletonBlock(height: 10, width: 18)
                        Spacer(minLength: 8)
                        CtrlSkeletonBlock(height: 10, width: 36)
                    }
                    .frame(minHeight: 32)
                    .padding(.bottom, 8)
                    .overlay(alignment: .bottom) { CtrlHairline() }
                    ForEach(0..<2, id: \.self) { rowIndex in
                        HStack(alignment: .top, spacing: 12) {
                            VStack(alignment: .leading, spacing: 6) {
                                CtrlSkeletonBlock(height: 13, width: rowIndex == 0 ? 150 : 120)
                                CtrlSkeletonBlock(height: 10, width: rowIndex == 0 ? 180 : 140)
                                CtrlSkeletonBlock(height: 10, width: rowIndex == 0 ? 130 : 160)
                            }
                            Spacer(minLength: 8)
                            CtrlSkeletonBlock(height: 36, width: 150, radius: 10)
                        }
                        .padding(.vertical, 12)
                        .overlay(alignment: .bottom) { CtrlHairline() }
                    }
                }
            }
        }
        .accessibilityHidden(true)
    }
}
#else
struct SettingsPlaceholder {}
#endif

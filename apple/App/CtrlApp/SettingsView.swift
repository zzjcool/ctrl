#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var showSignOutConfirmation = false
    @State private var advancedExpanded = false
    private let languageOptions = ["auto", "zh-CN", "en-US"]

    private var isRefreshing: Bool {
        model.isLoadingSettings || model.isLoadingOnboarding || model.isLoadingAgentDetail
    }

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    var body: some View {
        Form {
            if model.isOffline {
                Section {
                    OfflineBanner {
                        Task { await model.refreshSettingsData() }
                    }
                    .listRowInsets(EdgeInsets(top: CtrlDesign.s2, leading: CtrlDesign.s4, bottom: CtrlDesign.s2, trailing: CtrlDesign.s4))
                    .listRowBackground(Color.clear)
                }
            }

            if let error = model.settingsError, !error.isEmpty {
                Section {
                    ErrorBanner(message: error, retry: {
                        Task { await model.loadSettings() }
                    })
                    .listRowInsets(EdgeInsets(top: CtrlDesign.s2, leading: CtrlDesign.s4, bottom: CtrlDesign.s2, trailing: CtrlDesign.s4))
                    .listRowBackground(Color.clear)
                }
            }
            if let error = model.onboardingError, !error.isEmpty {
                Section {
                    ErrorBanner(message: error, retry: {
                        Task { await model.loadOnboarding() }
                    })
                    .listRowInsets(EdgeInsets(top: CtrlDesign.s2, leading: CtrlDesign.s4, bottom: CtrlDesign.s2, trailing: CtrlDesign.s4))
                    .listRowBackground(Color.clear)
                }
            }

            appearanceSection
            serverSection
            sessionSection
            signOutSection
            #if os(macOS)
            shortcutsSection
            #endif
            advancedSection
        }
        .formStyle(.grouped)
        .scrollContentBackground(.hidden)
        .ctrlScrollEdgeEffect()
        .frame(maxWidth: 760)
        .frame(maxWidth: .infinity)
        .background(CtrlDesign.page(palette: palette, dark: dark).ignoresSafeArea())
        .navigationTitle(model.localized("nav.settings"))
        .toolbar {
            ToolbarItem(placement: .ctrlTrailing) {
                Button {
                    Task { await model.refreshSettingsData() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .ctrlSymbol(size: 16, weight: .medium)
                }
                .disabled(isRefreshing)
                .accessibilityLabel(Text(model.localized("accessibility.refreshButton")))
            }
        }
        .refreshable {
            await model.refreshSettingsData()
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

    // MARK: - Appearance

    private var appearanceSection: some View {
        Section {
            themeRow
            paletteRow
            languageRow
        } header: {
            Text(model.localized("settings.appearance"))
        }
    }

    private var themeRow: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            Text(model.localized("settings.theme"))
                .ctrlFont(.smallSemibold)
                .foregroundStyle(c("fg"))
            CtrlSegmentedControl(
                options: CtrlThemePreference.allCases.map { option in
                    CtrlSegmentOption(value: option, label: themeLabel(option))
                },
                selection: Binding(
                    get: { model.selectedThemePreference },
                    set: { option in
                        model.setTheme(option)
                    }
                ),
                accessibilityLabel: model.localized("a11y.themePicker")
            )
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var paletteRow: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            Text(model.localized("palette.label"))
                .ctrlFont(.smallSemibold)
                .foregroundStyle(c("fg"))
            PalettePickerView()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var languageRow: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            Text(model.localized("language.label"))
                .ctrlFont(.smallSemibold)
                .foregroundStyle(c("fg"))
            CtrlSegmentedControl(
                options: languageOptions.map { preference in
                    CtrlSegmentOption(value: preference, label: languageShortLabel(preference))
                },
                selection: Binding(
                    get: { model.selectedLanguagePreference },
                    set: { preference in
                        model.setLanguagePreference(preference)
                    }
                ),
                accessibilityLabel: model.localized("a11y.languagePicker")
            )
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: - Server & session

    private var serverSection: some View {
        Section {
            infoRow(
                label: model.localized("settings.serverURL"),
                value: model.serverURL.absoluteString,
                token: "fg",
                mono: true
            )
            infoRow(
                label: model.localized("settings.auth"),
                value: model.authStateLabel,
                token: CtrlDesign.token(for: model.authState),
                dotToken: CtrlDesign.token(for: model.authState),
                dotPulsing: model.authState == .checking
            )
            infoRow(
                label: model.localized("settings.sse"),
                value: model.sseStateLabel,
                token: CtrlDesign.token(for: model.sseState),
                dotToken: CtrlDesign.token(for: model.sseState),
                dotPulsing: model.sseState == .connecting || model.sseState == .reconnecting
            )
        } header: {
            Text(model.localized("settings.serverInfo"))
        }
    }

    private var sessionSection: some View {
        Section {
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
        } header: {
            Text(model.localized("settings.agentSession"))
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

    private var signOutSection: some View {
        Section {
            Button(role: .destructive) {
                showSignOutConfirmation = true
            } label: {
                HStack(spacing: CtrlDesign.s3) {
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
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .disabled(model.isSigningOut)
            .accessibilityLabel(Text(model.localized("a11y.signOut")))
        }
    }

    #if os(macOS)
    private var shortcutsSection: some View {
        Section {
            shortcutRow(label: model.localized("palette.title"), keys: ["⌘", "K"])
            shortcutRow(label: model.localized("actions.refresh"), keys: ["⌘", "R"])
            shortcutRow(label: model.localized("actions.find"), keys: ["⌘", "F"])
            shortcutRow(label: model.localized("nav.sessions"), keys: ["⌘", "1"])
            shortcutRow(label: model.localized("nav.focus"), keys: ["⌘", "2"])
            shortcutRow(label: model.localized("nav.settings"), keys: ["⌘", "3"])
        } header: {
            Text(model.localized("settings.shortcuts"))
        }
    }

    private func shortcutRow(label: String, keys: [String]) -> some View {
        HStack(spacing: CtrlDesign.s2) {
            Text(label)
                .ctrlFont(.small)
                .foregroundStyle(c("fg"))
            Spacer(minLength: CtrlDesign.s2)
            HStack(spacing: 4) {
                ForEach(keys, id: \.self) { key in
                    Text(key)
                        .ctrlFont(.monoMeta)
                        .foregroundStyle(c("fg-dim"))
                        .frame(minWidth: 22, minHeight: 22)
                        .padding(.horizontal, 5)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.primary.opacity(0.06))
                        )
                }
            }
        }
        .frame(minHeight: 36)
        .accessibilityElement(children: .combine)
    }
    #endif

    // MARK: - Advanced

    private var advancedSection: some View {
        Section {
            DisclosureGroup(isExpanded: $advancedExpanded) {
                VStack(alignment: .leading, spacing: CtrlDesign.s4) {
                    onboardingSubsection
                    CtrlHairline()
                    serverSettingsSubsection
                    CtrlHairline()
                    diagnosticsSubsection
                }
                .padding(.top, CtrlDesign.s2)
            } label: {
                Text(model.localized("settings.advanced"))
                    .ctrlFont(.smallSemibold)
                    .foregroundStyle(c("fg"))
            }
        }
    }

    private var onboardingSubsection: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            Text(model.localized("onboarding.status"))
                .ctrlFont(.smallSemibold)
                .foregroundStyle(c("fg"))

            if model.isLoadingOnboarding && model.onboarding == nil {
                skeletonRows
            } else if let onboarding = model.onboarding {
                VStack(alignment: .leading, spacing: 0) {
                    infoRow(
                        label: model.localized("onboarding.status"),
                        value: onboardingStatusValue(onboarding),
                        token: "fg"
                    )
                    CtrlHairline()
                    infoRow(
                        label: model.localized("onboarding.progress"),
                        value: stepLabel(onboarding.step),
                        token: "fg-dim"
                    )
                    CtrlHairline()
                    infoRow(
                        label: model.localized("onboarding.provider"),
                        value: providerStatusValue(onboarding),
                        token: "fg-dim"
                    )
                    CtrlHairline()
                    infoRow(
                        label: model.localized("onboarding.dataDir"),
                        value: AppFormat.text(onboarding.dataDir),
                        token: "fg-dim",
                        mono: true
                    )
                    CtrlHairline()
                    infoRow(
                        label: model.localized("onboarding.workspace"),
                        value: AppFormat.text(onboarding.workspace),
                        token: "fg-dim",
                        mono: true
                    )
                }
            } else {
                Text(model.localized("state.empty"))
                    .ctrlFont(.micro)
                    .foregroundStyle(c("fg-faint"))
            }

            reloadOnboardingButton
        }
    }

    private var reloadOnboardingButton: some View {
        Button {
            Task { await model.loadOnboarding() }
        } label: {
            Label(model.localized("actions.reload"), systemImage: "arrow.clockwise")
        }
        .ctrlNativeGlassButton(.standard)
        .disabled(model.isLoadingOnboarding)
        .accessibilityLabel(Text(model.localized("actions.reload")))
    }

    private var serverSettingsSubsection: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            Text(model.localized("settings.serverSettings"))
                .ctrlFont(.smallSemibold)
                .foregroundStyle(c("fg"))

            if model.isLoadingSettings && model.settingsResponse == nil {
                skeletonRows
            } else if let response = model.settingsResponse, !response.settings.isEmpty {
                VStack(alignment: .leading, spacing: CtrlDesign.s3) {
                    ForEach(groupedSettings(response.settings)) { group in
                        VStack(alignment: .leading, spacing: CtrlDesign.s1) {
                            Text(group.title)
                                .ctrlFont(.microMedium)
                                .foregroundStyle(c("fg-muted"))
                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(group.settings.indices, id: \.self) { index in
                                    let setting = group.settings[index]
                                    if index > 0 {
                                        CtrlHairline()
                                    }
                                    SettingRowView(setting: setting)
                                }
                            }
                        }
                    }
                }
            } else {
                Text(model.localized("settings.noServerSettings"))
                    .ctrlFont(.micro)
                    .foregroundStyle(c("fg-faint"))
            }

            reloadSettingsButton
        }
    }

    private var reloadSettingsButton: some View {
        Button {
            Task { await model.loadSettings() }
        } label: {
            Label(model.localized("settings.reload"), systemImage: "arrow.clockwise")
        }
        .ctrlNativeGlassButton(.standard)
        .disabled(model.isLoadingSettings)
        .accessibilityLabel(Text(model.localized("settings.reload")))
    }

    private var diagnosticsSubsection: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            Text(model.localized("settings.diagnostics"))
                .ctrlFont(.smallSemibold)
                .foregroundStyle(c("fg"))

            VStack(alignment: .leading, spacing: 0) {
                TimelineView(.periodic(from: Date(), by: 1)) { _ in
                    infoRow(
                        label: model.localized("settings.serverTime"),
                        value: model.serverTimeText,
                        token: "fg",
                        mono: true
                    )
                }
                CtrlHairline()
                infoRow(
                    label: model.localized("settings.clockOffset"),
                    value: model.clockOffsetText,
                    token: "fg-dim",
                    mono: true
                )
                CtrlHairline()
                infoRow(
                    label: model.localized("settings.timeRTT"),
                    value: model.timeRTTText,
                    token: "fg-dim",
                    mono: true
                )
                CtrlHairline()
                infoRow(
                    label: model.localized("settings.sse"),
                    value: model.sseStateLabel,
                    token: CtrlDesign.token(for: model.sseState),
                    dotToken: CtrlDesign.token(for: model.sseState),
                    dotPulsing: model.sseState == .connecting || model.sseState == .reconnecting
                )
            }

            if let error = model.sseLastError, !error.isEmpty {
                diagnosticErrorText(error)
            }
            if let error = model.timeSyncError, !error.isEmpty {
                diagnosticErrorText(error)
            }
        }
    }

    private func diagnosticErrorText(_ message: String) -> some View {
        Text(message)
            .ctrlFont(.small)
            .foregroundStyle(c("conn-warn"))
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
    }

    private var skeletonRows: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s3) {
            ForEach(0..<4, id: \.self) { index in
                HStack(spacing: CtrlDesign.s3) {
                    CtrlSkeletonBlock(height: 10, width: index % 2 == 0 ? 112 : 88)
                    Spacer(minLength: CtrlDesign.s2)
                    CtrlSkeletonBlock(height: 10, width: index % 2 == 0 ? 148 : 116)
                }
                .frame(minHeight: 28)
            }
        }
        .accessibilityHidden(true)
    }

    private func infoRow(
        label: String,
        value: String,
        token: String = "fg",
        mono: Bool = false,
        dotToken: String? = nil,
        dotPulsing: Bool = false
    ) -> some View {
        HStack(alignment: .center, spacing: CtrlDesign.s3) {
            Text(label)
                .ctrlFont(.small)
                .foregroundStyle(c("fg-dim"))
                .layoutPriority(1)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: CtrlDesign.s2)
            if let dotToken {
                CtrlStatusBadge(label: value, token: dotToken, pulsing: dotPulsing)
            } else {
                Text(value)
                    .ctrlFont(mono ? .monoSmall : .smallMedium)
                    .foregroundStyle(c(token))
                    .monospacedDigit()
                    .multilineTextAlignment(.trailing)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(minHeight: 38)
        .accessibilityElement(children: .combine)
    }

    // MARK: - Values and labels

    private func onboardingStatusValue(_ onboarding: OnboardingState) -> String {
        if onboarding.status.lowercased() == "skipped" || onboarding.skippedAt != nil {
            return model.localized("onboarding.skipped")
        }
        if onboarding.needsOnboarding {
            return model.localized("onboarding.pending")
        }
        return model.localized("onboarding.complete")
    }

    private func providerStatusValue(_ onboarding: OnboardingState) -> String {
        if onboarding.providerSkipped {
            return model.localized("onboarding.skipped")
        }
        if onboarding.providerConfigured {
            return model.localized("onboarding.complete")
        }
        return model.localized("onboarding.configureModel")
    }

    private func stepLabel(_ step: String) -> String {
        switch step.lowercased() {
        case "welcome":
            return model.localized("onboarding.stepWelcome")
        case "provider":
            return model.localized("onboarding.stepProvider")
        case "preferences":
            return model.localized("onboarding.stepPreferences")
        case "firstmessage", "first_message", "first-message":
            return model.localized("onboarding.stepFirstMessage")
        default:
            return step.isEmpty ? AppFormat.dash : step
        }
    }

    private func themeLabel(_ option: CtrlThemePreference) -> String {
        switch option {
        case .auto:
            return model.localized("theme.auto")
        case .light:
            return model.localized("theme.light")
        case .dark:
            return model.localized("theme.dark")
        }
    }

    private func languageShortLabel(_ preference: String) -> String {
        switch preference {
        case "auto":
            return model.localized("language.autoShort")
        case "zh-CN":
            return model.localized("language.zhCNShort")
        case "en-US":
            return model.localized("language.enUS")
        default:
            return preference
        }
    }

    private func settingGroupTitle(_ name: String) -> String {
        switch name {
        case "core":
            return model.localized("settings.group.core")
        case "model":
            return model.localized("settings.group.model")
        case "automation":
            return model.localized("settings.group.automation")
        default:
            return model.localized("settings.group.other")
        }
    }

    private func groupedSettings(_ settings: [SettingView]) -> [SettingGroup] {
        var buckets: [String: [SettingView]] = [:]
        for setting in settings {
            let raw = setting.group.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let canonical: String
            switch raw {
            case "core", "model", "automation":
                canonical = raw
            default:
                canonical = "other"
            }
            buckets[canonical, default: []].append(setting)
        }
        let order = ["core", "model", "automation", "other"]
        return order.compactMap { key in
            guard let items = buckets[key], !items.isEmpty else { return nil }
            return SettingGroup(
                name: key,
                title: settingGroupTitle(key),
                settings: items.sorted { $0.key < $1.key }
            )
        }
    }
}

struct SettingGroup: Identifiable {
    let name: String
    let title: String
    let settings: [SettingView]

    var id: String { name }
}

struct SettingRowView: View {
    let setting: SettingView
    @Environment(AppModel.self) private var model: AppModel?
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s1) {
            HStack(alignment: .firstTextBaseline, spacing: CtrlDesign.s2) {
                Text(setting.label)
                    .ctrlFont(.small)
                    .foregroundStyle(c("fg"))
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                if setting.overridden {
                    badge(model?.localized("settings.overridden") ?? "Modified", token: "accent")
                }
                if setting.restartRequired == true {
                    badge(model?.localized("settings.restartRequired") ?? "Restart required", token: "fg-faint")
                }
                Spacer(minLength: CtrlDesign.s2)
                Text(valueText)
                    .ctrlFont(.monoSmall)
                    .foregroundStyle(c("fg-dim"))
                    .multilineTextAlignment(.trailing)
                    .lineLimit(2)
            }
            if !setting.notes.isEmpty {
                Text(setting.notes)
                    .ctrlFont(.micro)
                    .foregroundStyle(c("fg-faint"))
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, CtrlDesign.s2)
        .accessibilityElement(children: .combine)
    }

    private func badge(_ text: String, token: String) -> some View {
        Text(text)
            .ctrlFont(.tinyMedium)
            .foregroundStyle(c(token))
    }

    private var valueText: String {
        let effective = setting.valueUnknown == true ? setting.fallback : setting.value
        let formatted = AppFormat.jsonValue(effective)
        if let unit = setting.unit, !unit.isEmpty {
            return "\(formatted) \(unit)"
        }
        return formatted
    }
}

struct PalettePickerView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private let columns = [
        GridItem(.flexible(), spacing: CtrlDesign.s2),
        GridItem(.flexible(), spacing: CtrlDesign.s2)
    ]

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    var body: some View {
        LazyVGrid(columns: columns, spacing: CtrlDesign.s2) {
            ForEach(CtrlPalette.allCases, id: \.rawValue) { option in
                let selected = model.selectedPalettePreference == option
                Button {
                    model.setPalette(option)
                } label: {
                    HStack(spacing: CtrlDesign.s2) {
                        Circle()
                            .fill(c("swatch-\(option.rawValue)"))
                            .frame(width: 22, height: 22)
                            .overlay(
                                Circle()
                                    .fill(Color.white.opacity(0.28))
                                    .frame(width: 7, height: 7)
                                    .offset(x: -4, y: -4)
                            )
                            .accessibilityHidden(true)
                        Text(paletteLabel(option))
                            .ctrlFont(selected ? .smallSemibold : .smallMedium)
                            .foregroundStyle(c("fg"))
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                        Spacer(minLength: CtrlDesign.s1)
                        if selected {
                            Image(systemName: "checkmark")
                                .ctrlSymbol(size: 11, weight: .bold)
                                .foregroundStyle(c("accent"))
                                .accessibilityHidden(true)
                        }
                    }
                    .padding(.horizontal, CtrlDesign.s3)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                            .fill(
                                selected
                                    ? CtrlDesign.wash("accent", dark ? 0.18 : 0.10, palette: palette, dark: dark)
                                    : Color.primary.opacity(0.04)
                            )
                    )
                    .contentShape(RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(
                    Text("\(model.localized("a11y.palettePicker")): \(paletteLabel(option))")
                )
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
    }

    private func paletteLabel(_ option: CtrlPalette) -> String {
        model.localized("palette.\(option.rawValue)")
    }
}
#else
struct SettingsPlaceholder {}
#endif

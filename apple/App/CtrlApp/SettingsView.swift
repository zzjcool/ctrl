#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var showSignOutConfirmation = false
    private let languageOptions = ["auto", "zh-CN", "en-US"]

    var body: some View {
        Form {
            if model.isOffline {
                Section {
                    OfflineBanner {
                        Task { await model.refreshSettingsData() }
                    }
                }
            }
            Section {
                connectionSection
            } header: {
                Text(model.localized("settings.connection"))
            }
            Section {
                appearanceSection
            } header: {
                Text(model.localized("settings.appearance"))
            }
            onboardingSection
            serverSettingsSection
        }
        .scrollContentBackground(.hidden)
        .background(CtrlDesign.color("bg", palette: palette, dark: dark))
        .refreshable {
            await model.refreshSettingsData()
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await model.refreshSettingsData() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .frame(minWidth: 44, minHeight: 44)
                }
                .disabled(model.isLoadingSettings || model.isLoadingOnboarding || model.isLoadingAgentDetail)
                .accessibilityLabel(Text(model.localized("accessibility.refreshButton")))
            }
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

    @ViewBuilder
    private var connectionSection: some View {
        StatusLine(
            label: model.localized("settings.serverURL"),
            value: model.serverURL.absoluteString,
            token: "fg"
        )
        StatusLine(
            label: model.localized("settings.auth"),
            value: model.authStateLabel,
            token: CtrlDesign.token(for: model.authState)
        )
        StatusLine(
            label: model.localized("settings.sse"),
            value: model.sseStateLabel,
            token: CtrlDesign.token(for: model.sseState)
        )
        StatusLine(
            label: model.localized("settings.lastTopic"),
            value: model.sseLastTopic ?? AppFormat.dash,
            token: "fg-dim"
        )
        StatusLine(
            label: model.localized("settings.lastFrame"),
            value: model.lastFrameText,
            token: "fg-dim"
        )
        TimelineView(.periodic(from: Date(), by: 1)) { _ in
            StatusLine(
                label: model.localized("settings.serverTime"),
                value: model.serverTimeText,
                token: "fg"
            )
        }
        StatusLine(
            label: model.localized("settings.clockOffset"),
            value: model.clockOffsetText,
            token: "fg-dim"
        )
        StatusLine(
            label: model.localized("settings.timeRTT"),
            value: model.timeRTTText,
            token: "fg-dim"
        )
        if let error = model.timeSyncError, !error.isEmpty {
            Text(error)
                .font(CtrlDesign.font("small"))
                .foregroundStyle(CtrlDesign.color("conn-warn", palette: palette, dark: dark))
        }
        if let error = model.sseLastError, !error.isEmpty {
            Text(error)
                .font(CtrlDesign.font("small"))
                .foregroundStyle(CtrlDesign.color("conn-warn", palette: palette, dark: dark))
        }
        Text(model.localized("settings.agentSession"))
            .font(CtrlDesign.font("small"))
            .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            .padding(.top, CtrlDesign.space("1"))
        StatusLine(label: model.localized("nav.agent"), value: model.agentNameText, token: "fg")
        StatusLine(label: model.localized("session.id"), value: model.sessionIdText, token: "fg-dim")
        StatusLine(label: model.localized("onboarding.provider"), value: model.sessionModelText, token: "fg-dim")
        StatusLine(label: model.localized("onboarding.workspace"), value: model.sessionCwdText, token: "fg-dim")
        StatusLine(label: model.localized("timeline.events"), value: model.sessionEventCountText, token: "fg-dim")
        StatusLine(label: model.localized("session.uptime"), value: model.sessionUptimeText, token: "fg-dim")
        StatusLine(
            label: model.localized("session.turn"),
            value: model.sessionTurnText,
            token: model.turnRunning ? "conn-warn" : "fg-dim"
        )
        StatusLine(label: model.localized("session.memory"), value: model.sessionMemoryText, token: "fg-dim")
        Button(role: .destructive) {
            showSignOutConfirmation = true
        } label: {
            HStack(spacing: CtrlDesign.space("2")) {
                if model.isSigningOut {
                    ProgressView()
                }
                Text(model.localized("auth.signOut"))
            }
            .frame(maxWidth: .infinity, minHeight: 44)
        }
        .disabled(model.isSigningOut)
        .accessibilityLabel(Text(model.localized("a11y.signOut")))
    }

    private var appearanceSection: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("3")) {
            VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
                Text(model.localized("theme.label"))
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                Picker(
                    selection: Binding(
                        get: { model.selectedThemePreference.rawValue },
                        set: { value in
                            model.setTheme(CtrlThemePreference(rawValue: value) ?? .auto)
                        }
                    )
                ) {
                    ForEach(CtrlThemePreference.allCases, id: \.rawValue) { theme in
                        Text(themeLabel(theme)).tag(theme.rawValue)
                    }
                } label: {
                    Text(model.localized("theme.label"))
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(minHeight: 44)
                .accessibilityLabel(Text(model.localized("a11y.themePicker")))
            }
            VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
                Text(model.localized("palette.label"))
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                PalettePickerView()
            }
            VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
                Text(model.localized("language.label"))
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                Picker(
                    selection: Binding(
                        get: { model.selectedLanguagePreference },
                        set: { model.setLanguagePreference($0) }
                    )
                ) {
                    ForEach(languageOptions, id: \.self) { preference in
                        Text(languageLabel(preference)).tag(preference)
                    }
                } label: {
                    Text(model.localized("language.label"))
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(minHeight: 44)
                .accessibilityLabel(Text(model.localized("a11y.languagePicker")))
            }
        }
        .padding(.vertical, CtrlDesign.space("1"))
    }

    @ViewBuilder
    private var onboardingSection: some View {
        Section {
            if model.isLoadingOnboarding && model.onboarding == nil {
                LoadingStateView(label: model.localized("state.loading"))
            } else if let error = model.onboardingError, model.onboarding == nil {
                ErrorBanner(message: error, retry: {
                    Task { await model.loadOnboarding() }
                })
            } else if let onboarding = model.onboarding {
                if let error = model.onboardingError, !error.isEmpty {
                    ErrorBanner(message: error, retry: {
                        Task { await model.loadOnboarding() }
                    })
                }
                StatusLine(
                    label: model.localized("onboarding.status"),
                    value: onboardingStatusValue(onboarding),
                    token: "fg"
                )
                StatusLine(
                    label: model.localized("onboarding.progress"),
                    value: stepLabel(onboarding.step),
                    token: "fg-dim"
                )
                StatusLine(
                    label: model.localized("onboarding.provider"),
                    value: providerStatusValue(onboarding),
                    token: "fg-dim"
                )
                if !onboarding.dataDir.isEmpty {
                    StatusLine(
                        label: model.localized("onboarding.dataDir"),
                        value: onboarding.dataDir,
                        token: "fg-dim"
                    )
                }
                if !onboarding.workspace.isEmpty {
                    StatusLine(
                        label: model.localized("onboarding.workspace"),
                        value: onboarding.workspace,
                        token: "fg-dim"
                    )
                }
                Button {
                    Task { await model.loadOnboarding() }
                } label: {
                    HStack(spacing: CtrlDesign.space("2")) {
                        Image(systemName: "arrow.clockwise")
                        Text(model.localized("actions.reload"))
                    }
                    .frame(maxWidth: .infinity, minHeight: 44)
                }
                .disabled(model.isLoadingOnboarding)
                .accessibilityLabel(Text(model.localized("actions.reload")))
            } else {
                Text(model.localized("state.empty"))
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                Button {
                    Task { await model.loadOnboarding() }
                } label: {
                    HStack(spacing: CtrlDesign.space("2")) {
                        Image(systemName: "arrow.clockwise")
                        Text(model.localized("actions.reload"))
                    }
                    .frame(maxWidth: .infinity, minHeight: 44)
                }
                .disabled(model.isLoadingOnboarding)
                .accessibilityLabel(Text(model.localized("actions.reload")))
            }
        } header: {
            Text(model.localized("onboarding.status"))
        }
    }

    @ViewBuilder
    private var serverSettingsSection: some View {
        Section {
            if model.isLoadingSettings && model.settingsResponse == nil {
                LoadingStateView(label: model.localized("settings.loading"))
            } else if let error = model.settingsError, model.settingsResponse == nil {
                ErrorBanner(message: error, retry: {
                    Task { await model.loadSettings() }
                })
            } else if let response = model.settingsResponse, !response.settings.isEmpty {
                if let error = model.settingsError, !error.isEmpty {
                    ErrorBanner(message: error, retry: {
                        Task { await model.loadSettings() }
                    })
                }
                ForEach(groupedSettings(response.settings)) { group in
                    VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
                        Text(group.name.isEmpty ? model.localized("state.unknown") : group.name)
                            .font(CtrlDesign.font("micro"))
                            .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                            .textCase(.uppercase)
                        ForEach(group.settings, id: \.key) { setting in
                            SettingRowView(setting: setting)
                        }
                    }
                    .padding(.vertical, CtrlDesign.space("1"))
                }
            } else {
                Text(model.localized("settings.empty"))
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            }
            Button {
                Task { await model.loadSettings() }
            } label: {
                HStack(spacing: CtrlDesign.space("2")) {
                    Image(systemName: "arrow.clockwise")
                    Text(model.localized("settings.reload"))
                }
                .frame(maxWidth: .infinity, minHeight: 44)
            }
            .disabled(model.isLoadingSettings)
            .accessibilityLabel(Text(model.localized("settings.reload")))
        } header: {
            Text(model.localized("settings.serverSettings"))
        }
    }

    private func onboardingStatusValue(_ onboarding: OnboardingState) -> String {
        let statusText: String
        if onboarding.status.lowercased() == "skipped" || onboarding.skippedAt != nil {
            statusText = model.localized("onboarding.skipped")
        } else if onboarding.needsOnboarding {
            statusText = model.localized("onboarding.pending")
        } else {
            statusText = model.localized("onboarding.complete")
        }
        let raw = onboarding.status.trimmingCharacters(in: .whitespacesAndNewlines)
        return raw.isEmpty ? statusText : "\(raw) · \(statusText)"
    }

    private func providerStatusValue(_ onboarding: OnboardingState) -> String {
        let stateText: String
        if onboarding.providerSkipped {
            stateText = model.localized("onboarding.skipped")
        } else if onboarding.providerConfigured {
            stateText = model.localized("onboarding.complete")
        } else {
            stateText = model.localized("onboarding.configureModel")
        }
        return "\(stateText) · providers \(onboarding.signals.providers)"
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

    private func themeLabel(_ theme: CtrlThemePreference) -> String {
        switch theme {
        case .auto:
            return model.localized("theme.auto")
        case .light:
            return model.localized("theme.light")
        case .dark:
            return model.localized("theme.dark")
        }
    }

    private func languageLabel(_ preference: String) -> String {
        switch preference {
        case "auto":
            return model.localized("language.auto")
        case "zh-CN":
            return model.localized("language.zhCN")
        case "en-US":
            return model.localized("language.enUS")
        default:
            return preference
        }
    }

    private func groupedSettings(_ settings: [SettingView]) -> [SettingGroup] {
        let grouped = Dictionary(grouping: settings, by: { $0.group.isEmpty ? "general" : $0.group })
        return grouped.keys.sorted().map { key in
            SettingGroup(
                name: key,
                settings: (grouped[key] ?? []).sorted { $0.key < $1.key }
            )
        }
    }
}

struct SettingGroup: Identifiable {
    let name: String
    let settings: [SettingView]

    var id: String { name }
}

struct SettingRowView: View {
    let setting: SettingView
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline, spacing: CtrlDesign.space("2")) {
                Text(setting.label)
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    .lineLimit(2)
                Spacer(minLength: CtrlDesign.space("2"))
                Text(valueText)
                    .font(CtrlDesign.mono(11))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .multilineTextAlignment(.trailing)
                    .lineLimit(2)
            }
            HStack(spacing: CtrlDesign.space("2")) {
                Text(setting.key)
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                if let unit = setting.unit, !unit.isEmpty {
                    Text(unit)
                        .font(CtrlDesign.mono(10))
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                }
            }
            if !setting.notes.isEmpty {
                Text(setting.notes)
                    .font(CtrlDesign.font("micro"))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .lineLimit(3)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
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
    @ScaledMetric(relativeTo: .body) private var swatchSize: CGFloat = 18

    var body: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("1")) {
            ForEach(CtrlPalette.allCases, id: \.rawValue) { option in
                let selected = model.selectedPalettePreference == option
                Button {
                    model.setPalette(option)
                } label: {
                    HStack(spacing: CtrlDesign.space("2")) {
                        Circle()
                            .fill(CtrlDesign.color("swatch-\(option.rawValue)", palette: palette, dark: dark))
                            .frame(width: swatchSize, height: swatchSize)
                            .overlay(
                                Circle()
                                    .stroke(CtrlDesign.color("line-strong", palette: palette, dark: dark), lineWidth: 1)
                            )
                            .accessibilityHidden(true)
                        Text(paletteLabel(option))
                            .font(CtrlDesign.font("small"))
                            .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                        Spacer(minLength: CtrlDesign.space("2"))
                        if selected {
                            Image(systemName: "checkmark")
                                .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                                .accessibilityHidden(true)
                        }
                    }
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text("\(model.localized("a11y.palettePicker")): \(paletteLabel(option))"))
                .accessibilityValue(Text(selected ? model.localized("state.active") : ""))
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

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

    private var isRefreshing: Bool {
        model.isLoadingSettings || model.isLoadingOnboarding || model.isLoadingAgentDetail
    }

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CtrlDesign.s4) {
                pageHeader

                if model.isOffline {
                    OfflineBanner {
                        Task { await model.refreshSettingsData() }
                    }
                }

                if let error = model.settingsError, !error.isEmpty {
                    ErrorBanner(message: error, retry: {
                        Task { await model.loadSettings() }
                    })
                }
                if let error = model.onboardingError, !error.isEmpty {
                    ErrorBanner(message: error, retry: {
                        Task { await model.loadOnboarding() }
                    })
                }

                appearanceSection
                serverSection
                signOutCard
                advancedSection
            }
            .frame(maxWidth: 720, alignment: .leading)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, CtrlDesign.pagePadding)
            .padding(.vertical, CtrlDesign.s4)
        }
        .background(c("bg").ignoresSafeArea())
        .refreshable {
            await model.refreshSettingsData()
        }
        .ctrlRootNavigationBar()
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

    private var pageHeader: some View {
        HStack(alignment: .center, spacing: CtrlDesign.s2) {
            Text(model.localized("nav.settings"))
                .ctrlFont(.title)
                .foregroundStyle(c("fg"))
            Spacer(minLength: CtrlDesign.s2)
            CtrlIconButton(
                systemName: "arrow.clockwise",
                accessibilityLabel: model.localized("accessibility.refreshButton")
            ) {
                Task { await model.refreshSettingsData() }
            }
            .disabled(isRefreshing)
            .opacity(isRefreshing ? 0.4 : 1)
        }
    }

    // MARK: - Appearance

    private var appearanceSection: some View {
        VStack(alignment: .leading, spacing: 0) {
            CtrlSectionHeader(title: model.localized("settings.appearance"))
            CtrlCard(fill: "card-bg", padding: CtrlDesign.s4) {
                VStack(alignment: .leading, spacing: 0) {
                    themeRow
                    CtrlHairline()
                    paletteRow
                    CtrlHairline()
                    languageRow
                }
            }
        }
    }

    private var themeRow: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            Text(model.localized("settings.theme"))
                .ctrlFont(.smallSemibold)
                .foregroundStyle(c("fg"))
            CtrlSegmentedControl(
                options: [
                    CtrlSegmentOption<String>(value: "auto", label: themeLabel(.auto)),
                    CtrlSegmentOption<String>(value: "light", label: themeLabel(.light)),
                    CtrlSegmentOption<String>(value: "dark", label: themeLabel(.dark))
                ],
                selection: Binding(
                    get: { model.selectedThemePreference.rawValue },
                    set: { value in
                        model.setTheme(CtrlThemePreference(rawValue: value) ?? .auto)
                    }
                ),
                accessibilityLabel: model.localized("a11y.themePicker")
            )
        }
        .padding(.vertical, CtrlDesign.s3)
    }

    private var paletteRow: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            Text(model.localized("palette.label"))
                .ctrlFont(.smallSemibold)
                .foregroundStyle(c("fg"))
            PalettePickerView()
        }
        .padding(.vertical, CtrlDesign.s3)
    }

    private var languageRow: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            Text(model.localized("language.label"))
                .ctrlFont(.smallSemibold)
                .foregroundStyle(c("fg"))
            CtrlSegmentedControl(
                options: languageOptions.map { preference in
                    CtrlSegmentOption(value: preference, label: languageLabel(preference))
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
        .padding(.vertical, CtrlDesign.s3)
    }

    // MARK: - Server & session

    private var serverSection: some View {
        VStack(alignment: .leading, spacing: 0) {
            CtrlSectionHeader(title: model.localized("settings.serverInfo"))
            CtrlCard(fill: "card-bg", padding: CtrlDesign.s4) {
                VStack(alignment: .leading, spacing: 0) {
                    infoRow(
                        label: model.localized("settings.serverURL"),
                        value: model.serverURL.absoluteString,
                        token: "fg",
                        mono: true
                    )
                    CtrlHairline()
                    infoRow(
                        label: model.localized("settings.auth"),
                        value: model.authStateLabel,
                        token: CtrlDesign.token(for: model.authState),
                        dotToken: CtrlDesign.token(for: model.authState),
                        dotPulsing: model.authState == .checking
                    )
                    CtrlHairline()
                    infoRow(
                        label: model.localized("settings.sse"),
                        value: model.sseStateLabel,
                        token: CtrlDesign.token(for: model.sseState),
                        dotToken: CtrlDesign.token(for: model.sseState),
                        dotPulsing: model.sseState == .connecting || model.sseState == .reconnecting
                    )
                    CtrlHairline()
                    Text(model.localized("settings.agentSession"))
                        .ctrlFont(.microMedium)
                        .foregroundStyle(c("fg-muted"))
                        .padding(.top, CtrlDesign.s3)
                        .padding(.bottom, CtrlDesign.s1)
                    infoRow(
                        label: model.localized("nav.agent"),
                        value: model.agentNameText,
                        token: "fg"
                    )
                    CtrlHairline()
                    infoRow(
                        label: model.localized("onboarding.provider"),
                        value: model.sessionModelText,
                        token: "fg-dim"
                    )
                    CtrlHairline()
                    infoRow(
                        label: model.localized("onboarding.workspace"),
                        value: workspaceValue,
                        token: "fg-dim",
                        mono: true
                    )
                    CtrlHairline()
                    infoRow(
                        label: model.localized("session.uptime"),
                        value: model.sessionUptimeText,
                        token: "fg-dim"
                    )
                    CtrlHairline()
                    infoRow(
                        label: model.localized("timeline.events"),
                        value: model.sessionEventCountText,
                        token: "fg-dim"
                    )
                }
            }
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

    private var signOutCard: some View {
        CtrlCard(fill: "card-bg", padding: CtrlDesign.s3) {
            Button(role: .destructive) {
                showSignOutConfirmation = true
            } label: {
                HStack(spacing: CtrlDesign.s2) {
                    if model.isSigningOut {
                        ProgressView()
                            .controlSize(.small)
                            .tint(c("danger"))
                    }
                    Text(model.localized("auth.signOut"))
                        .ctrlFont(.smallSemibold)
                        .foregroundStyle(c("danger"))
                }
                .frame(maxWidth: .infinity, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(CtrlPressButtonStyle(palette: palette, dark: dark, radius: CtrlDesign.rSM))
            .disabled(model.isSigningOut)
            .accessibilityLabel(Text(model.localized("a11y.signOut")))
        }
    }

    // MARK: - Advanced

    private var advancedSection: some View {
        VStack(alignment: .leading, spacing: 0) {
            CtrlCard(fill: "card-bg", padding: CtrlDesign.s4) {
                CtrlFold(
                    title: model.localized("settings.advanced"),
                    initiallyExpanded: false
                ) {
                    VStack(alignment: .leading, spacing: CtrlDesign.s4) {
                        onboardingSubsection
                        CtrlHairline()
                        serverSettingsSubsection
                        CtrlHairline()
                        diagnosticsSubsection
                    }
                    .padding(.top, CtrlDesign.s1)
                }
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
            HStack(spacing: CtrlDesign.s2) {
                Image(systemName: "arrow.clockwise")
                Text(model.localized("actions.reload"))
                    .ctrlFont(.smallMedium)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(CtrlTextButtonStyle(palette: palette, dark: dark))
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
                        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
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
            HStack(spacing: CtrlDesign.s2) {
                Image(systemName: "arrow.clockwise")
                Text(model.localized("settings.reload"))
                    .ctrlFont(.smallMedium)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(CtrlTextButtonStyle(palette: palette, dark: dark))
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
                    CtrlSkeletonBlock(height: 12, width: index % 2 == 0 ? 112 : 88)
                    Spacer(minLength: CtrlDesign.s2)
                    CtrlSkeletonBlock(height: 12, width: index % 2 == 0 ? 148 : 116)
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
            HStack(alignment: .center, spacing: CtrlDesign.s2) {
                if let dotToken {
                    CtrlStatusDot(token: dotToken, size: 8, pulsing: dotPulsing)
                }
                Text(value)
                    .ctrlFont(mono ? .monoSmall : .smallMedium)
                    .foregroundStyle(c(token))
                    .monospacedDigit()
                    .multilineTextAlignment(.trailing)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(minHeight: 36)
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

    private func settingGroupTitle(_ name: String) -> String {
        let chinese = model.effectiveLanguage == .zhCN
        switch name {
        case "core":
            return chinese ? "核心" : "Core"
        case "model":
            return chinese ? "模型" : "Model"
        case "automation":
            return chinese ? "自动化" : "Automation"
        default:
            return chinese ? "其他" : "Other"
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

    private var isChinese: Bool {
        model?.effectiveLanguage == .zhCN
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
                    badge(isChinese ? "已改" : "Override", token: "accent")
                }
                if setting.restartRequired == true {
                    badge(isChinese ? "需重启" : "Restart", token: "fg-faint")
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
        .padding(.vertical, CtrlDesign.s1)
        .accessibilityElement(children: .combine)
    }

    private func badge(_ text: String, token: String) -> some View {
        Text(text)
            .ctrlFont(.microMedium)
            .foregroundStyle(c(token))
            .padding(.horizontal, CtrlDesign.s1)
            .frame(minHeight: 20)
            .background(c("surface-soft"))
            .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.s1, style: .continuous))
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
                            .frame(width: 20, height: 20)
                            .overlay(
                                Circle()
                                    .stroke(c("line-strong"), lineWidth: 1)
                            )
                            .accessibilityHidden(true)
                        Text(paletteLabel(option))
                            .ctrlFont(selected ? .smallSemibold : .small)
                            .foregroundStyle(c("fg"))
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                        Spacer(minLength: CtrlDesign.s1)
                        if selected {
                            Image(systemName: "checkmark")
                                .ctrlFont(.microSemibold)
                                .foregroundStyle(c("accent"))
                                .accessibilityHidden(true)
                        }
                    }
                    .padding(.horizontal, CtrlDesign.s3)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .background(selected ? c("surface-soft") : Color.clear)
                    .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                            .stroke(c("accent"), lineWidth: 1)
                            .opacity(selected ? 0.6 : 0)
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(CtrlPressButtonStyle(palette: palette, dark: dark, radius: CtrlDesign.rSM))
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

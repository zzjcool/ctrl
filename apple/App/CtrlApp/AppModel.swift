#if canImport(SwiftUI)
import Foundation
import Observation
import SwiftUI
import CtrlKit

enum SSEState: String, Equatable, Sendable {
    case disconnected
    case connecting
    case connected
    case reconnecting

    var labelKey: String {
        switch self {
        case .disconnected:
            return "state.disconnected"
        case .connecting:
            return "state.connecting"
        case .connected:
            return "state.connected"
        case .reconnecting:
            return "state.reconnecting"
        }
    }
}

enum AuthProbeState: Equatable, Sendable {
    case idle
    case checking
    case notRequired
    case required
    case authenticated
    case failed(String)
}

enum PairPhase: Equatable, Sendable {
    case idle
    case registering
    case waiting
    case approved
    case expired
    case cancelled
    case failed(String)
}

@Observable
@MainActor
final class AppModel {
    private static let serverURLKey = "ctrl.apple.serverURL"
    private static let themeKey = "ctrl.apple.theme"
    private static let paletteKey = "ctrl.apple.palette"
    private static let languageKey = "ctrl.apple.language"
    private static let defaultServerURL = "http://127.0.0.1:7333"
    private static let pairAlphabet = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")

    var serverURLText: String
    var serverURL: URL
    var authState: CtrlAuthState = .unknown
    var authProbe: AuthProbeState = .idle
    var isAuthenticating = false
    var isBootstrapping = true
    var isSigningOut = false
    var authErrorMessage: String?

    var pairPhase: PairPhase = .idle
    var pairCode: String?
    var pairOpenURL: URL?
    var pairExpiresAt: Date?

    var serverAppearance: CtrlAppearance = CtrlAppearance()
    var localThemeOverride: CtrlThemePreference?
    var localPaletteOverride: CtrlPalette?
    var localLanguageOverride: String?

    var onboarding: OnboardingState?
    var isLoadingOnboarding = false
    var onboardingError: String?

    var agentDetail: AgentDetailResponse?
    var isLoadingAgentDetail = false
    var agentDetailError: String?

    var settingsResponse: SettingsResponse?
    var isLoadingSettings = false
    var settingsError: String?

    var focuses: [FocusItem] = []
    var unreadCount = 0
    var isLoadingFocuses = false
    var focusListError: String?

    var focusDetailItem: FocusItem?
    var focusEvents: FocusEventsResponse?
    var isLoadingFocusDetail = false
    var focusDetailError: String?
    var focusActionError: String?
    var isFocusActionBusy = false
    var focusTabSelections: [String: String] = [:]
    var focusCreateError: String?
    var isCreatingFocus = false
    var agentSendError: String?
    var isSendingAgentMessage = false

    var agentEvents: [AgentEvent] = []
    var timelineItems: [TimelineItem] = []
    var agentEventsTotal = 0
    var hasMoreOlder = false
    var isLoadingSessions = false
    var isLoadingOlder = false
    var sessionsError: String?
    var isOffline = false

    var timeSyncError: String?
    var clockOffsetMs: Double = 0
    var timeRTTMs: Double?
    var lastTimeSync: Date?

    var sseState: SSEState = .disconnected
    var sseLastTopic: String?
    var sseLastFrameAt: Date?
    var sseLastFrameEvent: String?
    var sseLastFrameID: String?
    var sseLastFramePreview: String?
    var sseLastError: String?
    var turnRunning = false

    @ObservationIgnored private var session: AuthSession?
    @ObservationIgnored private var pager: AgentEventPager?
    @ObservationIgnored private var timeSync: ServerTimeSync?
    @ObservationIgnored private var stream: SSEClient?
    @ObservationIgnored private var streamGeneration = UUID()
    @ObservationIgnored private var didBootstrap = false
    @ObservationIgnored private var sessionEpoch = 0
    @ObservationIgnored private var isSyncingTime = false
    @ObservationIgnored private var focusRefreshTask: Task<Void, Never>?
    @ObservationIgnored private var eventsRefreshTask: Task<Void, Never>?
    @ObservationIgnored private var pairPollTask: Task<Void, Never>?
    @ObservationIgnored private var authTask: Task<Void, Never>?
    @ObservationIgnored private var focusDetailGeneration = UUID()

    init() {
        let defaults = UserDefaults.standard
        let saved = defaults.string(forKey: Self.serverURLKey)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let initial = saved.isEmpty ? Self.defaultServerURL : saved
        self.serverURLText = initial
        self.serverURL = URL(string: initial) ?? URL(string: Self.defaultServerURL) ?? URL(fileURLWithPath: "/")
        if let raw = defaults.string(forKey: Self.themeKey), let theme = CtrlThemePreference(rawValue: raw) {
            self.localThemeOverride = theme
        }
        if let raw = defaults.string(forKey: Self.paletteKey), let palette = CtrlPalette(rawValue: raw) {
            self.localPaletteOverride = palette
        }
        if let raw = defaults.string(forKey: Self.languageKey), !raw.isEmpty {
            self.localLanguageOverride = raw
        }
    }

    var effectiveAppearance: CtrlAppearance {
        CtrlAppearance(
            theme: localThemeOverride ?? serverAppearance.theme,
            palette: localPaletteOverride ?? serverAppearance.palette,
            language: localLanguageOverride ?? serverAppearance.language
        )
    }

    var effectiveLanguage: CtrlLanguage {
        effectiveAppearance.resolvedLanguage(systemLanguages: Locale.preferredLanguages)
    }

    var effectivePalette: CtrlPalette {
        effectiveAppearance.palette
    }

    var selectedThemePreference: CtrlThemePreference {
        effectiveAppearance.theme
    }

    var selectedPalettePreference: CtrlPalette {
        effectiveAppearance.palette
    }

    var selectedLanguagePreference: String {
        effectiveAppearance.language
    }

    var preferredColorScheme: ColorScheme? {
        switch effectiveAppearance.theme {
        case .auto:
            return nil
        case .light:
            return .light
        case .dark:
            return .dark
        }
    }

    var authStateLabel: String {
        switch authState {
        case .unknown:
            return localized("state.unknown")
        case .checking:
            return localized("state.checking")
        case .authenticated:
            return localized("state.authenticated")
        case .required:
            return localized("state.required")
        case .failed:
            return localized("state.failed")
        }
    }

    var sseStateLabel: String {
        localized(sseState.labelKey)
    }

    var serverTimeText: String {
        guard lastTimeSync != nil || timeSync?.isSynced == true else {
            return localized("state.unknown")
        }
        let nowMs: Double
        if let timeSync {
            nowMs = timeSync.now()
        } else {
            nowMs = Date().timeIntervalSince1970 * 1000.0 + clockOffsetMs
        }
        return AppFormat.isoTimestamp(Date(timeIntervalSince1970: nowMs / 1000.0))
    }

    var clockOffsetText: String {
        String(format: "%+.0f ms", clockOffsetMs)
    }

    var timeRTTText: String {
        guard let timeRTTMs else { return AppFormat.dash }
        return String(format: "%.0f ms", timeRTTMs)
    }

    var lastFrameText: String {
        guard let sseLastFrameAt else { return AppFormat.dash }
        var parts: [String] = [AppFormat.isoTimestamp(sseLastFrameAt)]
        if let id = sseLastFrameID, !id.isEmpty {
            parts.append("id \(id)")
        }
        if let event = sseLastFrameEvent, !event.isEmpty {
            parts.append(event)
        }
        if let preview = sseLastFramePreview, !preview.isEmpty {
            parts.append(preview)
        }
        return parts.joined(separator: " · ")
    }

    var agentNameText: String {
        AppFormat.text(agentDetail?.agent)
    }

    var sessionIdText: String {
        AppFormat.text(agentDetail?.session?["id"]?.stringValue)
    }

    var sessionModelText: String {
        AppFormat.text(agentDetail?.session?["model"]?.stringValue)
    }

    var sessionCwdText: String {
        AppFormat.text(agentDetail?.session?["cwd"]?.stringValue)
    }

    var sessionEventCountText: String {
        guard let count = AppFormat.integer(agentDetail?.session?["eventCount"]) else {
            return AppFormat.dash
        }
        return String(count)
    }

    var sessionUptimeText: String {
        AppFormat.durationSeconds(AppFormat.integer(agentDetail?.session?["uptimeSeconds"]))
    }

    var sessionTurnText: String {
        if turnRunning {
            return localized("state.running")
        }
        return localized("state.idle")
    }

    var sessionMemoryText: String {
        guard let memory = agentDetail?.memory else { return AppFormat.dash }
        var parts: [String] = []
        if let memories = AppFormat.integer(memory["memories"]) {
            parts.append("memories \(memories)")
        }
        if let open = AppFormat.integer(memory["focusOpen"]) {
            parts.append("focusOpen \(open)")
        }
        if parts.isEmpty {
            return AppFormat.jsonValue(memory)
        }
        return parts.joined(separator: " · ")
    }

    func localized(_ key: String) -> String {
        let language = effectiveLanguage
        if CtrlStrings.value(key, language: language) != nil {
            return CtrlStrings.text(key, language: language)
        }
        return AppStrings.fallback(key, language: language)
    }

    func localizedError(_ error: Error) -> String {
        CtrlErrorLocalization.message(for: error, language: effectiveLanguage)
    }

    func setTheme(_ theme: CtrlThemePreference) {
        localThemeOverride = theme
        UserDefaults.standard.set(theme.rawValue, forKey: Self.themeKey)
    }

    func setPalette(_ palette: CtrlPalette) {
        localPaletteOverride = palette
        UserDefaults.standard.set(palette.rawValue, forKey: Self.paletteKey)
    }

    func setLanguagePreference(_ preference: String) {
        localLanguageOverride = preference
        UserDefaults.standard.set(preference, forKey: Self.languageKey)
    }

    func resetStoredPreferences() {
        let defaults = UserDefaults.standard
        defaults.removeObject(forKey: Self.themeKey)
        defaults.removeObject(forKey: Self.paletteKey)
        defaults.removeObject(forKey: Self.languageKey)
        localThemeOverride = nil
        localPaletteOverride = nil
        localLanguageOverride = nil
    }

    func bootstrap() async {
        guard !didBootstrap else { return }
        didBootstrap = true
        isBootstrapping = true
        let saved = UserDefaults.standard.string(forKey: Self.serverURLKey)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !saved.isEmpty {
            serverURLText = saved
        }
        guard let url = normalizedURL(from: serverURLText) else {
            let message = localized("errors.invalidURL")
            authState = .failed(message)
            authErrorMessage = message
            isBootstrapping = false
            return
        }
        serverURLText = url.absoluteString
        serverURL = url
        let newSession = AuthSession(serverURL: url, tokenStore: Self.makeTokenStore())
        session = newSession
        authState = .checking
        do {
            let state = try await newSession.restore()
            if Task.isCancelled {
                isBootstrapping = false
                return
            }
            authState = state
            if case .failed = state {
                authErrorMessage = localized("errors.generic")
            }
            isBootstrapping = false
            if state == .authenticated {
                startActivationTask()
            }
        } catch is CancellationError {
            isBootstrapping = false
            authState = .unknown
        } catch {
            isBootstrapping = false
            authState = await newSession.state
            authErrorMessage = localizedError(error)
        }
    }

    func unlock(token rawToken: String) async {
        authTask?.cancel()
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.performUnlock(token: rawToken)
        }
        authTask = task
        await task.value
    }

    func probeAuthStatus() async {
        guard let url = normalizedURL(from: serverURLText) else {
            authProbe = .failed(localized("errors.invalidURL"))
            return
        }
        authProbe = .checking
        let client = CtrlAPIClient(baseURL: url)
        do {
            let status = try await client.authStatus(retryPolicy: .none)
            if Task.isCancelled { return }
            if !status.required {
                authProbe = .notRequired
            } else if status.authenticated {
                authProbe = .authenticated
            } else {
                authProbe = .required
            }
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            authProbe = .failed(localizedError(error))
        }
    }

    func startPairing() {
        pairPollTask?.cancel()
        pairPollTask = nil
        guard let url = normalizedURL(from: serverURLText) else {
            pairPhase = .failed(localized("errors.invalidURL"))
            return
        }
        if serverURL != url {
            try? Self.makeTokenStore().delete()
        }
        serverURLText = url.absoluteString
        serverURL = url
        persistServerURL(url)
        authErrorMessage = nil
        pairCode = nil
        pairOpenURL = nil
        pairExpiresAt = nil
        pairPhase = .registering
        pairPollTask = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.registerAndPollPair(url: url)
        }
    }

    func cancelPairing() {
        pairPollTask?.cancel()
        pairPollTask = nil
        if pairPhase == .registering || pairPhase == .waiting || pairPhase == .approved {
            pairPhase = .cancelled
        }
        pairCode = nil
        pairOpenURL = nil
        pairExpiresAt = nil
    }

    func stopPairing() {
        pairPollTask?.cancel()
        pairPollTask = nil
        if pairPhase == .registering || pairPhase == .waiting || pairPhase == .approved || pairPhase == .cancelled {
            pairPhase = .idle
        }
        pairCode = nil
        pairOpenURL = nil
        pairExpiresAt = nil
    }

    func signOut() async {
        guard !isSigningOut else { return }
        isSigningOut = true
        defer { isSigningOut = false }
        sessionEpoch += 1
        authTask?.cancel()
        authTask = nil
        cancelRefreshTasks()
        stopPairing()
        await stopStream()
        if let current = session {
            _ = await current.logout()
        }
        session = nil
        resetAuthenticatedData()
        serverAppearance = CtrlAppearance()
        authState = .required
        authErrorMessage = nil
        isOffline = false
    }

    func loadSettings() async {
        guard !isLoadingSettings else { return }
        let epoch = sessionEpoch
        guard let client = await currentAuthorizedClient() else { return }
        isLoadingSettings = true
        settingsError = nil
        defer {
            if epoch == sessionEpoch {
                isLoadingSettings = false
            }
        }
        do {
            let response = try await client.settings()
            guard epoch == sessionEpoch, !Task.isCancelled else { return }
            settingsResponse = response
            serverAppearance = CtrlAppearance(settings: response)
            settingsError = nil
            noteSuccess()
        } catch {
            await handleFailure(error, epoch: epoch) { [weak self] message in
                self?.settingsError = message
            }
        }
    }

    func loadOnboarding() async {
        guard !isLoadingOnboarding else { return }
        let epoch = sessionEpoch
        guard let client = await currentAuthorizedClient() else { return }
        isLoadingOnboarding = true
        onboardingError = nil
        defer {
            if epoch == sessionEpoch {
                isLoadingOnboarding = false
            }
        }
        do {
            let response = try await client.onboarding()
            guard epoch == sessionEpoch, !Task.isCancelled else { return }
            onboarding = response
            onboardingError = nil
            noteSuccess()
        } catch {
            await handleFailure(error, epoch: epoch) { [weak self] message in
                self?.onboardingError = message
            }
        }
    }

    func loadAgentDetail() async {
        guard !isLoadingAgentDetail else { return }
        let epoch = sessionEpoch
        guard let client = await currentAuthorizedClient() else { return }
        isLoadingAgentDetail = true
        agentDetailError = nil
        defer {
            if epoch == sessionEpoch {
                isLoadingAgentDetail = false
            }
        }
        do {
            let detail = try await client.agentDetail()
            guard epoch == sessionEpoch, !Task.isCancelled else { return }
            agentDetail = detail
            updateTurnFromDetail()
            agentDetailError = nil
            noteSuccess()
        } catch {
            await handleFailure(error, epoch: epoch) { [weak self] message in
                self?.agentDetailError = message
            }
        }
    }

    func refreshSessions() async {
        guard !isLoadingSessions else { return }
        let epoch = sessionEpoch
        guard let client = await currentAuthorizedClient() else { return }
        isLoadingSessions = true
        sessionsError = nil
        agentDetailError = nil
        defer {
            if epoch == sessionEpoch {
                isLoadingSessions = false
            }
        }
        do {
            let detail = try await client.agentDetail()
            guard epoch == sessionEpoch, !Task.isCancelled else { return }
            agentDetail = detail
            agentDetailError = nil
            updateTurnFromDetail()
            let activePager = ensurePager(client: client)
            try await activePager.loadLatest()
            guard epoch == sessionEpoch, !Task.isCancelled else { return }
            await syncPagerState(epoch: epoch)
            await syncServerTime(client: client)
            guard epoch == sessionEpoch, !Task.isCancelled else { return }
            sessionsError = nil
            noteSuccess()
        } catch {
            await handleFailure(error, epoch: epoch) { [weak self] message in
                self?.sessionsError = message
                self?.agentDetailError = message
            }
        }
    }

    func loadOlderEvents() async {
        guard !isLoadingOlder, let pager else { return }
        isLoadingOlder = true
        let epoch = sessionEpoch
        defer { isLoadingOlder = false }
        do {
            try await pager.loadOlder()
            guard epoch == sessionEpoch, !Task.isCancelled else { return }
            await syncPagerState(epoch: epoch)
            sessionsError = nil
            noteSuccess()
        } catch {
            await handleFailure(error, epoch: epoch) { [weak self] message in
                self?.sessionsError = message
            }
        }
    }

    func loadFocuses() async {
        guard !isLoadingFocuses else { return }
        let epoch = sessionEpoch
        guard let client = await currentAuthorizedClient() else { return }
        isLoadingFocuses = true
        focusListError = nil
        defer {
            if epoch == sessionEpoch {
                isLoadingFocuses = false
            }
        }
        do {
            let response = try await client.focusList()
            guard epoch == sessionEpoch, !Task.isCancelled else { return }
            focuses = response.items
            unreadCount = response.unreadCount ?? response.items.filter { $0.unread == true }.count
            focusListError = nil
            noteSuccess()
        } catch {
            await handleFailure(error, epoch: epoch) { [weak self] message in
                self?.focusListError = message
            }
        }
    }

    func previewAuthorizationHeader() async -> String? {
        guard let token = await session?.token,
              !token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return "Bearer \(token)"
    }

    func webClient() async -> CtrlAPIClient? {
        await currentAuthorizedClient()
    }

    func webGet(_ path: String) async -> JSONValue? {
        guard let client = await currentAuthorizedClient() else { return nil }
        do {
            return try await client.getJSON(path: path, acceptLanguage: effectiveLanguage.code)
        } catch {
            return nil
        }
    }

    func createFocus(text: String, roleId: String?, machineId: String?, cwd: String?) async -> Bool {
        let clean = Self.focusOneLine(text)
        guard !clean.isEmpty else {
            focusCreateError = bilingual("请先填写要做什么，并注明等到什么时候", "Enter what to do and when to wait until first")
            return false
        }
        guard !isCreatingFocus else { return false }
        let epoch = sessionEpoch
        guard let client = await currentAuthorizedClient() else {
            focusCreateError = localized("errors.unauthorized")
            return false
        }
        isCreatingFocus = true
        focusCreateError = nil
        defer {
            if epoch == sessionEpoch {
                isCreatingFocus = false
            }
        }
        let body = focusCreateBody(clean: clean, roleId: roleId, machineId: machineId, cwd: cwd)
        let languageCode = effectiveLanguage.code
        do {
            _ = try await client.createFocus(body: body, acceptLanguage: languageCode)
            guard epoch == sessionEpoch, !Task.isCancelled else { return false }
            await loadFocuses()
            return epoch == sessionEpoch
        } catch {
            guard epoch == sessionEpoch else { return false }
            if error is CancellationError || Task.isCancelled { return false }
            let message = localizedError(error)
            await handleFailure(error, epoch: epoch) { [weak self] message in
                self?.focusCreateError = message
            }
            if epoch == sessionEpoch, focusCreateError == nil {
                focusCreateError = message
            }
            return false
        }
    }

    func sendAgentMessage(text: String) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            agentSendError = bilingual("消息为空", "Message is empty")
            return false
        }
        guard !isSendingAgentMessage else { return false }
        let epoch = sessionEpoch
        guard let client = await currentAuthorizedClient() else {
            agentSendError = localized("errors.unauthorized")
            return false
        }
        isSendingAgentMessage = true
        agentSendError = nil
        defer {
            if epoch == sessionEpoch {
                isSendingAgentMessage = false
            }
        }
        let idempotencyKey = "swiftui-\(UUID().uuidString)"
        do {
            _ = try await client.sendAgentMessage(text: trimmed, idempotencyKey: idempotencyKey)
            guard epoch == sessionEpoch, !Task.isCancelled else { return false }
            await refreshSessions()
            return epoch == sessionEpoch
        } catch {
            guard epoch == sessionEpoch else { return false }
            if error is CancellationError || Task.isCancelled { return false }
            let message = localizedError(error)
            await handleFailure(error, epoch: epoch) { [weak self] message in
                self?.agentSendError = message
            }
            if epoch == sessionEpoch, agentSendError == nil {
                agentSendError = message
            }
            return false
        }
    }

    func sendFocusMessage(id: String, text: String) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            focusActionError = bilingual("消息为空", "Message is empty")
            return false
        }
        guard !isFocusActionBusy else { return false }
        let epoch = sessionEpoch
        guard let client = await currentAuthorizedClient() else {
            focusActionError = localized("errors.unauthorized")
            return false
        }
        isFocusActionBusy = true
        focusActionError = nil
        defer {
            if epoch == sessionEpoch {
                isFocusActionBusy = false
            }
        }
        let actorState = (focusEvents?.actorState ?? focusDetailItem?.actorState ?? "").lowercased()
        let reopen: Bool? = (actorState == "done" || actorState == "dropped") ? true : nil
        let languageCode = effectiveLanguage.code
        do {
            _ = try await client.postFocusMessage(
                id: id,
                text: trimmed,
                mode: "normal",
                reopen: reopen,
                acceptLanguage: languageCode
            )
            guard epoch == sessionEpoch, !Task.isCancelled else { return false }
            await loadFocusDetail(id: id)
            return epoch == sessionEpoch
        } catch {
            guard epoch == sessionEpoch else { return false }
            if error is CancellationError || Task.isCancelled { return false }
            let message = localizedError(error)
            await handleFailure(error, epoch: epoch) { [weak self] message in
                self?.focusActionError = message
            }
            if epoch == sessionEpoch, focusActionError == nil {
                focusActionError = message
            }
            return false
        }
    }

    func uploadAttachment(name: String, contentType: String, data: Data) async -> UploadResponse? {
        let epoch = sessionEpoch
        guard let client = await currentAuthorizedClient() else { return nil }
        do {
            let response = try await client.uploadFile(name: name, contentType: contentType, body: data)
            guard epoch == sessionEpoch, !Task.isCancelled else { return nil }
            return response
        } catch {
            return nil
        }
    }

    func updateSetting(key: String, value: JSONValue) async -> Bool {
        let epoch = sessionEpoch
        guard let client = await currentAuthorizedClient() else {
            settingsError = localized("errors.unauthorized")
            return false
        }
        do {
            let response = try await client.writeSettings(values: [key: value])
            guard epoch == sessionEpoch, !Task.isCancelled else { return false }
            applySettingsResponse(response)
            return true
        } catch {
            guard epoch == sessionEpoch else { return false }
            if error is CancellationError || Task.isCancelled { return false }
            let message = localizedError(error)
            await handleFailure(error, epoch: epoch) { [weak self] message in
                self?.settingsError = message
            }
            if epoch == sessionEpoch, settingsError == nil {
                settingsError = message
            }
            return false
        }
    }

    func deleteSetting(key: String) async -> Bool {
        let epoch = sessionEpoch
        guard let client = await currentAuthorizedClient() else {
            settingsError = localized("errors.unauthorized")
            return false
        }
        do {
            let response = try await client.deleteSetting(key: key)
            guard epoch == sessionEpoch, !Task.isCancelled else { return false }
            applySettingsResponse(response)
            return true
        } catch {
            guard epoch == sessionEpoch else { return false }
            if error is CancellationError || Task.isCancelled { return false }
            let message = localizedError(error)
            await handleFailure(error, epoch: epoch) { [weak self] message in
                self?.settingsError = message
            }
            if epoch == sessionEpoch, settingsError == nil {
                settingsError = message
            }
            return false
        }
    }

    func loadFocusDetail(id: String) async {
        let generation = UUID()
        focusDetailGeneration = generation
        if focusDetailItem?.id != id {
            focusDetailItem = nil
            focusEvents = nil
        }
        let epoch = sessionEpoch
        guard let client = await currentAuthorizedClient() else { return }
        isLoadingFocusDetail = true
        focusDetailError = nil
        focusActionError = nil
        defer {
            if epoch == sessionEpoch, focusDetailGeneration == generation {
                isLoadingFocusDetail = false
            }
        }
        do {
            let detail = try await client.focusDetail(id: id)
            guard epoch == sessionEpoch, !Task.isCancelled, focusDetailGeneration == generation else { return }
            focusDetailItem = detail.item
            focusDetailError = nil
            noteSuccess()
        } catch {
            guard focusDetailGeneration == generation else { return }
            await handleFailure(error, epoch: epoch) { [weak self] message in
                self?.focusDetailError = message
            }
            return
        }
        do {
            let events = try await client.focusEvents(id: id, limit: 100)
            guard epoch == sessionEpoch, !Task.isCancelled, focusDetailGeneration == generation else { return }
            focusEvents = events
        } catch {
            if Task.isCancelled || epoch != sessionEpoch || focusDetailGeneration != generation { return }
            if isUnauthorized(error) {
                await handleUnauthorized()
                return
            }
            focusEvents = nil
        }
    }

    func rememberedFocusTab(for id: String) -> FocusDetailTab {
        let raw = focusTabSelections[id] ?? ""
        return FocusDetailTab(rawValue: raw) ?? .deliver
    }

    func rememberFocusTab(_ tab: FocusDetailTab, for id: String) {
        focusTabSelections[id] = tab.rawValue
    }

    func performFocusAction(id: String, action: String, body: [String: JSONValue] = [:]) async -> Bool {
        guard !isFocusActionBusy else { return false }
        let epoch = sessionEpoch
        guard let client = await currentAuthorizedClient() else { return false }
        isFocusActionBusy = true
        focusActionError = nil
        defer {
            if epoch == sessionEpoch {
                isFocusActionBusy = false
            }
        }
        do {
            if action == "ack" {
                try await client.ackFocus(id: id)
                if let index = focuses.firstIndex(where: { $0.id == id }) {
                    focuses[index].unread = false
                }
                unreadCount = max(0, unreadCount - 1)
            } else {
                try await client.postFocusAction(id: id, action: action, body: body)
            }
            guard epoch == sessionEpoch else { return false }
            await loadFocuses()
            if Task.isCancelled { return false }
            await loadFocusDetail(id: id)
            return true
        } catch {
            guard epoch == sessionEpoch else { return false }
            await handleFailure(error, epoch: epoch) { [weak self] message in
                self?.focusActionError = message
            }
            return false
        }
    }

    func answerQuestion(id: String, text: String, focusID: String?) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !isFocusActionBusy else { return false }
        let epoch = sessionEpoch
        guard let client = await currentAuthorizedClient() else { return false }
        isFocusActionBusy = true
        focusActionError = nil
        defer {
            if epoch == sessionEpoch { isFocusActionBusy = false }
        }
        do {
            try await client.answerQuestion(id: id, text: trimmed)
            guard epoch == sessionEpoch else { return false }
            await loadFocuses()
            if let focusID {
                await loadFocusDetail(id: focusID)
            }
            return true
        } catch {
            guard epoch == sessionEpoch else { return false }
            await handleFailure(error, epoch: epoch) { [weak self] message in
                self?.focusActionError = message
            }
            return false
        }
    }

    func withdrawQuestion(id: String, focusID: String?) async -> Bool {
        guard !isFocusActionBusy else { return false }
        let epoch = sessionEpoch
        guard let client = await currentAuthorizedClient() else { return false }
        isFocusActionBusy = true
        focusActionError = nil
        defer {
            if epoch == sessionEpoch { isFocusActionBusy = false }
        }
        do {
            try await client.withdrawQuestion(id: id)
            guard epoch == sessionEpoch else { return false }
            await loadFocuses()
            if let focusID {
                await loadFocusDetail(id: focusID)
            }
            return true
        } catch {
            guard epoch == sessionEpoch else { return false }
            await handleFailure(error, epoch: epoch) { [weak self] message in
                self?.focusActionError = message
            }
            return false
        }
    }

    func refreshSettingsData() async {
        await loadAgentDetail()
        await loadSettings()
        await loadOnboarding()
    }

    func handleRefreshCommand() {
        Task { @MainActor [weak self] in
            guard let self else { return }
            guard self.authState == .authenticated else {
                await self.probeAuthStatus()
                return
            }
            await self.refreshSessions()
            if Task.isCancelled { return }
            await self.loadFocuses()
            if Task.isCancelled { return }
            await self.refreshSettingsData()
            if Task.isCancelled { return }
            if let id = self.focusDetailItem?.id {
                await self.loadFocusDetail(id: id)
            }
        }
    }

    private func applySettingsResponse(_ response: SettingsResponse) {
        settingsResponse = response
        serverAppearance = CtrlAppearance(settings: response)
        settingsError = nil
        noteSuccess()
    }

    private func bilingual(_ zh: String, _ en: String) -> String {
        effectiveLanguage == .zhCN ? zh : en
    }

    private func focusCreateBody(clean: String, roleId: String?, machineId: String?, cwd: String?) -> [String: JSONValue] {
        let role = roleId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let machineRaw = machineId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let workdir = cwd?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let remote = !machineRaw.isEmpty && machineRaw != "local"
        let actorPath = !role.isEmpty || !workdir.isEmpty || remote
        let title = Self.focusTitleFor(clean)
        if actorPath {
            let stages: [JSONValue] = effectiveLanguage == .zhCN
                ? [.string("执行"), .string("验收")]
                : [.string("Execute"), .string("Verify")]
            var body: [String: JSONValue] = [
                "title": .string(title),
                "goal": .string(clean),
                "stages": .array(stages),
                "machine": .string(machineRaw.isEmpty ? "local" : machineRaw)
            ]
            if !role.isEmpty {
                body["role"] = .string(role)
            }
            if !workdir.isEmpty {
                body["cwd"] = .string(workdir)
            }
            return body
        }
        return [
            "text": .string(clean),
            "title": .string(title)
        ]
    }

    private static func focusOneLine(_ text: String) -> String {
        text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    }

    private static func focusTitleFor(_ text: String) -> String {
        let line = focusOneLine(text)
        guard line.count > 60 else { return line }
        return String(line.prefix(59)) + "…"
    }

    private static func makeTokenStore() -> KeychainTokenStore {
        KeychainTokenStore(service: CtrlPlatform.tokenService)
    }

    private func performUnlock(token rawToken: String) async {
        let trimmed = rawToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = normalizedURL(from: serverURLText) else {
            let message = localized("errors.invalidURL")
            authState = .failed(message)
            authErrorMessage = message
            return
        }
        let previousURL = serverURL
        if previousURL != url {
            try? Self.makeTokenStore().delete()
        }
        serverURLText = url.absoluteString
        serverURL = url
        persistServerURL(url)
        authErrorMessage = nil
        pairPollTask?.cancel()
        pairPollTask = nil
        pairPhase = .idle
        pairCode = nil
        pairOpenURL = nil
        pairExpiresAt = nil
        sessionEpoch += 1
        cancelRefreshTasks()
        await stopStream()
        authState = .checking
        isAuthenticating = true
        defer { isAuthenticating = false }
        let newSession = AuthSession(serverURL: url, tokenStore: Self.makeTokenStore())
        session = newSession
        let epoch = sessionEpoch
        do {
            let probe = CtrlAPIClient(baseURL: url)
            let status = try await probe.authStatus(retryPolicy: .none)
            if Task.isCancelled || epoch != sessionEpoch { return }
            if !status.required || status.authenticated {
                let state = try await newSession.restore()
                if Task.isCancelled || epoch != sessionEpoch { return }
                authState = state
                switch state {
                case .authenticated:
                    authErrorMessage = nil
                    startActivationTask()
                case .required:
                    authErrorMessage = localized("unlock.required")
                case .failed:
                    authErrorMessage = localized("errors.generic")
                case .checking, .unknown:
                    break
                }
                return
            }
            guard !trimmed.isEmpty else {
                authState = .required
                authErrorMessage = localized("unlock.required")
                return
            }
            let state = try await newSession.connect(token: trimmed)
            if Task.isCancelled || epoch != sessionEpoch { return }
            authState = state
            switch state {
            case .authenticated:
                authErrorMessage = nil
                startActivationTask()
            case .required:
                authErrorMessage = localized("auth.invalidToken")
            case .failed:
                authErrorMessage = localized("errors.generic")
            case .checking, .unknown:
                break
            }
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled || epoch != sessionEpoch { return }
            let message = localizedError(error)
            let state = await newSession.state
            if case .required = state {
                authState = .required
            } else if case .failed = state {
                authState = .failed(message)
            } else {
                authState = .failed(message)
            }
            authErrorMessage = message
        }
    }

    private func startActivationTask() {
        let epoch = sessionEpoch
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            guard epoch == self.sessionEpoch else { return }
            await self.activateAuthenticatedSession()
        }
        authTask = task
    }

    private func activateAuthenticatedSession() async {
        let epoch = sessionEpoch
        await loadSettings()
        guard epoch == sessionEpoch, !Task.isCancelled else { return }
        await loadOnboarding()
        guard epoch == sessionEpoch, !Task.isCancelled else { return }
        await loadFocuses()
        guard epoch == sessionEpoch, !Task.isCancelled else { return }
        await refreshSessions()
        guard epoch == sessionEpoch, !Task.isCancelled else { return }
        await startStream()
    }

    private func registerAndPollPair(url: URL) async {
        let client = CtrlAPIClient(baseURL: url)
        let generated = Self.generatePairCode()
        do {
            let registered = try await client.registerPair(code: generated)
            if Task.isCancelled { return }
            let resolvedCode = registered.code.isEmpty ? generated : registered.code
            let ttlMs = max(registered.expiresInMs, 1000)
            let expiresAt = Date().addingTimeInterval(Double(ttlMs) / 1000.0)
            pairCode = resolvedCode
            pairExpiresAt = expiresAt
            pairOpenURL = pairPageURL(baseURL: url, code: resolvedCode)
            pairPhase = .waiting
            await pollPair(client: client, code: resolvedCode, expiresAt: expiresAt)
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            pairPhase = .failed(localizedError(error))
        }
    }

    private func pollPair(client: CtrlAPIClient, code: String, expiresAt: Date) async {
        while !Task.isCancelled {
            if Date() >= expiresAt {
                pairPhase = .expired
                pairCode = nil
                pairOpenURL = nil
                pairExpiresAt = nil
                return
            }
            do {
                let reply = try await client.pollPair(code: code)
                if Task.isCancelled { return }
                let status = reply.status.lowercased()
                if status == "approved" {
                    if let token = reply.token, !token.isEmpty {
                        pairPhase = .approved
                        await completePairing(token: token)
                        return
                    }
                    pairPhase = .failed(localized("errors.invalidToken"))
                    return
                }
                if status == "expired" {
                    pairPhase = .expired
                    pairCode = nil
                    pairOpenURL = nil
                    pairExpiresAt = nil
                    return
                }
                if status == "cancelled" || status == "canceled" {
                    pairPhase = .cancelled
                    pairCode = nil
                    pairOpenURL = nil
                    pairExpiresAt = nil
                    return
                }
            } catch is CancellationError {
                return
            } catch {
                if Task.isCancelled { return }
                if let apiError = error as? CtrlAPIError, apiError.statusCode == 404 {
                    pairPhase = .expired
                    pairCode = nil
                    pairOpenURL = nil
                    pairExpiresAt = nil
                    return
                }
                pairPhase = .failed(localizedError(error))
                return
            }
            let remaining = expiresAt.timeIntervalSinceNow
            if remaining <= 0 {
                pairPhase = .expired
                pairCode = nil
                pairOpenURL = nil
                pairExpiresAt = nil
                return
            }
            let waitMs = min(2000, max(250, Int(remaining * 1000.0)))
            do {
                try await Task.sleep(nanoseconds: UInt64(waitMs) * 1_000_000)
            } catch {
                return
            }
        }
    }

    private func completePairing(token: String) async {
        let url = serverURL
        sessionEpoch += 1
        cancelRefreshTasks()
        await stopStream()
        authErrorMessage = nil
        authState = .checking
        isAuthenticating = true
        defer { isAuthenticating = false }
        let newSession = AuthSession(serverURL: url, tokenStore: Self.makeTokenStore())
        session = newSession
        let epoch = sessionEpoch
        do {
            let state = try await newSession.connect(token: token)
            if Task.isCancelled || epoch != sessionEpoch { return }
            authState = state
            switch state {
            case .authenticated:
                authErrorMessage = nil
                pairPhase = .approved
                startActivationTask()
            case .required:
                let message = localized("auth.invalidToken")
                authErrorMessage = message
                pairPhase = .failed(message)
            case .failed:
                let message = localized("errors.generic")
                authErrorMessage = message
                pairPhase = .failed(message)
            case .checking, .unknown:
                break
            }
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled || epoch != sessionEpoch { return }
            let message = localizedError(error)
            authState = await newSession.state
            authErrorMessage = message
            pairPhase = .failed(message)
        }
    }

    private func normalizedURL(from text: String) -> URL? {
        let raw = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty,
              let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host,
              !host.isEmpty else {
            return nil
        }
        return url
    }

    private func persistServerURL(_ url: URL) {
        UserDefaults.standard.set(url.absoluteString, forKey: Self.serverURLKey)
    }

    private func pairPageURL(baseURL: URL, code: String) -> URL? {
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false),
              components.scheme != nil,
              components.host != nil else {
            return nil
        }
        components.path = "/pair"
        components.queryItems = [URLQueryItem(name: "code", value: code)]
        components.fragment = nil
        return components.url
    }

    private static func generatePairCode() -> String {
        var generator = SystemRandomNumberGenerator()
        let characters = (0..<8).map { _ in
            pairAlphabet.randomElement(using: &generator) ?? "0"
        }
        return String(characters)
    }

    private func currentAuthorizedClient() async -> CtrlAPIClient? {
        guard let session else { return nil }
        do {
            return try await session.authorizedClient()
        } catch let error as CtrlAuthError where error == .missingToken {
            if authState == .authenticated {
                return CtrlAPIClient(baseURL: serverURL)
            }
            await handleUnauthorized()
            return nil
        } catch {
            await handleUnauthorized()
            return nil
        }
    }

    private func handleFailure(_ error: Error, epoch: Int, setError: (String) -> Void) async {
        if Task.isCancelled || error is CancellationError {
            return
        }
        if epoch != sessionEpoch {
            return
        }
        if isUnauthorized(error) {
            await handleUnauthorized()
            return
        }
        if let session {
            _ = await session.classify(error)
        }
        if epoch != sessionEpoch {
            return
        }
        noteFailure(error)
        setError(localizedError(error))
    }

    private func isUnauthorized(_ error: Error) -> Bool {
        if let authError = error as? CtrlAuthError {
            return authError == .unauthorized || authError == .invalidToken
        }
        if let apiError = error as? CtrlAPIError, let code = apiError.statusCode {
            return code == 401 || code == 403
        }
        return false
    }

    private func isTransportError(_ error: Error) -> Bool {
        if let apiError = error as? CtrlAPIError {
            if case .transport = apiError {
                return true
            }
        }
        if let authError = error as? CtrlAuthError {
            if case .transport = authError {
                return true
            }
        }
        if error is URLError {
            return true
        }
        return false
    }

    private func noteFailure(_ error: Error) {
        if isTransportError(error) {
            isOffline = true
        }
    }

    private func noteSuccess() {
        isOffline = false
    }

    private func handleUnauthorized() async {
        sessionEpoch += 1
        cancelRefreshTasks()
        await stopStream()
        if let current = session {
            _ = await current.handleUnauthorized()
        }
        session = nil
        resetAuthenticatedData()
        authState = .required
        authErrorMessage = localized("errors.unauthorized")
    }

    private func resetAuthenticatedData() {
        onboarding = nil
        isLoadingOnboarding = false
        onboardingError = nil
        agentDetail = nil
        isLoadingAgentDetail = false
        agentDetailError = nil
        settingsResponse = nil
        isLoadingSettings = false
        settingsError = nil
        focuses = []
        unreadCount = 0
        isLoadingFocuses = false
        focusListError = nil
        focusDetailItem = nil
        focusEvents = nil
        isLoadingFocusDetail = false
        focusDetailError = nil
        focusCreateError = nil
        isCreatingFocus = false
        agentSendError = nil
        isSendingAgentMessage = false
        agentEvents = []
        timelineItems = []
        agentEventsTotal = 0
        hasMoreOlder = false
        isLoadingSessions = false
        isLoadingOlder = false
        sessionsError = nil
        pager = nil
        timeSync = nil
        timeSyncError = nil
        clockOffsetMs = 0
        timeRTTMs = nil
        lastTimeSync = nil
        sseState = .disconnected
        sseLastTopic = nil
        sseLastFrameAt = nil
        sseLastFrameEvent = nil
        sseLastFrameID = nil
        sseLastFramePreview = nil
        sseLastError = nil
        turnRunning = false
    }

    private func cancelRefreshTasks() {
        focusRefreshTask?.cancel()
        focusRefreshTask = nil
        eventsRefreshTask?.cancel()
        eventsRefreshTask = nil
    }

    private func ensurePager(client: CtrlAPIClient) -> AgentEventPager {
        if let pager {
            return pager
        }
        let created = AgentEventPager(client: client, pageSize: 50, view: "conversation")
        pager = created
        return created
    }

    private func syncPagerState(epoch: Int) async {
        guard let pager else { return }
        let events = await pager.events
        let total = await pager.total
        let more = await pager.hasMoreOlder
        guard epoch == sessionEpoch, !Task.isCancelled else { return }
        agentEvents = events
        timelineItems = TimelineProjection.project(events)
        agentEventsTotal = max(total, events.count)
        hasMoreOlder = more
    }

    private func updateTurnFromDetail() {
        if let running = agentDetail?.turn?["running"]?.boolValue {
            turnRunning = running
        }
    }

    private func syncServerTime(client: CtrlAPIClient) async {
        guard !isSyncingTime else { return }
        isSyncingTime = true
        let epoch = sessionEpoch
        defer { isSyncingTime = false }
        let sync = ServerTimeSync(client: client)
        timeSync = sync
        let accepted = await sync.sync()
        guard epoch == sessionEpoch, !Task.isCancelled else { return }
        if accepted || sync.isSynced {
            clockOffsetMs = sync.currentOffsetMs
            timeRTTMs = sync.rttMs
            lastTimeSync = Date()
            timeSyncError = nil
        } else {
            timeRTTMs = nil
            timeSyncError = localized("errors.transport")
        }
    }

    private func refreshEventsIncremental() async {
        guard !isLoadingSessions, let pager else { return }
        let epoch = sessionEpoch
        isLoadingSessions = true
        defer {
            if epoch == sessionEpoch {
                isLoadingSessions = false
            }
        }
        do {
            let current = await pager.events
            if current.isEmpty {
                try await pager.loadLatest()
            } else {
                try await pager.loadSince()
            }
            guard epoch == sessionEpoch, !Task.isCancelled else { return }
            await syncPagerState(epoch: epoch)
            sessionsError = nil
            noteSuccess()
        } catch {
            await handleFailure(error, epoch: epoch) { [weak self] message in
                self?.sessionsError = message
            }
        }
    }

    private func scheduleFocusRefresh(focusID: String?) {
        focusRefreshTask?.cancel()
        focusRefreshTask = Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                try await Task.sleep(nanoseconds: 250_000_000)
            } catch {
                return
            }
            if Task.isCancelled { return }
            await self.loadFocuses()
            if Task.isCancelled { return }
            if let focusID, self.focusDetailItem?.id == focusID {
                await self.loadFocusDetail(id: focusID)
            }
        }
    }

    private func scheduleEventsRefresh() {
        eventsRefreshTask?.cancel()
        eventsRefreshTask = Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                try await Task.sleep(nanoseconds: 200_000_000)
            } catch {
                return
            }
            if Task.isCancelled { return }
            await self.refreshEventsIncremental()
            if Task.isCancelled { return }
            await self.loadAgentDetail()
        }
    }

    private func startStream() async {
        guard let session else { return }
        await stopStream()
        guard let client = await currentAuthorizedClient() else { return }
        let token = await session.token
        guard let endpoint = client.url(path: "/api/v1/stream") else {
            sseLastError = localized("errors.invalidURL")
            sseState = .disconnected
            return
        }
        let generation = UUID()
        streamGeneration = generation
        let newStream = SSEClient(
            endpoint: endpoint,
            token: token,
            retryPolicy: SSERetryPolicy(),
            deduplicate: true
        )
        stream = newStream
        sseState = .connecting
        sseLastError = nil
        _ = await newStream.start(
            onFrame: { [weak self] frame in
                Task { @MainActor [weak self] in
                    guard let self, self.streamGeneration == generation else { return }
                    self.handleFrame(frame)
                }
            },
            onState: { [weak self] state in
                Task { @MainActor [weak self] in
                    guard let self, self.streamGeneration == generation else { return }
                    self.applyStreamState(state)
                }
            }
        )
    }

    private func stopStream() async {
        let current = stream
        stream = nil
        streamGeneration = UUID()
        if let current {
            await current.stop()
        }
        sseState = .disconnected
    }

    private func applyStreamState(_ state: SSEConnectionState) {
        switch state {
        case .idle:
            sseState = .disconnected
        case .connecting:
            sseState = .connecting
        case .open:
            sseState = .connected
            sseLastError = nil
            isOffline = false
        case .retrying:
            sseState = .reconnecting
            sseLastError = localized("errors.sseDisconnected")
        case .closed:
            sseState = .disconnected
        }
    }

    private func handleFrame(_ frame: SSEFrame) {
        let envelope = try? frame.decodeEvent()
        let topic = envelope?.topic ?? frame.event ?? "message"
        let data = envelope?.data
        sseLastTopic = topic
        sseLastFrameAt = Date()
        sseLastFrameEvent = frame.event
        sseLastFrameID = frame.id
        sseLastFramePreview = AppFormat.clipped(frame.data, limit: 160)
        if topic == "turn.state" {
            updateTurnState(data: data)
        } else if topic == "turn.delta" || topic == "tool.execution" {
            turnRunning = true
        }
        switch topic {
        case "focus.update":
            let focusID = data?["id"]?.stringValue ?? data?["focusId"]?.stringValue
            scheduleFocusRefresh(focusID: focusID)
        case "events.append", "turn.state", "turn.delta", "tool.execution":
            scheduleEventsRefresh()
        default:
            break
        }
    }

    private func updateTurnState(data: JSONValue?) {
        let turn = data?["turn"] ?? data
        if let running = turn?["running"]?.boolValue {
            turnRunning = running
        }
    }
}
#else
final class AppModelPlaceholder {
    let isAvailable = false
}
#endif

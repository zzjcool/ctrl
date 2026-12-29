import XCTest
import SwiftUI
import AppKit
@testable import CtrlApp
import CtrlKit

@MainActor
final class MacAppTests: XCTestCase {
    private let serverFallback = "http://127.0.0.1:7350"
    private let preferenceKeys = [
        "ctrl.apple.theme",
        "ctrl.apple.palette",
        "ctrl.apple.language"
    ]

    private func clearPreferences() {
        let defaults = UserDefaults.standard
        for key in preferenceKeys {
            defaults.removeObject(forKey: key)
        }
    }

    private func loadDemoToken() -> String? {
        let env = ProcessInfo.processInfo.environment
        if let token = env["CTRL_DEMO_TOKEN"]?.trimmingCharacters(in: .whitespacesAndNewlines), !token.isEmpty {
            return token
        }
        let candidates: [String] = [
            env["CTRL_DEMO_TOKEN_FILE"],
            "/tmp/ctrl-swiftui-demo/token",
            FileManager.default.temporaryDirectory.appendingPathComponent("ctrl-demo-token").path
        ].compactMap { $0 }
        for path in candidates {
            if let raw = try? String(contentsOfFile: path, encoding: .utf8) {
                let token = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                if !token.isEmpty {
                    return token
                }
            }
        }
        return nil
    }

    private func demoServerURL() -> String {
        let env = ProcessInfo.processInfo.environment
        let raw = env["CTRL_DEMO_SERVER_URL"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return raw.isEmpty ? serverFallback : raw
    }

    private func snapshotDirectory() -> URL {
        let env = ProcessInfo.processInfo.environment
        if let path = env["CTRL_SNAPSHOT_DIR"], !path.isEmpty {
            let url = URL(fileURLWithPath: path, isDirectory: true)
            if (try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)) != nil {
                return url
            }
        }
        let fallback = FileManager.default.temporaryDirectory.appendingPathComponent("ctrl-mac-shots", isDirectory: true)
        try? FileManager.default.createDirectory(at: fallback, withIntermediateDirectories: true)
        return fallback
    }

    private func waitUntil(timeout: TimeInterval, _ condition: () -> Bool) async -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return true }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        return condition()
    }

    private func render<V: View>(_ view: V, size: CGSize, name: String, directory: URL, settle: TimeInterval = 0.5) throws -> URL {
        let hosting = NSHostingView(rootView: view)
        hosting.frame = NSRect(origin: .zero, size: size)
        let window = NSWindow(
            contentRect: NSRect(origin: .zero, size: size),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.contentView = hosting
        window.setFrame(NSRect(x: -6000, y: -6000, width: size.width, height: size.height), display: false)
        window.orderBack(nil)
        hosting.layoutSubtreeIfNeeded()
        RunLoop.current.run(until: Date().addingTimeInterval(settle))
        hosting.layoutSubtreeIfNeeded()
        guard let rep = hosting.bitmapImageRepForCachingDisplay(in: hosting.bounds) else {
            throw NSError(domain: "MacAppTests", code: 1, userInfo: [NSLocalizedDescriptionKey: "bitmap rep unavailable"])
        }
        hosting.cacheDisplay(in: hosting.bounds, to: rep)
        guard let data = rep.representation(using: .png, properties: [:]) else {
            throw NSError(domain: "MacAppTests", code: 2, userInfo: [NSLocalizedDescriptionKey: "png encoding failed"])
        }
        let url = directory.appendingPathComponent(name + ".png")
        try data.write(to: url)
        window.orderOut(nil)
        hosting.removeFromSuperview()
        _ = window
        print("SNAPSHOT_PATH=\(url.path)")
        return url
    }

    private func themed<V: View>(_ view: V, model: AppModel) -> some View {
        let palette = model.effectivePalette
        let dark = model.effectiveAppearance.resolvedDark(systemDark: false)
        return view
            .environment(\.ctrlPalette, palette)
            .environment(\.ctrlDark, dark)
            .background(CtrlDesign.color("bg", palette: palette, dark: dark))
    }

    private func renderScreen<V: View>(
        _ view: V,
        model: AppModel,
        commands: AppCommands,
        name: String,
        directory: URL,
        size: CGSize = CGSize(width: 1100, height: 800)
    ) throws -> URL {
        let palette = model.effectivePalette
        let dark = model.effectiveAppearance.resolvedDark(systemDark: false)
        let wrapped = view
            .environment(model)
            .environment(commands)
            .environment(\.ctrlPalette, palette)
            .environment(\.ctrlDark, dark)
            .frame(width: size.width, height: size.height)
        return try render(wrapped, size: size, name: name, directory: directory)
    }

    private func renderRoot(
        model: AppModel,
        commands: AppCommands,
        name: String,
        directory: URL,
        size: CGSize,
        overlayFields: FocusDetailSnapshot? = nil,
        settle: TimeInterval = 0.5
    ) throws -> URL {
        let palette = model.effectivePalette
        let dark = model.effectiveAppearance.resolvedDark(systemDark: false)
        let root = ZStack {
            RootView(bootstrapOnAppear: false)
            if let overlayFields {
                FocusFieldsOverlay(snapshot: overlayFields, fullScreen: false, onClose: {})
            }
        }
        .environment(model)
        .environment(commands)
        .environment(\.ctrlPalette, palette)
        .environment(\.ctrlDark, dark)
        .frame(width: size.width, height: size.height)
        return try render(root, size: size, name: name, directory: directory, settle: settle)
    }

    func testAppCommandsSerialAndFocusRouting() {
        let commands = AppCommands()
        XCTAssertEqual(commands.sectionSerial, 0)
        commands.select(.settings)
        XCTAssertEqual(commands.requestedSection, .settings)
        XCTAssertEqual(commands.sectionSerial, 1)
        commands.find()
        XCTAssertEqual(commands.requestedSection, .focus)
        XCTAssertEqual(commands.pendingFind, true)
        XCTAssertEqual(commands.sectionSerial, 2)
        commands.refresh()
        XCTAssertEqual(commands.refreshSerial, 1)
    }

    func testKeychainRoundTripInsideSandboxedApp() throws {
        let service = "app.ctrl.macos.test.\(UUID().uuidString)"
        let store = KeychainTokenStore(service: service)
        defer { try? store.delete() }
        XCTAssertNil(try store.load())
        try store.save("probe-token-one")
        XCTAssertEqual(try store.load(), "probe-token-one")
        try store.save("probe-token-two")
        XCTAssertEqual(try store.load(), "probe-token-two")
        try store.delete()
        XCTAssertNil(try store.load())
    }

    func testFocusTabMemory() {
        let model = AppModel()
        XCTAssertEqual(model.rememberedFocusTab(for: "foc-1"), .deliver)
        model.rememberFocusTab(.run, for: "foc-1")
        XCTAssertEqual(model.rememberedFocusTab(for: "foc-1"), .run)
        XCTAssertEqual(model.rememberedFocusTab(for: "foc-2"), .deliver)
    }

    func testFocusDeckLayoutAndDrawerMetrics() {
        XCTAssertEqual(FocusDeckLayout.resolve(width: 390), .narrow)
        XCTAssertEqual(FocusDeckLayout.resolve(width: 640), .narrow)
        XCTAssertEqual(FocusDeckLayout.resolve(width: 641), .compact)
        XCTAssertEqual(FocusDeckLayout.resolve(width: 980), .compact)
        XCTAssertEqual(FocusDeckLayout.resolve(width: 981), .wide)
        XCTAssertEqual(FocusDeckLayout.resolve(width: 0), .wide)
        XCTAssertEqual(FocusDrawerMetrics.drawerHeight(screenHeight: 844), 675.2, accuracy: 0.01)
        XCTAssertEqual(FocusDrawerMetrics.drawerHeight(screenHeight: 1200), 680, accuracy: 0.01)
        XCTAssertEqual(FocusDrawerMetrics.cornerRadius, 20)
        XCTAssertEqual(FocusDrawerMetrics.headerHeight, 72)
        XCTAssertEqual(FocusDrawerMetrics.detailTopbarHeight, 56)
        XCTAssertEqual(FocusDrawerMetrics.tabsHeight, 44)
        XCTAssertEqual(FocusDrawerMetrics.scrimOpacity(dark: false), 0.42, accuracy: 0.001)
        XCTAssertEqual(FocusDrawerMetrics.scrimOpacity(dark: true), 0.6, accuracy: 0.001)
    }

    func testFocusFieldsCatalogCoverageAndFiltering() throws {
        let json = """
        {
          "id": "foc-fields-0001",
          "title": "Fields fixture",
          "text": "Task body",
          "goal": "Goal body",
          "state": "blocked",
          "unread": true,
          "source": "focus_actor",
          "roleName": "CTRL",
          "stages": ["A", "B"],
          "stageCurrent": "B",
          "deliverable": "Done",
          "evidence": ["e1", "e2"],
          "checks": [{"kind":"command","label":"tests","run":"swift test"}],
          "blockedBy": [{"kind":"user","id":"q1","met":false}],
          "ready": false,
          "jobs": [{"id":"job-1","state":"running","task":"Run tests"}],
          "revisions": [{"status":"pending","kind":"append","text":"more"}],
          "updatedAt": "2026-01-02T03:04:05.000Z",
          "deliveredAt": "2026-01-02T04:04:05.000Z",
          "usage": {"calls": 3, "steps": 2, "totalTokens": 1200, "cacheRate": 0.25, "durationMs": 1500, "avgMs": 500},
          "messages": [{"sender":"human","text":"hello","createdAt":"2026-01-02T03:04:05.000Z"}],
          "activity": []
        }
        """
        let events = try JSONDecoder().decode(FocusEventsResponse.self, from: Data(json.utf8))
        let snapshot = FocusDetailSnapshot(focusID: "foc-fields-0001", item: nil, events: events)
        let groups = FocusFieldsCatalog.groups(for: snapshot, language: .zhCN)
        XCTAssertEqual(groups.count, 12)
        XCTAssertEqual(FocusFieldsCatalog.canonicalFieldCount, 60)
        XCTAssertEqual(groups.flatMap { $0.rows }.count, 70)
        let canonicalIDs = Set(FocusFieldsCatalog.canonicalGroups.flatMap { $0.keys })
        XCTAssertEqual(canonicalIDs.count, 60)
        XCTAssertEqual(FocusFieldsCatalog.value(for: "source", snapshot: snapshot, language: .enUS), "focus_actor · new actor")
        XCTAssertTrue(FocusFieldsCatalog.value(for: "jobId", snapshot: snapshot, language: .zhCN).contains("job-1"))
        XCTAssertTrue(FocusFieldsCatalog.value(for: "usage", snapshot: snapshot, language: .enUS).contains("1.2k"))
        let filtered = FocusFieldsCatalog.filtered(groups, query: "job-1")
        XCTAssertEqual(filtered.count, 2)
        let matchedKeys = Set(filtered.flatMap { $0.rows.map(\.key) })
        XCTAssertEqual(matchedKeys, ["jobId", "jobs"])
        XCTAssertEqual(FocusFieldsCatalog.canonicalMatches(in: filtered), 2)
        let allMatched = FocusFieldsCatalog.filtered(groups, query: "")
        XCTAssertEqual(FocusFieldsCatalog.canonicalMatches(in: allMatched), 60)
        let snapshotCounts = snapshot.tabCounts
        XCTAssertEqual(snapshotCounts[.evidence], 2)
        XCTAssertEqual(snapshotCounts[.talk], 1)
        XCTAssertEqual(snapshotCounts[.run], 1)
        XCTAssertEqual(snapshot.countText(for: .deliver), nil)
        XCTAssertEqual(snapshot.primaryAction, .answer)
        XCTAssertEqual(snapshot.state, "blocked")
        XCTAssertTrue(snapshot.hasOpenQuestion)
    }

    func testFocusPrimaryActionAndStateDerivation() throws {
        func snapshot(_ json: String) throws -> FocusDetailSnapshot {
            let events = try JSONDecoder().decode(FocusEventsResponse.self, from: Data(json.utf8))
            return FocusDetailSnapshot(focusID: "foc-state", item: nil, events: events)
        }
        let doneUnread = try snapshot(#"{"id":"foc-state","state":"done","unread":true,"evidence":[]}"#)
        XCTAssertEqual(doneUnread.primaryAction, .ack)
        let doneRead = try snapshot(#"{"id":"foc-state","state":"done","unread":false}"#)
        XCTAssertEqual(doneRead.primaryAction, .reopen)
        let doing = try snapshot(#"{"id":"foc-state","state":"doing","actorState":"active","actorStatus":"running"}"#)
        XCTAssertEqual(doing.primaryAction, .complete)
        XCTAssertEqual(doing.state, "doing")
        let blockedNoQuestion = try snapshot(#"{"id":"foc-state","state":"blocked","asking":false,"questions":[]}"#)
        XCTAssertEqual(blockedNoQuestion.primaryAction, .drop)
        let blockedQuestion = try snapshot(#"{"id":"foc-state","state":"blocked","asking":true,"questions":[{"id":"q1","text":"?","status":"open"}]}"#)
        XCTAssertEqual(blockedQuestion.primaryAction, .answer)
        XCTAssertEqual(blockedQuestion.openQuestions.count, 1)
        let dropped = try snapshot(#"{"id":"foc-state","state":"dropped","unread":false}"#)
        XCTAssertEqual(dropped.primaryAction, .reopen)
        XCTAssertEqual(dropped.availableActions, [.reopen])
    }

    func testOfflineUnlockScreenSnapshot() throws {
        clearPreferences()
        defer { clearPreferences() }
        let directory = snapshotDirectory()
        let commands = AppCommands()
        let model = AppModel()
        model.serverURLText = demoServerURL()
        let view = NavigationStack {
            UnlockView()
        }
        let wrapped = themed(view, model: model)
            .environment(model)
            .environment(commands)
            .frame(width: 900, height: 700)
        _ = try render(wrapped, size: CGSize(width: 900, height: 700), name: "mac-unlock", directory: directory)

        model.setTheme(.dark)
        let darkPalette = model.effectivePalette
        let darkMode = model.effectiveAppearance.resolvedDark(systemDark: false)
        let darkView = NavigationStack {
            UnlockView()
        }
        .environment(model)
        .environment(commands)
        .environment(\.ctrlPalette, darkPalette)
        .environment(\.ctrlDark, darkMode)
        .frame(width: 900, height: 700)
        _ = try render(darkView, size: CGSize(width: 900, height: 700), name: "mac-unlock-dark", directory: directory)
    }

    func testLiveBackendDataAndSnapshots() async throws {
        clearPreferences()
        defer { clearPreferences() }
        guard let token = loadDemoToken() else {
            throw XCTSkip("demo token not available; run with isolated ctrl backend")
        }
        let serverURL = demoServerURL()
        let directory = snapshotDirectory()
        let model = AppModel()
        model.serverURLText = serverURL
        model.setTheme(.light)
        model.setPalette(.candy)
        model.setLanguagePreference("zh-CN")
        await model.unlock(token: token)
        let unlocked = await waitUntil(timeout: 12) {
            model.authState == .authenticated
                && model.settingsResponse != nil
                && model.onboarding != nil
                && model.agentDetail != nil
                && !model.focuses.isEmpty
                && model.sseState == .connected
        }
        XCTAssertTrue(unlocked, "unlock and activation should load data, state=\(model.authState), sse=\(model.sseState), focuses=\(model.focuses.count)")
        XCTAssertNotNil(model.settingsResponse, "settings should load")
        XCTAssertNotNil(model.onboarding, "onboarding should load")
        XCTAssertNotNil(model.agentDetail, "agent detail should load")
        XCTAssertFalse(model.focuses.isEmpty, "focus list should not be empty")
        XCTAssertEqual(model.focuses.first?.machineName, "MacBook Pro")
        XCTAssertTrue(model.sseState == .connected, "SSE should connect")
        print("LIVE_STATE auth=\(model.authState) sse=\(model.sseState) focuses=\(model.focuses.count) timeline=\(model.timelineItems.count)")

        let commands = AppCommands()
        let first = try XCTUnwrap(model.focuses.first)
        let detailFocusID = "foc-9e2f7c11-done"
        await model.loadFocusDetail(id: detailFocusID)
        let loaded = await waitUntil(timeout: 6) {
            model.focusDetailItem?.id == detailFocusID && model.focusEvents != nil
        }
        XCTAssertTrue(loaded, "focus detail should load for \(detailFocusID)")
        XCTAssertNotNil(model.focusEvents?.deliverable, "focus detail should include deliverable")
        XCTAssertFalse((model.focusEvents?.evidence ?? []).isEmpty, "focus detail should include evidence")
        XCTAssertFalse((model.focusEvents?.checks ?? []).isEmpty, "focus detail should include checks")
        let snapshot = FocusDetailSnapshot(focusID: detailFocusID, item: model.focusDetailItem, events: model.focusEvents)
        XCTAssertFalse(snapshot.evidence.isEmpty)
        XCTAssertFalse(snapshot.jobs.isEmpty)
        XCTAssertEqual(snapshot.tabCounts[.evidence], snapshot.evidence.count)
        XCTAssertEqual(FocusFieldsCatalog.canonicalFieldCount, 60)
        print("LIVE_FOCUS first=\(first.id) detail=\(model.focusEvents?.title ?? "-") messages=\(model.focusEvents?.messages.count ?? 0) evidence=\(snapshot.evidence.count) jobs=\(snapshot.jobs.count)")

        let screenSize = CGSize(width: 1100, height: 800)
        _ = try renderScreen(
            NavigationStack { SessionsView() },
            model: model,
            commands: commands,
            name: "mac-sessions",
            directory: directory,
            size: screenSize
        )
        _ = try renderScreen(
            NavigationStack { FocusListView(selectedID: first.id, onSelect: { _ in }) },
            model: model,
            commands: commands,
            name: "mac-focus-list",
            directory: directory,
            size: screenSize
        )
        _ = try renderScreen(
            NavigationStack { SettingsView() },
            model: model,
            commands: commands,
            name: "mac-settings",
            directory: directory,
            size: screenSize
        )

        let root1280 = CGSize(width: 1280, height: 900)
        let root1440 = CGSize(width: 1440, height: 900)

        model.rememberFocusTab(.deliver, for: first.id)
        _ = try renderRoot(model: model, commands: commands, name: "mac-root-sessions", directory: directory, size: root1280)
        commands.select(.focus)
        _ = try renderRoot(model: model, commands: commands, name: "mac-root-focus", directory: directory, size: root1280)
        _ = try renderRoot(model: model, commands: commands, name: "mac-focus-workspace-deliver", directory: directory, size: root1280)
        _ = try renderRoot(
            model: model,
            commands: commands,
            name: "mac-focus-workspace-fields",
            directory: directory,
            size: root1280,
            overlayFields: snapshot
        )

        model.rememberFocusTab(.evidence, for: first.id)
        _ = try renderRoot(model: model, commands: commands, name: "mac-focus-workspace-evidence", directory: directory, size: root1280)
        model.rememberFocusTab(.talk, for: first.id)
        _ = try renderRoot(model: model, commands: commands, name: "mac-focus-workspace-talk", directory: directory, size: root1280)
        model.rememberFocusTab(.run, for: first.id)
        _ = try renderRoot(model: model, commands: commands, name: "mac-focus-workspace-run", directory: directory, size: root1280)

        model.rememberFocusTab(.deliver, for: first.id)
        _ = try renderRoot(model: model, commands: commands, name: "mac-focus-workspace-1440", directory: directory, size: root1440)
        _ = try renderRoot(
            model: model,
            commands: commands,
            name: "mac-focus-workspace-wide-1760",
            directory: directory,
            size: CGSize(width: 1760, height: 900)
        )

        model.setLanguagePreference("en-US")
        _ = try renderRoot(model: model, commands: commands, name: "mac-focus-workspace-en", directory: directory, size: root1280)
        _ = try renderRoot(model: model, commands: commands, name: "mac-focus-workspace-en-1440", directory: directory, size: root1440)
        model.rememberFocusTab(.run, for: first.id)
        _ = try renderRoot(model: model, commands: commands, name: "mac-focus-workspace-en-run", directory: directory, size: root1280)
        _ = try renderScreen(
            NavigationStack { SettingsView() },
            model: model,
            commands: commands,
            name: "mac-settings-en",
            directory: directory,
            size: screenSize
        )
        model.setLanguagePreference("zh-CN")

        model.setTheme(.dark)
        model.setPalette(.candy)
        model.rememberFocusTab(.deliver, for: first.id)
        _ = try renderRoot(model: model, commands: commands, name: "mac-root-dark", directory: directory, size: root1280)
        _ = try renderRoot(model: model, commands: commands, name: "mac-focus-workspace-dark", directory: directory, size: root1280)
        model.rememberFocusTab(.run, for: first.id)
        _ = try renderRoot(model: model, commands: commands, name: "mac-focus-workspace-dark-run", directory: directory, size: root1280)
        model.rememberFocusTab(.deliver, for: first.id)
        _ = try renderRoot(model: model, commands: commands, name: "mac-focus-workspace-dark-1440", directory: directory, size: root1440)
        model.setLanguagePreference("en-US")
        _ = try renderRoot(model: model, commands: commands, name: "mac-focus-workspace-dark-en", directory: directory, size: root1280)
        _ = try renderRoot(model: model, commands: commands, name: "mac-focus-workspace-dark-en-1440", directory: directory, size: root1440)
        model.setLanguagePreference("zh-CN")
        _ = try renderScreen(
            NavigationStack { SettingsView() },
            model: model,
            commands: commands,
            name: "mac-settings-dark",
            directory: directory,
            size: screenSize
        )
        _ = try renderScreen(
            NavigationStack { SessionsView() },
            model: model,
            commands: commands,
            name: "mac-sessions-dark",
            directory: directory,
            size: screenSize
        )
        model.setTheme(.light)
        model.setPalette(.candy)

        let paletteCommands = AppCommands()
        paletteCommands.select(.focus)
        paletteCommands.openPalette()
        _ = try render(
            RootView(bootstrapOnAppear: false)
                .environment(model)
                .environment(paletteCommands)
                .environment(\.ctrlPalette, model.effectivePalette)
                .environment(\.ctrlDark, model.effectiveAppearance.resolvedDark(systemDark: false))
                .frame(width: root1280.width, height: root1280.height),
            size: root1280,
            name: "mac-command-palette",
            directory: directory
        )

        await model.signOut()
        model.resetStoredPreferences()
        UserDefaults.standard.removeObject(forKey: "ctrl.apple.serverURL")
    }
    func testV6Snapshots() async throws {
        clearPreferences()
        defer { clearPreferences() }
        let env = ProcessInfo.processInfo.environment
        let serverURL = env["CTRL_DEMO_SERVER_URL"] ?? "http://127.0.0.1:7350"
        let token = env["CTRL_DEMO_TOKEN"] ?? "demo-loopback"
        let directory = snapshotDirectory()
        let model = AppModel()
        model.serverURLText = serverURL
        model.setTheme(.light)
        model.setPalette(.candy)
        model.setLanguagePreference("zh-CN")
        await model.unlock(token: token)
        let unlocked = await waitUntil(timeout: 20) {
            model.authState == .authenticated
                && model.settingsResponse != nil
                && model.onboarding != nil
                && model.agentDetail != nil
                && !model.focuses.isEmpty
                && model.sseState == .connected
        }
        XCTAssertTrue(unlocked, "unlock and activation should load data, state=\(model.authState), sse=\(model.sseState), focuses=\(model.focuses.count)")
        let commands = AppCommands()
        let size1280 = CGSize(width: 1280, height: 900)
        let size1440 = CGSize(width: 1440, height: 900)
        let size1024 = CGSize(width: 1024, height: 900)
        let doneID = "foc-9e2f7c11-done"
        model.rememberFocusTab(.deliver, for: doneID)
        await model.loadFocusDetail(id: doneID)
        let loaded = await waitUntil(timeout: 8) {
            model.focusDetailItem?.id == doneID && model.focusEvents != nil
        }
        XCTAssertTrue(loaded, "focus detail should load for \(doneID)")
        print("V6_SNAPSHOTS focuses=\(model.focuses.count) timeline=\(model.timelineItems.count)")

        // Shell + timeline
        commands.select(.sessions)
        _ = try renderRoot(model: model, commands: commands, name: "01-shell-home-zh-1280", directory: directory, size: size1280)
        _ = try renderRoot(model: model, commands: commands, name: "01-shell-home-zh-1440", directory: directory, size: size1440)
        _ = try renderRoot(model: model, commands: commands, name: "01-shell-home-zh-1024", directory: directory, size: size1024)

        // Focus list
        commands.select(.focus)
        _ = try renderRoot(model: model, commands: commands, name: "03-focus-list-zh-1280", directory: directory, size: size1280)

        // Focus detail tabs / states
        commands.openFocus(doneID)
        for (tab, key) in [(FocusDetailTab.deliver, "04-focus-detail-deliver-zh-1280"), (.evidence, "04-focus-detail-evidence-zh-1280"), (.talk, "04-focus-detail-talk-zh-1280"), (.run, "04-focus-detail-run-zh-1280")] {
            model.rememberFocusTab(tab, for: doneID)
            _ = try renderRoot(model: model, commands: commands, name: key, directory: directory, size: size1280)
        }
        model.rememberFocusTab(.deliver, for: doneID)
        _ = try renderRoot(model: model, commands: commands, name: "04-focus-detail-deliver-zh-1440", directory: directory, size: size1440)
        _ = try renderRoot(model: model, commands: commands, name: "04-focus-detail-deliver-zh-1024", directory: directory, size: size1024)
        let fieldsSnapshot = FocusDetailSnapshot(focusID: doneID, item: model.focusDetailItem, events: model.focusEvents)
        _ = try renderRoot(model: model, commands: commands, name: "04-focus-fields-zh-1280", directory: directory, size: size1280, overlayFields: fieldsSnapshot)
        for (id, name) in [
            ("foc-4b1c2a9e-wait", "04-focus-detail-wait-zh-1280"),
            ("foc-2d8a6f30-run", "04-focus-detail-running-zh-1280"),
            ("foc-6c3b9e52-open", "04-focus-detail-open-zh-1280"),
            ("foc-1e7c4a20-review", "04-focus-detail-review-zh-1280"),
            ("foc-8f5d2b47-drop", "04-focus-detail-drop-zh-1280")
        ] {
            await model.loadFocusDetail(id: id)
            _ = await waitUntil(timeout: 5) { model.focusDetailItem?.id == id }
            commands.openFocus(id)
            _ = try renderRoot(model: model, commands: commands, name: name, directory: directory, size: size1280)
        }

        // Settings
        commands.select(.settings)
        _ = try renderRoot(model: model, commands: commands, name: "06-settings-zh-1280", directory: directory, size: size1280)

        // Extra work pages
        for (section, name) in [
            (AppSection.roles, "07-roles-zh-1280"),
            (.machines, "07-machines-zh-1280"),
            (.capabilities, "07-capabilities-zh-1280"),
            (.triggers, "07-triggers-zh-1280"),
            (.memory, "07-memory-zh-1280"),
            (.observe, "07-observe-zh-1280")
        ] {
            commands.select(section)
            _ = try renderRoot(model: model, commands: commands, name: name, directory: directory, size: size1280, settle: 1.0)
        }

        // Preview panel overlay
        commands.openFocus(doneID)
        let preview = PreviewCoordinator()
        preview.configure(serverBaseURL: URL(string: serverURL), authorizationHeader: nil)
        preview.open("preview-demo.html")
        let palette = model.effectivePalette
        let dark = model.effectiveAppearance.resolvedDark(systemDark: false)
        let previewRoot = ZStack {
            RootView(bootstrapOnAppear: false)
            PreviewPanelHost().environment(preview)
        }
        .environment(model)
        .environment(commands)
        .environment(\.ctrlPalette, palette)
        .environment(\.ctrlDark, dark)
        .frame(width: size1280.width, height: size1280.height)
        _ = try render(previewRoot, size: size1280, name: "08-preview-panel-zh-1280", directory: directory, settle: 2.5)

        // Dark zh
        model.setTheme(.dark)
        commands.select(.sessions)
        _ = try renderRoot(model: model, commands: commands, name: "01-shell-home-dark-zh-1280", directory: directory, size: size1280)
        commands.select(.focus)
        _ = try renderRoot(model: model, commands: commands, name: "03-focus-list-dark-zh-1280", directory: directory, size: size1280)
        commands.openFocus(doneID)
        _ = try renderRoot(model: model, commands: commands, name: "04-focus-detail-deliver-dark-zh-1280", directory: directory, size: size1280)
        commands.select(.settings)
        _ = try renderRoot(model: model, commands: commands, name: "06-settings-dark-zh-1280", directory: directory, size: size1280)

        // Light en
        model.setTheme(.light)
        model.setLanguagePreference("en-US")
        commands.select(.sessions)
        _ = try renderRoot(model: model, commands: commands, name: "01-shell-home-en-1280", directory: directory, size: size1280)
        commands.select(.focus)
        _ = try renderRoot(model: model, commands: commands, name: "03-focus-list-en-1280", directory: directory, size: size1280)
        commands.openFocus(doneID)
        _ = try renderRoot(model: model, commands: commands, name: "04-focus-detail-deliver-en-1280", directory: directory, size: size1280)
        commands.select(.settings)
        _ = try renderRoot(model: model, commands: commands, name: "06-settings-en-1280", directory: directory, size: size1280)
        model.setLanguagePreference("zh-CN")

        await model.signOut()
        model.resetStoredPreferences()
        UserDefaults.standard.removeObject(forKey: "ctrl.apple.serverURL")
    }

    func testV7Snapshots() async throws {
        clearPreferences()
        defer { clearPreferences() }
        FocusTagTipCenter.shared.hide()
        let env = ProcessInfo.processInfo.environment
        let serverURL = env["CTRL_DEMO_SERVER_URL"] ?? "http://127.0.0.1:7350"
        let token = env["CTRL_DEMO_TOKEN"] ?? "demo-loopback"
        let directory = snapshotDirectory()
        let model = AppModel()
        model.serverURLText = serverURL
        model.setTheme(.light)
        model.setPalette(.candy)
        model.setLanguagePreference("zh-CN")
        await model.unlock(token: token)
        let unlocked = await waitUntil(timeout: 20) {
            model.authState == .authenticated
                && model.settingsResponse != nil
                && model.onboarding != nil
                && model.agentDetail != nil
                && !model.focuses.isEmpty
                && model.sseState == .connected
        }
        XCTAssertTrue(unlocked, "unlock should load v7 fixture state")
        let commands = AppCommands()
        let size1280 = CGSize(width: 1280, height: 900)

        let waitItem = model.focuses.first(where: { $0.id == "foc-4b1c2a9e-wait" })
        let stoppedItem = model.focuses.first(where: { $0.id == "foc-3a7c9d11-stop" })
        let budgetItem = model.focuses.first(where: { $0.id == "foc-5b8e2f44-budget" })
        let legacyStopItem = model.focuses.first(where: { $0.id == "foc-7c9a1e55-legacy" })
        let legacyBlockedItem = model.focuses.first(where: { $0.id == "foc-8d1b3c66-blocked" })
        XCTAssertNotNil(waitItem)
        XCTAssertNotNil(stoppedItem)
        XCTAssertNotNil(budgetItem)
        XCTAssertNotNil(legacyStopItem)
        XCTAssertNotNil(legacyBlockedItem)
        if let waitItem {
            XCTAssertTrue(FocusStatusRules.needsHuman(focus: waitItem))
            XCTAssertTrue(FocusStatusRules.asksUser(focus: waitItem))
            XCTAssertEqual(FocusStatusRules.statusLabel(focus: waitItem, language: .zhCN), "等你处理")
        }
        if let stoppedItem {
            XCTAssertFalse(FocusStatusRules.needsHuman(focus: stoppedItem))
            XCTAssertEqual(FocusStatusRules.statusLabel(focus: stoppedItem, language: .zhCN), "已停止 · 步数超限")
            XCTAssertEqual(FocusStatusRules.statusLabel(focus: stoppedItem, language: .enUS), "Stopped · step limit reached")
        }
        if let budgetItem {
            XCTAssertEqual(FocusStatusRules.statusLabel(focus: budgetItem, language: .zhCN), "已停止 · 预算耗尽")
            XCTAssertEqual(FocusStatusRules.statusLabel(focus: budgetItem, language: .enUS), "Stopped · budget exhausted")
        }
        if let legacyStopItem {
            XCTAssertEqual(FocusStatusRules.statusLabel(focus: legacyStopItem, language: .zhCN), "已停止 · 步数超限")
        }
        if let legacyBlockedItem {
            XCTAssertFalse(FocusStatusRules.needsHuman(focus: legacyBlockedItem))
            XCTAssertEqual(FocusStatusRules.statusLabel(focus: legacyBlockedItem, language: .zhCN), "已阻塞")
        }
        let pendingCount = model.focuses.filter { FocusStatusRules.needsHuman(focus: $0) }.count
        XCTAssertEqual(pendingCount, 1, "only real open question counts toward pending")
        print("V7_SNAPSHOT focuses=\(model.focuses.count) pending=\(pendingCount)")

        // Focus list with tag icons and tooltip
        commands.select(.focus)
        _ = try renderRoot(model: model, commands: commands, name: "v7-focus-list-tags-zh-1280", directory: directory, size: size1280)
        FocusTagTipCenter.shared.show(
            id: "v7-role-tip",
            title: "角色：CTRL 专家",
            desc: "负责执行此 Focus 的角色",
            anchor: CGRect(x: 115, y: 520, width: 100, height: 24),
            pinned: true
        )
        _ = try renderRoot(model: model, commands: commands, name: "v7-focus-list-tagtip-role-zh-1280", directory: directory, size: size1280)
        FocusTagTipCenter.shared.hide()

        // Stopped cards panel
        let stoppedCards = [stoppedItem, budgetItem, legacyStopItem, legacyBlockedItem].compactMap { $0 }
        let palette = model.effectivePalette
        let dark = model.effectiveAppearance.resolvedDark(systemDark: false)
        let cardsView = VStack(alignment: .leading, spacing: 12) {
            ForEach(stoppedCards, id: \.id) { item in
                FocusRow(focus: item)
            }
        }
        .padding(16)
        .frame(width: 440, height: 900, alignment: .top)
        .background(CtrlDesign.color("bg", palette: palette, dark: dark))
        .environment(model)
        .environment(commands)
        .environment(\.ctrlPalette, palette)
        .environment(\.ctrlDark, dark)
        .overlay {
            FocusTagTooltipOverlay(center: FocusTagTipCenter.shared)
                .environment(\.ctrlPalette, palette)
                .environment(\.ctrlDark, dark)
        }
        _ = try render(cardsView, size: CGSize(width: 440, height: 900), name: "v7-focus-list-stopped-cards-zh-1280", directory: directory)
        FocusTagTipCenter.shared.show(
            id: "v7-state-tip",
            title: "状态：已停止",
            desc: "此 Focus 的当前状态",
            anchor: CGRect(x: 280, y: 136, width: 100, height: 24),
            pinned: true
        )
        _ = try render(cardsView, size: CGSize(width: 440, height: 900), name: "v7-focus-list-stopped-tagtip-state-zh-1280", directory: directory)
        FocusTagTipCenter.shared.hide()

        // Details
        func renderDetail(_ id: String, _ name: String) async throws {
            await model.loadFocusDetail(id: id)
            _ = await waitUntil(timeout: 6) { model.focusDetailItem?.id == id }
            commands.openFocus(id)
            _ = try renderRoot(model: model, commands: commands, name: name, directory: directory, size: size1280)
        }
        try await renderDetail("foc-3a7c9d11-stop", "v7-focus-detail-stopped-step-zh-1280")
        try await renderDetail("foc-5b8e2f44-budget", "v7-focus-detail-stopped-budget-zh-1280")
        try await renderDetail("foc-8d1b3c66-blocked", "v7-focus-detail-blocked-zh-1280")
        try await renderDetail("foc-4b1c2a9e-wait", "v7-focus-detail-wait-zh-1280")
        try await renderDetail("foc-9e2f7c11-done", "v7-focus-detail-tags-done-zh-1280")

        // Dark + English samples
        model.setTheme(.dark)
        commands.select(.focus)
        _ = try renderRoot(model: model, commands: commands, name: "v7-focus-list-tags-dark-zh-1280", directory: directory, size: size1280)
        try await renderDetail("foc-3a7c9d11-stop", "v7-focus-detail-stopped-dark-zh-1280")
        model.setTheme(.light)
        model.setLanguagePreference("en-US")
        commands.select(.focus)
        _ = try renderRoot(model: model, commands: commands, name: "v7-focus-list-tags-en-1280", directory: directory, size: size1280)
        try await renderDetail("foc-3a7c9d11-stop", "v7-focus-detail-stopped-en-1280")
        model.setLanguagePreference("zh-CN")

        await model.signOut()
        model.resetStoredPreferences()
        UserDefaults.standard.removeObject(forKey: "ctrl.apple.serverURL")
    }

    func testV6BaselineSnapshots() async throws {
        clearPreferences()
        defer { clearPreferences() }
        let env = ProcessInfo.processInfo.environment
        let serverURL = env["CTRL_DEMO_SERVER_URL"] ?? "http://127.0.0.1:7350"
        let token = env["CTRL_DEMO_TOKEN"] ?? "demo-loopback"
        let directory = snapshotDirectory()
        let model = AppModel()
        model.serverURLText = serverURL
        model.setTheme(.light)
        model.setPalette(.candy)
        model.setLanguagePreference("zh-CN")
        await model.unlock(token: token)
        let unlocked = await waitUntil(timeout: 18) {
            model.authState == .authenticated
                && model.settingsResponse != nil
                && model.onboarding != nil
                && model.agentDetail != nil
                && !model.focuses.isEmpty
                && model.sseState == .connected
        }
        XCTAssertTrue(unlocked, "unlock and activation should load data, state=\(model.authState), sse=\(model.sseState), focuses=\(model.focuses.count)")
        let doneID = "foc-9e2f7c11-done"
        model.rememberFocusTab(.deliver, for: doneID)
        await model.loadFocusDetail(id: doneID)
        let loaded = await waitUntil(timeout: 8) {
            model.focusDetailItem?.id == doneID && model.focusEvents != nil
        }
        XCTAssertTrue(loaded, "focus detail should load for \(doneID)")
        print("V6_BASELINE focuses=\(model.focuses.count) timeline=\(model.timelineItems.count) detail=\(model.focusEvents?.title ?? "-") evidence=\(model.focusEvents?.evidence?.count ?? 0)")

        let commands = AppCommands()
        let size1280 = CGSize(width: 1280, height: 900)
        let size1440 = CGSize(width: 1440, height: 900)
        _ = try renderRoot(model: model, commands: commands, name: "baseline-mac-sessions-zh", directory: directory, size: size1280)
        commands.openFocus(doneID)
        _ = try renderRoot(model: model, commands: commands, name: "baseline-mac-focus-zh", directory: directory, size: size1280)
        _ = try renderRoot(model: model, commands: commands, name: "baseline-mac-focus-zh-1440", directory: directory, size: size1440)
        commands.select(.settings)
        _ = try renderRoot(model: model, commands: commands, name: "baseline-mac-settings-zh", directory: directory, size: size1280)
        _ = try renderScreen(NavigationStack { SettingsView() }, model: model, commands: commands, name: "baseline-mac-settings-view-zh", directory: directory, size: size1280)
        _ = try renderScreen(NavigationStack { SessionsView() }, model: model, commands: commands, name: "baseline-mac-sessions-view-zh", directory: directory, size: size1280)
        _ = try renderScreen(NavigationStack { FocusListView(selectedID: doneID, onSelect: { _ in }) }, model: model, commands: commands, name: "baseline-mac-focus-list-zh", directory: directory, size: size1280)
        let snapshot = FocusDetailSnapshot(focusID: doneID, item: model.focusDetailItem, events: model.focusEvents)
        _ = try renderRoot(model: model, commands: commands, name: "baseline-mac-fields-zh", directory: directory, size: size1280, overlayFields: snapshot)

        model.rememberFocusTab(.evidence, for: doneID)
        commands.openFocus(doneID)
        _ = try renderRoot(model: model, commands: commands, name: "baseline-mac-focus-evidence-zh", directory: directory, size: size1280)
        model.rememberFocusTab(.talk, for: doneID)
        _ = try renderRoot(model: model, commands: commands, name: "baseline-mac-focus-talk-zh", directory: directory, size: size1280)
        model.rememberFocusTab(.run, for: doneID)
        _ = try renderRoot(model: model, commands: commands, name: "baseline-mac-focus-run-zh", directory: directory, size: size1280)
        model.rememberFocusTab(.deliver, for: doneID)

        model.setTheme(.dark)
        _ = try renderRoot(model: model, commands: commands, name: "baseline-mac-focus-dark-zh", directory: directory, size: size1280)
        commands.select(.sessions)
        _ = try renderRoot(model: model, commands: commands, name: "baseline-mac-sessions-dark-zh", directory: directory, size: size1280)
        commands.select(.settings)
        _ = try renderRoot(model: model, commands: commands, name: "baseline-mac-settings-dark-zh", directory: directory, size: size1280)
        model.setTheme(.light)
        model.setLanguagePreference("en-US")
        commands.openFocus(doneID)
        _ = try renderRoot(model: model, commands: commands, name: "baseline-mac-focus-en", directory: directory, size: size1280)
        commands.select(.settings)
        _ = try renderRoot(model: model, commands: commands, name: "baseline-mac-settings-en", directory: directory, size: size1280)
        model.setLanguagePreference("zh-CN")

        await model.signOut()
        model.resetStoredPreferences()
        UserDefaults.standard.removeObject(forKey: "ctrl.apple.serverURL")
    }

}

import XCTest
import SwiftUI
import AppKit
@testable import CtrlApp
import CtrlKit

@MainActor
final class MacAppTests: XCTestCase {
    private let serverFallback = "http://127.0.0.1:7391"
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

    private func render<V: View>(_ view: V, size: CGSize, name: String, directory: URL) throws -> URL {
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
        RunLoop.current.run(until: Date().addingTimeInterval(0.5))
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
        overlayFields: FocusDetailSnapshot? = nil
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
        return try render(root, size: size, name: name, directory: directory)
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
        await model.loadFocusDetail(id: first.id)
        let loaded = await waitUntil(timeout: 6) {
            model.focusDetailItem?.id == first.id && model.focusEvents != nil
        }
        XCTAssertTrue(loaded, "focus detail should load for \(first.id)")
        XCTAssertNotNil(model.focusEvents?.deliverable, "focus detail should include deliverable")
        XCTAssertFalse((model.focusEvents?.evidence ?? []).isEmpty, "focus detail should include evidence")
        XCTAssertFalse((model.focusEvents?.checks ?? []).isEmpty, "focus detail should include checks")
        let snapshot = FocusDetailSnapshot(focusID: first.id, item: model.focusDetailItem, events: model.focusEvents)
        XCTAssertEqual(snapshot.evidence.count, 6)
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
}

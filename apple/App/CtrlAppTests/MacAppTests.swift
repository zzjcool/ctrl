import XCTest
import SwiftUI
import AppKit
@testable import CtrlApp
import CtrlKit

@MainActor
final class MacAppTests: XCTestCase {
    private let serverFallback = "http://127.0.0.1:7391"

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
        RunLoop.current.run(until: Date().addingTimeInterval(0.4))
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

    func testOfflineUnlockScreenSnapshot() throws {
        let directory = snapshotDirectory()
        let model = AppModel()
        model.serverURLText = demoServerURL()
        let view = NavigationStack {
            UnlockView()
        }
        .frame(width: 900, height: 700)
        _ = try render(themed(view, model: model).environment(model).environment(AppCommands()), size: CGSize(width: 900, height: 700), name: "mac-unlock", directory: directory)
    }

    func testLiveBackendDataAndSnapshots() async throws {
        guard let token = loadDemoToken() else {
            throw XCTSkip("demo token not available; run with isolated ctrl backend")
        }
        let serverURL = demoServerURL()
        let directory = snapshotDirectory()
        let model = AppModel()
        model.serverURLText = serverURL
        await model.unlock(token: token)
        let unlocked = await waitUntil(timeout: 12) {
            model.authState == .authenticated
                && model.settingsResponse != nil
                && model.onboarding != nil
                && model.agentDetail != nil
                && !model.focuses.isEmpty
                && model.sseState == .connected
        }
        XCTAssertTrue(unlocked, "unlock and activation should load data, state=\(model.authState), sse=\(model.sseState), focuses=\(model.focuses.count), error=\(model.authErrorMessage ?? model.sseLastError ?? "-")")
        XCTAssertNotNil(model.settingsResponse, "settings should load")
        XCTAssertNotNil(model.onboarding, "onboarding should load")
        XCTAssertNotNil(model.agentDetail, "agent detail should load")
        XCTAssertFalse(model.focuses.isEmpty, "focus list should not be empty")
        XCTAssertTrue(model.sseState == .connected, "SSE should connect, state=\(model.sseState), error=\(model.sseLastError ?? "-")")
        print("LIVE_STATE auth=\(model.authState) sse=\(model.sseState) focuses=\(model.focuses.count) timeline=\(model.timelineItems.count) events=\(model.agentEvents.count) settings=\(model.settingsResponse?.settings.count ?? 0) onboarding=\(model.onboarding != nil)")

        let commands = AppCommands()
        let palette = model.effectivePalette
        let dark = model.effectiveAppearance.resolvedDark(systemDark: false)
        let environmentModel = model

        let sessions = NavigationStack {
            SessionsView()
                .navigationTitle(model.localized("nav.sessions"))
        }
        .environment(environmentModel)
        .environment(commands)
        .environment(\.ctrlPalette, palette)
        .environment(\.ctrlDark, dark)
        .frame(width: 1100, height: 800)
        _ = try render(sessions, size: CGSize(width: 1100, height: 800), name: "mac-sessions", directory: directory)

        let focusList = NavigationStack {
            FocusListView()
                .navigationTitle(model.localized("nav.focus"))
        }
        .environment(environmentModel)
        .environment(commands)
        .environment(\.ctrlPalette, palette)
        .environment(\.ctrlDark, dark)
        .frame(width: 1100, height: 800)
        _ = try render(focusList, size: CGSize(width: 1100, height: 800), name: "mac-focus-list", directory: directory)

        if let first = model.focuses.first {
            await model.loadFocusDetail(id: first.id)
            let loaded = await waitUntil(timeout: 5) {
                model.focusDetailItem?.id == first.id
            }
            XCTAssertTrue(loaded, "focus detail should load for \(first.id)")
            let detail = NavigationStack {
                FocusDetailView(focusID: first.id)
            }
            .environment(environmentModel)
            .environment(commands)
            .environment(\.ctrlPalette, palette)
            .environment(\.ctrlDark, dark)
            .frame(width: 1100, height: 800)
            _ = try render(detail, size: CGSize(width: 1100, height: 800), name: "mac-focus-detail", directory: directory)
            print("LIVE_FOCUS first=\(first.id) detail=\(model.focusEvents?.title ?? model.focusDetailItem?.title ?? "-") messages=\(model.focusEvents?.messages.count ?? 0)")
        }

        let settings = NavigationStack {
            SettingsView()
                .navigationTitle(model.localized("nav.settings"))
        }
        .environment(environmentModel)
        .environment(commands)
        .environment(\.ctrlPalette, palette)
        .environment(\.ctrlDark, dark)
        .frame(width: 1100, height: 800)
        _ = try render(settings, size: CGSize(width: 1100, height: 800), name: "mac-settings", directory: directory)

        await model.bootstrap()
        XCTAssertTrue(model.authState == .authenticated, "bootstrap should restore the keychain token")
        try? await Task.sleep(nanoseconds: 600_000_000)
        let root = RootView()
            .environment(environmentModel)
            .environment(commands)
            .frame(width: 1180, height: 760)
        _ = try render(root, size: CGSize(width: 1180, height: 760), name: "mac-root-sessions", directory: directory)

        model.setTheme(.dark)
        model.setPalette(.forest)
        let darkPalette = model.effectivePalette
        let darkMode = model.effectiveAppearance.resolvedDark(systemDark: false)
        let darkRoot = RootView()
            .environment(environmentModel)
            .environment(commands)
            .frame(width: 1180, height: 760)
            .environment(\.ctrlPalette, darkPalette)
            .environment(\.ctrlDark, darkMode)
        _ = try render(darkRoot, size: CGSize(width: 1180, height: 760), name: "mac-root-dark", directory: directory)

        await model.signOut()
        UserDefaults.standard.removeObject(forKey: "ctrl.apple.serverURL")
    }
}

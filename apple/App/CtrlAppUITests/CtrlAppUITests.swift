import XCTest

@MainActor
final class CtrlAppUITests: XCTestCase {
    private let serverFallback = "http://127.0.0.1:7391"

    private func loadDemoToken() -> String? {
        let env = ProcessInfo.processInfo.environment
        if let token = env["CTRL_DEMO_TOKEN"]?.trimmingCharacters(in: .whitespacesAndNewlines), !token.isEmpty {
            return token
        }
        let candidates: [String] = [
            env["CTRL_DEMO_TOKEN_FILE"],
            "/tmp/ctrl-swiftui-demo/token"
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

    private func button(matching labels: [String], in app: XCUIApplication) -> XCUIElement {
        let predicate = NSPredicate(format: "label IN %@", labels)
        return app.buttons.matching(predicate).firstMatch
    }

    private func tapReliably(_ element: XCUIElement) {
        if element.isHittable {
            element.tap()
        } else {
            element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        }
    }

    private func attachScreenshot(_ name: String, app: XCUIApplication) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func dismissPasswordPromptIfNeeded(app: XCUIApplication) {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let labels = ["Not Now", "以后再说", "Never for This App", "此 App 永不保存"]
        let predicate = NSPredicate(format: "label IN %@", labels)
        for _ in 0..<3 {
            var tapped = false
            for target in [app, springboard] {
                let button = target.buttons.matching(predicate).firstMatch
                if button.exists && button.isHittable {
                    button.tap()
                    tapped = true
                    break
                }
                let sheetButton = target.sheets.buttons.matching(predicate).firstMatch
                if sheetButton.exists && sheetButton.isHittable {
                    sheetButton.tap()
                    tapped = true
                    break
                }
            }
            if !tapped { return }
            sleep(1)
        }
    }

    @discardableResult
    private func signOutIfAuthenticated(app: XCUIApplication) -> Bool {
        if app.secureTextFields.firstMatch.waitForExistence(timeout: 3) {
            return true
        }
        dismissPasswordPromptIfNeeded(app: app)
        let settingsTab = button(matching: ["设置", "Settings"], in: app)
        guard settingsTab.waitForExistence(timeout: 5) else { return false }
        tapReliably(settingsTab)
        sleep(1)
        let signOut = button(matching: ["退出登录", "Sign out"], in: app)
        for _ in 0..<8 { app.swipeDown() }
        for _ in 0..<12 where !signOut.isHittable {
            app.swipeUp()
        }
        guard signOut.exists else { return false }
        tapReliably(signOut)
        let confirm = app.sheets.buttons.matching(NSPredicate(format: "label IN %@", ["退出登录", "Sign out"])).firstMatch
        if confirm.waitForExistence(timeout: 3) {
            confirm.tap()
        } else {
            let alertConfirm = app.alerts.buttons.matching(NSPredicate(format: "label IN %@", ["退出登录", "Sign out"])).firstMatch
            if alertConfirm.exists { alertConfirm.tap() }
        }
        return app.secureTextFields.firstMatch.waitForExistence(timeout: 10)
    }

    private func focusRow(in app: XCUIApplication) -> XCUIElement {
        let predicate = NSPredicate(format: "identifier BEGINSWITH %@", "focus-row-")
        return app.descendants(matching: .any).matching(predicate).firstMatch
    }

    func testUnlockAndCoreScreens() throws {
        guard let token = loadDemoToken() else {
            throw XCTSkip("demo token not available; run with isolated ctrl backend")
        }
        let serverURL = demoServerURL()
        let app = XCUIApplication()
        app.launchArguments = ["-ctrl.apple.serverURL", serverURL]
        app.launch()

        let tokenField = app.secureTextFields.firstMatch
        if !tokenField.waitForExistence(timeout: 8) {
            XCTAssertTrue(signOutIfAuthenticated(app: app), "should reach unlock screen")
        }
        XCTAssertTrue(tokenField.waitForExistence(timeout: 20), "unlock screen should appear")
        attachScreenshot("ios-unlock", app: app)
        tokenField.tap()
        tokenField.typeText(token)
        let unlockButton = button(matching: ["解锁", "Unlock"], in: app)
        XCTAssertTrue(unlockButton.waitForExistence(timeout: 5), "unlock button should exist")
        unlockButton.tap()

        let sessionsTab = button(matching: ["会话", "Sessions"], in: app)
        XCTAssertTrue(sessionsTab.waitForExistence(timeout: 20), "sessions tab should appear after unlock")
        sleep(1)
        dismissPasswordPromptIfNeeded(app: app)
        sleep(1)
        attachScreenshot("ios-sessions", app: app)

        let focusTab = button(matching: ["焦点", "Focus"], in: app)
        XCTAssertTrue(focusTab.waitForExistence(timeout: 5), "focus tab should exist")
        dismissPasswordPromptIfNeeded(app: app)
        focusTab.tap()
        sleep(2)
        dismissPasswordPromptIfNeeded(app: app)
        attachScreenshot("ios-focus-list", app: app)

        let customSearch = app.textFields["focus-search-field"]
        let searchField = customSearch.waitForExistence(timeout: 5) ? customSearch : app.searchFields.firstMatch
        if searchField.waitForExistence(timeout: 5) {
            tapReliably(searchField)
            sleep(1)
            searchField.typeText("zzzz-no-match")
            sleep(1)
            attachScreenshot("ios-focus-search", app: app)
            let clearButton = app.buttons["focus-search-clear"]
            let fallbackClear = button(matching: ["Clear text", "清除文本", "清空搜索", "Clear search"], in: app)
            if clearButton.exists && clearButton.isHittable {
                clearButton.tap()
            } else if fallbackClear.exists && fallbackClear.isHittable {
                fallbackClear.tap()
            }
            sleep(1)
        }

        app.terminate()
        app.launch()
        XCTAssertTrue(sessionsTab.waitForExistence(timeout: 20), "relaunch should restore authenticated session")
        dismissPasswordPromptIfNeeded(app: app)
        focusTab.tap()
        sleep(2)

        let row = focusRow(in: app)
        if row.waitForExistence(timeout: 8) {
            tapReliably(row)
            sleep(2)
            attachScreenshot("ios-focus-detail", app: app)
            let stagesTab = button(matching: ["阶段", "Stages"], in: app)
            if stagesTab.waitForExistence(timeout: 3) {
                tapReliably(stagesTab)
                sleep(1)
                attachScreenshot("ios-focus-detail-stages", app: app)
            }
            let checksTab = button(matching: ["检查", "Checks"], in: app)
            if checksTab.exists && checksTab.isHittable {
                tapReliably(checksTab)
                sleep(1)
                attachScreenshot("ios-focus-detail-checks", app: app)
            }
            let deliveryTab = button(matching: ["交付", "Delivery"], in: app)
            if deliveryTab.exists && deliveryTab.isHittable {
                tapReliably(deliveryTab)
                sleep(1)
                attachScreenshot("ios-focus-detail-delivery", app: app)
            }
            let evidenceTab = button(matching: ["证据", "Evidence"], in: app)
            if evidenceTab.exists && evidenceTab.isHittable {
                tapReliably(evidenceTab)
                sleep(1)
                attachScreenshot("ios-focus-detail-evidence", app: app)
            }
            let backButton = app.navigationBars.buttons.element(boundBy: 0)
            if backButton.exists {
                backButton.tap()
            } else {
                app.swipeRight()
            }
            sleep(1)
        } else {
            let titleFallback = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@ OR label CONTAINS %@", "SwiftUI", "SSE")).firstMatch
            XCTAssertTrue(titleFallback.waitForExistence(timeout: 6), "focus row or title should exist")
            tapReliably(titleFallback)
            sleep(2)
            attachScreenshot("ios-focus-detail", app: app)
            let backButton = app.navigationBars.buttons.element(boundBy: 0)
            if backButton.exists { backButton.tap() }
            sleep(1)
        }

        let settingsTab = button(matching: ["设置", "Settings"], in: app)
        XCTAssertTrue(settingsTab.waitForExistence(timeout: 5), "settings tab should exist")
        tapReliably(settingsTab)
        sleep(1)
        attachScreenshot("ios-settings", app: app)

        let darkButton = button(matching: ["深色", "Dark"], in: app)
        for _ in 0..<10 where !(darkButton.exists && darkButton.isHittable) {
            app.swipeUp()
        }
        let lightButton = button(matching: ["浅色", "Light"], in: app)
        if darkButton.exists && darkButton.isHittable {
            attachScreenshot("ios-settings-appearance", app: app)
            darkButton.tap()
            sleep(1)
            attachScreenshot("ios-settings-dark", app: app)
            if focusTab.exists && focusTab.isHittable {
                focusTab.tap()
                sleep(1)
                attachScreenshot("ios-focus-list-dark", app: app)
                tapReliably(settingsTab)
                sleep(1)
            }
        } else {
            XCTFail("theme picker should be reachable")
        }
        for _ in 0..<6 where !(lightButton.exists && lightButton.isHittable) {
            app.swipeDown()
        }
        if lightButton.exists && lightButton.isHittable {
            lightButton.tap()
            sleep(1)
        }
        let englishButton = button(matching: ["英语", "English"], in: app)
        for _ in 0..<6 where !(englishButton.exists && englishButton.isHittable) {
            app.swipeUp()
        }
        if englishButton.exists && englishButton.isHittable {
            englishButton.tap()
            sleep(1)
            attachScreenshot("ios-settings-en", app: app)
            if focusTab.exists && focusTab.isHittable {
                focusTab.tap()
                sleep(2)
                attachScreenshot("ios-focus-list-en", app: app)
                tapReliably(settingsTab)
                sleep(1)
            }
        } else {
            XCTFail("language picker should be reachable")
        }

        if signOutIfAuthenticated(app: app) {
            attachScreenshot("ios-signed-out", app: app)
            XCTAssertTrue(app.secureTextFields.firstMatch.waitForExistence(timeout: 8), "sign out should return to unlock")
        }
    }

    func testChineseCoreScreens() throws {
        guard let token = loadDemoToken() else {
            throw XCTSkip("demo token not available; run with isolated ctrl backend")
        }
        let app = XCUIApplication()
        app.launchArguments = [
            "-ctrl.apple.serverURL", demoServerURL(),
            "-ctrl.apple.language", "zh-CN"
        ]
        app.launch()

        let tokenField = app.secureTextFields.firstMatch
        if !tokenField.waitForExistence(timeout: 8) {
            XCTAssertTrue(signOutIfAuthenticated(app: app), "should reach unlock screen")
        }
        XCTAssertTrue(tokenField.waitForExistence(timeout: 20), "unlock screen should appear")
        attachScreenshot("ios-unlock-zh", app: app)
        tokenField.tap()
        tokenField.typeText(token)
        let unlockButton = button(matching: ["解锁", "Unlock"], in: app)
        XCTAssertTrue(unlockButton.waitForExistence(timeout: 5), "unlock button should exist")
        unlockButton.tap()

        let sessionsTab = button(matching: ["会话", "Sessions"], in: app)
        XCTAssertTrue(sessionsTab.waitForExistence(timeout: 20), "sessions tab should appear")
        sleep(1)
        dismissPasswordPromptIfNeeded(app: app)
        sleep(1)
        attachScreenshot("ios-sessions-zh", app: app)

        let focusTab = button(matching: ["焦点", "Focus"], in: app)
        XCTAssertTrue(focusTab.waitForExistence(timeout: 5), "focus tab should exist")
        dismissPasswordPromptIfNeeded(app: app)
        focusTab.tap()
        sleep(2)
        dismissPasswordPromptIfNeeded(app: app)
        attachScreenshot("ios-focus-list-zh", app: app)

        let row = focusRow(in: app)
        if row.waitForExistence(timeout: 8) {
            tapReliably(row)
            sleep(2)
            attachScreenshot("ios-focus-detail-zh", app: app)
            let backButton = app.navigationBars.buttons.element(boundBy: 0)
            if backButton.exists {
                backButton.tap()
            } else {
                app.swipeRight()
            }
            sleep(1)
        }

        let settingsTab = button(matching: ["设置", "Settings"], in: app)
        XCTAssertTrue(settingsTab.waitForExistence(timeout: 5), "settings tab should exist")
        tapReliably(settingsTab)
        sleep(1)
        attachScreenshot("ios-settings-zh", app: app)

        XCTAssertTrue(signOutIfAuthenticated(app: app), "sign out should return to unlock")
    }
}

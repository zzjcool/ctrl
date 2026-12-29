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

    private func focusRow(in app: XCUIApplication, idContaining fragment: String? = nil) -> XCUIElement {
        if let fragment {
            let predicate = NSPredicate(format: "identifier CONTAINS %@", fragment)
            return app.descendants(matching: .any).matching(predicate).firstMatch
        }
        let predicate = NSPredicate(format: "identifier BEGINSWITH %@", "focus-row-")
        return app.descendants(matching: .any).matching(predicate).firstMatch
    }

    private func unlockIfNeeded(app: XCUIApplication, token: String, screenshotName: String? = nil) {
        let tokenField = app.secureTextFields.firstMatch
        if !tokenField.waitForExistence(timeout: 8) {
            XCTAssertTrue(signOutIfAuthenticated(app: app), "should reach unlock screen")
        }
        XCTAssertTrue(tokenField.waitForExistence(timeout: 20), "unlock screen should appear")
        if let screenshotName {
            attachScreenshot(screenshotName, app: app)
        }
        tokenField.tap()
        tokenField.typeText(token)
        let unlockButton = button(matching: ["解锁", "Unlock"], in: app)
        XCTAssertTrue(unlockButton.waitForExistence(timeout: 5), "unlock button should exist")
        unlockButton.tap()
        let sessionsTab = button(matching: ["会话", "Sessions"], in: app)
        let deadline = Date().addingTimeInterval(22)
        while Date() < deadline && !sessionsTab.exists {
            dismissPasswordPromptIfNeeded(app: app)
            usleep(400_000)
        }
        XCTAssertTrue(sessionsTab.waitForExistence(timeout: 5), "sessions tab should appear after unlock")
        sleep(1)
        dismissPasswordPromptIfNeeded(app: app)
        sleep(1)
    }

    private func dismissKeyboard(_ app: XCUIApplication) {
        for _ in 0..<3 {
            if !app.keyboards.firstMatch.exists { return }
            let searchKey = app.keyboards.buttons.matching(
                NSPredicate(format: "label IN %@", ["Search", "search", "搜索", "Return", "return", "Done", "done"])
            ).firstMatch
            if searchKey.exists && searchKey.isHittable {
                searchKey.tap()
            } else {
                app.swipeDown()
            }
            usleep(400_000)
        }
        if app.keyboards.firstMatch.exists {
            app.swipeDown()
            usleep(400_000)
        }
    }

    private func goToFocusTab(_ app: XCUIApplication) {
        let focusTab = button(matching: ["焦点", "Focus"], in: app)
        XCTAssertTrue(focusTab.waitForExistence(timeout: 5), "focus tab should exist")
        let focusSearch = app.textFields["focus-search-field"]
        for _ in 0..<3 {
            dismissPasswordPromptIfNeeded(app: app)
            if focusTab.isHittable {
                focusTab.tap()
            } else {
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.94)).tap()
            }
            sleep(2)
            dismissPasswordPromptIfNeeded(app: app)
            if focusSearch.exists || focusRow(in: app).exists {
                return
            }
        }
        XCTAssertTrue(focusSearch.waitForExistence(timeout: 5), "focus list should be visible after switching tab")
    }

    private func openDrawerDetail(_ app: XCUIApplication, fragment: String? = nil, screenshot: String? = nil) {
        let row = focusRow(in: app, idContaining: fragment)
        XCTAssertTrue(row.waitForExistence(timeout: 10), "focus row should exist")
        tapReliably(row)
        let title = app.staticTexts["focus-detail-title"]
        XCTAssertTrue(title.waitForExistence(timeout: 8), "drawer detail headline should appear")
        sleep(1)
        if let screenshot {
            attachScreenshot(screenshot, app: app)
        }
    }

    private func drawerTitle(in app: XCUIApplication) -> XCUIElement {
        app.staticTexts["focus-drawer-title"]
    }

    private func waitDrawerClosed(_ app: XCUIApplication) {
        let title = drawerTitle(in: app)
        let gone = title.waitForNonExistence(timeout: 6)
        XCTAssertTrue(gone, "drawer should close")
    }

    private func closeDrawerWithX(_ app: XCUIApplication) {
        let close = app.buttons["focus-drawer-close"]
        XCTAssertTrue(close.waitForExistence(timeout: 5), "drawer close button should exist")
        tapReliably(close)
        waitDrawerClosed(app)
    }

    private func closeDrawerWithScrim(_ app: XCUIApplication) {
        let scrim = app.descendants(matching: .any)["focus-drawer-scrim"]
        if scrim.exists && scrim.isHittable {
            scrim.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap()
        } else {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap()
        }
        waitDrawerClosed(app)
    }

    private func tapTab(_ app: XCUIApplication, id: String) {
        let tab = app.buttons[id]
        XCTAssertTrue(tab.waitForExistence(timeout: 5), "tab \(id) should exist")
        tapReliably(tab)
        sleep(1)
    }

    private func scrollDrawerUp(_ app: XCUIApplication) {
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.74))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.38))
        start.press(forDuration: 0.05, thenDragTo: end)
        usleep(350_000)
    }

    private func scrollDrawerDown(_ app: XCUIApplication) {
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.40))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.76))
        start.press(forDuration: 0.05, thenDragTo: end)
        usleep(350_000)
    }

    private func assertTabValue(_ app: XCUIApplication, id: String, expected: String) {
        let tab = app.buttons[id]
        XCTAssertTrue(tab.waitForExistence(timeout: 5), "tab \(id) should exist")
        XCTAssertEqual(tab.value as? String, expected, "tab \(id) count should be \(expected)")
    }

    private func openAllFieldsAndVerify(_ app: XCUIApplication, prefix: String) {
        let fieldsButton = app.buttons["focus-detail-all-fields"]
        XCTAssertTrue(fieldsButton.waitForExistence(timeout: 5), "all fields button should exist")
        tapReliably(fieldsButton)
        let search = app.textFields["focus-fields-search"]
        XCTAssertTrue(search.waitForExistence(timeout: 6), "fields drawer should open")
        sleep(1)
        attachScreenshot("\(prefix)-fields", app: app)
        let title = app.staticTexts["focus-fields-title"]
        if title.exists {
            XCTAssertTrue(title.label.contains("全部字段") || title.label.lowercased().contains("all fields"), "fields title should be localized, got \(title.label)")
        }
        let count = app.staticTexts["focus-fields-count"]
        if count.exists {
            XCTAssertTrue(count.label.contains("60 / 60") || count.label.contains("60/60"), "fields count should be 60/60, got \(count.label)")
        }
        search.tap()
        search.typeText("job-1")
        sleep(1)
        attachScreenshot("\(prefix)-fields-filter", app: app)
        let close = app.buttons["focus-fields-close"]
        XCTAssertTrue(close.waitForExistence(timeout: 5), "fields close should exist")
        tapReliably(close)
        XCTAssertTrue(search.waitForNonExistence(timeout: 5), "fields drawer should close")
        XCTAssertTrue(app.staticTexts["focus-drawer-title"].exists, "focus drawer should remain after fields closes")
    }

    func testFocusDrawerFlow() throws {
        guard let token = loadDemoToken() else {
            throw XCTSkip("demo token not available; run with isolated ctrl backend")
        }
        let app = XCUIApplication()
        app.launchArguments = [
            "-ctrl.apple.serverURL", demoServerURL(),
            "-ctrl.apple.language", "zh-CN"
        ]
        app.launch()
        unlockIfNeeded(app: app, token: token)

        goToFocusTab(app)
        let focusTab = button(matching: ["焦点", "Focus"], in: app)
        attachScreenshot("ios-focus-list-zh", app: app)

        openDrawerDetail(app, screenshot: "ios-focus-drawer-deliver-zh")
        let title = app.staticTexts["focus-detail-title"]
        XCTAssertTrue(title.label.contains("SwiftUI"), "first focus title should be loaded, got \(title.label)")
        XCTAssertFalse(drawerTitle(in: app).label.isEmpty, "drawer header title should exist")
        XCTAssertTrue(drawerTitle(in: app).label.contains("Focus 详情"), "zh detail drawer title should be Focus 详情, got \(drawerTitle(in: app).label)")
        XCTAssertTrue(app.buttons["focus-detail-primary"].exists, "primary action should exist")
        XCTAssertTrue(app.buttons["focus-detail-copy-id"].exists, "copy id button should exist")
        XCTAssertFalse(app.buttons["focus-topbar-chat"].exists, "drawer hides desktop chat shortcut")
        let drawer = app.descendants(matching: .any)["focus-drawer"]
        XCTAssertTrue(drawer.waitForExistence(timeout: 5), "drawer container should exist")
        let windowFrame = app.windows.firstMatch.frame
        XCTAssertEqual(drawer.frame.width, windowFrame.width, accuracy: 1.5, "drawer should span full width")
        XCTAssertEqual(drawer.frame.height, min(windowFrame.height * 0.8, 680), accuracy: 1.5, "drawer height should be min(0.8H, 680)")
        let closeButton = app.buttons["focus-drawer-close"]
        let backButton = app.buttons["focus-drawer-back"]
        XCTAssertGreaterThanOrEqual(closeButton.frame.width, 44, "close touch target should be at least 44pt")
        XCTAssertGreaterThanOrEqual(closeButton.frame.height, 44, "close touch target should be at least 44pt")
        XCTAssertGreaterThanOrEqual(backButton.frame.width, 44, "back touch target should be at least 44pt")
        XCTAssertGreaterThanOrEqual(backButton.frame.height, 44, "back touch target should be at least 44pt")

        let deliverTab = app.buttons["focus-tab-deliver"]
        XCTAssertTrue(deliverTab.waitForExistence(timeout: 5), "deliver tab should exist")
        XCTAssertTrue(deliverTab.isSelected, "deliver tab should be selected by default")
        assertTabValue(app, id: "focus-tab-evidence", expected: "6")
        assertTabValue(app, id: "focus-tab-talk", expected: "5")
        assertTabValue(app, id: "focus-tab-run", expected: "3")
        XCTAssertTrue(app.descendants(matching: .any)["focus-deliverable-card"].waitForExistence(timeout: 5), "deliverable card should show on deliver tab")

        tapTab(app, id: "focus-tab-evidence")
        XCTAssertTrue(app.buttons["focus-tab-evidence"].isSelected, "evidence tab selected")
        attachScreenshot("ios-focus-drawer-evidence-zh", app: app)
        let more = app.buttons["focus-evidence-more"]
        if more.exists && more.isHittable {
            tapReliably(more)
            sleep(1)
            attachScreenshot("ios-focus-drawer-evidence-all-zh", app: app)
        }

        tapTab(app, id: "focus-tab-talk")
        XCTAssertTrue(app.buttons["focus-tab-talk"].isSelected, "talk tab selected")
        attachScreenshot("ios-focus-drawer-talk-zh", app: app)

        tapTab(app, id: "focus-tab-run")
        XCTAssertTrue(app.buttons["focus-tab-run"].isSelected, "run tab selected")
        attachScreenshot("ios-focus-drawer-run-zh", app: app)
        let telemetry = app.descendants(matching: .any)["focus-telemetry-panel"]
        for _ in 0..<10 where !(telemetry.exists && telemetry.isHittable) {
            scrollDrawerUp(app)
        }
        sleep(1)
        XCTAssertTrue(telemetry.waitForExistence(timeout: 5), "telemetry panel should exist on run tab")
        attachScreenshot("ios-focus-drawer-run-lower-zh", app: app)
        for _ in 0..<4 {
            scrollDrawerDown(app)
        }
        sleep(1)

        openAllFieldsAndVerify(app, prefix: "ios-focus-drawer")

        let back = app.buttons["focus-drawer-back"]
        XCTAssertTrue(back.waitForExistence(timeout: 5), "drawer back should exist")
        tapReliably(back)
        sleep(1)
        XCTAssertTrue(drawerTitle(in: app).label.contains("Focus 列表"), "drawer should show list title, got \(drawerTitle(in: app).label)")
        attachScreenshot("ios-focus-drawer-list-zh", app: app)

        let droppedRow = focusRow(in: app, idContaining: "foc-demo-dropped-0006")
        for _ in 0..<6 where !(droppedRow.exists && droppedRow.isHittable) {
            scrollDrawerUp(app)
        }
        XCTAssertTrue(droppedRow.waitForExistence(timeout: 5), "dropped row should exist in drawer list")
        XCTAssertTrue(droppedRow.isHittable, "dropped row should be reachable after scrolling")
        attachScreenshot("ios-focus-drawer-list-scrolled-zh", app: app)
        tapReliably(droppedRow)
        XCTAssertTrue(title.waitForExistence(timeout: 8), "second detail should load inside drawer")
        sleep(1)
        XCTAssertTrue(drawerTitle(in: app).label.contains("Focus 详情"), "drawer header should switch to detail")
        tapReliably(app.buttons["focus-drawer-back"])
        sleep(1)
        XCTAssertTrue(drawerTitle(in: app).label.contains("Focus 列表"), "drawer should return to list")
        XCTAssertTrue(droppedRow.waitForExistence(timeout: 5), "scrolled row should still exist")
        XCTAssertTrue(droppedRow.isHittable, "drawer list scroll position should be preserved after back")
        attachScreenshot("ios-focus-drawer-list-restored-zh", app: app)

        closeDrawerWithScrim(app)
        XCTAssertTrue(focusTab.waitForExistence(timeout: 5), "focus tab should still exist after scrim close")
        XCTAssertTrue(focusRow(in: app, idContaining: "foc-demo-blocked-0001").waitForExistence(timeout: 5), "underlying list should remain after scrim close")
        attachScreenshot("ios-focus-list-after-scrim-zh", app: app)

        openDrawerDetail(app)
        let firstTitle = app.staticTexts["focus-detail-title"]
        XCTAssertTrue(firstTitle.waitForExistence(timeout: 5), "detail reopened")
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.23))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.68))
        start.press(forDuration: 0.08, thenDragTo: end)
        waitDrawerClosed(app)
        XCTAssertTrue(focusRow(in: app).waitForExistence(timeout: 5), "underlying list remains after swipe dismiss")

        openDrawerDetail(app)
        tapTab(app, id: "focus-tab-run")
        XCTAssertTrue(app.buttons["focus-tab-run"].isSelected, "run tab selected before close")
        closeDrawerWithX(app)
        openDrawerDetail(app)
        XCTAssertTrue(app.buttons["focus-tab-run"].isSelected, "run tab should be remembered per focus after reopen")
        assertTabValue(app, id: "focus-tab-evidence", expected: "6")
        tapTab(app, id: "focus-tab-deliver")
        XCTAssertTrue(app.buttons["focus-tab-deliver"].isSelected, "deliver tab selectable again")
        closeDrawerWithX(app)
        XCTAssertTrue(focusRow(in: app).waitForExistence(timeout: 5), "focus list still visible after closing drawer")
        attachScreenshot("ios-focus-list-returned-zh", app: app)

        XCTAssertTrue(signOutIfAuthenticated(app: app), "sign out should return to unlock")
    }

    func testUnlockAndCoreScreens() throws {
        guard let token = loadDemoToken() else {
            throw XCTSkip("demo token not available; run with isolated ctrl backend")
        }
        let serverURL = demoServerURL()
        let app = XCUIApplication()
        app.launchArguments = ["-ctrl.apple.serverURL", serverURL]
        app.launch()

        unlockIfNeeded(app: app, token: token, screenshotName: "ios-unlock")
        attachScreenshot("ios-sessions", app: app)

        goToFocusTab(app)
        XCTAssertTrue(focusRow(in: app).waitForExistence(timeout: 8), "focus rows should load")
        attachScreenshot("ios-focus-list", app: app)

        let customSearch = app.textFields["focus-search-field"]
        let searchField = customSearch.waitForExistence(timeout: 5) ? customSearch : app.searchFields.firstMatch
        XCTAssertTrue(searchField.waitForExistence(timeout: 5), "search field should exist")
        for _ in 0..<4 {
            dismissPasswordPromptIfNeeded(app: app)
            tapReliably(searchField)
            if app.keyboards.firstMatch.waitForExistence(timeout: 2) {
                break
            }
            sleep(1)
        }
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 2), "search keyboard should appear")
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
        dismissKeyboard(app)
        XCTAssertFalse(app.keyboards.firstMatch.exists, "keyboard should dismiss before opening drawer")

        openDrawerDetail(app, screenshot: "ios-focus-drawer")
        tapTab(app, id: "focus-tab-run")
        attachScreenshot("ios-focus-drawer-run", app: app)
        closeDrawerWithX(app)
        XCTAssertTrue(focusRow(in: app).waitForExistence(timeout: 5), "list restored after closing drawer")

        let focusTab = button(matching: ["焦点", "Focus"], in: app)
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
        XCTAssertTrue(darkButton.exists && darkButton.isHittable, "theme picker should be reachable")
        attachScreenshot("ios-settings-appearance", app: app)
        darkButton.tap()
        sleep(1)
        attachScreenshot("ios-settings-dark", app: app)

        if focusTab.exists {
            goToFocusTab(app)
            attachScreenshot("ios-focus-list-dark", app: app)
            openDrawerDetail(app)
            tapTab(app, id: "focus-tab-deliver")
            attachScreenshot("ios-focus-drawer-dark", app: app)
            tapTab(app, id: "focus-tab-evidence")
            attachScreenshot("ios-focus-drawer-dark-evidence", app: app)
            tapTab(app, id: "focus-tab-run")
            attachScreenshot("ios-focus-drawer-dark-run", app: app)
            openAllFieldsAndVerify(app, prefix: "ios-focus-drawer-dark")
            closeDrawerWithX(app)
            tapReliably(settingsTab)
            sleep(1)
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
        XCTAssertTrue(englishButton.exists && englishButton.isHittable, "language picker should be reachable")
        englishButton.tap()
        sleep(1)
        attachScreenshot("ios-settings-en", app: app)

        if focusTab.exists {
            goToFocusTab(app)
            attachScreenshot("ios-focus-list-en", app: app)
            openDrawerDetail(app)
            tapTab(app, id: "focus-tab-deliver")
            attachScreenshot("ios-focus-drawer-en", app: app)
            tapTab(app, id: "focus-tab-run")
            attachScreenshot("ios-focus-drawer-en-run", app: app)
            tapReliably(app.buttons["focus-detail-all-fields"])
            let fieldsSearch = app.textFields["focus-fields-search"]
            XCTAssertTrue(fieldsSearch.waitForExistence(timeout: 6), "fields drawer should open in English")
            attachScreenshot("ios-focus-drawer-en-fields", app: app)
            tapReliably(app.buttons["focus-fields-close"])
            sleep(1)
            closeDrawerWithX(app)
            tapReliably(settingsTab)
            sleep(1)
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

        unlockIfNeeded(app: app, token: token, screenshotName: "ios-unlock-zh")
        attachScreenshot("ios-sessions-zh", app: app)

        goToFocusTab(app)
        attachScreenshot("ios-focus-list-zh", app: app)

        openDrawerDetail(app, screenshot: "ios-focus-drawer-deliver-zh")
        tapTab(app, id: "focus-tab-evidence")
        attachScreenshot("ios-focus-drawer-evidence-zh", app: app)
        tapTab(app, id: "focus-tab-talk")
        attachScreenshot("ios-focus-drawer-talk-zh", app: app)
        closeDrawerWithX(app)

        let settingsTab = button(matching: ["设置", "Settings"], in: app)
        XCTAssertTrue(settingsTab.waitForExistence(timeout: 5), "settings tab should exist")
        tapReliably(settingsTab)
        sleep(1)
        attachScreenshot("ios-settings-zh", app: app)

        let darkButton = button(matching: ["深色", "Dark"], in: app)
        for _ in 0..<10 where !(darkButton.exists && darkButton.isHittable) {
            app.swipeUp()
        }
        if darkButton.exists && darkButton.isHittable {
            darkButton.tap()
            sleep(1)
            let focusTab = button(matching: ["焦点", "Focus"], in: app)
            if focusTab.exists {
                goToFocusTab(app)
                attachScreenshot("ios-focus-list-dark-zh", app: app)
                openDrawerDetail(app, screenshot: "ios-focus-drawer-dark-zh")
                tapTab(app, id: "focus-tab-run")
                attachScreenshot("ios-focus-drawer-dark-run-zh", app: app)
                closeDrawerWithX(app)
            }
        }

        XCTAssertTrue(signOutIfAuthenticated(app: app), "sign out should return to unlock")
    }
}

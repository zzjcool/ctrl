import XCTest

@MainActor
final class CtrlAppUITests: XCTestCase {
    private let serverFallback = "http://127.0.0.1:7350"
    private let doneFocusID = "foc-9e2f7c11-done"
    private let waitFocusID = "foc-4b1c2a9e-wait"
    private let stoppedFocusID = "foc-3a7c9d11-stop"

    // MARK: - Launch / demo helpers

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

    private func launchApp(language: String = "zh-CN", theme: String? = "light") -> XCUIApplication {
        let app = XCUIApplication()
        var args = ["-ctrl.apple.serverURL", demoServerURL()]
        if let theme {
            args += ["-ctrl.apple.theme", theme]
        }
        args += ["-ctrl.apple.language", language]
        app.launchArguments = args
        app.launch()
        return app
    }

    private func button(matching labels: [String], in app: XCUIApplication) -> XCUIElement {
        let predicate = NSPredicate(format: "label IN %@", labels)
        return app.buttons.matching(predicate).firstMatch
    }

    private func identified(_ app: XCUIApplication, _ identifier: String) -> XCUIElement {
        app.descendants(matching: .any)[identifier]
    }

    private func tapReliably(_ element: XCUIElement) {
        if element.isHittable {
            element.tap()
        } else {
            element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        }
    }

    @discardableResult
    private func waitFor(timeout: TimeInterval = 5, _ condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return true }
            usleep(150_000)
        }
        return condition()
    }

    private func attachScreenshot(_ name: String, app: XCUIApplication) {
        usleep(250_000)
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

    // MARK: - Timeline / nav / sheet helpers

    private func assertTimelineVisible(_ app: XCUIApplication) {
        XCTAssertTrue(app.textFields["ctrl-composer-input"].waitForExistence(timeout: 8), "timeline composer should be visible")
        XCTAssertTrue(app.buttons["ctrl-nav-toggle"].waitForExistence(timeout: 5), "nav toggle should be visible")
    }

    private func assertTimelineShell(_ app: XCUIApplication, language: String = "zh-CN") {
        assertTimelineVisible(app)
        XCTAssertFalse(app.tabBars.firstMatch.exists, "mobile shell should not use TabView")
        let dayLabels = language == "en-US"
            ? ["Today", "Yesterday", "12-29", "2026-12-29"]
            : ["今天", "昨天", "12-29", "2026-12-29"]
        let day = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label IN %@", dayLabels))
            .firstMatch
        let seeded = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS %@", "Focus"))
            .firstMatch
        XCTAssertTrue(waitFor(timeout: 12) { day.exists || seeded.exists }, "timeline content should be loaded")
    }

    private func openNavSheet(_ app: XCUIApplication) {
        let toggle = app.buttons["ctrl-nav-toggle"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 8), "nav toggle should exist")
        tapReliably(toggle)
        XCTAssertTrue(identified(app, "nav-sheet").waitForExistence(timeout: 5), "nav sheet should open")
    }

    private func closeNavSheet(_ app: XCUIApplication) {
        let close = app.buttons["nav-sheet-close"]
        XCTAssertTrue(close.waitForExistence(timeout: 5), "nav sheet close should exist")
        tapReliably(close)
        XCTAssertTrue(identified(app, "nav-sheet").waitForNonExistence(timeout: 5), "nav sheet should close")
    }

    private func selectNavSection(_ app: XCUIApplication, id: String) {
        openNavSheet(app)
        let row = identified(app, "sidebar-\(id)")
        XCTAssertTrue(row.waitForExistence(timeout: 5), "nav row sidebar-\(id) should exist")
        tapReliably(row)
        XCTAssertTrue(identified(app, "nav-sheet").waitForNonExistence(timeout: 6), "nav sheet should close after selecting \(id)")
    }

    private func scrollSheetUp(_ app: XCUIApplication, distance: CGFloat = 0.30) {
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.985, dy: 0.78))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.985, dy: 0.78 - distance))
        start.press(forDuration: 0.04, thenDragTo: end)
        usleep(300_000)
    }

    private func scrollSheetDown(_ app: XCUIApplication, distance: CGFloat = 0.30) {
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.985, dy: 0.78 - distance))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.985, dy: 0.78))
        start.press(forDuration: 0.04, thenDragTo: end)
        usleep(300_000)
    }

    @discardableResult
    private func bringIntoView(_ element: XCUIElement, in app: XCUIApplication, maxScrolls: Int = 18) -> Bool {
        let windowHeight = app.windows.firstMatch.frame.height
        for _ in 0..<maxScrolls {
            if element.exists && element.isHittable { return true }
            if element.exists && element.frame.height > 0 && element.frame.midY < windowHeight * 0.29 {
                scrollSheetDown(app)
            } else {
                scrollSheetUp(app)
            }
        }
        return element.exists && element.isHittable
    }

    private func dismissKeyboard(_ app: XCUIApplication) {
        guard app.keyboards.firstMatch.exists else { return }
        let labels = ["Search", "search", "搜索", "Return", "return", "Done", "done", "Go", "go"]
        let predicate = NSPredicate(format: "label IN %@", labels)
        for _ in 0..<2 {
            if !app.keyboards.firstMatch.exists { return }
            let key = app.keyboards.buttons.matching(predicate).firstMatch
            if key.exists && key.isHittable {
                key.tap()
                usleep(300_000)
                if !app.keyboards.firstMatch.exists { return }
            } else {
                break
            }
        }
        guard app.keyboards.firstMatch.exists else { return }
        // Scroll so .scrollDismissesKeyboard(.interactively) resigns focus without
        // tapping rows or the sheet header. Stay clear of the keyboard area.
        let hasSheet = identified(app, "focus-drawer").exists
            || identified(app, "nav-sheet").exists
            || identified(app, "focus-fields-panel").exists
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.985, dy: hasSheet ? 0.50 : 0.25))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.985, dy: hasSheet ? 0.30 : 0.45))
        start.press(forDuration: 0.04, thenDragTo: end)
        usleep(350_000)
    }

    private func focusRow(in app: XCUIApplication, idContaining fragment: String? = nil) -> XCUIElement {
        if let fragment {
            let predicate = NSPredicate(format: "identifier CONTAINS %@", fragment)
            return app.descendants(matching: .any).matching(predicate).firstMatch
        }
        let predicate = NSPredicate(format: "identifier BEGINSWITH %@", "focus-row-")
        return app.descendants(matching: .any).matching(predicate).firstMatch
    }

    private func openFocusList(_ app: XCUIApplication) {
        selectNavSection(app, id: "focus")
        XCTAssertTrue(identified(app, "focus-drawer").waitForExistence(timeout: 6), "focus drawer should appear")
        XCTAssertTrue(app.textFields["focus-search-field"].waitForExistence(timeout: 8), "focus search field should exist")
        XCTAssertTrue(waitFor(timeout: 12) { self.focusRow(in: app).exists }, "focus rows should load")
    }

    private func openFocusDetail(_ app: XCUIApplication, id: String) {
        let row = identified(app, "focus-row-\(id)")
        if !row.waitForExistence(timeout: 5) {
            // The done section is collapsed by default; expand it if the target lives there.
            let doneToggle = app.buttons["focus-done-toggle"]
            if doneToggle.exists || bringIntoView(doneToggle, in: app) {
                if doneToggle.isHittable { tapReliably(doneToggle) }
            }
        }
        XCTAssertTrue(row.waitForExistence(timeout: 10), "focus row \(id) should exist")
        XCTAssertTrue(bringIntoView(row, in: app), "focus row \(id) should become hittable")
        row.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.14)).tap()
        let title = app.staticTexts["focus-detail-title"]
        XCTAssertTrue(title.waitForExistence(timeout: 10), "focus detail should load for \(id)")
        XCTAssertTrue(app.staticTexts["focus-drawer-title"].waitForExistence(timeout: 5), "detail drawer header should exist")
    }

    private func tapFocusTab(_ app: XCUIApplication, id: String) {
        let tab = app.buttons[id]
        XCTAssertTrue(tab.waitForExistence(timeout: 5), "tab \(id) should exist")
        if !tab.isHittable {
            _ = bringIntoView(tab, in: app)
        }
        tapReliably(tab)
        XCTAssertTrue(waitFor(timeout: 3) { tab.isSelected }, "tab \(id) should be selected")
        usleep(250_000)
    }

    private func waitForDrawerClosed(_ app: XCUIApplication) {
        XCTAssertTrue(identified(app, "focus-drawer").waitForNonExistence(timeout: 6), "drawer should close")
    }

    private func closeWorkSheet(_ app: XCUIApplication) {
        let close = app.buttons["focus-drawer-close"]
        XCTAssertTrue(close.waitForExistence(timeout: 5), "work sheet close should exist")
        tapReliably(close)
        waitForDrawerClosed(app)
    }

    // MARK: - Auth helpers

    private func confirmSignOutIfNeeded(_ app: XCUIApplication) -> Bool {
        let labels = ["退出登录", "Sign out"]
        let predicate = NSPredicate(format: "label IN %@", labels)
        let deadline = Date().addingTimeInterval(5)
        while Date() < deadline {
            for container in [app.sheets.firstMatch, app.alerts.firstMatch] where container.exists {
                let candidate = container.buttons.matching(predicate).firstMatch
                if candidate.exists && candidate.isHittable {
                    tapReliably(candidate)
                    return true
                }
            }
            let candidates = app.buttons.matching(predicate).allElementsBoundByIndex
            if let candidate = candidates.first(where: { $0.isHittable && $0.identifier != "settings-sign-out" }) {
                tapReliably(candidate)
                return true
            }
            usleep(150_000)
        }
        return false
    }

    @discardableResult
    private func signOutIfAuthenticated(app: XCUIApplication) -> Bool {
        if app.secureTextFields.firstMatch.waitForExistence(timeout: 1) {
            return true
        }
        dismissPasswordPromptIfNeeded(app: app)

        // Make sure no overlay is covering the timeline toggle.
        let navToggle = app.buttons["ctrl-nav-toggle"]
        if !navToggle.exists || !navToggle.isHittable {
            let navClose = app.buttons["nav-sheet-close"]
            if navClose.exists && navClose.isHittable {
                tapReliably(navClose)
                _ = identified(app, "nav-sheet").waitForNonExistence(timeout: 4)
            }
            let workClose = app.buttons["focus-drawer-close"]
            if workClose.exists && workClose.isHittable {
                tapReliably(workClose)
                _ = identified(app, "focus-drawer").waitForNonExistence(timeout: 4)
            }
            let previewClose = app.buttons["preview-close"]
            if previewClose.exists && previewClose.isHittable {
                tapReliably(previewClose)
                _ = identified(app, "preview-panel").waitForNonExistence(timeout: 4)
            }
        }

        guard navToggle.waitForExistence(timeout: 6) else { return false }
        tapReliably(navToggle)
        guard identified(app, "nav-sheet").waitForExistence(timeout: 5) else { return false }
        let settingsRow = identified(app, "sidebar-settings")
        guard settingsRow.waitForExistence(timeout: 5) else { return false }
        tapReliably(settingsRow)
        guard app.textFields["settings-search-field"].waitForExistence(timeout: 8) else { return false }

        let signOut = app.buttons["settings-sign-out"]
        for _ in 0..<18 where !(signOut.exists && signOut.isHittable) {
            scrollSheetUp(app)
        }
        if !(signOut.exists && signOut.isHittable) {
            _ = bringIntoView(signOut, in: app)
        }
        guard signOut.exists && signOut.isHittable else { return false }
        tapReliably(signOut)
        guard confirmSignOutIfNeeded(app) else { return false }
        let unlocked = app.secureTextFields.firstMatch.waitForExistence(timeout: 12)
        if unlocked {
            dismissPasswordPromptIfNeeded(app: app)
        }
        return unlocked
    }

    private func unlockIfNeeded(app: XCUIApplication, token: String, screenshotName: String? = nil) {
        let tokenField = app.secureTextFields.firstMatch
        let composer = app.textFields["ctrl-composer-input"]
        let navToggle = app.buttons["ctrl-nav-toggle"]

        if tokenField.waitForExistence(timeout: 2) {
            // Unlock screen is already showing.
        } else if composer.exists || navToggle.exists {
            dismissPasswordPromptIfNeeded(app: app)
            return
        } else {
            let deadline = Date().addingTimeInterval(8)
            while Date() < deadline {
                dismissPasswordPromptIfNeeded(app: app)
                if tokenField.exists || composer.exists || navToggle.exists { break }
                usleep(250_000)
            }
            if composer.exists || navToggle.exists {
                dismissPasswordPromptIfNeeded(app: app)
                return
            }
            if !tokenField.exists {
                XCTAssertTrue(signOutIfAuthenticated(app: app), "should reach unlock screen")
            }
        }

        XCTAssertTrue(tokenField.waitForExistence(timeout: 15), "unlock screen should appear")
        if let screenshotName {
            attachScreenshot(screenshotName, app: app)
        }
        tokenField.tap()
        tokenField.typeText(token)
        let unlockButton = button(matching: ["解锁", "Unlock"], in: app)
        XCTAssertTrue(unlockButton.waitForExistence(timeout: 5), "unlock button should exist")
        unlockButton.tap()

        let deadline = Date().addingTimeInterval(25)
        while Date() < deadline {
            dismissPasswordPromptIfNeeded(app: app)
            if navToggle.exists || composer.exists { break }
            usleep(350_000)
        }
        XCTAssertTrue(waitFor(timeout: 5) { navToggle.exists || composer.exists }, "timeline shell should appear after unlock")
        dismissPasswordPromptIfNeeded(app: app)
        usleep(500_000)
    }

    // MARK: - 1) Timeline, composer & nav sheet

    func testTimelineComposerAndNavSheet() throws {
        guard let token = loadDemoToken() else {
            throw XCTSkip("demo token not available; run with isolated ctrl backend")
        }
        let app = launchApp(language: "zh-CN")
        unlockIfNeeded(app: app, token: token)
        assertTimelineShell(app, language: "zh-CN")
        attachScreenshot("ios-01-shell-home-zh-390", app: app)

        let input = app.textFields["ctrl-composer-input"]
        let send = app.buttons["ctrl-composer-send"]
        XCTAssertTrue(input.waitForExistence(timeout: 5), "composer input should exist")
        XCTAssertTrue(send.waitForExistence(timeout: 5), "composer send should exist")
        XCTAssertFalse(send.isEnabled, "send should be disabled with an empty draft")

        tapReliably(input)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 3), "composer keyboard should appear")
        let draft = "ui-test-draft"
        input.typeText(draft)
        XCTAssertTrue(waitFor(timeout: 5) { send.isEnabled }, "send should enable after typing")
        input.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: draft.count))
        XCTAssertTrue(waitFor(timeout: 5) { !send.isEnabled }, "send should disable after clearing the draft")
        dismissKeyboard(app)

        openNavSheet(app)
        attachScreenshot("ios-nav-sheet-zh-390", app: app)

        let rowIDs = [
            "sidebar-sessions",
            "sidebar-focus",
            "sidebar-roles",
            "sidebar-machines",
            "sidebar-capabilities",
            "sidebar-triggers",
            "sidebar-memory",
            "sidebar-observe",
            "sidebar-settings"
        ]
        for rowID in rowIDs {
            XCTAssertTrue(identified(app, rowID).exists, "nav row \(rowID) should exist")
        }

        closeNavSheet(app)
        assertTimelineVisible(app)
    }

    // MARK: - 2) Focus list, detail, fields, wait questions & preview

    func testFocusListDetailWaitPreviewFlow() throws {
        guard let token = loadDemoToken() else {
            throw XCTSkip("demo token not available; run with isolated ctrl backend")
        }
        let app = launchApp(language: "zh-CN")
        unlockIfNeeded(app: app, token: token)
        assertTimelineShell(app, language: "zh-CN")

        openFocusList(app)
        XCTAssertTrue(identified(app, "focus-machine-filter").waitForExistence(timeout: 5), "machine filter should exist")

        let search = app.textFields["focus-search-field"]
        tapReliably(search)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 3), "focus search keyboard should appear")
        search.typeText("zzzz-no-match")
        let noMatch = app.staticTexts.matching(
            NSPredicate(format: "label CONTAINS %@ OR label CONTAINS %@", "没有匹配", "No Focus matches")
        ).firstMatch
        XCTAssertTrue(noMatch.waitForExistence(timeout: 6), "focus search empty state should appear")
        XCTAssertTrue(waitFor(timeout: 2) { !self.focusRow(in: app).exists }, "no focus rows should match the bogus query")

        let clear = app.buttons["focus-search-clear"]
        XCTAssertTrue(clear.waitForExistence(timeout: 4), "focus search clear should exist")
        tapReliably(clear)
        dismissKeyboard(app)
        XCTAssertTrue(focusRow(in: app).waitForExistence(timeout: 8), "focus rows should return after clearing search")
        attachScreenshot("ios-03-focus-list-zh-390", app: app)

        // Done focus: detail, tabs, preview, fields, back/close.
        openFocusDetail(app, id: doneFocusID)
        let detailTitle = app.staticTexts["focus-detail-title"]
        XCTAssertTrue(detailTitle.waitForExistence(timeout: 5), "detail title should exist")
        XCTAssertFalse(detailTitle.label.isEmpty, "detail title should be loaded")
        XCTAssertTrue(app.staticTexts["focus-drawer-title"].label.contains("Focus 详情"), "zh detail header title should be Focus 详情")
        XCTAssertTrue(app.buttons["focus-detail-copy-id"].exists, "copy ID button should exist")
        XCTAssertTrue(app.buttons["focus-detail-all-fields"].exists, "all fields button should exist")
        XCTAssertTrue(app.buttons["focus-detail-primary"].exists, "primary action should exist")

        tapFocusTab(app, id: "focus-tab-deliver")
        XCTAssertTrue(identified(app, "focus-deliverable-card").waitForExistence(timeout: 8), "deliverable card should load")
        attachScreenshot("ios-04-focus-detail-deliver-zh-390", app: app)

        tapFocusTab(app, id: "focus-tab-evidence")
        _ = identified(app, "focus-evidence-card").waitForExistence(timeout: 5)
        attachScreenshot("ios-04-focus-detail-evidence-zh-390", app: app)

        tapFocusTab(app, id: "focus-tab-talk")
        _ = identified(app, "focus-talk-card").waitForExistence(timeout: 5)
        attachScreenshot("ios-04-focus-detail-talk-zh-390", app: app)

        tapFocusTab(app, id: "focus-tab-run")
        _ = identified(app, "focus-meta-card").waitForExistence(timeout: 5)
        attachScreenshot("ios-04-focus-detail-run-zh-390", app: app)

        // Back to deliverable for the HTML preview card.
        tapFocusTab(app, id: "focus-tab-deliver")
        let previewOpen = app.buttons["focus-preview-open"]
        if !previewOpen.exists {
            _ = bringIntoView(previewOpen, in: app)
        }
        XCTAssertTrue(previewOpen.waitForExistence(timeout: 5), "preview link should exist in the deliverable")
        XCTAssertTrue(bringIntoView(previewOpen, in: app), "preview link should become hittable")
        tapReliably(previewOpen)
        XCTAssertTrue(identified(app, "preview-panel").waitForExistence(timeout: 8), "preview panel should appear")
        XCTAssertGreaterThan(identified(app, "preview-panel").frame.width, 200, "preview panel should have real width")
        XCTAssertTrue(app.buttons["preview-close"].waitForExistence(timeout: 5), "preview close should exist")
        let previewContent = identified(app, "preview-content")
        let previewError = app.staticTexts["preview-error-message"]
        _ = waitFor(timeout: 8) { previewContent.exists || previewError.exists }
        attachScreenshot("ios-08-preview-zh-390", app: app)
        tapReliably(app.buttons["preview-close"])
        XCTAssertTrue(identified(app, "preview-panel").waitForNonExistence(timeout: 6), "preview panel should close")
        XCTAssertTrue(detailTitle.waitForExistence(timeout: 5), "detail should remain after closing preview")

        // Fields overlay.
        let fieldsButton = app.buttons["focus-detail-all-fields"]
        XCTAssertTrue(fieldsButton.waitForExistence(timeout: 5), "all fields button should exist")
        tapReliably(fieldsButton)
        XCTAssertTrue(identified(app, "focus-fields-panel").waitForExistence(timeout: 6), "fields overlay should open")
        let fieldsSearch = app.textFields["focus-fields-search"]
        XCTAssertTrue(fieldsSearch.waitForExistence(timeout: 5), "fields search should exist")
        let fieldsTitle = app.staticTexts["focus-fields-title"]
        XCTAssertTrue(fieldsTitle.exists, "fields title should exist")
        XCTAssertTrue(
            fieldsTitle.label.contains("全部字段") || fieldsTitle.label.lowercased().contains("all fields"),
            "fields title should be localized, got \(fieldsTitle.label)"
        )
        let fieldsCount = identified(app, "focus-fields-count")
        XCTAssertTrue(fieldsCount.exists, "fields count should exist")
        XCTAssertTrue(
            fieldsCount.label.contains("60 / 60") || fieldsCount.label.contains("60/60"),
            "fields count should be 60 / 60, got \(fieldsCount.label)"
        )
        attachScreenshot("ios-04-focus-fields-zh-390", app: app)

        tapReliably(fieldsSearch)
        fieldsSearch.typeText("job")
        XCTAssertTrue(waitFor(timeout: 4) { fieldsCount.label.contains("/ 60") || fieldsCount.label.contains("/60") }, "filtered fields count should still show total 60")
        let fieldsClose = app.buttons["focus-fields-close"]
        XCTAssertTrue(fieldsClose.waitForExistence(timeout: 5), "fields close should exist")
        tapReliably(fieldsClose)
        XCTAssertTrue(identified(app, "focus-fields-panel").waitForNonExistence(timeout: 5), "fields overlay should close")
        dismissKeyboard(app)
        XCTAssertTrue(detailTitle.waitForExistence(timeout: 5), "detail should remain after closing fields")

        // Back returns to the list, close returns to the timeline.
        let back = app.buttons["focus-drawer-back"]
        XCTAssertTrue(back.waitForExistence(timeout: 5), "drawer back should exist")
        tapReliably(back)
        XCTAssertTrue(app.textFields["focus-search-field"].waitForExistence(timeout: 6), "back should return to the focus list")
        XCTAssertTrue(app.staticTexts["focus-drawer-title"].label.contains("Focus"), "drawer header should be Focus")
        closeWorkSheet(app)
        assertTimelineVisible(app)

        // Wait focus: question card, options/input/answer, primary action.
        openFocusList(app)
        openFocusDetail(app, id: waitFocusID)
        let waitTitle = app.staticTexts["focus-detail-title"]
        XCTAssertTrue(waitTitle.waitForExistence(timeout: 5), "wait detail title should exist")
        XCTAssertFalse(waitTitle.label.isEmpty, "wait detail title should be loaded")
        XCTAssertTrue(app.staticTexts["focus-drawer-title"].label.contains("Focus 详情"), "wait detail header should be Focus 详情")

        let questionsCard = identified(app, "focus-questions-card")
        XCTAssertTrue(questionsCard.waitForExistence(timeout: 8), "question card should appear for waiting focus")
        let option = app.descendants(matching: .any).matching(
            NSPredicate(format: "identifier BEGINSWITH %@", "focus-question-option-")
        ).firstMatch
        XCTAssertTrue(option.waitForExistence(timeout: 5), "question option should exist")
        let questionInput = app.textFields.matching(
            NSPredicate(format: "identifier BEGINSWITH %@", "focus-question-input-")
        ).firstMatch
        XCTAssertTrue(questionInput.waitForExistence(timeout: 5), "question input should exist")
        let questionAnswer = app.buttons.matching(
            NSPredicate(format: "identifier BEGINSWITH %@", "focus-question-answer-")
        ).firstMatch
        XCTAssertTrue(questionAnswer.waitForExistence(timeout: 5), "question answer button should exist")
        let primary = app.buttons["focus-detail-primary"]
        XCTAssertTrue(primary.waitForExistence(timeout: 5), "primary action should exist for waiting focus")
        XCTAssertTrue(
            primary.label.contains("回答") || primary.label.lowercased().contains("answer"),
            "waiting focus primary should be answer, got \(primary.label)"
        )
        if !questionsCard.isHittable {
            _ = bringIntoView(questionsCard, in: app)
        }
        attachScreenshot("ios-04-focus-detail-wait-zh-390", app: app)

        tapReliably(app.buttons["focus-drawer-back"])
        XCTAssertTrue(app.textFields["focus-search-field"].waitForExistence(timeout: 6), "wait detail back should return to list")
        closeWorkSheet(app)
        assertTimelineVisible(app)

        XCTAssertTrue(signOutIfAuthenticated(app: app), "sign out should return to unlock")
    }

    // MARK: - 3) Settings & sign out

    func testSettingsAndSignOut() throws {
        guard let token = loadDemoToken() else {
            throw XCTSkip("demo token not available; run with isolated ctrl backend")
        }
        let app = launchApp(language: "zh-CN")
        unlockIfNeeded(app: app, token: token)
        assertTimelineShell(app, language: "zh-CN")

        selectNavSection(app, id: "settings")
        XCTAssertTrue(identified(app, "focus-drawer").waitForExistence(timeout: 6), "settings sheet should appear")
        XCTAssertTrue(app.textFields["settings-search-field"].waitForExistence(timeout: 8), "settings search should exist")
        XCTAssertTrue(identified(app, "setting-focusMaxConcurrent").waitForExistence(timeout: 10), "settings rows should load")
        attachScreenshot("ios-06-settings-zh-390", app: app)

        let signOut = app.buttons["settings-sign-out"]
        for _ in 0..<18 where !(signOut.exists && signOut.isHittable) {
            scrollSheetUp(app)
        }
        if !(signOut.exists && signOut.isHittable) {
            _ = bringIntoView(signOut, in: app)
        }
        XCTAssertTrue(signOut.exists && signOut.isHittable, "settings sign out button should be reachable")
        tapReliably(signOut)
        XCTAssertTrue(confirmSignOutIfNeeded(app), "sign out confirmation should be accepted")
        XCTAssertTrue(app.secureTextFields.firstMatch.waitForExistence(timeout: 12), "unlock screen should be visible after sign out")
    }

    // MARK: - 4) Extra work pages

    func testExtraWorkPages() throws {
        guard let token = loadDemoToken() else {
            throw XCTSkip("demo token not available; run with isolated ctrl backend")
        }
        let app = launchApp(language: "zh-CN")
        unlockIfNeeded(app: app, token: token)
        assertTimelineShell(app, language: "zh-CN")

        let pages: [(id: String, title: String, tokens: [String])] = [
            ("roles", "角色", ["个角色", "roles", "还没有角色", "No roles yet", "角色列表加载失败", "Failed to load roles"]),
            ("machines", "机器", ["台远端", "remote +", "还没有机器", "No machines yet", "机器列表加载失败", "Failed to load machines"]),
            ("capabilities", "能力", ["项能力", "capabilities", "没有能力", "No capabilities", "能力列表加载失败", "Failed to load capabilities"]),
            ("triggers", "触发器", ["个触发器", "triggers", "还没有触发器", "No triggers yet", "触发器加载失败", "Failed to load triggers"]),
            ("memory", "记忆", ["最近的写入", "Recent writes", "没有记忆", "No memories yet", "记忆加载失败", "Failed to load memory", "条 ·", "items ·"]),
            ("observe", "观测", ["生成 ", "Generated ", "还没有观测数据", "No observe data yet", "观测数据加载失败", "Failed to load observe", "本机与今日", "This machine & today", "成本与吞吐", "Cost & throughput"])
        ]

        for (index, page) in pages.enumerated() {
            selectNavSection(app, id: page.id)
            XCTAssertTrue(identified(app, "focus-drawer").waitForExistence(timeout: 6), "\(page.id) sheet should appear")
            let header = app.staticTexts["focus-drawer-title"]
            XCTAssertTrue(header.waitForExistence(timeout: 5), "\(page.id) header should exist")
            XCTAssertTrue(header.label.contains(page.title), "\(page.id) header should contain \(page.title), got \(header.label)")

            let tokenPredicate = NSPredicate(
                format: page.tokens.map { _ in "label CONTAINS[c] %@" }.joined(separator: " OR "),
                argumentArray: page.tokens as [Any]
            )
            let content = app.descendants(matching: .any).matching(tokenPredicate).firstMatch
            XCTAssertTrue(content.waitForExistence(timeout: 12), "\(page.id) page should show loaded content or empty state")
            attachScreenshot("ios-07-\(page.id)-zh-390", app: app)

            if index == pages.count - 1 {
                // Header back on a non-focus work page closes the sheet to the timeline.
                let back = app.buttons["focus-drawer-back"]
                XCTAssertTrue(back.waitForExistence(timeout: 5), "\(page.id) back should exist")
                tapReliably(back)
                waitForDrawerClosed(app)
            } else {
                closeWorkSheet(app)
            }
            assertTimelineVisible(app)
        }

        // Nav sheet can reopen from timeline and closes cleanly.
        openNavSheet(app)
        closeNavSheet(app)
        assertTimelineVisible(app)
    }

    // MARK: - 5) Dark / English snapshots

    func testDarkEnglishSnapshots() throws {
        guard let token = loadDemoToken() else {
            throw XCTSkip("demo token not available; run with isolated ctrl backend")
        }
        // AppModel reads these launch arguments through UserDefaults argument domain:
        // ctrl.apple.theme = dark, ctrl.apple.language = en-US (AppModel.init).
        let app = launchApp(language: "en-US", theme: "dark")
        unlockIfNeeded(app: app, token: token)
        assertTimelineShell(app, language: "en-US")
        attachScreenshot("ios-01-shell-home-dark-en-390", app: app)

        openNavSheet(app)
        let focusNav = identified(app, "sidebar-focus")
        XCTAssertTrue(focusNav.waitForExistence(timeout: 5), "Focus nav row should exist")
        XCTAssertTrue(focusNav.label.contains("Focus"), "English nav should say Focus, got \(focusNav.label)")
        let settingsNav = identified(app, "sidebar-settings")
        XCTAssertEqual(settingsNav.label, "Settings", "English nav should say Settings")
        tapReliably(focusNav)
        XCTAssertTrue(identified(app, "focus-drawer").waitForExistence(timeout: 6), "focus list sheet should appear")
        XCTAssertTrue(app.textFields["focus-search-field"].waitForExistence(timeout: 8), "focus search should exist")
        XCTAssertTrue(waitFor(timeout: 12) { self.focusRow(in: app).exists }, "focus rows should load")
        attachScreenshot("ios-03-focus-list-dark-en-390", app: app)

        openFocusDetail(app, id: doneFocusID)
        let detailTitle = app.staticTexts["focus-detail-title"]
        XCTAssertTrue(detailTitle.waitForExistence(timeout: 5), "detail title should exist")
        XCTAssertFalse(detailTitle.label.isEmpty, "detail title should be loaded")
        let drawerTitle = app.staticTexts["focus-drawer-title"]
        XCTAssertTrue(
            drawerTitle.label.contains("Focus details") || drawerTitle.label.contains("Focus 详情"),
            "detail header should be localized, got \(drawerTitle.label)"
        )
        XCTAssertTrue(identified(app, "focus-deliverable-card").waitForExistence(timeout: 8), "deliverable should load")
        attachScreenshot("ios-04-focus-detail-dark-en-390", app: app)

        closeWorkSheet(app)
        assertTimelineVisible(app)

        selectNavSection(app, id: "settings")
        XCTAssertTrue(identified(app, "focus-drawer").waitForExistence(timeout: 6), "settings sheet should appear")
        XCTAssertTrue(app.textFields["settings-search-field"].waitForExistence(timeout: 8), "settings search should exist")
        XCTAssertTrue(identified(app, "setting-focusMaxConcurrent").waitForExistence(timeout: 10), "settings rows should load")
        attachScreenshot("ios-06-settings-dark-en-390", app: app)

        closeWorkSheet(app)
        assertTimelineVisible(app)
        XCTAssertTrue(signOutIfAuthenticated(app: app), "sign out should return to unlock")
    }

    // MARK: - 6) V7 tag icon tooltips & stopped terminal state

    func testV7TagTipsAndStoppedFocus() throws {
        guard let token = loadDemoToken() else {
            throw XCTSkip("demo token not available; run with isolated ctrl backend")
        }
        let app = launchApp(language: "zh-CN", theme: "light")
        unlockIfNeeded(app: app, token: token)
        assertTimelineShell(app, language: "zh-CN")
        openFocusList(app)

        XCTAssertTrue(app.staticTexts["等你处理 1"].waitForExistence(timeout: 8), "only the true open question should count as waiting")
        let stoppedRow = identified(app, "focus-row-\(stoppedFocusID)")
        XCTAssertTrue(stoppedRow.waitForExistence(timeout: 10), "stopped focus row should exist")
        XCTAssertTrue(bringIntoView(stoppedRow, in: app), "stopped focus row should be reachable")
        let stoppedChip = stoppedRow.buttons["focus-tag-state"].firstMatch
        XCTAssertTrue(stoppedChip.waitForExistence(timeout: 5), "stopped card should expose a state chip")
        XCTAssertTrue(stoppedChip.label.contains("状态"), "state chip should expose accessible status label, got \(stoppedChip.label)")

        // Tap tag -> tooltip only, no accidental card navigation.
        let roleTag = stoppedRow.buttons["focus-tag-role"].firstMatch
        XCTAssertTrue(roleTag.waitForExistence(timeout: 6), "role tag should exist")
        tapReliably(roleTag)
        let tipTitle = app.staticTexts["focus-tag-tip-title"]
        let tipDesc = app.staticTexts["focus-tag-tip-desc"]
        XCTAssertTrue(tipTitle.waitForExistence(timeout: 4), "role tag tooltip title should appear")
        XCTAssertTrue(tipTitle.label.contains("角色"), "role tooltip title should be localized, got \(tipTitle.label)")
        XCTAssertTrue(tipDesc.exists && !tipDesc.label.isEmpty, "role tooltip description should appear")
        XCTAssertFalse(app.staticTexts["focus-detail-title"].exists, "tag tap must not open focus detail")
        attachScreenshot("ios-v7-focus-list-tagtip-role-zh-390", app: app)
        tapReliably(roleTag)
        XCTAssertTrue(waitFor(timeout: 3) { !tipTitle.exists }, "tag tap again should dismiss tooltip")

        // Long press tag -> pinned tooltip, still no navigation.
        let stateTag = stoppedRow.buttons["focus-tag-state"].firstMatch
        XCTAssertTrue(stateTag.waitForExistence(timeout: 5), "state tag should exist")
        stateTag.press(forDuration: 0.65)
        XCTAssertTrue(tipTitle.waitForExistence(timeout: 4), "long press should show tag tooltip")
        XCTAssertFalse(app.staticTexts["focus-detail-title"].exists, "long press on tag must not open focus detail")
        attachScreenshot("ios-v7-focus-list-tagtip-longpress-zh-390", app: app)
        tapReliably(stateTag)
        _ = waitFor(timeout: 2) { !tipTitle.exists }

        // Stopped detail: badge, reason, reopen only, no questions/answer.
        let stoppedTitle = stoppedRow.staticTexts["步数超限停止 Focus"]
        XCTAssertTrue(stoppedTitle.waitForExistence(timeout: 5), "stopped card title should exist")
        tapReliably(stoppedTitle)
        let detailTitle = app.staticTexts["focus-detail-title"]
        XCTAssertTrue(detailTitle.waitForExistence(timeout: 10), "stopped detail should open")
        let badge = identified(app, "focus-detail-badge")
        XCTAssertTrue(badge.waitForExistence(timeout: 5), "stopped badge should exist")
        XCTAssertTrue(badge.label.contains("已停止 · 步数超限"), "stopped badge should show reason label, got \(badge.label)")
        let primary = app.buttons["focus-detail-primary"]
        XCTAssertTrue(primary.waitForExistence(timeout: 5), "stopped primary action should exist")
        XCTAssertTrue(primary.label.contains("重开"), "stopped primary should be reopen, got \(primary.label)")
        XCTAssertFalse(identified(app, "focus-questions-card").exists, "stopped detail must not show question card")
        let reasonText = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "focus steps 215 reached limit 200")).firstMatch
        XCTAssertTrue(reasonText.waitForExistence(timeout: 5), "stopped detail should show raw reason")
        attachScreenshot("ios-v7-focus-detail-stopped-zh-390", app: app)

        // Detail cwd tag tooltip.
        let cwdTag = app.buttons["focus-tag-cwd"].firstMatch
        XCTAssertTrue(cwdTag.waitForExistence(timeout: 5), "detail cwd tag should exist")
        tapReliably(cwdTag)
        XCTAssertTrue(tipTitle.waitForExistence(timeout: 4), "detail cwd tooltip should appear")
        XCTAssertTrue(tipTitle.label.contains("工作目录"), "cwd tooltip should show path label, got \(tipTitle.label)")
        attachScreenshot("ios-v7-focus-detail-tagtip-cwd-zh-390", app: app)
        tapReliably(cwdTag)
        _ = waitFor(timeout: 2) { !tipTitle.exists }

        // Dark English pass: tags tooltip + stopped detail.
        app.terminate()
        let dark = launchApp(language: "en-US", theme: "dark")
        unlockIfNeeded(app: dark, token: token)
        assertTimelineShell(dark, language: "en-US")
        openFocusList(dark)
        let darkStopped = identified(dark, "focus-row-\(stoppedFocusID)")
        XCTAssertTrue(darkStopped.waitForExistence(timeout: 10), "dark stopped row should exist")
        XCTAssertTrue(bringIntoView(darkStopped, in: dark), "dark stopped row should be reachable")
        let darkRoleTag = darkStopped.buttons["focus-tag-role"].firstMatch
        XCTAssertTrue(darkRoleTag.waitForExistence(timeout: 6), "dark role tag should exist")
        darkRoleTag.press(forDuration: 0.65)
        let darkTipTitle = dark.staticTexts["focus-tag-tip-title"]
        XCTAssertTrue(darkTipTitle.waitForExistence(timeout: 4), "dark tag tooltip should appear")
        XCTAssertTrue(darkTipTitle.label.contains("Role"), "English tooltip title expected, got \(darkTipTitle.label)")
        attachScreenshot("ios-v7-focus-list-tagtip-role-dark-en-390", app: dark)
        _ = bringIntoView(darkStopped, in: dark)
        let darkStoppedTitle = darkStopped.staticTexts["步数超限停止 Focus"]
        XCTAssertTrue(darkStoppedTitle.waitForExistence(timeout: 5), "dark stopped title should exist")
        tapReliably(darkStoppedTitle)
        XCTAssertTrue(dark.staticTexts["focus-detail-title"].waitForExistence(timeout: 10), "dark stopped detail should open")
        let darkBadge = identified(dark, "focus-detail-badge")
        XCTAssertTrue(darkBadge.waitForExistence(timeout: 5), "dark stopped badge should exist")
        XCTAssertTrue(darkBadge.label.contains("Stopped · step limit reached"), "English stopped badge expected, got \(darkBadge.label)")
        let darkPrimary = dark.buttons["focus-detail-primary"]
        XCTAssertTrue(darkPrimary.waitForExistence(timeout: 5), "dark stopped primary should exist")
        XCTAssertTrue(darkPrimary.label.lowercased().contains("reopen"), "English primary should be reopen, got \(darkPrimary.label)")
        attachScreenshot("ios-v7-focus-detail-stopped-dark-en-390", app: dark)
        dark.terminate()
    }
}

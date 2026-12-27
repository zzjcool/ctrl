import Foundation
import XCTest
@testable import CtrlKit

final class LocalizationTests: XCTestCase {
    func testLanguageCasesAndResolution() {
        XCTAssertEqual(CtrlLanguage.allCases, [.zhCN, .enUS])
        XCTAssertEqual(CtrlLanguage.zhCN.rawValue, "zh-CN")
        XCTAssertEqual(CtrlLanguage.enUS.rawValue, "en-US")
        XCTAssertEqual(CtrlLanguage.fallback, .zhCN)
        XCTAssertEqual(CtrlLanguage.normalize("zh_CN"), .zhCN)
        XCTAssertEqual(CtrlLanguage.normalize("zh-TW"), .zhCN)
        XCTAssertEqual(CtrlLanguage.normalize("en"), .enUS)
        XCTAssertEqual(CtrlLanguage.normalize("en-GB"), .enUS)
        XCTAssertNil(CtrlLanguage.normalize("fr-FR"))
        XCTAssertNil(CtrlLanguage.normalize(""))
        XCTAssertEqual(CtrlLanguage.resolve(preference: "en-US", systemLanguages: ["zh-CN"]), .enUS)
        XCTAssertEqual(CtrlLanguage.resolve(preference: "zh-CN", systemLanguages: ["en-US"]), .zhCN)
        XCTAssertEqual(CtrlLanguage.resolve(preference: "auto", systemLanguages: ["fr-FR", "en-GB", "zh-CN"]), .enUS)
        XCTAssertEqual(CtrlLanguage.resolve(preference: "auto", systemLanguages: ["fr-FR", "zh-TW"]), .zhCN)
        XCTAssertEqual(CtrlLanguage.resolve(preference: "auto", systemLanguages: ["fr-FR"]), .zhCN)
        XCTAssertEqual(CtrlLanguage.resolve(preference: "auto", systemLanguageOrder: ["en-US"]), .enUS)
        XCTAssertEqual(CtrlLanguage.resolve(preference: "fr-FR", systemLanguages: ["en-US"]), .zhCN)
        XCTAssertEqual(CtrlLanguage.resolve(preference: nil, systemLanguages: ["en-US"]), .enUS)
        XCTAssertEqual(CtrlLanguage.resolve(systemLanguages: ["de-DE", "zh-Hans"]), .zhCN)
    }

    func testStringsCatalogCoversShellKeysAndLanguagesAreDistinct() {
        let prefixes = [
            "nav.", "auth.", "unlock.", "pair.", "sessions.", "focus.", "settings.",
            "theme.", "palette.", "language.", "state.", "errors.", "actions.",
            "timeline.", "onboarding.", "a11y.", "accessibility."
        ]
        for prefix in prefixes {
            XCTAssertTrue(CtrlStrings.keys.contains { $0.hasPrefix(prefix) }, "missing prefix \(prefix)")
        }
        XCTAssertGreaterThan(CtrlStrings.keys.count, 150)
        for key in CtrlStrings.keys {
            let entry = CtrlStrings.catalog[key]
            let zh = entry?["zh-CN"] ?? ""
            let en = entry?["en-US"] ?? ""
            XCTAssertFalse(zh.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, "empty zh for \(key)")
            XCTAssertFalse(en.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, "empty en for \(key)")
            XCTAssertNotEqual(zh, en, "identical translations for \(key)")
            XCTAssertEqual(CtrlStrings.text(key, language: .zhCN), zh)
            XCTAssertEqual(CtrlStrings.text(key, language: .enUS), en)
            XCTAssertEqual(CtrlStrings.string(key, language: .enUS), en)
            XCTAssertEqual(CtrlStrings.translate(key, language: .zhCN), zh)
            XCTAssertEqual(CtrlStrings.localized(key, language: .enUS), en)
            XCTAssertEqual(CtrlStrings.value(key, language: .enUS), en)
        }
        XCTAssertEqual(CtrlStrings.text("missing.key", language: .enUS), "missing.key")
        XCTAssertNil(CtrlStrings.value("missing.key", language: .zhCN))
        XCTAssertEqual(CtrlStrings.catalog["nav.settings"]?["zh-CN"], "设置")
        XCTAssertEqual(CtrlStrings.catalog["nav.settings"]?["en-US"], "Settings")
        XCTAssertEqual(CtrlStrings.table(for: .enUS).count, CtrlStrings.keys.count)
        XCTAssertEqual(CtrlStrings.table(for: .zhCN).count, CtrlStrings.keys.count)
    }

    func testErrorLocalizationMapsAPIErrorsStatusesAndServerBodies() throws {
        let zh = CtrlLanguage.zhCN
        let en = CtrlLanguage.enUS
        let expectedStatusKeys: [(Int, String)] = [
            (401, "errors.unauthorized"),
            (403, "errors.forbidden"),
            (404, "errors.notFound"),
            (408, "errors.timeout"),
            (429, "errors.rateLimited"),
            (500, "errors.server"),
            (502, "errors.server"),
            (503, "errors.server"),
            (504, "errors.server")
        ]
        for (code, key) in expectedStatusKeys {
            let error = CtrlAPIError.status(code, "")
            XCTAssertEqual(CtrlErrorLocalization.message(for: error, language: zh), CtrlStrings.text(key, language: zh))
            XCTAssertEqual(CtrlErrorLocalization.message(for: error, language: en), CtrlStrings.text(key, language: en))
        }
        XCTAssertEqual(
            CtrlErrorLocalization.message(for: CtrlAPIError.transport("socket"), language: en),
            CtrlStrings.text("errors.transport", language: en)
        )
        XCTAssertEqual(
            CtrlErrorLocalization.message(for: CtrlAPIError.decoding("bad"), language: en),
            CtrlStrings.text("errors.decoding", language: en)
        )
        XCTAssertEqual(
            CtrlErrorLocalization.message(for: CtrlAPIError.invalidResponse, language: zh),
            CtrlStrings.text("errors.invalidResponse", language: zh)
        )
        XCTAssertEqual(
            CtrlErrorLocalization.message(for: CtrlAPIError.invalidURL("nope"), language: en),
            CtrlStrings.text("errors.invalidURL", language: en)
        )
        XCTAssertEqual(
            CtrlErrorLocalization.message(for: CtrlAPIError.encoding("failed"), language: zh),
            CtrlStrings.text("errors.encoding", language: zh)
        )
        let fixtureBody = try FixtureLoader.text("fixtures/error-invalid-token.json")
        XCTAssertEqual(
            CtrlErrorLocalization.message(for: CtrlAPIError.status(400, fixtureBody), language: en),
            "invalid token"
        )
        XCTAssertEqual(
            CtrlErrorLocalization.message(for: CtrlAPIError.status(401, fixtureBody), language: en),
            CtrlStrings.text("errors.unauthorized", language: en)
        )
        XCTAssertEqual(
            CtrlErrorLocalization.message(for: CtrlAPIError.status(409, "{\"error\":\"custom detail\"}"), language: zh),
            "custom detail"
        )
        XCTAssertEqual(
            CtrlErrorLocalization.message(for: CtrlAPIError.status(409, "plain detail"), language: en),
            "plain detail"
        )
        XCTAssertEqual(
            CtrlErrorLocalization.message(for: CtrlAPIError.status(418, ""), language: en),
            CtrlStrings.text("errors.http", language: en).replacingOccurrences(of: "{code}", with: "418")
        )
        XCTAssertTrue(
            CtrlErrorLocalization.message(for: CtrlAPIError.status(418, ""), language: en).contains("418")
        )
    }

    func testErrorLocalizationMapsAuthSSECancellationAndUnknown() {
        let zh = CtrlLanguage.zhCN
        let en = CtrlLanguage.enUS
        XCTAssertEqual(CtrlErrorLocalization.message(for: CtrlAuthError.missingToken, language: en), CtrlStrings.text("errors.missingToken", language: en))
        XCTAssertEqual(CtrlErrorLocalization.message(for: CtrlAuthError.invalidToken, language: zh), CtrlStrings.text("errors.invalidToken", language: zh))
        XCTAssertEqual(CtrlErrorLocalization.message(for: CtrlAuthError.unauthorized, language: en), CtrlStrings.text("errors.unauthorized", language: en))
        XCTAssertEqual(CtrlErrorLocalization.message(for: CtrlAuthError.transport("down"), language: zh), CtrlStrings.text("errors.transport", language: zh))
        XCTAssertEqual(CtrlErrorLocalization.message(for: CtrlAuthError.server(503, ""), language: en), CtrlStrings.text("errors.server", language: en))
        XCTAssertEqual(CtrlErrorLocalization.message(for: CtrlAuthError.server(0, ""), language: en), CtrlStrings.text("errors.server", language: en))
        XCTAssertEqual(CtrlErrorLocalization.message(for: SSEError.invalidResponse, language: en), CtrlStrings.text("errors.invalidResponse", language: en))
        XCTAssertEqual(CtrlErrorLocalization.message(for: SSEError.httpStatus(401), language: en), CtrlStrings.text("errors.unauthorized", language: en))
        XCTAssertEqual(CtrlErrorLocalization.message(for: SSEError.httpStatus(503), language: zh), CtrlStrings.text("errors.server", language: zh))
        XCTAssertEqual(CtrlErrorLocalization.message(for: SSEError.httpStatus(404), language: en), CtrlStrings.text("errors.notFound", language: en))
        XCTAssertEqual(CtrlErrorLocalization.message(for: SSEError.disconnected, language: en), CtrlStrings.text("errors.sseDisconnected", language: en))
        XCTAssertEqual(CtrlErrorLocalization.message(for: CancellationError(), language: en), CtrlStrings.text("errors.cancelled", language: en))
        XCTAssertEqual(CtrlErrorLocalization.message(for: CancellationError(), language: zh), CtrlStrings.text("errors.cancelled", language: zh))
        let unknown = NSError(domain: "fixture", code: 1) as Error
        XCTAssertEqual(CtrlErrorLocalization.message(for: unknown, language: en), CtrlStrings.text("errors.unknown", language: en))
        XCTAssertNotEqual(
            CtrlErrorLocalization.message(for: CtrlAPIError.status(500, ""), language: zh),
            CtrlErrorLocalization.message(for: CtrlAPIError.status(500, ""), language: en)
        )
    }
}

import Foundation
import XCTest
@testable import CtrlKit

final class PreferencesTests: XCTestCase {
    private func setting(
        _ key: String,
        _ value: JSONValue,
        fallback: JSONValue = .null,
        valueUnknown: Bool? = nil
    ) -> SettingView {
        SettingView(
            key: key,
            group: "advanced",
            block: "appearance",
            tier: "basic",
            kind: "enum",
            value: value,
            fallback: fallback,
            label: key,
            notes: "",
            overridden: false,
            valueUnknown: valueUnknown
        )
    }

    func testAppearanceEnumsAndInvalidRawValues() {
        XCTAssertEqual(CtrlThemePreference.allCases, [.auto, .light, .dark])
        XCTAssertEqual(CtrlPalette.allCases, [.candy, .terracotta, .forest, .dusk])
        XCTAssertEqual(CtrlThemePreference.auto.rawValue, "auto")
        XCTAssertEqual(CtrlThemePreference.light.rawValue, "light")
        XCTAssertEqual(CtrlThemePreference.dark.rawValue, "dark")
        XCTAssertEqual(CtrlPalette.candy.rawValue, "candy")
        XCTAssertEqual(CtrlPalette.terracotta.rawValue, "terracotta")
        XCTAssertEqual(CtrlPalette.forest.rawValue, "forest")
        XCTAssertEqual(CtrlPalette.dusk.rawValue, "dusk")
        XCTAssertNil(CtrlThemePreference(rawValue: "neon"))
        XCTAssertNil(CtrlPalette(rawValue: "neon"))
        XCTAssertTrue(CtrlThemePreference.auto.resolvedDark(systemDark: true))
        XCTAssertFalse(CtrlThemePreference.auto.resolvedDark(systemDark: false))
        XCTAssertFalse(CtrlThemePreference.light.resolvedDark(systemDark: true))
        XCTAssertTrue(CtrlThemePreference.dark.resolvedDark(systemDark: false))
    }

    func testAppearanceFromSyntheticSettings() {
        let settings = SettingsResponse(settings: [
            setting("theme", .string("dark")),
            setting("palette", .string("forest")),
            setting("language", .string("auto"))
        ])
        let appearance = CtrlAppearance(settings: settings)
        XCTAssertEqual(appearance.theme, .dark)
        XCTAssertEqual(appearance.palette, .forest)
        XCTAssertEqual(appearance.language, "auto")
        XCTAssertEqual(appearance.themePreference, .dark)
        XCTAssertEqual(appearance.palettePreference, .forest)
        XCTAssertEqual(appearance.languagePreference, "auto")
        XCTAssertTrue(appearance.resolvedDark(systemDark: false))
        XCTAssertTrue(appearance.resolvedDark(systemDark: true))
        XCTAssertEqual(appearance.resolvedLanguage(systemLanguages: ["fr-FR", "en-US"]), .enUS)
        XCTAssertEqual(appearance.resolvedLanguage(systemLanguages: ["fr-FR"]), .zhCN)
        let light = CtrlAppearance(settings: [setting("theme", .string("light")), setting("palette", .string("terracotta")), setting("language", .string("en-US"))])
        XCTAssertFalse(light.resolvedDark(systemDark: true))
        XCTAssertEqual(light.palette, .terracotta)
        XCTAssertEqual(light.resolvedLanguage(systemLanguages: ["zh-CN"]), .enUS)
        let zh = CtrlAppearance(settings: [setting("language", .string("zh-CN"))])
        XCTAssertEqual(zh.resolvedLanguage(systemLanguages: ["en-US"]), .zhCN)
        let autoTheme = CtrlAppearance(settings: [setting("theme", .string("auto")), setting("palette", .string("dusk"))])
        XCTAssertTrue(autoTheme.resolvedDark(systemDark: true))
        XCTAssertFalse(autoTheme.resolvedDark(systemDark: false))
        XCTAssertEqual(autoTheme.palette, .dusk)
        XCTAssertEqual(autoTheme.language, "zh-CN")
        XCTAssertEqual(autoTheme.resolvedLanguage(systemLanguages: ["en-US"]), .zhCN)
    }

    func testAppearanceFallbacksInvalidValuesAndValueUnknown() {
        let invalid = CtrlAppearance(settings: [
            setting("theme", .string("neon")),
            setting("palette", .string("plaid")),
            setting("language", .string("fr-FR"))
        ])
        XCTAssertEqual(invalid.theme, .auto)
        XCTAssertEqual(invalid.palette, .candy)
        XCTAssertEqual(invalid.language, "zh-CN")
        XCTAssertEqual(invalid.resolvedLanguage(systemLanguages: ["en-US"]), .zhCN)
        let wrongTypes = CtrlAppearance(settings: [
            setting("theme", .number(1)),
            setting("palette", .bool(true)),
            setting("language", .null)
        ])
        XCTAssertEqual(wrongTypes.theme, .auto)
        XCTAssertEqual(wrongTypes.palette, .candy)
        XCTAssertEqual(wrongTypes.language, "zh-CN")
        let unknown = CtrlAppearance(settings: [
            setting("theme", .string("dark"), fallback: .string("light"), valueUnknown: true),
            setting("palette", .string("retired"), fallback: .string("forest"), valueUnknown: true),
            setting("language", .string("retired"), fallback: .string("en-US"), valueUnknown: true)
        ])
        XCTAssertEqual(unknown.theme, .light)
        XCTAssertEqual(unknown.palette, .forest)
        XCTAssertEqual(unknown.language, "en-US")
        let normalized = CtrlAppearance(theme: .auto, palette: .candy, language: " EN_us ")
        XCTAssertEqual(normalized.language, "en-US")
        let aliases = CtrlAppearance(theme: .dark, palette: .dusk, language: "zh")
        XCTAssertEqual(aliases.language, "zh-CN")
        let empty = CtrlAppearance(theme: .auto, palette: .candy, language: "  ")
        XCTAssertEqual(empty.language, "zh-CN")
        let defaults = CtrlAppearance()
        XCTAssertEqual(defaults, CtrlAppearance(theme: .auto, palette: .candy, language: "zh-CN"))
    }

    func testAppearanceFromExistingSettingsFixtureUsesDefaultsAndLookupHelpers() throws {
        let response = try FixtureLoader.decode(SettingsResponse.self, "fixtures/settings.json")
        let appearance = CtrlAppearance(settings: response)
        XCTAssertEqual(appearance.theme, .auto)
        XCTAssertEqual(appearance.palette, .candy)
        XCTAssertEqual(appearance.language, "zh-CN")
        XCTAssertTrue(appearance.resolvedDark(systemDark: true))
        XCTAssertFalse(appearance.resolvedDark(systemDark: false))
        XCTAssertEqual(appearance.resolvedLanguage(systemLanguages: ["en-US"]), .zhCN)
        XCTAssertEqual(response.setting(for: "workQueueLimit")?.kind, "int")
        XCTAssertNil(response.setting(for: "theme"))
        XCTAssertEqual(response.value(for: "workQueueLimit"), .number(50))
        XCTAssertNil(response.value(for: "theme"))
        XCTAssertNil(response.effectiveValue(for: "theme"))
        XCTAssertEqual(response.stringValue(for: "turnModel"), "inherit")
        XCTAssertEqual(response["turnModel"], .string("inherit"))
        XCTAssertNil(response["missing"])
        XCTAssertEqual(response.valuesByKey.count, 5)
        XCTAssertEqual(response.valuesByKey["heartbeatTickMs"], .number(60_000))
        let synthetic = SettingsResponse(settings: [
            setting("theme", .string("dark")),
            setting("palette", .string("dusk")),
            setting("language", .string("auto"))
        ])
        XCTAssertEqual(synthetic.setting(for: "theme")?.value, .string("dark"))
        XCTAssertEqual(synthetic.effectiveValue(for: "theme"), .string("dark"))
        XCTAssertEqual(synthetic.stringValue(for: "palette"), "dusk")
        XCTAssertEqual(synthetic["language"], .string("auto"))
    }
}

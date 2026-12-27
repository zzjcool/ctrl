import Foundation

public enum CtrlThemePreference: String, CaseIterable, Codable, Equatable, Sendable {
    case auto
    case light
    case dark

    public func resolvedDark(systemDark: Bool) -> Bool {
        switch self {
        case .auto:
            return systemDark
        case .light:
            return false
        case .dark:
            return true
        }
    }
}

public enum CtrlPalette: String, CaseIterable, Codable, Equatable, Sendable {
    case candy
    case terracotta
    case forest
    case dusk
}

extension SettingsResponse {
    public func setting(for key: String) -> SettingView? {
        settings.first { $0.key == key }
    }

    public func value(for key: String) -> JSONValue? {
        setting(for: key)?.value
    }

    public func effectiveValue(for key: String) -> JSONValue? {
        guard let setting = setting(for: key) else { return nil }
        if setting.valueUnknown == true {
            return setting.fallback
        }
        return setting.value
    }

    public func stringValue(for key: String) -> String? {
        value(for: key)?.stringValue
    }

    public subscript(key: String) -> JSONValue? {
        value(for: key)
    }

    public var valuesByKey: [String: JSONValue] {
        var result: [String: JSONValue] = [:]
        for setting in settings {
            result[setting.key] = setting.value
        }
        return result
    }
}

public struct CtrlAppearance: Equatable, Sendable {
    public var theme: CtrlThemePreference
    public var palette: CtrlPalette
    public var language: String

    public var themePreference: CtrlThemePreference { theme }

    public var palettePreference: CtrlPalette { palette }

    public var languagePreference: String { language }

    public init(
        theme: CtrlThemePreference = .auto,
        palette: CtrlPalette = .candy,
        language: String = "zh-CN"
    ) {
        self.theme = theme
        self.palette = palette
        self.language = Self.normalizedLanguage(language)
    }

    public init(settings: SettingsResponse) {
        self.init(settings: settings.settings)
    }

    public init(settings: [SettingView]) {
        let response = SettingsResponse(settings: settings)
        let themeRaw = response.effectiveValue(for: "theme")?.stringValue
        let paletteRaw = response.effectiveValue(for: "palette")?.stringValue
        let languageRaw = response.effectiveValue(for: "language")?.stringValue
        self.init(
            theme: Self.resolvedTheme(themeRaw),
            palette: Self.resolvedPalette(paletteRaw),
            language: Self.normalizedLanguage(languageRaw)
        )
    }

    public func resolvedDark(systemDark: Bool) -> Bool {
        theme.resolvedDark(systemDark: systemDark)
    }

    public func resolvedLanguage(systemLanguages: [String] = []) -> CtrlLanguage {
        CtrlLanguage.resolve(preference: language, systemLanguages: systemLanguages)
    }

    private static func resolvedTheme(_ raw: String?) -> CtrlThemePreference {
        guard let raw else { return .auto }
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return CtrlThemePreference(rawValue: value) ?? .auto
    }

    private static func resolvedPalette(_ raw: String?) -> CtrlPalette {
        guard let raw else { return .candy }
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return CtrlPalette(rawValue: value) ?? .candy
    }

    private static func normalizedLanguage(_ raw: String?) -> String {
        guard let raw else { return CtrlLanguage.fallback.rawValue }
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.isEmpty { return CtrlLanguage.fallback.rawValue }
        if value.lowercased() == "auto" { return "auto" }
        if let language = CtrlLanguage.normalize(value) { return language.rawValue }
        return CtrlLanguage.fallback.rawValue
    }
}

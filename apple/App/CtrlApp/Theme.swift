#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

extension Color {
    init(hex: String, opacity: Double = 1) {
        let raw = hex.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleaned = raw.hasPrefix("#") ? String(raw.dropFirst()) : raw
        var value: UInt64 = 0
        Scanner(string: cleaned).scanHexInt64(&value)
        let red: Double
        let green: Double
        let blue: Double
        let alpha: Double
        switch cleaned.count {
        case 3:
            red = Double((value >> 8) & 0xF) / 15.0
            green = Double((value >> 4) & 0xF) / 15.0
            blue = Double(value & 0xF) / 15.0
            alpha = 1.0
        case 6:
            red = Double((value >> 16) & 0xFF) / 255.0
            green = Double((value >> 8) & 0xFF) / 255.0
            blue = Double(value & 0xFF) / 255.0
            alpha = 1.0
        case 8:
            red = Double((value >> 24) & 0xFF) / 255.0
            green = Double((value >> 16) & 0xFF) / 255.0
            blue = Double((value >> 8) & 0xFF) / 255.0
            alpha = Double(value & 0xFF) / 255.0
        default:
            red = 0.5
            green = 0.5
            blue = 0.5
            alpha = 1.0
        }
        self.init(.sRGB, red: red, green: green, blue: blue, opacity: alpha * opacity)
    }

    init(token: String, palette: CtrlPalette, dark: Bool) {
        self = CtrlThemeColor.color(token: token, palette: palette, dark: dark)
    }
}

enum CtrlThemeColor {
    static func color(token: String, palette: CtrlPalette, dark: Bool) -> Color {
        if token == "accent" || token == "on-accent" {
            let raw = CtrlDesignTokens.theme(palette: palette.rawValue, dark: dark)[token] ?? "#CC4929"
            return Color(hex: raw)
        }
        if token == "accent-soft" {
            return color(token: "accent", palette: palette, dark: dark).opacity(dark ? 0.24 : 0.14)
        }
        if token == "chart-accent" || token == "swatch-candy" {
            return color(token: "accent", palette: palette, dark: dark)
        }
        let raw = adjusted(token, dark: dark)
        return parse(raw, dark: dark)
    }

    private static func parse(_ raw: String, dark: Bool) -> Color {
        if raw.hasPrefix("rgba(") {
            let parts = raw
                .dropFirst(5)
                .dropLast(1)
                .split(separator: ",")
                .map { String($0).trimmingCharacters(in: .whitespaces) }
            if parts.count == 4,
               let red = Double(parts[0]),
               let green = Double(parts[1]),
               let blue = Double(parts[2]),
               let alpha = Double(parts[3]) {
                return Color(
                    .sRGB,
                    red: red / 255.0,
                    green: green / 255.0,
                    blue: blue / 255.0,
                    opacity: alpha
                )
            }
            return dark ? Color.white : Color.black
        }
        return Color(hex: raw)
    }

    static let lightTokens: [String: String] = [
        "bg": "#FFFFFF",
        "surface": "#FFFFFF",
        "panel": "#FFFFFF",
        "panel-2": "#F2F2F7",
        "surface-soft": "#F2F2F7",
        "card-bg": "#F2F2F7",
        "card-bg-hover": "#E5E5EA",
        "bg-soft": "#F2F2F7",
        "fg": "#000000",
        "fg-body": "#1C1C1E",
        "fg-dim": "rgba(60, 60, 67, 0.72)",
        "fg-muted": "rgba(60, 60, 67, 0.60)",
        "fg-mute": "rgba(60, 60, 67, 0.60)",
        "fg-faint": "rgba(60, 60, 67, 0.42)",
        "line": "rgba(60, 60, 67, 0.16)",
        "line-strong": "rgba(60, 60, 67, 0.28)",
        "stroke-control": "rgba(60, 60, 67, 0.34)",
        "stroke-control-disabled": "rgba(60, 60, 67, 0.18)",
        "ok": "#248A3D",
        "ok-line": "#248A3D",
        "fail": "#D70015",
        "fail-line": "#D70015",
        "danger": "#D70015",
        "warn": "#C93400",
        "conn-ok": "#248A3D",
        "conn-warn": "#C93400",
        "conn-down": "#8E8E93",
        "code-bg": "#F2F2F7",
        "scrim": "rgba(0, 0, 0, 0.24)",
        "chart-bar": "#FF9500",
        "chart-bar-strong": "#C93400",
        "chart-grid": "rgba(60, 60, 67, 0.12)",
        "chart-axis": "rgba(60, 60, 67, 0.60)",
        "series-1": "#FF3B30",
        "series-2": "#34C759",
        "series-3": "#FF9500",
        "series-4": "#007AFF",
        "series-5": "#AF52DE",
        "series-6": "#FF2D55",
        "swatch-terracotta": "#FF9500",
        "swatch-forest": "#34C759",
        "swatch-dusk": "#5856D6"
    ]

    static let darkTokens: [String: String] = [
        "bg": "#000000",
        "surface": "#1C1C1E",
        "panel": "#1C1C1E",
        "panel-2": "#2C2C2E",
        "surface-soft": "#2C2C2E",
        "card-bg": "#2C2C2E",
        "card-bg-hover": "#3A3A3C",
        "bg-soft": "#2C2C2E",
        "fg": "#FFFFFF",
        "fg-body": "#EBEBF5",
        "fg-dim": "rgba(235, 235, 245, 0.72)",
        "fg-muted": "rgba(235, 235, 245, 0.60)",
        "fg-mute": "rgba(235, 235, 245, 0.60)",
        "fg-faint": "rgba(235, 235, 245, 0.40)",
        "line": "rgba(235, 235, 245, 0.14)",
        "line-strong": "rgba(235, 235, 245, 0.26)",
        "stroke-control": "rgba(235, 235, 245, 0.32)",
        "stroke-control-disabled": "rgba(235, 235, 245, 0.16)",
        "ok": "#30D158",
        "ok-line": "#30D158",
        "fail": "#FF453A",
        "fail-line": "#FF453A",
        "danger": "#FF453A",
        "warn": "#FF9F0A",
        "conn-ok": "#30D158",
        "conn-warn": "#FF9F0A",
        "conn-down": "#98989D",
        "code-bg": "#2C2C2E",
        "scrim": "rgba(0, 0, 0, 0.48)",
        "chart-bar": "#FF9F0A",
        "chart-bar-strong": "#FFB340",
        "chart-grid": "rgba(235, 235, 245, 0.12)",
        "chart-axis": "rgba(235, 235, 245, 0.60)",
        "series-1": "#FF453A",
        "series-2": "#30D158",
        "series-3": "#FF9F0A",
        "series-4": "#0A84FF",
        "series-5": "#BF5AF2",
        "series-6": "#FF375F",
        "swatch-terracotta": "#FF9F0A",
        "swatch-forest": "#30D158",
        "swatch-dusk": "#5E5CE6"
    ]

    static func adjusted(_ token: String, dark: Bool) -> String {
        if token == "bg" {
            #if os(macOS)
            return dark ? "#1E1E1E" : "#FFFFFF"
            #else
            return dark ? "#000000" : "#F2F2F7"
            #endif
        }
        if token == "surface" || token == "panel" {
            #if os(macOS)
            return dark ? "#2C2C2E" : "#FFFFFF"
            #else
            return dark ? "#1C1C1E" : "#FFFFFF"
            #endif
        }
        if token == "panel-2" || token == "surface-soft" || token == "card-bg" || token == "bg-soft" || token == "code-bg" {
            #if os(macOS)
            return dark ? "#1C1C1E" : "#F2F2F7"
            #else
            return dark ? "#2C2C2E" : "#F2F2F7"
            #endif
        }
        if let value = dark ? darkTokens[token] : lightTokens[token] {
            return value
        }
        return dark ? "#FFFFFF" : "#000000"
    }
}

private struct CtrlPaletteEnvironmentKey: EnvironmentKey {
    static let defaultValue: CtrlPalette = .candy
}

private struct CtrlDarkEnvironmentKey: EnvironmentKey {
    static let defaultValue: Bool = false
}

extension EnvironmentValues {
    var ctrlPalette: CtrlPalette {
        get { self[CtrlPaletteEnvironmentKey.self] }
        set { self[CtrlPaletteEnvironmentKey.self] = newValue }
    }

    var ctrlDark: Bool {
        get { self[CtrlDarkEnvironmentKey.self] }
        set { self[CtrlDarkEnvironmentKey.self] = newValue }
    }
}

enum CtrlDesign {
    static func color(_ token: String, palette: CtrlPalette, dark: Bool) -> Color {
        CtrlThemeColor.color(token: token, palette: palette, dark: dark)
    }

    static func page(palette: CtrlPalette, dark: Bool) -> Color {
        CtrlThemeColor.color(token: "bg", palette: palette, dark: dark)
    }

    static func sidebar(palette: CtrlPalette, dark: Bool) -> Color {
        CtrlThemeColor.color(token: "bg-soft", palette: palette, dark: dark)
    }

    static func card(palette: CtrlPalette, dark: Bool) -> Color {
        CtrlThemeColor.color(token: "surface", palette: palette, dark: dark)
    }

    static func inset(palette: CtrlPalette, dark: Bool) -> Color {
        CtrlThemeColor.color(token: "panel-2", palette: palette, dark: dark)
    }

    static func wash(_ token: String, _ alpha: Double, palette: CtrlPalette, dark: Bool) -> Color {
        color(token, palette: palette, dark: dark).opacity(min(1.0, dark ? alpha * 1.25 : alpha))
    }

    static func shadow(palette: CtrlPalette, dark: Bool, strong: Bool = false) -> Color {
        dark
            ? Color.black.opacity(strong ? 0.45 : 0.28)
            : Color.black.opacity(strong ? 0.14 : 0.07)
    }

    static var easeOut: Animation {
        .snappy(duration: 0.28)
    }

    static var easeSoft: Animation {
        .smooth(duration: 0.32)
    }

    static var quick: Animation {
        .snappy(duration: 0.16)
    }

    static func space(_ key: String) -> CGFloat {
        CGFloat(CtrlDesignTokens.spacing[key] ?? 8)
    }

    static func radius(_ key: String) -> CGFloat {
        CGFloat(CtrlDesignTokens.radius[key] ?? 12)
    }

    static func font(_ key: String) -> Font {
        switch key {
        case "title":
            return .system(.title3, design: .default, weight: .semibold)
        case "body", "read":
            return .system(.body, design: .default)
        case "small":
            return .system(.subheadline, design: .default)
        case "micro":
            return .system(.caption, design: .default)
        default:
            return .system(.body, design: .default)
        }
    }

    static func mono(_ size: CGFloat = 12) -> Font {
        if size <= 10 {
            return .system(.caption2, design: .monospaced)
        }
        if size <= 12 {
            return .system(.footnote, design: .monospaced)
        }
        return .system(.subheadline, design: .monospaced)
    }

    static func animation(reduceMotion: Bool, _ animation: Animation = CtrlDesign.easeOut) -> Animation? {
        reduceMotion ? nil : animation
    }

    static func transition(reduceMotion: Bool) -> AnyTransition {
        reduceMotion ? .identity : .opacity
    }

    static func token(for authState: CtrlAuthState) -> String {
        switch authState {
        case .authenticated:
            return "conn-ok"
        case .checking:
            return "conn-warn"
        case .required, .failed:
            return "danger"
        case .unknown:
            return "conn-down"
        }
    }

    static func token(for sseState: SSEState) -> String {
        switch sseState {
        case .connected:
            return "conn-ok"
        case .connecting, .reconnecting:
            return "conn-warn"
        case .disconnected:
            return "conn-down"
        }
    }
}
#else
enum CtrlDesignFallback {
    static let available = false
}
#endif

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
        let theme = CtrlDesignTokens.theme(palette: palette.rawValue, dark: dark)
        let raw = theme[token] ?? theme["fg"] ?? "#1B1922"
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
                self.init(
                    .sRGB,
                    red: red / 255.0,
                    green: green / 255.0,
                    blue: blue / 255.0,
                    opacity: alpha
                )
                return
            }
            self.init(.sRGB, red: 0.5, green: 0.5, blue: 0.5, opacity: 1)
            return
        }
        self.init(hex: raw)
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
        Color(token: token, palette: palette, dark: dark)
    }

    static func page(palette: CtrlPalette, dark: Bool) -> Color {
        dark ? color("bg", palette: palette, dark: dark) : color("bg-soft", palette: palette, dark: dark)
    }

    static func sidebar(palette: CtrlPalette, dark: Bool) -> Color {
        color("surface", palette: palette, dark: dark)
    }

    static func card(palette: CtrlPalette, dark: Bool) -> Color {
        color("surface", palette: palette, dark: dark)
    }

    static func inset(palette: CtrlPalette, dark: Bool) -> Color {
        color(dark ? "panel-2" : "surface-soft", palette: palette, dark: dark)
    }

    static func wash(_ token: String, _ alpha: Double, palette: CtrlPalette, dark: Bool) -> Color {
        color(token, palette: palette, dark: dark).opacity(min(1.0, dark ? alpha * 1.35 : alpha))
    }

    static func shadow(palette: CtrlPalette, dark: Bool, strong: Bool = false) -> Color {
        dark
            ? Color.black.opacity(strong ? 0.48 : 0.30)
            : Color.black.opacity(strong ? 0.12 : 0.06)
    }

    static var easeOut: Animation {
        .timingCurve(0.2, 0.7, 0.3, 1, duration: 0.22)
    }

    static var easeSoft: Animation {
        .timingCurve(0.33, 1, 0.68, 1, duration: 0.28)
    }

    static var quick: Animation {
        .timingCurve(0.2, 0.7, 0.3, 1, duration: 0.12)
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
            return .system(.headline, design: .default, weight: .semibold)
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
            return .system(.caption, design: .monospaced)
        }
        return .system(.footnote, design: .monospaced)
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

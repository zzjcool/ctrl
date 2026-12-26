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

    init(token: String, scheme: ColorScheme) {
        let dark = scheme == .dark
        let theme = CtrlDesignTokens.theme(dark: dark)
        let raw = theme[token] ?? CtrlDesignTokens.theme(dark: dark)["fg"] ?? "#1B1922"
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

enum CtrlDesign {
    static func color(_ token: String, scheme: ColorScheme) -> Color {
        Color(token: token, scheme: scheme)
    }

    static func space(_ key: String) -> CGFloat {
        CGFloat(CtrlDesignTokens.spacing[key] ?? 8)
    }

    static func radius(_ key: String) -> CGFloat {
        CGFloat(CtrlDesignTokens.radius[key] ?? 12)
    }

    static func font(_ key: String) -> Font {
        let size = CGFloat(CtrlDesignTokens.typography[key] ?? 16)
        switch key {
        case "title":
            return .system(size: size, weight: .semibold)
        case "micro", "small":
            return .system(size: size, weight: .regular)
        default:
            return .system(size: size, weight: .regular)
        }
    }

    static func mono(_ size: CGFloat = 12) -> Font {
        .system(size: size, weight: .regular, design: .monospaced)
    }
}
#else
enum CtrlDesignFallback {
    static let available = false
}
#endif

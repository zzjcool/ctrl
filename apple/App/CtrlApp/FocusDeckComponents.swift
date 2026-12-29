#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

enum FocusDeckText {
    static func text(_ key: String, language: CtrlLanguage) -> String {
        CtrlStrings.text(key, language: language)
    }

    static func pick(_ language: CtrlLanguage, zh: String, en: String) -> String {
        language == .zhCN ? zh : en
    }
}

enum FocusDeckMetrics {
    static let topbarHeight: CGFloat = 45
    static let horizontalPadding: CGFloat = 16
    static let sectionSpacing: CGFloat = 12
    static let cardRadius: CGFloat = 16
    static let cardBorder: CGFloat = 1
    static let tabHeight: CGFloat = 44
}

struct FocusFlatButtonStyle: ButtonStyle {
    enum Kind {
        case primary
        case secondary
        case quiet
        case danger
    }

    var kind: Kind = .secondary
    var height: CGFloat = 36
    var minWidth: CGFloat? = nil
    var horizontalPadding: CGFloat = 12
    var fontSize: CGFloat = 14
    var fontWeight: Font.Weight? = nil
    var radius: CGFloat = 8
    var fullWidth: Bool = false
    var alignment: Alignment = .center

    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        configuration.label
            .font(.system(size: fontSize, weight: fontWeight ?? (kind == .primary ? .semibold : .medium)))
            .foregroundStyle(foregroundColor)
            .lineLimit(1)
            .padding(.horizontal, horizontalPadding)
            .frame(minWidth: minWidth, minHeight: height, alignment: alignment)
            .frame(maxWidth: fullWidth ? .infinity : nil, alignment: alignment)
            .background(shape.fill(backgroundColor(pressed: configuration.isPressed)))
            .overlay(shape.strokeBorder(borderColor, lineWidth: borderWidth))
            .contentShape(shape)
            .opacity(isEnabled ? 1 : 0.5)
    }

    private var foregroundColor: Color {
        switch kind {
        case .primary:
            return Color.white
        case .secondary:
            return CtrlDesign.color("fg", palette: palette, dark: dark)
        case .quiet:
            return CtrlDesign.color("fg-muted", palette: palette, dark: dark)
        case .danger:
            return CtrlDesign.color("danger", palette: palette, dark: dark)
        }
    }

    private func backgroundColor(pressed: Bool) -> Color {
        switch kind {
        case .primary:
            return CtrlDesign.color("accent", palette: palette, dark: dark).opacity(pressed ? 0.84 : 1)
        case .secondary:
            return pressed ? CtrlDesign.inset(palette: palette, dark: dark) : Color.clear
        case .quiet:
            return pressed ? CtrlDesign.inset(palette: palette, dark: dark) : Color.clear
        case .danger:
            return pressed
                ? CtrlDesign.color("danger", palette: palette, dark: dark).opacity(dark ? 0.18 : 0.08)
                : Color.clear
        }
    }

    private var borderColor: Color {
        switch kind {
        case .primary:
            return CtrlDesign.color("accent", palette: palette, dark: dark)
        case .secondary:
            return CtrlDesign.color("line-strong", palette: palette, dark: dark)
        case .quiet:
            return Color.clear
        case .danger:
            return CtrlDesign.color("danger", palette: palette, dark: dark)
        }
    }

    private var borderWidth: CGFloat {
        kind == .quiet ? 0 : 1
    }
}

struct FocusFieldSurface: ViewModifier {
    var height: CGFloat? = 36
    var radius: CGFloat = 8
    var borderToken: String = "line-strong"

    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        content
            .padding(.horizontal, 12)
            .frame(minHeight: height ?? 0)
            .background(shape.fill(CtrlDesign.page(palette: palette, dark: dark)))
            .overlay(shape.strokeBorder(CtrlDesign.color(borderToken, palette: palette, dark: dark), lineWidth: 1))
    }
}

extension View {
    func focusFieldSurface(height: CGFloat? = 36, radius: CGFloat = 8, borderToken: String = "line-strong") -> some View {
        modifier(FocusFieldSurface(height: height, radius: radius, borderToken: borderToken))
    }
}

struct FocusSectionCard<Content: View>: View {
    var title: String? = nil
    var count: String? = nil
    var copyAction: (() -> Void)? = nil
    var copyLabel: String? = nil
    var copyA11yLabel: String? = nil
    var content: () -> Content

    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    init(
        title: String? = nil,
        count: String? = nil,
        copyAction: (() -> Void)? = nil,
        copyLabel: String? = nil,
        copyA11yLabel: String? = nil,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.title = title
        self.count = count
        self.copyAction = copyAction
        self.copyLabel = copyLabel
        self.copyA11yLabel = copyA11yLabel
        self.content = content
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: FocusDeckMetrics.cardRadius, style: .continuous)
        VStack(alignment: .leading, spacing: 8) {
            if title != nil || copyAction != nil {
                HStack(alignment: .center, spacing: 8) {
                    if let title {
                        Text(title)
                            .font(.system(size: 12, weight: .semibold))
                            .tracking(0.4)
                            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                            .lineLimit(1)
                    }
                    if let count {
                        Text(count)
                            .font(.system(size: 12, weight: .regular, design: .monospaced))
                            .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    if let copyAction {
                        Button(action: copyAction) {
                            Text(copyLabel ?? CtrlStrings.text("deck.copy", language: .zhCN))
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                                .padding(.horizontal, 4)
                                .frame(minHeight: 32)
                                .frame(minWidth: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(Text(copyA11yLabel ?? copyLabel ?? CtrlStrings.text("deck.copy", language: .zhCN)))
                    }
                }
            }
            content()
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(shape.fill(CtrlDesign.page(palette: palette, dark: dark)))
        .overlay(
            shape.strokeBorder(
                CtrlDesign.color("line-strong", palette: palette, dark: dark),
                lineWidth: FocusDeckMetrics.cardBorder
            )
            .allowsHitTesting(false)
        )
        .clipShape(shape)
    }
}

struct FocusInlineTextView: View {
    let raw: String
    var fontSize: CGFloat = 14
    var weight: Font.Weight = .regular
    var colorToken: String = "fg-body"
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        Text(
            FocusInlineMarkdown.attributed(
                raw,
                fontSize: fontSize,
                weight: weight,
                palette: palette,
                dark: dark
            )
        )
        .font(.system(size: fontSize, weight: weight))
        .foregroundStyle(CtrlDesign.color(colorToken, palette: palette, dark: dark))
        .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
        .textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

enum FocusInlineMarkdown {
    static func attributed(
        _ raw: String,
        fontSize: CGFloat,
        weight: Font.Weight = .regular,
        inlineCodeSize: CGFloat? = nil,
        palette: CtrlPalette,
        dark: Bool
    ) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        var attributed = (try? AttributedString(markdown: raw, options: options)) ?? AttributedString(raw)
        let codeSize = inlineCodeSize ?? max(11, fontSize - 3)
        let snapshot = Array(attributed.runs)
        for run in snapshot {
            let intent = run.inlinePresentationIntent
            if intent?.contains(.code) == true {
                attributed[run.range].font = .system(size: codeSize, design: .monospaced)
                attributed[run.range].backgroundColor = CtrlDesign.inset(palette: palette, dark: dark)
                attributed[run.range].foregroundColor = CtrlDesign.color("fg-body", palette: palette, dark: dark)
            } else if intent?.contains(.stronglyEmphasized) == true {
                attributed[run.range].font = .system(size: fontSize, weight: .semibold)
                attributed[run.range].foregroundColor = CtrlDesign.color("fg", palette: palette, dark: dark)
            } else if intent?.contains(.emphasized) == true {
                attributed[run.range].font = .system(size: fontSize).italic()
            }
            if run.link != nil {
                attributed[run.range].foregroundColor = CtrlDesign.color("accent", palette: palette, dark: dark)
            }
        }
        return attributed
    }
}

struct FocusMarkdownView: View {
    let text: String
    var fontSize: CGFloat = 16
    var lineHeightFactor: CGFloat = 1.7
    var headingSize: CGFloat = 17
    var inlineCodeSize: CGFloat = 13
    var fenceFontSize: CGFloat = 12.5
    var blockSpacing: CGFloat = 8
    var language: CtrlLanguage = .zhCN

    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private var lineSpacingValue: CGFloat {
        max(0, fontSize * (lineHeightFactor - 1.2))
    }

    var body: some View {
        let blocks = FocusMarkdownBlock.parse(text)
        VStack(alignment: .leading, spacing: blockSpacing) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                blockView(block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func blockView(_ block: FocusMarkdownBlock) -> some View {
        switch block {
        case .heading(let level, let content):
            Text(
                FocusInlineMarkdown.attributed(
                    content,
                    fontSize: headingFontSize(level),
                    weight: .semibold,
                    inlineCodeSize: max(12, headingFontSize(level) - 3),
                    palette: palette,
                    dark: dark
                )
            )
            .font(.system(size: headingFontSize(level), weight: .semibold))
            .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, level <= 2 ? 4 : 0)
        case .paragraph(let content):
            Text(
                FocusInlineMarkdown.attributed(
                    content,
                    fontSize: fontSize,
                    inlineCodeSize: inlineCodeSize,
                    palette: palette,
                    dark: dark
                )
            )
            .font(.system(size: fontSize))
            .lineSpacing(lineSpacingValue)
            .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
            .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
        case .listItem(let marker, let content, let level):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(marker)
                    .font(.system(size: fontSize, weight: .medium))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .frame(minWidth: 16, alignment: .leading)
                    .accessibilityHidden(true)
                Text(
                    FocusInlineMarkdown.attributed(
                        content,
                        fontSize: fontSize,
                        inlineCodeSize: inlineCodeSize,
                        palette: palette,
                        dark: dark
                    )
                )
                .font(.system(size: fontSize))
                .lineSpacing(lineSpacingValue)
                .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, CGFloat(level) * 16)
        case .quote(let content):
            Text(
                FocusInlineMarkdown.attributed(
                    content,
                    fontSize: fontSize,
                    inlineCodeSize: inlineCodeSize,
                    palette: palette,
                    dark: dark
                )
            )
            .font(.system(size: fontSize))
            .lineSpacing(lineSpacingValue)
            .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.leading, 12)
            .padding(.vertical, 2)
            .overlay(alignment: .leading) {
                Rectangle()
                    .fill(CtrlDesign.color("line-strong", palette: palette, dark: dark))
                    .frame(width: 2)
            }
        case .code(let codeLanguage, let code):
            FocusCodeBlockView(
                language: codeLanguage,
                code: code,
                fontSize: fenceFontSize,
                copyLabel: CtrlStrings.text("deck.copy", language: self.language),
                copiedLabel: CtrlStrings.text("deck.copied", language: self.language)
            )
        case .rule:
            Rectangle()
                .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                .frame(height: 1)
        }
    }

    private func headingFontSize(_ level: Int) -> CGFloat {
        switch level {
        case 1:
            return headingSize + 3
        case 2:
            return headingSize
        case 3:
            return max(14, headingSize - 2)
        default:
            return max(13, headingSize - 3)
        }
    }
}

private struct FocusCodeBlockView: View {
    let language: String
    let code: String
    let fontSize: CGFloat
    let copyLabel: String
    let copiedLabel: String

    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var copied = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(language.isEmpty ? "code" : language)
                    .font(.system(size: 12, weight: .medium, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .lineLimit(1)
                Spacer(minLength: 4)
                Button {
                    CtrlPasteboard.copy(code)
                    copied = true
                    Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 1_400_000_000)
                        copied = false
                    }
                } label: {
                    Text(copied ? copiedLabel : copyLabel)
                        .font(.system(size: 12, weight: .medium, design: .monospaced))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .padding(.horizontal, 8)
                        .frame(minHeight: 28)
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(copyLabel))
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 4)
            .frame(minHeight: 36)

            Rectangle()
                .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                .frame(height: 1)

            ScrollView(.horizontal, showsIndicators: false) {
                Text(code)
                    .font(.system(size: fontSize, design: .monospaced))
                    .lineSpacing(4)
                    .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                    .textSelection(.enabled)
                    .fixedSize(horizontal: true, vertical: false)
                    .padding(12)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(shape.fill(CtrlDesign.inset(palette: palette, dark: dark)))
        .clipShape(shape)
    }
}

enum FocusMarkdownBlock {
    case heading(Int, String)
    case paragraph(String)
    case listItem(marker: String, text: String, level: Int)
    case quote(String)
    case code(language: String, code: String)
    case rule

    static func parse(_ raw: String) -> [FocusMarkdownBlock] {
        let normalized = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        var blocks: [FocusMarkdownBlock] = []
        var paragraphLines: [String] = []
        var codeLines: [String] = []
        var inCode = false
        var fenceMarker = ""
        var codeLanguage = ""

        func flushParagraph() {
            guard !paragraphLines.isEmpty else { return }
            blocks.append(.paragraph(paragraphLines.joined(separator: "\n")))
            paragraphLines = []
        }

        for line in normalized.components(separatedBy: "\n") {
            if inCode {
                let trimmed = line.trimmingCharacters(in: .whitespaces)
                if trimmed.hasPrefix(fenceMarker) {
                    blocks.append(.code(language: codeLanguage, code: codeLines.joined(separator: "\n")))
                    codeLines = []
                    codeLanguage = ""
                    fenceMarker = ""
                    inCode = false
                } else {
                    codeLines.append(line)
                }
                continue
            }

            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                let marker = String(trimmed.prefix(while: { $0 == "`" || $0 == "~" }))
                if marker.count >= 3 {
                    flushParagraph()
                    inCode = true
                    fenceMarker = marker
                    codeLanguage = String(trimmed.dropFirst(marker.count)).trimmingCharacters(in: .whitespaces)
                    codeLines = []
                    continue
                }
            }
            if trimmed.isEmpty {
                flushParagraph()
                continue
            }
            if trimmed.hasPrefix("#") {
                let hashes = trimmed.prefix(while: { $0 == "#" })
                if hashes.count >= 1 && hashes.count <= 6 {
                    let rest = trimmed.dropFirst(hashes.count).trimmingCharacters(in: .whitespaces)
                    if !rest.isEmpty {
                        flushParagraph()
                        blocks.append(.heading(min(hashes.count, 4), rest))
                        continue
                    }
                }
            }
            if trimmed == "---" || trimmed == "***" || trimmed == "___" {
                flushParagraph()
                blocks.append(.rule)
                continue
            }
            if trimmed.hasPrefix(">") {
                let rest = trimmed.dropFirst().trimmingCharacters(in: .whitespaces)
                flushParagraph()
                if !rest.isEmpty {
                    blocks.append(.quote(rest))
                }
                continue
            }

            let leading = line.prefix(while: { $0 == " " || $0 == "\t" })
            let indentWidth = leading.reduce(0) { $0 + ($1 == "\t" ? 4 : 1) }
            let content = String(line.dropFirst(leading.count))
            if content.hasPrefix("- ") || content.hasPrefix("* ") || content.hasPrefix("+ ") {
                flushParagraph()
                var rest = String(content.dropFirst(2))
                var marker = "•"
                if rest.hasPrefix("[ ] ") {
                    marker = "☐"
                    rest = String(rest.dropFirst(4))
                } else if rest.lowercased().hasPrefix("[x] ") {
                    marker = "☑"
                    rest = String(rest.dropFirst(4))
                }
                blocks.append(.listItem(marker: marker, text: rest, level: min(indentWidth / 2, 3)))
                continue
            }
            if let match = content.range(of: #"^\d+[.)]\s+"#, options: .regularExpression) {
                let marker = String(content[content.startIndex..<match.upperBound])
                    .trimmingCharacters(in: .whitespaces)
                let rest = String(content[match.upperBound...])
                flushParagraph()
                blocks.append(.listItem(marker: marker, text: rest, level: min(indentWidth / 2, 3)))
                continue
            }
            paragraphLines.append(trimmed)
        }
        if inCode {
            blocks.append(.code(language: codeLanguage, code: codeLines.joined(separator: "\n")))
        }
        flushParagraph()
        return blocks
    }
}
#else
struct FocusDeckComponentsPlaceholder {}
#endif

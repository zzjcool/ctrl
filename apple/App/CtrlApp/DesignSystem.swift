#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

extension CtrlDesign {
    static let s1: CGFloat = 4
    static let s2: CGFloat = 8
    static let s3: CGFloat = 12
    static let s4: CGFloat = 16
    static let s5: CGFloat = 24
    static let s6: CGFloat = 32
    static let s7: CGFloat = 48
    static let s8: CGFloat = 64

    static let rXS: CGFloat = 8
    static let rSM: CGFloat = 12
    static let rMD: CGFloat = 16
    static let rLG: CGFloat = 24
    static let rSheet: CGFloat = 20

    static let controlHeight: CGFloat = 44
    static let controlLarge: CGFloat = 50
    static let icon: CGFloat = 18
    static let iconCompact: CGFloat = 16
    static let iconTiny: CGFloat = 12
    static let contentMax: CGFloat = 820
    static let focusListWidth: CGFloat = 344
    static let pagePadding: CGFloat = {
        #if os(macOS)
        return 24
        #else
        return 16
        #endif
    }()
    static let listPadding: CGFloat = 16
}

enum CtrlTextStyle: Hashable {
    case display
    case brand
    case title
    case heading
    case body
    case bodyMedium
    case read
    case small
    case smallMedium
    case smallSemibold
    case micro
    case microMedium
    case microSemibold
    case tiny
    case tinyMedium
    case eyebrow
    case mono
    case monoMedium
    case monoSmall
    case monoTitle
    case monoMeta
    case code

    var size: CGFloat {
        switch self {
        case .display:
            return 26
        case .brand:
            return 21
        case .title:
            return 20
        case .heading:
            return 17
        case .body, .bodyMedium, .read:
            return 16
        case .small, .smallMedium, .smallSemibold:
            return 14
        case .micro, .microMedium, .microSemibold:
            return 12
        case .tiny, .tinyMedium, .eyebrow:
            return 11
        case .mono, .monoMedium:
            return 14
        case .monoSmall, .code:
            return 12
        case .monoMeta:
            return 11
        case .monoTitle:
            return 24
        }
    }

    var weight: Font.Weight {
        switch self {
        case .display, .brand:
            return .bold
        case .title, .heading, .smallSemibold, .microSemibold, .eyebrow, .monoTitle:
            return .semibold
        case .bodyMedium, .smallMedium, .microMedium, .tinyMedium, .monoMedium:
            return .medium
        case .body, .read, .small, .micro, .tiny, .mono, .monoSmall, .monoMeta, .code:
            return .regular
        }
    }

    var design: Font.Design {
        switch self {
        case .mono, .monoMedium, .monoSmall, .monoTitle, .monoMeta, .code:
            return .monospaced
        default:
            return .default
        }
    }

    var lineSpacing: CGFloat {
        switch self {
        case .read:
            return 4
        case .body, .bodyMedium:
            return 2
        case .small, .smallMedium, .smallSemibold:
            return 2
        case .mono, .monoMedium, .code:
            return 2
        default:
            return 0
        }
    }

    var textStyle: Font.TextStyle {
        switch self {
        case .display:
            return .title
        case .brand:
            return .title2
        case .title:
            return .title3
        case .heading:
            return .headline
        case .body, .bodyMedium, .read:
            return .body
        case .small, .smallMedium, .smallSemibold:
            return .subheadline
        case .micro, .microMedium, .microSemibold:
            return .caption
        case .tiny, .tinyMedium, .eyebrow:
            return .caption2
        case .mono, .monoMedium:
            return .subheadline
        case .monoSmall, .code:
            return .footnote
        case .monoMeta:
            return .caption2
        case .monoTitle:
            return .title2
        }
    }

    var font: Font {
        .system(textStyle, design: design, weight: weight)
    }

    func scaledSize(for dynamicTypeSize: DynamicTypeSize) -> CGFloat {
        #if os(iOS)
        let factor: CGFloat
        switch dynamicTypeSize {
        case .xSmall:
            factor = 0.86
        case .small:
            factor = 0.92
        case .medium:
            factor = 0.96
        case .large:
            factor = 1.0
        case .xLarge:
            factor = 1.1
        case .xxLarge:
            factor = 1.2
        case .xxxLarge:
            factor = 1.3
        case .accessibility1:
            factor = 1.45
        case .accessibility2:
            factor = 1.6
        case .accessibility3:
            factor = 1.75
        case .accessibility4:
            factor = 1.9
        case .accessibility5:
            factor = 2.05
        @unknown default:
            factor = 1.0
        }
        return (size * factor).rounded()
        #else
        return size
        #endif
    }
}

private struct CtrlFontModifier: ViewModifier {
    let style: CtrlTextStyle

    func body(content: Content) -> some View {
        content
            .font(style.font)
            .lineSpacing(style.lineSpacing)
    }
}

extension View {
    func ctrlFont(_ style: CtrlTextStyle) -> some View {
        modifier(CtrlFontModifier(style: style))
    }

    func ctrlSymbol(size: CGFloat = CtrlDesign.icon, weight: Font.Weight = .regular) -> some View {
        font(.system(size: size, weight: weight))
    }
}

struct CtrlHairline: View {
    var vertical: Bool = false
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        Rectangle()
            .fill(CtrlDesign.color("line", palette: palette, dark: dark))
            .frame(width: vertical ? 0.5 : nil, height: vertical ? nil : 0.5)
            .accessibilityHidden(true)
    }
}

enum CtrlGlassStyle {
    case regular
    case clear
}

enum CtrlGlassButtonKind {
    case standard
    case prominent
    case tinted(String)
}

enum CtrlGlassRuntime {
    static var snapshotFallback: Bool {
        ProcessInfo.processInfo.environment["CTRL_SNAPSHOT_GLASS_FALLBACK"] == "1"
    }
}

struct CtrlGlassSurface<S: InsettableShape>: ViewModifier {
    let shape: S
    var style: CtrlGlassStyle = .regular
    var tint: Color? = nil
    var interactive: Bool = false
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    func body(content: Content) -> some View {
        if #available(iOS 26.0, macOS 26.0, *), !CtrlGlassRuntime.snapshotFallback, !reduceTransparency {
            content.glassEffect(resolvedGlass, in: shape)
        } else {
            content
                .background {
                    ZStack {
                        if reduceTransparency {
                            shape.fill(CtrlDesign.card(palette: palette, dark: dark))
                        } else {
                            shape.fill(.regularMaterial)
                        }
                        if let tint {
                            shape.fill(tint.opacity(reduceTransparency ? 0.14 : 0.45))
                        }
                        shape.fill(Color.white.opacity(0.03))
                    }
                }
                .overlay(
                    shape.strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
                        .allowsHitTesting(false)
                )
        }
    }

    @available(iOS 26.0, macOS 26.0, *)
    private var resolvedGlass: Glass {
        var glass: Glass = style == .clear ? .clear : .regular
        if let tint {
            glass = glass.tint(tint)
        }
        if interactive {
            glass = glass.interactive(true)
        }
        return glass
    }
}

struct CtrlGlassContainer<Content: View>: View {
    var spacing: CGFloat?
    let content: () -> Content
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    init(spacing: CGFloat? = nil, @ViewBuilder content: @escaping () -> Content) {
        self.spacing = spacing
        self.content = content
    }

    var body: some View {
        if #available(iOS 26.0, macOS 26.0, *), !reduceTransparency {
            GlassEffectContainer(spacing: spacing, content: content)
        } else {
            content()
        }
    }
}

struct CtrlNativeGlassButtonModifier: ViewModifier {
    let kind: CtrlGlassButtonKind
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    func body(content: Content) -> some View {
        if #available(iOS 26.0, macOS 26.0, *), !CtrlGlassRuntime.snapshotFallback, !reduceTransparency {
            switch kind {
            case .standard:
                content.buttonStyle(.glass)
            case .prominent:
                content.buttonStyle(.glassProminent)
            case .tinted(let token):
                content.buttonStyle(.glassProminent)
                    .tint(CtrlDesign.color(token, palette: palette, dark: dark))
            }
        } else {
            switch kind {
            case .standard:
                content.buttonStyle(CtrlSecondaryButtonStyle(palette: palette, dark: dark))
            case .prominent:
                content.buttonStyle(CtrlPrimaryButtonStyle(palette: palette, dark: dark))
            case .tinted(let token):
                content.buttonStyle(.borderedProminent)
                    .tint(CtrlDesign.color(token, palette: palette, dark: dark))
            }
        }
    }
}

extension View {
    func ctrlGlass(
        radius: CGFloat = CtrlDesign.rMD,
        style: CtrlGlassStyle = .regular,
        tint: Color? = nil,
        interactive: Bool = false
    ) -> some View {
        modifier(
            CtrlGlassSurface(
                shape: RoundedRectangle(cornerRadius: radius, style: .continuous),
                style: style,
                tint: tint,
                interactive: interactive
            )
        )
    }

    func ctrlGlassCapsule(
        style: CtrlGlassStyle = .regular,
        tint: Color? = nil,
        interactive: Bool = false
    ) -> some View {
        modifier(CtrlGlassSurface(shape: Capsule(), style: style, tint: tint, interactive: interactive))
    }

    func ctrlGlassCircle(
        style: CtrlGlassStyle = .regular,
        tint: Color? = nil,
        interactive: Bool = false
    ) -> some View {
        modifier(CtrlGlassSurface(shape: Circle(), style: style, tint: tint, interactive: interactive))
    }

    func ctrlNativeGlassButton(_ kind: CtrlGlassButtonKind = .standard) -> some View {
        modifier(CtrlNativeGlassButtonModifier(kind: kind))
    }

    func ctrlGlassInteractiveCircle() -> some View {
        modifier(CtrlGlassSurface(shape: Circle(), style: .regular, interactive: true))
    }

    func ctrlGlassInteractiveCapsule() -> some View {
        modifier(CtrlGlassSurface(shape: Capsule(), style: .regular, interactive: true))
    }

    func ctrlGlassInteractiveRounded(radius: CGFloat = 12) -> some View {
        modifier(
            CtrlGlassSurface(
                shape: RoundedRectangle(cornerRadius: radius, style: .continuous),
                style: .regular,
                interactive: true
            )
        )
    }
}

struct CtrlStatusDot: View {
    let token: String
    var size: CGFloat = 8
    var pulsing: Bool = false
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dim = false

    var body: some View {
        Circle()
            .fill(CtrlDesign.color(token, palette: palette, dark: dark))
            .frame(width: size, height: size)
            .opacity(pulsing && !reduceMotion && dim ? 0.38 : 1)
            .animation(
                pulsing && !reduceMotion
                    ? .easeInOut(duration: 0.75).repeatForever(autoreverses: true)
                    : nil,
                value: dim
            )
            .onAppear {
                if pulsing && !reduceMotion {
                    dim = true
                }
            }
            .accessibilityHidden(true)
    }
}

struct CtrlPressButtonStyle: ButtonStyle {
    let palette: CtrlPalette
    let dark: Bool
    var radius: CGFloat = CtrlDesign.rXS

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                configuration.isPressed
                    ? CtrlDesign.wash("fg", 0.06, palette: palette, dark: dark)
                    : Color.clear
            )
            .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
            .opacity(configuration.isPressed ? 0.82 : 1)
    }
}

struct CtrlEnabledDim: ViewModifier {
    @Environment(\.isEnabled) private var isEnabled

    func body(content: Content) -> some View {
        content.opacity(isEnabled ? 1 : 0.42)
    }
}

struct CtrlPrimaryButtonStyle: ButtonStyle {
    let palette: CtrlPalette
    let dark: Bool
    var radius: CGFloat = CtrlDesign.rSM
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        let accent = CtrlDesign.color("accent", palette: palette, dark: dark)
        configuration.label
            .ctrlFont(.bodyMedium)
            .fontWeight(.semibold)
            .foregroundStyle(CtrlDesign.color("on-accent", palette: palette, dark: dark))
            .padding(.horizontal, CtrlDesign.s4)
            .frame(maxWidth: .infinity, minHeight: CtrlDesign.controlLarge)
            .modifier(
                CtrlGlassSurface(
                    shape: RoundedRectangle(cornerRadius: radius, style: .continuous),
                    style: .regular,
                    tint: accent,
                    interactive: true
                )
            )
            .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.985 : 1)
            .animation(reduceMotion ? nil : CtrlDesign.quick, value: configuration.isPressed)
            .opacity(isEnabled ? 1 : 0.5)
    }
}

struct CtrlSecondaryButtonStyle: ButtonStyle {
    let palette: CtrlPalette
    let dark: Bool
    var fullWidth: Bool = false
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .ctrlFont(.smallMedium)
            .fontWeight(.medium)
            .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            .padding(.horizontal, CtrlDesign.s4)
            .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: CtrlDesign.controlHeight)
            .modifier(
                CtrlGlassSurface(
                    shape: RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous),
                    style: .regular,
                    interactive: true
                )
            )
            .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous))
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.985 : 1)
            .animation(reduceMotion ? nil : CtrlDesign.quick, value: configuration.isPressed)
            .opacity(isEnabled ? 1 : 0.5)
    }
}

struct CtrlTextButtonStyle: ButtonStyle {
    let palette: CtrlPalette
    let dark: Bool
    var token: String = "accent"

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .ctrlFont(.smallMedium)
            .foregroundStyle(CtrlDesign.color(token, palette: palette, dark: dark))
            .padding(.horizontal, CtrlDesign.s2)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
            .opacity(configuration.isPressed ? 0.6 : 1)
            .modifier(CtrlEnabledDim())
    }
}

struct CtrlCardButtonStyle: ButtonStyle {
    let palette: CtrlPalette
    let dark: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                configuration.isPressed
                    ? CtrlDesign.inset(palette: palette, dark: dark)
                    : CtrlDesign.card(palette: palette, dark: dark)
            )
            .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.rMD, style: .continuous))
            .opacity(configuration.isPressed ? 0.94 : 1)
    }
}

struct CtrlIconButton: View {
    let systemName: String
    let accessibilityLabel: String
    var token: String = "fg-dim"
    var size: CGFloat = 16
    let action: () -> Void
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .ctrlSymbol(size: size, weight: .medium)
                .symbolRenderingMode(.hierarchical)
                .foregroundStyle(CtrlDesign.color(token, palette: palette, dark: dark))
                .frame(width: 36, height: 36)
                .ctrlGlassCircle(interactive: true)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(CtrlPressButtonStyle(palette: palette, dark: dark, radius: 22))
        .accessibilityLabel(Text(accessibilityLabel))
    }
}

struct CtrlCard<Content: View>: View {
    var fill: String = "surface"
    var padding: CGFloat = CtrlDesign.s4
    var radius: CGFloat = CtrlDesign.rMD
    var elevated: Bool = true
    let content: () -> Content
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    init(
        fill: String = "surface",
        padding: CGFloat = CtrlDesign.s4,
        radius: CGFloat = CtrlDesign.rMD,
        elevated: Bool = true,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.fill = fill
        self.padding = padding
        self.radius = radius
        self.elevated = elevated
        self.content = content
    }

    private var isTransparent: Bool {
        fill == "clear"
    }

    private var isGlass: Bool {
        fill == "glass"
    }

    private var surfaceColor: Color {
        switch fill {
        case "surface", "card-bg":
            return CtrlDesign.card(palette: palette, dark: dark)
        case "inset", "surface-soft", "bg-soft", "panel-2", "glass":
            return CtrlDesign.inset(palette: palette, dark: dark)
        case "clear":
            return Color.clear
        default:
            return CtrlDesign.color(fill, palette: palette, dark: dark)
        }
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        Group {
            if isGlass {
                content()
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(padding)
                    .ctrlGlass(radius: radius, style: .regular)
                    .clipShape(shape)
            } else {
                content()
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(padding)
                    .background(shape.fill(surfaceColor))
                    .overlay(
                        shape
                            .strokeBorder(
                                isTransparent ? Color.clear : CtrlDesign.color("line", palette: palette, dark: dark),
                                lineWidth: 0.5
                            )
                            .allowsHitTesting(false)
                    )
                    .clipShape(shape)
            }
        }
    }
}

struct CtrlIconTile: View {
    let systemName: String
    var token: String = "accent"
    var size: CGFloat = 32
    var filled: Bool = true
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private var tint: Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: max(7, size * 0.28), style: .continuous)
        Image(systemName: systemName)
            .font(.system(size: max(11, size * 0.44), weight: .semibold))
            .symbolRenderingMode(.hierarchical)
            .foregroundStyle(filled ? Color.white : tint)
            .frame(width: size, height: size)
            .background {
                if filled {
                    shape.fill(tint)
                }
            }
            .clipShape(shape)
            .accessibilityHidden(true)
    }
}

private struct CtrlMarkArc: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        let radius = min(rect.width, rect.height) * 0.27
        let center = CGPoint(x: rect.midX, y: rect.midY)
        path.addArc(
            center: center,
            radius: radius,
            startAngle: .degrees(42),
            endAngle: .degrees(318),
            clockwise: false
        )
        return path
    }
}

struct CtrlBrandMark: View {
    var size: CGFloat = 30
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        let accent = CtrlDesign.color("accent", palette: palette, dark: dark)
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.24, style: .continuous)
                .fill(accent)
            RoundedRectangle(cornerRadius: size * 0.24, style: .continuous)
                .strokeBorder(Color.white.opacity(0.22), lineWidth: max(0.5, size * 0.02))
            CtrlMarkArc()
                .stroke(
                    Color.white,
                    style: StrokeStyle(lineWidth: max(2, size * 0.12), lineCap: .round)
                )
        }
        .frame(width: size, height: size)
        .shadow(color: Color.black.opacity(dark ? 0.35 : 0.12), radius: 4, x: 0, y: 2)
        .accessibilityHidden(true)
    }
}

struct CtrlSectionHeader: View {
    let title: String
    var count: String? = nil
    var token: String? = nil
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private var displayTitle: String {
        let isAscii = title.unicodeScalars.allSatisfy { $0.isASCII }
        return isAscii ? title.uppercased() : title
    }

    private var tracking: CGFloat {
        title.unicodeScalars.allSatisfy { $0.isASCII } ? 0.6 : 0
    }

    var body: some View {
        HStack(alignment: .center, spacing: 6) {
            if let token {
                CtrlStatusDot(token: token, size: 6)
            }
            Text(displayTitle)
                .font(.system(.footnote, design: .default, weight: .semibold))
                .tracking(tracking)
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            if let count, !count.isEmpty {
                Text(count)
                    .ctrlFont(.monoMeta)
                    .monospacedDigit()
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
            }
            Spacer(minLength: 0)
        }
        .padding(.top, CtrlDesign.s1)
        .padding(.bottom, CtrlDesign.s1)
        .accessibilityElement(children: .combine)
    }
}

struct CtrlStatusBadge: View {
    let label: String
    let token: String
    var pulsing: Bool = false
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        let tint = CtrlDesign.color(token, palette: palette, dark: dark)
        HStack(spacing: 5) {
            CtrlStatusDot(token: token, size: 7, pulsing: pulsing)
            Text(label)
                .ctrlFont(.microMedium)
                .foregroundStyle(tint)
                .lineLimit(1)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .frame(minHeight: 24)
        .background(Capsule().fill(CtrlDesign.wash(token, dark ? 0.20 : 0.12, palette: palette, dark: dark)))
        .fixedSize(horizontal: true, vertical: false)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(label))
    }
}

struct CtrlTag: View {
    let text: String
    var token: String = "fg-dim"
    var systemImage: String? = nil
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        let tint = token == "fg-dim" ? CtrlDesign.color("fg-dim", palette: palette, dark: dark) : CtrlDesign.color(token, palette: palette, dark: dark)
        HStack(spacing: 4) {
            if let systemImage {
                Image(systemName: systemImage)
                    .font(.system(size: 10, weight: .semibold))
                    .accessibilityHidden(true)
            }
            Text(text)
                .ctrlFont(.tinyMedium)
                .lineLimit(1)
        }
        .foregroundStyle(tint)
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(Color.primary.opacity(0.06))
        )
        .fixedSize(horizontal: true, vertical: false)
    }
}

struct CtrlSegmentOption<Value: Hashable>: Identifiable {
    let value: Value
    let label: String

    var id: Value { value }
}

struct CtrlSegmentedControl<Value: Hashable>: View {
    let options: [CtrlSegmentOption<Value>]
    @Binding var selection: Value
    let accessibilityLabel: String
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var namespace

    var body: some View {
        CtrlGlassContainer(spacing: 2) {
            HStack(spacing: 2) {
                ForEach(options) { option in
                    let selected = option.value == selection
                    Button {
                        withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.easeOut)) {
                            selection = option.value
                        }
                    } label: {
                        Group {
                            if selected {
                                Text(option.label)
                                    .ctrlFont(.smallSemibold)
                                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.72)
                                    .padding(.horizontal, 8)
                                    .frame(maxWidth: .infinity, minHeight: 36)
                                    .ctrlGlassCapsule(interactive: true)
                            } else {
                                Text(option.label)
                                    .ctrlFont(.smallMedium)
                                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.72)
                                    .padding(.horizontal, 8)
                                    .frame(maxWidth: .infinity, minHeight: 36)
                            }
                        }
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(option.label))
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
        }
        .padding(4)
        .background(Capsule().fill(Color.primary.opacity(0.06)))
        .overlay(Capsule().strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 0.5))
        .frame(minHeight: 44)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text(accessibilityLabel))
    }
}

struct CtrlFilterChip: View {
    let label: String
    let selected: Bool
    var count: String? = nil
    let action: () -> Void
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        Button(action: action) {
            let core = HStack(spacing: 6) {
                Text(label)
                    .ctrlFont(selected ? .smallSemibold : .smallMedium)
                    .foregroundStyle(
                        CtrlDesign.color(selected ? "fg" : "fg-dim", palette: palette, dark: dark)
                    )
                    .lineLimit(1)
                if let count, !count.isEmpty {
                    Text(count)
                        .ctrlFont(.monoMeta)
                        .monospacedDigit()
                        .foregroundStyle(
                            CtrlDesign.color(selected ? "fg-dim" : "fg-muted", palette: palette, dark: dark)
                        )
                }
            }
            .padding(.horizontal, CtrlDesign.s3)
            .frame(height: 34)
            Group {
                if selected {
                    core
                        .ctrlGlassCapsule(interactive: true)
                        .overlay(
                            Capsule().strokeBorder(
                                CtrlDesign.color("accent", palette: palette, dark: dark).opacity(0.55),
                                lineWidth: 1
                            )
                        )
                } else {
                    core.background(Capsule().fill(Color.primary.opacity(0.06)))
                }
            }
            .frame(minHeight: 44)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(label))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct CtrlInputBox<Content: View>: View {
    let palette: CtrlPalette
    let dark: Bool
    var focused: Bool = false
    var minHeight: CGFloat = CtrlDesign.controlHeight
    var fillInset: Bool = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ViewBuilder let content: () -> Content

    init(
        palette: CtrlPalette,
        dark: Bool,
        focused: Bool = false,
        minHeight: CGFloat = CtrlDesign.controlHeight,
        fillInset: Bool = false,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.palette = palette
        self.dark = dark
        self.focused = focused
        self.minHeight = minHeight
        self.fillInset = fillInset
        self.content = content
    }

    var body: some View {
        content()
            .ctrlFont(.body)
            .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
            .padding(.horizontal, CtrlDesign.s3)
            .frame(minHeight: minHeight)
            .background(
                RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                    .fill(
                        fillInset
                            ? CtrlDesign.inset(palette: palette, dark: dark)
                            : Color.primary.opacity(0.04)
                    )
            )
            .overlay(
                RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                    .strokeBorder(
                        CtrlDesign.color(focused ? "accent" : "line-strong", palette: palette, dark: dark),
                        lineWidth: focused ? 1.5 : 0.5
                    )
                    .allowsHitTesting(false)
            )
            .animation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.quick), value: focused)
    }
}

struct CtrlEmptyState: View {
    var systemImage: String? = nil
    var token: String = "fg-muted"
    let title: String
    var message: String? = nil
    var actionTitle: String? = nil
    var action: (() -> Void)? = nil
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        ContentUnavailableView {
            Label {
                Text(title)
            } icon: {
                if let systemImage {
                    Image(systemName: systemImage)
                        .symbolRenderingMode(.hierarchical)
                        .foregroundStyle(CtrlDesign.color(token, palette: palette, dark: dark))
                }
            }
        } description: {
            if let message, !message.isEmpty {
                Text(message)
                    .fixedSize(horizontal: false, vertical: true)
            }
        } actions: {
            if let actionTitle, let action {
                Button(actionTitle, action: action)
                    .ctrlNativeGlassButton(.tinted("accent"))
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, CtrlDesign.s4)
        .accessibilityElement(children: .contain)
    }
}

struct CtrlSkeletonBlock: View {
    var height: CGFloat = 12
    var width: CGFloat? = nil
    var radius: CGFloat = CtrlDesign.rXS
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dim = false

    var body: some View {
        RoundedRectangle(cornerRadius: radius, style: .continuous)
            .fill(CtrlDesign.inset(palette: palette, dark: dark))
            .frame(width: width, height: height)
            .opacity(dim ? 0.5 : 1)
            .animation(
                reduceMotion ? nil : .easeInOut(duration: 0.75).repeatForever(autoreverses: true),
                value: dim
            )
            .onAppear {
                if !reduceMotion {
                    dim = true
                }
            }
            .accessibilityHidden(true)
    }
}

struct CtrlSkeletonCard: View {
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        CtrlCard(padding: CtrlDesign.s4, radius: CtrlDesign.rMD) {
            VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                CtrlSkeletonBlock(height: 14, width: 190)
                CtrlSkeletonBlock(height: 10)
                CtrlSkeletonBlock(height: 10, width: 120)
            }
        }
    }
}

struct CtrlDisclosure<Label: View, Content: View>: View {
    @Binding var expanded: Bool
    let label: () -> Label
    let content: () -> Content
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(
        expanded: Binding<Bool>,
        @ViewBuilder label: @escaping () -> Label,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self._expanded = expanded
        self.label = label
        self.content = content
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.easeOut)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: CtrlDesign.s2) {
                    label()
                    Image(systemName: "chevron.down")
                        .ctrlSymbol(size: CtrlDesign.iconTiny, weight: .semibold)
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                        .rotationEffect(.degrees(expanded ? 180 : 0))
                        .accessibilityHidden(true)
                }
                .frame(minHeight: 40)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if expanded {
                content()
                    .transition(CtrlDesign.transition(reduceMotion: reduceMotion))
            }
        }
    }
}

struct CtrlFold<Content: View>: View {
    let title: String
    @State private var expanded: Bool
    let content: () -> Content
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    init(title: String, initiallyExpanded: Bool = false, @ViewBuilder content: @escaping () -> Content) {
        self.title = title
        self._expanded = State(initialValue: initiallyExpanded)
        self.content = content
    }

    var body: some View {
        CtrlDisclosure(expanded: $expanded) {
            Text(title)
                .ctrlFont(.smallSemibold)
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            Spacer(minLength: CtrlDesign.s2)
        } content: {
            content()
                .padding(.bottom, CtrlDesign.s2)
        }
    }
}

struct CtrlTabItem<Value: Hashable>: Identifiable {
    let value: Value
    let label: String

    var id: Value { value }
}

struct CtrlTabs<Value: Hashable>: View {
    let items: [CtrlTabItem<Value>]
    @Binding var selection: Value
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var namespace

    var body: some View {
        CtrlGlassContainer(spacing: 2) {
            HStack(spacing: 2) {
                ForEach(items) { item in
                    let selected = item.value == selection
                    Button {
                        withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, CtrlDesign.easeOut)) {
                            selection = item.value
                        }
                    } label: {
                        Group {
                            if selected {
                                Text(item.label)
                                    .ctrlFont(.smallSemibold)
                                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.68)
                                    .padding(.horizontal, 6)
                                    .frame(maxWidth: .infinity, minHeight: 36)
                                    .ctrlGlassCapsule(interactive: true)
                            } else {
                                Text(item.label)
                                    .ctrlFont(.smallMedium)
                                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.68)
                                    .padding(.horizontal, 6)
                                    .frame(maxWidth: .infinity, minHeight: 36)
                            }
                        }
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(item.label))
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
        }
        .padding(4)
        .background(Capsule().fill(Color.primary.opacity(0.06)))
        .overlay(Capsule().strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 0.5))
        .accessibilityElement(children: .contain)
    }
}

struct CtrlCodeBlock: View {
    let language: String
    let code: String
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(AppModel.self) private var model: AppModel?
    @State private var copied = false

    private var resolvedLanguage: String {
        let trimmed = language.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            return trimmed.uppercased()
        }
        return (model?.localized("actions.code") ?? "Code").uppercased()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: CtrlDesign.s2) {
                Text(resolvedLanguage)
                    .ctrlFont(.monoMeta)
                    .tracking(0.5)
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .lineLimit(1)
                Spacer(minLength: CtrlDesign.s2)
                Button {
                    CtrlPasteboard.copy(code)
                    copied = true
                    Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 1_400_000_000)
                        copied = false
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                            .ctrlSymbol(size: CtrlDesign.iconTiny, weight: .medium)
                        Text(model?.localized(copied ? "actions.copied" : "actions.copy") ?? "Copy")
                            .ctrlFont(.tinyMedium)
                    }
                    .foregroundStyle(CtrlDesign.color(copied ? "accent" : "fg-dim", palette: palette, dark: dark))
                    .padding(.horizontal, CtrlDesign.s2)
                    .frame(minHeight: 28)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(model?.localized("actions.copy") ?? "Copy"))
            }
            .padding(.leading, CtrlDesign.s3)
            .padding(.trailing, CtrlDesign.s2)
            .padding(.vertical, CtrlDesign.s1)
            .frame(minHeight: 40)
            CtrlHairline()
            ScrollView(.horizontal, showsIndicators: false) {
                Text(code)
                    .ctrlFont(.code)
                    .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                    .textSelection(.enabled)
                    .fixedSize(horizontal: true, vertical: false)
                    .padding(CtrlDesign.s3)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(
            RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                .fill(CtrlDesign.inset(palette: palette, dark: dark))
        )
        .overlay(
            RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                .strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 0.5)
        )
        .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous))
    }
}

private enum CtrlMarkdownBlock {
    case heading(Int, String)
    case paragraph(String)
    case listItem(marker: String, text: String, level: Int)
    case quote(String)
    case code(language: String, code: String)
    case rule

    static func parse(_ raw: String) -> [CtrlMarkdownBlock] {
        let normalized = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        var blocks: [CtrlMarkdownBlock] = []
        var paragraphLines: [String] = []
        var codeLines: [String] = []
        var inCode = false
        var codeLanguage = ""

        func flushParagraph() {
            guard !paragraphLines.isEmpty else { return }
            blocks.append(.paragraph(paragraphLines.joined(separator: "\n")))
            paragraphLines = []
        }

        for line in normalized.components(separatedBy: "\n") {
            if inCode {
                if line.trimmingCharacters(in: .whitespaces).hasPrefix("```") {
                    blocks.append(.code(language: codeLanguage, code: codeLines.joined(separator: "\n")))
                    codeLines = []
                    codeLanguage = ""
                    inCode = false
                } else {
                    codeLines.append(line)
                }
                continue
            }
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") {
                flushParagraph()
                inCode = true
                codeLanguage = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                codeLines = []
                continue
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
                blocks.append(
                    .listItem(
                        marker: "•",
                        text: String(content.dropFirst(2)),
                        level: min(indentWidth / 2, 3)
                    )
                )
                continue
            }
            if let match = content.range(of: #"^\d+[.)]\s+"#, options: .regularExpression) {
                let marker = String(content[content.startIndex..<match.upperBound])
                    .trimmingCharacters(in: .whitespaces)
                let rest = String(content[match.upperBound...])
                flushParagraph()
                blocks.append(
                    .listItem(
                        marker: marker,
                        text: rest,
                        level: min(indentWidth / 2, 3)
                    )
                )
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

struct CtrlMarkdownView: View {
    let text: String
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    init(_ text: String) {
        self.text = text
    }

    var body: some View {
        let blocks = CtrlMarkdownBlock.parse(text)
        VStack(alignment: .leading, spacing: CtrlDesign.s3) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                blockView(block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func blockView(_ block: CtrlMarkdownBlock) -> some View {
        switch block {
        case .heading(let level, let text):
            Text(inline(text))
                .ctrlFont(headingStyle(level))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, level <= 2 ? CtrlDesign.s1 : 0)
        case .paragraph(let text):
            Text(inline(text))
                .ctrlFont(.read)
                .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        case .listItem(let marker, let text, let level):
            HStack(alignment: .firstTextBaseline, spacing: CtrlDesign.s2) {
                Text(marker)
                    .ctrlFont(.smallSemibold)
                    .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                    .frame(minWidth: 14, alignment: .leading)
                Text(inline(text))
                    .ctrlFont(.read)
                    .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                    .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, CGFloat(level) * CtrlDesign.s4)
        case .quote(let text):
            HStack(alignment: .top, spacing: CtrlDesign.s3) {
                RoundedRectangle(cornerRadius: 2, style: .continuous)
                    .fill(CtrlDesign.color("accent", palette: palette, dark: dark))
                    .frame(width: 3)
                Text(inline(text))
                    .ctrlFont(.small)
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(CtrlDesign.s3)
            .background(
                RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                    .fill(CtrlDesign.inset(palette: palette, dark: dark))
            )
        case .code(let language, let code):
            CtrlCodeBlock(language: language, code: code)
        case .rule:
            CtrlHairline()
                .padding(.vertical, CtrlDesign.s1)
        }
    }

    private func headingStyle(_ level: Int) -> CtrlTextStyle {
        switch level {
        case 1:
            return .title
        case 2:
            return .heading
        default:
            return .smallSemibold
        }
    }

    private func inline(_ text: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        return (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
    }
}
#else
enum CtrlDesignSystemPlaceholder {}
#endif

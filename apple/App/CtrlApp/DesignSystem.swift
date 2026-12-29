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

    static let controlHeight: CGFloat = 44
    static let icon: CGFloat = 18
    static let iconCompact: CGFloat = 16
    static let iconTiny: CGFloat = 12
    static let contentMax: CGFloat = 760
    static let focusListWidth: CGFloat = 340
    static let pagePadding: CGFloat = {
        #if os(macOS)
        return 24
        #else
        return 16
        #endif
    }()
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
    case mono
    case monoMedium
    case monoSmall
    case monoTitle
    case code

    var size: CGFloat {
        switch self {
        case .display:
            return 28
        case .brand:
            return 22
        case .title:
            return 18
        case .heading, .body, .bodyMedium, .read:
            return 16
        case .small, .smallMedium, .smallSemibold:
            return 14
        case .micro, .microMedium, .microSemibold:
            return 12
        case .mono, .monoMedium:
            return 14
        case .monoSmall, .code:
            return 12
        case .monoTitle:
            return 24
        }
    }

    var weight: Font.Weight {
        switch self {
        case .display, .brand, .title, .heading, .smallSemibold, .microSemibold:
            return .semibold
        case .bodyMedium, .smallMedium, .microMedium, .monoMedium:
            return .medium
        case .monoTitle:
            return .semibold
        case .body, .read, .small, .micro, .mono, .monoSmall, .code:
            return .regular
        }
    }

    var design: Font.Design {
        switch self {
        case .mono, .monoMedium, .monoSmall, .monoTitle, .code:
            return .monospaced
        default:
            return .default
        }
    }

    var lineSpacing: CGFloat {
        switch self {
        case .read:
            return 6
        case .body, .bodyMedium:
            return 4
        case .small, .smallMedium, .smallSemibold:
            return 3
        case .code:
            return 2
        default:
            return 0
        }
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
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    func body(content: Content) -> some View {
        content
            .font(.system(size: style.scaledSize(for: dynamicTypeSize), weight: style.weight, design: style.design))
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
            .frame(width: vertical ? 1 : nil, height: vertical ? nil : 1)
            .accessibilityHidden(true)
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
            .opacity(pulsing && !reduceMotion && dim ? 0.4 : 1)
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
                    ? CtrlDesign.color("surface-soft", palette: palette, dark: dark)
                    : Color.clear
            )
            .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
            .opacity(configuration.isPressed ? 0.86 : 1)
    }
}

struct CtrlEnabledDim: ViewModifier {
    @Environment(\.isEnabled) private var isEnabled

    func body(content: Content) -> some View {
        content.opacity(isEnabled ? 1 : 0.4)
    }
}

struct CtrlPrimaryButtonStyle: ButtonStyle {
    let palette: CtrlPalette
    let dark: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .ctrlFont(.bodyMedium)
            .foregroundStyle(CtrlDesign.color("on-accent", palette: palette, dark: dark))
            .padding(.horizontal, CtrlDesign.s4)
            .frame(maxWidth: .infinity, minHeight: 48)
            .background(CtrlDesign.color("accent", palette: palette, dark: dark))
            .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous))
            .opacity(configuration.isPressed ? 0.82 : 1)
            .modifier(CtrlEnabledDim())
    }
}

struct CtrlSecondaryButtonStyle: ButtonStyle {
    let palette: CtrlPalette
    let dark: Bool
    var fullWidth: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .ctrlFont(.smallMedium)
            .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            .padding(.horizontal, CtrlDesign.s4)
            .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: 44)
            .background(
                configuration.isPressed
                    ? CtrlDesign.color("surface-soft", palette: palette, dark: dark)
                    : Color.clear
            )
            .overlay(
                RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                    .stroke(CtrlDesign.color("line-strong", palette: palette, dark: dark), lineWidth: 1)
            )
            .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous))
            .modifier(CtrlEnabledDim())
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
                CtrlDesign.color(
                    configuration.isPressed ? "card-bg-hover" : "card-bg",
                    palette: palette,
                    dark: dark
                )
            )
            .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous))
            .opacity(configuration.isPressed ? 0.92 : 1)
    }
}

struct CtrlIconButton: View {
    let systemName: String
    let accessibilityLabel: String
    var token: String = "fg-dim"
    var size: CGFloat = 18
    let action: () -> Void
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .ctrlSymbol(size: size)
                .symbolRenderingMode(.monochrome)
                .foregroundStyle(CtrlDesign.color(token, palette: palette, dark: dark))
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(CtrlPressButtonStyle(palette: palette, dark: dark))
        .accessibilityLabel(Text(accessibilityLabel))
    }
}

struct CtrlCard<Content: View>: View {
    var fill: String = "card-bg"
    var padding: CGFloat = CtrlDesign.s3
    let content: () -> Content
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    init(
        fill: String = "card-bg",
        padding: CGFloat = CtrlDesign.s3,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.fill = fill
        self.padding = padding
        self.content = content
    }

    var body: some View {
        content()
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(padding)
            .background(CtrlDesign.color(fill, palette: palette, dark: dark))
            .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous))
    }
}

struct CtrlSectionHeader: View {
    let title: String
    var count: String? = nil
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: CtrlDesign.s2) {
            Text(title)
                .ctrlFont(.microMedium)
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
            if let count, !count.isEmpty {
                Text(count)
                    .ctrlFont(.monoSmall)
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            }
            Spacer(minLength: 0)
        }
        .padding(.top, CtrlDesign.s2)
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
        HStack(spacing: 6) {
            CtrlStatusDot(token: token, size: 8, pulsing: pulsing)
            Text(label)
                .ctrlFont(.microMedium)
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .lineLimit(1)
        }
        .padding(.horizontal, CtrlDesign.s2)
        .padding(.vertical, CtrlDesign.s1)
        .frame(minHeight: 24)
        .overlay(
            RoundedRectangle(cornerRadius: CtrlDesign.rXS, style: .continuous)
                .stroke(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
        )
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(label))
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

    var body: some View {
        HStack(spacing: CtrlDesign.s1) {
            ForEach(options) { option in
                let selected = option.value == selection
                Button {
                    selection = option.value
                } label: {
                    Text(option.label)
                        .ctrlFont(selected ? .smallSemibold : .small)
                        .foregroundStyle(CtrlDesign.color(selected ? "fg" : "fg-dim", palette: palette, dark: dark))
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .padding(.horizontal, CtrlDesign.s2)
                        .frame(maxWidth: .infinity, minHeight: 36)
                        .background(
                            selected
                                ? CtrlDesign.color(dark ? "card-bg" : "bg", palette: palette, dark: dark)
                                : Color.clear
                        )
                        .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.rXS, style: .continuous))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(option.label))
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
        .padding(CtrlDesign.s1)
        .background(CtrlDesign.color("surface-soft", palette: palette, dark: dark))
        .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous))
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
            HStack(spacing: CtrlDesign.s1) {
                Text(label)
                    .ctrlFont(selected ? .smallSemibold : .smallMedium)
                    .foregroundStyle(CtrlDesign.color(selected ? "accent" : "fg-dim", palette: palette, dark: dark))
                    .lineLimit(1)
                if let count, !count.isEmpty {
                    Text(count)
                        .ctrlFont(.monoSmall)
                        .foregroundStyle(CtrlDesign.color(selected ? "accent" : "fg-faint", palette: palette, dark: dark))
                }
            }
            .padding(.horizontal, CtrlDesign.s3)
            .frame(minHeight: 36)
            .background(selected ? CtrlDesign.color("accent-soft", palette: palette, dark: dark) : Color.clear)
            .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.rXS, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: CtrlDesign.rXS, style: .continuous)
                    .stroke(
                        CtrlDesign.color(selected ? "accent" : "line", palette: palette, dark: dark),
                        lineWidth: 1
                    )
                    .opacity(selected ? 0.55 : 1)
            )
            .frame(minHeight: 44)
            .contentShape(Rectangle())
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
    @ViewBuilder let content: () -> Content

    init(
        palette: CtrlPalette,
        dark: Bool,
        focused: Bool = false,
        minHeight: CGFloat = CtrlDesign.controlHeight,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.palette = palette
        self.dark = dark
        self.focused = focused
        self.minHeight = minHeight
        self.content = content
    }

    var body: some View {
        content()
            .ctrlFont(.body)
            .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
            .padding(.horizontal, CtrlDesign.s3)
            .frame(minHeight: minHeight)
            .background(CtrlDesign.color("bg-soft", palette: palette, dark: dark))
            .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous)
                    .stroke(
                        CtrlDesign.color(focused ? "accent" : "line-strong", palette: palette, dark: dark),
                        lineWidth: focused ? 1.5 : 1
                    )
                    .allowsHitTesting(false)
            )
            .overlay(
                RoundedRectangle(cornerRadius: CtrlDesign.rSM + 2, style: .continuous)
                    .stroke(
                        CtrlDesign.color("accent-soft", palette: palette, dark: dark),
                        lineWidth: 4
                    )
                    .padding(-4)
                    .opacity(focused ? 1 : 0)
                    .allowsHitTesting(false)
            )
    }
}

struct CtrlEmptyState: View {
    var systemImage: String? = nil
    let title: String
    var message: String? = nil
    var actionTitle: String? = nil
    var action: (() -> Void)? = nil
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        VStack(spacing: CtrlDesign.s2) {
            if let systemImage {
                Image(systemName: systemImage)
                    .ctrlSymbol(size: CtrlDesign.icon)
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .accessibilityHidden(true)
            }
            Text(title)
                .ctrlFont(.smallMedium)
                .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
            if let message, !message.isEmpty {
                Text(message)
                    .ctrlFont(.micro)
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let actionTitle, let action {
                Button(action: action) {
                    Text(actionTitle)
                }
                .buttonStyle(CtrlTextButtonStyle(palette: palette, dark: dark))
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, CtrlDesign.s6)
        .padding(.horizontal, CtrlDesign.s4)
        .accessibilityElement(children: .contain)
    }
}

struct CtrlSkeletonBlock: View {
    var height: CGFloat = 12
    var width: CGFloat? = nil
    var radius: CGFloat = 6
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dim = false

    var body: some View {
        RoundedRectangle(cornerRadius: radius, style: .continuous)
            .fill(CtrlDesign.color("surface-soft", palette: palette, dark: dark))
            .frame(width: width, height: height)
            .opacity(dim ? 0.55 : 1)
            .animation(
                reduceMotion ? nil : .easeInOut(duration: 0.9).repeatForever(autoreverses: true),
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
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            CtrlSkeletonBlock(height: 14, width: 190)
            CtrlSkeletonBlock(height: 12)
            CtrlSkeletonBlock(height: 12, width: 120)
        }
        .padding(CtrlDesign.s4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(CtrlDesign.color("card-bg", palette: palette, dark: dark))
        .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.rSM, style: .continuous))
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
                withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, .easeOut(duration: 0.18))) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: CtrlDesign.s2) {
                    label()
                    Image(systemName: "chevron.down")
                        .ctrlSymbol(size: CtrlDesign.iconTiny, weight: .medium)
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                        .rotationEffect(.degrees(expanded ? 180 : 0))
                        .accessibilityHidden(true)
                }
                .frame(minHeight: 44)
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

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                ForEach(items) { item in
                    let selected = item.value == selection
                    Button {
                        withAnimation(CtrlDesign.animation(reduceMotion: reduceMotion, .easeOut(duration: 0.16))) {
                            selection = item.value
                        }
                    } label: {
                        VStack(spacing: 0) {
                            Text(item.label)
                                .ctrlFont(selected ? .smallSemibold : .small)
                                .foregroundStyle(CtrlDesign.color(selected ? "fg" : "fg-muted", palette: palette, dark: dark))
                                .lineLimit(1)
                                .minimumScaleFactor(0.78)
                                .padding(.horizontal, CtrlDesign.s1)
                                .frame(maxWidth: .infinity, minHeight: 44)
                            Rectangle()
                                .fill(selected ? CtrlDesign.color("accent", palette: palette, dark: dark) : Color.clear)
                                .frame(height: 2)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(item.label))
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
            CtrlHairline()
        }
    }
}

struct CtrlCodeBlock: View {
    let language: String
    let code: String
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(AppModel.self) private var model: AppModel?
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: CtrlDesign.s2) {
                Text(language.isEmpty ? "code" : language)
                    .ctrlFont(.monoSmall)
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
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
                    HStack(spacing: CtrlDesign.s1) {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                            .ctrlSymbol(size: CtrlDesign.iconTiny)
                        Text(model?.localized(copied ? "actions.copied" : "actions.copy") ?? "Copy")
                            .ctrlFont(.microMedium)
                    }
                    .foregroundStyle(CtrlDesign.color(copied ? "accent" : "fg-dim", palette: palette, dark: dark))
                    .padding(.horizontal, CtrlDesign.s2)
                    .frame(minHeight: 36)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(model?.localized("actions.copy") ?? "Copy"))
            }
            .padding(.leading, CtrlDesign.s3)
            .padding(.trailing, CtrlDesign.s1)
            .padding(.top, CtrlDesign.s1)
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
        .background(CtrlDesign.color("code-bg", palette: palette, dark: dark))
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
                    .ctrlFont(.body)
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .frame(minWidth: 16, alignment: .leading)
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
                Rectangle()
                    .fill(CtrlDesign.color("line-strong", palette: palette, dark: dark))
                    .frame(width: 2)
                Text(inline(text))
                    .ctrlFont(.small)
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.vertical, CtrlDesign.s1)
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

#if canImport(SwiftUI) && os(iOS)
import SwiftUI
import Foundation
import CtrlKit

enum FocusDrawerLayer {
    case list
    case detail
}

struct FocusDrawerOverlay: View {
    @Binding var isOpen: Bool
    @Binding var layer: FocusDrawerLayer
    @Binding var selectedID: String?
    let onPresentFields: (FocusDetailSnapshot) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @State private var dragOffset: CGFloat = 0
    @State private var renderedDetailID: String?

    private var language: CtrlLanguage { model.effectiveLanguage }

    var body: some View {
        GeometryReader { geo in
            let height = FocusDrawerMetrics.drawerHeight(screenHeight: geo.size.height)
            ZStack(alignment: .bottom) {
                if isOpen {
                    Color.black
                        .opacity(FocusDrawerMetrics.scrimOpacity(dark: dark))
                        .ignoresSafeArea()
                        .contentShape(Rectangle())
                        .onTapGesture { closeDrawer() }
                        .accessibilityIdentifier("focus-drawer-scrim")
                        .accessibilityLabel(Text(CtrlStrings.text("deck.drawer.close", language: language)))
                        .accessibilityAddTraits(.isButton)
                        .transition(.opacity)
                }
                if isOpen {
                    drawerPanel(height: height)
                        .offset(y: max(0, dragOffset))
                        .transition(reduceMotion ? .opacity : .move(edge: .bottom))
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
        }
        .ignoresSafeArea()
        .allowsHitTesting(isOpen)
        .accessibilityHidden(!isOpen)
        .animation(reduceMotion ? nil : .snappy(duration: 0.3), value: isOpen)
        .onChange(of: selectedID) { _, newValue in
            renderedDetailID = newValue
        }
        .onAppear {
            renderedDetailID = selectedID
        }
    }

    private func closeDrawer() {
        dragOffset = 0
        isOpen = false
    }

    private func backAction() {
        if layer == .detail {
            withAnimation(reduceMotion ? nil : .snappy(duration: 0.24)) {
                layer = .list
            }
        } else {
            closeDrawer()
        }
    }

    private var headerTitle: String {
        layer == .detail
            ? CtrlStrings.text("deck.drawer.detailTitle", language: language)
            : CtrlStrings.text("deck.drawer.listTitle", language: language)
    }

    private var handleColor: Color {
        if model.sseState == .connected {
            return CtrlDesign.color("conn-ok", palette: palette, dark: dark)
        }
        return CtrlDesign.color("fg-faint", palette: palette, dark: dark)
    }

    private func drawerPanel(height: CGFloat) -> some View {
        let shape = UnevenRoundedRectangle(
            topLeadingRadius: FocusDrawerMetrics.cornerRadius,
            bottomLeadingRadius: 0,
            bottomTrailingRadius: 0,
            topTrailingRadius: FocusDrawerMetrics.cornerRadius,
            style: .continuous
        )
        return VStack(spacing: 0) {
            drawerHeader
                .contentShape(Rectangle())
                .gesture(drawerDragGesture)
            ZStack(alignment: .top) {
                if let id = selectedID ?? renderedDetailID {
                    FocusDetailView(
                        focusID: id,
                        isDrawer: true,
                        onPresentFields: onPresentFields
                    )
                    .opacity(layer == .detail ? 1 : 0)
                    .allowsHitTesting(layer == .detail)
                    .accessibilityHidden(layer != .detail)
                }
                drawerList
                    .opacity(layer == .list ? 1 : 0)
                    .allowsHitTesting(layer == .list)
                    .accessibilityHidden(layer != .list)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(height: height, alignment: .top)
        .frame(maxWidth: .infinity)
        .background {
            if reduceTransparency {
                shape.fill(CtrlDesign.card(palette: palette, dark: dark))
            } else if #available(iOS 26.0, macOS 26.0, *) {
                Color.clear
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .glassEffect(
                        .regular.tint(CtrlDesign.card(palette: palette, dark: dark)),
                        in: shape
                    )
            } else {
                shape.fill(CtrlDesign.card(palette: palette, dark: dark))
            }
        }
        .overlay {
            shape
                .strokeBorder(CtrlDesign.color("line-strong", palette: palette, dark: dark), lineWidth: 1)
                .allowsHitTesting(false)
        }
        .clipShape(shape)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-drawer")
    }

    private var drawerHeader: some View {
        VStack(spacing: 0) {
            ZStack(alignment: .top) {
                Capsule()
                    .fill(handleColor)
                    .frame(width: FocusDrawerMetrics.handleWidth, height: FocusDrawerMetrics.handleHeight)
                    .padding(.top, FocusDrawerMetrics.handleTop)
                    .accessibilityHidden(true)
            }
            .frame(height: FocusDrawerMetrics.handleAreaHeight)
            .frame(maxWidth: .infinity)
            .contentShape(Rectangle())
            .accessibilityIdentifier("focus-drawer-handle")

            HStack(spacing: 8) {
                Button(action: backAction) {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                        .ctrlGlassInteractiveCircle()
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(CtrlStrings.text(layer == .detail ? "deck.back" : "deck.close", language: language)))
                .accessibilityIdentifier("focus-drawer-back")

                Text(headerTitle)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                    .lineLimit(1)
                    .accessibilityIdentifier("focus-drawer-title")
                    .accessibilityAddTraits(.isHeader)

                Spacer(minLength: 4)

                Button(action: closeDrawer) {
                    Image(systemName: "xmark")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                        .ctrlGlassInteractiveCircle()
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(CtrlStrings.text("deck.drawer.close", language: language)))
                .accessibilityIdentifier("focus-drawer-close")
            }
            .padding(.horizontal, 8)
            .frame(height: FocusDrawerMetrics.headerRowHeight)
        }
        .frame(height: FocusDrawerMetrics.headerHeight)
        .frame(maxWidth: .infinity)
        .ctrlGlass(radius: 0, style: .clear)
        .overlay(alignment: .bottom) { CtrlHairline() }
    }

    private var drawerList: some View {
        FocusListView(selectedID: selectedID, onSelect: { id in
            selectedID = id
            withAnimation(reduceMotion ? nil : .snappy(duration: 0.24)) {
                layer = .detail
            }
        }, embedded: true)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-drawer-list")
    }

    private var drawerDragGesture: some Gesture {
        DragGesture(minimumDistance: 8, coordinateSpace: .global)
            .onChanged { value in
                guard isOpen else { return }
                if value.translation.height > 0 {
                    dragOffset = value.translation.height
                }
            }
            .onEnded { value in
                guard isOpen else { return }
                if value.translation.height > 80 || value.predictedEndTranslation.height > 170 {
                    closeDrawer()
                } else {
                    withAnimation(reduceMotion ? nil : .spring(response: 0.3, dampingFraction: 0.86)) {
                        dragOffset = 0
                    }
                }
            }
    }
}
#elseif canImport(SwiftUI)
struct FocusDrawerOverlayPlaceholder {}
#endif

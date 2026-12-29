#if canImport(SwiftUI) && os(iOS)
import SwiftUI
import Foundation
import CtrlKit

enum FocusDrawerLayer {
    case list
    case detail
}

// MARK: - Navigation bottom sheet

struct CtrlNavSheetOverlay: View {
    @Binding var isOpen: Bool
    let onSelect: (AppSection) -> Void
    let onBackdropTap: () -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dragOffset: CGFloat = 0

    private var language: CtrlLanguage { model.effectiveLanguage }

    private var pendingCount: Int {
        model.focuses.filter { focus in
            switch focus.state.lowercased() {
            case "blocked", "waiting", "waiting_human", "blocked_user", "ask_user":
                return true
            default:
                return false
            }
        }.count
    }

    private var unreadCount: Int { model.unreadCount }

    private var lineColor: Color {
        CtrlDesign.color("line", palette: palette, dark: dark)
    }

    private var strongLineColor: Color {
        CtrlDesign.color("line-strong", palette: palette, dark: dark)
    }

    private var pageColor: Color {
        CtrlDesign.page(palette: palette, dark: dark)
    }

    private var fgColor: Color {
        CtrlDesign.color("fg", palette: palette, dark: dark)
    }

    private var mutedColor: Color {
        CtrlDesign.color("fg-muted", palette: palette, dark: dark)
    }

    private var handleColor: Color {
        CtrlDesign.color(CtrlDesign.token(for: model.sseState), palette: palette, dark: dark)
    }

    var body: some View {
        GeometryReader { geo in
            let height = FocusDrawerMetrics.drawerHeight(screenHeight: geo.size.height)
            ZStack(alignment: .bottom) {
                if isOpen {
                    Color.black
                        .opacity(FocusDrawerMetrics.scrimOpacity(dark: dark))
                        .ignoresSafeArea()
                        .contentShape(Rectangle())
                        .onTapGesture { close() }
                        .accessibilityIdentifier("nav-sheet-scrim")
                        .accessibilityLabel(Text(language.ctrlShellText("关闭导航", "Close navigation")))
                        .accessibilityAddTraits(.isButton)
                        .transition(.opacity)
                }
                if isOpen {
                    navPanel(height: height)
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
    }

    private func close() {
        dragOffset = 0
        onBackdropTap()
    }

    private func choose(_ item: AppSection) {
        dragOffset = 0
        onSelect(item)
    }

    private func navPanel(height: CGFloat) -> some View {
        let shape = UnevenRoundedRectangle(
            topLeadingRadius: FocusDrawerMetrics.cornerRadius,
            bottomLeadingRadius: 0,
            bottomTrailingRadius: 0,
            topTrailingRadius: FocusDrawerMetrics.cornerRadius,
            style: .continuous
        )
        return VStack(spacing: 0) {
            navHeader
            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(AppSectionGroup.allCases) { group in
                        groupView(group)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 4)
                .padding(.bottom, 20)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(height: height, alignment: .top)
        .frame(maxWidth: .infinity)
        .background(shape.fill(pageColor))
        .overlay {
            shape
                .strokeBorder(strongLineColor, lineWidth: 1)
                .allowsHitTesting(false)
        }
        .clipShape(shape)
        .shadow(color: Color.black.opacity(dark ? 0.5 : 0.10), radius: 32, x: 0, y: 8)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("nav-sheet")
    }

    private var navHeader: some View {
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
            .accessibilityIdentifier("nav-sheet-handle")

            HStack(spacing: 8) {
                Button {
                    choose(.sessions)
                } label: {
                    HStack(spacing: 8) {
                        CtrlBrandMark(size: 32)
                        Text("ctrl")
                            .font(.system(size: 20, weight: .semibold))
                            .foregroundStyle(fgColor)
                            .lineLimit(1)
                    }
                    .frame(height: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(model.localized("nav.sessions")))
                .accessibilityIdentifier("sidebar-sessions")

                Spacer(minLength: 4)

                Button(action: close) {
                    Image(systemName: "xmark")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(fgColor)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(language.ctrlShellText("关闭导航", "Close navigation")))
                .accessibilityIdentifier("nav-sheet-close")
            }
            .padding(.horizontal, 16)
            .frame(height: 48)
        }
        .frame(maxWidth: .infinity)
        .background(pageColor)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(lineColor)
                .frame(height: 1)
        }
        .contentShape(Rectangle())
        .gesture(dragGesture)
    }

    private func groupView(_ group: AppSectionGroup) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(group.title(language: language))
                .font(.system(size: 12, weight: .medium))
                .tracking(0.5)
                .foregroundStyle(mutedColor)
                .padding(.horizontal, 8)
                .padding(.top, 12)
                .padding(.bottom, 4)
            ForEach(group.sections) { item in
                navRow(item)
            }
        }
    }

    private func navRow(_ item: AppSection) -> some View {
        let title = item.displayTitle(language: language)
        return Button {
            choose(item)
        } label: {
            HStack(spacing: 8) {
                Image(systemName: item.systemImage)
                    .font(.system(size: 20, weight: .regular))
                    .foregroundStyle(mutedColor)
                    .frame(width: 24, height: 24)
                Text(title)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(fgColor)
                    .lineLimit(1)
                Spacer(minLength: 8)
                if item == .focus {
                    CtrlFocusMarks(unreadCount: unreadCount, pendingCount: pendingCount)
                }
            }
            .frame(height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(CtrlPressButtonStyle(palette: palette, dark: dark, radius: 8))
        .accessibilityIdentifier("sidebar-\(item.rawValue)")
        .accessibilityLabel(Text(title))
    }

    private var dragGesture: some Gesture {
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
                    close()
                } else {
                    withAnimation(reduceMotion ? nil : .spring(response: 0.3, dampingFraction: 0.86)) {
                        dragOffset = 0
                    }
                }
            }
    }
}

// MARK: - Work bottom sheet

struct FocusDrawerOverlay: View {
    @Binding var section: AppSection
    @Binding var selectedFocusID: String?
    let onPresentFields: (FocusDetailSnapshot) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dragOffset: CGFloat = 0

    private var language: CtrlLanguage { model.effectiveLanguage }
    private var isOpen: Bool { section != .sessions }
    private var isDetail: Bool { section == .focus && selectedFocusID != nil }

    private var lineColor: Color {
        CtrlDesign.color("line", palette: palette, dark: dark)
    }

    private var strongLineColor: Color {
        CtrlDesign.color("line-strong", palette: palette, dark: dark)
    }

    private var pageColor: Color {
        CtrlDesign.page(palette: palette, dark: dark)
    }

    private var fgColor: Color {
        CtrlDesign.color("fg", palette: palette, dark: dark)
    }

    private var handleColor: Color {
        CtrlDesign.color(CtrlDesign.token(for: model.sseState), palette: palette, dark: dark)
    }

    var body: some View {
        GeometryReader { geo in
            let height = FocusDrawerMetrics.drawerHeight(screenHeight: geo.size.height)
            ZStack(alignment: .bottom) {
                if isOpen {
                    Color.black
                        .opacity(FocusDrawerMetrics.scrimOpacity(dark: dark))
                        .ignoresSafeArea()
                        .contentShape(Rectangle())
                        .onTapGesture { closeSheet() }
                        .accessibilityIdentifier("focus-drawer-scrim")
                        .accessibilityLabel(Text(CtrlStrings.text("deck.drawer.close", language: language)))
                        .accessibilityAddTraits(.isButton)
                        .transition(.opacity)
                }
                if isOpen {
                    workPanel(height: height)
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
    }

    private func closeSheet() {
        dragOffset = 0
        withAnimation(reduceMotion ? nil : .snappy(duration: 0.3)) {
            section = .sessions
            selectedFocusID = nil
        }
    }

    private func backAction() {
        if isDetail {
            withAnimation(reduceMotion ? nil : .snappy(duration: 0.24)) {
                selectedFocusID = nil
            }
        } else {
            closeSheet()
        }
    }

    private var headerTitle: String {
        if section == .focus {
            if selectedFocusID == nil {
                return "Focus"
            }
            return CtrlStrings.text("deck.drawer.detailTitle", language: language)
        }
        return section.displayTitle(language: language)
    }

    private func workPanel(height: CGFloat) -> some View {
        let shape = UnevenRoundedRectangle(
            topLeadingRadius: FocusDrawerMetrics.cornerRadius,
            bottomLeadingRadius: 0,
            bottomTrailingRadius: 0,
            topTrailingRadius: FocusDrawerMetrics.cornerRadius,
            style: .continuous
        )
        return VStack(spacing: 0) {
            sheetHeader
            sheetContent
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(height: height, alignment: .top)
        .frame(maxWidth: .infinity)
        .background(shape.fill(pageColor))
        .overlay {
            shape
                .strokeBorder(strongLineColor, lineWidth: 1)
                .allowsHitTesting(false)
        }
        .clipShape(shape)
        .shadow(color: Color.black.opacity(dark ? 0.5 : 0.10), radius: 32, x: 0, y: 8)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-drawer")
    }

    private var sheetHeader: some View {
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
                        .foregroundStyle(fgColor)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(CtrlStrings.text(isDetail ? "deck.back" : "deck.close", language: language)))
                .accessibilityIdentifier("focus-drawer-back")

                Text(headerTitle)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(fgColor)
                    .lineLimit(1)
                    .accessibilityIdentifier("focus-drawer-title")
                    .accessibilityAddTraits(.isHeader)

                Spacer(minLength: 4)

                Button(action: closeSheet) {
                    Image(systemName: "xmark")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(fgColor)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(CtrlStrings.text("deck.drawer.close", language: language)))
                .accessibilityIdentifier("focus-drawer-close")
            }
            .padding(.horizontal, 16)
            .frame(height: FocusDrawerMetrics.headerRowHeight)
        }
        .frame(height: FocusDrawerMetrics.headerHeight)
        .frame(maxWidth: .infinity)
        .background(pageColor)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(lineColor)
                .frame(height: 1)
        }
        .contentShape(Rectangle())
        .gesture(dragGesture)
    }

    @ViewBuilder
    private var sheetContent: some View {
        switch section {
        case .sessions:
            EmptyView()
        case .focus:
            ZStack(alignment: .top) {
                FocusListView(
                    selectedID: selectedFocusID,
                    onSelect: { id in
                        withAnimation(reduceMotion ? nil : .snappy(duration: 0.24)) {
                            selectedFocusID = id
                        }
                    },
                    onClose: { closeSheet() },
                    embedded: true
                )
                .opacity(selectedFocusID == nil ? 1 : 0)
                .allowsHitTesting(selectedFocusID == nil)
                .accessibilityHidden(selectedFocusID != nil)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("focus-drawer-list")

                if let id = selectedFocusID {
                    FocusDetailView(
                        focusID: id,
                        initialTab: nil,
                        isDrawer: true,
                        onBack: {
                            withAnimation(reduceMotion ? nil : .snappy(duration: 0.24)) {
                                selectedFocusID = nil
                            }
                        },
                        onPresentFields: onPresentFields
                    )
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .accessibilityElement(children: .contain)
                }
            }
        case .settings:
            SettingsView()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("focus-drawer-list")
        case .roles:
            RolesWorkPage()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("focus-drawer-list")
        case .machines:
            MachinesWorkPage()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("focus-drawer-list")
        case .capabilities:
            CapabilitiesWorkPage()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("focus-drawer-list")
        case .triggers:
            TriggersWorkPage()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("focus-drawer-list")
        case .memory:
            MemoryWorkPage()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("focus-drawer-list")
        case .observe:
            ObserveWorkPage()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("focus-drawer-list")
        }
    }

    private var dragGesture: some Gesture {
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
                    closeSheet()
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

#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit
#if os(macOS)
import AppKit
#elseif os(iOS)
import UIKit
#endif

extension ToolbarItemPlacement {
    static var ctrlTrailing: ToolbarItemPlacement {
        #if os(macOS)
        .primaryAction
        #else
        .topBarTrailing
        #endif
    }
}

enum CtrlPlatform {
    static var tokenService: String {
        #if os(macOS)
        "app.ctrl.macos"
        #else
        "app.ctrl.ios"
        #endif
    }
}

extension View {
    @ViewBuilder
    func ctrlInlineNavigationTitle() -> some View {
        #if os(iOS)
        self.navigationBarTitleDisplayMode(.inline)
        #else
        self
        #endif
    }

    @ViewBuilder
    func ctrlURLInput() -> some View {
        #if os(iOS)
        self.textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
        #else
        self.autocorrectionDisabled()
        #endif
    }

    @ViewBuilder
    func ctrlTokenInput() -> some View {
        #if os(iOS)
        self.textInputAutocapitalization(.never).autocorrectionDisabled()
        #else
        self.autocorrectionDisabled()
        #endif
    }

    @ViewBuilder
    func ctrlDismissKeyboardOnScroll() -> some View {
        #if os(iOS)
        self.scrollDismissesKeyboard(.interactively)
        #else
        self
        #endif
    }

    @ViewBuilder
    func ctrlSearchable(text: Binding<String>, prompt: String) -> some View {
        #if os(iOS)
        self.searchable(text: text, prompt: Text(prompt))
        #else
        self
        #endif
    }

    @ViewBuilder
    func ctrlRootNavigationBar() -> some View {
        self
    }

    @ViewBuilder
    func ctrlDetailNavigationBar(palette: CtrlPalette, dark: Bool) -> some View {
        #if os(iOS)
        self.navigationBarTitleDisplayMode(.inline)
            .toolbar(.visible, for: .navigationBar)
        #else
        self
        #endif
    }

    @ViewBuilder
    func ctrlTabBarMinimizeOnScroll() -> some View {
        #if os(iOS)
        if #available(iOS 26.0, *) {
            self.tabBarMinimizeBehavior(.onScrollDown)
        } else {
            self
        }
        #else
        self
        #endif
    }

    @ViewBuilder
    func ctrlScrollEdgeEffect() -> some View {
        if #available(iOS 26.0, macOS 26.0, *) {
            self.scrollEdgeEffectStyle(.soft, for: .all)
        } else {
            self
        }
    }
}

enum CtrlSafeArea {
    @MainActor
    static var top: CGFloat {
        #if os(iOS)
        let scene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive } ?? UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        return scene?.windows.first { $0.isKeyWindow }?.safeAreaInsets.top ?? scene?.windows.first?.safeAreaInsets.top ?? 0
        #else
        return 0
        #endif
    }

    @MainActor
    static var bottom: CGFloat {
        #if os(iOS)
        let scene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive } ?? UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        return scene?.windows.first { $0.isKeyWindow }?.safeAreaInsets.bottom ?? scene?.windows.first?.safeAreaInsets.bottom ?? 0
        #else
        return 0
        #endif
    }
}

enum CtrlPasteboard {
    static func copy(_ value: String) {
        #if os(macOS)
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        pasteboard.setString(value, forType: .string)
        #elseif os(iOS)
        UIPasteboard.general.string = value
        #endif
    }
}
#else
enum CtrlPlatformFallback {
    static let available = false
}
#endif

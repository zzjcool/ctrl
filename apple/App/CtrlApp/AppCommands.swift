#if canImport(SwiftUI)
import Foundation
import Observation
#if os(macOS)
import AppKit
#endif

@Observable
@MainActor
final class AppCommands {
    var requestedSection: AppSection?
    var sectionSerial = 0
    var refreshSerial = 0
    var pendingFind = false
    var paletteSerial = 0
    var requestedFocusID: String?
    var focusSerial = 0

    func select(_ section: AppSection) {
        if section == .focus || section == .sessions {
            requestedFocusID = nil
        }
        requestedSection = section
        sectionSerial += 1
        #if os(macOS)
        NSApp.activate(ignoringOtherApps: true)
        if let window = NSApp.windows.first(where: { $0.canBecomeMain }) {
            window.makeKeyAndOrderFront(nil)
        }
        #endif
    }

    func refresh() {
        refreshSerial += 1
    }

    func find() {
        select(.focus)
        pendingFind = true
    }

    func openPalette() {
        paletteSerial += 1
    }

    func openFocus(_ id: String) {
        select(.focus)
        requestedFocusID = id
        focusSerial += 1
    }
}
#else
final class AppCommandsPlaceholder {}
#endif

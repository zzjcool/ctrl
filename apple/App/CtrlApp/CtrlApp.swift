#if canImport(SwiftUI)
import SwiftUI

@main
struct CtrlApp: App {
    @State private var model = AppModel()
    @State private var commands = AppCommands()

    var body: some Scene {
        #if os(macOS)
        WindowGroup {
            rootContent
        }
        .defaultSize(width: 1180, height: 760)
        .windowResizability(.contentMinSize)
        .commands {
            CtrlAppCommands(model: model, commands: commands)
        }
        #else
        WindowGroup {
            rootContent
        }
        #endif
    }

    @ViewBuilder
    private var rootContent: some View {
        #if os(macOS)
        RootView()
            .environment(model)
            .environment(commands)
            .frame(minWidth: 980, minHeight: 600)
        #else
        RootView()
            .environment(model)
            .environment(commands)
        #endif
    }
}

#if os(macOS)
struct CtrlAppCommands: Commands {
    let model: AppModel
    let commands: AppCommands

    var body: some Commands {
        CommandGroup(replacing: .newItem) {}
        CommandGroup(replacing: .appSettings) {
            Button("\(model.localized("nav.settings"))…") {
                commands.select(.settings)
            }
            .keyboardShortcut(",", modifiers: .command)
        }
        CommandGroup(after: .toolbar) {
            Button(model.localized("actions.refresh")) {
                commands.refresh()
            }
            .keyboardShortcut("r", modifiers: .command)
            Button(model.localized("actions.find")) {
                commands.find()
            }
            .keyboardShortcut("f", modifiers: .command)
            Button(model.localized("palette.title") + "…") {
                commands.openPalette()
            }
            .keyboardShortcut("k", modifiers: .command)
            Divider()
            Button(model.localized("nav.sessions")) {
                commands.select(.sessions)
            }
            .keyboardShortcut("1", modifiers: .command)
            Button(model.localized("nav.focus")) {
                commands.select(.focus)
            }
            .keyboardShortcut("2", modifiers: .command)
            Button(model.localized("nav.settings")) {
                commands.select(.settings)
            }
            .keyboardShortcut("3", modifiers: .command)
        }
    }
}
#endif
#else
struct CtrlAppPlaceholder {
    let name = "CtrlApp"
}
#endif

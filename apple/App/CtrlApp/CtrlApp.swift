#if canImport(SwiftUI)
import SwiftUI

@main
struct CtrlApp: App {
    @State private var model = AppModel()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
        }
    }
}
#else
struct CtrlAppPlaceholder {
    let name = "CtrlApp"
}
#endif

import SwiftUI
struct ProbeNavView: View {
  var body: some View {
    NavigationStack {
      Text("nav")
    }
  }
}
@main struct ProbeNavApp: App {
  var body: some Scene { WindowGroup { ProbeNavView() } }
}

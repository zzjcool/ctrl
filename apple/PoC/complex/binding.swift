import SwiftUI
struct ProbeChild: View {
  @Binding var value: Int
  var body: some View { Text("value \(value)") }
}
struct ProbeBindView: View {
  @State var value = 1
  var body: some View {
    VStack(spacing: 4) {
      Text("bind")
      ProbeChild(value: $value)
    }
  }
}
@main struct ProbeBindApp: App {
  var body: some Scene { WindowGroup { ProbeBindView() } }
}

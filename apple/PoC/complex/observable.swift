import Foundation
import Observation
import SwiftUI
@Observable final class ProbeModel {
  var count = 0
}
struct ProbeObsView: View {
  @State var model = ProbeModel()
  var body: some View { Text("count \(model.count)") }
}
@main struct ProbeObsApp: App {
  var body: some Scene { WindowGroup { ProbeObsView() } }
}

import Charts
import SwiftUI
struct ProbeChartView: View {
  var body: some View {
    Chart { BarMark(x: .value("a", "one"), y: .value("b", 1)) }
  }
}
@main struct ProbeChartApp: App {
  var body: some Scene { WindowGroup { ProbeChartView() } }
}

import Foundation
import Dispatch
import SwiftUI

@_silgen_name("phase0_run")
func phase0_run(_ mode: Int32, _ outbuf: UnsafeMutablePointer<CChar>, _ cap: Int32)

@main
struct Phase0ProbeApp: App {
  var body: some Scene {
    WindowGroup {
      ProbeView()
    }
  }
}

struct ProbeView: View {
  @State var status = "idle"
  @State var detail = "tap a button"

  func start(_ mode: Int32) {
    status = "running mode \(mode)..."
    detail = ""
    DispatchQueue.global().async {
      let cap: Int32 = 32768
      let buffer = UnsafeMutablePointer<CChar>.allocate(capacity: Int(cap))
      buffer.initialize(repeating: 0, count: Int(cap))
      phase0_run(mode, buffer, cap)
      let result = String(cString: buffer)
      buffer.deallocate()
      DispatchQueue.main.async {
        status = "done mode \(mode)"
        detail = result
      }
    }
  }

  var body: some View {
    VStack(spacing: 10) {
      Text("Ctrl Phase 0 Probe")
      Text(status)
      VStack(spacing: 8) {
        Button("Run 7333 Read") { start(1) }
        Button("Run Mock SSE") { start(2) }
        Button("Run Upload Range") { start(3) }
        Button("Run All") { start(0) }
      }
      Text(detail)
    }
  }
}

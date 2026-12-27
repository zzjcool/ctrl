import Foundation
import Dispatch
import SwiftUI

@_silgen_name("phase1_run")
func phase1_run(_ mode: Int32, _ outbuf: UnsafeMutablePointer<CChar>, _ cap: Int32)

@main
struct Phase1ProbeApp: App {
  var body: some Scene {
    WindowGroup {
      ProbeView()
    }
  }
}

struct ProbeView: View {
  @State var detail = "status: idle\ntap a button"

  func start(_ mode: Int32) {
    detail = "status: running mode \(mode)..."
    DispatchQueue.global().async {
      let cap: Int32 = 32768
      let buffer = UnsafeMutablePointer<CChar>.allocate(capacity: Int(cap))
      buffer.initialize(repeating: 0, count: Int(cap))
      phase1_run(mode, buffer, cap)
      let result = String(cString: buffer)
      buffer.deallocate()
      DispatchQueue.main.async {
        detail = "status: done mode \(mode)\n" + result
      }
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text("Ctrl Phase 1 Probe").font(.headline).foregroundColor(.primary)
      VStack(spacing: 6) {
        Button("Run Real Read") { start(1) }
        Button("Run Auth/Cookie") { start(2) }
        Button("Run Focus/Sessions") { start(3) }
        Button("Run SSE") { start(4) }
      }
      Button("Run Errors/Empty") { start(5) }
      Text(detail).font(.body).foregroundColor(.primary)
    }.padding(12)
  }
}

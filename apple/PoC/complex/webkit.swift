import SwiftUI
import WebKit
struct ProbeWebView: UIViewRepresentable {
  func makeUIView(context: Context) -> WKWebView { WKWebView() }
  func updateUIView(_ view: WKWebView, context: Context) {}
}
@main struct ProbeWebApp: App {
  var body: some Scene { WindowGroup { ProbeWebView() } }
}

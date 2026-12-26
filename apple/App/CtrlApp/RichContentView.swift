#if canImport(SwiftUI) && canImport(WebKit) && canImport(UIKit)
import SwiftUI
@preconcurrency import WebKit
import UIKit
import CtrlKit

enum RichContentDocument {
    static func wrap(fragment: String, scheme: ColorScheme) -> String {
        let theme = CtrlDesignTokens.theme(dark: scheme == .dark)
        let bg = theme["bg"] ?? "#FFFCF7"
        let panel = theme["panel-2"] ?? "#F6F1E8"
        let fg = theme["fg"] ?? "#1B1922"
        let fgDim = theme["fg-dim"] ?? "#565268"
        let line = theme["line"] ?? "#EAE5DC"
        let accent = theme["accent"] ?? "#CC4929"
        let codeBg = theme["code-bg"] ?? panel
        let mono = "ui-monospace, SFMono-Regular, Menlo, monospace"
        return """
        <!doctype html>
        <html lang="en">
        <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
        <style>
        :root { color-scheme: \(scheme == .dark ? "dark" : "light"); }
        * { box-sizing: border-box; }
        html, body { margin: 0; padding: 0; background: \(bg); color: \(fg); font: 16px -apple-system, BlinkMacSystemFont, sans-serif; }
        body { padding: 12px; overflow-wrap: anywhere; }
        a { color: \(accent); }
        pre, code { font-family: \(mono); background: \(codeBg); border-radius: 8px; }
        pre { padding: 12px; overflow-x: auto; border: 1px solid \(line); }
        code { padding: 1px 4px; }
        table { border-collapse: collapse; width: 100%; }
        th, td { border: 1px solid \(line); padding: 6px 8px; text-align: left; }
        blockquote { margin: 8px 0; padding-left: 12px; border-left: 3px solid \(accent); color: \(fgDim); }
        .ctrl-rich-actions { display: flex; gap: 8px; margin-top: 16px; }
        button { border: 1px solid \(line); background: \(panel); color: \(fg); border-radius: 8px; padding: 8px 12px; font: inherit; }
        </style>
        </head>
        <body>
        <main id="ctrl-root">\(fragment)</main>
        <div class="ctrl-rich-actions">
        <button id="ctrl-js-ping" type="button">Ping native</button>
        </div>
        <script>
        window.ctrl = {
          postMessage: function(payload) {
            window.webkit.messageHandlers.ctrl.postMessage(payload);
          },
          setText: function(selector, text) {
            var el = document.querySelector(selector);
            if (el) { el.textContent = text; }
          }
        };
        document.getElementById('ctrl-js-ping').addEventListener('click', function() {
          window.webkit.messageHandlers.ctrl.postMessage({ type: 'ping', at: new Date().toISOString() });
        });
        window.addEventListener('load', function() {
          window.webkit.messageHandlers.ctrl.postMessage({ type: 'ready' });
        });
        </script>
        </body>
        </html>
        """
    }

    static func escape(_ text: String) -> String {
        text
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
    }
}

struct RichContentView: UIViewRepresentable {
    var html: String
    var script: String?
    var onMessage: (String) -> Void
    var onReady: () -> Void

    init(
        html: String,
        script: String? = nil,
        onMessage: @escaping (String) -> Void = { _ in },
        onReady: @escaping () -> Void = {}
    ) {
        self.html = html
        self.script = script
        self.onMessage = onMessage
        self.onReady = onReady
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(onMessage: onMessage, onReady: onReady)
    }

    func makeUIView(context: Context) -> WKWebView {
        let controller = WKUserContentController()
        controller.add(context.coordinator, name: "ctrl")
        let shim = """
        window.ctrl = window.ctrl || {};
        window.ctrl.postMessage = function(payload) {
          window.webkit.messageHandlers.ctrl.postMessage(payload);
        };
        """
        controller.addUserScript(
            WKUserScript(source: shim, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        let configuration = WKWebViewConfiguration()
        configuration.userContentController = controller
        configuration.websiteDataStore = .nonPersistent()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.allowsBackForwardNavigationGestures = false
        webView.isInspectable = true
        context.coordinator.webView = webView
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.onMessage = onMessage
        context.coordinator.onReady = onReady
        if context.coordinator.loadedHTML != html {
            context.coordinator.loadedHTML = html
            context.coordinator.loadedScript = nil
            context.coordinator.pendingScript = script
            webView.loadHTMLString(html, baseURL: nil)
        } else if let script, script != context.coordinator.loadedScript {
            context.coordinator.run(script)
        }
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "ctrl")
        webView.configuration.userContentController.removeAllUserScripts()
        webView.navigationDelegate = nil
        coordinator.webView = nil
    }

    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        weak var webView: WKWebView?
        var onMessage: (String) -> Void
        var onReady: () -> Void
        var loadedHTML: String?
        var loadedScript: String?
        var pendingScript: String?

        init(onMessage: @escaping (String) -> Void, onReady: @escaping () -> Void) {
            self.onMessage = onMessage
            self.onReady = onReady
        }


        func userContentController(
            _ userContentController: WKUserContentController,
            didReceive message: WKScriptMessage
        ) {
            guard message.name == "ctrl" else { return }
            if let text = message.body as? String {
                onMessage(text)
            } else if JSONSerialization.isValidJSONObject(message.body),
                      let data = try? JSONSerialization.data(withJSONObject: message.body),
                      let text = String(data: data, encoding: .utf8) {
                onMessage(text)
            } else {
                onMessage(String(describing: message.body))
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            onReady()
            if let pending = pendingScript {
                pendingScript = nil
                run(pending)
            }
        }

        func run(_ script: String) {
            loadedScript = script
            guard let webView else {
                pendingScript = script
                return
            }
            webView.evaluateJavaScript(script) { [weak self] result, error in
                if let error {
                    self?.onMessage("js_error: \(error.localizedDescription)")
                } else if let result {
                    self?.onMessage("js_result: \(result)")
                }
            }
        }
    }
}
#else
struct RichContentView {
    var html: String
    var script: String?
    var onMessage: (String) -> Void
    var onReady: () -> Void

    init(
        html: String,
        script: String? = nil,
        onMessage: @escaping (String) -> Void = { _ in },
        onReady: @escaping () -> Void = {}
    ) {
        self.html = html
        self.script = script
        self.onMessage = onMessage
        self.onReady = onReady
    }
}
#endif

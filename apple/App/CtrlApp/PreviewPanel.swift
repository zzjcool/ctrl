#if canImport(SwiftUI)
import SwiftUI
import CtrlKit
import Observation
import Foundation
import WebKit
#if os(macOS)
import AppKit
#elseif os(iOS)
import UIKit
#endif

// MARK: - Coordinator

@Observable
@MainActor
final class PreviewCoordinator {
    var reference: String? = nil
    var isPresented: Bool = false
    var isMaximized: Bool = false
    private(set) var reloadSerial: Int = 0

    var serverBaseURL: URL? = nil
    var authorizationHeader: String? = nil

    init() {}

    func configure(serverBaseURL: URL?, authorizationHeader: String? = nil) {
        self.serverBaseURL = serverBaseURL
        self.authorizationHeader = authorizationHeader
    }

    func open(_ reference: String) {
        let trimmed = reference.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        self.reference = trimmed
        self.isPresented = true
        self.isMaximized = false
        self.reloadSerial &+= 1
    }

    func open(_ reference: String, serverBaseURL: URL?, authorizationHeader: String? = nil) {
        configure(serverBaseURL: serverBaseURL, authorizationHeader: authorizationHeader)
        open(reference)
    }

    func close() {
        isPresented = false
        isMaximized = false
    }

    func toggleMaximized() {
        isMaximized.toggle()
    }

    func reload() {
        reloadSerial &+= 1
    }
}

// MARK: - Host

@MainActor
private enum PreviewHostMetrics {
    static var size: CGSize {
        #if os(iOS)
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let windows = scenes.flatMap({ $0.windows })
        if let window = windows.first(where: { $0.isKeyWindow }) ?? windows.first {
            return window.bounds.size
        }
        return UIScreen.main.bounds.size
        #else
        if let window = NSApp.keyWindow ?? NSApp.mainWindow ?? NSApp.windows.first {
            if let content = window.contentView {
                return content.bounds.size
            }
            return window.frame.size
        }
        return NSScreen.main?.visibleFrame.size ?? CGSize(width: 1280, height: 900)
        #endif
    }
}

struct PreviewPanelHost: View {
    @Environment(PreviewCoordinator.self) private var environmentCoordinator: PreviewCoordinator?

    var body: some View {
        if let coordinator = environmentCoordinator {
            PreviewPanelContent(coordinator: coordinator, availableSize: PreviewHostMetrics.size)
        }
    }
}

private struct PreviewPanelContent: View {
    let coordinator: PreviewCoordinator
    let availableSize: CGSize

    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.openURL) private var openURL
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    #endif

    @State private var loadKey: PreviewLoadKey?
    @State private var phase: PreviewPhase = .loading
    @State private var dragOffset: CGFloat = 0

    var body: some View {
        let insets = PreviewSafeArea.insets
        let compact = usesCompactSheet(width: availableSize.width)
        let presented = coordinator.isPresented && coordinator.reference != nil
        let reference = coordinator.reference
        let isMaximized = coordinator.isMaximized
        let reloadSerial = coordinator.reloadSerial
        let serverBaseURL = coordinator.serverBaseURL
        let authorizationHeader = coordinator.authorizationHeader
        ZStack(alignment: compact ? .bottom : .trailing) {
            if presented, let reference {
                if compact && !isMaximized {
                    scrimView(coordinator: coordinator)
                        .transition(.opacity)
                }
                panelView(
                    coordinator: coordinator,
                    reference: reference,
                    isMaximized: isMaximized,
                    reloadSerial: reloadSerial,
                    serverBaseURL: serverBaseURL,
                    authorizationHeader: authorizationHeader,
                    compact: compact,
                    insets: insets,
                    fullHeight: availableSize.height,
                    availableSize: availableSize
                )
                .offset(y: compact && !isMaximized ? dragOffset : 0)
                .transition(panelTransition(compact: compact))
            }
        }
        .frame(width: availableSize.width, height: availableSize.height, alignment: compact ? .bottom : .trailing)
        .allowsHitTesting(presented)
        .accessibilityHidden(!presented)
        .animation(reduceMotion ? nil : CtrlDesign.easeOut, value: presented)
        .animation(reduceMotion ? nil : CtrlDesign.easeOut, value: isMaximized)
        .onChange(of: presented) { _, _ in
            dragOffset = 0
        }
        .onChange(of: reference) { _, _ in
            dragOffset = 0
        }
    }

    private func usesCompactSheet(width: CGFloat) -> Bool {
        #if os(iOS)
        if horizontalSizeClass == .compact { return true }
        return width < 600
        #else
        return false
        #endif
    }

    private func panelTransition(compact: Bool) -> AnyTransition {
        if reduceMotion { return .identity }
        return .move(edge: compact ? .bottom : .trailing)
    }

    private func closePreview(_ coordinator: PreviewCoordinator) {
        withAnimation(reduceMotion ? nil : CtrlDesign.easeOut) {
            coordinator.close()
        }
    }

    private func scrimView(coordinator: PreviewCoordinator) -> some View {
        CtrlDesign.color("scrim", palette: palette, dark: dark)
            .ignoresSafeArea()
            .contentShape(Rectangle())
            .onTapGesture {
                closePreview(coordinator)
            }
            .accessibilityElement()
            .accessibilityIdentifier("preview-scrim")
            .accessibilityLabel(Text(PreviewStrings.close))
            .accessibilityAddTraits(.isButton)
    }

    @ViewBuilder
    private func panelView(
        coordinator: PreviewCoordinator,
        reference: String,
        isMaximized: Bool,
        reloadSerial: Int,
        serverBaseURL: URL?,
        authorizationHeader: String?,
        compact: Bool,
        insets: EdgeInsets,
        fullHeight: CGFloat,
        availableSize: CGSize
    ) -> some View {
        let isMax = isMaximized
        let panelColor = CtrlDesign.color("surface", palette: palette, dark: dark)
        let lineColor = CtrlDesign.color("line", palette: palette, dark: dark)
        let strongLineColor = CtrlDesign.color("line-strong", palette: palette, dark: dark)

        let width = compact
            ? availableSize.width
            : (isMax ? availableSize.width : regularPanelWidth(availableWidth: availableSize.width))
        let height = compact
            ? (isMax ? fullHeight : bottomSheetHeight(fullHeight: fullHeight))
            : availableSize.height
        let cornerRadius: CGFloat = compact && !isMax ? CtrlDesign.rSheet : 0
        let shape = UnevenRoundedRectangle(
            topLeadingRadius: cornerRadius,
            bottomLeadingRadius: 0,
            bottomTrailingRadius: 0,
            topTrailingRadius: cornerRadius,
            style: .continuous
        )
        let topInset: CGFloat = compact ? (isMax ? insets.top : 0) : insets.top
        let bottomInset: CGFloat = insets.bottom
        let resolvedURL = try? PreviewReference.resolve(reference, serverBaseURL: serverBaseURL).url
        let key = PreviewLoadKey(
            reference: reference,
            reloadSerial: reloadSerial,
            serverBaseURL: serverBaseURL,
            authorizationHeader: authorizationHeader
        )
        let visiblePhase: PreviewPhase = loadKey == key ? phase : .loading
        let drag = DragGesture(minimumDistance: 8, coordinateSpace: .global)
            .onChanged { value in
                guard compact, !isMax else { return }
                if value.translation.height > 0 {
                    dragOffset = value.translation.height
                }
            }
            .onEnded { value in
                guard compact, !isMax else { return }
                if value.translation.height > 80 || value.predictedEndTranslation.height > 170 {
                    closePreview(coordinator)
                } else {
                    withAnimation(reduceMotion ? nil : .spring(response: 0.3, dampingFraction: 0.86)) {
                        dragOffset = 0
                    }
                }
            }

        VStack(spacing: 0) {
            PreviewPanelHeader(
                displayName: PreviewReference.displayName(for: reference),
                compact: compact,
                isMaximized: isMax,
                topInset: topInset,
                canOpenTab: resolvedURL != nil,
                onOpenTab: {
                    if let resolvedURL {
                        openURL(resolvedURL)
                    }
                },
                onToggleMax: {
                    coordinator.toggleMaximized()
                },
                onReload: {
                    coordinator.reload()
                },
                onClose: {
                    closePreview(coordinator)
                }
            )
            .gesture(drag, including: compact && !isMax ? .all : .none)

            PreviewPanelBodyView(
                phase: visiblePhase,
                onRetry: {
                    coordinator.reload()
                }
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding(.bottom, bottomInset)
        }
        .frame(width: width, height: height, alignment: .top)
        .background(shape.fill(panelColor))
        .clipShape(shape)
        .overlay {
            if compact {
                shape.strokeBorder(strongLineColor, lineWidth: 1)
            }
        }
        .overlay(alignment: .leading) {
            if !compact {
                Rectangle()
                    .fill(lineColor)
                    .frame(width: 1)
            }
        }
        .shadow(
            color: compact && !isMax && !reduceTransparency
                ? CtrlDesign.shadow(palette: palette, dark: dark, strong: false)
                : Color.clear,
            radius: 32,
            x: 0,
            y: 8
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("preview-panel")
        .task(id: key) {
            await performLoad(key: key, reference: reference)
        }
    }

    private func regularPanelWidth(availableWidth: CGFloat) -> CGFloat {
        let preferred = min(400, availableWidth * 0.56)
        return min(availableWidth, max(360, preferred))
    }

    private func bottomSheetHeight(fullHeight: CGFloat) -> CGFloat {
        min(max(fullHeight, 0) * 0.8, 680)
    }

    @MainActor
    private func performLoad(key: PreviewLoadKey, reference: String) async {
        loadKey = key
        phase = .loading
        do {
            let target = try PreviewReference.resolve(reference, serverBaseURL: key.serverBaseURL)
            let includeAuthorization = PreviewReference.isSameOrigin(target.url, key.serverBaseURL)
            let result = try await PreviewFetcher.fetch(
                url: target.url,
                authorizationHeader: key.authorizationHeader,
                includeAuthorization: includeAuthorization,
                baseURL: target.baseURL
            )
            guard !Task.isCancelled else { return }
            loadKey = key
            phase = .content(html: result.html, baseURL: result.baseURL, token: key.token)
        } catch is CancellationError {
            return
        } catch let error as URLError where error.code == .cancelled {
            return
        } catch let error as PreviewResolveError {
            guard !Task.isCancelled else { return }
            loadKey = key
            phase = .error(message: error.message)
        } catch let error as PreviewFetchError {
            guard !Task.isCancelled else { return }
            loadKey = key
            phase = .error(message: error.message)
        } catch {
            guard !Task.isCancelled else { return }
            loadKey = key
            phase = .error(message: PreviewStrings.networkErrorFull)
        }
    }
}

// MARK: - Safe area

@MainActor
private enum PreviewSafeArea {
    static var insets: EdgeInsets {
        #if os(iOS)
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let windows = scenes.flatMap { $0.windows }
        let window = windows.first(where: { $0.isKeyWindow }) ?? windows.first
        let raw = window?.safeAreaInsets ?? .zero
        return EdgeInsets(top: raw.top, leading: raw.left, bottom: raw.bottom, trailing: raw.right)
        #else
        return EdgeInsets()
        #endif
    }
}

// MARK: - Header

private struct PreviewPanelHeader: View {
    let displayName: String
    let compact: Bool
    let isMaximized: Bool
    let topInset: CGFloat
    let canOpenTab: Bool
    let onOpenTab: () -> Void
    let onToggleMax: () -> Void
    let onReload: () -> Void
    let onClose: () -> Void

    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private var panelColor: Color {
        CtrlDesign.color("surface", palette: palette, dark: dark)
    }

    private var lineColor: Color {
        CtrlDesign.color("line", palette: palette, dark: dark)
    }

    private var fgColor: Color {
        CtrlDesign.color("fg", palette: palette, dark: dark)
    }

    private var grabberColor: Color {
        CtrlDesign.color("conn-ok", palette: palette, dark: dark)
    }

    private var iconButtonSize: CGFloat {
        compact ? 44 : 36
    }

    var body: some View {
        VStack(spacing: 0) {
            if compact && !isMaximized {
                ZStack(alignment: .top) {
                    Capsule()
                        .fill(grabberColor)
                        .frame(width: 36, height: 4)
                        .padding(.top, 16)
                        .accessibilityHidden(true)
                }
                .frame(height: 24)
                .frame(maxWidth: .infinity)
                .accessibilityIdentifier("preview-grabber")
            }
            headerRow
                .padding(.top, topInset)
        }
        .background(panelColor)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(lineColor)
                .frame(height: 1)
        }
        .contentShape(Rectangle())
    }

    private var headerRow: some View {
        HStack(spacing: 8) {
            Text(displayName.isEmpty ? PreviewStrings.previewTitle : displayName)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(fgColor)
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("preview-name")

            PreviewIconButton(
                systemName: "arrow.up.right.square",
                label: PreviewStrings.openInNewTab,
                identifier: "preview-open-tab",
                size: iconButtonSize,
                action: onOpenTab
            )
            .disabled(!canOpenTab)

            PreviewIconButton(
                systemName: isMaximized ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right",
                label: isMaximized ? PreviewStrings.exitFullScreen : PreviewStrings.fullScreen,
                identifier: "preview-max",
                size: iconButtonSize,
                action: onToggleMax
            )
            .accessibilityAddTraits(isMaximized ? .isSelected : [])

            PreviewIconButton(
                systemName: "arrow.clockwise",
                label: PreviewStrings.reload,
                identifier: "preview-reload",
                size: iconButtonSize,
                action: onReload
            )

            PreviewIconButton(
                systemName: "xmark",
                label: PreviewStrings.close,
                identifier: "preview-close",
                size: iconButtonSize,
                action: onClose
            )
            .keyboardShortcut(.cancelAction)
        }
        .padding(.horizontal, 16)
        .frame(height: 48)
    }
}

private struct PreviewIconButton: View {
    let systemName: String
    let label: String
    let identifier: String
    let size: CGFloat
    let action: () -> Void

    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                .frame(width: size, height: size)
                .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .buttonStyle(PreviewIconButtonStyle(palette: palette, dark: dark, radius: 8))
        .opacity(isEnabled ? 1 : 0.4)
        .accessibilityLabel(Text(label))
        .accessibilityIdentifier(identifier)
    }
}

private struct PreviewIconButtonStyle: ButtonStyle {
    let palette: CtrlPalette
    let dark: Bool
    let radius: CGFloat

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .fill(
                        configuration.isPressed
                            ? CtrlDesign.wash("fg", 0.08, palette: palette, dark: dark)
                            : Color.clear
                    )
            )
            .opacity(configuration.isPressed ? 0.7 : 1)
    }
}

// MARK: - Body

private enum PreviewPhase: Sendable {
    case loading
    case error(message: String)
    case content(html: String, baseURL: URL?, token: String)
}

private struct PreviewPanelBodyView: View {
    let phase: PreviewPhase
    let onRetry: () -> Void

    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        switch phase {
        case .loading:
            VStack(spacing: 12) {
                ProgressView()
                    .progressViewStyle(.circular)
                    .controlSize(.small)
                    .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
                Text(PreviewStrings.loading)
                    .font(.system(size: 12, weight: .regular))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("preview-loading")

        case .error(let message):
            VStack(spacing: 8) {
                Text(message)
                    .font(.system(size: 14, weight: .regular))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("preview-error-message")
                Button(action: onRetry) {
                    Text(PreviewStrings.retry)
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                        .padding(.horizontal, 12)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("preview-retry")
            }
            .padding(16)
            .frame(maxWidth: .infinity, maxHeight: .infinity)

        case .content(let html, let baseURL, let token):
            PreviewWebView(html: html, baseURL: baseURL, token: token)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityIdentifier("preview-content")
        }
    }
}

// MARK: - WebKit

private struct PreviewWebView: View {
    let html: String
    let baseURL: URL?
    let token: String

    var body: some View {
        #if os(macOS)
        PreviewMacWebView(html: html, baseURL: baseURL, token: token)
        #else
        PreviewIOSWebView(html: html, baseURL: baseURL, token: token)
        #endif
    }
}

@MainActor
private final class PreviewWebCoordinator {
    private var loadedToken: String?

    func load(webView: WKWebView, html: String, baseURL: URL?, token: String) {
        guard loadedToken != token else { return }
        loadedToken = token
        webView.loadHTMLString(html, baseURL: baseURL)
    }
}

#if os(macOS)
private struct PreviewMacWebView: NSViewRepresentable {
    let html: String
    let baseURL: URL?
    let token: String

    func makeCoordinator() -> PreviewWebCoordinator {
        PreviewWebCoordinator()
    }

    func makeNSView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.underPageBackgroundColor = .clear
        return webView
    }

    func updateNSView(_ webView: WKWebView, context: Context) {
        context.coordinator.load(webView: webView, html: html, baseURL: baseURL, token: token)
    }
}
#else
private struct PreviewIOSWebView: UIViewRepresentable {
    let html: String
    let baseURL: URL?
    let token: String

    func makeCoordinator() -> PreviewWebCoordinator {
        PreviewWebCoordinator()
    }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.load(webView: webView, html: html, baseURL: baseURL, token: token)
    }
}
#endif

// MARK: - Reference resolution

private struct PreviewLoadKey: Hashable, Sendable {
    let reference: String
    let reloadSerial: Int
    let serverBaseURL: URL?
    let authorizationHeader: String?

    var token: String {
        "\(reference)|\(reloadSerial)|\(serverBaseURL?.absoluteString ?? "")|\(authorizationHeader ?? "")"
    }
}

private struct PreviewTarget: Sendable {
    let url: URL
    let baseURL: URL?
}

private enum PreviewResolveError: Error, Sendable {
    case emptyReference
    case missingServer
    case invalidReference

    var message: String {
        switch self {
        case .emptyReference, .invalidReference:
            return PreviewStrings.invalidReference
        case .missingServer:
            return PreviewStrings.missingServer
        }
    }
}

private enum PreviewReference {
    static let apiPath = "/api/v1/preview"

    static func resolve(_ raw: String, serverBaseURL: URL?) throws -> PreviewTarget {
        let value = trimmed(raw)
        guard !value.isEmpty else { throw PreviewResolveError.emptyReference }

        if let direct = absoluteHTTPURL(value) {
            return PreviewTarget(url: direct, baseURL: contentBaseURL(for: direct))
        }

        if value.hasPrefix("//"), let base = serverBaseURL, let scheme = base.scheme,
           let url = URL(string: "\(scheme):\(value)"), let host = url.host, !host.isEmpty {
            return PreviewTarget(url: url, baseURL: contentBaseURL(for: url))
        }

        if value.hasPrefix("/") || value.lowercased().hasPrefix("api/") {
            guard let base = serverBaseURL else { throw PreviewResolveError.missingServer }
            let path = value.hasPrefix("/") ? value : "/" + value
            if path.contains("/api/preview") || path.contains("/api/v1/preview") {
                guard let url = URL(string: path, relativeTo: base)?.absoluteURL else {
                    throw PreviewResolveError.invalidReference
                }
                return PreviewTarget(url: url, baseURL: contentBaseURL(for: url))
            }
        }

        guard let base = serverBaseURL else { throw PreviewResolveError.missingServer }
        let name = queryPathValue(from: value) ?? leafName(value)
        guard !name.isEmpty, name != ".", name != ".." else { throw PreviewResolveError.invalidReference }
        guard let url = previewAPIURL(base: base, fileName: name) else {
            throw PreviewResolveError.invalidReference
        }
        return PreviewTarget(url: url, baseURL: contentBaseURL(for: url))
    }

    static func displayName(for raw: String) -> String {
        let value = trimmed(raw)
        guard !value.isEmpty else { return "" }
        if let url = absoluteHTTPURL(value) {
            if let queryPath = queryPathValue(from: value) {
                return leafName(queryPath)
            }
            let last = url.lastPathComponent.removingPercentEncoding ?? url.lastPathComponent
            if !last.isEmpty, last != "/" {
                return leafName(last)
            }
            if let host = url.host, !host.isEmpty { return host }
            return value
        }
        if let queryPath = queryPathValue(from: value) {
            return leafName(queryPath)
        }
        return leafName(value)
    }

    static func isSameOrigin(_ url: URL, _ base: URL?) -> Bool {
        guard let base,
              let a = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let b = URLComponents(url: base, resolvingAgainstBaseURL: false) else {
            return false
        }
        let aScheme = a.scheme?.lowercased() ?? ""
        let bScheme = b.scheme?.lowercased() ?? ""
        let aHost = a.host?.lowercased() ?? ""
        let bHost = b.host?.lowercased() ?? ""
        let aPort = a.port ?? defaultPort(for: aScheme)
        let bPort = b.port ?? defaultPort(for: bScheme)
        return !aScheme.isEmpty && aScheme == bScheme && aHost == bHost && aPort == bPort
    }

    private static func defaultPort(for scheme: String) -> Int {
        switch scheme {
        case "http": return 80
        case "https": return 443
        default: return -1
        }
    }

    private static func trimmed(_ raw: String) -> String {
        var value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while value.count >= 2 {
            let first = value.first
            let last = value.last
            let quoted = (first == "\"" && last == "\"")
                || (first == "'" && last == "'")
                || (first == "`" && last == "`")
            guard quoted else { break }
            value = String(value.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return value
    }

    private static func absoluteHTTPURL(_ value: String) -> URL? {
        guard let url = URL(string: value),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host,
              !host.isEmpty else {
            return nil
        }
        return url
    }

    private static func queryPathValue(from value: String) -> String? {
        guard let components = URLComponents(string: value),
              let item = components.queryItems?.first(where: { $0.name == "path" }),
              let pathValue = item.value,
              !pathValue.isEmpty else {
            return nil
        }
        return pathValue
    }

    private static func leafName(_ raw: String) -> String {
        var value = raw
        if let query = value.firstIndex(of: "?") {
            value = String(value[..<query])
        }
        if let fragment = value.firstIndex(of: "#") {
            value = String(value[..<fragment])
        }
        value = value.replacingOccurrences(of: "\\", with: "/")
        let parts = value.split(separator: "/").map(String.init).filter { !$0.isEmpty }
        let leaf = parts.last ?? value
        let decoded = leaf.removingPercentEncoding ?? leaf
        return decoded.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func previewAPIURL(base: URL, fileName: String) -> URL? {
        guard var components = URLComponents(url: base, resolvingAgainstBaseURL: false),
              components.scheme != nil,
              components.host != nil else {
            return nil
        }
        var basePath = components.path
        if basePath.hasSuffix("/") { basePath.removeLast() }
        components.path = basePath + apiPath
        components.queryItems = [URLQueryItem(name: "path", value: fileName)]
        components.fragment = nil
        return components.url
    }

    private static func contentBaseURL(for url: URL) -> URL? {
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return nil
        }
        let path = components.path
        let isPreviewAPI = path.contains("/api/preview") || path.contains("/api/v1/preview")
        if isPreviewAPI {
            components.path = "/"
        } else {
            let directory = (path as NSString).deletingLastPathComponent
            if directory.isEmpty {
                components.path = "/"
            } else {
                components.path = directory.hasSuffix("/") ? directory : directory + "/"
            }
        }
        components.query = nil
        components.fragment = nil
        return components.url
    }
}

// MARK: - Fetching

private struct PreviewFetchResult: Sendable {
    let html: String
    let baseURL: URL?
}

private enum PreviewFetchError: Error, Sendable {
    case notHTTP
    case status(Int)
    case tooLarge
    case decoding
    case network

    var message: String {
        switch self {
        case .notHTTP, .network:
            return PreviewStrings.networkErrorFull
        case .status(let code):
            return PreviewStrings.statusError(code)
        case .tooLarge:
            return PreviewStrings.tooLargeError
        case .decoding:
            return PreviewStrings.decodingError
        }
    }
}

private enum PreviewFetcher {
    static let maxBytes = 1_310_720
    static let timeout: TimeInterval = 20

    nonisolated static func fetch(
        url: URL,
        authorizationHeader: String?,
        includeAuthorization: Bool,
        baseURL: URL?
    ) async throws -> PreviewFetchResult {
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = timeout
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("text/html,application/xhtml+xml,*/*;q=0.8", forHTTPHeaderField: "Accept")
        if includeAuthorization, let authorizationHeader, !authorizationHeader.isEmpty {
            request.setValue(authorizationHeader, forHTTPHeaderField: "Authorization")
        }
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await URLSession.shared.data(for: request)
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as URLError where error.code == .cancelled {
            throw CancellationError()
        } catch {
            throw PreviewFetchError.network
        }
        if Task.isCancelled { throw CancellationError() }
        guard let http = response as? HTTPURLResponse else {
            throw PreviewFetchError.notHTTP
        }
        guard (200..<300).contains(http.statusCode) else {
            if http.statusCode == 413 { throw PreviewFetchError.tooLarge }
            throw PreviewFetchError.status(http.statusCode)
        }
        if data.count > maxBytes { throw PreviewFetchError.tooLarge }
        guard let html = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1) else {
            throw PreviewFetchError.decoding
        }
        return PreviewFetchResult(html: html, baseURL: baseURL)
    }
}

// MARK: - Strings

private enum PreviewStrings {
    private static var isChinese: Bool {
        let override = (UserDefaults.standard.string(forKey: "ctrl.apple.language") ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        if override.hasPrefix("zh") { return true }
        if override.hasPrefix("en") { return false }
        let preferred = Locale.preferredLanguages.first?.lowercased() ?? ""
        return preferred.hasPrefix("zh")
    }

    static var loading: String { isChinese ? "加载中" : "Loading" }
    static var retry: String { isChinese ? "重试" : "Retry" }
    static var close: String { isChinese ? "关闭预览" : "Close preview" }
    static var fullScreen: String { isChinese ? "全屏" : "Full screen" }
    static var exitFullScreen: String { isChinese ? "退出全屏" : "Exit full screen" }
    static var reload: String { isChinese ? "刷新" : "Reload" }
    static var openInNewTab: String { isChinese ? "在新标签页打开" : "Open in new tab" }
    static var missingServer: String { isChinese ? "未配置预览服务器" : "Preview server not configured" }
    static var invalidReference: String { isChinese ? "无效的预览地址" : "Invalid preview reference" }
    static var failedPrefix: String { isChinese ? "文件加载失败：" : "Failed to load file: " }
    static var networkError: String { isChinese ? "网络异常" : "Network error" }
    static var networkErrorFull: String { "\(failedPrefix)\(networkError)" }
    static var tooLargeError: String {
        isChinese
            ? "文件加载失败：文件超过 1.25MB（服务端预览上限）"
            : "Failed to load file: file exceeds 1.25MB (server preview limit)"
    }
    static var decodingError: String {
        isChinese ? "文件加载失败：无法解码内容" : "Failed to load file: unable to decode content"
    }
    static func statusError(_ code: Int) -> String {
        "\(failedPrefix)\(code)"
    }
    static var previewTitle: String { isChinese ? "预览" : "Preview" }
}
#else
enum PreviewPanelFallback {
    static let available = false
}
#endif

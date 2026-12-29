#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

struct UnlockView: View {
    private enum Field: Hashable {
        case server
        case token
    }

    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var tokenInput = ""
    @State private var pairExpanded = false
    @FocusState private var focusedField: Field?

    var body: some View {
        @Bindable var model = model
        ScrollView {
            VStack(alignment: .leading, spacing: CtrlDesign.s5) {
                header
                panel(urlBinding: $model.serverURLText)
                hint
            }
            .padding(.horizontal, CtrlDesign.s4)
            .padding(.vertical, CtrlDesign.s6)
            .frame(maxWidth: contentMaxWidth, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .center)
        }
        .background(backgroundView)
        .ctrlDismissKeyboardOnScroll()
        .task(id: model.serverURLText) {
            do {
                try await Task.sleep(nanoseconds: 350_000_000)
            } catch {
                return
            }
            if Task.isCancelled { return }
            await model.probeAuthStatus()
        }
        .onChange(of: model.pairPhase) { _, phase in
            if expandsPairing(phase) {
                pairExpanded = true
            }
        }
        .onAppear {
            if expandsPairing(model.pairPhase) {
                pairExpanded = true
            }
        }
        .onDisappear {
            model.stopPairing()
        }
    }

    private var contentMaxWidth: CGFloat {
        #if os(macOS)
        return 460
        #else
        return 440
        #endif
    }

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    private var backgroundView: some View {
        ZStack {
            CtrlDesign.page(palette: palette, dark: dark)
            c("accent")
                .opacity(dark ? 0.06 : 0.03)
        }
        .ignoresSafeArea()
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s3) {
            HStack(spacing: CtrlDesign.s3) {
                CtrlBrandMark(size: 46)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Ctrl")
                        .ctrlFont(.display)
                        .foregroundStyle(c("fg"))
                    HStack(spacing: 5) {
                        CtrlStatusDot(token: probeToken, size: 6, pulsing: probePulsing)
                        Text(probeText)
                            .ctrlFont(.tinyMedium)
                            .foregroundStyle(c("fg-muted"))
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 0)
            }
            VStack(alignment: .leading, spacing: CtrlDesign.s1) {
                Text(model.localized("unlock.title"))
                    .ctrlFont(.title)
                    .foregroundStyle(c("fg"))
                Text(model.localized("unlock.subtitle"))
                    .ctrlFont(.small)
                    .foregroundStyle(c("fg-dim"))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func panel(urlBinding: Binding<String>) -> some View {
        CtrlCard(fill: "glass", padding: CtrlDesign.s5, radius: 28) {
            VStack(alignment: .leading, spacing: 0) {
                serverSection(urlBinding: urlBinding)
                CtrlHairline()
                    .padding(.vertical, CtrlDesign.s4)
                tokenSection
                CtrlHairline()
                    .padding(.vertical, CtrlDesign.s4)
                pairingSection
            }
        }
    }

    private func fieldLabel(_ text: String) -> some View {
        Text(text)
            .ctrlFont(.microMedium)
            .foregroundStyle(c("fg-muted"))
    }

    private func serverSection(urlBinding: Binding<String>) -> some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            fieldLabel(model.localized("auth.serverURL"))
            CtrlInputBox(palette: palette, dark: dark, focused: focusedField == .server, fillInset: true) {
                HStack(spacing: CtrlDesign.s2) {
                    Image(systemName: "server.rack")
                        .ctrlSymbol(size: 13, weight: .medium)
                        .foregroundStyle(c("fg-muted"))
                        .accessibilityHidden(true)
                    TextField(model.localized("auth.serverURL"), text: urlBinding)
                        .textFieldStyle(.plain)
                        .ctrlFont(.monoSmall)
                        .ctrlURLInput()
                        .focused($focusedField, equals: .server)
                        .onSubmit {
                            Task { await model.probeAuthStatus() }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityLabel(Text(model.localized("auth.serverURL")))
                }
            }
            HStack(spacing: CtrlDesign.s2) {
                CtrlStatusDot(token: probeToken, size: 7, pulsing: probePulsing)
                Text(probeText)
                    .ctrlFont(.micro)
                    .foregroundStyle(c(probeToken))
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityLabel(Text(model.localized("a11y.status")))
                Spacer(minLength: CtrlDesign.s2)
                CtrlIconButton(
                    systemName: "arrow.clockwise",
                    accessibilityLabel: model.localized("a11y.refresh"),
                    size: 15
                ) {
                    Task { await model.probeAuthStatus() }
                }
            }
        }
    }

    private var tokenSection: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s2) {
            fieldLabel(model.localized("unlock.tokenLabel"))
            CtrlInputBox(palette: palette, dark: dark, focused: focusedField == .token, fillInset: true) {
                HStack(spacing: CtrlDesign.s2) {
                    Image(systemName: "key")
                        .ctrlSymbol(size: 13, weight: .medium)
                        .foregroundStyle(c("fg-muted"))
                        .accessibilityHidden(true)
                    SecureField(model.localized("unlock.tokenPlaceholder"), text: $tokenInput)
                        .textFieldStyle(.plain)
                        .ctrlFont(.monoSmall)
                        .ctrlTokenInput()
                        .privacySensitive()
                        .focused($focusedField, equals: .token)
                        .onSubmit {
                            submit()
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityLabel(Text(model.localized("unlock.tokenLabel")))
                        .accessibilityHint(Text(model.localized("unlock.subtitle")))
                }
            }
            if let message = model.authErrorMessage, !message.isEmpty {
                ErrorBanner(message: message, retry: { submit() })
            }
            Button {
                submit()
            } label: {
                HStack(spacing: CtrlDesign.s2) {
                    if model.isAuthenticating {
                        ProgressView()
                            .controlSize(.small)
                            .tint(c("on-accent"))
                    }
                    Text(model.localized("unlock.submit"))
                        .fontWeight(.semibold)
                }
                .frame(maxWidth: .infinity, minHeight: CtrlDesign.controlLarge)
                .contentShape(Rectangle())
            }
            .ctrlNativeGlassButton(.tinted("accent"))
            .disabled(!canSubmit)
            .keyboardShortcut(.defaultAction)
            .accessibilityLabel(Text(model.localized("unlock.submit")))
            .padding(.top, CtrlDesign.s1)
        }
    }

    @ViewBuilder
    private var pairingSection: some View {
        CtrlDisclosure(expanded: $pairExpanded) {
            HStack(spacing: CtrlDesign.s2) {
                Image(systemName: "link")
                    .ctrlSymbol(size: 13, weight: .semibold)
                    .foregroundStyle(c("accent"))
                    .accessibilityHidden(true)
                Text(model.localized("pair.title"))
                    .ctrlFont(.smallSemibold)
                    .foregroundStyle(c("fg"))
                Spacer(minLength: CtrlDesign.s2)
            }
        } content: {
            VStack(alignment: .leading, spacing: CtrlDesign.s3) {
                Text(model.localized("pair.subtitle"))
                    .ctrlFont(.small)
                    .foregroundStyle(c("fg-dim"))
                    .fixedSize(horizontal: false, vertical: true)
                pairPhaseContent
            }
            .padding(.top, CtrlDesign.s1)
        }
    }

    @ViewBuilder
    private var pairPhaseContent: some View {
        switch model.pairPhase {
        case .idle:
            pairStartButton(labelKey: "pair.start")
        case .registering:
            HStack(spacing: CtrlDesign.s2) {
                ProgressView()
                    .controlSize(.small)
                    .tint(c("accent"))
                Text(model.localized("state.loading"))
                    .ctrlFont(.small)
                    .foregroundStyle(c("fg-dim"))
            }
            pairCancelButton
        case .waiting, .approved:
            pairWaitingContent
            pairCancelButton
        case .expired:
            Text(model.localized("pair.expired"))
                .ctrlFont(.small)
                .foregroundStyle(c("conn-warn"))
                .fixedSize(horizontal: false, vertical: true)
            pairStartButton(labelKey: "pair.retry")
        case .cancelled:
            Text(model.localized("errors.cancelled"))
                .ctrlFont(.small)
                .foregroundStyle(c("fg-dim"))
                .fixedSize(horizontal: false, vertical: true)
            pairStartButton(labelKey: "pair.start")
        case .failed(let message):
            ErrorBanner(message: message, retry: {
                pairExpanded = true
                model.startPairing()
            })
            pairStartButton(labelKey: "pair.retry")
        }
    }

    private var pairWaitingContent: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.s3) {
            if let code = model.pairCode {
                VStack(alignment: .leading, spacing: CtrlDesign.s2) {
                    Text(model.localized("pair.codeLabel"))
                        .ctrlFont(.microMedium)
                        .foregroundStyle(c("fg-muted"))
                    Text(code)
                        .ctrlFont(.monoTitle)
                        .foregroundStyle(c("fg"))
                        .textSelection(.enabled)
                        .accessibilityLabel(Text("\(model.localized("a11y.pairCode")): \(code)"))
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let expiresAt = model.pairExpiresAt {
                TimelineView(.periodic(from: Date(), by: 1)) { context in
                    let remaining = max(0, Int(expiresAt.timeIntervalSince(context.date).rounded(.up)))
                    HStack(spacing: CtrlDesign.s2) {
                        Image(systemName: "clock")
                            .ctrlSymbol(size: 12, weight: .medium)
                            .accessibilityHidden(true)
                        Text(model.localized("pair.expires"))
                            .ctrlFont(.small)
                        Spacer(minLength: CtrlDesign.s2)
                        Text(AppFormat.countdown(remaining))
                            .ctrlFont(.monoSmall)
                            .monospacedDigit()
                    }
                    .foregroundStyle(c("fg-dim"))
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(Text("\(model.localized("pair.expires")) \(AppFormat.countdown(remaining))"))
                }
            }
            if model.pairPhase == .approved {
                Text(model.localized("pair.approved"))
                    .ctrlFont(.small)
                    .foregroundStyle(c("conn-ok"))
            }
            Text(model.localized("pair.instruction"))
                .ctrlFont(.small)
                .foregroundStyle(c("fg-dim"))
                .fixedSize(horizontal: false, vertical: true)
            if let url = model.pairOpenURL {
                Link(destination: url) {
                    HStack(spacing: CtrlDesign.s2) {
                        Image(systemName: "safari")
                        Text(model.localized("pair.open"))
                        Spacer(minLength: 0)
                        Image(systemName: "arrow.up.right")
                            .ctrlSymbol(size: 11, weight: .semibold)
                    }
                    .ctrlFont(.smallMedium)
                    .foregroundStyle(c("accent"))
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(model.localized("pair.open")))
                Text(url.absoluteString)
                    .ctrlFont(.monoSmall)
                    .foregroundStyle(c("fg-faint"))
                    .textSelection(.enabled)
                    .lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func pairStartButton(labelKey: String) -> some View {
        Button {
            pairExpanded = true
            model.startPairing()
        } label: {
            Text(model.localized(labelKey))
        }
        .ctrlNativeGlassButton(.standard)
        .disabled(model.isAuthenticating)
        .accessibilityLabel(Text(model.localized(labelKey)))
    }

    private var pairCancelButton: some View {
        Button {
            model.cancelPairing()
        } label: {
            Text(model.localized("pair.cancel"))
        }
        .buttonStyle(CtrlTextButtonStyle(palette: palette, dark: dark, token: "fg-dim"))
        .accessibilityLabel(Text(model.localized("pair.cancel")))
    }

    private var hint: some View {
        HStack(alignment: .top, spacing: CtrlDesign.s2) {
            Image(systemName: "info.circle")
                .ctrlSymbol(size: 12, weight: .medium)
                .foregroundStyle(c("fg-faint"))
                .padding(.top, 1)
                .accessibilityHidden(true)
            Text(model.localized("unlock.hint"))
                .ctrlFont(.monoSmall)
                .foregroundStyle(c("fg-faint"))
                .lineLimit(4)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, CtrlDesign.s1)
    }

    private func expandsPairing(_ phase: PairPhase) -> Bool {
        switch phase {
        case .registering, .waiting, .approved:
            return true
        case .idle, .expired, .cancelled, .failed:
            return false
        }
    }

    private var probeToken: String {
        switch model.authProbe {
        case .notRequired, .authenticated:
            return "conn-ok"
        case .required, .checking:
            return "conn-warn"
        case .failed:
            return "danger"
        case .idle:
            return "conn-down"
        }
    }

    private var probePulsing: Bool {
        if case .checking = model.authProbe {
            return true
        }
        return false
    }

    private var probeText: String {
        switch model.authProbe {
        case .idle:
            return model.localized("state.unknown")
        case .checking:
            return model.localized("state.checking")
        case .notRequired:
            return model.localized("auth.notRequired")
        case .required:
            return model.localized("auth.required")
        case .authenticated:
            return model.localized("auth.authenticated")
        case .failed(let message):
            return message
        }
    }

    private var canSubmit: Bool {
        if model.isAuthenticating {
            return false
        }
        switch model.pairPhase {
        case .registering, .waiting, .approved:
            return false
        case .idle, .cancelled, .expired, .failed:
            break
        }
        let trimmed = tokenInput.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            return true
        }
        return model.authProbe == .notRequired
    }

    private func submit() {
        let token = tokenInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let model = self.model
        Task { @MainActor in
            await model.unlock(token: token)
        }
    }
}
#else
struct UnlockViewPlaceholder {}
#endif

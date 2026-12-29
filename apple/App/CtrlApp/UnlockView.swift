#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

struct UnlockView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var tokenInput = ""

    var body: some View {
        @Bindable var model = model
        ScrollView {
            VStack(alignment: .leading, spacing: CtrlDesign.space("5")) {
                header
                serverSection(urlBinding: $model.serverURLText)
                unlockSection
                if let message = model.authErrorMessage, !message.isEmpty {
                    ErrorBanner(message: message, retry: { submit() })
                }
                pairSection
            }
            .padding(CtrlDesign.space("4"))
            .frame(maxWidth: 560, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(CtrlDesign.color("bg", palette: palette, dark: dark).ignoresSafeArea())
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
        .onDisappear {
            model.stopPairing()
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
            Text(model.localized("unlock.title"))
                .font(CtrlDesign.font("title"))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            Text(model.localized("unlock.subtitle"))
                .font(CtrlDesign.font("small"))
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            Text(model.localized("auth.subtitle"))
                .font(CtrlDesign.font("small"))
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func serverSection(urlBinding: Binding<String>) -> some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("3")) {
            Text(model.localized("auth.serverURL"))
                .font(CtrlDesign.font("small"))
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            TextField(model.localized("auth.serverURL"), text: urlBinding)
                .textFieldStyle(.roundedBorder)
                .font(CtrlDesign.mono(13))
                .ctrlURLInput()
                .onSubmit {
                    Task { await model.probeAuthStatus() }
                }
                .frame(minHeight: 44)
                .accessibilityLabel(Text(model.localized("auth.serverURL")))
            HStack(spacing: CtrlDesign.space("2")) {
                Text(model.localized("auth.status"))
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                Spacer(minLength: CtrlDesign.space("2"))
                Circle()
                    .fill(CtrlDesign.color(probeToken, palette: palette, dark: dark))
                    .frame(width: 8, height: 8)
                    .accessibilityHidden(true)
                Text(probeText)
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color(probeToken, palette: palette, dark: dark))
                    .multilineTextAlignment(.trailing)
                    .accessibilityLabel(Text(model.localized("a11y.status")))
                Button {
                    Task { await model.probeAuthStatus() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .frame(minWidth: 44, minHeight: 44)
                }
                .buttonStyle(.borderless)
                .accessibilityLabel(Text(model.localized("a11y.refresh")))
            }
        }
        .padding(CtrlDesign.space("4"))
        .background(CtrlDesign.color("card-bg", palette: palette, dark: dark))
        .overlay(
            RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous)
                .stroke(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous))
    }

    private var unlockSection: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("3")) {
            Text(model.localized("unlock.tokenLabel"))
                .font(CtrlDesign.font("small"))
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            SecureField(model.localized("unlock.tokenPlaceholder"), text: $tokenInput)
                .textFieldStyle(.roundedBorder)
                .font(CtrlDesign.mono(13))
                .ctrlTokenInput()
                .privacySensitive()
                .onSubmit {
                    submit()
                }
                .frame(minHeight: 44)
                .accessibilityLabel(Text(model.localized("unlock.tokenLabel")))
                .accessibilityHint(Text(model.localized("unlock.subtitle")))
            Button {
                submit()
            } label: {
                HStack(spacing: CtrlDesign.space("2")) {
                    if model.isAuthenticating {
                        ProgressView()
                            .tint(CtrlDesign.color("on-accent", palette: palette, dark: dark))
                    }
                    Text(model.localized("unlock.submit"))
                }
                .frame(maxWidth: .infinity, minHeight: 44)
            }
            .buttonStyle(.borderedProminent)
            .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
            .disabled(!canSubmit)
            .keyboardShortcut(.defaultAction)
            .accessibilityLabel(Text(model.localized("unlock.submit")))
        }
        .padding(CtrlDesign.space("4"))
        .background(CtrlDesign.color("card-bg", palette: palette, dark: dark))
        .overlay(
            RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous)
                .stroke(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous))
    }

    @ViewBuilder
    private var pairSection: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("3")) {
            Text(model.localized("pair.title"))
                .font(CtrlDesign.font("title"))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            Text(model.localized("pair.subtitle"))
                .font(CtrlDesign.font("small"))
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            switch model.pairPhase {
            case .idle:
                pairStartButton(labelKey: "pair.start")
            case .registering:
                HStack(spacing: CtrlDesign.space("2")) {
                    ProgressView()
                        .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
                    Text(model.localized("state.loading"))
                        .font(CtrlDesign.font("small"))
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                }
                pairCancelButton
            case .waiting, .approved:
                pairWaitingContent
                pairCancelButton
            case .expired:
                Text(model.localized("pair.expired"))
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("conn-warn", palette: palette, dark: dark))
                pairStartButton(labelKey: "pair.retry")
            case .cancelled:
                Text(model.localized("errors.cancelled"))
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                pairStartButton(labelKey: "pair.start")
            case .failed(let message):
                ErrorBanner(message: message, retry: { model.startPairing() })
                pairStartButton(labelKey: "pair.retry")
            }
        }
        .padding(CtrlDesign.space("4"))
        .background(CtrlDesign.color("card-bg", palette: palette, dark: dark))
        .overlay(
            RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous)
                .stroke(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous))
    }

    private var pairWaitingContent: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("3")) {
            if let code = model.pairCode {
                VStack(alignment: .leading, spacing: CtrlDesign.space("1")) {
                    Text(model.localized("pair.codeLabel"))
                        .font(CtrlDesign.font("micro"))
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    Text(code)
                        .font(CtrlDesign.mono(24))
                        .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                        .textSelection(.enabled)
                        .accessibilityLabel(Text("\(model.localized("a11y.pairCode")): \(code)"))
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(CtrlDesign.space("3"))
                .background(CtrlDesign.color("panel-2", palette: palette, dark: dark))
                .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.radius("xs"), style: .continuous))
            }
            if let expiresAt = model.pairExpiresAt {
                TimelineView(.periodic(from: Date(), by: 1)) { context in
                    let remaining = max(0, Int(expiresAt.timeIntervalSince(context.date).rounded(.up)))
                    HStack(spacing: CtrlDesign.space("2")) {
                        Text(model.localized("pair.expires"))
                        Text(AppFormat.countdown(remaining))
                            .font(CtrlDesign.mono(12))
                    }
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(Text("\(model.localized("pair.expires")) \(AppFormat.countdown(remaining))"))
                }
            }
            if model.pairPhase == .approved {
                Text(model.localized("pair.approved"))
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("conn-ok", palette: palette, dark: dark))
            }
            Text(model.localized("pair.instruction"))
                .font(CtrlDesign.font("small"))
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            if let url = model.pairOpenURL {
                Link(destination: url) {
                    HStack(spacing: CtrlDesign.space("2")) {
                        Image(systemName: "safari")
                        Text(model.localized("pair.open"))
                        Spacer(minLength: 0)
                    }
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .accessibilityLabel(Text(model.localized("pair.open")))
                Text(url.absoluteString)
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                    .textSelection(.enabled)
                    .lineLimit(3)
            }
        }
    }

    private func pairStartButton(labelKey: String) -> some View {
        Button {
            model.startPairing()
        } label: {
            Text(model.localized(labelKey))
                .frame(maxWidth: .infinity, minHeight: 44)
        }
        .buttonStyle(.bordered)
        .disabled(model.isAuthenticating)
        .accessibilityLabel(Text(model.localized(labelKey)))
    }

    private var pairCancelButton: some View {
        Button {
            model.cancelPairing()
        } label: {
            Text(model.localized("pair.cancel"))
                .frame(maxWidth: .infinity, minHeight: 44)
        }
        .buttonStyle(.bordered)
        .accessibilityLabel(Text(model.localized("pair.cancel")))
    }

    private var probeToken: String {
        switch model.authProbe {
        case .notRequired, .authenticated:
            return "conn-ok"
        case .required:
            return "conn-warn"
        case .failed:
            return "danger"
        case .idle, .checking:
            return "conn-down"
        }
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

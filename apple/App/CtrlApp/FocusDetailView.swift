#if canImport(SwiftUI)
import SwiftUI

enum FocusBodyMode: String, CaseIterable, Identifiable {
    case rich
    case plain

    var id: String { rawValue }
}

struct FocusDetailView: View {
    let focusID: String
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @State private var mode: FocusBodyMode = .rich
    @State private var jsProbeCount = 0
    @State private var bridgeLog: [String] = []

    var body: some View {
        Group {
            if let detail = model.focusDetail, detail.summary.id == focusID {
                content(detail)
            } else if model.isLoadingFocusDetail {
                ProgressView("Loading focus")
                    .tint(CtrlDesign.color("accent", scheme: colorScheme))
            } else {
                ContentUnavailableView {
                    Label("Focus unavailable", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(model.lastError ?? "The focus item could not be loaded.")
                } actions: {
                    Button("Retry") {
                        Task { await model.loadFocusDetail(id: focusID) }
                    }
                }
            }
        }
        .background(CtrlDesign.color("bg", scheme: colorScheme))
        .navigationTitle("Focus")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await model.loadFocusDetail(id: focusID) }
                } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
                .disabled(model.isLoadingFocusDetail)
            }
        }
        .task(id: focusID) {
            await model.loadFocusDetail(id: focusID)
        }
    }

    private func content(_ detail: FocusDetail) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CtrlDesign.space("4")) {
                header(detail.summary)

                Picker("Body", selection: $mode) {
                    Text("Rich").tag(FocusBodyMode.rich)
                    Text("Plain").tag(FocusBodyMode.plain)
                }
                .pickerStyle(.segmented)

                if mode == .rich {
                    richBody(detail)
                } else {
                    plainBody(detail)
                }

                if !detail.messages.isEmpty {
                    messagesSection(detail.messages)
                }
            }
            .padding(CtrlDesign.space("4"))
        }
        .background(CtrlDesign.color("bg", scheme: colorScheme))
    }

    private func header(_ summary: FocusSummary) -> some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
            Text(summary.title)
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(CtrlDesign.color("fg", scheme: colorScheme))
            HStack(spacing: CtrlDesign.space("2")) {
                Text(summary.state)
                    .font(CtrlDesign.font("micro"))
                    .padding(.horizontal, CtrlDesign.space("2"))
                    .padding(.vertical, 3)
                    .background(CtrlDesign.color("panel-2", scheme: colorScheme))
                    .clipShape(Capsule())
                if let kind = summary.kind, !kind.isEmpty {
                    Text(kind)
                        .font(CtrlDesign.font("micro"))
                        .foregroundStyle(CtrlDesign.color("fg-dim", scheme: colorScheme))
                }
                Spacer()
                Text(summary.updatedAt)
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-faint", scheme: colorScheme))
            }
            Text("id \(summary.id)")
                .font(CtrlDesign.mono(10))
                .foregroundStyle(CtrlDesign.color("fg-faint", scheme: colorScheme))
                .textSelection(.enabled)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func richBody(_ detail: FocusDetail) -> some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
            RichContentView(
                html: RichContentDocument.wrap(
                    fragment: richFragment(detail),
                    scheme: colorScheme
                ),
                script: probeScript,
                onMessage: { message in
                    bridgeLog.append(message)
                    if bridgeLog.count > 8 {
                        bridgeLog.removeFirst(bridgeLog.count - 8)
                    }
                },
                onReady: {
                    bridgeLog.append("webview ready")
                    if bridgeLog.count > 8 {
                        bridgeLog.removeFirst(bridgeLog.count - 8)
                    }
                }
            )
            .frame(height: 420)
            .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.radius("md"), style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: CtrlDesign.radius("md"), style: .continuous)
                    .stroke(CtrlDesign.color("line", scheme: colorScheme), lineWidth: 1)
            )

            HStack(spacing: CtrlDesign.space("2")) {
                Button("Evaluate JS") {
                    jsProbeCount += 1
                }
                .buttonStyle(.bordered)
                Spacer()
                Text("bridge \(bridgeLog.count)")
                    .font(CtrlDesign.font("micro"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", scheme: colorScheme))
            }

            if let last = bridgeLog.last {
                Text(last)
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-dim", scheme: colorScheme))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(CtrlDesign.space("2"))
                    .background(CtrlDesign.color("panel-2", scheme: colorScheme))
                    .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.radius("xs"), style: .continuous))
                    .textSelection(.enabled)
            }
        }
    }

    private func plainBody(_ detail: FocusDetail) -> some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("3")) {
            Text(detail.summary.text)
                .font(CtrlDesign.font("body"))
                .foregroundStyle(CtrlDesign.color("fg-body", scheme: colorScheme))
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let raw = detail.rawText, !raw.isEmpty, raw != detail.summary.text {
                Text(raw)
                    .font(CtrlDesign.mono(12))
                    .foregroundStyle(CtrlDesign.color("fg-dim", scheme: colorScheme))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(CtrlDesign.space("3"))
        .background(CtrlDesign.color("panel-2", scheme: colorScheme))
        .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous))
    }

    private func messagesSection(_ messages: [FocusMessageItem]) -> some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("3")) {
            Text("Messages")
                .font(CtrlDesign.font("title"))
                .foregroundStyle(CtrlDesign.color("fg", scheme: colorScheme))
            ForEach(messages) { message in
                VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
                    HStack {
                        Text(message.role)
                            .font(CtrlDesign.font("micro"))
                            .foregroundStyle(CtrlDesign.color("accent", scheme: colorScheme))
                        Spacer()
                        Text(message.at)
                            .font(CtrlDesign.mono(10))
                            .foregroundStyle(CtrlDesign.color("fg-faint", scheme: colorScheme))
                    }
                    Text(message.text)
                        .font(CtrlDesign.font("small"))
                        .foregroundStyle(CtrlDesign.color("fg-body", scheme: colorScheme))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(CtrlDesign.space("3"))
                .background(CtrlDesign.color("card-bg", scheme: colorScheme))
                .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous))
            }
        }
    }

    private var probeScript: String? {
        guard jsProbeCount > 0 else { return nil }
        return "window.ctrl.postMessage({ type: 'native_eval', count: \(jsProbeCount) });"
    }

    private func richFragment(_ detail: FocusDetail) -> String {
        let escapedText = RichContentDocument.escape(detail.summary.text)
            .replacingOccurrences(of: "\n", with: "<br>")
        return """
        <h1>\(RichContentDocument.escape(detail.summary.title))</h1>
        <div style="white-space: normal; line-height: 1.45;">\(escapedText)</div>
        """
    }
}
#else
struct FocusDetailPlaceholder {}
#endif

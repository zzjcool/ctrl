#if canImport(SwiftUI)
import SwiftUI

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        @Bindable var model = model
        Form {
            Section("Connection") {
                ServerConnectionFields(baseURLText: $model.baseURLText, token: $model.token)
                Button {
                    Task { await model.saveConfigurationAndConnect() }
                } label: {
                    HStack {
                        Label("Save and connect", systemImage: "bolt.horizontal.circle")
                        Spacer()
                        if model.isConnecting {
                            ProgressView()
                        }
                    }
                }
                .disabled(model.isConnecting)
            }

            Section("Status") {
                StatusLine(label: "Auth", value: model.authStatus.label, token: authToken)
                StatusLine(label: "Server time", value: model.serverTimeText, token: "fg")
                StatusLine(label: "Clock offset", value: model.clockOffsetText, token: "fg-dim")
                StatusLine(label: "Time RTT", value: model.timeRTTText, token: "fg-dim")
                StatusLine(label: "SSE", value: model.sseState.label, token: sseToken)
                StatusLine(label: "Last topic", value: model.sseLastTopic ?? "-", token: "fg-dim")
                StatusLine(label: "Last frame", value: model.sseLastFrameText, token: "fg-dim")
                if let error = model.lastError, !error.isEmpty {
                    Text(error)
                        .font(CtrlDesign.font("small"))
                        .foregroundStyle(CtrlDesign.color("danger", scheme: colorScheme))
                        .textSelection(.enabled)
                }
                if let sseError = model.sseLastError, !sseError.isEmpty {
                    Text(sseError)
                        .font(CtrlDesign.font("small"))
                        .foregroundStyle(CtrlDesign.color("conn-warn", scheme: colorScheme))
                        .textSelection(.enabled)
                }
            }

            Section("Server settings") {
                if model.isLoadingSettings {
                    HStack {
                        ProgressView()
                        Text("Loading settings")
                            .font(CtrlDesign.font("small"))
                    }
                } else if model.settings.isEmpty {
                    Text("No settings loaded")
                        .font(CtrlDesign.font("small"))
                        .foregroundStyle(CtrlDesign.color("fg-dim", scheme: colorScheme))
                } else {
                    ForEach(groupedSettings) { group in
                        DisclosureGroup(group.name) {
                            ForEach(group.rows) { row in
                                SettingRowView(row: row)
                            }
                        }
                        .font(CtrlDesign.font("small"))
                    }
                }
                Button {
                    Task { await model.loadSettings() }
                } label: {
                    Label("Reload settings", systemImage: "arrow.clockwise")
                }
                .disabled(model.isLoadingSettings)
            }
        }
        .scrollContentBackground(.hidden)
        .background(CtrlDesign.color("bg", scheme: colorScheme))
        .refreshable {
            await model.loadSettings()
        }
        .task {
            if model.settings.isEmpty {
                await model.loadSettings()
            }
        }
    }

    private var authToken: String {
        switch model.authStatus {
        case .authenticated:
            return "conn-ok"
        case .required, .failed:
            return "danger"
        case .checking, .unknown:
            return "fg-dim"
        }
    }

    private var sseToken: String {
        switch model.sseState {
        case .connected:
            return "conn-ok"
        case .connecting, .reconnecting:
            return "conn-warn"
        case .disconnected:
            return "conn-down"
        }
    }

    private var groupedSettings: [SettingGroup] {
        let grouped = Dictionary(grouping: model.settings, by: { $0.group.isEmpty ? "General" : $0.group })
        return grouped.keys.sorted().map { key in
            SettingGroup(name: key, rows: (grouped[key] ?? []).sorted { $0.key < $1.key })
        }
    }
}

struct SettingGroup: Identifiable, Hashable {
    let name: String
    let rows: [SettingRow]

    var id: String { name }
}

struct ServerConnectionFields: View {
    @Binding var baseURLText: String
    @Binding var token: String

    var body: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
            TextField("Server URL", text: $baseURLText)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .font(CtrlDesign.mono(13))
            SecureField("Bearer token", text: $token)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .font(CtrlDesign.mono(13))
        }
    }
}

struct StatusLine: View {
    let label: String
    let value: String
    let token: String
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: CtrlDesign.space("2")) {
            Text(label)
                .font(CtrlDesign.font("small"))
                .foregroundStyle(CtrlDesign.color("fg-dim", scheme: colorScheme))
            Spacer()
            Text(value)
                .font(CtrlDesign.mono(12))
                .foregroundStyle(CtrlDesign.color(token, scheme: colorScheme))
                .multilineTextAlignment(.trailing)
                .textSelection(.enabled)
        }
    }
}

struct SettingRowView: View {
    let row: SettingRow
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline) {
                Text(row.label)
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg", scheme: colorScheme))
                    .lineLimit(1)
                Spacer()
                Text(row.valueText)
                    .font(CtrlDesign.mono(11))
                    .foregroundStyle(CtrlDesign.color("fg-dim", scheme: colorScheme))
                    .lineLimit(1)
            }
            Text(row.key)
                .font(CtrlDesign.mono(10))
                .foregroundStyle(CtrlDesign.color("fg-faint", scheme: colorScheme))
            if !row.notes.isEmpty {
                Text(row.notes)
                    .font(CtrlDesign.font("micro"))
                    .foregroundStyle(CtrlDesign.color("fg-faint", scheme: colorScheme))
                    .lineLimit(2)
            }
        }
        .padding(.vertical, 2)
    }
}
#else
struct SettingsPlaceholder {}
#endif

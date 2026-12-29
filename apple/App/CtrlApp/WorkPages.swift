#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

private enum WorkPageMetrics {
    static let hPadding: CGFloat = 16
    static let topPadding: CGFloat = 12
    static let bottomPadding: CGFloat = 32
    static let gap: CGFloat = 12
}

private extension View {
    func workPageSurface(palette: CtrlPalette, dark: Bool) -> some View {
        self
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(CtrlDesign.color("bg", palette: palette, dark: dark))
    }
}

private struct WorkStatusDot: View {
    let token: String
    var size: CGFloat = 8
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        Circle()
            .fill(CtrlDesign.color(token, palette: palette, dark: dark))
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

// MARK: - Roles

struct RolesWorkPage: View {
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var roles: [WorkRole] = []
    @State private var isLoading = true
    @State private var loaded = false
    @State private var errorMessage: String?

    private var language: CtrlLanguage { model.effectiveLanguage }

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    private var countText: String {
        guard loaded else { return "—" }
        return workT(language, "\(roles.count) 个角色", "\(roles.count) roles")
    }

    private var reloadText: String {
        workT(language, "重试", "Retry")
    }

    private func load() async {
        isLoading = true
        errorMessage = nil
        let value = await model.webGet("/api/v1/roles")
        if Task.isCancelled { return }
        guard let value else {
            isLoading = false
            errorMessage = workT(language, "角色列表加载失败", "Failed to load roles")
            return
        }
        roles = WorkParsers.roles(value)
        loaded = true
        isLoading = false
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WorkPageMetrics.gap) {
                Text(countText)
                    .ctrlFont(.small)
                    .monospacedDigit()
                    .foregroundStyle(c("fg-muted"))
                if isLoading && !loaded {
                    WorkSkeletonList(count: 3)
                } else if let errorMessage, roles.isEmpty {
                    WorkErrorNote(message: errorMessage, retryTitle: reloadText) {
                        Task { await load() }
                    }
                } else if roles.isEmpty {
                    WorkEmptyNote(message: workT(language, "还没有角色", "No roles yet"))
                } else {
                    if let errorMessage {
                        WorkErrorNote(message: errorMessage, retryTitle: reloadText) {
                            Task { await load() }
                        }
                    }
                    ForEach(roles) { role in
                        WorkRoleCard(role: role, language: language)
                    }
                }
            }
            .padding(.top, WorkPageMetrics.topPadding)
            .padding(.horizontal, WorkPageMetrics.hPadding)
            .padding(.bottom, WorkPageMetrics.bottomPadding)
        }
        .workPageSurface(palette: palette, dark: dark)
        .task { await load() }
    }
}

private struct WorkRoleCard: View {
    let role: WorkRole
    let language: CtrlLanguage
    @State private var expanded = false
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    private var promptLineLimit: Int? {
        expanded ? nil : 2
    }

    private func roleMachineName(_ raw: String) -> String {
        raw == "local" ? workT(language, "本机", "Local machine") : raw
    }

    var body: some View {
        WorkCard {
            VStack(alignment: .leading, spacing: 8) {
                Text(role.name)
                    .ctrlFont(.smallSemibold)
                    .foregroundStyle(c("fg"))
                    .fixedSize(horizontal: false, vertical: true)
                if !role.machines.isEmpty {
                    WorkFlowLayout(spacing: 6, lineSpacing: 4) {
                        ForEach(role.machines, id: \.self) { machine in
                            WorkChip(
                                text: roleMachineName(machine),
                                fillToken: "bg",
                                textToken: "fg-muted",
                                mono: true
                            )
                        }
                    }
                }
                if !role.description.isEmpty {
                    Text(role.description)
                        .ctrlFont(.small)
                        .foregroundStyle(c("fg-muted"))
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if !role.workdir.isEmpty {
                    Text(workT(language, "工作目录：\(role.workdir)", "Working directory: \(role.workdir)"))
                        .ctrlFont(.monoMeta)
                        .foregroundStyle(c("fg-muted"))
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if role.systemPrompt.isEmpty {
                    Text(workT(language, "未写系统提示词", "No system prompt"))
                        .ctrlFont(.small)
                        .foregroundStyle(c("fg-faint"))
                } else {
                    Text(role.systemPrompt)
                        .ctrlFont(.small)
                        .foregroundStyle(c("fg-dim"))
                        .lineSpacing(2)
                        .lineLimit(promptLineLimit)
                        .fixedSize(horizontal: false, vertical: true)
                    Button {
                        expanded.toggle()
                    } label: {
                        HStack(spacing: 4) {
                            Text(expanded
                                 ? workT(language, "收起", "Show less")
                                 : workT(language, "展开系统提示词", "Show system prompt"))
                            Image(systemName: expanded ? "chevron.up" : "chevron.down")
                                .ctrlSymbol(size: 9, weight: .semibold)
                        }
                        .ctrlFont(.microMedium)
                        .foregroundStyle(c("fg-muted"))
                    }
                    .buttonStyle(.plain)
                }
                WorkFlowLayout(spacing: 8, lineSpacing: 6) {
                    WorkChip(
                        text: "skills \(role.skills.count)",
                        fillToken: "bg",
                        textToken: role.skills.isEmpty ? "fg-faint" : "fg-muted"
                    )
                    WorkChip(
                        text: "MCP \(role.mcpServers.count)",
                        fillToken: "bg",
                        textToken: role.mcpServers.isEmpty ? "fg-faint" : "fg-muted"
                    )
                    WorkChip(
                        text: workT(language, "扩展 \(role.extensions.count)", "extensions \(role.extensions.count)"),
                        fillToken: "bg",
                        textToken: role.extensions.isEmpty ? "fg-faint" : "fg-muted"
                    )
                }
            }
        }
    }
}

// MARK: - Machines

struct MachinesWorkPage: View {
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var machines: [WorkMachine] = []
    @State private var metrics: [String: WorkMachineMetrics] = [:]
    @State private var isLoading = true
    @State private var loaded = false
    @State private var errorMessage: String?

    private var language: CtrlLanguage { model.effectiveLanguage }

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    private var countText: String {
        guard loaded else { return "—" }
        let remote = machines.filter { $0.kind != "local" && $0.id != "local" }.count
        return workT(language, "\(remote) 台远端 + 1 台本机", "\(remote) remote + 1 local")
    }

    private var reloadText: String {
        workT(language, "重试", "Retry")
    }

    private func load() async {
        isLoading = true
        errorMessage = nil
        let value = await model.webGet("/api/v1/machines")
        if Task.isCancelled { return }
        guard let value else {
            isLoading = false
            errorMessage = workT(language, "机器列表加载失败", "Failed to load machines")
            return
        }
        let parsed = WorkParsers.machines(value, language: language)
        machines = parsed
        loaded = true
        isLoading = false
        for machine in parsed {
            let encoded = CtrlAPIClient.percentEncodedRFC3986(machine.id)
            let raw = await model.webGet("/api/v1/machines/\(encoded)/metrics")
            if Task.isCancelled { return }
            if let raw, let parsedMetrics = WorkParsers.machineMetrics(raw) {
                metrics[machine.id] = parsedMetrics
            }
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WorkPageMetrics.gap) {
                Text(countText)
                    .ctrlFont(.small)
                    .monospacedDigit()
                    .foregroundStyle(c("fg-muted"))
                if isLoading && !loaded {
                    WorkSkeletonList(count: 3)
                } else if let errorMessage, machines.isEmpty {
                    WorkErrorNote(message: errorMessage, retryTitle: reloadText) {
                        Task { await load() }
                    }
                } else if machines.isEmpty {
                    WorkEmptyNote(message: workT(language, "还没有机器", "No machines yet"))
                } else {
                    if let errorMessage {
                        WorkErrorNote(message: errorMessage, retryTitle: reloadText) {
                            Task { await load() }
                        }
                    }
                    ForEach(machines) { machine in
                        WorkMachineCard(
                            machine: machine,
                            metrics: metrics[machine.id],
                            language: language
                        )
                    }
                }
            }
            .padding(.top, WorkPageMetrics.topPadding)
            .padding(.horizontal, WorkPageMetrics.hPadding)
            .padding(.bottom, WorkPageMetrics.bottomPadding)
        }
        .workPageSurface(palette: palette, dark: dark)
        .task { await load() }
    }
}

private struct WorkMachineCard: View {
    let machine: WorkMachine
    let metrics: WorkMachineMetrics?
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    private var isLocal: Bool {
        machine.kind == "local" || machine.id == "local"
    }

    private var kindLabel: String {
        isLocal ? workT(language, "本地", "Local") : "SSH"
    }

    private var stateKey: String {
        if machine.disabled { return "disabled" }
        return machine.state.lowercased()
    }

    private var stateLabel: String {
        switch stateKey {
        case "online": return workT(language, "在线", "Online")
        case "offline": return workT(language, "离线", "Offline")
        case "auth_failed": return workT(language, "认证失败", "Auth failed")
        case "host_key_changed": return workT(language, "主机密钥变化", "Host key changed")
        case "disabled": return workT(language, "已禁用", "Disabled")
        case "unknown": return workT(language, "未知", "Unknown")
        default: return stateKey.isEmpty ? workT(language, "未知", "Unknown") : stateKey
        }
    }

    private var stateToken: String {
        switch stateKey {
        case "online": return "conn-ok"
        case "offline": return "conn-down"
        case "auth_failed", "host_key_changed": return "fail"
        case "disabled": return "conn-down"
        default: return "conn-warn"
        }
    }

    private var descriptor: String {
        if isLocal {
            return workT(language, "内置虚拟机器 · 当前工作区", "Built-in virtual machine · current workspace")
        }
        var healthParts: [String] = []
        if let os = machine.health?.os, !os.isEmpty { healthParts.append(os) }
        if let arch = machine.health?.arch, !arch.isEmpty { healthParts.append(arch) }
        if !healthParts.isEmpty { return healthParts.joined(separator: " · ") }
        if let host = machine.host, !host.isEmpty {
            let user = machine.username ?? ""
            let port = machine.port.map { ":\($0)" } ?? ""
            return user.isEmpty ? "\(host)\(port)" : "\(user)@\(host)\(port)"
        }
        return workT(language, "SSH 机器", "SSH machine")
    }

    private var metricAvailable: Bool {
        metrics?.available == true
    }

    private func metricValue(_ keyPath: KeyPath<WorkMachineMetrics, Double?>, percent: Bool = false) -> String {
        guard metricAvailable, let value = metrics?[keyPath: keyPath] else { return WorkFormat.dash }
        return percent ? WorkFormat.wholePercent(value) : WorkFormat.rate(value)
    }

    private var roleText: String {
        workT(language, "\(machine.roleCount) 个角色", "\(machine.roleCount) roles")
    }

    var body: some View {
        WorkCard {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .center, spacing: 8) {
                    Text(machine.name)
                        .ctrlFont(.smallSemibold)
                        .foregroundStyle(c("fg"))
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    WorkChip(
                        text: kindLabel,
                        fillToken: "panel-2",
                        textToken: "fg-muted",
                        mono: true
                    )
                    HStack(spacing: 4) {
                        WorkStatusDot(token: stateToken, size: 6)
                        Text(stateLabel)
                            .ctrlFont(.micro)
                            .foregroundStyle(c("fg-muted"))
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .overlay(
                        Capsule()
                            .strokeBorder(c("line"), lineWidth: 1)
                    )
                }
                Text(descriptor)
                    .ctrlFont(.small)
                    .foregroundStyle(c("fg-muted"))
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(alignment: .top, spacing: 8) {
                    WorkStatBlock(
                        label: "CPU",
                        value: metricValue(\.cpuPercent, percent: true)
                    )
                    WorkStatBlock(
                        label: workT(language, "内存", "Memory"),
                        value: metricValue(\.memPercent, percent: true)
                    )
                    WorkStatBlock(
                        label: workT(language, "下行", "Down"),
                        value: metricValue(\.netRxBps)
                    )
                    WorkStatBlock(
                        label: workT(language, "上行", "Up"),
                        value: metricValue(\.netTxBps)
                    )
                }
                WorkFlowLayout(spacing: 8, lineSpacing: 6) {
                    ForEach(machine.tags, id: \.self) { tag in
                        WorkChip(
                            text: tag,
                            fillToken: "bg",
                            textToken: "fg-muted",
                            mono: true
                        )
                    }
                    if machine.disabled && stateKey != "disabled" {
                        WorkChip(
                            text: workT(language, "已禁用", "Disabled"),
                            fillToken: "panel-2",
                            textToken: "fg-faint"
                        )
                    }
                    Text(roleText)
                        .ctrlFont(.micro)
                        .foregroundStyle(c("fg-faint"))
                }
            }
        }
    }
}

// MARK: - Capabilities

struct CapabilitiesWorkPage: View {
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var items: [WorkCapability] = []
    @State private var warnings: [String] = []
    @State private var filter = "all"
    @State private var isLoading = true
    @State private var loaded = false
    @State private var errorMessage: String?

    private var language: CtrlLanguage { model.effectiveLanguage }

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    private var countText: String {
        guard loaded else { return "—" }
        return workT(language, "\(items.count) 项能力", "\(items.count) capabilities")
    }

    private var reloadText: String {
        workT(language, "重试", "Retry")
    }

    private var filters: [(String, String)] {
        [
            ("all", workT(language, "全部", "All")),
            ("skill", "Skill"),
            ("mcp", "MCP"),
            ("extension", workT(language, "扩展", "Extension"))
        ]
    }

    private var filteredItems: [WorkCapability] {
        filter == "all" ? items : items.filter { $0.kind.lowercased() == filter }
    }

    private func filterCount(_ key: String) -> Int {
        key == "all" ? items.count : items.filter { $0.kind.lowercased() == key }.count
    }

    private func load() async {
        isLoading = true
        errorMessage = nil
        let value = await model.webGet("/api/v1/capabilities")
        if Task.isCancelled { return }
        guard let value else {
            isLoading = false
            errorMessage = workT(language, "能力列表加载失败", "Failed to load capabilities")
            return
        }
        let parsed = WorkParsers.capabilities(value)
        items = parsed.items
        warnings = parsed.warnings
        loaded = true
        isLoading = false
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WorkPageMetrics.gap) {
                Text(countText)
                    .ctrlFont(.small)
                    .monospacedDigit()
                    .foregroundStyle(c("fg-muted"))
                HStack(spacing: 8) {
                    ForEach(filters, id: \.0) { key, title in
                        WorkFilterButton(
                            title: title,
                            count: "\(filterCount(key))",
                            selected: filter == key
                        ) {
                            filter = key
                        }
                    }
                }
                if isLoading && !loaded {
                    WorkSkeletonList(count: 3)
                } else if let errorMessage, items.isEmpty {
                    WorkErrorNote(message: errorMessage, retryTitle: reloadText) {
                        Task { await load() }
                    }
                } else {
                    if let errorMessage {
                        WorkErrorNote(message: errorMessage, retryTitle: reloadText) {
                            Task { await load() }
                        }
                    }
                    if !warnings.isEmpty {
                        WorkCard(fill: "panel-2", padding: 10, radius: 8) {
                            VStack(alignment: .leading, spacing: 4) {
                                ForEach(Array(warnings.enumerated()), id: \.offset) { _, warning in
                                    Text(warning)
                                        .ctrlFont(.small)
                                        .foregroundStyle(c("fg-muted"))
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                    }
                    if loaded && items.isEmpty {
                        WorkEmptyNote(message: workT(language, "没有能力", "No capabilities"))
                    } else if loaded && filteredItems.isEmpty {
                        WorkEmptyNote(message: workT(language, "没有匹配的能力", "No matching capabilities"))
                    } else {
                        ForEach(filteredItems) { item in
                            WorkCapabilityCard(item: item, language: language)
                        }
                    }
                }
            }
            .padding(.top, WorkPageMetrics.topPadding)
            .padding(.horizontal, WorkPageMetrics.hPadding)
            .padding(.bottom, WorkPageMetrics.bottomPadding)
        }
        .workPageSurface(palette: palette, dark: dark)
        .task { await load() }
    }
}

private struct WorkCapabilityCard: View {
    let item: WorkCapability
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    private var kindLabel: String {
        switch item.kind.lowercased() {
        case "skill": return "Skill"
        case "mcp": return "MCP"
        case "extension": return workT(language, "扩展", "Extension")
        default: return item.kind.isEmpty ? workT(language, "能力", "Capability") : item.kind
        }
    }

    private var healthLabel: String {
        switch item.healthKind {
        case "off": return workT(language, "已停用", "Disabled")
        case "ok": return workT(language, "正常", "Healthy")
        case "error": return workT(language, "异常", "Error")
        default: return workT(language, "未校验", "Unchecked")
        }
    }

    private var healthToken: String {
        switch item.healthKind {
        case "error": return "fail"
        case "ok": return "fg"
        default: return "fg-faint"
        }
    }

    private var sourceLabel: String {
        switch item.sourceType.lowercased() {
        case "upload": return workT(language, "上传", "Uploaded")
        case "local-path": return workT(language, "本地目录", "Local path")
        case "mcp-form": return workT(language, "表单", "Form")
        case "mcp-json": return "mcp.json"
        case "legacy-file": return workT(language, "旧文件", "Legacy file")
        case "": return workT(language, "来源", "Source")
        default: return item.sourceType
        }
    }

    var body: some View {
        WorkCard {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .center, spacing: 8) {
                    Text(item.name)
                        .ctrlFont(.smallSemibold)
                        .foregroundStyle(c("fg"))
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    WorkChip(text: kindLabel, fillToken: "bg", textToken: "fg-muted")
                    HStack(spacing: 4) {
                        WorkStatusDot(token: healthToken, size: 8)
                        Text(healthLabel)
                            .ctrlFont(item.healthKind == "error" ? .microSemibold : .micro)
                            .foregroundStyle(c(healthToken))
                            .lineLimit(1)
                    }
                }
                if !item.description.isEmpty {
                    Text(item.description)
                        .ctrlFont(.small)
                        .foregroundStyle(c("fg-muted"))
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let validationError = item.validationError, !validationError.isEmpty {
                    Text(validationError)
                        .ctrlFont(.micro)
                        .foregroundStyle(c("fail"))
                        .lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)
                } else if !item.validationWarnings.isEmpty {
                    Text(item.validationWarnings.joined(separator: " · "))
                        .ctrlFont(.micro)
                        .foregroundStyle(c("fg-faint"))
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                WorkFlowLayout(spacing: 8, lineSpacing: 6) {
                    WorkChip(text: sourceLabel, fillToken: "bg", textToken: "fg-muted")
                    Text(workT(language, "被 \(item.refs) 个角色引用", "Referenced by \(item.refs) roles"))
                        .ctrlFont(.micro)
                        .foregroundStyle(c("fg-faint"))
                }
            }
        }
    }
}

// MARK: - Triggers

struct TriggersWorkPage: View {
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var triggers: [WorkTrigger] = []
    @State private var isLoading = true
    @State private var loaded = false
    @State private var errorMessage: String?

    private var language: CtrlLanguage { model.effectiveLanguage }

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    private var countText: String {
        guard loaded else { return "—" }
        return workT(language, "\(triggers.count) 个触发器", "\(triggers.count) triggers")
    }

    private var reloadText: String {
        workT(language, "重试", "Retry")
    }

    private func load() async {
        isLoading = true
        errorMessage = nil
        let value = await model.webGet("/api/v1/triggers")
        if Task.isCancelled { return }
        guard let value else {
            isLoading = false
            errorMessage = workT(language, "触发器加载失败", "Failed to load triggers")
            return
        }
        triggers = WorkParsers.triggers(value)
        loaded = true
        isLoading = false
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WorkPageMetrics.gap) {
                Text(countText)
                    .ctrlFont(.small)
                    .monospacedDigit()
                    .foregroundStyle(c("fg-muted"))
                if isLoading && !loaded {
                    WorkSkeletonList(count: 3)
                } else if let errorMessage, triggers.isEmpty {
                    WorkErrorNote(message: errorMessage, retryTitle: reloadText) {
                        Task { await load() }
                    }
                } else if triggers.isEmpty {
                    WorkEmptyNote(message: workT(language, "还没有触发器", "No triggers yet"))
                } else {
                    if let errorMessage {
                        WorkErrorNote(message: errorMessage, retryTitle: reloadText) {
                            Task { await load() }
                        }
                    }
                    ForEach(triggers) { trigger in
                        WorkTriggerCard(trigger: trigger, language: language)
                    }
                }
            }
            .padding(.top, WorkPageMetrics.topPadding)
            .padding(.horizontal, WorkPageMetrics.hPadding)
            .padding(.bottom, WorkPageMetrics.bottomPadding)
        }
        .workPageSurface(palette: palette, dark: dark)
        .task { await load() }
    }
}

private struct WorkTriggerCard: View {
    let trigger: WorkTrigger
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    private var kindLabel: String {
        trigger.kind.isEmpty ? "cron" : trigger.kind
    }

    private var scheduleText: String {
        WorkFormat.scheduleDescription(kind: trigger.kind, expr: trigger.expr, language: language)
    }

    private var templateText: String? {
        let hasTitle = !trigger.template.title.isEmpty
        let hasGoal = !trigger.template.goal.isEmpty
        let hasStages = !trigger.template.stages.isEmpty
        guard hasTitle || hasGoal || hasStages else { return nil }
        let title = hasTitle ? trigger.template.title : workT(language, "未命名模板", "Untitled template")
        var parts: [String] = [title]
        if hasStages {
            parts.append(workT(language, "\(trigger.template.stages.count) 阶段", "\(trigger.template.stages.count) stages"))
        }
        if hasGoal {
            parts.append(AppFormat.clipped(trigger.template.goal, limit: 72))
        }
        return workT(language, "模板：\(parts.joined(separator: " · "))", "Template: \(parts.joined(separator: " · "))")
    }

    private var timezoneText: String {
        let zone = trigger.timezone.isEmpty ? WorkFormat.dash : trigger.timezone
        if trigger.timezoneInherited {
            return workT(language, "时区：\(zone)（继承）", "Timezone: \(zone) (inherited)")
        }
        return workT(language, "时区：\(zone)", "Timezone: \(zone)")
    }

    private var nextText: String {
        let value = trigger.nextRunAt.map { WorkFormat.stamp($0, timeZone: trigger.timezone) } ?? WorkFormat.dash
        if trigger.nextRunAt == nil {
            return workT(language, "下次：无", "Next: —")
        }
        return workT(language, "下次：\(value)", "Next: \(value)")
    }

    private var lastText: String {
        guard let lastRunAt = trigger.lastRunAt else {
            return workT(language, "上次：尚未运行", "Last: not run yet")
        }
        let status = trigger.lastStatus ?? ""
        let statusLabel: String
        switch status.lowercased() {
        case "created", "ok", "success", "succeeded", "completed":
            statusLabel = workT(language, "已创建 Focus", "Focus created")
        case "skipped", "skip":
            statusLabel = workT(language, "已跳过", "Skipped")
        case "missed":
            statusLabel = workT(language, "已错过", "Missed")
        case "failed", "fail", "error":
            statusLabel = workT(language, "失败", "Failed")
        case "":
            statusLabel = workT(language, "未记录", "Unknown")
        default:
            statusLabel = status
        }
        var result = workT(
            language,
            "上次：\(WorkFormat.stamp(lastRunAt, timeZone: trigger.timezone)) · \(statusLabel)",
            "Last: \(WorkFormat.stamp(lastRunAt, timeZone: trigger.timezone)) · \(statusLabel)"
        )
        if trigger.failureStreak > 0 {
            result += workT(
                language,
                " · 连续失败 \(trigger.failureStreak)",
                " · \(trigger.failureStreak) consecutive failures"
            )
        }
        return result
    }

    var body: some View {
        WorkCard {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .center, spacing: 8) {
                    Text(trigger.name)
                        .ctrlFont(.smallSemibold)
                        .foregroundStyle(c("fg"))
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    WorkChip(text: kindLabel, fillToken: "bg", textToken: "fg-muted", mono: true)
                    WorkChip(
                        text: trigger.enabled
                            ? workT(language, "已启用", "Enabled")
                            : workT(language, "已暂停", "Paused"),
                        fillToken: "panel-2",
                        textToken: trigger.enabled ? "fg" : "fg-faint"
                    )
                }
                if let templateText {
                    Text(templateText)
                        .ctrlFont(.small)
                        .foregroundStyle(c("fg-muted"))
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                WorkFlowLayout(spacing: 8, lineSpacing: 6) {
                    WorkChip(
                        text: trigger.expr.isEmpty ? workT(language, "未设置表达式", "No expression") : trigger.expr,
                        fillToken: "bg",
                        textToken: trigger.expr.isEmpty ? "fg-faint" : "fg-body",
                        mono: true
                    )
                    Text(scheduleText)
                        .ctrlFont(.small)
                        .foregroundStyle(c("fg-muted"))
                }
                WorkFlowLayout(spacing: 12, lineSpacing: 4) {
                    Text(timezoneText)
                    Text(nextText)
                    Text(lastText)
                }
                .ctrlFont(.micro)
                .foregroundStyle(c("fg-faint"))
                if let error = trigger.lastError, !error.isEmpty {
                    Text("\(workT(language, "错误：", "Error: "))\(error)")
                        .ctrlFont(.micro)
                        .foregroundStyle(c("fail"))
                        .lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }
}

// MARK: - Memory

private enum MemoryScope: String {
    case memory
    case timeline
}

struct MemoryWorkPage: View {
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var scope: MemoryScope = .memory
    @State private var query = ""
    @State private var includeInactive = true
    @State private var stateFilter = ""
    @State private var memories: [WorkMemory] = []
    @State private var writes: [WorkMemoryWrite] = []
    @State private var isLoadingMemories = true
    @State private var memoriesLoaded = false
    @State private var memoryError: String?
    @State private var conversationQuery = ""
    @State private var hits: [WorkMemoryHit] = []
    @State private var hasMoreHits = false
    @State private var hasSearched = false
    @State private var isSearchingHits = false
    @State private var hitsError: String?

    private var language: CtrlLanguage { model.effectiveLanguage }

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    private var reloadText: String {
        workT(language, "重试", "Retry")
    }

    private var memoryReloadKey: String {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return "\(trimmed)|\(includeInactive ? "1" : "0")|\(stateFilter)"
    }

    private func memoryPath() -> String {
        var parts: [String] = ["limit=20"]
        if includeInactive {
            parts.append("all=1")
        }
        if !stateFilter.isEmpty {
            parts.append("state=\(CtrlAPIClient.percentEncodedRFC3986(stateFilter))")
        }
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            parts.append("query=\(CtrlAPIClient.percentEncodedRFC3986(trimmed))")
        }
        return "/api/v1/memories?" + parts.joined(separator: "&")
    }

    private func loadMemoriesAndWrites() async {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            do {
                try await Task.sleep(nanoseconds: 300_000_000)
            } catch {
                return
            }
            if Task.isCancelled { return }
        }
        if !memoriesLoaded {
            isLoadingMemories = true
        }
        memoryError = nil
        let value = await model.webGet(memoryPath())
        if Task.isCancelled { return }
        guard let value else {
            isLoadingMemories = false
            memoryError = workT(language, "记忆加载失败", "Failed to load memory")
            return
        }
        memories = WorkParsers.memories(value)
        memoriesLoaded = true
        isLoadingMemories = false
        if trimmed.isEmpty && stateFilter.isEmpty {
            let writesValue = await model.webGet("/api/v1/memory-ops?limit=20")
            if Task.isCancelled { return }
            if let writesValue {
                writes = WorkParsers.memoryWrites(writesValue)
            }
        }
    }

    private func searchHits() async {
        let trimmed = conversationQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            hits = []
            hasMoreHits = false
            hasSearched = false
            hitsError = nil
            isSearchingHits = false
            return
        }
        isSearchingHits = true
        hitsError = nil
        hasMoreHits = false
        let encoded = CtrlAPIClient.percentEncodedRFC3986(trimmed)
        let value = await model.webGet("/api/v1/agent/events/search?q=\(encoded)")
        if Task.isCancelled { return }
        guard let value else {
            isSearchingHits = false
            hasSearched = true
            hits = []
            hitsError = workT(language, "对话搜索失败", "Failed to search conversation")
            return
        }
        let parsed = WorkParsers.memoryHits(value)
        hits = parsed.hits
        hasMoreHits = parsed.hasMore
        hasSearched = true
        isSearchingHits = false
    }

    private var summaryText: String {
        guard memoriesLoaded else { return "" }
        let active = memories.filter { $0.isActive }.count
        let inactive = max(0, memories.count - active)
        if inactive == 0 {
            return workT(language, "\(memories.count) 条", "\(memories.count) items")
        }
        return workT(
            language,
            "\(active) 条 · \(inactive) 条非活跃",
            "\(active) items · \(inactive) inactive"
        )
    }

    private var clearLabel: String {
        workT(language, "清除", "Clear")
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WorkPageMetrics.gap) {
                VStack(spacing: 0) {
                    HStack(spacing: 4) {
                        WorkScopeTab(
                            title: workT(language, "记忆", "Memory"),
                            selected: scope == .memory
                        ) {
                            scope = .memory
                        }
                        WorkScopeTab(
                            title: workT(language, "对话", "Conversation"),
                            selected: scope == .timeline
                        ) {
                            scope = .timeline
                        }
                        Spacer()
                    }
                    Rectangle()
                        .fill(c("line"))
                        .frame(height: 1)
                }
                if scope == .memory {
                    memoryView
                } else {
                    timelineView
                }
            }
            .padding(.top, WorkPageMetrics.topPadding)
            .padding(.horizontal, WorkPageMetrics.hPadding)
            .padding(.bottom, WorkPageMetrics.bottomPadding)
        }
        .workPageSurface(palette: palette, dark: dark)
        .task(id: memoryReloadKey) {
            await loadMemoriesAndWrites()
        }
    }

    @ViewBuilder
    private var memoryView: some View {
        VStack(alignment: .leading, spacing: 10) {
            WorkSearchField(
                placeholder: workT(language, "搜记忆…", "Search memory…"),
                text: $query,
                clearLabel: clearLabel
            )
            HStack(spacing: 8) {
                Button {
                    includeInactive.toggle()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: includeInactive ? "checkmark.square.fill" : "square")
                            .ctrlSymbol(size: 14, weight: .medium)
                            .foregroundStyle(c(includeInactive ? "accent" : "fg-faint"))
                        Text(workT(language, "含非活跃", "Include inactive"))
                            .ctrlFont(.micro)
                            .foregroundStyle(c("fg-muted"))
                    }
                    .frame(minHeight: 36)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(workT(language, "含非活跃", "Include inactive")))
                .accessibilityAddTraits(includeInactive ? .isSelected : [])
                Spacer(minLength: 0)
                Menu {
                    Button(workT(language, "全部", "All")) { stateFilter = "" }
                    Button(workT(language, "已删除", "Deleted")) { stateFilter = "deleted" }
                } label: {
                    HStack(spacing: 4) {
                        Text(workT(language, "状态", "State"))
                            .ctrlFont(.micro)
                            .foregroundStyle(c("fg-faint"))
                        Text(stateFilter == "deleted"
                             ? workT(language, "已删除", "Deleted")
                             : workT(language, "全部", "All"))
                            .ctrlFont(.micro)
                            .foregroundStyle(c("fg"))
                        Image(systemName: "chevron.down")
                            .ctrlSymbol(size: 9, weight: .semibold)
                            .foregroundStyle(c("fg-faint"))
                    }
                    .padding(.horizontal, 10)
                    .frame(minHeight: 36)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(c("bg"))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(c("line"), lineWidth: 1)
                    )
                }
                .menuStyle(.button)
            }
            if memoriesLoaded && memoryError == nil && !summaryText.isEmpty {
                Text(summaryText)
                    .ctrlFont(.monoMeta)
                    .foregroundStyle(c("fg-faint"))
            }
            if isLoadingMemories && !memoriesLoaded {
                WorkSkeletonList(count: 3)
            } else if let memoryError, memories.isEmpty {
                WorkErrorNote(message: memoryError, retryTitle: reloadText) {
                    Task { await loadMemoriesAndWrites() }
                }
            } else if memoriesLoaded && memories.isEmpty {
                WorkEmptyNote(message: workT(language, "没有记忆，在对话里输入「记住：…」", "No memories yet. Type “remember: …” in conversation."))
            } else {
                if let memoryError {
                    WorkErrorNote(message: memoryError, retryTitle: reloadText) {
                        Task { await loadMemoriesAndWrites() }
                    }
                }
                if !writes.isEmpty && query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    WorkMemoryWritesSection(writes: Array(writes.prefix(5)), language: language)
                }
                ForEach(memories) { memory in
                    WorkMemoryCard(memory: memory, language: language)
                }
            }
        }
    }

    @ViewBuilder
    private var timelineView: some View {
        VStack(alignment: .leading, spacing: 10) {
            WorkSearchField(
                placeholder: workT(language, "搜历史对话…（回车搜索）", "Search conversation… (press Return)"),
                text: $conversationQuery,
                clearLabel: clearLabel
            ) {
                Task { await searchHits() }
            }
            let trimmed = conversationQuery.trimmingCharacters(in: .whitespacesAndNewlines)
            if isSearchingHits && hits.isEmpty {
                WorkSkeletonList(count: 3)
            } else if let hitsError {
                WorkErrorNote(message: hitsError, retryTitle: reloadText) {
                    Task { await searchHits() }
                }
            } else if trimmed.isEmpty || (!hasSearched && hits.isEmpty) {
                WorkEmptyNote(message: workT(language, "输入关键词，回车搜全部对话", "Enter a keyword and press Return to search all conversation"))
            } else if hasSearched && !isSearchingHits && hits.isEmpty {
                WorkEmptyNote(message: workT(language, "没有找到匹配的对话", "No matching conversation"))
            } else {
                ForEach(hits) { hit in
                    WorkMemoryHitCard(hit: hit, language: language)
                }
                if hasMoreHits {
                    Text(workT(language, "还有更早的命中", "Older matches exist"))
                        .ctrlFont(.monoMeta)
                        .foregroundStyle(c("fg-faint"))
                }
            }
        }
    }
}

private struct WorkMemoryWritesSection: View {
    let writes: [WorkMemoryWrite]
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(workT(language, "最近的写入", "Recent writes"))
                .ctrlFont(.monoMeta)
                .foregroundStyle(c("fg-faint"))
            WorkCard(fill: "bg", padding: 10, radius: 12) {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(writes.enumerated()), id: \.element.id) { index, write in
                        if index > 0 {
                            Rectangle()
                                .fill(c("line"))
                                .frame(height: 1)
                        }
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(alignment: .center, spacing: 6) {
                                WorkChip(
                                    text: write.op.isEmpty ? "op" : write.op,
                                    fillToken: "panel-2",
                                    textToken: "fg-dim",
                                    mono: true
                                )
                                Text(write.target)
                                    .ctrlFont(.monoSmall)
                                    .foregroundStyle(c("fg-dim"))
                                    .lineLimit(1)
                                Spacer(minLength: 4)
                                Text(WorkFormat.ago(write.at, language: language))
                                    .ctrlFont(.monoMeta)
                                    .foregroundStyle(c("fg-faint"))
                                    .lineLimit(1)
                            }
                            if !write.summary.isEmpty {
                                Text(write.summary)
                                    .ctrlFont(.micro)
                                    .foregroundStyle(c("fg-muted"))
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                }
            }
        }
    }
}

private struct WorkMemoryCard: View {
    let memory: WorkMemory
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    private var stateLabel: String {
        switch memory.state.lowercased() {
        case "raw": return workT(language, "未整理", "Raw")
        case "live": return workT(language, "已整理", "Live")
        case "merged": return workT(language, "已合并", "Merged")
        case "superseded": return workT(language, "已被取代", "Superseded")
        case "retired": return workT(language, "已退休", "Retired")
        case "deleted": return workT(language, "已删除", "Deleted")
        case "pointer": return workT(language, "指针", "Pointer")
        default: return memory.state
        }
    }

    private var kindLabel: String {
        memory.kind.isEmpty ? (memory.pointer ? "pointer" : "note") : memory.kind
    }

    private var dateText: String {
        WorkFormat.ago(memory.createdAt, language: language)
    }

    private var importanceText: String? {
        guard let importance = memory.importance, importance.isFinite else { return nil }
        return String(format: "%.2f", importance)
    }

    private var noteLine: String? {
        var parts: [String] = []
        if let intoId = memory.intoId, !intoId.isEmpty {
            parts.append("→ \(intoId)")
        }
        if let reason = memory.reasonText, !reason.isEmpty {
            parts.append(reason)
        }
        if !memory.tags.isEmpty {
            parts.append("tags: \(memory.tags.joined(separator: ", "))")
        }
        if memory.pointer {
            let refs = memory.refs.isEmpty ? WorkFormat.dash : memory.refs.map(String.init).joined(separator: ", ")
            parts.append("refs: \(refs)")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    var body: some View {
        WorkCard {
            VStack(alignment: .leading, spacing: 6) {
                WorkFlowLayout(spacing: 8, lineSpacing: 4) {
                    WorkChip(
                        text: kindLabel,
                        fillToken: "bg",
                        textToken: "fg-dim",
                        mono: true,
                        borderToken: "line-strong"
                    )
                    if !memory.pointer {
                        Text(stateLabel)
                            .ctrlFont(.monoMeta)
                            .foregroundStyle(c(memory.isActive ? "fg-muted" : "fg-faint"))
                    }
                    if !memory.createdAt.isEmpty {
                        Text(dateText)
                            .ctrlFont(.monoMeta)
                            .foregroundStyle(c("fg-faint"))
                    }
                    if let importanceText {
                        Text(importanceText)
                            .ctrlFont(.monoMeta)
                            .foregroundStyle(c("fg-faint"))
                    }
                    if memory.pinned {
                        WorkChip(
                            text: workT(language, "已标记", "Pinned"),
                            fillToken: "panel-2",
                            textToken: "fg-dim"
                        )
                    }
                }
                Text(memory.text)
                    .ctrlFont(.small)
                    .foregroundStyle(c("fg-body"))
                    .fixedSize(horizontal: false, vertical: true)
                if let noteLine, !noteLine.isEmpty {
                    Text(noteLine)
                        .ctrlFont(.monoMeta)
                        .foregroundStyle(c("fg-faint"))
                        .lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }
}

private struct WorkMemoryHitCard: View {
    let hit: WorkMemoryHit
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    private var typeLabel: String {
        let lower = hit.type.lowercased()
        if lower.contains("user") { return workT(language, "你", "You") }
        if lower.contains("assistant") { return workT(language, "助手", "Assistant") }
        if lower.contains("tool") { return workT(language, "工具", "Tool") }
        return workT(language, "记录", "Record")
    }

    var body: some View {
        WorkCard {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .center, spacing: 8) {
                    Text(typeLabel)
                        .ctrlFont(.micro)
                        .foregroundStyle(c("fg-muted"))
                    Text("#\(hit.seq)")
                        .ctrlFont(.monoMeta)
                        .foregroundStyle(c("fg-faint"))
                    Spacer(minLength: 4)
                    Text(WorkFormat.ago(hit.ts, language: language))
                        .ctrlFont(.monoMeta)
                        .foregroundStyle(c("fg-faint"))
                }
                if !hit.snippet.isEmpty {
                    Text(hit.snippet)
                        .ctrlFont(.small)
                        .foregroundStyle(c("fg-body"))
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }
}

// MARK: - Observe

private enum ObserveRangeKey: String, CaseIterable, Identifiable {
    case m5 = "5m"
    case m15 = "15m"
    case h1 = "1h"
    case today = "today"
    case d7 = "7d"
    case d30 = "30d"

    var id: String { rawValue }

    func label(_ language: CtrlLanguage) -> String {
        switch self {
        case .m5: return workT(language, "5分", "5m")
        case .m15: return workT(language, "15分", "15m")
        case .h1: return workT(language, "1小时", "1h")
        case .today: return workT(language, "今日", "Today")
        case .d7: return workT(language, "7天", "7d")
        case .d30: return workT(language, "30天", "30d")
        }
    }

    var days: Int {
        switch self {
        case .d7: return 7
        case .d30: return 30
        default: return 1
        }
    }
}

private struct ObservePollKey: Equatable {
    let range: String
    let seconds: Int
}

private struct WorkRangeCost: Equatable {
    let range: String
    let calls: Double?
    let tokens: Double?
    let costUsd: Double?
    let ms: Double?
    let ttftMs: Double?
    let buckets: Int
    let generatedAt: String?
}

private enum WorkObserveCostParser {
    static func totals(_ value: JSONValue?) -> WorkRangeCost? {
        guard let root = WorkParse.object(value) else { return nil }
        let totals = WorkParse.object(root["totals"]) ?? [:]
        return WorkRangeCost(
            range: WorkParse.string(root["range"]),
            calls: WorkParse.double(totals["calls"]),
            tokens: WorkParse.double(totals["tokens"]),
            costUsd: WorkParse.double(totals["costUsd"]),
            ms: WorkParse.double(totals["ms"]),
            ttftMs: WorkParse.double(totals["ttftMs"]),
            buckets: WorkParse.array(root["buckets"])?.count ?? 0,
            generatedAt: WorkParse.optional(root["generatedAt"])
        )
    }
}

struct ObserveWorkPage: View {
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @State private var observe: WorkObserve?
    @State private var host: WorkHost?
    @State private var proposals: [WorkProposal] = []
    @State private var rangeCost: WorkRangeCost?
    @State private var range: ObserveRangeKey = .m15
    @State private var refreshSeconds = 3
    @State private var isLoading = true
    @State private var loaded = false
    @State private var errorMessage: String?

    private var language: CtrlLanguage { model.effectiveLanguage }
    private let refreshOptions = [1, 3, 5]

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    private var reloadText: String {
        workT(language, "重试", "Retry")
    }

    private func load(initial: Bool) async {
        if initial {
            isLoading = true
        }
        let observeValue = await model.webGet("/api/v1/observe")
        if Task.isCancelled { return }
        let hostValue = await model.webGet("/api/v1/host")
        if Task.isCancelled { return }
        let proposalsValue = await model.webGet("/api/v1/proposals")
        if Task.isCancelled { return }
        let costValue = await model.webGet("/api/v1/observe/cost?range=\(range.rawValue)")
        if Task.isCancelled { return }
        if let observeValue {
            observe = WorkParsers.observe(observeValue)
        }
        if let hostValue {
            host = WorkParsers.host(hostValue)
        }
        if let proposalsValue {
            proposals = WorkParsers.proposals(proposalsValue)
        }
        if let costValue {
            rangeCost = WorkObserveCostParser.totals(costValue)
        }
        let anySuccess = observeValue != nil || hostValue != nil || proposalsValue != nil || costValue != nil
        if anySuccess {
            loaded = true
            errorMessage = nil
        } else if observe == nil && host == nil {
            errorMessage = workT(language, "观测数据加载失败，请稍后重试。", "Failed to load observe data. Please try again.")
        }
        isLoading = false
    }

    private var stampText: String {
        let stamp = WorkFormat.stamp(observe?.generatedAt)
        let days = observe?.days ?? 14
        return workT(
            language,
            "生成 \(stamp) · 近 \(days) 天",
            "Generated \(stamp) · last \(days) days"
        )
    }

    private var rangeCostText: String? {
        guard let rangeCost else { return nil }
        let calls = WorkFormat.count(rangeCost.calls)
        let tokens = WorkFormat.token(rangeCost.tokens)
        let cost = String(format: "$%.4f", rangeCost.costUsd ?? 0)
        return workT(
            language,
            "区间 \(calls) 次调用 · \(tokens) tokens · \(cost)",
            "Range \(calls) calls · \(tokens) tokens · \(cost)"
        )
    }

    private var retryToken: Color { c("fg") }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WorkPageMetrics.gap) {
                controls
                if isLoading && !loaded {
                    WorkSkeletonList(count: 4)
                } else if let errorMessage, observe == nil, host == nil {
                    WorkErrorNote(message: errorMessage, retryTitle: reloadText) {
                        Task { await load(initial: true) }
                    }
                } else if observe?.hasData != true && host == nil {
                    WorkEmptyNote(message: workT(language, "还没有观测数据，在对话里发一条消息", "No observe data yet. Send a message in conversation first."))
                } else {
                    observeContent
                }
            }
            .padding(.top, WorkPageMetrics.topPadding)
            .padding(.horizontal, WorkPageMetrics.hPadding)
            .padding(.bottom, WorkPageMetrics.bottomPadding)
        }
        .workPageSurface(palette: palette, dark: dark)
        .task(id: ObservePollKey(range: range.rawValue, seconds: refreshSeconds)) {
            await load(initial: observe == nil && host == nil)
            while !Task.isCancelled {
                let nanos = UInt64(max(1, refreshSeconds)) * 1_000_000_000
                do {
                    try await Task.sleep(nanoseconds: nanos)
                } catch {
                    return
                }
                if Task.isCancelled { return }
                await load(initial: false)
            }
        }
    }

    private var controls: some View {
        VStack(alignment: .leading, spacing: 8) {
            WorkFlowLayout(spacing: 6, lineSpacing: 6) {
                ForEach(ObserveRangeKey.allCases) { option in
                    WorkFilterButton(
                        title: option.label(language),
                        selected: range == option
                    ) {
                        range = option
                    }
                }
            }
            WorkFlowLayout(spacing: 6, lineSpacing: 6) {
                Text(workT(language, "刷新", "Refresh"))
                    .ctrlFont(.micro)
                    .foregroundStyle(c("fg-faint"))
                ForEach(refreshOptions, id: \.self) { seconds in
                    WorkFilterButton(
                        title: workT(language, "\(seconds)秒", "\(seconds)s"),
                        selected: refreshSeconds == seconds
                    ) {
                        refreshSeconds = seconds
                    }
                }
            }
            Text(stampText)
                .ctrlFont(.monoMeta)
                .foregroundStyle(c("fg-faint"))
                .fixedSize(horizontal: false, vertical: true)
            if let rangeCostText {
                Text(rangeCostText)
                    .ctrlFont(.monoMeta)
                    .foregroundStyle(c("fg-faint"))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    @ViewBuilder
    private var observeContent: some View {
        if let host {
            hostSection(host)
        }
        if let cost = observe?.cost {
            usageSection(cost)
        }
        if let verdict = observe?.verdict {
            verdictSection(verdict)
        }
        if let latency = observe?.latency {
            latencySection(latency)
        }
        if let memory = observe?.memory {
            memorySection(memory)
        }
        if let queue = observe?.queue {
            queueSection(queue)
        }
        if let anomalies = observe?.anomalies, !anomalies.counts.isEmpty {
            anomaliesSection(anomalies)
        }
        if !proposals.isEmpty {
            proposalsSection
        }
    }

    private func verdictSection(_ verdict: WorkVerdict) -> some View {
        let level = (verdict.level ?? "none").lowercased()
        let breached = verdict.items.filter { $0.breached }.count
        return VStack(alignment: .leading, spacing: 10) {
            verdictBadge(level: level, breached: breached)
            if verdict.items.isEmpty {
                WorkEmptyNote(message: workT(language, "还没有观测项", "No checks yet"))
            } else {
                Text(workT(language, "判据 · 值 / 阈值", "Criteria · value / threshold"))
                    .ctrlFont(.micro)
                    .foregroundStyle(c("fg-faint"))
                WorkCard {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(Array(verdict.items.enumerated()), id: \.offset) { _, item in
                            WorkVerdictItemRow(item: item, language: language)
                        }
                    }
                }
            }
        }
    }

    private func verdictBadge(level: String, breached: Int) -> some View {
        let word: String
        switch level {
        case "ok": word = workT(language, "正常", "OK")
        case "warn": word = workT(language, "注意", "Warning")
        case "fail": word = workT(language, "失败", "Failed")
        case "none": word = WorkFormat.dash
        default: word = level
        }
        let textToken: String
        let borderToken: String
        switch level {
        case "ok":
            textToken = "fg"
            borderToken = "ok-line"
        case "warn":
            textToken = "warn"
            borderToken = "line-strong"
        case "fail":
            textToken = "fail"
            borderToken = "fail-line"
        case "none":
            textToken = "fg-faint"
            borderToken = "line-strong"
        default:
            textToken = "fg-muted"
            borderToken = "line-strong"
        }
        let label: String
        if breached > 0 {
            label = workT(
                language,
                "\(word) · \(breached) 项越界",
                "\(word) · \(breached) over limit"
            )
        } else {
            label = word
        }
        return Text(label)
            .ctrlFont(.smallSemibold)
            .foregroundStyle(c(textToken))
            .padding(.horizontal, 12)
            .padding(.vertical, 4)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(level == "fail" ? c("surface-soft") : Color.clear)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(c(borderToken), lineWidth: 1)
                    .allowsHitTesting(false)
            )
    }

    private func hostSection(_ host: WorkHost) -> some View {
        WorkCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(workT(language, "本机与今日", "This machine & today"))
                        .ctrlFont(.smallSemibold)
                        .foregroundStyle(c("fg"))
                    Spacer(minLength: 4)
                    if let date = host.today?.date, !date.isEmpty {
                        Text(date)
                            .ctrlFont(.monoMeta)
                            .foregroundStyle(c("fg-faint"))
                    }
                }
                if let sample = host.sample {
                    if let cpu = sample.cpuPercent {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(alignment: .firstTextBaseline, spacing: 6) {
                                Text("CPU")
                                    .ctrlFont(.micro)
                                    .foregroundStyle(c("fg-muted"))
                                Spacer(minLength: 4)
                                Text(cpuLine(sample, cpu: cpu))
                                    .ctrlFont(.smallSemibold)
                                    .monospacedDigit()
                                    .foregroundStyle(c("fg"))
                            }
                            WorkMiniBar(value: cpu / 100)
                        }
                    }
                    if let mem = sample.memoryPercent {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(alignment: .firstTextBaseline, spacing: 6) {
                                Text(workT(language, "内存", "Memory"))
                                    .ctrlFont(.micro)
                                    .foregroundStyle(c("fg-muted"))
                                Spacer(minLength: 4)
                                Text(memoryLine(sample, percent: mem))
                                    .ctrlFont(.smallSemibold)
                                    .monospacedDigit()
                                    .foregroundStyle(c("fg"))
                            }
                            WorkMiniBar(value: mem / 100)
                        }
                    }
                    if sample.rxBytesPerSec != nil || sample.txBytesPerSec != nil {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text(workT(language, "网络", "Network"))
                                .ctrlFont(.micro)
                                .foregroundStyle(c("fg-muted"))
                            Spacer(minLength: 4)
                            Text(workT(
                                language,
                                "收 \(WorkFormat.rate(sample.rxBytesPerSec)) · 发 \(WorkFormat.rate(sample.txBytesPerSec))",
                                "RX \(WorkFormat.rate(sample.rxBytesPerSec)) · TX \(WorkFormat.rate(sample.txBytesPerSec))"
                            ))
                            .ctrlFont(.monoMeta)
                            .foregroundStyle(c("fg"))
                        }
                    }
                    if let rss = sample.ctrlRssBytes {
                        Text(workT(
                            language,
                            "ctrl 自身 \(WorkFormat.bytes(rss))",
                            "ctrl itself \(WorkFormat.bytes(rss))"
                        ))
                        .ctrlFont(.micro)
                        .foregroundStyle(c("fg-faint"))
                    }
                } else {
                    Text(WorkFormat.dash)
                        .ctrlFont(.small)
                        .foregroundStyle(c("fg-faint"))
                }
                if let today = host.today {
                    Rectangle()
                        .fill(c("line"))
                        .frame(height: 1)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(focusTodayLine(today))
                            .ctrlFont(.micro)
                            .foregroundStyle(c("fg-muted"))
                            .fixedSize(horizontal: false, vertical: true)
                        Text(workersTodayLine(today))
                            .ctrlFont(.micro)
                            .foregroundStyle(c("fg-muted"))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
    }

    private func cpuLine(_ sample: WorkHostSample, cpu: Double) -> String {
        let percent = WorkFormat.percent(cpu)
        if let cores = sample.cores {
            return "\(percent) · \(WorkFormat.count(cores)) \(workT(language, "核", "cores"))"
        }
        return percent
    }

    private func memoryLine(_ sample: WorkHostSample, percent: Double) -> String {
        let value = WorkFormat.percent(percent)
        if let used = sample.memoryUsedBytes, let total = sample.memoryTotalBytes, total > 0 {
            return "\(value) · \(WorkFormat.bytes(used)) / \(WorkFormat.bytes(total))"
        }
        return value
    }

    private func focusTodayLine(_ today: WorkHostToday) -> String {
        let done = today.focusDone ?? 0
        let active = today.focusActive ?? 0
        let dropped = today.focusDropped ?? 0
        let dispatched = today.focusDispatched ?? 0
        if dispatched == 0 && done == 0 && active == 0 && dropped == 0 {
            return workT(language, "今日无派单", "No dispatches today")
        }
        var parts: [String] = []
        parts.append(workT(language, "\(WorkFormat.count(done)) Focus 解决", "\(WorkFormat.count(done)) Focus resolved"))
        if active > 0 {
            parts.append(workT(language, "\(WorkFormat.count(active)) 进行中", "\(WorkFormat.count(active)) active"))
        }
        if dropped > 0 {
            parts.append(workT(language, "\(WorkFormat.count(dropped)) 已放弃", "\(WorkFormat.count(dropped)) dropped"))
        }
        if dispatched > 0 {
            parts.append(workT(language, "\(WorkFormat.count(dispatched)) 派发", "\(WorkFormat.count(dispatched)) dispatched"))
        }
        return parts.joined(separator: " · ")
    }

    private func workersTodayLine(_ today: WorkHostToday) -> String {
        let total = today.workersTotal ?? 0
        if total == 0 && (today.workersRunning ?? 0) == 0 {
            return workT(language, "Worker 暂无记录", "No workers yet")
        }
        var parts: [String] = []
        parts.append(workT(
            language,
            "Worker 运行 \(WorkFormat.count(today.workersRunning))",
            "Workers running \(WorkFormat.count(today.workersRunning))"
        ))
        parts.append(workT(
            language,
            "成功 \(WorkFormat.count(today.workersSucceeded))",
            "succeeded \(WorkFormat.count(today.workersSucceeded))"
        ))
        if let failed = today.workersFailed, failed > 0 {
            parts.append(workT(language, "失败 \(WorkFormat.count(failed))", "failed \(WorkFormat.count(failed))"))
        }
        if let timeout = today.workersTimeout, timeout > 0 {
            parts.append(workT(language, "超时 \(WorkFormat.count(timeout))", "timed out \(WorkFormat.count(timeout))"))
        }
        if let killed = today.workersKilled, killed > 0 {
            parts.append(workT(language, "中止 \(WorkFormat.count(killed))", "killed \(WorkFormat.count(killed))"))
        }
        return parts.joined(separator: " · ")
    }

    private func usageSection(_ cost: WorkObserveCost) -> some View {
        WorkCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(workT(language, "成本与吞吐", "Cost & throughput"))
                        .ctrlFont(.smallSemibold)
                        .foregroundStyle(c("fg"))
                    Spacer(minLength: 4)
                    Text(workT(language, "今天", "Today"))
                        .ctrlFont(.micro)
                        .foregroundStyle(c("fg-faint"))
                }
                HStack(alignment: .top, spacing: 8) {
                    WorkStatBlock(
                        label: workT(language, "今天调用", "Calls today"),
                        value: WorkFormat.count(cost.today?.calls),
                        emphasis: true
                    )
                    WorkStatBlock(
                        label: workT(language, "昨天调用", "Calls yesterday"),
                        value: WorkFormat.count(cost.yesterday?.calls)
                    )
                    WorkStatBlock(
                        label: workT(language, "近 7 天日均", "7-day average"),
                        value: WorkFormat.count(cost.avg7d?.calls)
                    )
                }
                HStack(alignment: .top, spacing: 8) {
                    WorkStatBlock(
                        label: workT(language, "输入 prompt", "Input prompt"),
                        value: WorkFormat.token(cost.today?.promptTokens)
                    )
                    WorkStatBlock(
                        label: workT(language, "输出 completion", "Output completion"),
                        value: WorkFormat.token(cost.today?.completionTokens)
                    )
                    WorkStatBlock(
                        label: workT(language, "今日缓存命中率", "Today's cache hit rate"),
                        value: WorkFormat.ratio(cost.cacheRate)
                    )
                }
                WorkInfoLine(
                    label: workT(language, "词元 token", "Tokens"),
                    value: WorkFormat.token(cost.todayTokens),
                    mono: true
                )
                if let ms = cost.today?.ms, ms > 0 {
                    let calls = max(1, cost.today?.calls ?? 0)
                    Text(workT(
                        language,
                        "总耗时 \(WorkFormat.millis(ms)) · 平均 \(WorkFormat.millis(ms / calls))",
                        "Total \(WorkFormat.millis(ms)) · avg \(WorkFormat.millis(ms / calls))"
                    ))
                    .ctrlFont(.micro)
                    .foregroundStyle(c("fg-faint"))
                }
                if let note = cost.notes.first, !note.isEmpty {
                    Text(note)
                        .ctrlFont(.micro)
                        .foregroundStyle(c("fg-faint"))
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private func latencySection(_ latency: WorkObserveLatency) -> some View {
        WorkCard {
            VStack(alignment: .leading, spacing: 10) {
                Text(workT(language, "延迟与阻塞", "Latency & blocking"))
                    .ctrlFont(.smallSemibold)
                    .foregroundStyle(c("fg"))
                if let lag = latency.loopLag {
                    if !lag.enabled && (lag.samples ?? 0) == 0 {
                        Text(workT(language, "事件循环采样未启用", "Event loop sampling is disabled"))
                            .ctrlFont(.micro)
                            .foregroundStyle(c("fg-faint"))
                    } else {
                        HStack(alignment: .top, spacing: 8) {
                            WorkStatBlock(label: "P50", value: WorkFormat.millis(lag.p50Ms))
                            WorkStatBlock(label: "P99", value: WorkFormat.millis(lag.p99Ms), emphasis: (lag.p99Ms ?? 0) > 500)
                            WorkStatBlock(label: workT(language, "最大", "Max"), value: WorkFormat.millis(lag.maxMs))
                            WorkStatBlock(label: workT(language, "采样数", "Samples"), value: WorkFormat.count(lag.samples))
                        }
                        let over = WorkFormat.count(lag.over200)
                        let blocked = WorkFormat.count(lag.blockedCount)
                        Text(workT(
                            language,
                            "超 200ms \(over) 次 · 阻塞 \(blocked) 次",
                            "Over 200ms \(over) · blocked \(blocked)"
                        ))
                        .ctrlFont(.monoMeta)
                        .foregroundStyle(c("fg-faint"))
                    }
                }
                if let slow = latency.slowOps {
                    if !slow.enabled {
                        WorkInfoLine(
                            label: workT(language, "慢操作", "Slow ops"),
                            value: workT(language, "未启用", "Disabled"),
                            mono: false
                        )
                    } else if slow.ops.isEmpty {
                        WorkInfoLine(
                            label: workT(language, "慢操作", "Slow ops"),
                            value: workT(language, "暂无超过阈值的操作", "None over threshold"),
                            mono: false
                        )
                    } else {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(workT(
                                language,
                                "慢操作 · 阈值 \(WorkFormat.millis(slow.thresholdMs))",
                                "Slow ops · threshold \(WorkFormat.millis(slow.thresholdMs))"
                            ))
                            .ctrlFont(.micro)
                            .foregroundStyle(c("fg-muted"))
                            ForEach(slow.ops.prefix(5)) { op in
                                HStack(alignment: .firstTextBaseline, spacing: 8) {
                                    Text(op.op)
                                        .ctrlFont(.monoSmall)
                                        .foregroundStyle(c("fg-body"))
                                        .lineLimit(1)
                                    Spacer(minLength: 4)
                                    Text(workT(
                                        language,
                                        "\(WorkFormat.count(op.count)) 次 · 均 \(WorkFormat.millis(op.avgMs)) · 最大 \(WorkFormat.millis(op.maxMs))",
                                        "\(WorkFormat.count(op.count))× · avg \(WorkFormat.millis(op.avgMs)) · max \(WorkFormat.millis(op.maxMs))"
                                    ))
                                    .ctrlFont(.monoMeta)
                                    .foregroundStyle(c("fg-faint"))
                                    .lineLimit(1)
                                }
                            }
                        }
                    }
                }
                if let reads = latency.eventReads {
                    WorkInfoLine(
                        label: workT(language, "事件读取", "Event reads"),
                        value: workT(
                            language,
                            "命中 \(WorkFormat.count(reads.hit?.reads)) · 全量 \(WorkFormat.count(reads.full?.reads)) · 增量 \(WorkFormat.count(reads.incr?.reads))",
                            "hit \(WorkFormat.count(reads.hit?.reads)) · full \(WorkFormat.count(reads.full?.reads)) · incr \(WorkFormat.count(reads.incr?.reads))"
                        )
                    )
                    if let full = reads.full {
                        Text(workT(
                            language,
                            "全量 \(WorkFormat.count(full.rows)) 行 · \(WorkFormat.millis(full.ms))（SQL \(WorkFormat.millis(full.sqlMs))）",
                            "Full \(WorkFormat.count(full.rows)) rows · \(WorkFormat.millis(full.ms)) (SQL \(WorkFormat.millis(full.sqlMs)))"
                        ))
                        .ctrlFont(.monoMeta)
                        .foregroundStyle(c("fg-faint"))
                    }
                }
            }
        }
    }

    private func memorySection(_ memory: WorkObserveMemory) -> some View {
        WorkCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .center, spacing: 8) {
                    Text(workT(language, "记忆", "Memory"))
                        .ctrlFont(.smallSemibold)
                        .foregroundStyle(c("fg"))
                    Spacer(minLength: 4)
                    if memory.needsAttention {
                        WorkChip(
                            text: workT(language, "需要处理", "Needs attention"),
                            fillToken: "panel-2",
                            textToken: "warn",
                            borderToken: "line-strong"
                        )
                    }
                }
                HStack(alignment: .top, spacing: 8) {
                    WorkStatBlock(
                        label: workT(language, "记忆", "Memories"),
                        value: WorkFormat.count(memory.memories ?? memory.rawCount)
                    )
                    WorkStatBlock(
                        label: workT(language, "关联边", "Edges"),
                        value: WorkFormat.count(memory.edges)
                    )
                    WorkStatBlock(
                        label: workT(language, "摘要", "Summaries"),
                        value: WorkFormat.count(memory.summaries)
                    )
                }
                HStack(alignment: .top, spacing: 8) {
                    WorkStatBlock(
                        label: workT(language, "未整理", "Raw"),
                        value: WorkFormat.count(memory.rawCount)
                    )
                    WorkStatBlock(
                        label: workT(language, "已整理", "Live"),
                        value: WorkFormat.count(memory.liveCount)
                    )
                    WorkStatBlock(
                        label: workT(language, "整理比", "Live ratio"),
                        value: WorkFormat.ratio(memory.ratio)
                    )
                }
                if memory.compactionRunning {
                    Text(workT(language, "正在整理记忆…", "Compacting memory…"))
                        .ctrlFont(.micro)
                        .foregroundStyle(c("fg-muted"))
                } else if let stopped = memory.lastStopped {
                    Text(workT(
                        language,
                        "上次压缩 \(WorkFormat.shortStamp(stopped))",
                        "Last compaction \(WorkFormat.shortStamp(stopped))"
                    ))
                    .ctrlFont(.monoMeta)
                    .foregroundStyle(c("fg-faint"))
                }
                if let failures = memory.compactionFailures, failures > 0 {
                    Text(workT(
                        language,
                        "连续失败 \(WorkFormat.count(failures)) 次",
                        "Consecutive failures \(WorkFormat.count(failures))"
                    ))
                    .ctrlFont(.micro)
                    .foregroundStyle(c(memory.needsAttention ? "fail" : "fg-faint"))
                }
            }
        }
    }

    private func queueSection(_ queue: WorkObserveQueue) -> some View {
        WorkCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .center, spacing: 8) {
                    Text(workT(language, "队列与磁盘", "Queue & disk"))
                        .ctrlFont(.smallSemibold)
                        .foregroundStyle(c("fg"))
                    Spacer(minLength: 4)
                    if queue.stale {
                        WorkChip(
                            text: workT(language, "缓存过期", "Stale cache"),
                            fillToken: "panel-2",
                            textToken: "warn"
                        )
                    }
                }
                if let error = queue.error, !error.isEmpty {
                    Text(workT(language, "队列数据读取失败：\(error)", "Failed to load queue data: \(error)"))
                        .ctrlFont(.micro)
                        .foregroundStyle(c("fail"))
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    if let workers = queue.workers {
                        HStack(alignment: .top, spacing: 8) {
                            WorkStatBlock(label: workT(language, "运行中", "Running"), value: WorkFormat.count(workers.running))
                            WorkStatBlock(label: workT(language, "排队", "Queued"), value: WorkFormat.count(workers.queued))
                            WorkStatBlock(label: workT(language, "今日完成", "Succeeded"), value: WorkFormat.count(workers.succeeded))
                        }
                        WorkInfoLine(
                            label: workT(language, "派发", "Dispatched"),
                            value: workT(
                                language,
                                "总 \(WorkFormat.count(workers.total)) · 失败 \(WorkFormat.count(workers.failed)) · 超时 \(WorkFormat.count(workers.timedOut)) · 中止 \(WorkFormat.count(workers.killed))",
                                "total \(WorkFormat.count(workers.total)) · failed \(WorkFormat.count(workers.failed)) · timeout \(WorkFormat.count(workers.timedOut)) · killed \(WorkFormat.count(workers.killed))"
                            )
                        )
                        if workers.successRate != nil || workers.timeoutRate != nil {
                            WorkInfoLine(
                                label: workT(language, "成功率", "Success rate"),
                                value: "\(WorkFormat.ratio(workers.successRate)) · \(workT(language, "超时率", "timeout")) \(WorkFormat.ratio(workers.timeoutRate))"
                            )
                        }
                    }
                    if let dirs = queue.jobsDirs {
                        WorkInfoLine(
                            label: workT(language, "任务目录", "Job dirs"),
                            value: workT(
                                language,
                                "\(WorkFormat.count(dirs.total)) · 孤儿 \(WorkFormat.count(dirs.orphan)) · \(WorkFormat.bytes(dirs.totalBytes))",
                                "\(WorkFormat.count(dirs.total)) · orphan \(WorkFormat.count(dirs.orphan)) · \(WorkFormat.bytes(dirs.totalBytes))"
                            )
                        )
                    }
                    if let git = queue.git {
                        WorkInfoLine(
                            label: "Git",
                            value: workT(
                                language,
                                "worktree \(WorkFormat.count(git.worktrees)) · 待提交 \(WorkFormat.count(git.pendingEdits))",
                                "worktree \(WorkFormat.count(git.worktrees)) · pending \(WorkFormat.count(git.pendingEdits))"
                            )
                        )
                    }
                    if let disk = queue.disk {
                        WorkInfoLine(
                            label: workT(language, "磁盘", "Disk"),
                            value: workT(
                                language,
                                "记忆库 \(WorkFormat.bytes(disk.memoryDbBytes)) · 事件 \(WorkFormat.bytes(disk.eventsJsonlBytes)) · 任务 \(WorkFormat.bytes(disk.jobsBytes))",
                                "memory db \(WorkFormat.bytes(disk.memoryDbBytes)) · events \(WorkFormat.bytes(disk.eventsJsonlBytes)) · jobs \(WorkFormat.bytes(disk.jobsBytes))"
                            )
                        )
                    }
                    if let cachedAt = queue.cachedAt {
                        Text(workT(
                            language,
                            "缓存于 \(WorkFormat.ago(cachedAt, language: language))",
                            "Cached \(WorkFormat.ago(cachedAt, language: language))"
                        ))
                        .ctrlFont(.monoMeta)
                        .foregroundStyle(c("fg-faint"))
                    }
                }
            }
        }
    }

    private func anomaliesSection(_ anomalies: WorkObserveAnomalies) -> some View {
        WorkCard {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(workT(language, "异常与静默失败", "Anomalies & silent failures"))
                        .ctrlFont(.smallSemibold)
                        .foregroundStyle(c("fg"))
                    Spacer(minLength: 4)
                    if anomalies.truncated {
                        Text(workT(language, "已截断", "Truncated"))
                            .ctrlFont(.micro)
                            .foregroundStyle(c("fg-faint"))
                    }
                }
                if let from = anomalies.from, let to = anomalies.to {
                    Text("\(WorkFormat.shortStamp(from)) – \(WorkFormat.shortStamp(to))")
                        .ctrlFont(.monoMeta)
                        .foregroundStyle(c("fg-faint"))
                }
                ForEach(Array(anomalies.counts.prefix(8).enumerated()), id: \.element.id) { index, item in
                    if index > 0 {
                        Rectangle()
                            .fill(c("line"))
                            .frame(height: 1)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(item.label)
                                .ctrlFont(.micro)
                                .foregroundStyle(c("fg-body"))
                                .lineLimit(2)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 4)
                            Text(WorkFormat.count(item.count))
                                .ctrlFont(.monoMeta)
                                .foregroundStyle(c("fg"))
                        }
                        if let sample = item.sample, !sample.isEmpty {
                            Text(sample)
                                .ctrlFont(.monoMeta)
                                .foregroundStyle(c("fg-faint"))
                                .lineLimit(1)
                        } else if let lastAt = item.lastAt {
                            Text(WorkFormat.ago(lastAt, language: language))
                                .ctrlFont(.monoMeta)
                                .foregroundStyle(c("fg-faint"))
                        }
                    }
                }
                if anomalies.counts.count > 8 {
                    Text(workT(
                        language,
                        "还有 \(anomalies.counts.count - 8) 项",
                        "\(anomalies.counts.count - 8) more"
                    ))
                    .ctrlFont(.micro)
                    .foregroundStyle(c("fg-faint"))
                }
            }
        }
    }

    private var proposalsSection: some View {
        WorkCard {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(workT(language, "提案", "Proposals"))
                        .ctrlFont(.smallSemibold)
                        .foregroundStyle(c("fg"))
                    Spacer(minLength: 4)
                    Text("\(proposals.count)")
                        .ctrlFont(.monoMeta)
                        .foregroundStyle(c("fg-faint"))
                }
                ForEach(Array(proposals.prefix(5).enumerated()), id: \.element.id) { index, proposal in
                    if index > 0 {
                        Rectangle()
                            .fill(c("line"))
                            .frame(height: 1)
                    }
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(proposal.task.isEmpty ? proposal.id : proposal.task)
                                .ctrlFont(.smallMedium)
                                .foregroundStyle(c("fg"))
                                .lineLimit(2)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 4)
                            if !proposal.status.isEmpty {
                                WorkChip(text: proposal.status, fillToken: "bg", textToken: "fg-muted", mono: true)
                            }
                        }
                        let meta = [proposal.branch, proposal.base, proposal.diffstat, proposal.id]
                            .filter { !$0.isEmpty }
                            .joined(separator: " · ")
                        if !meta.isEmpty {
                            Text(meta)
                                .ctrlFont(.monoMeta)
                                .foregroundStyle(c("fg-faint"))
                                .lineLimit(2)
                        }
                        if !proposal.summary.isEmpty {
                            Text(proposal.summary)
                                .ctrlFont(.micro)
                                .foregroundStyle(c("fg-muted"))
                                .lineLimit(2)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        if !proposal.error.isEmpty {
                            Text(proposal.error)
                                .ctrlFont(.micro)
                                .foregroundStyle(c("fail"))
                                .lineLimit(2)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                if proposals.count > 5 {
                    Text(workT(
                        language,
                        "还有 \(proposals.count - 5) 条",
                        "\(proposals.count - 5) more"
                    ))
                    .ctrlFont(.micro)
                    .foregroundStyle(c("fg-faint"))
                }
            }
        }
    }
}

private struct WorkMiniBar: View {
    let value: Double
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        let clamped = min(1, max(0, value.isFinite ? value : 0))
        GeometryReader { proxy in
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(CtrlDesign.color("panel-2", palette: palette, dark: dark))
                Capsule()
                    .fill(CtrlDesign.color("fg", palette: palette, dark: dark))
                    .frame(width: max(2, proxy.size.width * clamped))
            }
        }
        .frame(height: 4)
        .accessibilityHidden(true)
    }
}

private struct WorkVerdictItemRow: View {
    let item: WorkVerdictItem
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private func c(_ token: String) -> Color {
        CtrlDesign.color(token, palette: palette, dark: dark)
    }

    private var captionText: String {
        var parts: [String] = []
        if item.knownBad != nil {
            parts.append(workT(language, "指标本身有问题", "Metric itself is faulty"))
        } else if let threshold = item.threshold, let value = item.value {
            let margin: Double
            if item.direction.lowercased() == "below" {
                margin = value - threshold
            } else {
                margin = threshold - value
            }
            if abs(value - threshold) < 0.0001 {
                parts.append(workT(language, "正好在阈值上", "Exactly at the threshold"))
            } else if margin < 0 {
                let overText = WorkFormat.metricValue(item.metric, abs(margin))
                parts.append(workT(language, "超出 \(overText)", "Over \(overText)"))
            } else {
                let remainingText = WorkFormat.metricValue(item.metric, margin)
                parts.append(workT(language, "余量 \(remainingText)", "Remaining \(remainingText)"))
            }
        }
        if let detail = item.detail, !detail.isEmpty {
            parts.append(detail)
        }
        if let since = item.since, !since.isEmpty {
            parts.append(workT(language, "自 \(since)", "Since \(since)"))
        }
        if let knownBad = item.knownBad, !knownBad.isEmpty, knownBad != "true", knownBad != "false" {
            parts.append(knownBad)
        }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .center, spacing: 8) {
                WorkStatusDot(
                    token: item.breached || item.knownBad != nil ? "fail" : "fg-faint",
                    size: 8
                )
                Text(item.label)
                    .ctrlFont(item.breached ? .microSemibold : .micro)
                    .foregroundStyle(c(item.breached ? "fail" : "fg-muted"))
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                Text(WorkFormat.metricPair(item.metric, value: item.value, threshold: item.threshold))
                    .ctrlFont(item.breached ? .microSemibold : .micro)
                    .monospacedDigit()
                    .foregroundStyle(c(item.breached ? "fail" : "fg"))
                    .lineLimit(1)
            }
            let caption = captionText
            if !caption.isEmpty {
                Text(caption)
                    .ctrlFont(.micro)
                    .foregroundStyle(c(item.breached ? "fail" : "fg-faint"))
                    .multilineTextAlignment(.trailing)
                    .frame(maxWidth: .infinity, alignment: .trailing)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill((item.breached || item.knownBad != nil) ? c("surface-soft") : Color.clear)
        )
    }
}
#else
enum WorkPagesPlaceholder {}
#endif

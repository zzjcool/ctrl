#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

struct FocusDetailView: View {
    let focusID: String
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        Group {
            if let item = model.focusDetailItem, item.id == focusID {
                content(item: item, events: model.focusEvents)
            } else if model.isLoadingFocusDetail {
                LoadingStateView(label: model.localized("focus.loading"))
            } else {
                errorState
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(CtrlDesign.color("bg", palette: palette, dark: dark))
        .navigationTitle(model.localized("focus.detail"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await model.loadFocusDetail(id: focusID) }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .frame(minWidth: 44, minHeight: 44)
                }
                .disabled(model.isLoadingFocusDetail)
                .accessibilityLabel(Text(model.localized("accessibility.refreshButton")))
            }
        }
        .task(id: focusID) {
            await model.loadFocusDetail(id: focusID)
        }
    }

    private var errorState: some View {
        ContentUnavailableView {
            Label {
                Text(model.localized("errors.title"))
            } icon: {
                Image(systemName: "exclamationmark.triangle")
            }
        } description: {
            Text(model.focusDetailError ?? model.localized("errors.generic"))
        } actions: {
            Button {
                Task { await model.loadFocusDetail(id: focusID) }
            } label: {
                Text(model.localized("actions.retry"))
                    .frame(minHeight: 44)
            }
            .buttonStyle(.borderedProminent)
            .tint(CtrlDesign.color("accent", palette: palette, dark: dark))
            .accessibilityLabel(Text(model.localized("actions.retry")))
        }
    }

    private func content(item: FocusItem, events: FocusEventsResponse?) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CtrlDesign.space("4")) {
                if let error = model.focusDetailError, !error.isEmpty {
                    ErrorBanner(message: error, retry: {
                        Task { await model.loadFocusDetail(id: focusID) }
                    })
                }
                header(item: item, events: events)
                stagesSection(item: item, events: events)
                bodySection(item: item, events: events)
                usageSection(item: item, events: events)
                messagesSection(events)
            }
            .padding(CtrlDesign.space("4"))
        }
        .refreshable {
            await model.loadFocusDetail(id: focusID)
        }
    }

    private func header(item: FocusItem, events: FocusEventsResponse?) -> some View {
        let state = events?.state ?? item.state
        let role = roleText(item)
        let actorParts = [item.actorState, item.actorStatus].compactMap { value -> String? in
            guard let value, !value.isEmpty else { return nil }
            return value
        }
        return VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
            Text(titleText(item: item, events: events))
                .font(CtrlDesign.font("title"))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .frame(maxWidth: .infinity, alignment: .leading)
            HStack(spacing: CtrlDesign.space("2")) {
                PillBadge(
                    text: state.isEmpty ? model.localized("state.unknown") : state,
                    token: AppFormat.stateToken(state)
                )
                if let role {
                    Text(role)
                        .font(CtrlDesign.font("micro"))
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                        .lineLimit(1)
                }
                Spacer(minLength: CtrlDesign.space("2"))
                Text(AppFormat.text(item.updatedAt))
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            }
            if let modelName = events?.model, !modelName.isEmpty {
                Text(modelName)
                    .font(CtrlDesign.mono(11))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            }
            if !actorParts.isEmpty {
                Text(actorParts.joined(separator: " · "))
                    .font(CtrlDesign.font("micro"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            }
            Text("id \(item.id)")
                .font(CtrlDesign.mono(10))
                .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                .textSelection(.enabled)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func stagesSection(item: FocusItem, events: FocusEventsResponse?) -> some View {
        let stages = (events?.stages ?? item.stages) ?? []
        let current = events?.stageCurrent ?? item.stageCurrent
        let summary = events?.stageSummary ?? item.stageSummary
        let displayed = stages.isEmpty ? (current.map { [$0] } ?? []) : stages
        if !displayed.isEmpty || (summary?.isEmpty == false) {
            VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
                Text(model.localized("focus.stages"))
                    .font(CtrlDesign.font("title"))
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                if let summary, !summary.isEmpty {
                    Text(summary)
                        .font(CtrlDesign.font("small"))
                        .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                }
                ForEach(Array(displayed.enumerated()), id: \.offset) { _, stage in
                    let isCurrent = current != nil && stage == current
                    HStack(spacing: CtrlDesign.space("2")) {
                        Image(systemName: isCurrent ? "largecircle.fill.circle" : "circle")
                            .foregroundStyle(CtrlDesign.color(isCurrent ? "accent" : "fg-faint", palette: palette, dark: dark))
                            .accessibilityHidden(true)
                        Text(stage)
                            .font(CtrlDesign.font("small"))
                            .foregroundStyle(CtrlDesign.color(isCurrent ? "fg" : "fg-dim", palette: palette, dark: dark))
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if isCurrent {
                            PillBadge(text: model.localized("state.active"), token: "accent")
                        }
                    }
                    .frame(minHeight: 32)
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel(Text(isCurrent ? "\(stage), \(model.localized("state.active"))" : stage))
                }
            }
            .padding(CtrlDesign.space("3"))
            .background(CtrlDesign.color("card-bg", palette: palette, dark: dark))
            .overlay(
                RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous)
                    .stroke(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
            )
            .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous))
        }
    }

    @ViewBuilder
    private func bodySection(item: FocusItem, events: FocusEventsResponse?) -> some View {
        let goal = (events?.goal ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let deliverable = (events?.deliverable ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let plain = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
        VStack(alignment: .leading, spacing: CtrlDesign.space("3")) {
            Text(model.localized("focus.body"))
                .font(CtrlDesign.font("title"))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            if !goal.isEmpty {
                textBlock(labelKey: "focus.goal", text: goal)
            }
            if !deliverable.isEmpty {
                textBlock(labelKey: "focus.deliverable", text: deliverable)
            }
            if !plain.isEmpty && plain != deliverable {
                textBlock(labelKey: "focus.plain", text: plain)
            }
            if goal.isEmpty && deliverable.isEmpty && plain.isEmpty {
                Text(model.localized("state.empty"))
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            }
        }
        .padding(CtrlDesign.space("3"))
        .background(CtrlDesign.color("card-bg", palette: palette, dark: dark))
        .overlay(
            RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous)
                .stroke(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous))
    }

    private func textBlock(labelKey: String, text: String) -> some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("1")) {
            Text(model.localized(labelKey))
                .font(CtrlDesign.font("micro"))
                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            Text(text)
                .font(CtrlDesign.font("body"))
                .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder
    private func usageSection(item: FocusItem, events: FocusEventsResponse?) -> some View {
        let usage = item.usage ?? events?.usage
        let metrics = usageMetrics(usage)
        if !metrics.isEmpty {
            VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
                Text(model.localized("focus.usage"))
                    .font(CtrlDesign.font("title"))
                    .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                LazyVGrid(
                    columns: [GridItem(.adaptive(minimum: 120), spacing: CtrlDesign.space("2"))],
                    alignment: .leading,
                    spacing: CtrlDesign.space("2")
                ) {
                    ForEach(metrics) { metric in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(metric.label)
                                .font(CtrlDesign.font("micro"))
                                .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
                            Text(metric.value)
                                .font(CtrlDesign.mono(12))
                                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                        }
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .accessibilityElement(children: .combine)
                    }
                }
            }
            .padding(CtrlDesign.space("3"))
            .background(CtrlDesign.color("panel-2", palette: palette, dark: dark))
            .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous))
        }
    }

    @ViewBuilder
    private func messagesSection(_ events: FocusEventsResponse?) -> some View {
        let messages = events?.messages ?? []
        VStack(alignment: .leading, spacing: CtrlDesign.space("3")) {
            Text(model.localized("focus.messages"))
                .font(CtrlDesign.font("title"))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            if messages.isEmpty {
                Text(model.localized("focus.noMessages"))
                    .font(CtrlDesign.font("small"))
                    .foregroundStyle(CtrlDesign.color("fg-dim", palette: palette, dark: dark))
            } else {
                ForEach(Array(messages.enumerated()), id: \.offset) { _, message in
                    FocusMessageRow(message: message)
                }
            }
        }
    }

    private func usageMetrics(_ usage: JSONValue?) -> [UsageMetric] {
        guard let usage else { return [] }
        var result: [UsageMetric] = []
        let integerFields = [
            "calls",
            "promptTokens",
            "completionTokens",
            "cachedTokens",
            "steps",
            "thoughtTokens",
            "totalTokens",
            "okCalls",
            "errorCalls"
        ]
        for key in integerFields {
            if let value = AppFormat.integer(usage[key]) {
                result.append(UsageMetric(id: key, label: key, value: String(value)))
            }
        }
        if let rate = usage["cacheRate"]?.numberValue {
            let percent = rate <= 1 ? rate * 100 : rate
            result.append(
                UsageMetric(id: "cacheRate", label: "cacheRate", value: String(format: "%.0f%%", percent))
            )
        }
        let durationFields = ["durationMs", "avgMs", "ttftMs"]
        for key in durationFields {
            if let value = usage[key]?.numberValue {
                result.append(
                    UsageMetric(id: key, label: key, value: AppFormat.durationMs(value))
                )
            }
        }
        return result
    }

    private func titleText(item: FocusItem, events: FocusEventsResponse?) -> String {
        let candidate = events?.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return candidate.isEmpty ? AppFormat.focusTitle(item) : candidate
    }

    private func roleText(_ item: FocusItem) -> String? {
        let name = item.roleName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !name.isEmpty {
            return name
        }
        let id = item.roleId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return id.isEmpty ? nil : id
    }
}

struct UsageMetric: Identifiable, Hashable, Sendable {
    let id: String
    let label: String
    let value: String
}

struct FocusMessageRow: View {
    let message: FocusMessage
    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        VStack(alignment: .leading, spacing: CtrlDesign.space("2")) {
            HStack(spacing: CtrlDesign.space("2")) {
                Text(AppFormat.text(message.sender))
                    .font(CtrlDesign.font("micro"))
                    .foregroundStyle(CtrlDesign.color("accent", palette: palette, dark: dark))
                if let mode = message.mode, !mode.isEmpty {
                    Text(mode)
                        .font(CtrlDesign.font("micro"))
                        .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                }
                Spacer(minLength: CtrlDesign.space("2"))
                Text(AppFormat.text(message.createdAt))
                    .font(CtrlDesign.mono(10))
                    .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
            }
            Text(AppFormat.text(message.text))
                .font(CtrlDesign.font("small"))
                .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(CtrlDesign.space("3"))
        .background(CtrlDesign.color("card-bg", palette: palette, dark: dark))
        .overlay(
            RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous)
                .stroke(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous))
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text("\(AppFormat.text(message.sender)): \(AppFormat.text(message.text))"))
    }
}
#else
struct FocusDetailPlaceholder {}
#endif

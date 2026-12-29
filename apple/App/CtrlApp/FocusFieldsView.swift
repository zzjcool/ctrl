#if canImport(SwiftUI)
import SwiftUI
import Foundation
import CtrlKit

struct FocusFieldsOverlay: View {
    let snapshot: FocusDetailSnapshot
    var fullScreen: Bool = false
    let onClose: () -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var query = ""
    @FocusState private var searchFocused: Bool

    private var language: CtrlLanguage { model.effectiveLanguage }

    var body: some View {
        GeometryReader { geo in
            let width = fullScreen ? geo.size.width : min(760, geo.size.width)
            let columns = fullScreen ? 1 : (width > 640 ? 2 : 1)
            ZStack(alignment: fullScreen ? .center : .trailing) {
                Color.black
                    .opacity(FocusDrawerMetrics.scrimOpacity(dark: dark))
                    .ignoresSafeArea()
                    .contentShape(Rectangle())
                    .onTapGesture { onClose() }
                    .accessibilityIdentifier("focus-fields-scrim")
                    .accessibilityLabel(Text(CtrlStrings.text("deck.closeAllFields", language: language)))
                    .accessibilityAddTraits(.isButton)

                panel(columns: columns, width: width, fullScreen: fullScreen)
                    .frame(width: width, height: geo.size.height, alignment: .top)
                    .background(CtrlDesign.page(palette: palette, dark: dark).ignoresSafeArea())
                    .overlay(alignment: .leading) {
                        if !fullScreen {
                            Rectangle()
                                .fill(CtrlDesign.color("line-strong", palette: palette, dark: dark))
                                .frame(width: 1)
                        }
                    }
                    .transition(reduceMotion ? .identity : (fullScreen ? .opacity : .move(edge: .trailing).combined(with: .opacity)))
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("focus-fields-panel")
            }
        }
        #if os(macOS)
        .onExitCommand {
            onClose()
        }
        #endif
        .onAppear {
            #if os(iOS)
            searchFocused = false
            #endif
        }
    }

    private func panel(columns: Int, width: CGFloat, fullScreen: Bool) -> some View {
        VStack(spacing: 0) {
            header
            searchBar
            FocusFieldsList(snapshot: snapshot, query: $query, language: language, columns: columns)
        }
        .background(CtrlDesign.page(palette: palette, dark: dark))
    }

    private var header: some View {
        HStack(spacing: 8) {
            Text(
                CtrlStrings.text("deck.allFieldsTitle", language: language)
                    .replacingOccurrences(of: "{0}", with: shortID)
            )
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
            .lineLimit(1)
            .truncationMode(.middle)
            .accessibilityIdentifier("focus-fields-title")
            Spacer(minLength: 4)
            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(CtrlStrings.text("deck.closeAllFields", language: language)))
            .accessibilityIdentifier("focus-fields-close")
            .keyboardShortcut(.cancelAction)
        }
        .padding(.horizontal, 16)
        .frame(height: 48)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                .frame(height: 1)
        }
    }

    private var searchBar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .accessibilityHidden(true)
                TextField(
                    CtrlStrings.text("deck.fieldsSearch", language: language),
                    text: $query
                )
                .textFieldStyle(.plain)
                .font(.system(size: 14))
                .foregroundStyle(CtrlDesign.color("fg", palette: palette, dark: dark))
                .focused($searchFocused)
                .accessibilityLabel(Text(CtrlStrings.text("deck.fieldsSearchLabel", language: language)))
                .accessibilityIdentifier("focus-fields-search")
                if !query.isEmpty {
                    Button {
                        query = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(CtrlDesign.color("fg-faint", palette: palette, dark: dark))
                            .frame(width: 28, height: 28)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(CtrlStrings.text("focus.clearSearch", language: language)))
                }
            }
            .focusFieldSurface(height: 36, radius: 12)

            Text(queryText)
                .font(.system(size: 12, weight: .regular, design: .monospaced))
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .accessibilityIdentifier("focus-fields-count")
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var queryText: String {
        let groups = FocusFieldsCatalog.groups(for: snapshot, language: language)
        let filtered = FocusFieldsCatalog.filtered(groups, query: query)
        let count = FocusFieldsCatalog.canonicalMatches(in: filtered)
        let total = FocusFieldsCatalog.canonicalFieldCount
        return CtrlStrings.text("deck.fieldsCount", language: language)
            .replacingOccurrences(of: "{0}", with: String(count))
            .replacingOccurrences(of: "{1}", with: String(total))
    }

    private var shortID: String {
        let value = snapshot.focusID.trimmingCharacters(in: .whitespacesAndNewlines)
        return value.count > 12 ? String(value.prefix(12)) : value
    }
}

private struct FocusFieldsList: View {
    let snapshot: FocusDetailSnapshot
    @Binding var query: String
    let language: CtrlLanguage
    let columns: Int
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        let groups = FocusFieldsCatalog.filtered(
            FocusFieldsCatalog.groups(for: snapshot, language: language),
            query: query
        )
        ScrollView {
            if groups.isEmpty {
                Text("—")
                    .font(.system(size: 14))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .frame(maxWidth: .infinity, minHeight: 120)
            } else {
                LazyVGrid(
                    columns: Array(
                        repeating: GridItem(.flexible(), spacing: 12, alignment: .top),
                        count: max(1, columns)
                    ),
                    alignment: .leading,
                    spacing: 12
                ) {
                    ForEach(groups) { group in
                        FocusFieldGroupCard(group: group, language: language)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 4)
                .padding(.bottom, 32)
            }
        }
        .ctrlScrollEdgeEffect()
    }
}

private struct FocusFieldGroupCard: View {
    let group: FocusFieldGroup
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        VStack(alignment: .leading, spacing: 8) {
            Text("\(CtrlStrings.text(group.titleKey, language: language)) · \(group.rows.count)")
                .font(.system(size: 12, weight: .semibold))
                .tracking(0.4)
                .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                .fixedSize(horizontal: false, vertical: true)
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(group.rows.enumerated()), id: \.element.id) { index, row in
                    FocusFieldRowView(row: row, language: language)
                    if index < group.rows.count - 1 {
                        Rectangle()
                            .fill(CtrlDesign.color("line", palette: palette, dark: dark))
                            .frame(height: 1)
                    }
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(shape.fill(CtrlDesign.page(palette: palette, dark: dark)))
        .overlay(shape.strokeBorder(CtrlDesign.color("line", palette: palette, dark: dark), lineWidth: 1))
        .clipShape(shape)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-fields-group-\(group.titleKey)")
    }
}

private struct FocusFieldRowView: View {
    let row: FocusFieldRow
    let language: CtrlLanguage
    @Environment(\.ctrlPalette) private var palette
    @Environment(\.ctrlDark) private var dark

    private var isMono: Bool {
        FocusFieldsCatalog.isMonospacedValue(for: row.key, value: row.value)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .center, spacing: 8) {
                Text(row.key)
                    .font(.system(size: 12, weight: .regular, design: .monospaced))
                    .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                    .lineLimit(1)
                Spacer(minLength: 4)
                Button {
                    CtrlPasteboard.copy(row.value)
                } label: {
                    Text(CtrlStrings.text("deck.fields.copy", language: language))
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(CtrlDesign.color("fg-muted", palette: palette, dark: dark))
                        .padding(.horizontal, 4)
                        .frame(minHeight: 28)
                        .frame(minWidth: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(
                    Text(
                        FocusDeckText.pick(language, zh: "复制 \(row.key)", en: "Copy \(row.key)")
                    )
                )
            }
            Text(row.value)
                .font(.system(size: 14, weight: .medium, design: isMono ? .monospaced : .default))
                .foregroundStyle(CtrlDesign.color("fg-body", palette: palette, dark: dark))
                .lineSpacing(2)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("focus-field-\(row.key)")
    }
}
#else
struct FocusFieldsPlaceholder {}
#endif

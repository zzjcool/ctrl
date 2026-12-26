import { t, onLocaleChange } from "./i18n.js"
import { markLoading, skeletonLine } from "./skeleton.js"
import { el, fill } from "./web-utils.js"

const SETTINGS_SKELETON_GROUPS = [
  { id: "model", rows: 2, advanced: 8 },
  { id: "memory", rows: 1, advanced: 1 },
  { id: "jobs", rows: 3, advanced: 10 },
  { id: "automation", rows: 0, advanced: 11 },
  { id: "observe", rows: 5, advanced: 0 },
  { id: "appearance", rows: 3, advanced: 0 },
]

const SETTINGS_SKELETON_ROWS = SETTINGS_SKELETON_GROUPS.reduce((sum, group) => sum + group.rows, 0)

let SETTINGS_LOADING_LABEL = t("settings.loading-settings")
onLocaleChange(() => { SETTINGS_LOADING_LABEL = t("settings.loading-settings") })

function byId(id) {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return null
  return document.getElementById(id)
}

function settingSkeletonRow() {
  const row = el("div", "setting-row is-skeleton")
  const line = el("div", "setting-label-line")
  const label = el("span", "setting-label")
  label.appendChild(skeletonLine("sk-40"))
  const help = el("span", "setting-help setting-more is-skeleton")
  help.appendChild(skeletonLine())
  line.append(label, help)
  const meta = el("div", "setting-meta")
  const key = el("span", "setting-key")
  key.appendChild(skeletonLine())
  const sep = el("span", "setting-meta-sep", "·")
  sep.setAttribute("aria-hidden", "true")
  const text = el("span", "setting-meta-text")
  text.appendChild(skeletonLine("sk-64"))
  meta.append(key, sep, text)
  const control = el("div", "setting-control")
  const wrap = el("div", "setting-control-wrap")
  const input = el("div", "setting-input is-skeleton")
  input.appendChild(skeletonLine("sk-40"))
  wrap.appendChild(input)
  control.appendChild(wrap)
  row.append(line, meta, control)
  return row
}

function settingSkeletonAdvanced(count) {
  const details = el("details", "settings-adv is-skeleton")
  const summary = el("summary", "settings-adv-summary")
  const text = el("span", "settings-adv-text")
  text.appendChild(skeletonLine("sk-40"))
  const chev = el("span", "settings-adv-chev")
  chev.appendChild(skeletonLine())
  summary.append(text, chev)
  details.append(summary)
  const body = el("div", "settings-adv-body")
  for (let index = 0; index < count; index += 1) body.appendChild(settingSkeletonRow())
  details.append(body)
  return details
}

function settingSkeletonGroup(spec) {
  const section = el("section", "settings-group is-skeleton")
  section.dataset.block = spec.id
  const head = el("div", "settings-group-head")
  const title = el("h3", "settings-group-title")
  const name = el("span", "settings-group-name")
  name.appendChild(skeletonLine("sk-32"))
  const count = el("span", "settings-group-count")
  count.appendChild(skeletonLine())
  title.append(name, count)
  const fold = el("button", "settings-group-fold is-skeleton")
  fold.type = "button"
  fold.disabled = true
  const foldText = el("span", "settings-group-fold-text")
  foldText.appendChild(skeletonLine())
  const chev = el("span", "settings-fold-chev")
  chev.appendChild(skeletonLine())
  fold.append(foldText, chev)
  head.append(title, fold)
  const body = el("div", "settings-group-body")
  body.id = `settings-group-${spec.id}`
  body.setAttribute("id", body.id)
  for (let index = 0; index < spec.rows; index += 1) body.appendChild(settingSkeletonRow())
  if (spec.advanced > 0) body.appendChild(settingSkeletonAdvanced(spec.advanced))
  section.append(head, body)
  return section
}

function settingsSkeletonGroups() {
  return SETTINGS_SKELETON_GROUPS.map((spec) => settingSkeletonGroup(spec))
}

function settingsSkeletonTool() {
  const button = el("button", "settings-advanced is-skeleton", t("settings.show-advanced-settings"))
  button.type = "button"
  button.disabled = true
  return button
}

function providerInputSkeleton(extraClass) {
  const input = el("div", extraClass ? `provider-input is-skeleton ${extraClass}` : "provider-input is-skeleton")
  input.appendChild(skeletonLine("sk-48"))
  return input
}

function providerField(labelWidth, control, hintWidth) {
  const field = el("div", "provider-field")
  const label = el("span", "provider-field-label")
  label.appendChild(skeletonLine(labelWidth || "sk-32"))
  field.append(label, control)
  if (hintWidth) {
    const hint = el("span", "provider-field-hint")
    hint.appendChild(skeletonLine(hintWidth))
    field.append(hint)
  }
  return field
}

function providerSwitchField(labelWidth) {
  const field = el("div", "provider-field provider-switch-field")
  const label = el("span", "provider-field-label")
  label.appendChild(skeletonLine(labelWidth || "sk-32"))
  const control = el("span", "provider-switch")
  const track = el("span", "provider-switch-track is-skeleton")
  const text = el("span", "provider-switch-text")
  text.appendChild(skeletonLine("sk-24"))
  control.append(track, text)
  field.append(label, control)
  return field
}

function providerModelsSkeleton() {
  const field = el("div", "provider-field provider-models-field")
  const labelRow = el("div", "provider-field-label-row")
  const label = el("span", "provider-field-label")
  label.appendChild(skeletonLine("sk-32"))
  const count = el("span", "provider-field-hint")
  count.appendChild(skeletonLine("sk-24"))
  labelRow.append(label, count)
  const chips = el("div", "provider-chips")
  const empty = el("span", "provider-empty-models")
  empty.appendChild(skeletonLine("sk-40"))
  chips.append(empty)
  const optionLabel = el("span", "provider-field-label")
  optionLabel.appendChild(skeletonLine("sk-40"))
  const tools = el("div", "provider-model-tools")
  const search = providerInputSkeleton("provider-model-search-input")
  const refresh = el("span", "provider-btn provider-model-refresh is-skeleton")
  refresh.appendChild(skeletonLine("sk-32"))
  tools.append(search, refresh)
  const status = el("p", "provider-model-status")
  status.appendChild(skeletonLine("sk-48"))
  const options = el("div", "provider-model-options")
  const option = el("p", "provider-model-empty")
  option.appendChild(skeletonLine("sk-64"))
  options.append(option)
  const custom = el("details", "provider-custom-model")
  const summary = el("summary", "provider-custom-summary")
  summary.appendChild(skeletonLine("sk-40"))
  custom.append(summary)
  field.append(labelRow, chips, optionLabel, tools, status, options, custom)
  return field
}

function providerEditorSkeleton() {
  const editor = el("div", "provider-editor provider-editor-skeleton")
  const form = el("div", "provider-form")
  const head = el("div", "provider-editor-head")
  const title = el("span", "provider-editor-title")
  const name = el("span", "provider-editor-name")
  name.appendChild(skeletonLine("sk-32"))
  title.append(name)
  const status = el("span", "provider-status-line")
  const dot = el("span", "provider-dot is-idle")
  const statusText = el("span", "provider-status-text")
  statusText.appendChild(skeletonLine("sk-24"))
  status.append(dot, statusText)
  head.append(title, status)
  const fields = el("div", "provider-fields")
  fields.appendChild(providerField("sk-32", providerInputSkeleton()))
  fields.appendChild(providerField("sk-24", providerInputSkeleton(), "sk-64"))
  const select = el("div", "provider-select is-skeleton")
  select.appendChild(skeletonLine("sk-40"))
  fields.appendChild(providerField("sk-24", select))
  const urlRow = el("div", "provider-input-row")
  const urlInput = providerInputSkeleton()
  const copy = el("span", "provider-btn provider-copy-btn is-skeleton")
  copy.appendChild(skeletonLine())
  urlRow.append(urlInput, copy)
  fields.appendChild(providerField("sk-40", urlRow))
  const keyRow = el("div", "provider-input-row")
  const keyInput = providerInputSkeleton()
  const keyAction = el("span", "provider-btn provider-key-toggle is-skeleton")
  keyAction.appendChild(skeletonLine())
  keyRow.append(keyInput, keyAction)
  const keyField = providerField("sk-32", keyRow)
  const keyActions = el("div", "provider-key-actions")
  const keyStatus = el("span", "provider-key-status")
  keyStatus.appendChild(skeletonLine("sk-32"))
  keyActions.appendChild(keyStatus)
  for (let index = 0; index < 3; index += 1) {
    const link = el("span", "provider-link is-skeleton")
    link.appendChild(skeletonLine("sk-24"))
    keyActions.appendChild(link)
  }
  keyField.appendChild(keyActions)
  fields.appendChild(keyField)
  fields.appendChild(providerSwitchField("sk-24"))
  fields.appendChild(providerSwitchField("sk-32"))
  fields.appendChild(providerModelsSkeleton())
  const defaultSelect = el("div", "provider-select is-skeleton")
  defaultSelect.appendChild(skeletonLine("sk-48"))
  fields.appendChild(providerField("sk-32", defaultSelect, "sk-64"))
  const textarea = el("div", "provider-textarea is-skeleton")
  textarea.appendChild(skeletonLine("sk-72"))
  fields.appendChild(providerField("sk-48", textarea))
  fields.appendChild(providerField("sk-24", providerInputSkeleton()))
  const actions = el("div", "provider-actions")
  const actionButtons = el("div", "provider-action-buttons")
  for (let index = 0; index < 3; index += 1) {
    const button = el("span", index === 1 ? "provider-btn is-primary is-skeleton" : "provider-btn is-skeleton")
    button.appendChild(skeletonLine("sk-24"))
    actionButtons.appendChild(button)
  }
  const secondary = el("div", "provider-secondary-actions")
  for (let index = 0; index < 2; index += 1) {
    const link = el("span", "provider-link is-skeleton")
    link.appendChild(skeletonLine("sk-24"))
    secondary.appendChild(link)
  }
  actions.append(actionButtons, secondary)
  form.append(head, fields, actions)
  editor.append(form)
  return editor
}

function providerSkeletonItem() {
  const item = el("div", "provider-item provider-item-skeleton is-skeleton is-open")
  const row = el("div", "provider-row")
  const top = el("span", "provider-row-top")
  const dot = el("span", "provider-dot is-idle")
  const name = el("span", "provider-row-name")
  name.appendChild(skeletonLine("sk-32"))
  const state = el("span", "provider-row-state")
  state.appendChild(skeletonLine("sk-24"))
  const chev = el("span", "icon provider-row-chev")
  chev.appendChild(skeletonLine())
  top.append(dot, name, state, chev)
  const endpoint = el("span", "provider-row-endpoint")
  endpoint.appendChild(skeletonLine("sk-64"))
  const meta = el("span", "provider-row-meta")
  meta.appendChild(skeletonLine("sk-48"))
  row.append(top, endpoint, meta)
  item.append(row, providerEditorSkeleton())
  return item
}

function providersSkeletonNodes() {
  const note = el("p", "providers-env-note is-skeleton")
  note.appendChild(skeletonLine("sk-48"))
  return [note, providerSkeletonItem()]
}

function providersSkeletonNeeded(list) {
  if (!list) return false
  if (list.querySelector(".provider-item")) return false
  const empty = list.querySelector(".providers-empty")
  if (empty) return String(empty.textContent || "").includes(t("settings.loading"))
  return list.children.length === 0
}

function fillProvidersSkeleton() {
  const list = byId("providers-list")
  if (!providersSkeletonNeeded(list)) return false
  fill(list, providersSkeletonNodes())
  list.dataset.loading = "true"
  return true
}

function fillSettingsSkeleton() {
  const tools = byId("settings-tools")
  const body = byId("settings-body")
  if (tools) fill(tools, [settingsSkeletonTool()])
  if (body) {
    fill(body, settingsSkeletonGroups())
    markLoading(body, SETTINGS_LOADING_LABEL)
  }
  fillProvidersSkeleton()
  return Boolean(tools || body)
}

export {
  SETTINGS_SKELETON_GROUPS,
  SETTINGS_SKELETON_ROWS,
  SETTINGS_LOADING_LABEL,
  fillSettingsSkeleton,
  fillProvidersSkeleton,
  settingsSkeletonGroups,
  providersSkeletonNodes,
}

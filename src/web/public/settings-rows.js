import { t, onLocaleChange } from "./i18n.js"
import { el } from "./web-utils.js"
import { iconMarkup } from "./icons.js"

const rowSignatures = new WeakMap()

let THEME_OPTIONS = [
  { value: "auto", label: t("settings.follow-system") },
  { value: "light", label: t("settings.light") },
  { value: "dark", label: t("settings.dark") },
]
onLocaleChange(() => { THEME_OPTIONS = [
  { value: "auto", label: t("settings.follow-system") },
  { value: "light", label: t("settings.light") },
  { value: "dark", label: t("settings.dark") },
] })

const PALETTE_OPTIONS = [
  { value: "candy", label: "candy" },
  { value: "terracotta", label: "terracotta" },
  { value: "forest", label: "forest" },
  { value: "dusk", label: "dusk" },
]

function settingText(value) {
  if (value === null || value === undefined) return "—"
  return String(value)
}

function settingBounds(setting) {
  const hasMin = typeof setting.min === "number"
  const hasMax = typeof setting.max === "number"
  if (hasMin && hasMax) return `${setting.min} – ${setting.max}`
  if (hasMin) return `≥ ${setting.min}`
  if (hasMax) return `≤ ${setting.max}`
  return ""
}

function settingDefaultText(setting) {
  const value = setting.fallback
  if (value === null || value === undefined) return "—"
  return String(value) === "" ? t("settings.empty") : String(value)
}

function settingRangeText(setting) {
  const bounds = settingBounds(setting)
  if (bounds === "") return ""
  return setting.unit ? `${bounds} ${setting.unit}` : bounds
}

function settingHintText(setting) {
  const range = settingRangeText(setting)
  const fallback = t("settings.default-0", [settingDefaultText(setting)])
  return range === "" ? fallback : `${range} · ${fallback}`
}

function settingStatusBadges(setting) {
  const badges = []
  if (setting.restartRequired === true) badges.push(["setting-tag is-warn", t("settings.restart-required")])
  if (setting.valueUnknown === true) badges.push(["setting-tag is-warn", t("settings.current-value-is-no-longer-available")])
  if (setting.overridden === true) badges.push(["setting-tag is-changed", t("settings.modified")])
  return badges
}

function safeId(key) {
  return String(key).replace(/[^a-zA-Z0-9_-]/g, "_")
}

function settingHelpId(key) {
  return `desc-${safeId(key)}`
}

function settingLabelId(key) {
  return `label-${safeId(key)}`
}

function settingHelpControl(setting, descId) {
  const more = el("button", "setting-help setting-more")
  more.type = "button"
  more.setAttribute("aria-label", t("settings.description-0", [setting.label]))
  more.setAttribute("aria-expanded", "false")
  more.setAttribute("aria-controls", descId)
  more.setAttribute("aria-describedby", descId)
  more.innerHTML = iconMarkup("help")
  return more
}

function settingDescEl(setting, descId) {
  const notes = String(setting.notes ?? "").trim()
  const desc = el("p", "setting-desc", notes === "" ? settingHintText(setting) : notes)
  desc.setAttribute("id", descId)
  desc.id = descId
  desc.hidden = true
  return desc
}

function settingMetaEl(setting) {
  const meta = el("div", "setting-meta")
  meta.append(el("code", "setting-key", setting.key))
  const sep = el("span", "setting-meta-sep", "·")
  sep.setAttribute("aria-hidden", "true")
  meta.append(sep, el("span", "setting-meta-text", settingHintText(setting)))
  return meta
}

function settingSelectEl(setting, draft, onChange) {
  const wrap = el("div", "setting-select-wrap")
  const select = el("select", "setting-input setting-select")
  select.id = `set-${safeId(setting.key)}`
  select.setAttribute("id", select.id)
  const options = Array.isArray(setting.options) ? setting.options.slice() : []
  if (draft !== "" && !options.includes(draft)) options.push(draft)
  for (const option of options) {
    const node = el("option")
    node.value = option
    node.textContent = option === draft && setting.valueUnknown === true ? t("settings.0-current-value-unavailable", [option]) : option
    select.append(node)
  }
  select.value = draft
  select.addEventListener("change", () => {
    onChange(select.value)
  })
  const chev = el("span", "icon setting-select-chev")
  chev.setAttribute("aria-hidden", "true")
  chev.innerHTML = iconMarkup("chevron-down")
  wrap.append(select, chev)
  return wrap
}

function settingOptionList(base, setting, draft) {
  const available = Array.isArray(setting.options) && setting.options.length > 0 ? setting.options : base.map((item) => item.value)
  const options = []
  const labels = new Map(base.map((item) => [item.value, item.label]))
  for (const value of available) options.push({ value, label: labels.get(value) || value })
  if (draft !== "" && !options.some((item) => item.value === draft)) {
    options.push({ value: draft, label: setting.valueUnknown === true ? t("settings.0-current-value-unavailable", [draft]) : draft })
  }
  return options
}

function languageOptions() {
  return [
    { value: "auto", label: t("language.auto") },
    { value: "zh-CN", label: t("language.zh-CN") },
    { value: "en-US", label: t("language.en-US") },
  ]
}

function settingRadioControl(setting, draft, kind, onChange) {
  const base = kind === "theme" ? THEME_OPTIONS : kind === "language" ? languageOptions() : PALETTE_OPTIONS
  const options = settingOptionList(base, setting, draft)
  const group = el("div", kind === "palette" ? "setting-palette-grid" : "setting-segmented")
  group.setAttribute("role", "radiogroup")
  group.setAttribute("aria-labelledby", settingLabelId(setting.key))
  for (const option of options) {
    const label = el("label", kind === "palette" ? "setting-palette-option" : "setting-segment")
    const input = el("input", "setting-radio setting-radio-input")
    input.type = "radio"
    input.name = `setting-${safeId(setting.key)}`
    input.value = option.value
    input.checked = option.value === draft
    input.setAttribute("aria-label", t("format.colon", [setting.label, option.label]))
    input.addEventListener("change", () => {
      if (input.checked !== true) return
      onChange(input.value)
    })
    label.append(input)
    if (kind === "palette") {
      const known = PALETTE_OPTIONS.some((item) => item.value === option.value)
      const swatch = el("span", `setting-palette-swatch is-${known ? option.value : "other"}`)
      swatch.setAttribute("aria-hidden", "true")
      label.append(swatch)
    }
    label.append(el("span", kind === "palette" ? "setting-palette-name" : "setting-segment-text", option.label))
    group.append(label)
  }
  return group
}

function settingControlEl(setting, draft, onChange) {
  if (setting.kind === "enum" && (setting.key === "theme" || setting.key === "palette" || setting.key === "language")) {
    const wrap = el("div", "setting-control-wrap")
    wrap.append(settingRadioControl(setting, draft, setting.key, onChange))
    return wrap
  }
  if (setting.kind === "enum" && Array.isArray(setting.options)) {
    return settingSelectEl(setting, draft, onChange)
  }
  const wrap = el("div", "setting-control-wrap")
  const input = el("input", setting.kind === "int" ? "setting-input setting-number" : "setting-input setting-text")
  input.id = `set-${safeId(setting.key)}`
  input.setAttribute("id", input.id)
  input.type = setting.kind === "int" ? "number" : "text"
  if (setting.kind === "int") {
    if (typeof setting.min === "number") {
      input.min = String(setting.min)
      input.setAttribute("min", String(setting.min))
    }
    if (typeof setting.max === "number") {
      input.max = String(setting.max)
      input.setAttribute("max", String(setting.max))
    }
  }
  input.value = draft
  input.placeholder = settingHintText(setting)
  input.addEventListener("input", () => {
    onChange(input.value)
  })
  wrap.append(input)
  if (setting.unit) wrap.append(el("span", "setting-unit", setting.unit))
  return wrap
}

function settingDraftOf(state, setting) {
  const raw = state.settingsDrafts[setting.key]
  return raw === undefined ? settingText(setting.value) : raw
}

function settingDirtyOf(state, setting) {
  return settingDraftOf(state, setting) !== settingText(setting.value)
}

function settingAtFallbackOf(state, setting) {
  return settingDraftOf(state, setting) === settingText(setting.fallback)
}

function settingRowLine(api, state, setting, descId, labelId) {
  const line = el("div", "setting-label-line")
  const label = el("button", "setting-label", setting.label)
  label.type = "button"
  label.id = labelId
  label.setAttribute("id", labelId)
  label.setAttribute("aria-expanded", "false")
  label.setAttribute("aria-controls", descId)
  label.setAttribute("aria-describedby", descId)
  const changedTag = el("span", "setting-tag is-changed", t("settings.modified"))
  changedTag.hidden = !(setting.overridden === true || settingDirtyOf(state, setting))
  line.append(label, changedTag)
  for (const badge of settingStatusBadges(setting)) {
    if (badge[0].includes("is-changed")) continue
    line.append(el("span", badge[0], badge[1]))
  }
  const more = settingHelpControl(setting, descId)
  line.append(more)
  label.addEventListener("click", () => api.onHelpToggle(setting.key))
  more.addEventListener("click", () => api.onHelpToggle(setting.key))
  return { line, label, changedTag, more }
}

function settingRowEntry(api, state, setting, desc, label, more) {
  const entry = {
    key: setting.key,
    row: null,
    sync: () => {
      const open = state.settingsNotesOpen[setting.key] === true
      desc.hidden = !open
      label.setAttribute("aria-expanded", open ? "true" : "false")
      more.setAttribute("aria-expanded", open ? "true" : "false")
    },
  }
  api.registerHelp(entry)
  return entry
}

function settingRowControl(api, state, setting, labelId, descId, onEdit) {
  const control = el("div", "setting-control")
  const save = el("button", "btn-setting-save", t("capabilities.save"))
  save.type = "button"
  const reset = el("button", "btn-setting-reset", t("settings.reset-to-default"))
  reset.type = "button"
  const error = el("p", "setting-error")
  error.hidden = true
  error.setAttribute("role", "alert")
  const feedback = el("span", "row-feedback")
  feedback.setAttribute("role", "status")
  feedback.setAttribute("aria-live", "polite")
  const actions = el("div", "setting-actions")
  actions.append(feedback, save, reset)
  const field = settingControlEl(setting, settingDraftOf(state, setting), (value) => {
    state.settingsDrafts[setting.key] = value
    api.onDraftChange(setting.key)
    onEdit()
  })
  const controlId = `set-${safeId(setting.key)}`
  if (field.id !== undefined && field.id !== "") {
    field.setAttribute("aria-labelledby", labelId)
    field.setAttribute("aria-describedby", descId)
  } else {
    for (const node of field.children) {
      if (node.tagName === "INPUT" || node.tagName === "SELECT") {
        node.setAttribute("aria-labelledby", labelId)
        node.setAttribute("aria-describedby", descId)
        node.id = node.id || controlId
      }
    }
  }
  control.append(field, error, actions)
  save.addEventListener("click", () => api.onSave(setting.key, save))
  reset.addEventListener("click", () => api.onReset(setting.key, reset))
  return { control, save, reset, error, feedback, actions }
}

function settingRowSync(api, state, setting, parts) {
  const dirty = settingDirtyOf(state, setting)
  const atFallback = settingAtFallbackOf(state, setting)
  const errorText = typeof api.errorText === "function" ? api.errorText(setting.key) : ""
  const feedbackText = typeof api.feedbackText === "function" ? api.feedbackText(setting.key) : ""
  parts.save.hidden = !dirty
  parts.reset.hidden = atFallback && !dirty
  parts.reset.classList.toggle("is-idle", dirty && atFallback)
  parts.error.textContent = errorText
  parts.error.hidden = errorText === ""
  parts.feedback.textContent = feedbackText
  parts.actions.hidden = parts.save.hidden && parts.reset.hidden && feedbackText === ""
  for (const node of parts.control.querySelectorAll("input, select, textarea")) {
    if (errorText === "") node.removeAttribute("aria-invalid")
    else node.setAttribute("aria-invalid", "true")
  }
  parts.changedTag.hidden = !(setting.overridden === true || dirty)
  parts.row.classList.toggle("is-changed", setting.overridden === true || dirty)
  parts.row.classList.toggle("is-dirty", dirty)
}

function settingRowEl(api, state, setting) {
  const row = el("div", "setting-row")
  row.dataset.key = setting.key
  row.dataset.settingKey = setting.key
  row.dataset.block = setting.block
  row.dataset.tier = setting.tier
  row.dataset.search = api.searchText(setting)
  const descId = settingHelpId(setting.key)
  const labelId = settingLabelId(setting.key)
  const lineParts = settingRowLine(api, state, setting, descId, labelId)
  const desc = settingDescEl(setting, descId)
  const entry = settingRowEntry(api, state, setting, desc, lineParts.label, lineParts.more)
  const parts = { row, desc, ...lineParts }
  const sync = () => settingRowSync(api, state, setting, parts)
  Object.assign(parts, settingRowControl(api, state, setting, labelId, descId, sync))
  row.append(parts.line, settingMetaEl(setting), desc, parts.control)
  rowSignatures.set(row, JSON.stringify(setting))
  entry.row = row
  api.registerRow(setting.key, sync)
  sync()
  entry.sync()
  return row
}

function settingRowNode(node) {
  return node !== null && node !== undefined && node.classList && node.classList.contains("setting-row") && !node.classList.contains("is-skeleton")
}

function settingRowListSync(api, state, container, items, keep) {
  const wanted = items.map((setting) => {
    const signature = JSON.stringify(setting)
    for (const child of Array.from(container.children)) {
      if (!settingRowNode(child)) continue
      if (child.dataset.key !== setting.key) continue
      if (rowSignatures.get(child) === signature) return child
      break
    }
    return settingRowEl(api, state, setting)
  })
  for (const child of Array.from(container.children)) {
    if (settingRowNode(child) && !wanted.includes(child)) child.remove()
  }
  const desired = wanted.concat(keep)
  for (let index = 0; index < desired.length; index += 1) {
    const node = desired[index]
    const current = container.children[index]
    if (current === node) continue
    if (node.parentElement === container) node.remove()
    container.insertBefore(node, current || null)
  }
}

function settingGroupEl(api, block, items, existing) {
  const state = api.state
  const section = existing && existing.classList && existing.classList.contains("settings-group") && !existing.classList.contains("is-skeleton")
    ? existing
    : el("section", "settings-group")
  const isNew = section !== existing
  let body
  if (isNew) {
    section.dataset.block = block.id
    body = el("div", "settings-group-body")
    body.id = `settings-group-${block.id}`
    body.setAttribute("id", body.id)
    const head = el("div", "settings-group-head")
    const title = el("h3", "settings-group-title")
    title.append(el("span", "settings-group-name", block.label))
    const count = el("span", "settings-group-count", String(items.length))
    count.dataset.count = "1"
    title.append(count)
    const fold = el("button", "settings-group-fold")
    fold.type = "button"
    fold.dataset.toggle = "1"
    fold.setAttribute("aria-controls", body.id)
    const foldText = el("span", "settings-group-fold-text", t("focus.collapse"))
    const chev = el("span", "icon settings-fold-chev")
    chev.setAttribute("aria-hidden", "true")
    chev.innerHTML = iconMarkup("chevron-down")
    fold.append(foldText, chev)
    fold.addEventListener("click", () => api.onFold(block.id))
    head.append(title, fold)
    section.append(head, body)
  } else {
    body = section.querySelector(".settings-group-body")
    const count = section.querySelector(".settings-group-count")
    if (count) count.textContent = String(items.length)
    const name = section.querySelector(".settings-group-name")
    if (name) name.textContent = block.label
    const foldText = section.querySelector(".settings-group-fold-text")
    if (foldText) foldText.textContent = t("focus.collapse")
  }
  const basic = items.filter((setting) => setting.tier !== "advanced")
  const advanced = items.filter((setting) => setting.tier === "advanced")
  let details = body.querySelector(".settings-adv")
  if (advanced.length > 0) {
    if (!details) {
      details = el("details", "settings-adv")
      const summary = el("summary", "settings-adv-summary")
      summary.append(el("span", "settings-adv-text", t("settings.0-advanced-settings", [advanced.length])))
      const advChev = el("span", "icon settings-adv-chev")
      advChev.setAttribute("aria-hidden", "true")
      advChev.innerHTML = iconMarkup("chevron-down")
      summary.append(advChev)
      details.append(summary)
      details.open = state.settingsAdvanced === true
      details.append(el("div", "settings-adv-body"))
    } else {
      const summaryText = details.querySelector(".settings-adv-text")
      if (summaryText) summaryText.textContent = t("settings.0-advanced-settings", [advanced.length])
    }
    const advBody = details.querySelector(".settings-adv-body")
    settingRowListSync(api, state, advBody, advanced, [])
  } else if (details) {
    details.remove()
    details = null
  }
  settingRowListSync(api, state, body, basic, details ? [details] : [])
  return section
}

export function createSettingRows(api) {
  return {
    group: (block, items, existing) => settingGroupEl(api, block, items, existing),
  }
}

import { SETTINGS_API } from "./constants.js"
import { el, retryButton, setBusy } from "./web-utils.js"
import { iconMarkup } from "./icons.js"
import { messageOf, request } from "./api.js"
import { state, els } from "./store.js"

const SETTING_BLOCKS = [
  { id: "model", label: "模型与推理" },
  { id: "memory", label: "记忆与召回" },
  { id: "jobs", label: "并发与任务" },
  { id: "automation", label: "自动调度" },
  { id: "observe", label: "观测与告警" },
  { id: "appearance", label: "外观" },
]

const SETTING_BLOCK_OTHER = { id: "other", label: "其他" }

const SETTINGS_ADVANCED_KEY = "ctrl-settings-advanced"

function readSetting(raw) {
  const setting = {
    key: String(raw && raw.key !== undefined ? raw.key : ""),
    group: String(raw && raw.group !== undefined ? raw.group : ""),
    block: String(raw && raw.block !== undefined ? raw.block : ""),
    tier: String(raw && raw.tier !== undefined ? raw.tier : "basic"),
    kind: String(raw && raw.kind !== undefined ? raw.kind : "string"),
    value: raw ? raw.value : undefined,
    fallback: raw ? raw.fallback : undefined,
    label: String(raw && raw.label !== undefined ? raw.label : ""),
    notes: String(raw && raw.notes !== undefined ? raw.notes : ""),
    overridden: Boolean(raw && raw.overridden === true),
    restartRequired: Boolean(raw && raw.restartRequired === true),
    valueUnknown: Boolean(raw && raw.valueUnknown === true),
  }
  if (raw && typeof raw.min === "number") setting.min = raw.min
  if (raw && typeof raw.max === "number") setting.max = raw.max
  if (raw && Array.isArray(raw.options)) setting.options = raw.options.map((option) => String(option))
  if (raw && typeof raw.unit === "string" && raw.unit !== "") setting.unit = raw.unit
  return setting
}

function settingOf(key) {
  return state.settings.find((setting) => setting.key === key) || null
}

function settingText(value) {
  if (value === null || value === undefined) return "—"
  return String(value)
}

function settingDraft(setting) {
  const raw = state.settingsDrafts[setting.key]
  return raw === undefined ? settingText(setting.value) : raw
}

function settingDirty(setting) {
  return settingDraft(setting) !== settingText(setting.value)
}

function settingAtFallback(setting) {
  return settingDraft(setting) === settingText(setting.fallback)
}

function settingBounds(setting) {
  const hasMin = typeof setting.min === "number"
  const hasMax = typeof setting.max === "number"
  if (hasMin && hasMax) return `${setting.min} – ${setting.max}`
  if (hasMin) return `≥ ${setting.min}`
  if (hasMax) return `≤ ${setting.max}`
  return ""
}

function settingPatch(setting, raw) {
  if (setting.kind !== "int") return raw
  if (String(raw).trim() === "") return null
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return null
  return Math.trunc(parsed)
}

function settingSearchText(setting) {
  return [setting.key, setting.label, setting.notes].join(" ").toLowerCase()
}

const settingsAppliedHooks = []

function onSettingsApplied(hook) {
  settingsAppliedHooks.push(hook)
}

function notifySettingsApplied() {
  for (const hook of settingsAppliedHooks) hook(state.settings)
}

function applySettingsPayload(data) {
  if (data && Array.isArray(data.settings)) state.settings = data.settings.map(readSetting)
  if (data && Array.isArray(data.clamped)) state.settingsClamped = data.clamped
  notifySettingsApplied()
}

function settingsClampText(clamp) {
  const setting = settingOf(clamp.key)
  const name = setting && setting.label ? setting.label : String(clamp.key)
  return `${name} 超出范围，已调整为 ${clamp.applied}`
}

let settingsErrorText = null

let settingsRetryControl = null

function settingsRetryAsk() {
  state.settingsError = ""
  renderSettings()
  void loadSettings()
}

function settingsRetryEl() {
  if (settingsRetryControl === null) settingsRetryControl = retryButton(settingsRetryAsk)
  return settingsRetryControl
}

function renderSettingsFeedback() {
  if (!els.settingsError || !els.settingsClamped) return
  if (settingsErrorText === null) settingsErrorText = el("span", "settings-error-text")
  settingsErrorText.textContent = state.settingsError
  els.settingsError.replaceChildren(settingsErrorText, settingsRetryEl())
  els.settingsError.hidden = state.settingsError === ""
  els.settingsClamped.hidden = state.settingsClamped.length === 0
  els.settingsClamped.textContent = state.settingsClamped.map(settingsClampText).join("；")
}

const SETTING_HELP_LABEL = "说明"

let settingsHelpRows = []
let settingsHelpBound = false
function settingDefaultText(setting) {
  const value = setting.fallback
  if (value === null || value === undefined) return "—"
  return String(value) === "" ? "空" : String(value)
}
function settingRangeText(setting) {
  const bounds = settingBounds(setting)
  if (bounds === "") return ""
  return setting.unit ? `${bounds} ${setting.unit}` : bounds
}
function settingHintText(setting) {
  const range = settingRangeText(setting)
  const fallback = `默认 ${settingDefaultText(setting)}`
  return range === "" ? fallback : `${range} · ${fallback}`
}
function settingStatusBadges(setting) {
  const badges = []
  if (setting.restartRequired === true) badges.push(["setting-badge is-warn", "需重启"])
  if (setting.valueUnknown === true) badges.push(["setting-badge is-warn", "当前值已不可用"])
  if (setting.overridden === true) badges.push(["setting-badge", "已改"])
  return badges
}
function settingHelpMetaEl(setting) {
  const meta = el("div", "setting-notes-meta")
  const range = settingRangeText(setting)
  if (range !== "") meta.append(el("span", "setting-bounds", range))
  meta.append(el("span", "setting-default", `${range === "" ? "" : " · "}默认 ${settingDefaultText(setting)}`))
  for (const badge of settingStatusBadges(setting)) meta.append(el("span", badge[0], badge[1]))
  return meta
}
function settingNodeContains(node, target) {
  if (!node || !target) return false
  if (typeof node.contains === "function") return node.contains(target)
  for (let current = target; current; current = current.parent ?? current.parentElement) {
    if (current === node) return true
  }
  return false
}
function settingHelpPosition(entry) {
  const wrap = entry.wrap
  if (typeof wrap.getBoundingClientRect !== "function") return
  wrap.classList.remove("is-above")
  const box = wrap.getBoundingClientRect()
  const row = wrap.parentElement
  const viewport = typeof window === "undefined" ? 0 : Number(window.innerHeight ?? 0)
  if (!row || viewport <= 0 || typeof row.getBoundingClientRect !== "function") return
  if (box.bottom > viewport - 8 && row.getBoundingClientRect().top > box.height + 8) wrap.classList.add("is-above")
}
function settingsHelpSync() {
  for (const entry of settingsHelpRows) entry.sync()
}
function settingsHelpClose() {
  for (const entry of settingsHelpRows) {
    state.settingsNotesOpen[entry.key] = false
    entry.close()
  }
  settingsHelpSync()
}
function settingsHelpDismiss(event) {
  const target = event ? event.target : null
  if (target === null || target === undefined) return settingsHelpClose()
  for (const entry of settingsHelpRows) {
    if (entry.triggers.some((node) => settingNodeContains(node, target))) return
    if (settingNodeContains(entry.wrap, target)) return
  }
  settingsHelpClose()
}
function settingsHelpKey(event) {
  if (!event || event.key !== "Escape") return
  if (typeof event.stopPropagation === "function") event.stopPropagation()
  settingsHelpClose()
}
function settingsHelpBind(body) {
  if (settingsHelpBound || !body || typeof body.addEventListener !== "function") return
  settingsHelpBound = true
  body.addEventListener("pointerdown", settingsHelpDismiss)
  body.addEventListener("keydown", settingsHelpKey)
}
function settingsHelpOpen(key) {
  for (const entry of settingsHelpRows) state.settingsNotesOpen[entry.key] = entry.key === key
  settingsHelpSync()
}
function settingHelpEl(setting, head) {
  const id = `setting-notes-${setting.key}`
  const notes = String(setting.notes ?? "").trim()
  const label = el("button", "setting-label", setting.label)
  label.type = "button"
  label.setAttribute("aria-describedby", id)
  const more = el("button", "setting-more")
  more.type = "button"
  more.setAttribute("aria-label", SETTING_HELP_LABEL)
  more.setAttribute("aria-describedby", id)
  more.innerHTML = iconMarkup("help")
  const wrap = el("div", "setting-notes-wrap")
  wrap.setAttribute("id", id)
  wrap.setAttribute("role", "tooltip")
  wrap.append(settingHelpMetaEl(setting))
  const text = el("p", "setting-notes")
  text.textContent = notes
  text.hidden = notes === ""
  wrap.append(text)
  const triggers = [label, more]
  let pressed = false
  let focused = false
  let hovered = false
  const entry = { key: setting.key, wrap, text, label, toggle: more, triggers, close: () => {}, sync: () => {} }
  const sync = () => {
    const open = state.settingsNotesOpen[setting.key] === true || hovered || focused
    wrap.hidden = !open
    for (const trigger of triggers) trigger.setAttribute("aria-expanded", open ? "true" : "false")
    if (open) settingHelpPosition(entry)
  }
  entry.sync = sync
  entry.close = () => { hovered = false; focused = false }
  const leaveHover = (event) => {
    const related = event ? event.relatedTarget : null
    if (related && (settingNodeContains(head, related) || settingNodeContains(wrap, related))) return
    hovered = false; sync()
  }
  const enterHover = (event) => {
    if (event && event.pointerType === "touch") return
    hovered = true; sync()
  }
  for (const trigger of triggers) {
    trigger.setAttribute("aria-expanded", "false")
    trigger.addEventListener("pointerdown", () => { pressed = true })
    trigger.addEventListener("focus", () => {
      if (pressed) { pressed = false; return }
      focused = true; sync()
    })
    trigger.addEventListener("blur", () => { focused = false; sync() })
    trigger.addEventListener("click", () => settingsHelpOpen(state.settingsNotesOpen[setting.key] === true ? "" : setting.key))
    trigger.addEventListener("pointerenter", enterHover)
    trigger.addEventListener("pointerleave", leaveHover)
  }
  for (const node of [head, wrap]) {
    node.addEventListener("pointerenter", enterHover)
    node.addEventListener("pointerleave", leaveHover)
  }
  settingsHelpRows.push(entry)
  sync()
  return { label, more, wrap }
}

function settingControlEl(setting, onChange) {
  const draft = settingDraft(setting)
  if (setting.kind === "enum" && Array.isArray(setting.options)) {
    const select = el("select", "setting-input setting-select")
    const options = setting.options.slice()
    if (draft !== "" && !options.includes(draft)) options.push(draft)
    for (const option of options) {
      const node = el("option")
      node.value = option
      node.textContent = option === draft && setting.valueUnknown === true ? `${option}（当前值已不可用）` : option
      select.append(node)
    }
    select.value = draft
    select.addEventListener("change", () => {
      state.settingsDrafts[setting.key] = select.value
      onChange()
    })
    return select
  }
  const input = el("input", "setting-input setting-number")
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
    state.settingsDrafts[setting.key] = input.value
    onChange()
  })
  return input
}

function settingRowEl(setting) {
  const row = el("div", "setting-row")
  row.dataset.key = setting.key
  row.dataset.block = setting.block
  row.dataset.tier = setting.tier
  row.dataset.search = settingSearchText(setting)

  const main = el("div", "setting-main")
  const head = el("div", "setting-head")
  const help = settingHelpEl(setting, head)
  head.append(help.label)
  for (const badge of settingStatusBadges(setting)) head.append(el("span", badge[0], badge[1]))
  head.append(help.more)
  main.append(head)

  const save = el("button", "btn-setting-save", "保存")
  save.type = "button"

  const control = el("div", "setting-control")
  const field = settingControlEl(setting, () => {
    syncActions()
  })
  field.setAttribute("aria-describedby", help.wrap.getAttribute("id"))
  control.append(field)
  main.append(control)
  row.append(main)

  const reset = el("button", "btn-setting-reset", "恢复默认")
  reset.type = "button"
  save.addEventListener("click", () => {
    setBusy(save, true)
    void saveSetting(setting.key).finally(() => setBusy(save, false))
  })
  reset.addEventListener("click", () => {
    setBusy(reset, true)
    void resetSetting(setting.key).finally(() => setBusy(reset, false))
  })

  const bar = el("div", "setting-bar")
  function syncActions() {
    const dirty = settingDirty(setting)
    const atFallback = settingAtFallback(setting)
    save.hidden = !dirty
    reset.hidden = atFallback && !dirty
    reset.classList.toggle("is-idle", dirty && atFallback)
    bar.hidden = save.hidden && reset.hidden
  }

  bar.append(save, reset)
  row.append(bar, help.wrap)
  syncActions()
  return row
}

let settingsAdvancedControl = null

function settingsAdvancedStored() {
  try {
    return window.localStorage.getItem(SETTINGS_ADVANCED_KEY) === "1"
  } catch {
    return false
  }
}

function settingsAdvancedSave(open) {
  try {
    if (open) window.localStorage.setItem(SETTINGS_ADVANCED_KEY, "1")
    else window.localStorage.removeItem(SETTINGS_ADVANCED_KEY)
  } catch {}
}

function settingsTierShown(tier) {
  return tier !== "advanced" || state.settingsAdvanced === true
}

const SETTINGS_FOLDS_KEY = "ctrl-settings-folds"

function settingsFoldedList() {
  const folds = state.settingsFolded
  return Array.isArray(folds) ? folds : []
}

function settingsFolded(blockId) {
  return settingsFoldedList().includes(blockId)
}

function settingsFoldsLoad() {
  try {
    const raw = window.localStorage.getItem(SETTINGS_FOLDS_KEY)
    state.settingsFolded = raw === null || raw === "" ? [] : raw.split(",")
  } catch {
    state.settingsFolded = []
  }
}

function settingsFoldsSave(folds) {
  try {
    if (folds.length === 0) window.localStorage.removeItem(SETTINGS_FOLDS_KEY)
    else window.localStorage.setItem(SETTINGS_FOLDS_KEY, folds.join(","))
  } catch {}
}

function settingsFoldToggle(blockId) {
  const folds = settingsFoldedList()
  const next = folds.includes(blockId) ? folds.filter((id) => id !== blockId) : [...folds, blockId]
  state.settingsFolded = next
  settingsFoldsSave(next)
  settingsApplyTier()
}

function settingsBlockOf(setting) {
  for (const block of SETTING_BLOCKS) {
    if (block.id === setting.block) return block
  }
  return SETTING_BLOCK_OTHER
}

function settingsAdvancedSync() {
  const button = settingsAdvancedControl
  if (button === null) return
  const open = state.settingsAdvanced === true
  button.textContent = `${settingsShownCount()} 项 · ${open ? "隐藏高级配置" : "显示高级配置"}`
  button.setAttribute("aria-pressed", open ? "true" : "false")
}

function settingsShownCount() {
  return state.settingsAdvanced === true ? state.settings.length : state.settings.filter((setting) => settingsTierShown(setting.tier)).length
}

function settingsAdvancedEl() {
  if (settingsAdvancedControl === null) {
    const button = el("button", "settings-advanced")
    button.type = "button"
    button.setAttribute("aria-controls", "settings-body")
    button.addEventListener("click", () => {
      state.settingsAdvanced = state.settingsAdvanced !== true
      settingsAdvancedSave(state.settingsAdvanced)
      settingsApplyTier()
    })
    settingsAdvancedControl = button
  }
  settingsAdvancedSync()
  return settingsAdvancedControl
}

function settingsApplyTier() {
  settingsAdvancedSync()
  const body = els.settingsBody
  if (!body) return
  const query = settingsSearchQuery.trim().toLowerCase()
  const searching = query !== ""
  let matched = 0
  for (const section of body.children) {
    if (section.dataset.block === undefined) continue
    const folded = !searching && settingsFolded(section.dataset.block)
    let allowed = 0
    for (const row of section.children) {
      const tier = row.dataset.tier
      if (tier === undefined) continue
      const hit = !searching || String(row.dataset.search ?? "").includes(query)
      const open = searching || settingsTierShown(tier)
      row.hidden = !hit || !open || folded
      if (searching ? hit : open) allowed += 1
    }
    if (searching) matched += allowed
    const title = section.children[0]
    const count = title === undefined ? undefined : [...title.children].find((node) => node.dataset.count === "1")
    if (count !== undefined) count.textContent = String(allowed)
    const toggle = title === undefined ? undefined : [...title.children].find((node) => node.dataset.toggle === "1")
    if (toggle !== undefined) {
      toggle.hidden = searching
      toggle.textContent = folded ? "展开" : "收起"
      toggle.setAttribute("aria-expanded", folded ? "false" : "true")
    }
    section.dataset.empty = allowed === 0 ? "1" : "0"
    section.hidden = allowed === 0
  }
  const empty = els.settingsSearchEmpty
  if (empty) empty.hidden = !(searching && state.settingsLoaded && state.settings.length > 0 && matched === 0)
  settingsSearchClearSync()
}

function settingsScrollAnchors() {
  const anchors = []
  let node = els.settingsBody
  while (node && node !== document.body) {
    const top = node.scrollTop
    if (typeof top === "number" && top > 0) anchors.push([node, top])
    node = node.parentElement
  }
  return anchors
}

function settingsScrollRestore(anchors) {
  for (const anchor of anchors) anchor[0].scrollTop = anchor[1]
}

const SETTING_FOCUS_ROLES = [
  ["setting-input", "control"],
  ["btn-setting-save", "save"],
  ["btn-setting-reset", "reset"],
  ["setting-label", "label"],
  ["setting-more", "help"],
]

function settingsFocusScope(node) {
  let current = node
  while (current && current !== document.body) {
    if (current === els.settingsBody) return "body"
    if (els.settingsTools && current === els.settingsTools) return "tools"
    current = current.parentElement
  }
  return ""
}

function settingsFocusKey() {
  const active = typeof document === "undefined" ? null : document.activeElement
  if (!active || typeof active.closest !== "function") return null
  const scope = settingsFocusScope(active)
  if (scope === "tools") return active.closest(".settings-advanced") ? { scope: "tools" } : null
  if (scope !== "body") return null
  if (active.closest(".settings-group-fold")) {
    const group = active.closest(".settings-group")
    return group && group.dataset.block !== undefined ? { scope: "fold", key: group.dataset.block } : null
  }
  for (const entry of SETTING_FOCUS_ROLES) {
    if (!active.closest(`.${entry[0]}`)) continue
    const row = active.closest(".setting-row")
    return row && row.dataset.key ? { scope: "row", key: row.dataset.key, role: entry[1] } : null
  }
  return null
}

function settingsFocusShown(node) {
  let current = node
  while (current && current !== els.settingsBody) {
    if (current.hidden === true) return false
    current = current.parentElement
  }
  return true
}

function settingsFocusNode(key) {
  const body = els.settingsBody
  if (!body) return null
  if (key.scope === "tools") return (els.settingsTools ?? body).querySelector(".settings-advanced")
  if (key.scope === "fold") {
    for (const group of body.querySelectorAll(".settings-group")) {
      if (group.dataset.block === key.key) return group.querySelector(".settings-group-fold")
    }
    return null
  }
  const role = SETTING_FOCUS_ROLES.find((entry) => entry[1] === key.role)
  if (!role) return null
  for (const row of body.querySelectorAll(".setting-row")) {
    if (row.dataset.key !== key.key) continue
    return row.querySelector(`.${role[0]}`)
  }
  return null
}

function settingsFocusRestore(key) {
  if (!key) return
  const node = settingsFocusNode(key)
  if (!node || !settingsFocusShown(node)) return
  node.focus()
}

const SETTING_SKELETON_GROUPS = 2

const SETTING_SKELETON_ROWS = 4

const SETTINGS_LOADING_LABEL = "正在读取设置"

function settingSkeletonRow() {
  const row = el("div", "setting-row is-skeleton")
  const main = el("div", "setting-main")
  const head = el("div", "setting-head")
  const label = el("span", "setting-label ws-setting-label")
  label.append(el("span", "skeleton-line"))
  const help = el("span", "ws-setting-help")
  help.append(el("span", "skeleton-line"))
  head.append(label, help)
  const control = el("div", "setting-control")
  const input = el("div", "setting-input")
  input.append(el("span", "skeleton-line"))
  control.append(input)
  main.append(head, control)
  const bar = el("div", "setting-bar")
  const action = el("span", "ws-setting-bar-line ws-setting-bar-action")
  action.append(el("span", "skeleton-line"))
  bar.append(action)
  row.append(main, bar)
  return row
}

function settingSkeletonGroup() {
  const section = el("section", "settings-group is-skeleton")
  const title = el("h3", "settings-group-title")
  const name = el("span", "settings-group-name ws-setting-group-name")
  name.append(el("span", "skeleton-line"))
  const count = el("span", "settings-group-count ws-setting-group-count")
  count.append(el("span", "skeleton-line"))
  const fold = el("span", "ws-setting-group-fold")
  fold.append(el("span", "skeleton-line"))
  title.append(name, count, fold)
  section.append(title)
  for (let index = 0; index < SETTING_SKELETON_ROWS; index += 1) section.append(settingSkeletonRow())
  return section
}

function settingsSkeleton() {
  const nodes = []
  for (let index = 0; index < SETTING_SKELETON_GROUPS; index += 1) nodes.push(settingSkeletonGroup())
  nodes.push(el("span", "skeleton-label", SETTINGS_LOADING_LABEL))
  return nodes
}

function renderSettings() {
  renderSettingsFeedback()
  const body = els.settingsBody
  if (!body) return
  const anchors = settingsScrollAnchors()
  const focusKey = settingsFocusKey()
  const tools = els.settingsTools ?? body
  settingsHelpRows = []
  settingsHelpBind(body)
  body.replaceChildren()
  tools.replaceChildren(settingsAdvancedEl())
  for (const block of [...SETTING_BLOCKS, SETTING_BLOCK_OTHER]) {
    const items = state.settings.filter((setting) => settingsBlockOf(setting).id === block.id)
    if (items.length === 0) continue
    const section = el("section", "settings-group")
    section.dataset.block = block.id
    const title = el("h3", "settings-group-title")
    title.append(el("span", "settings-group-name", block.label))
    const count = el("span", "settings-group-count", String(items.length))
    count.dataset.count = "1"
    title.append(count)
    const fold = el("button", "settings-group-fold")
    fold.type = "button"
    fold.dataset.toggle = "1"
    fold.addEventListener("click", () => {
      settingsFoldToggle(block.id)
    })
    title.append(fold)
    section.append(title)
    for (const setting of items) section.append(settingRowEl(setting))
    body.append(section)
  }
  if (!state.settingsLoaded && state.settingsError === "") body.append(...settingsSkeleton())
  else if (state.settingsLoaded && state.settings.length === 0) body.append(el("p", "panel-empty", "没有可调的设置。"))
  settingsApplyTier()
  settingsScrollRestore(anchors)
  settingsFocusRestore(focusKey)
}

function settingsPageOpen() {
  settingsSearchBind()
  settingsSearchReset()
  state.settingsDrafts = {}
  state.settingsError = ""
  state.settingsClamped = []
  state.settingsAdvanced = settingsAdvancedStored()
  settingsFoldsLoad()
  renderSettings()
  void loadSettings()
}

async function loadSettings() {
  try {
    applySettingsPayload(await request(SETTINGS_API))
    state.settingsLoaded = true
  } catch (error) {
    state.settingsError = `设置列表加载失败：${messageOf(error)}`
  }
  renderSettings()
}

async function saveSetting(key) {
  const setting = settingOf(key)
  if (!setting || state.settingsBusy) return
  const value = settingPatch(setting, settingDraft(setting))
  state.settingsError = ""
  state.settingsClamped = []
  if (value === null) {
    state.settingsError = "请输入数字"
    renderSettingsFeedback()
    return
  }
  state.settingsBusy = true
  renderSettingsFeedback()
  try {
    applySettingsPayload(await request(SETTINGS_API, { method: "POST", body: { values: { [key]: value } } }))
    delete state.settingsDrafts[key]
  } catch (error) {
    state.settingsError = error && error.status === 400 ? messageOf(error) : "保存失败，请重试"
    applySettingsPayload(error ? error.data : undefined)
  } finally {
    state.settingsBusy = false
  }
  renderSettings()
}

async function resetSetting(key) {
  const setting = settingOf(key)
  if (!setting || state.settingsBusy) return
  state.settingsBusy = true
  state.settingsError = ""
  state.settingsClamped = []
  renderSettingsFeedback()
  try {
    const data = await request(`${SETTINGS_API}?key=${encodeURIComponent(key)}`, { method: "DELETE" })
    const list = data && Array.isArray(data.settings) ? data.settings.map(readSetting) : []
    const replaced = new Map(list.map((item) => [item.key, item]))
    state.settings = state.settings.map((item) => replaced.get(item.key) || item)
    delete state.settingsDrafts[key]
    notifySettingsApplied()
  } catch (error) {
    state.settingsError = error && error.status === 400 ? messageOf(error) : "恢复失败，请重试"
  } finally {
    state.settingsBusy = false
  }
  renderSettings()
}

let settingsSearchQuery = ""
let settingsSearchBound = false

function settingsSearchClearSync() {
  const clear = els.settingsSearchClear
  if (clear) clear.hidden = settingsSearchQuery === ""
}

function settingsSearchSet(value) {
  settingsSearchQuery = String(value ?? "")
  const input = els.settingsSearch
  if (input && input.value !== settingsSearchQuery) input.value = settingsSearchQuery
  settingsSearchClearSync()
  settingsApplyTier()
}

function settingsSearchClear() {
  settingsSearchSet("")
  if (els.settingsSearch && typeof els.settingsSearch.focus === "function") els.settingsSearch.focus()
}

function settingsSearchReset() {
  settingsSearchQuery = ""
  const input = els.settingsSearch
  if (input) input.value = ""
  settingsSearchClearSync()
}

function settingsSearchBind() {
  if (settingsSearchBound) return
  const input = els.settingsSearch
  if (!input || typeof input.addEventListener !== "function") return
  settingsSearchBound = true
  input.addEventListener("input", () => {
    settingsSearchSet(input.value)
  })
  input.addEventListener("search", () => {
    settingsSearchSet(input.value)
  })
  const clear = els.settingsSearchClear
  if (clear && typeof clear.addEventListener === "function") {
    clear.addEventListener("click", settingsSearchClear)
  }
}

export {
  onSettingsApplied,
  settingsAdvancedStored,
  settingsFoldsLoad,
  renderSettings,
  loadSettings,
  settingsPageOpen,
}

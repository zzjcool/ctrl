import { t, applyLanguageSetting } from "./i18n.js"
import { SETTINGS_API } from "./constants.js"
import { localizeSettings, createSettingsLanguage, settingsBoundsError, settingValuePatch } from "./settings-language.js"
import { el, retryButton, setBusy } from "./web-utils.js"
import { messageOf, request } from "./api.js"
import { state, els } from "./store.js"
import { createSettingRows } from "./settings-rows.js"
import { clearLoading, markLoading } from "./skeleton.js"
import { fillProvidersSkeleton, settingsSkeletonGroups } from "./settings-skeleton.js"
const SETTING_BLOCKS = [
  { id: "model", get label() { return t("settings.model-reasoning") } },
  { id: "memory", get label() { return t("settings.memory-recall") } },
  { id: "jobs", get label() { return t("settings.concurrency-jobs") } },
  { id: "automation", get label() { return t("settings.automation") } },
  { id: "observe", get label() { return t("settings.observe-alerts") } },
  { id: "appearance", get label() { return t("settings.appearance") } },
]
const SETTING_BLOCK_OTHER = { id: "other", get label() { return t("settings.other") } }
const SETTINGS_ADVANCED_KEY = "ctrl-settings-advanced"
function byId(id) {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return null
  return document.getElementById(id)
}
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
function settingBlockOf(setting) {
  for (const block of SETTING_BLOCKS) {
    if (block.id === setting.block) return block
  }
  return SETTING_BLOCK_OTHER
}
function settingSearchText(setting) {
  const block = settingBlockOf(setting)
  const options = Array.isArray(setting.options) ? setting.options.join(" ") : ""
  return [
    setting.key,
    setting.label,
    setting.notes,
    block.label,
    settingText(setting.value),
    settingText(setting.fallback),
    options,
    setting.unit || "",
  ].join(" ").toLowerCase()
}
const settingsAppliedHooks = []
function onSettingsApplied(hook) {
  settingsAppliedHooks.push(hook)
}
function notifySettingsApplied() {
  for (const hook of settingsAppliedHooks) hook(state.settings)
}
function applySettingsPayload(data, adoptLanguage = false) {
  if (data && Array.isArray(data.settings)) {
    state.settings = data.settings.map(readSetting)
    settingsLanguage.reconcile(state.settings, adoptLanguage === true)
  }
  if (data && Array.isArray(data.clamped)) state.settingsClamped = data.clamped
  notifySettingsApplied()
}
function settingsClampText(clamp) {
  const setting = settingOf(clamp.key)
  const name = setting && setting.label ? setting.label : String(clamp.key)
  return t("settings.0-is-out-of-range-and-was-adjusted-to-1", [name, clamp.applied])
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
  els.settingsClamped.textContent = state.settingsClamped.map(settingsClampText).join(t("format.clauseSeparator"))
}
let settingsHelpEntries = []
let settingsHelpBound = false
function settingsHelpAllClose() {
  state.settingsNotesOpen = {}
  for (const entry of settingsHelpEntries) entry.sync()
}
function settingsHelpDismiss(event) {
  const target = event ? event.target : null
  if (target && typeof target.closest === "function" && target.closest(".setting-row")) return
  settingsHelpAllClose()
}

function settingsHelpKey(event) {
  if (!event || event.key !== "Escape") return
  const open = state.settingsNotesOpen && Object.values(state.settingsNotesOpen).some((value) => value === true)
  if (!open) return
  if (typeof event.stopPropagation === "function") event.stopPropagation()
  settingsHelpAllClose()
}

function settingsHelpBind(body) {
  if (settingsHelpBound || !body || typeof body.addEventListener !== "function") return
  settingsHelpBound = true
  body.addEventListener("pointerdown", settingsHelpDismiss)
  body.addEventListener("keydown", settingsHelpKey)
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("pointerdown", settingsHelpDismiss)
    document.addEventListener("keydown", settingsHelpKey)
  }
}

function settingsHelpToggle(key) {
  const open = state.settingsNotesOpen[key] === true
  state.settingsNotesOpen = {}
  if (!open) state.settingsNotesOpen[key] = true
  for (const entry of settingsHelpEntries) entry.sync()
}

let settingsRowRegistry = new Map()

const settingsRowFeedback = new Map()

const settingsRowErrors = new Map()

const settingsRowTimers = new Map()

function settingsRowTransientClear(key) {
  const timer = settingsRowTimers.get(key)
  if (timer !== undefined) clearTimeout(timer)
  settingsRowTimers.delete(key)
  settingsRowFeedback.delete(key)
  settingsRowErrors.delete(key)
}

function settingsRowTransientClearAll() {
  for (const timer of settingsRowTimers.values()) clearTimeout(timer)
  settingsRowTimers.clear()
  settingsRowFeedback.clear()
  settingsRowErrors.clear()
}

function settingsRowSync(key) {
  const sync = settingsRowRegistry.get(key)
  if (typeof sync === "function") sync()
}

function settingsRowError(key) {
  return settingsRowErrors.get(key) || ""
}

function settingsRowFeedbackText(key) {
  return settingsRowFeedback.get(key) || ""
}

function settingsFlashRow(key, text, ms) {
  const previous = settingsRowTimers.get(key)
  if (previous !== undefined) clearTimeout(previous)
  settingsRowFeedback.set(key, text)
  settingsRowSync(key)
  const timer = setTimeout(() => {
    settingsRowTimers.delete(key)
    if (settingsRowFeedback.get(key) === text) settingsRowFeedback.delete(key)
    settingsRowSync(key)
  }, ms)
  if (timer && typeof timer.unref === "function") timer.unref()
  settingsRowTimers.set(key, timer)
}

const settingsLanguage = createSettingsLanguage({
  state, request, messageOf, settingsApi: SETTINGS_API, applyLanguageSetting,
  fallbackOf: () => settingText((settingOf("language") || {}).fallback ?? "auto"),
  clearAllTransient: settingsRowTransientClearAll, flash: settingsFlashRow,
  setError: (key, text) => { if (text === "") settingsRowErrors.delete(key); else settingsRowErrors.set(key, text) },
  syncMeta: settingUpdateMeta, render: renderSettings,
  applyLanguageView: (view, mode) => {
    const current = settingOf("language")
    if (!current) return
    const next = view && typeof view === "object" && typeof view.label === "string"
      ? readSetting(view)
      : { ...current, value: view && view.value !== undefined ? view.value : current.fallback, overridden: mode !== "delete" }
    state.settings = state.settings.map((item) => item.key === "language" ? next : item)
  },
})
function settingUpdateMeta() {
  const count = byId("settings-count")
  if (count) {
    const total = state.settings.length
    count.textContent = total === 0 && !state.settingsLoaded ? t("settings.items") : t("focus.0-items", [settingsShownCount()])
  }
  const changed = byId("settings-changed-count")
  if (changed) {
    const number = state.settings.filter((setting) => setting.overridden === true || settingDirty(setting)).length
    changed.textContent = t("settings.0-changed", [number])
    changed.hidden = number === 0
  }
}

const settingsRows = createSettingRows({
  state,
  searchText: settingSearchText,
  registerHelp: (entry) => settingsHelpEntries.push(entry),
  registerRow: (key, sync) => settingsRowRegistry.set(key, sync),
  errorText: settingsRowError,
  feedbackText: settingsRowFeedbackText,
  onDraftChange: (key, value) => {
    if (key === "language") { settingsLanguage.choose(value); return }
    if (key) settingsRowTransientClear(key)
    settingUpdateMeta()
  },
  onHelpToggle: settingsHelpToggle,
  onFold: (blockId) => settingsFoldToggle(blockId),
  onSave: (key, button) => {
    if (key === "language") return
    setBusy(button, true)
    void saveSetting(key).finally(() => setBusy(button, false))
  },
  onReset: (key, button) => {
    if (key === "language") { settingsLanguage.reset(); return }
    setBusy(button, true)
    void resetSetting(key).finally(() => setBusy(button, false))
  },
})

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
  if (settingsSearchQuery.trim() !== "") return
  const folds = settingsFoldedList()
  const next = folds.includes(blockId) ? folds.filter((id) => id !== blockId) : [...folds, blockId]
  state.settingsFolded = next
  settingsFoldsSave(next)
  settingsApplyTier()
}

function settingsAdvancedSync() {
  const button = settingsAdvancedControl
  if (button === null) return
  const open = state.settingsAdvanced === true
  button.textContent = open ? t("settings.hide-advanced-settings") : t("settings.show-advanced-settings")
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

function settingsSearchHide(section, hidden, manageHidden) {
  if (!section) return
  if (hidden) section.dataset.searchSkip = "1"
  else delete section.dataset.searchSkip
  if (!manageHidden) return
  if (hidden) {
    if (section.dataset.searchHidden === undefined) section.dataset.searchHidden = section.hidden ? "was" : "shown"
    section.hidden = true
  } else if (section.dataset.searchHidden !== undefined) {
    section.hidden = section.dataset.searchHidden === "was"
    delete section.dataset.searchHidden
  }
}

function settingsApplyTier() {
  settingsAdvancedSync()
  settingUpdateMeta()
  const body = els.settingsBody
  const query = settingsSearchQuery.trim().toLowerCase()
  const searching = query !== ""
  let matched = 0
  if (body) {
    for (const section of body.querySelectorAll(".settings-group")) {
      if (section.dataset.block === undefined) continue
      if (section.classList && section.classList.contains("is-skeleton")) continue
      const rows = section.querySelectorAll(".setting-row")
      const groupBody = section.querySelector(".settings-group-body")
      const details = section.querySelector(".settings-adv")
      const count = section.querySelector(".settings-group-count")
      const fold = section.querySelector(".settings-group-fold")
      const foldText = section.querySelector(".settings-group-fold-text")
      const folded = !searching && settingsFolded(section.dataset.block)
      let hits = 0
      let advHits = 0
      for (const row of rows) {
        const hit = !searching || String(row.dataset.search ?? "").includes(query)
        row.hidden = searching && !hit
        if (searching && hit) {
          hits += 1
          if (row.dataset.tier === "advanced") advHits += 1
        }
      }
      if (searching) matched += hits
      if (groupBody) groupBody.hidden = folded
      if (details) {
        if (searching) {
          details.hidden = advHits === 0
          details.open = advHits > 0
        } else {
          details.hidden = false
          details.open = state.settingsAdvanced === true
        }
      }
      if (count) count.textContent = String(searching ? hits : rows.length)
      if (fold) {
        fold.hidden = false
        fold.setAttribute("aria-expanded", folded ? "false" : "true")
      }
      if (foldText) foldText.textContent = folded ? t("focus.expand") : t("focus.collapse")
      section.dataset.empty = searching && hits === 0 ? "1" : "0"
      section.hidden = searching && hits === 0
    }
  }
  const empty = els.settingsSearchEmpty
  if (empty) empty.hidden = !(searching && state.settingsLoaded && state.settings.length > 0 && matched === 0)
  const searchCount = byId("settings-search-count")
  if (searchCount) {
    searchCount.hidden = !searching
    searchCount.textContent = searching ? t("settings.0-matches", [matched]) : ""
  }
  settingsSearchHide(byId("settings-providers"), searching, true)
  settingsSearchHide(byId("settings-system"), searching, true)
  settingsSearchHide(byId("settings-version"), searching, false)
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
  if (active.closest(".setting-radio-input")) {
    const row = active.closest(".setting-row")
    return row && row.dataset.key ? { scope: "row", key: row.dataset.key, role: "radio", value: active.value } : null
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
    if (current.tagName === "DETAILS" && current.open !== true) return false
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
  if (key.role === "radio") {
    for (const row of body.querySelectorAll(".setting-row")) {
      if (row.dataset.key !== key.key) continue
      const radios = row.querySelectorAll(".setting-radio-input")
      return radios.find((node) => node.value === key.value) || radios[0] || null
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

function settingsInside(node, root) {
  let current = node
  while (current) {
    if (current === root) return true
    current = current.parentElement
  }
  return false
}

function settingsBodyClear(body) {
  for (const child of Array.from(body.children)) child.remove()
}

function settingsSkeletonReady(body, groups) {
  const current = body.querySelectorAll(".settings-group")
  if (current.length !== groups.length) return false
  for (let index = 0; index < groups.length; index += 1) {
    if (current[index].dataset.block !== groups[index].dataset.block) return false
    if (!current[index].classList.contains("is-skeleton")) return false
  }
  return true
}

function settingsRowsOrder(body, desired) {
  for (let index = 0; index < desired.length; index += 1) {
    const node = desired[index]
    const current = body.children[index]
    if (current === node) continue
    if (node.parentElement === body) node.remove()
    body.insertBefore(node, current || null)
  }
}

function settingsRowsCleanup(body) {
  settingsHelpEntries = settingsHelpEntries.filter((entry) => entry.row !== null && settingsInside(entry.row, body))
  const active = new Set()
  for (const row of body.querySelectorAll(".setting-row")) {
    if (row.classList.contains("is-skeleton")) continue
    active.add(row.dataset.key)
  }
  for (const key of Array.from(settingsRowRegistry.keys())) {
    if (!active.has(key)) settingsRowRegistry.delete(key)
  }
}

function settingsFocusDrop(focused, inside, body) {
  if (!inside || !focused || settingsInside(focused, body)) return
  if (typeof focused.blur === "function") focused.blur()
}

function renderSettings() {
  renderSettingsFeedback()
  const body = els.settingsBody
  if (!body) return
  localizeSettings(state.settings)
  const focusedBefore = typeof document === "undefined" ? null : document.activeElement
  const focusedInside = Boolean(focusedBefore && settingsInside(focusedBefore, body))
  const anchors = settingsScrollAnchors()
  const focusKey = settingsFocusKey()
  const tools = els.settingsTools ?? body
  settingsHelpBind(body)
  const advancedControl = settingsAdvancedEl()
  if (tools !== body && (tools.children.length !== 1 || tools.children[0] !== advancedControl)) {
    tools.replaceChildren(advancedControl)
  }
  if (!state.settingsLoaded && state.settingsError === "") {
    const groups = settingsSkeletonGroups()
    if (!settingsSkeletonReady(body, groups)) {
      settingsBodyClear(body)
      for (const group of groups) body.append(group)
    }
    markLoading(body, t("settings.loading-settings"))
    fillProvidersSkeleton()
    settingsRowsCleanup(body)
    settingsApplyTier()
    settingsScrollRestore(anchors)
    settingsFocusDrop(focusedBefore, focusedInside, body)
    settingsFocusRestore(focusKey)
    return
  }
  clearLoading(body)
  if (state.settingsLoaded && state.settings.length === 0) {
    settingsBodyClear(body)
    body.append(el("p", "panel-empty", t("settings.no-settings-to-adjust")))
    settingsRowsCleanup(body)
    settingsApplyTier()
    settingsScrollRestore(anchors)
    settingsFocusDrop(focusedBefore, focusedInside, body)
    settingsFocusRestore(focusKey)
    return
  }
  const existing = new Map()
  for (const section of body.querySelectorAll(".settings-group")) {
    if (section.dataset.block !== undefined) existing.set(section.dataset.block, section)
  }
  const desired = []
  for (const block of [...SETTING_BLOCKS, SETTING_BLOCK_OTHER]) {
    const items = state.settings.filter((setting) => settingBlockOf(setting).id === block.id)
    if (items.length === 0) continue
    const current = existing.get(block.id)
    let section
    if (current && current.classList.contains("is-skeleton")) {
      section = settingsRows.group(block, items)
      if (current.parentElement === body) {
        body.insertBefore(section, current)
        current.remove()
      } else {
        body.append(section)
      }
    } else if (current) {
      section = settingsRows.group(block, items, current)
    } else {
      section = settingsRows.group(block, items)
      body.append(section)
    }
    desired.push(section)
    existing.delete(block.id)
  }
  for (const child of Array.from(body.children)) {
    if (child.classList && child.classList.contains("settings-group") && !desired.includes(child)) child.remove()
    if (child.classList && child.classList.contains("panel-empty")) child.remove()
  }
  settingsRowsOrder(body, desired)
  settingsRowsCleanup(body)
  for (const sync of settingsRowRegistry.values()) sync()
  settingsApplyTier()
  settingsScrollRestore(anchors)
  settingsFocusDrop(focusedBefore, focusedInside, body)
  settingsFocusRestore(focusKey)
}

function settingsPageOpen() {
  settingsSearchBind()
  settingsSearchReset()
  settingsRowTransientClearAll()
  state.settingsDrafts = {}
  state.settingsError = ""
  state.settingsClamped = []
  state.settingsNotesOpen = {}
  state.settingsAdvanced = settingsAdvancedStored()
  settingsFoldsLoad()
  renderSettings()
  void loadSettings()
}

async function loadSettings() {
  try {
    applySettingsPayload(await request(SETTINGS_API), true)
    state.settingsLoaded = true
  } catch (error) {
    state.settingsError = t("settings.failed-to-load-settings-0", [messageOf(error)])
  }
  renderSettings()
}

async function saveSetting(key) {
  const setting = settingOf(key)
  if (!setting || state.settingsBusy) return
  const value = settingValuePatch(setting, settingDraft(setting))
  settingsRowTransientClear(key)
  state.settingsError = ""
  state.settingsClamped = []
  if (value === null) {
    settingsRowErrors.set(key, t("settings.enter-a-number"))
    renderSettings()
    return
  }
  const bounds = settingsBoundsError(setting, value)
  if (bounds !== "") {
    settingsRowErrors.set(key, bounds)
    renderSettings()
    return
  }
  state.settingsBusy = true
  renderSettingsFeedback()
  let saved = false
  try {
    applySettingsPayload(await request(SETTINGS_API, { method: "POST", body: { values: { [key]: value } } }))
    delete state.settingsDrafts[key]
    saved = true
  } catch (error) {
    state.settingsError = error && error.status === 400 ? messageOf(error) : t("settings.save-failed-please-try-again")
    applySettingsPayload(error ? error.data : undefined)
  } finally {
    state.settingsBusy = false
  }
  renderSettings()
  if (saved) settingsFlashRow(key, t(setting.restartRequired === true ? "settings.restart-required-saved" : "machines.saved"), setting.restartRequired === true ? 4200 : 2400)
}

async function resetSetting(key) {
  const setting = settingOf(key)
  if (!setting || state.settingsBusy) return
  settingsRowTransientClear(key)
  state.settingsBusy = true
  state.settingsError = ""
  state.settingsClamped = []
  let resetDone = false
  renderSettingsFeedback()
  try {
    const data = await request(`${SETTINGS_API}?key=${encodeURIComponent(key)}`, { method: "DELETE" })
    const list = data && Array.isArray(data.settings) ? data.settings.map(readSetting) : []
    const replaced = new Map(list.map((item) => [item.key, item]))
    state.settings = state.settings.map((item) => replaced.get(item.key) || item)
    delete state.settingsDrafts[key]
    settingsRowTransientClear(key)
    notifySettingsApplied()
    resetDone = true
  } catch (error) {
    state.settingsError = error && error.status === 400 ? messageOf(error) : t("settings.failed-to-restore-please-try-again")
  } finally {
    state.settingsBusy = false
  }
  renderSettings()
  if (resetDone) settingsFlashRow(key, t("settings.restored-to-default"), 1800)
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
  input.addEventListener("keydown", (event) => {
    if (!event || event.key !== "Escape" || settingsSearchQuery === "") return
    if (typeof event.stopPropagation === "function") event.stopPropagation()
    settingsSearchClear()
  })
  const clear = els.settingsSearchClear
  if (clear && typeof clear.addEventListener === "function") {
    clear.addEventListener("click", settingsSearchClear)
  }
  const reset = byId("settings-search-reset")
  if (reset && typeof reset.addEventListener === "function") {
    reset.addEventListener("click", settingsSearchClear)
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

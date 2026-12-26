import { t, onLocaleChange } from "./i18n.js"
import { el } from "./web-utils.js"
import { els } from "./store.js"

const OBSERVE_REFRESH_STORAGE = "ctrl-observe-refresh"
const OBSERVE_REFRESH_DEFAULT = 3
const OBSERVE_REFRESH_MIN = 1
const OBSERVE_REFRESH_MAX = 60
const OBSERVE_REFRESH_CUSTOM = "custom"
let OBSERVE_REFRESH_ERROR = t("observe.enter-a-whole-number-of-seconds-from-1-to-60")
onLocaleChange(() => { OBSERVE_REFRESH_ERROR = t("observe.enter-a-whole-number-of-seconds-from-1-to-60") })
let OBSERVE_REFRESH_PRESETS = [
  { key: "1", seconds: 1, label: t("observe.1-second") },
  { key: "3", seconds: 3, label: t("observe.3-seconds") },
  { key: "5", seconds: 5, label: t("observe.5s") },
]
onLocaleChange(() => { OBSERVE_REFRESH_PRESETS = [
  { key: "1", seconds: 1, label: t("observe.1-second") },
  { key: "3", seconds: 3, label: t("observe.3-seconds") },
  { key: "5", seconds: 5, label: t("observe.5s") },
] })
const observeRefreshState = { seconds: OBSERVE_REFRESH_DEFAULT, custom: false, error: null, controls: [], input: null, errorNode: null, customBox: null }
const observeRefreshHandlers = []

function parseObserveRefresh(raw) {
  if (raw === null || raw === undefined) return null
  const text = String(raw).trim()
  if (!/^\d+$/u.test(text)) return null
  const value = Number(text)
  if (!Number.isInteger(value) || value < OBSERVE_REFRESH_MIN || value > OBSERVE_REFRESH_MAX) return null
  return value
}

function presetOf(seconds) {
  return OBSERVE_REFRESH_PRESETS.find((preset) => preset.seconds === seconds) ?? null
}

function storageOf() {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null
  } catch {
    return null
  }
}

function storedSeconds() {
  const store = storageOf()
  if (store === null) return null
  try {
    return parseObserveRefresh(store.getItem(OBSERVE_REFRESH_STORAGE))
  } catch {
    return null
  }
}

function saveSeconds(seconds) {
  const store = storageOf()
  if (store === null) return
  try {
    store.setItem(OBSERVE_REFRESH_STORAGE, String(seconds))
  } catch {}
}

function observeRefreshSeconds() {
  return observeRefreshState.seconds
}

function observeRefreshMs() {
  return observeRefreshState.seconds * 1_000
}

function observeRefreshLabel() {
  return t("observe.every-0-s", [observeRefreshState.seconds])
}

function observeRefreshOptions() {
  return [
    ...OBSERVE_REFRESH_PRESETS.map((preset) => ({ key: preset.key, seconds: preset.seconds, label: preset.label })),
    { key: OBSERVE_REFRESH_CUSTOM, seconds: null, label: t("observe.custom") },
  ]
}

function syncObserveRefresh() {
  const state = observeRefreshState
  for (const control of state.controls) {
    const key = control.dataset.refresh
    const active = key === OBSERVE_REFRESH_CUSTOM ? state.custom : !state.custom && key === String(state.seconds)
    control.setAttribute("aria-pressed", active ? "true" : "false")
  }
  if (state.customBox) state.customBox.hidden = !state.custom
  if (state.input && state.error === null) state.input.value = String(state.seconds)
  if (state.errorNode) {
    state.errorNode.textContent = state.error ?? ""
    state.errorNode.hidden = state.error === null
  }
}

function notifyObserveRefresh() {
  for (const handler of [...observeRefreshHandlers]) {
    try {
      handler(observeRefreshState.seconds)
    } catch {}
  }
}

function onObserveRefreshChange(handler) {
  if (typeof handler !== "function") return () => false
  observeRefreshHandlers.push(handler)
  return () => {
    const index = observeRefreshHandlers.indexOf(handler)
    if (index < 0) return false
    observeRefreshHandlers.splice(index, 1)
    return true
  }
}

function applyObserveRefresh(seconds, options) {
  const parsed = parseObserveRefresh(seconds)
  if (parsed === null) return null
  const previous = observeRefreshState.seconds
  observeRefreshState.seconds = parsed
  observeRefreshState.error = null
  if (options === undefined || options === null || options.custom === undefined) observeRefreshState.custom = presetOf(parsed) === null
  else observeRefreshState.custom = options.custom === true
  if (options === undefined || options === null || options.persist !== false) saveSeconds(parsed)
  syncObserveRefresh()
  const force = options !== undefined && options !== null && options.force === true
  const silent = options !== undefined && options !== null && options.silent === true
  if ((previous !== parsed || force) && !silent) notifyObserveRefresh()
  return parsed
}

function setObserveRefreshSeconds(seconds, options) {
  return applyObserveRefresh(seconds, options)
}

function setObserveRefreshCustom(raw) {
  const parsed = parseObserveRefresh(raw)
  if (parsed === null) {
    observeRefreshState.error = OBSERVE_REFRESH_ERROR
    syncObserveRefresh()
    return null
  }
  return applyObserveRefresh(parsed, { custom: true })
}

function loadObserveRefresh(options) {
  const stored = storedSeconds()
  const seconds = stored ?? OBSERVE_REFRESH_DEFAULT
  const previous = observeRefreshState.seconds
  observeRefreshState.seconds = seconds
  observeRefreshState.custom = presetOf(seconds) === null
  observeRefreshState.error = null
  syncObserveRefresh()
  if (options !== undefined && options !== null && options.notify === true && previous !== seconds) notifyObserveRefresh()
  return seconds
}

function refreshButton(label, key, onClick) {
  const button = el("button", "observe-range-btn observe-refresh-btn", label)
  button.type = "button"
  button.dataset.refresh = key
  button.addEventListener("click", onClick)
  return button
}

function customBoxOf() {
  const box = el("span", "observe-refresh-custom")
  const input = el("input", "observe-refresh-input")
  input.setAttribute("type", "number")
  input.setAttribute("inputmode", "numeric")
  input.setAttribute("min", String(OBSERVE_REFRESH_MIN))
  input.setAttribute("max", String(OBSERVE_REFRESH_MAX))
  input.setAttribute("step", "1")
  input.setAttribute("aria-label", t("observe.custom-refresh-interval-in-seconds"))
  input.value = String(observeRefreshState.seconds)
  const applyInput = () => {
    if (setObserveRefreshCustom(input.value) === null) {
      input.setAttribute("aria-invalid", "true")
      return false
    }
    input.removeAttribute("aria-invalid")
    return true
  }
  input.addEventListener("change", applyInput)
  input.addEventListener("blur", applyInput)
  input.addEventListener("keydown", (event) => {
    if (event !== null && event !== undefined && event.key === "Enter") {
      if (typeof event.preventDefault === "function") event.preventDefault()
      applyInput()
    }
  })
  const unit = el("span", "observe-refresh-unit", t("observe.s"))
  const error = el("span", "observe-refresh-error")
  error.setAttribute("role", "alert")
  error.hidden = true
  box.append(input, unit, error)
  box.hidden = true
  observeRefreshState.input = input
  observeRefreshState.errorNode = error
  observeRefreshState.customBox = box
  return box
}

function clickCustom() {
  observeRefreshState.custom = true
  observeRefreshState.error = null
  syncObserveRefresh()
  if (observeRefreshState.input && typeof observeRefreshState.input.focus === "function") observeRefreshState.input.focus()
}

function renderObserveRefresh() {
  const host = els.observeRefresh
  if (host === null || host === undefined) return observeRefreshState.controls
  if (host.children.length === 0) {
    const label = el("span", "observe-refresh-label", t("observe.refresh"))
    const controls = OBSERVE_REFRESH_PRESETS.map((preset) =>
      refreshButton(preset.label, preset.key, () => setObserveRefreshSeconds(preset.seconds, { custom: false })),
    )
    controls.push(refreshButton(t("observe.custom"), OBSERVE_REFRESH_CUSTOM, clickCustom))
    observeRefreshState.controls = controls
    host.append(label, ...controls, customBoxOf())
  }
  if (host.getAttribute("role") === null) host.setAttribute("role", "group")
  if (host.getAttribute("aria-label") === null) host.setAttribute("aria-label", t("observe.observe-refresh-interval"))
  syncObserveRefresh()
  return observeRefreshState.controls
}

if (els.observeRefresh !== null && els.observeRefresh !== undefined) {
  loadObserveRefresh()
  renderObserveRefresh()
}

export { OBSERVE_REFRESH_STORAGE, observeRefreshSeconds, observeRefreshMs, observeRefreshLabel, observeRefreshOptions, onObserveRefreshChange, loadObserveRefresh }

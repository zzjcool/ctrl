import { t, onLocaleChange } from "./i18n.js"
import { el } from "./web-utils.js"
import { els } from "./store.js"

let OBSERVE_RANGES = [
  { key: "5m", label: t("observe.5m"), title: t("observe.last-5-minutes"), windowMs: 300_000 },
  { key: "15m", label: t("observe.15m"), title: t("observe.last-15-minutes"), windowMs: 900_000 },
  { key: "1h", label: t("observe.1-hour"), title: t("observe.last-hour"), windowMs: 3_600_000 },
  { key: "today", label: t("observe.today"), title: t("observe.today"), windowMs: 86_400_000 },
  { key: "7d", label: t("observe.7-days"), title: t("observe.last-7-days"), windowMs: 604_800_000 },
  { key: "30d", label: t("observe.30-days"), title: t("observe.last-30-days"), windowMs: 2_592_000_000 },
]
onLocaleChange(() => { OBSERVE_RANGES = [
  { key: "5m", label: t("observe.5m"), title: t("observe.last-5-minutes"), windowMs: 300_000 },
  { key: "15m", label: t("observe.15m"), title: t("observe.last-15-minutes"), windowMs: 900_000 },
  { key: "1h", label: t("observe.1-hour"), title: t("observe.last-hour"), windowMs: 3_600_000 },
  { key: "today", label: t("observe.today"), title: t("observe.today"), windowMs: 86_400_000 },
  { key: "7d", label: t("observe.7-days"), title: t("observe.last-7-days"), windowMs: 604_800_000 },
  { key: "30d", label: t("observe.30-days"), title: t("observe.last-30-days"), windowMs: 2_592_000_000 },
] })
const OBSERVE_DEFAULT_RANGE = "15m"
const observeRangeState = { key: OBSERVE_DEFAULT_RANGE, controls: [] }
let observeRangeHandler = null

function observeRangeOf(key) {
  return OBSERVE_RANGES.find((range) => range.key === key) ?? OBSERVE_RANGES.find((range) => range.key === OBSERVE_DEFAULT_RANGE)
}

function syncObserveRange() {
  const active = observeRangeOf(observeRangeState.key).key
  observeRangeState.key = active
  for (const control of observeRangeState.controls) {
    control.setAttribute("aria-pressed", control.dataset.range === active ? "true" : "false")
  }
}

function notifyObserveRange(key) {
  if (typeof observeRangeHandler === "function") observeRangeHandler(key, observeRangeOf(key))
}

function setObserveRange(key, options) {
  const range = observeRangeOf(key)
  if (range.key !== key) return observeRangeState.key
  const previous = observeRangeState.key
  observeRangeState.key = range.key
  syncObserveRange()
  const force = options !== undefined && options !== null && options.force === true
  if ((previous !== range.key || force) && (options === undefined || options === null || options.silent !== true)) {
    notifyObserveRange(range.key)
  }
  return range.key
}

function setObserveRangeHandler(handler) {
  observeRangeHandler = typeof handler === "function" ? handler : null
  return observeRangeHandler
}

function clickObserveRange(key) {
  setObserveRange(key, { force: true })
}

function rangeButton(range) {
  const button = el("button", "observe-range-btn", range.label)
  button.type = "button"
  button.title = range.title
  button.setAttribute("title", range.title)
  button.dataset.range = range.key
  button.setAttribute("aria-pressed", range.key === observeRangeState.key ? "true" : "false")
  button.addEventListener("click", () => clickObserveRange(range.key))
  return button
}

function renderObserveRange() {
  const host = els.observeRange
  if (host === null || host === undefined) return observeRangeState.controls
  if (observeRangeState.controls.length !== OBSERVE_RANGES.length || host.children.length !== OBSERVE_RANGES.length) {
    observeRangeState.controls = OBSERVE_RANGES.map(rangeButton)
    host.replaceChildren(...observeRangeState.controls)
  }
  if (host.getAttribute("role") === null) host.setAttribute("role", "group")
  if (host.getAttribute("aria-label") === null) host.setAttribute("aria-label", t("observe.observation-time-range"))
  syncObserveRange()
  return observeRangeState.controls
}

if (els.observeRange !== null && els.observeRange !== undefined) renderObserveRange()

export { OBSERVE_RANGES, OBSERVE_DEFAULT_RANGE, observeRangeState, observeRangeOf, syncObserveRange, setObserveRangeHandler, renderObserveRange }

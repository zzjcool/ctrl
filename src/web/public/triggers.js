import { t } from "./i18n.js"
import { messageOf, request, toast } from "./api.js"
import { TRIGGERS_API } from "./constants.js"
import { clearLoading, markLoading } from "./skeleton.js"
import { triggerSkeletonRows } from "./triggers-skeleton.js"
import { el, fill, retryButton, setBusy } from "./web-utils.js"
import {
  describeTriggerSchedule,
  formatInZone,
  isRecord,
  kindLabel,
  lastResultText,
  nextRunText,
  normalizeRun,
  normalizeTrigger,
  showRunResult,
  templateSummary,
  triggerActionRequest,
  triggerRunRequest,
} from "./triggers-core.js"
import { blankForm, buildPayload, configureTriggerDetail, formFromItem, openTriggerDetail as openTriggerDetailImpl, validateForm } from "./triggers-detail.js"

const triggersState = { items: [], loaded: false, loading: false, error: "" }

let wired = false

let triggersPromise = null

function byId(id) {
  return typeof document === "undefined" ? null : document.getElementById(id)
}

function triggerById(id) {
  return triggersState.items.find((item) => item.id === id) ?? null
}

function sortItems(list) {
  return list.sort((left, right) => {
    const leftMs = left.nextRunAt === null ? NaN : Date.parse(left.nextRunAt)
    const rightMs = right.nextRunAt === null ? NaN : Date.parse(right.nextRunAt)
    const a = Number.isFinite(leftMs) ? leftMs : Number.POSITIVE_INFINITY
    const b = Number.isFinite(rightMs) ? rightMs : Number.POSITIVE_INFINITY
    if (a !== b) return a - b
    if (left.name !== right.name) return left.name < right.name ? -1 : 1
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  })
}

function applyTrigger(raw) {
  const item = normalizeTrigger(raw)
  if (item.id === "") return
  const at = triggersState.items.findIndex((entry) => entry.id === item.id)
  if (at < 0) triggersState.items.push(item)
  else triggersState.items[at] = item
  sortItems(triggersState.items)
  triggersState.loaded = true
  triggersState.error = ""
  renderTriggers()
}

function removeTrigger(id) {
  triggersState.items = triggersState.items.filter((item) => item.id !== id)
  triggersState.loaded = true
  renderTriggers()
}

configureTriggerDetail({ applyTrigger, removeTrigger, triggerById })

function metaItem(label, value) {
  return el("span", "trig-meta-item", t("format.colon", [label, value]))
}

function triggerCard(item) {
  const row = el("li", "trig-row")
  row.dataset.triggerId = item.id
  const card = el("div", "trig-card")
  const main = el("button", "trig-card-main")
  main.type = "button"
  main.setAttribute("aria-label", t("triggers.edit-trigger-0", [item.name]))
  main.addEventListener("click", () => void openTriggerDetail(item.id))
  const top = el("span", "trig-card-top")
  top.append(
    el("span", "trig-name", item.name || item.id),
    el("span", "trig-kind", kindLabel(item.kind)),
    el("span", item.enabled ? "trig-state is-on" : "trig-state is-off", item.enabled ? t("providers.enabled") : t("triggers.paused")),
  )
  const schedule = el("span", "trig-schedule")
  schedule.append(el("code", "trig-expr", item.expr), el("span", "trig-schedule-text", describeTriggerSchedule(item.kind, item.expr)))
  const meta = el("span", "trig-meta")
  meta.append(metaItem(t("triggers.timezone"), `${item.timezone}${item.timezoneInherited ? t("triggers.inherited") : ""}`), metaItem(t("triggers.next"), nextRunText(item)), metaItem(t("triggers.last"), lastResultText(item)))
  main.append(top, el("span", "trig-desc", templateSummary(item.template)), schedule, meta)
  if (item.lastError) main.append(el("span", "trig-error", t("triggers.error-0", [item.lastError])))
  const actions = el("div", "trig-actions")
  const toggle = el("button", "trig-btn trig-toggle", item.enabled ? t("triggers.pause") : t("capabilities.enable"))
  toggle.type = "button"
  toggle.dataset.triggerAction = "toggle"
  toggle.setAttribute("aria-label", `${item.enabled ? t("triggers.pause") : t("capabilities.enable")} ${item.name}`)
  toggle.addEventListener("click", () => void toggleTriggerFromList(item, toggle))
  const run = el("button", "trig-btn trig-run", t("triggers.run-now"))
  run.type = "button"
  run.dataset.triggerAction = "run"
  run.setAttribute("aria-label", t("triggers.run-0-now", [item.name]))
  run.addEventListener("click", () => void runTriggerFromList(item, run))
  actions.append(toggle, run)
  card.append(main, actions)
  row.append(card)
  return row
}

function renderCount() {
  const node = byId("triggers-count")
  if (node === null) return
  node.textContent = triggersState.loaded ? t("triggers.0-triggers", [triggersState.items.length]) : "—"
}

function renderError() {
  const node = byId("triggers-error")
  if (node === null) return
  if (triggersState.error === "") {
    node.hidden = true
    node.replaceChildren()
    return
  }
  node.hidden = false
  const retry = retryButton(() => void refreshTriggers())
  node.replaceChildren(el("span", null, t("triggers.failed-to-load-trigger-list-0", [triggersState.error])), retry)
}

export function renderTriggers() {
  renderCount()
  renderError()
  const list = byId("triggers-list")
  const empty = byId("triggers-empty")
  const panel = byId("triggers-panel")
  if (list === null || empty === null) return
  if (triggersState.loading && !triggersState.loaded) {
    empty.hidden = true
    fill(list, triggerSkeletonRows())
    markLoading(panel, t("triggers.loading-triggers"))
    return
  }
  clearLoading(panel)
  if (triggersState.error !== "" && !triggersState.loaded) {
    empty.hidden = true
    fill(list, [])
    return
  }
  if (triggersState.loaded && triggersState.items.length === 0) {
    fill(list, [])
    empty.hidden = false
    return
  }
  empty.hidden = true
  fill(list, triggersState.items.map(triggerCard))
}

export function refreshTriggers() {
  if (triggersPromise !== null) return triggersPromise
  triggersState.loading = true
  triggersState.error = ""
  renderTriggers()
  const pending = request(TRIGGERS_API)
    .then((data) => {
      const source = isRecord(data) ? data : {}
      const items = Array.isArray(source.items) ? source.items.map(normalizeTrigger).filter((item) => item.id !== "") : []
      triggersState.items = sortItems(items)
      triggersState.loaded = true
      triggersState.error = ""
      return triggersState.items
    })
    .catch((error) => {
      triggersState.error = messageOf(error)
      if (!triggersState.loaded) triggersState.items = []
      return null
    })
    .finally(() => {
      triggersState.loading = false
      if (triggersPromise === pending) triggersPromise = null
      renderTriggers()
    })
  triggersPromise = pending
  return pending
}

async function toggleTriggerFromList(item, button) {
  setBusy(button, true)
  try {
    const updated = await triggerActionRequest(item, item.enabled ? "pause" : "resume")
    applyTrigger(updated)
    toast(updated.enabled ? t("triggers.trigger-enabled") : t("triggers.trigger-paused"))
  } catch (error) {
    setBusy(button, false)
    toast(t("capabilities.operation-failed-0", [messageOf(error)]))
  }
}

async function runTriggerFromList(item, button) {
  setBusy(button, true)
  const node = byId("triggers-run-result")
  try {
    const result = await triggerRunRequest(item)
    applyTrigger(result.item)
    showRunResult(node, result.outcome, result.run, "")
    toast(result.outcome === "created" ? t("triggers.focus-created") : t("triggers.test-run-skipped"))
  } catch (error) {
    setBusy(button, false)
    showRunResult(node, "", null, messageOf(error))
    toast(t("triggers.test-run-failed-0", [messageOf(error)]))
  }
}

function wireTriggers() {
  if (wired) return
  wired = true
  const refresh = byId("triggers-refresh")
  if (refresh !== null) refresh.addEventListener("click", () => void refreshTriggers())
  const create = byId("triggers-new")
  if (create !== null) create.addEventListener("click", () => void openTriggerDetail("new"))
  const emptyNew = byId("triggers-empty-new")
  if (emptyNew !== null) emptyNew.addEventListener("click", () => void openTriggerDetail("new"))
}

export function triggersPageOpen() {
  wireTriggers()
  if (!triggersState.loaded && !triggersState.loading && triggersState.error === "") {
    void refreshTriggers()
    return
  }
  renderTriggers()
}

export function openTriggerDetail(id) {
  return openTriggerDetailImpl(id)
}

export { triggersState, normalizeTrigger, normalizeRun, describeTriggerSchedule, triggerActionRequest, triggerRunRequest, formatInZone, blankForm, buildPayload, formFromItem, validateForm }

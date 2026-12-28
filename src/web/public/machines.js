import { t } from "./i18n.js"
import { messageOf, request, toast } from "./api.js"
import { MACHINES_API } from "./constants.js"
import { clearLoading, markLoading } from "./skeleton.js"
import { fillMachineSkeletonList } from "./machines-skeleton.js"
import { el, fill, retryButton } from "./web-utils.js"
import { isRemoteMachine, machineNameOf, machineStateLabel, machineStateTone, normalizeMachine } from "./machine-common.js"
import { configureMachineDetail, openMachineDetail } from "./machines-detail.js"
import { mountMachineWizard } from "./machines-wizard.js"
import { MACHINE_METRICS_POLL_MS, createRollingMetricValue, machineMetricTexts, metricBackoffMs, normalizeMachineMetrics, unavailableMachineMetrics } from "./machine-metrics.js"

const machinesState = { items: [], loaded: false, loading: false, error: "", status: "", testing: new Set(), wizard: false, metrics: new Map() }

let wired = false
let machinesPromise = null
let metricsTimer = null
let metricsRun = 0
let metricsActive = false
let activeMetricControllers = []
let metricCards = new Map()
const metricInflight = new Set()
const metricHealth = new Map()

function byId(id) {
  return typeof document === "undefined" ? null : document.getElementById(id)
}

function machineById(id) {
  return machinesState.items.find((item) => item.id === id) ?? null
}

function sortMachines(list) {
  return list.sort((left, right) => {
    if (left.id === "local") return -1
    if (right.id === "local") return 1
    if (left.name !== right.name) return left.name < right.name ? -1 : 1
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  })
}

function ensureLocal(list) {
  if (list.some((item) => item.id === "local")) return list
  return [normalizeMachine({ id: "local", name: t("focus.local-machine"), kind: "local", builtin: true, state: "online", tags: [], policy: { disabled: false, allowedRoleIds: [] } }), ...list]
}

function descriptorOf(machine) {
  if (machine.kind === "local") return t("machines.built-in-virtual-machine-current-workspace")
  const health = machine.health
  const parts = []
  if (health && health.os) parts.push(health.os)
  if (health && health.arch) parts.push(health.arch)
  if (parts.length > 0) return parts.join(" · ")
  if (machine.host) return `${machine.username}@${machine.host}:${machine.port}`
  return t("machines.ssh-machine")
}

function stateDotNode(state) {
  const dot = el("span", "machine-state-dot")
  dot.setAttribute("aria-hidden", "true")
  return dot
}

function stateChip(machine) {
  const chip = el("span", "machine-state")
  chip.dataset.state = machine.state
  chip.dataset.chip = machineStateTone(machine.state)
  chip.append(stateDotNode(machine.state), document.createTextNode(machineStateLabel(machine.state)))
  return chip
}

function metricGroup(key, labelKey, kind) {
  const group = el("span", "machine-metric")
  group.dataset.metric = key
  const value = createRollingMetricValue(kind)
  group.append(el("span", "machine-metric-label", t(labelKey)), value.node)
  return { group, value }
}

function cardAriaLabel(machine, texts) {
  const base = t("machines.view-machine-0", [machine.name])
  return `${base} · ${t("machines.cpu")} ${texts.cpu} · ${t("machines.memory")} ${texts.memDetail} · ${t("machines.net-down")} ${texts.down} · ${t("machines.net-up")} ${texts.up}`
}

function applyMetricCard(card, sample) {
  const metrics = sample ?? null
  const available = metrics !== null && metrics.available === true
  card.metricsRow.dataset.metricsState = metrics === null ? "loading" : available ? "ready" : "unavailable"
  const texts = machineMetricTexts(metrics)
  card.cpu.update(texts.cpu)
  card.mem.update(texts.mem, texts.memDetail)
  card.down.update(texts.down)
  card.up.update(texts.up)
  card.main.setAttribute("aria-label", cardAriaLabel(card.machine, texts))
}

function disconnectMetricCards() {
  for (const controller of activeMetricControllers) {
    try {
      controller.disconnect()
    } catch {}
  }
  activeMetricControllers = []
  metricCards = new Map()
}

function machineCard(machine) {
  const row = el("li", "machine-row")
  row.dataset.machineId = machine.id
  row.dataset.machineKind = machine.kind
  if (isRemoteMachine(machine)) row.dataset.machineState = machine.state
  const card = el("div", "machine-card")
  const main = el("button", "machine-card-main")
  main.type = "button"
  main.addEventListener("click", () => {
    void openMachineDetail(machine.id)
  })
  const top = el("span", "machine-card-top")
  top.append(el("span", "machine-name", machine.name), el("span", "machine-kind", machine.kind === "local" ? t("machines.local") : "SSH"), stateChip(machine))
  const desc = el("span", "machine-desc", descriptorOf(machine))
  const metricsRow = el("span", "machine-metrics")
  metricsRow.dataset.metricsFor = machine.id
  const cpu = metricGroup("cpu", "machines.cpu", "percent")
  const mem = metricGroup("mem", "machines.memory", "percent")
  const down = metricGroup("down", "machines.net-down", "rate")
  const up = metricGroup("up", "machines.net-up", "rate")
  metricsRow.append(cpu.group, mem.group, down.group, up.group)
  const meta = el("span", "machine-meta")
  if (machine.tags.length > 0) {
    const tags = el("span", "machine-tags")
    for (const tag of machine.tags) tags.append(el("span", "machine-tag", tag))
    meta.append(tags)
  }
  const roles = el("span", "machine-role-count", t("machines.0-roles", [machine.roleCount]))
  meta.append(roles)
  if (machinesState.testing.has(machine.id)) meta.append(el("span", "machine-testing", t("machines.testing")))
  main.append(top, desc, metricsRow, meta)
  card.append(main)
  row.append(card)
  const refs = { machine, main, metricsRow, cpu: cpu.value, mem: mem.value, down: down.value, up: up.value }
  activeMetricControllers.push(cpu.value, mem.value, down.value, up.value)
  metricCards.set(machine.id, refs)
  applyMetricCard(refs, machinesState.metrics.get(machine.id))
  return row
}

function machinesPanelVisible() {
  if (typeof document === "undefined") return false
  if (document.visibilityState === "hidden") return false
  if (machinesState.wizard) return false
  const panel = byId("machines-panel")
  if (panel === null || panel.hidden) return false
  if (typeof document.querySelector === "function") {
    const page = document.querySelector('[data-work-page="machines"]')
    if (page && page.hidden) return false
  }
  return true
}

function clearMetricsTimer() {
  if (metricsTimer !== null) {
    clearTimeout(metricsTimer)
    metricsTimer = null
  }
}

function stopMetrics() {
  metricsRun += 1
  metricsActive = false
  clearMetricsTimer()
}

async function fetchMachineMetric(machine, run) {
  if (metricInflight.has(machine.id)) return
  const health = metricHealth.get(machine.id)
  if (health && health.retryAt > Date.now()) return
  metricInflight.add(machine.id)
  let sample = null
  let failed = false
  try {
    const data = await request(`${MACHINES_API}/${encodeURIComponent(machine.id)}/metrics`)
    sample = normalizeMachineMetrics(data)
    failed = sample.available !== true
  } catch {
    failed = true
    sample = unavailableMachineMetrics("FETCH_FAILED")
  } finally {
    metricInflight.delete(machine.id)
  }
  if (run !== metricsRun) return
  if (!failed) {
    metricHealth.delete(machine.id)
    machinesState.metrics.set(machine.id, sample)
    const card = metricCards.get(machine.id)
    if (card) {
      delete card.metricsRow.dataset.metricsStale
      applyMetricCard(card, sample)
    }
    return
  }
  const failures = (metricHealth.get(machine.id)?.failures ?? 0) + 1
  metricHealth.set(machine.id, { failures, retryAt: Date.now() + metricBackoffMs(failures) })
  const previous = machinesState.metrics.get(machine.id)
  const card = metricCards.get(machine.id)
  if (previous && previous.available) {
    if (card) {
      card.metricsRow.dataset.metricsStale = "true"
      applyMetricCard(card, previous)
    }
    return
  }
  machinesState.metrics.set(machine.id, sample)
  if (card) applyMetricCard(card, sample)
}

function fetchAllMetrics(run) {
  const items = machinesState.items.slice()
  for (const machine of items) void fetchMachineMetric(machine, run)
  const ids = new Set(items.map((machine) => machine.id))
  for (const id of Array.from(machinesState.metrics.keys())) {
    if (!ids.has(id)) machinesState.metrics.delete(id)
  }
  for (const id of Array.from(metricHealth.keys())) {
    if (!ids.has(id)) metricHealth.delete(id)
  }
}

function tickMetrics(run) {
  metricsTimer = null
  if (run !== metricsRun) return
  if (!machinesPanelVisible()) {
    metricsActive = false
    return
  }
  fetchAllMetrics(run)
  metricsTimer = window.setTimeout(() => {
    tickMetrics(run)
  }, MACHINE_METRICS_POLL_MS)
}

function startMetrics(delay = 0) {
  if (!machinesPanelVisible() || metricsActive) return
  const run = metricsRun
  metricsActive = true
  metricsTimer = window.setTimeout(() => {
    tickMetrics(run)
  }, delay)
}

function restartMetrics(delay = 0) {
  stopMetrics()
  startMetrics(delay)
}

function syncMetricsVisibility() {
  if (machinesPanelVisible()) startMetrics(0)
  else stopMetrics()
}

function countText() {
  if (!machinesState.loaded) return "—"
  const remote = machinesState.items.filter((item) => isRemoteMachine(item)).length
  return t("machines.0-remote-1-local", [remote])
}

function renderError() {
  const node = byId("machines-error")
  if (node === null) return
  if (machinesState.error === "") {
    node.hidden = true
    node.replaceChildren()
    return
  }
  node.hidden = false
  node.replaceChildren(el("span", null, t("machines.failed-to-load-machines-0", [machinesState.error])), retryButton(() => void refreshMachines()))
}

function renderStatus() {
  const node = byId("machines-status")
  if (node === null) return
  node.hidden = machinesState.status === ""
  node.textContent = machinesState.status
}

function setWizardMode(open) {
  machinesState.wizard = open
  const panel = byId("machines-panel")
  const wizard = byId("machines-wizard")
  if (panel) panel.classList.toggle("is-wizard", open)
  if (wizard) wizard.hidden = !open
  if (open) stopMetrics()
  else startMetrics(0)
}

export function renderMachines() {
  const count = byId("machines-count")
  if (count) count.textContent = countText()
  renderError()
  renderStatus()
  const list = byId("machines-list")
  const empty = byId("machines-empty")
  const panel = byId("machines-panel")
  if (list === null) return
  if (machinesState.wizard) return
  if (machinesState.loading && !machinesState.loaded) {
    if (empty) empty.hidden = true
    disconnectMetricCards()
    fillMachineSkeletonList(list)
    markLoading(panel, t("machines.loading-machines"))
    return
  }
  clearLoading(panel)
  const items = machinesState.items
  disconnectMetricCards()
  fill(list, items.map(machineCard))
  if (empty) empty.hidden = items.some((item) => isRemoteMachine(item)) || !machinesState.loaded
}

export function refreshMachines() {
  if (machinesPromise !== null) return machinesPromise
  machinesState.loading = true
  machinesState.error = ""
  renderMachines()
  const pending = request(MACHINES_API)
    .then((data) => {
      const source = data && typeof data === "object" ? data : {}
      const rows = Array.isArray(source.machines) ? source.machines.map(normalizeMachine).filter((item) => item.id !== "") : []
      machinesState.items = sortMachines(ensureLocal(rows))
      machinesState.loaded = true
      machinesState.error = ""
      return machinesState.items
    })
    .catch((error) => {
      machinesState.error = messageOf(error)
      if (!machinesState.loaded) machinesState.items = ensureLocal([])
      return null
    })
    .finally(() => {
      machinesState.loading = false
      if (machinesPromise === pending) machinesPromise = null
      renderMachines()
      restartMetrics(0)
    })
  machinesPromise = pending
  return pending
}

function applyMachine(raw) {
  const item = normalizeMachine(raw)
  if (item.id === "") return
  const at = machinesState.items.findIndex((entry) => entry.id === item.id)
  if (at < 0) machinesState.items.push(item)
  else machinesState.items[at] = item
  sortMachines(machinesState.items)
  machinesState.loaded = true
  machinesState.error = ""
  renderMachines()
}

function removeMachine(id) {
  machinesState.items = machinesState.items.filter((item) => item.id !== id)
  machinesState.loaded = true
  renderMachines()
}

configureMachineDetail({ applyMachine, removeMachine, machineById })

function patchTestState(id, result, error) {
  const at = machinesState.items.findIndex((entry) => entry.id === id)
  if (at < 0) return
  if (result && result.machine) {
    machinesState.items[at] = normalizeMachine(result.machine)
    return
  }
  const current = machinesState.items[at]
  const nextState = result && typeof result.state === "string" ? result.state : error !== "" ? "offline" : current.state
  const health = result && result.steps && result.steps.probe && result.steps.probe.ok ? { ...current.health, ...result.steps.probe } : current.health
  machinesState.items[at] = normalizeMachine({ ...current, state: nextState, ...(health === undefined ? {} : { health }) })
}

async function testOne(machine) {
  if (machinesState.testing.has(machine.id)) return null
  machinesState.testing.add(machine.id)
  renderMachines()
  try {
    const result = await request(`${MACHINES_API}/${encodeURIComponent(machine.id)}/test`, { method: "POST" })
    patchTestState(machine.id, result, "")
    return { id: machine.id, ok: Boolean(result && result.ok), result }
  } catch (error) {
    patchTestState(machine.id, null, messageOf(error))
    return { id: machine.id, ok: false, error: messageOf(error) }
  } finally {
    machinesState.testing.delete(machine.id)
    renderMachines()
  }
}

async function testAllMachines() {
  const button = byId("machines-test-all")
  const targets = machinesState.items.filter((item) => isRemoteMachine(item))
  if (targets.length === 0) {
    machinesState.status = t("machines.no-remote-machines-to-test")
    renderMachines()
    return
  }
  if (button) button.disabled = true
  machinesState.status = t("machines.testing-all-machines")
  renderMachines()
  const results = await Promise.all(targets.map((item) => testOne(item)))
  const ok = results.filter((item) => item && item.ok).length
  const failed = results.filter((item) => item && !item.ok)
  machinesState.status = t("machines.tested-0-machines-1-passed-2", [results.length, ok, failed.length > 0 ? t("machines.0-failed", [failed.length]) : ""])
  if (button) button.disabled = false
  renderMachines()
}

function openWizard() {
  machinesState.status = ""
  machinesState.error = ""
  setWizardMode(true)
  const mounted = mountMachineWizard({
    existingMachines: machinesState.items.filter(isRemoteMachine),
    onCancel: () => {
      setWizardMode(false)
      machinesState.status = ""
      renderMachines()
    },
    onDone: (machine) => {
      setWizardMode(false)
      applyMachine(machine)
      machinesState.status = t("machines.machine-saved")
      renderMachines()
      void refreshMachines()
    },
  })
  if (!mounted) setWizardMode(false)
}

function wireMachines() {
  if (wired) return
  wired = true
  const add = byId("machines-add")
  if (add) add.addEventListener("click", () => openWizard())
  const testAll = byId("machines-test-all")
  if (testAll) testAll.addEventListener("click", () => void testAllMachines())
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", syncMetricsVisibility)
  }
  const panel = byId("machines-panel")
  if (panel !== null && typeof MutationObserver === "function") {
    new MutationObserver(syncMetricsVisibility).observe(panel, { attributes: true, attributeFilter: ["hidden"] })
  }
}

export function machinesPageOpen() {
  wireMachines()
  if (!machinesState.loaded && !machinesState.loading && machinesState.error === "") {
    void refreshMachines()
    return
  }
  renderMachines()
  startMetrics(0)
}

export { machinesState, normalizeMachine, openMachineDetail, machineNameOf }

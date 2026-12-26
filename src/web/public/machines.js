import { messageOf, request, toast } from "./api.js"
import { MACHINES_API } from "./constants.js"
import { clearLoading, markLoading } from "./skeleton.js"
import { machineSkeletonRows } from "./machines-skeleton.js"
import { el, fill, retryButton } from "./web-utils.js"
import { isRemoteMachine, machineNameOf, machineStateLabel, machineStateTone, normalizeMachine } from "./machine-common.js"
import { configureMachineDetail, openMachineDetail } from "./machines-detail.js"
import { mountMachineWizard } from "./machines-wizard.js"

const machinesState = { items: [], loaded: false, loading: false, error: "", status: "", testing: new Set(), wizard: false }

let wired = false
let machinesPromise = null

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
  return [normalizeMachine({ id: "local", name: "本机", kind: "local", builtin: true, state: "online", tags: [], roots: [], defaultRoot: "", policy: { disabled: false, allowedRoleIds: [] } }), ...list]
}

function descriptorOf(machine) {
  if (machine.kind === "local") return "内置虚拟机器 · 当前工作区"
  const health = machine.health
  const parts = []
  if (health && health.os) parts.push(health.os)
  if (health && health.arch) parts.push(health.arch)
  if (machine.defaultRoot) parts.push(machine.defaultRoot)
  if (parts.length > 0) return parts.join(" · ")
  if (machine.host) return `${machine.username}@${machine.host}:${machine.port}`
  return "SSH 机器"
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

function machineCard(machine) {
  const row = el("li", "machine-row")
  row.dataset.machineId = machine.id
  row.dataset.machineKind = machine.kind
  if (isRemoteMachine(machine)) row.dataset.machineState = machine.state
  const card = el("div", "machine-card")
  const main = el("button", "machine-card-main")
  main.type = "button"
  main.setAttribute("aria-label", `查看机器 ${machine.name}`)
  main.addEventListener("click", () => {
    void openMachineDetail(machine.id)
  })
  const top = el("span", "machine-card-top")
  top.append(el("span", "machine-name", machine.name), el("span", "machine-kind", machine.kind === "local" ? "本地" : "SSH"), stateChip(machine))
  const desc = el("span", "machine-desc", descriptorOf(machine))
  const meta = el("span", "machine-meta")
  if (machine.tags.length > 0) {
    const tags = el("span", "machine-tags")
    for (const tag of machine.tags) tags.append(el("span", "machine-tag", tag))
    meta.append(tags)
  }
  const roles = el("span", "machine-role-count", `${machine.roleCount} 个角色`)
  meta.append(roles)
  if (machinesState.testing.has(machine.id)) meta.append(el("span", "machine-testing", "测试中…"))
  main.append(top, desc, meta)
  card.append(main)
  row.append(card)
  return row
}

function countText() {
  if (!machinesState.loaded) return "—"
  const remote = machinesState.items.filter((item) => isRemoteMachine(item)).length
  return `${remote} 台远端 + 1 台本机`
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
  node.replaceChildren(el("span", null, `机器列表加载失败：${machinesState.error}`), retryButton(() => void refreshMachines()))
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
    fill(list, machineSkeletonRows())
    markLoading(panel, "正在读取机器")
    return
  }
  clearLoading(panel)
  const items = machinesState.items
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
    machinesState.status = "没有远端机器可测试"
    renderMachines()
    return
  }
  if (button) button.disabled = true
  machinesState.status = "正在测试全部机器…"
  renderMachines()
  const results = await Promise.all(targets.map((item) => testOne(item)))
  const ok = results.filter((item) => item && item.ok).length
  const failed = results.filter((item) => item && !item.ok)
  machinesState.status = `已测试 ${results.length} 台：${ok} 台通过${failed.length > 0 ? `，${failed.length} 台失败` : ""}`
  if (button) button.disabled = false
  renderMachines()
}

function openWizard() {
  machinesState.status = ""
  machinesState.error = ""
  setWizardMode(true)
  const mounted = mountMachineWizard({
    onCancel: () => {
      setWizardMode(false)
      machinesState.status = ""
      renderMachines()
    },
    onDone: (machine) => {
      setWizardMode(false)
      applyMachine(machine)
      machinesState.status = "机器已保存"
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
}

export function machinesPageOpen() {
  wireMachines()
  if (!machinesState.loaded && !machinesState.loading && machinesState.error === "") {
    void refreshMachines()
    return
  }
  renderMachines()
}

export { machinesState, normalizeMachine, openMachineDetail, machineNameOf }

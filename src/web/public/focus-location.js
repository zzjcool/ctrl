import { t } from "./i18n.js"
import { request } from "./api.js"
import { MACHINES_API } from "./constants.js"
import { isRemoteMachine, machineNameOf, normalizeMachine } from "./machine-common.js"
import { el } from "./web-utils.js"

let wired = false
let loaded = false
let pending = null
let machines = []

function byId(id) {
  return typeof document === "undefined" ? null : document.getElementById(id)
}

function renderOptions(rows) {
  const select = byId("focus-machine")
  if (select === null) return
  const current = typeof select.value === "string" && select.value !== "" ? select.value : "local"
  const local = el("option", null, t("focus.local-machine"))
  local.value = "local"
  const options = [local]
  let foundCurrent = current === "local"
  for (const machine of rows) {
    if (!isRemoteMachine(machine)) continue
    const option = el("option", null, machineNameOf(machine) || machine.name || machine.id)
    option.value = machine.id
    if (machine.id === current) foundCurrent = true
    options.push(option)
  }
  if (typeof select.replaceChildren === "function") select.replaceChildren(...options)
  else {
    while (select.firstChild && typeof select.removeChild === "function") select.removeChild(select.firstChild)
    for (const option of options) if (typeof select.appendChild === "function") select.appendChild(option)
  }
  select.value = foundCurrent ? current : "local"
}

export function loadFocusMachines(force = false) {
  if (!force && loaded) return Promise.resolve(machines)
  if (pending !== null && !force) return pending
  const task = request(MACHINES_API)
    .then((data) => {
      const source = data !== null && typeof data === "object" ? data : {}
      const rows = Array.isArray(source.machines) ? source.machines.map(normalizeMachine).filter((item) => isRemoteMachine(item)) : []
      machines = rows
      loaded = true
      renderOptions(machines)
      return machines
    })
    .catch(() => {
      loaded = true
      machines = []
      renderOptions(machines)
      return machines
    })
    .finally(() => {
      if (pending === task) pending = null
    })
  pending = task
  return task
}

export function wireFocusLocation() {
  if (wired || typeof document === "undefined") return
  wired = true
  const select = byId("focus-machine")
  if (select === null) return
  const ensure = () => {
    if (byId("focus-machine") !== select) return
    if (select.children && select.children.length === 0) renderOptions(machines)
  }
  ensure()
  select.addEventListener("focus", () => {
    void loadFocusMachines()
  })
  select.addEventListener("pointerdown", () => {
    void loadFocusMachines()
  })
  select.addEventListener("change", () => {
    const cwd = byId("focus-cwd")
    if (cwd === null) return
    cwd.setAttribute("aria-valuetext", select.value === "local" ? t("focus.local-mode-ignores-the-working-directory") : t("focus.remote-working-directory"))
  })
}

export function focusMachines() {
  return machines.slice()
}

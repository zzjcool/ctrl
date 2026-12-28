import { onLocaleChange, t } from "./i18n.js"
import { request } from "./api.js"
import { MACHINES_API, ROLES_API } from "./constants.js"
import { isRemoteMachine, machineNameOf, normalizeMachine } from "./machine-common.js"
import { el } from "./web-utils.js"

let wired = false
let loaded = false
let pending = null
let machines = []
let roles = []
let rolesLoaded = false
let rolesPending = null
let selectedRoleId = ""

function byId(id) {
  return typeof document === "undefined" ? null : document.getElementById(id)
}

function normalizeRoleRow(raw) {
  const value = raw !== null && typeof raw === "object" ? raw : {}
  const list = (key) => (Array.isArray(value[key]) ? value[key].filter((item) => typeof item === "string" && item.trim() !== "") : [])
  return {
    id: typeof value.id === "string" ? value.id : value.id === undefined || value.id === null ? "" : String(value.id),
    name: typeof value.name === "string" && value.name.trim() !== "" ? value.name.trim() : String(value.id ?? ""),
    skills: list("skills"),
    mcpServers: list("mcpServers"),
    extensions: list("extensions"),
    ...(Array.isArray(value.machines) ? { machines: list("machines") } : {}),
    machinePolicy: value.machinePolicy !== null && typeof value.machinePolicy === "object" ? value.machinePolicy : undefined,
  }
}

function selectedRole() {
  const select = byId("focus-role")
  if (select !== null && typeof select.value === "string") selectedRoleId = select.value
  return roles.find((role) => role.id === selectedRoleId) ?? undefined
}

function allowedRemoteIds(role) {
  if (role === undefined) return null
  if (Array.isArray(role.machines)) return new Set(role.machines.filter((id) => id !== "local"))
  const policy = role.machinePolicy
  const mode = policy && policy.machines && typeof policy.machines === "object" ? policy.machines.mode : "local-only"
  if (mode === "selected" && Array.isArray(policy.machines.ids)) return new Set(policy.machines.ids)
  if (mode === "tagged") {
    const tags = Array.isArray(policy.machines.tags) ? policy.machines.tags : []
    return new Set(machines.filter((machine) => (machine.tags ?? []).some((tag) => tags.includes(tag))).map((machine) => machine.id))
  }
  if (mode === "any") return new Set(machines.map((machine) => machine.id))
  return new Set()
}

function replaceOptions(select, options) {
  if (typeof select.replaceChildren === "function") select.replaceChildren(...options)
  else {
    while (select.firstChild && typeof select.removeChild === "function") select.removeChild(select.firstChild)
    for (const option of options) if (typeof select.appendChild === "function") select.appendChild(option)
  }
}

function renderRoleOptions() {
  const select = byId("focus-role")
  if (select === null) return
  const current = typeof select.value === "string" && select.value !== "" ? select.value : selectedRoleId
  const none = el("option", null, t("focus.role-none"))
  none.value = ""
  const options = [none]
  let found = current === ""
  for (const role of roles) {
    const option = el("option", null, role.name)
    option.value = role.id
    if (role.id === current) found = true
    options.push(option)
  }
  replaceOptions(select, options)
  select.value = found ? current : ""
  selectedRoleId = select.value
}

function renderOptions(rows) {
  const select = byId("focus-machine")
  if (select === null) return
  const current = typeof select.value === "string" && select.value !== "" ? select.value : "local"
  const local = el("option", null, t("focus.local-default-machine"))
  local.value = "local"
  const allowed = allowedRemoteIds(selectedRole())
  const options = [local]
  let foundCurrent = current === "local"
  for (const machine of rows) {
    if (!isRemoteMachine(machine)) continue
    if (allowed !== null && !allowed.has(machine.id)) continue
    const option = el("option", null, machineNameOf(machine) || machine.name || machine.id)
    option.value = machine.id
    if (machine.id === current) foundCurrent = true
    options.push(option)
  }
  replaceOptions(select, options)
  select.value = foundCurrent ? current : "local"
  updateCwdOptions()
}

function currentMachine() {
  const select = byId("focus-machine")
  const value = select !== null && typeof select.value === "string" ? select.value : "local"
  return machines.find((machine) => machine.id === value) ?? undefined
}

function updateCwdOptions() {
  const cwd = byId("focus-cwd")
  const list = byId("focus-cwd-options")
  const machine = currentMachine()
  const remote = machine !== undefined
  if (list !== null) {
    const options = []
    if (remote) {
      for (const root of Array.isArray(machine.roots) ? machine.roots : []) {
        const path = root && typeof root.path === "string" ? root.path.trim() : ""
        if (path === "") continue
        const option = el("option", null, root.label ? `${root.label} · ${path}` : path)
        option.value = path
        options.push(option)
      }
    }
    replaceOptions(list, options)
  }
  if (cwd !== null) {
    cwd.placeholder = remote ? t("focus.cwd-placeholder-remote") : t("focus.cwd-placeholder-local")
    cwd.setAttribute("aria-valuetext", remote ? t("focus.remote-working-directory") : t("focus.local-mode-ignores-the-working-directory"))
  }
  updateLocationNote()
}

function updateLocationNote() {
  const note = byId("focus-location-note")
  if (note === null) return
  const role = selectedRole()
  const machine = currentMachine()
  if (role !== undefined) {
    note.textContent = machine !== undefined
      ? t("focus.location-note-role-remote", [role.name])
      : t("focus.location-note-role", [role.name])
    return
  }
  note.textContent = machine !== undefined ? t("focus.location-note-unbound-remote") : t("focus.location-note-default")
}

function enabledTools(role) {
  const tools = role.machinePolicy && role.machinePolicy.tools && typeof role.machinePolicy.tools === "object"
    ? role.machinePolicy.tools
    : { read: true, grep: true, find: true, ls: true, write: false, edit: false, bash: false, codemode: true }
  const names = ["read", "grep", "find", "ls", "write", "edit", "bash", "codemode"].filter((key) => tools[key] === true)
  return names.length === 0 ? t("focus.role-tools-none") : names.join("/")
}

function updateRoleSummary() {
  const summary = byId("focus-role-summary")
  if (summary === null) return
  const role = selectedRole()
  if (role === undefined) {
    summary.hidden = true
    summary.textContent = ""
    return
  }
  summary.hidden = false
  summary.textContent = t("focus.role-summary", [role.skills.length, role.mcpServers.length, role.extensions.length, enabledTools(role)])
}

function updateLocationUi() {
  renderOptions(machines)
  updateRoleSummary()
}

async function loadMachines(force) {
  if (!force && loaded) return machines
  if (pending !== null && !force) return await pending
  const task = request(MACHINES_API)
    .then((data) => {
      const source = data !== null && typeof data === "object" ? data : {}
      machines = Array.isArray(source.machines) ? source.machines.map(normalizeMachine).filter((item) => isRemoteMachine(item)) : []
      loaded = true
      return machines
    })
    .catch(() => {
      loaded = true
      machines = []
      return machines
    })
    .finally(() => {
      if (pending === task) pending = null
    })
  pending = task
  return await task
}

async function loadRoles(force) {
  if (!force && rolesLoaded) return roles
  if (rolesPending !== null && !force) return await rolesPending
  const task = request(ROLES_API)
    .then((data) => {
      const source = data !== null && typeof data === "object" ? data : {}
      const rows = Array.isArray(source.roles) ? source.roles.map(normalizeRoleRow).filter((item) => item.id !== "") : []
      roles = rows
      rolesLoaded = true
      return roles
    })
    .catch(() => {
      rolesLoaded = true
      roles = []
      return roles
    })
    .finally(() => {
      if (rolesPending === task) rolesPending = null
    })
  rolesPending = task
  return await task
}

export function loadFocusMachines(force = false) {
  const task = Promise.all([loadMachines(force), loadRoles(force)]).then(([rows]) => {
    renderRoleOptions()
    renderOptions(rows)
    updateLocationNote()
    updateRoleSummary()
    return rows
  }).catch(() => {
    renderRoleOptions()
    renderOptions([])
    return []
  })
  return task
}

export function wireFocusLocation() {
  if (wired || typeof document === "undefined") return
  wired = true
  const select = byId("focus-machine")
  const roleSelect = byId("focus-role")
  const cwd = byId("focus-cwd")
  if (select === null) return
  const ensure = () => {
    if (byId("focus-machine") !== select) return
    if (select.children && select.children.length === 0) renderOptions(machines)
    if (roleSelect !== null && roleSelect.children && roleSelect.children.length === 0) renderRoleOptions()
  }
  ensure()
  for (const node of [select, roleSelect]) {
    if (node === null) continue
    node.addEventListener("focus", () => {
      void loadFocusMachines()
    })
    node.addEventListener("pointerdown", () => {
      void loadFocusMachines()
    })
  }
  if (roleSelect !== null) {
    roleSelect.addEventListener("change", () => {
      selectedRoleId = typeof roleSelect.value === "string" ? roleSelect.value : ""
      renderOptions(machines)
      updateRoleSummary()
    })
  }
  select.addEventListener("change", () => {
    updateCwdOptions()
  })
  if (cwd !== null) {
    cwd.addEventListener("focus", () => {
      updateCwdOptions()
    })
  }
  onLocaleChange(() => {
    renderRoleOptions()
    renderOptions(machines)
    updateRoleSummary()
  })
}

export function focusMachines() {
  return machines.slice()
}

export function focusRoles() {
  return roles.slice()
}

export { allowedRemoteIds, updateLocationNote }

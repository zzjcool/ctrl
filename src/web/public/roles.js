import { messageOf, request } from "./api.js"
import { ROLES_API } from "./constants.js"
import { skeletonLine } from "./skeleton.js"
import { el, fill, retryButton } from "./web-utils.js"

const rolesState = {
  roles: [],
  loaded: false,
  loading: false,
  error: "",
  options: null,
  optionsError: "",
}

let wired = false
let roleOpener = null
let rolesPromise = null
let optionsPromise = null

function byId(id) {
  return typeof document === "undefined" ? null : document.getElementById(id)
}

function normalizeNames(value) {
  if (!Array.isArray(value)) return []
  return value.filter((item) => typeof item === "string" && item.trim() !== "")
}

export function normalizeRole(raw) {
  const value = raw !== null && typeof raw === "object" ? raw : {}
  const text = (field) => (typeof value[field] === "string" ? value[field] : "")
  return {
    id: value.id === undefined || value.id === null ? "" : String(value.id),
    name: text("name"),
    description: text("description"),
    workdir: text("workdir"),
    systemPrompt: text("systemPrompt"),
    skills: normalizeNames(value.skills),
    mcpServers: normalizeNames(value.mcpServers),
    extensions: normalizeNames(value.extensions),
    createdAt: text("createdAt"),
    updatedAt: text("updatedAt"),
  }
}

function requestRoles(suffix, options) {
  return request(`${ROLES_API}${suffix}`, options)
}

export function normalizeOption(item) {
  if (typeof item === "string") return { name: item.trim(), description: "" }
  if (item === null || typeof item !== "object") return null
  const name = typeof item.name === "string" ? item.name.trim() : ""
  if (name === "") return null
  const option = { name, description: typeof item.description === "string" ? item.description : "" }
  if (item.id !== undefined && item.id !== null) option.id = String(item.id)
  if (typeof item.kind === "string" && item.kind !== "") option.kind = item.kind
  if (typeof item.enabled === "boolean") option.enabled = item.enabled
  if (typeof item.status === "string" && item.status !== "") option.status = item.status
  if (typeof item.source === "string" && item.source !== "") option.source = item.source
  return option
}

export function normalizeOptions(data) {
  const source = data !== null && typeof data === "object" ? data : {}
  const read = (key) =>
    Array.isArray(source[key]) ? source[key].map(normalizeOption).filter((entry) => entry !== null) : []
  const errors = Array.isArray(source.errors)
    ? source.errors.filter((entry) => typeof entry === "string" && entry.trim() !== "")
    : []
  return {
    skills: read("skills"),
    mcpServers: read("mcpServers"),
    extensions: read("extensions"),
    errors,
  }
}

export function setRoleOpener(fn) {
  roleOpener = typeof fn === "function" ? fn : null
}

function openRole(id) {
  if (typeof roleOpener === "function") roleOpener(id)
}

export function roleById(id) {
  return rolesState.roles.find((role) => role.id === id) ?? null
}

export function applyRole(raw) {
  const role = normalizeRole(raw)
  if (role.id === "") return
  const at = rolesState.roles.findIndex((entry) => entry.id === role.id)
  if (at < 0) rolesState.roles.push(role)
  else rolesState.roles[at] = role
  rolesState.roles.sort((left, right) => {
    if (left.name !== right.name) return left.name < right.name ? -1 : 1
    if (left.id !== right.id) return left.id < right.id ? -1 : 1
    return 0
  })
  rolesState.loaded = true
  rolesState.error = ""
  renderRoles()
}

export function removeRole(id) {
  rolesState.roles = rolesState.roles.filter((role) => role.id !== id)
  rolesState.loaded = true
  renderRoles()
}

export function ensureRoleOptions(force = false) {
  if (!force && rolesState.options !== null) return Promise.resolve(rolesState.options)
  if (!force && optionsPromise !== null) return optionsPromise
  rolesState.optionsError = ""
  const pending = requestRoles("/options")
    .then((data) => {
      const options = normalizeOptions(data)
      rolesState.options = options
      rolesState.optionsError = ""
      return options
    })
    .catch((error) => {
      rolesState.optionsError = messageOf(error)
      throw error
    })
    .finally(() => {
      if (optionsPromise === pending) optionsPromise = null
    })
  optionsPromise = pending
  return pending
}

export function refreshRoles() {
  if (rolesPromise !== null) return rolesPromise
  rolesState.loading = true
  rolesState.error = ""
  renderRoles()
  const pending = requestRoles("")
    .then((data) => {
      const list = data !== null && typeof data === "object" && Array.isArray(data.roles) ? data.roles.map(normalizeRole) : []
      rolesState.roles = list
      rolesState.loaded = true
      rolesState.error = ""
      return list
    })
    .catch((error) => {
      rolesState.error = messageOf(error)
      return null
    })
    .finally(() => {
      rolesState.loading = false
      if (rolesPromise === pending) rolesPromise = null
      renderRoles()
    })
  rolesPromise = pending
  return pending
}

function chipOf(label, count) {
  const chip = el("span", count > 0 ? "role-chip" : "role-chip is-zero")
  chip.append(el("span", "role-chip-key", label), el("span", "role-chip-count", String(count)))
  return chip
}

function roleCard(role) {
  const card = el("button", "role-card")
  card.type = "button"
  card.dataset.roleId = role.id
  const top = el("span", "role-card-top")
  top.append(el("span", "role-name", role.name), el("span", "role-edit", "编辑"))
  card.append(top)
  const description = role.description.trim()
  if (description !== "") card.append(el("span", "role-desc", description))
  const workdir = typeof role.workdir === "string" ? role.workdir.trim() : ""
  if (workdir !== "") card.append(el("span", "role-desc", `工作目录：${workdir}`))
  const prompt = role.systemPrompt.trim()
  card.append(el("span", prompt === "" ? "role-prompt is-empty" : "role-prompt", prompt === "" ? "未写系统提示词" : prompt))
  const chips = el("span", "role-chips")
  chips.append(
    chipOf("skills", role.skills.length),
    chipOf("MCP", role.mcpServers.length),
    chipOf("扩展", role.extensions.length),
  )
  card.append(chips)
  card.addEventListener("click", () => openRole(role.id))
  return card
}

function roleRow(role) {
  const row = el("li", "role-row")
  row.append(roleCard(role))
  return row
}

function skeletonRow(index) {
  const row = el("li", "roles-skeleton")
  const card = el("div", "role-skeleton")
  const title = skeletonLine()
  title.classList.add("role-skeleton-title")
  card.append(title, skeletonLine(), skeletonLine(), skeletonLine())
  if (index === 0) card.append(el("span", "skeleton-label", "正在读取角色"))
  row.append(card)
  return row
}

function skeletonRows() {
  return [skeletonRow(0), skeletonRow(1), skeletonRow(2)]
}

function renderCount() {
  const count = byId("roles-count")
  if (count === null) return
  count.textContent = rolesState.loaded ? `${rolesState.roles.length} 个角色` : "—"
}

function renderError() {
  const node = byId("roles-error")
  if (node === null) return
  if (rolesState.error === "") {
    node.hidden = true
    node.replaceChildren()
    return
  }
  node.hidden = false
  const retry = retryButton(() => void refreshRoles())
  node.replaceChildren(el("span", null, `角色列表加载失败：${rolesState.error}`), retry)
}

export function renderRoles() {
  renderCount()
  renderError()
  const list = byId("roles-list")
  const empty = byId("roles-empty")
  if (list === null || empty === null) return
  if (rolesState.loading && !rolesState.loaded) {
    empty.hidden = true
    fill(list, skeletonRows())
    return
  }
  if (rolesState.error !== "" && !rolesState.loaded) {
    empty.hidden = true
    fill(list, [])
    return
  }
  if (rolesState.loaded && rolesState.roles.length === 0) {
    fill(list, [])
    empty.hidden = false
    return
  }
  empty.hidden = true
  fill(list, rolesState.roles.map(roleRow))
}

function wireRoles() {
  if (wired) return
  wired = true
  const create = byId("roles-new")
  if (create !== null) create.addEventListener("click", () => openRole("new"))
}

export function rolesPageOpen() {
  wireRoles()
  if (!rolesState.loaded && !rolesState.loading && rolesState.error === "") {
    void refreshRoles()
    return
  }
  renderRoles()
}

export { rolesState }

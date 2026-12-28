import { t } from "./i18n.js"
import { messageOf, request, toast } from "./api.js"
import { ROLES_API, ROLE_TEMPLATES_API } from "./constants.js"
import { clearLoading, markLoading } from "./skeleton.js"
import { roleSkeletonRows } from "./roles-skeleton.js"
import { el, fill, retryButton } from "./web-utils.js"
import { normalizePolicy, payloadPolicy, effectSummary } from "./roles-policy.js"

const rolesState = {
  roles: [],
  loaded: false,
  loading: false,
  error: "",
  options: null,
  optionsError: "",
  templates: null,
  templatesOpen: false,
  templatesLoading: false,
  templatesError: "",
  templateBusy: "",
}

let wired = false
let roleOpener = null
let rolesPromise = null
let optionsPromise = null
let templatesPromise = null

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
    ...(Array.isArray(value.machines) ? { machines: normalizeNames(value.machines) } : {}),
    machinePolicy: normalizePolicy(value.machinePolicy),
    legacyPolicy: value.machinePolicy === undefined || value.machinePolicy === null,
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
  top.append(el("span", "role-name", role.name), el("span", "role-edit", t("machines.edit")))
  card.append(top)
  const description = role.description.trim()
  if (description !== "") card.append(el("span", "role-desc", description))
  const workdir = typeof role.workdir === "string" ? role.workdir.trim() : ""
  if (workdir !== "") card.append(el("span", "role-desc", t("roles.working-directory-0", [workdir])))
  const prompt = role.systemPrompt.trim()
  card.append(el("span", prompt === "" ? "role-prompt is-empty" : "role-prompt", prompt === "" ? t("roles.no-system-prompt") : prompt))
  const chips = el("span", "role-chips")
  chips.append(
    chipOf("skills", role.skills.length),
    chipOf("MCP", role.mcpServers.length),
    chipOf(t("capabilities.extension"), role.extensions.length),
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

function renderCount() {
  const count = byId("roles-count")
  if (count === null) return
  count.textContent = rolesState.loaded ? t("machines.0-roles", [rolesState.roles.length]) : "—"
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
  node.replaceChildren(el("span", null, t("roles.failed-to-load-roles-0", [rolesState.error])), retry)
}

export function renderRoles() {
  renderCount()
  renderError()
  const list = byId("roles-list")
  const empty = byId("roles-empty")
  const panel = byId("roles-panel")
  if (list === null || empty === null) return
  if (rolesState.loading && !rolesState.loaded) {
    empty.hidden = true
    fill(list, roleSkeletonRows())
    markLoading(panel, t("roles.loading-roles"))
    return
  }
  clearLoading(panel)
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

function normalizeTemplate(raw) {
  const value = raw !== null && typeof raw === "object" ? raw : {}
  const text = (field) => (typeof value[field] === "string" ? value[field] : "")
  return {
    id: value.id === undefined || value.id === null ? "" : String(value.id),
    name: text("name"),
    description: text("description"),
    systemPrompt: text("systemPrompt"),
    workdir: text("workdir"),
    machinePolicy: normalizePolicy(value.machinePolicy),
    builtinPreset: value.builtinPreset === true,
  }
}

function templateCard(template) {
  const card = el("button", "role-template")
  card.type = "button"
  card.dataset.templateId = template.id
  card.setAttribute("aria-label", t("roles.new-from-template-0", [template.name]))
  card.disabled = rolesState.templateBusy !== ""
  const top = el("span", "role-template-top")
  top.append(el("span", "role-template-name", template.name), el("span", "role-template-badge", t("roles.template")))
  card.append(top)
  if (template.description !== "") card.append(el("span", "role-template-desc", template.description))
  card.append(el("span", "role-template-summary", effectSummary(template.machinePolicy, [])))
  card.addEventListener("click", () => void createRoleFromTemplate(template))
  return card
}

function renderTemplates() {
  const host = byId("roles-templates")
  if (host === null) return
  if (!rolesState.templatesOpen) {
    host.hidden = true
    host.replaceChildren()
    return
  }
  host.hidden = false
  if (rolesState.templatesLoading && rolesState.templates === null) {
    host.replaceChildren(el("p", "role-template-note", t("roles.loading-role-templates")))
    return
  }
  if (rolesState.templatesError !== "") {
    const fail = el("p", "panel-note is-fail role-template-error")
    fail.setAttribute("role", "alert")
    fail.append(el("span", null, t("roles.failed-to-load-templates-0", [rolesState.templatesError])), retryButton(() => void loadTemplates(true)))
    host.replaceChildren(fail)
    return
  }
  const templates = Array.isArray(rolesState.templates) ? rolesState.templates : []
  if (templates.length === 0) {
    host.replaceChildren(el("p", "role-template-note", t("roles.no-templates-available")))
    return
  }
  const head = el("div", "role-templates-head")
  head.append(el("span", "role-templates-title", t("roles.new-from-template-copy-as-a-new-role-not-bou")))
  const close = el("button", "role-templates-close", t("focus.collapse"))
  close.type = "button"
  close.addEventListener("click", () => {
    rolesState.templatesOpen = false
    renderTemplates()
  })
  head.append(close)
  const grid = el("div", "role-templates-grid")
  for (const template of templates) grid.append(templateCard(template))
  host.replaceChildren(head, grid)
}

async function loadTemplates(force) {
  if (templatesPromise !== null && !force) return templatesPromise
  rolesState.templatesOpen = true
  rolesState.templatesError = ""
  if (rolesState.templates !== null && !force) {
    renderTemplates()
    return
  }
  rolesState.templatesLoading = true
  renderTemplates()
  const pending = request(ROLE_TEMPLATES_API)
    .then((data) => {
      const list = Array.isArray(data) ? data : data !== null && typeof data === "object" && Array.isArray(data.templates) ? data.templates : []
      rolesState.templates = list.map(normalizeTemplate).filter((item) => item.id !== "" && item.name !== "")
      rolesState.templatesError = ""
    })
    .catch((error) => {
      rolesState.templatesError = messageOf(error)
    })
    .finally(() => {
      rolesState.templatesLoading = false
      if (templatesPromise === pending) templatesPromise = null
      renderTemplates()
    })
  templatesPromise = pending
  return pending
}

async function createRoleFromTemplate(template) {
  if (rolesState.templateBusy !== "") return
  rolesState.templateBusy = template.id
  renderTemplates()
  const body = {
    name: template.name,
    description: template.description,
    workdir: template.workdir,
    systemPrompt: template.systemPrompt,
    skills: [],
    mcpServers: [],
    extensions: [],
    machinePolicy: payloadPolicy(template.machinePolicy),
  }
  try {
    const saved = await request(ROLES_API, { method: "POST", body })
    if (saved === null || typeof saved !== "object") throw new Error(t("roles.invalid-role-creation-response"))
    const raw = saved.id === undefined || saved.id === null || saved.id === "" ? { ...saved, id: `tpl-${template.id}` } : saved
    const role = normalizeRole({
      ...raw,
      name: typeof raw.name === "string" && raw.name !== "" ? raw.name : template.name,
      description: typeof raw.description === "string" ? raw.description : template.description,
      workdir: typeof raw.workdir === "string" ? raw.workdir : template.workdir,
      systemPrompt: typeof raw.systemPrompt === "string" ? raw.systemPrompt : template.systemPrompt,
      machinePolicy: raw.machinePolicy === undefined ? body.machinePolicy : raw.machinePolicy,
    })
    rolesState.templateBusy = ""
    rolesState.templatesOpen = false
    rolesState.error = ""
    renderTemplates()
    applyRole(role)
    toast(t("roles.role-created-from-template"))
  } catch (error) {
    rolesState.templateBusy = ""
    rolesState.error = t("roles.failed-to-create-from-template-0", [messageOf(error)])
    renderTemplates()
    renderRoles()
  }
}

function wireRoles() {
  if (wired) return
  wired = true
  const create = byId("roles-new")
  if (create !== null) create.addEventListener("click", () => openRole("new"))
  const templates = byId("roles-template-new")
  if (templates !== null) {
    templates.addEventListener("click", () => {
      if (rolesState.templatesOpen) {
        rolesState.templatesOpen = false
        renderTemplates()
        return
      }
      void loadTemplates(true)
    })
  }
}

export function rolesPageOpen() {
  wireRoles()
  if (!rolesState.loaded && !rolesState.loading && rolesState.error === "") {
    void refreshRoles()
    return
  }
  renderRoles()
}

export { rolesState, normalizeTemplate, loadTemplates }

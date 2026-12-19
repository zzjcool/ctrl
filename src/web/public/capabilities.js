import { messageOf, request } from "./api.js"
import { CAPABILITIES_API } from "./constants.js"
import { skeletonLine } from "./skeleton.js"
import { el, fill, retryButton } from "./web-utils.js"

const capabilitiesState = {
  capabilities: [],
  loaded: false,
  loading: false,
  error: "",
  warnings: [],
  filter: "all",
}

const FILTERS = [
  { value: "all", label: "全部" },
  { value: "skill", label: "Skill" },
  { value: "mcp", label: "MCP" },
  { value: "extension", label: "扩展" },
]

const KIND_LABELS = { skill: "Skill", mcp: "MCP", extension: "扩展" }

const SOURCE_LABELS = {
  upload: "上传",
  "local-path": "本地目录",
  "mcp-form": "表单",
  "mcp-json": "mcp.json",
  "legacy-file": "旧文件",
}

let wired = false
let tabsBuilt = false
let capabilityOpener = null
let capabilitiesPromise = null

function byId(id) {
  return typeof document === "undefined" ? null : document.getElementById(id)
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function kindLabel(kind) {
  return Object.hasOwn(KIND_LABELS, kind) ? KIND_LABELS[kind] : kind || "能力"
}

export function sourceLabel(source) {
  const type = typeof source === "string" ? source : isRecord(source) && typeof source.type === "string" ? source.type : ""
  if (type === "") return "来源"
  return Object.hasOwn(SOURCE_LABELS, type) ? SOURCE_LABELS[type] : type
}

function normalizeSource(raw) {
  if (!isRecord(raw)) return { type: "" }
  return { ...raw, type: typeof raw.type === "string" ? raw.type : "" }
}

function normalizeValidation(raw) {
  if (!isRecord(raw)) return null
  return {
    ok: raw.ok === true,
    at: typeof raw.at === "string" ? raw.at : "",
    error: typeof raw.error === "string" ? raw.error : "",
    details: isRecord(raw.details) ? { ...raw.details } : {},
    warnings: Array.isArray(raw.warnings) ? raw.warnings.filter((entry) => typeof entry === "string") : [],
  }
}

export function normalizeCapability(raw) {
  const value = isRecord(raw) ? raw : {}
  const text = (field) => (typeof value[field] === "string" ? value[field] : "")
  return {
    id: value.id === undefined || value.id === null ? "" : String(value.id),
    kind: text("kind"),
    name: text("name"),
    description: text("description"),
    source: normalizeSource(value.source),
    config: isRecord(value.config) ? { ...value.config } : {},
    enabled: value.enabled !== false,
    validation: normalizeValidation(value.validation),
    refs: typeof value.refs === "number" && Number.isFinite(value.refs) ? value.refs : 0,
    createdAt: text("createdAt"),
    updatedAt: text("updatedAt"),
  }
}

function normalizeWarning(item) {
  if (typeof item === "string") return { source: "", message: item }
  if (!isRecord(item)) return null
  const source = typeof item.source === "string" ? item.source : ""
  const message = typeof item.message === "string" ? item.message : ""
  if (source === "" && message === "") return null
  return { source, message }
}

export function setCapabilityOpener(fn) {
  capabilityOpener = typeof fn === "function" ? fn : null
}

export function openCapability(id) {
  if (typeof capabilityOpener === "function") capabilityOpener(id)
}

export function capabilityById(id) {
  return capabilitiesState.capabilities.find((entry) => entry.id === id) ?? null
}

export function applyCapability(raw) {
  const capability = normalizeCapability(raw)
  if (capability.id === "") return
  const at = capabilitiesState.capabilities.findIndex((entry) => entry.id === capability.id)
  if (at < 0) capabilitiesState.capabilities.push(capability)
  else capabilitiesState.capabilities[at] = capability
  capabilitiesState.capabilities.sort((left, right) => {
    if (left.name !== right.name) return left.name < right.name ? -1 : 1
    if (left.id !== right.id) return left.id < right.id ? -1 : 1
    return 0
  })
  capabilitiesState.loaded = true
  capabilitiesState.error = ""
  renderCapabilities()
}

export function removeCapability(id) {
  capabilitiesState.capabilities = capabilitiesState.capabilities.filter((entry) => entry.id !== id)
  capabilitiesState.loaded = true
  renderCapabilities()
}

export function refreshCapabilities() {
  if (capabilitiesPromise !== null) return capabilitiesPromise
  capabilitiesState.loading = true
  capabilitiesState.error = ""
  renderCapabilities()
  const pending = request(CAPABILITIES_API)
    .then((data) => {
      const source = isRecord(data) ? data : {}
      const list = Array.isArray(source.capabilities) ? source.capabilities.map(normalizeCapability) : []
      const warnings = Array.isArray(source.errors)
        ? source.errors.map(normalizeWarning).filter((entry) => entry !== null)
        : []
      capabilitiesState.capabilities = list
      capabilitiesState.warnings = warnings
      capabilitiesState.loaded = true
      capabilitiesState.error = ""
      return list
    })
    .catch((error) => {
      capabilitiesState.error = messageOf(error)
      return null
    })
    .finally(() => {
      capabilitiesState.loading = false
      if (capabilitiesPromise === pending) capabilitiesPromise = null
      renderCapabilities()
    })
  capabilitiesPromise = pending
  return pending
}

function healthOf(capability) {
  if (capability.enabled === false) return { text: "已停用", cls: "is-off", dot: "is-off" }
  if (capability.validation === null) return { text: "未校验", cls: "is-unchecked", dot: "is-unchecked" }
  if (capability.validation.ok === true) return { text: "正常", cls: "is-ok", dot: "is-ok" }
  return { text: "异常", cls: "is-error", dot: "is-error" }
}

function healthNode(capability) {
  const health = healthOf(capability)
  const box = el("span", `cap-health ${health.cls}`)
  const dot = el("span", `cap-dot ${health.dot}`)
  dot.setAttribute("aria-hidden", "true")
  box.append(dot, el("span", "cap-health-text", health.text))
  return box
}

function capCard(capability) {
  const card = el("button", "cap-card")
  card.type = "button"
  card.dataset.capId = capability.id
  card.setAttribute("data-cap-id", capability.id)
  const top = el("span", "cap-card-top")
  top.append(el("span", "cap-name", capability.name || capability.id), el("span", "cap-kind", kindLabel(capability.kind)), healthNode(capability))
  card.append(top)
  card.append(el("span", "cap-desc", capability.description.trim()))
  const meta = el("span", "cap-meta")
  meta.append(el("span", "cap-source", sourceLabel(capability.source)), el("span", "cap-refs", `被 ${capability.refs} 个角色引用`))
  card.append(meta)
  card.addEventListener("click", () => openCapability(capability.id))
  return card
}

function capRow(capability) {
  const row = el("li", "cap-row")
  row.append(capCard(capability))
  return row
}

function skeletonRow(index) {
  const row = el("li", "cap-skeleton-row")
  const card = el("div", "cap-skeleton")
  const title = skeletonLine()
  title.classList.add("cap-skeleton-title")
  card.append(title, skeletonLine(), skeletonLine(), skeletonLine())
  if (index === 0) card.append(el("span", "skeleton-label", "正在读取能力"))
  row.append(card)
  return row
}

function skeletonRows() {
  return [skeletonRow(0), skeletonRow(1), skeletonRow(2)]
}

function buildTabs() {
  const host = byId("capabilities-tabs")
  if (host === null) return []
  const existing = host.querySelectorAll(".cap-tab")
  if (tabsBuilt && existing.length > 0) return existing
  const buttons = FILTERS.map((spec) => {
    const button = el("button", "cap-tab")
    button.type = "button"
    button.dataset.capFilter = spec.value
    button.setAttribute("data-cap-filter", spec.value)
    button.setAttribute("aria-pressed", "false")
    button.append(el("span", "cap-tab-label", spec.label), el("span", "cap-tab-count is-mono", "0"))
    button.addEventListener("click", () => setFilter(spec.value))
    return button
  })
  fill(host, buttons)
  tabsBuilt = true
  return buttons
}

export function setFilter(filter) {
  const wanted = FILTERS.some((spec) => spec.value === filter) ? filter : "all"
  capabilitiesState.filter = wanted
  renderCapabilities()
}

function filteredCapabilities() {
  if (capabilitiesState.filter === "all") return capabilitiesState.capabilities.slice()
  return capabilitiesState.capabilities.filter((entry) => entry.kind === capabilitiesState.filter)
}

function filterCounts() {
  const counts = { all: capabilitiesState.capabilities.length, skill: 0, mcp: 0, extension: 0 }
  for (const entry of capabilitiesState.capabilities) {
    if (Object.hasOwn(counts, entry.kind) && entry.kind !== "all") counts[entry.kind] += 1
  }
  return counts
}

function renderTabs() {
  const buttons = buildTabs()
  const counts = filterCounts()
  for (const button of buttons) {
    const filter = button.dataset.capFilter || ""
    const count = button.querySelector(".cap-tab-count")
    if (count !== null) count.textContent = String(counts[filter] ?? 0)
    const active = filter === capabilitiesState.filter
    button.classList.toggle("is-active", active)
    button.setAttribute("aria-pressed", active ? "true" : "false")
  }
}

function renderCount() {
  const count = byId("capabilities-count")
  if (count === null) return
  count.textContent = capabilitiesState.loaded ? `${capabilitiesState.capabilities.length} 项能力` : "—"
}

function renderError() {
  const node = byId("capabilities-error")
  if (node === null) return
  if (capabilitiesState.error === "") {
    node.hidden = true
    node.replaceChildren()
    return
  }
  node.hidden = false
  const retry = retryButton(() => void refreshCapabilities())
  node.replaceChildren(el("span", null, `能力列表加载失败：${capabilitiesState.error}`), retry)
}

function renderWarnings() {
  const node = byId("capabilities-warnings")
  if (node === null) return
  const warnings = capabilitiesState.warnings
  if (warnings.length === 0) {
    node.hidden = true
    node.replaceChildren()
    return
  }
  node.hidden = false
  fill(
    node,
    warnings.map((entry) => el("p", "cap-warning", `${entry.source}: ${entry.message}`)),
  )
}

export function renderCapabilities() {
  renderCount()
  renderTabs()
  renderError()
  renderWarnings()
  const list = byId("capabilities-list")
  const empty = byId("capabilities-empty")
  if (list === null || empty === null) return
  if (capabilitiesState.loading && !capabilitiesState.loaded) {
    empty.hidden = true
    fill(list, skeletonRows())
    return
  }
  if (capabilitiesState.error !== "" && !capabilitiesState.loaded) {
    empty.hidden = true
    fill(list, [])
    return
  }
  const visible = filteredCapabilities()
  if (capabilitiesState.loaded && visible.length === 0) {
    fill(list, [])
    empty.hidden = false
    return
  }
  empty.hidden = true
  fill(list, visible.map(capRow))
}

function wireCapabilities() {
  if (wired) return
  wired = true
  const create = byId("capabilities-new")
  if (create !== null) create.addEventListener("click", () => openCapability("new"))
  buildTabs()
}

export function capabilitiesPageOpen() {
  wireCapabilities()
  if (!capabilitiesState.loaded && !capabilitiesState.loading && capabilitiesState.error === "") {
    void refreshCapabilities()
    return
  }
  renderCapabilities()
}

export { capabilitiesState }

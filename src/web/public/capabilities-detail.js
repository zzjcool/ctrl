import { t, onLocaleChange } from "./i18n.js"
import { messageOf, request, toast } from "./api.js"
import { CAPABILITIES_API } from "./constants.js"
import { applyCapability, capabilityById, kindLabel, normalizeCapability, removeCapability, setCapabilityOpener } from "./capabilities.js"
import { clearLoading } from "./skeleton.js"
import { paintCapabilityDetailSkeleton } from "./capabilities-skeleton.js"
import { el, fill, retryButton } from "./web-utils.js"
import { closeDetail, openDetail, setDetailTitle } from "./work.js"
let NEW_LABEL = t("capabilities.add-capability")
onLocaleChange(() => { NEW_LABEL = t("capabilities.add-capability") })
let CONFIRM_ERROR = t("capabilities.first-confirm-the-extension-runs-with-ctrl-p")
onLocaleChange(() => { CONFIRM_ERROR = t("capabilities.first-confirm-the-extension-runs-with-ctrl-p") })
let KINDS = [{ value: "skill", label: "Skill" }, { value: "mcp", label: "MCP" }, { value: "extension", label: t("capabilities.extension") }]
onLocaleChange(() => { KINDS = [{ value: "skill", label: "Skill" }, { value: "mcp", label: "MCP" }, { value: "extension", label: t("capabilities.extension") }] })
const EXPOSURES = ["codemode", "deferred", "direct", "hidden"]
const CONFIG_KEYS = new Set(["command", "args", "env", "cwd", "url", "headers", "type", "exposure", "timeout", "name", "description"])
let detail = null
function byId(id) { return typeof document === "undefined" ? null : document.getElementById(id) }
function isRecord(value) { return value !== null && typeof value === "object" && !Array.isArray(value) }
function textOf(value) {
  return typeof value === "string" ? value : ""
}
function blankForm() {
  return {
    name: "", description: "", content: "", path: "", transport: "stdio",
    command: "", args: "", env: "", cwd: "", url: "", headers: "",
    exposure: "deferred", timeout: "", jsonOpen: false, jsonText: "", confirm: false,
  }
}
function blankValidation(source) {
  return { source, ok: null, at: "", error: "", details: {}, warnings: [] }
}
function isSecretMask(value) {
  return isRecord(value) && value.$secret === true
}
function formatSecretLines(values, secrets, separator) {
  if (!isRecord(values)) return ""
  const lines = []
  for (const [key, raw] of Object.entries(values)) {
    if (isSecretMask(raw)) {
      const shown = typeof raw.hint === "string" && raw.hint !== "" ? raw.hint : "••••"
      secrets[key] = { original: { ...raw }, shown }
      lines.push(`${key}${separator}${shown}`)
    } else if (typeof raw === "string") lines.push(`${key}${separator}${raw}`)
    else if (raw !== null && raw !== undefined) lines.push(`${key}${separator}${typeof raw === "object" ? JSON.stringify(raw) : String(raw)}`)
  }
  return lines.join("\n")
}
function parseSecretLines(text, secrets, separator) {
  const out = {}
  for (const rawLine of String(text ?? "").split("\n")) {
    const line = rawLine.trim()
    const index = line.indexOf(separator === "=" ? "=" : ":")
    if (line === "" || index <= 0) continue
    const key = line.slice(0, index).trim()
    const rawValue = line.slice(index + 1).trim()
    if (key === "") continue
    const saved = secrets[key]
    out[key] = saved && isRecord(saved.original) && rawValue === saved.shown ? { ...saved.original } : rawValue
  }
  return out
}
function extraOfConfig(config) {
  const extra = {}
  for (const [key, value] of Object.entries(config)) if (!CONFIG_KEYS.has(key)) extra[key] = value
  return extra
}
function hydrateState(state, capability) {
  state.kind = capability.kind || "skill"
  state.capability = capability
  state.enabled = capability.enabled !== false
  state.form = blankForm()
  state.form.name = capability.name
  state.form.description = capability.description
  state.validation = validationFromCapability(capability.validation)
  const config = isRecord(capability.config) ? capability.config : {}
  if (state.kind === "skill") {
    state.form.content = textOf(config.content) || textOf(capability.content)
    state.form.path = textOf(config.path) || textOf(capability.path)
  }
  if (state.kind === "extension") state.form.path = textOf(config.path) || textOf(capability.path)
  if (state.kind === "mcp") {
    state.form.command = textOf(config.command)
    state.form.args = Array.isArray(config.args) ? config.args.map((entry) => String(entry)).join("\n") : textOf(config.args)
    state.form.cwd = textOf(config.cwd)
    state.form.url = textOf(config.url)
    state.form.transport = state.form.url !== "" ? "http" : textOf(config.type) === "http" || textOf(config.type) === "streamable-http" ? "http" : "stdio"
    state.form.exposure = typeof config.exposure === "string" && EXPOSURES.includes(config.exposure) ? config.exposure : "deferred"
    state.form.timeout = typeof config.timeout === "number" ? String(config.timeout) : textOf(config.timeout)
    state.secretEnv = {}
    state.secretHeaders = {}
    state.form.env = formatSecretLines(config.env, state.secretEnv, "=")
    state.form.headers = formatSecretLines(config.headers, state.secretHeaders, ": ")
    state.extraConfig = extraOfConfig(config)
    state.sourceType = isRecord(capability.source) && capability.source.type === "mcp-json" ? "mcp-json" : "mcp-form"
  }
}
function createState(key, mode, capability) {
  const state = {
    key, mode, kind: "skill", capability: capability ?? null, enabled: true, form: blankForm(),
    secretEnv: {}, secretHeaders: {}, extraConfig: {}, sourceType: "mcp-form",
    validation: blankValidation(mode === "new" ? "new" : "edit"),
    saving: false, deleting: false, confirming: false, validating: false, toggling: false,
    error: "", conflict: [], refs: {},
  }
  if (capability !== null) hydrateState(state, capability)
  return state
}
function validationFromCapability(validation) {
  if (!isRecord(validation)) return blankValidation("edit")
  const details = isRecord(validation.details) ? { ...validation.details } : {}
  const warnings = Array.isArray(validation.warnings) ? validation.warnings.filter((entry) => typeof entry === "string") : []
  return { source: "edit", ok: validation.ok === true, at: textOf(validation.at), error: textOf(validation.error), details, warnings }
}
function validationStateOf(result, source) {
  const value = isRecord(result) ? result : {}
  const details = isRecord(value.details) ? { ...value.details } : {}
  const warnings = Array.isArray(value.warnings) ? value.warnings.filter((entry) => typeof entry === "string") : []
  return { source, ok: value.ok === true, at: textOf(value.at), error: textOf(value.error), details, warnings }
}
function loadingView(host) {
  return paintCapabilityDetailSkeleton(host)
}
function renderStateError(host, message, onRetry) {
  clearLoading(host)
  const box = el("div", "cap-form-status")
  const line = el("p", "panel-note is-fail cap-state-fail")
  line.setAttribute("role", "alert")
  line.append(el("span", null, message), retryButton(onRetry))
  box.append(line)
  fill(host, [box])
}
async function loadCapability(id) {
  try {
    const data = await request(`${CAPABILITIES_API}/${encodeURIComponent(id)}`)
    const capability = normalizeCapability(data)
    if (capability.name === "") return { capability: null, error: t("capabilities.capability-not-found") }
    if (capability.id === "") capability.id = id
    return { capability, error: "" }
  } catch (error) {
    return { capability: null, error: messageOf(error) }
  }
}
export async function openCapabilityDetail(id) {
  const key = String(id ?? "").trim()
  if (key === "") return false
  const isNew = key === "new"
  const cached = isNew ? null : capabilityById(key)
  const label = isNew ? NEW_LABEL : cached ? cached.name : t("capabilities.capability")
  const opened = openDetail("capabilities", key, () => { detail = null }, label)
  if (!opened) return false
  const state = createState(key, isNew ? "new" : "edit", cached)
  detail = state
  const host = byId("capabilities-detail")
  if (host === null) return true
  loadingView(host)
  if (!isNew && cached === null) {
    const result = await loadCapability(key)
    if (detail !== state) return true
    if (result.capability === null) {
      const reason = result.error === "" ? t("capabilities.capability-not-found-2") : t("capabilities.failed-to-load-capability-details-0", [result.error])
      renderStateError(host, reason, () => void openCapabilityDetail(key))
      return true
    }
    hydrateState(state, result.capability)
    applyCapability(result.capability)
  }
  if (!isNew && state.capability !== null) setDetailTitle(state.capability.name)
  clearLoading(host)
  fill(host, [buildForm(state)])
  return true
}
function renderForm(state) {
  const host = byId("capabilities-detail")
  if (host !== null) {
    clearLoading(host)
    fill(host, [buildForm(state)])
  }
}
function syncFields(state) {
  const refs = state.refs
  for (const field of ["name", "description", "content", "path", "command", "args", "env", "cwd", "url", "headers", "timeout", "jsonText"]) {
    if (refs[field]) state.form[field] = refs[field].value
  }
  if (refs.exposure) state.form.exposure = refs.exposure.value
  if (refs.confirmCheck) state.form.confirm = refs.confirmCheck.checked === true
}
function setFormError(state, message) {
  state.error = message === undefined || message === null ? "" : String(message)
  const node = state.refs.error
  if (!node) return
  node.hidden = state.error === ""
  node.textContent = state.error
}
function buildTextField(state, field, labelText, placeholder, options = {}) {
  const wrapper = el("div", "cap-field")
  wrapper.append(el("span", "cap-label", labelText))
  const control = options.multiline ? el("textarea", "cap-input") : el("input", "cap-input")
  if (options.multiline) control.rows = options.rows ?? 4
  else control.type = options.type ?? "text"
  if (!options.multiline) control.autocomplete = "off"
  control.spellcheck = false
  for (const name of String(options.extra ?? "").split(/\s+/).filter((part) => part !== "")) control.classList.add(name)
  if (options.mono) control.classList.add("cap-mono")
  control.name = field
  control.setAttribute("name", field)
  control.value = state.form[field] ?? ""
  control.placeholder = placeholder || ""
  if (options.maxLength) control.maxLength = options.maxLength
  control.addEventListener("input", () => {
    state.form[field] = control.value
    control.classList.remove("is-invalid")
  })
  state.refs[field] = control
  wrapper.append(control)
  if (options.hint) wrapper.append(el("span", "cap-hint", options.hint))
  return wrapper
}
function buildKindControl(state) {
  if (state.mode === "edit") {
    const box = el("div", "cap-kind-readonly")
    box.append(el("span", "cap-label", t("capabilities.type")), el("span", "cap-kind", kindLabel(state.kind)))
    return box
  }
  const box = el("div", "cap-kind-picker")
  box.setAttribute("role", "group")
  box.setAttribute("aria-label", t("capabilities.type"))
  for (const spec of KINDS) {
    const active = state.kind === spec.value
    const button = el("button", active ? "cap-kind-btn cap-seg-btn is-active" : "cap-kind-btn cap-seg-btn", spec.label)
    button.type = "button"
    button.dataset.capKind = spec.value
    button.setAttribute("data-cap-kind", spec.value)
    button.setAttribute("aria-pressed", active ? "true" : "false")
    button.addEventListener("click", () => switchKind(state, spec.value))
    box.append(button)
  }
  return box
}
function switchKind(state, kind) {
  if (state.mode !== "new" || state.kind === kind) return
  syncFields(state)
  state.kind = kind
  state.form.confirm = false
  state.validation = blankValidation("new")
  setFormError(state, "")
  renderForm(state)
}
function buildTransport(state) {
  const wrapper = el("div", "cap-field")
  wrapper.append(el("span", "cap-label", t("capabilities.transport")))
  const box = el("div", "cap-seg")
  for (const spec of [{ value: "stdio", label: "stdio" }, { value: "http", label: "HTTP" }]) {
    const active = state.form.transport === spec.value
    const button = el("button", active ? "cap-transport-btn cap-seg-btn is-active" : "cap-transport-btn cap-seg-btn", spec.label)
    button.type = "button"
    button.dataset.capTransport = spec.value
    button.setAttribute("data-cap-transport", spec.value)
    button.setAttribute("aria-pressed", active ? "true" : "false")
    button.addEventListener("click", () => {
      if (state.form.transport === spec.value) return
      syncFields(state)
      state.form.transport = spec.value
      renderForm(state)
    })
    box.append(button)
  }
  wrapper.append(box)
  return wrapper
}
function buildExposure(state) {
  const wrapper = el("div", "cap-field")
  wrapper.append(el("span", "cap-label", t("capabilities.exposure")))
  const select = el("select", "cap-input cap-select")
  select.name = "exposure"
  select.setAttribute("name", "exposure")
  for (const value of EXPOSURES) {
    const option = el("option", null, value)
    option.value = value
    select.append(option)
  }
  select.value = state.form.exposure
  select.addEventListener("change", () => { state.form.exposure = select.value })
  state.refs.exposure = select
  wrapper.append(select)
  return wrapper
}
function buildJsonBlock(state) {
  const box = el("div", "cap-json")
  const toggle = el("button", "cap-btn cap-json-toggle", t("capabilities.paste-json"))
  toggle.type = "button"
  toggle.setAttribute("aria-expanded", state.form.jsonOpen ? "true" : "false")
  toggle.addEventListener("click", () => {
    syncFields(state)
    state.form.jsonOpen = !state.form.jsonOpen
    renderForm(state)
  })
  box.append(toggle)
  if (!state.form.jsonOpen) return box
  box.append(buildTextField(state, "jsonText", "MCP JSON", t("capabilities.paste-mcpservers-json-or-a-single-configurat"), { multiline: true, rows: 6, mono: true, extra: "cap-json-input" }))
  const parse = el("button", "cap-btn cap-json-parse", t("capabilities.parse"))
  parse.type = "button"
  parse.addEventListener("click", () => parseJsonIntoForm(state))
  box.append(parse)
  return box
}
function extractMcpJson(parsed) {
  if (!isRecord(parsed)) return null
  if (isRecord(parsed.mcpServers)) {
    const entries = Object.entries(parsed.mcpServers).filter(([, value]) => isRecord(value))
    if (entries.length === 0) return null
    return { name: entries[0][0], config: { ...entries[0][1] } }
  }
  if (typeof parsed.command === "string" || typeof parsed.url === "string" || typeof parsed.type === "string") {
    const config = { ...parsed }
    const name = typeof config.name === "string" ? config.name : ""
    delete config.name
    return { name, config }
  }
  const entries = Object.entries(parsed).filter(([, value]) => isRecord(value))
  if (entries.length === 1) return { name: entries[0][0], config: { ...entries[0][1] } }
  return null
}
function applyMcpConfig(state, name, config) {
  if (name !== "") state.form.name = name
  if (typeof config.description === "string" && config.description !== "") state.form.description = config.description
  state.form.command = textOf(config.command)
  state.form.args = Array.isArray(config.args) ? config.args.map((entry) => String(entry)).join("\n") : textOf(config.args)
  state.form.cwd = textOf(config.cwd)
  state.form.url = textOf(config.url)
  state.form.transport = state.form.url !== "" && state.form.command === "" ? "http" : textOf(config.type) === "http" || textOf(config.type) === "streamable-http" ? "http" : "stdio"
  if (typeof config.exposure === "string" && EXPOSURES.includes(config.exposure)) state.form.exposure = config.exposure
  state.form.timeout = typeof config.timeout === "number" ? String(config.timeout) : textOf(config.timeout)
  state.secretEnv = {}
  state.secretHeaders = {}
  state.form.env = formatSecretLines(config.env, state.secretEnv, "=")
  state.form.headers = formatSecretLines(config.headers, state.secretHeaders, ": ")
  state.extraConfig = extraOfConfig(config)
}
function parseJsonIntoForm(state) {
  if (detail !== state) return
  syncFields(state)
  const raw = state.form.jsonText.trim()
  if (raw === "") {
    setFormError(state, t("capabilities.paste-json-first"))
    return
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    setFormError(state, t("capabilities.failed-to-parse-json-0", [messageOf(error)]))
    return
  }
  const found = extractMcpJson(parsed)
  if (found === null) {
    setFormError(state, t("capabilities.mcp-configuration-not-found-in-json"))
    return
  }
  setFormError(state, "")
  applyMcpConfig(state, found.name, found.config)
  state.sourceType = "mcp-json"
  state.form.jsonOpen = true
  state.form.jsonText = raw
  renderForm(state)
}
function buildConfirmField(state) {
  const label = el("label", "cap-confirm-label")
  const input = el("input", "cap-confirm-input")
  input.type = "checkbox"
  input.name = "confirm"
  input.checked = state.form.confirm === true
  input.addEventListener("change", () => { state.form.confirm = input.checked === true })
  label.append(input, el("span", "cap-confirm-check", t("capabilities.i-understand-extensions-run-with-ctrl-proces")))
  state.refs.confirmCheck = input
  return label
}
function buildSkillFields(state) {
  return [
    buildTextField(state, "content", t("capabilities.skill-md-content"), t("capabilities.paste-the-full-skill-md-text"), { multiline: true, rows: 10, mono: true, extra: "cap-content-input" }),
    buildTextField(state, "path", t("capabilities.local-path"), t("capabilities.path-to-skill-or-skill-md"), { hint: t("capabilities.provide-either-skill-md-content-or-a-local-p") }),
  ]
}
function buildExtensionFields(state) {
  const nodes = [buildTextField(state, "path", t("capabilities.path"), t("capabilities.local-file-or-directory-path")), el("p", "cap-hint cap-danger-hint", t("capabilities.extensions-run-with-ctrl-process-permissions"))]
  if (state.mode === "new") nodes.push(buildConfirmField(state))
  return nodes
}
function buildMcpFields(state) {
  const nodes = [buildTransport(state)]
  if (state.form.transport === "http") {
    nodes.push(buildTextField(state, "url", "URL", "https://example.com/mcp"))
    nodes.push(buildTextField(state, "headers", "Headers", t("capabilities.one-key-value-per-line"), { multiline: true, rows: 4, mono: true, extra: "cap-headers-input" }))
  } else {
    nodes.push(buildTextField(state, "command", t("capabilities.command"), t("capabilities.e-g-npx")))
    nodes.push(buildTextField(state, "args", t("capabilities.arguments"), t("capabilities.one-per-line"), { multiline: true, rows: 4, mono: true, extra: "cap-args-input" }))
    nodes.push(buildTextField(state, "env", t("capabilities.environment-variables"), t("capabilities.one-key-value-per-line-2"), { multiline: true, rows: 4, mono: true, extra: "cap-env-input" }))
    nodes.push(buildTextField(state, "cwd", t("capabilities.working-directory"), t("capabilities.optional")))
  }
  nodes.push(buildExposure(state))
  nodes.push(buildTextField(state, "timeout", t("capabilities.timeout-ms"), t("capabilities.e-g-30000"), { type: "number" }))
  nodes.push(buildJsonBlock(state))
  return nodes
}
function validationStatus(state) {
  const validation = state.validation
  if (!validation || validation.ok === null) return t("capabilities.not-validated")
  if (validation.ok === true) return validation.source === "draft" ? t("capabilities.validation-passed") : t("capabilities.ok")
  return t("capabilities.error")
}
function validationContent(state) {
  const validation = state.validation || blankValidation("new")
  const nodes = []
  const statusClass = validation.ok === true ? "is-ok" : validation.ok === false ? "is-error" : "is-unchecked"
  nodes.push(el("p", `cap-validation-status ${statusClass}`, validationStatus(state)))
  if (validation.error !== "") {
    const error = el("p", "cap-validation-error", validation.error)
    error.setAttribute("role", "alert")
    nodes.push(error)
  }
  for (const warning of validation.warnings) nodes.push(el("p", "cap-warning", warning))
  const details = isRecord(validation.details) ? validation.details : {}
  const tools = Array.isArray(details.tools) ? details.tools.filter((entry) => typeof entry === "string") : []
  if (validation.ok === true && (typeof details.toolCount === "number" || tools.length > 0)) {
    const count = typeof details.toolCount === "number" ? details.toolCount : tools.length
    nodes.push(el("p", "cap-validation-count", t("capabilities.0-tools", [count])))
  }
  if (tools.length > 0) {
    const chips = el("div", "cap-tools")
    for (const tool of tools) chips.append(el("span", "cap-tool", tool))
    nodes.push(chips)
  }
  if (state.mode === "edit") {
    const revalidate = el("button", "cap-btn cap-revalidate", state.validating ? t("capabilities.validating") : t("capabilities.revalidate"))
    revalidate.type = "button"
    revalidate.disabled = state.validating || state.saving || state.deleting
    revalidate.addEventListener("click", () => void revalidateCapability(state))
    state.refs.revalidate = revalidate
    nodes.push(revalidate)
  } else state.refs.revalidate = null
  return nodes
}
function paintValidation(state) {
  const box = state.refs.validation
  if (box) fill(box, validationContent(state))
}
function buildValidation(state) {
  const box = el("section", "cap-validation"); box.setAttribute("aria-label", t("capabilities.validation"))
  state.refs.validation = box
  paintValidation(state)
  return box
}
function validationProblem(state) {
  const name = state.form.name.trim()
  if (state.kind === "skill") {
    if (state.form.content.trim() === "" && state.form.path.trim() === "") return t("capabilities.provide-either-skill-md-content-or-a-local-p")
    if (name !== "" && (name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name))) return t("capabilities.name-can-contain-only-lowercase-letters-digi")
    return ""
  }
  if (name === "") return t("capabilities.name-cannot-be-empty")
  if (state.kind === "mcp") {
    if (!/^[A-Za-z0-9_-]+$/.test(name)) return t("capabilities.name-can-only-contain-letters-numbers-unders")
    if (state.form.transport === "http") return state.form.url.trim() === "" ? t("capabilities.url-cannot-be-empty") : ""
    return state.form.command.trim() === "" ? t("capabilities.command-cannot-be-empty") : ""
  }
  if (state.form.path.trim() === "") return t("capabilities.path-cannot-be-empty")
  if (state.mode === "new" && state.form.confirm !== true) return CONFIRM_ERROR
  return ""
}
function mcpConfig(state) {
  const config = { ...state.extraConfig }
  if (state.form.transport === "http") {
    config.type = "http"
    const url = state.form.url.trim()
    if (url !== "") config.url = url
    const headers = parseSecretLines(state.form.headers, state.secretHeaders, ":")
    if (Object.keys(headers).length > 0) config.headers = headers
  } else {
    config.type = "stdio"
    const command = state.form.command.trim()
    if (command !== "") config.command = command
    const args = state.form.args.split("\n").map((line) => line.trim()).filter((line) => line !== "")
    if (args.length > 0) config.args = args
    const env = parseSecretLines(state.form.env, state.secretEnv, "=")
    if (Object.keys(env).length > 0) config.env = env
    const cwd = state.form.cwd.trim()
    if (cwd !== "") config.cwd = cwd
  }
  if (state.form.exposure !== "") config.exposure = state.form.exposure
  const timeoutRaw = String(state.form.timeout ?? "").trim()
  const timeout = Number(timeoutRaw)
  if (timeoutRaw !== "" && Number.isFinite(timeout) && timeout > 0) config.timeout = timeout
  return config
}
function buildPayload(state) {
  const name = state.form.name.trim()
  const description = state.form.description.trim()
  if (state.kind === "skill") {
    const payload = { kind: "skill", description }
    if (name !== "") payload.name = name
    if (state.form.content.trim() !== "") payload.content = state.form.content
    const path = state.form.path.trim()
    if (path !== "") payload.path = path
    return payload
  }
  if (state.kind === "extension") return { kind: "extension", name, description, path: state.form.path.trim() }
  return { kind: "mcp", name, description, config: mcpConfig(state), source: { type: state.sourceType } }
}
function savedCapability(state, saved, payload) {
  const raw = isRecord(saved) ? saved : {}
  const missingId = raw.id === undefined || raw.id === null || raw.id === ""
  const missingName = typeof raw.name !== "string" || raw.name === ""
  const source = isRecord(raw.source) ? raw.source : payload.kind === "mcp" ? payload.source : { type: payload.kind === "skill" && !payload.path ? "upload" : "local-path" }
  const config = isRecord(raw.config) ? raw.config : payload.kind === "mcp" ? payload.config : { path: payload.path ?? "", ...(payload.content === undefined ? {} : { content: payload.content }) }
  return normalizeCapability({
    ...raw,
    id: missingId && state.mode === "edit" ? state.key : raw.id,
    kind: typeof raw.kind === "string" && raw.kind !== "" ? raw.kind : payload.kind,
    name: missingName ? String(payload.name ?? state.form.name ?? "") : raw.name,
    description: typeof raw.description === "string" ? raw.description : textOf(payload.description),
    source,
    config,
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : state.enabled !== false,
    validation: raw.validation === undefined ? null : raw.validation,
    refs: typeof raw.refs === "number" ? raw.refs : 0,
  })
}
function paintConfirm(state) {
  const refs = state.refs
  if (!refs.confirm) return
  refs.confirm.hidden = !state.confirming
  refs.actions.hidden = state.confirming
  const names = state.conflict.map((entry) => entry.name || entry.id).filter((name) => typeof name === "string" && name !== "")
  if (refs.conflict) {
    refs.conflict.hidden = names.length === 0
    refs.conflict.textContent = names.length === 0 ? "" : t("capabilities.referenced-by-roles-0", [names.join(t("format.listSeparator"))])
  }
  if (refs.force) refs.force.hidden = state.conflict.length === 0
}
function paintBusy(state) {
  const refs = state.refs
  const busy = state.saving || state.deleting
  if (refs.save) {
    refs.save.textContent = state.saving ? t("capabilities.saving") : t("capabilities.save")
    refs.save.disabled = busy
    refs.save.setAttribute("aria-busy", state.saving ? "true" : "false")
  }
  if (refs.cancel) refs.cancel.disabled = busy
  if (refs.delete) refs.delete.disabled = busy
  if (refs.enabled) {
    refs.enabled.textContent = state.enabled ? t("capabilities.disable") : t("capabilities.enable")
    refs.enabled.disabled = busy || state.toggling
  }
  if (refs.validate) {
    refs.validate.textContent = state.validating ? t("capabilities.validating-2") : t("capabilities.validate-draft")
    refs.validate.disabled = busy || state.validating
  }
  if (refs.confirmDelete) {
    refs.confirmDelete.textContent = state.deleting ? t("capabilities.deleting") : t("capabilities.delete")
    refs.confirmDelete.disabled = busy
  }
  if (refs.confirmCancel) refs.confirmCancel.disabled = busy
  if (refs.force) refs.force.disabled = busy
  if (refs.revalidate) refs.revalidate.disabled = busy || state.validating
}
async function submitForm(state) {
  if (detail !== state || state.saving || state.deleting) return
  syncFields(state)
  const problem = validationProblem(state)
  if (problem !== "") {
    setFormError(state, problem)
    if (state.refs.name && problem.startsWith(t("capabilities.name"))) state.refs.name.classList.add("is-invalid")
    return
  }
  setFormError(state, "")
  state.saving = true
  paintBusy(state)
  const payload = buildPayload(state)
  try {
    const saved = state.mode === "new"
      ? await request(CAPABILITIES_API, { method: "POST", body: payload })
      : await request(`${CAPABILITIES_API}/${encodeURIComponent(state.key)}`, { method: "PATCH", body: payload })
    if (detail !== state) return
    applyCapability(savedCapability(state, saved, payload))
    state.saving = false
    toast(state.mode === "new" ? t("capabilities.capability-created") : t("capabilities.capability-saved"))
    closeDetail()
  } catch (error) {
    if (detail !== state) return
    state.saving = false
    paintBusy(state)
    setFormError(state, t("capabilities.save-failed-0", [messageOf(error)]))
  }
}
async function validateDraft(state) {
  if (detail !== state || state.validating || state.saving || state.deleting) return
  syncFields(state)
  state.validating = true
  setFormError(state, "")
  paintBusy(state)
  try {
    const result = await request(`${CAPABILITIES_API}/validate`, { method: "POST", body: buildPayload(state) })
    if (detail !== state) return
    state.validation = validationStateOf(result, "draft")
    if (state.validation.ok !== true && state.validation.error === "") state.validation.error = t("capabilities.validation-failed")
    state.validating = false
    paintBusy(state)
    paintValidation(state)
  } catch (error) {
    if (detail !== state) return
    state.validating = false
    paintBusy(state)
    state.validation = validationStateOf({ ok: false, error: messageOf(error) }, "draft")
    paintValidation(state)
  }
}
async function revalidateCapability(state) {
  if (detail !== state || state.mode !== "edit" || state.validating || state.saving || state.deleting) return
  state.validating = true
  setFormError(state, "")
  paintValidation(state)
  paintBusy(state)
  try {
    const result = await request(`${CAPABILITIES_API}/${encodeURIComponent(state.key)}/validate?deep=1`, { method: "POST" })
    if (detail !== state) return
    state.validation = validationStateOf(result, "edit")
    if (state.validation.ok !== true && state.validation.error === "") state.validation.error = t("capabilities.validation-failed")
    const base = state.capability ?? { id: state.key, kind: state.kind, name: state.form.name, description: state.form.description }
    const validation = isRecord(result) ? { ok: result.ok === true, at: result.at, error: result.error, details: result.details, warnings: result.warnings } : null
    const merged = normalizeCapability({ ...base, id: state.key, validation })
    state.capability = merged
    applyCapability(merged)
    state.validating = false
    paintValidation(state)
    paintBusy(state)
  } catch (error) {
    if (detail !== state) return
    state.validating = false
    state.validation = validationStateOf({ ok: false, error: messageOf(error) }, "edit")
    paintValidation(state)
    paintBusy(state)
  }
}
async function toggleEnabled(state) {
  if (detail !== state || state.mode !== "edit" || state.toggling || state.saving || state.deleting) return
  state.toggling = true
  setFormError(state, "")
  paintBusy(state)
  const next = state.enabled !== true
  try {
    const saved = await request(`${CAPABILITIES_API}/${encodeURIComponent(state.key)}`, { method: "PATCH", body: { enabled: next } })
    if (detail !== state) return
    const base = state.capability ?? { id: state.key, kind: state.kind, name: state.form.name, description: state.form.description }
    const enabled = isRecord(saved) && typeof saved.enabled === "boolean" ? saved.enabled : next
    const merged = normalizeCapability({ ...base, ...(isRecord(saved) ? saved : {}), id: state.key, enabled })
    state.capability = merged
    state.enabled = merged.enabled !== false
    applyCapability(merged)
    state.toggling = false
    paintBusy(state)
  } catch (error) {
    if (detail !== state) return
    state.toggling = false
    paintBusy(state)
    setFormError(state, t("capabilities.operation-failed-0", [messageOf(error)]))
  }
}
async function deleteCapability(state, force) {
  if (detail !== state || state.deleting || state.saving) return
  state.deleting = true
  setFormError(state, "")
  paintBusy(state)
  try {
    await request(`${CAPABILITIES_API}/${encodeURIComponent(state.key)}${force ? "?force=1" : ""}`, { method: "DELETE" })
    if (detail !== state) return
    removeCapability(state.key)
    state.deleting = false
    toast(t("capabilities.capability-deleted"))
    closeDetail()
  } catch (error) {
    if (detail !== state) return
    state.deleting = false
    paintBusy(state)
    if (error && error.status === 409) {
      const roles = error.data && Array.isArray(error.data.roles) ? error.data.roles : Array.isArray(error.roles) ? error.roles : []
      state.conflict = roles.filter((entry) => isRecord(entry)).map((entry) => ({ id: entry.id === undefined || entry.id === null ? "" : String(entry.id), name: typeof entry.name === "string" ? entry.name : "" }))
      state.confirming = true
      const names = state.conflict.map((entry) => entry.name || entry.id).filter((name) => typeof name === "string" && name !== "")
      setFormError(state, names.length === 0 ? t("capabilities.delete-failed-capability-is-still-referenced") : t("capabilities.referenced-by-the-following-roles-0", [names.join(t("format.listSeparator"))]))
      paintConfirm(state)
      return
    }
    setFormError(state, t("capabilities.delete-failed-0", [messageOf(error)]))
  }
}
function buildEnabledRow(state) {
  const row = el("div", "cap-field cap-enabled-row")
  const button = el("button", "cap-btn cap-enabled", state.enabled ? t("capabilities.disable") : t("capabilities.enable")); button.type = "button"
  button.addEventListener("click", () => void toggleEnabled(state))
  state.refs.enabled = button
  row.append(el("span", "cap-label", t("capabilities.start-stop")), button)
  return row
}
function buildFoot(state) {
  const foot = el("div", "cap-foot")
  const error = el("p", "panel-note is-fail cap-form-error")
  error.setAttribute("role", "alert")
  error.hidden = true
  const confirm = el("div", "cap-confirm")
  confirm.hidden = true
  const conflict = el("p", "cap-conflict")
  conflict.setAttribute("role", "alert")
  conflict.hidden = true
  const confirmCancel = el("button", "cap-btn cap-btn-quiet", t("capabilities.cancel"))
  confirmCancel.type = "button"
  const force = el("button", "cap-btn cap-force", t("capabilities.force-delete"))
  force.type = "button"
  force.hidden = true
  const confirmDelete = el("button", "cap-btn cap-btn-danger", t("capabilities.delete"))
  confirmDelete.type = "button"
  confirm.append(el("span", "cap-confirm-text", t("capabilities.delete-this-capability")), conflict, confirmCancel, force, confirmDelete)
  const actions = el("div", "cap-actions")
  let remove = null
  if (state.mode === "edit") {
    remove = el("button", "cap-btn cap-btn-delete", t("capabilities.delete-2"))
    remove.type = "button"
    remove.addEventListener("click", () => {
      if (state.saving || state.deleting) return
      state.confirming = true
      state.conflict = []
      setFormError(state, "")
      paintConfirm(state)
      if (typeof confirmCancel.focus === "function") confirmCancel.focus()
    })
    actions.append(remove)
  }
  const cancel = el("button", "cap-btn cap-btn-quiet", t("capabilities.cancel"))
  cancel.type = "button"
  cancel.addEventListener("click", () => {
    if (state.saving || state.deleting) return
    closeDetail()
  })
  const validate = el("button", "cap-btn cap-validate", t("capabilities.validate-draft"))
  validate.type = "button"
  validate.addEventListener("click", () => void validateDraft(state))
  const save = el("button", "cap-btn cap-btn-primary", t("capabilities.save"))
  save.type = "submit"
  actions.append(el("span", "cap-actions-spacer"), cancel, validate, save)
  confirmCancel.addEventListener("click", () => {
    if (state.deleting) return
    state.confirming = false
    state.conflict = []
    setFormError(state, "")
    paintConfirm(state)
  })
  force.addEventListener("click", () => void deleteCapability(state, true))
  confirmDelete.addEventListener("click", () => void deleteCapability(state, false))
  foot.append(error, confirm, actions)
  state.refs.error = error
  state.refs.confirm = confirm
  state.refs.conflict = conflict
  state.refs.force = force
  state.refs.confirmCancel = confirmCancel
  state.refs.confirmDelete = confirmDelete
  state.refs.actions = actions
  state.refs.delete = remove
  state.refs.cancel = cancel
  state.refs.validate = validate
  state.refs.save = save
  paintConfirm(state)
  return foot
}
function buildForm(state) {
  state.refs = {}
  const form = el("form", "cap-form")
  form.setAttribute("novalidate", "")
  const body = el("div", "cap-form-body")
  body.append(buildKindControl(state))
  const nameLabel = state.kind === "skill" ? t("capabilities.name-optional") : t("capabilities.name")
  body.append(buildTextField(state, "name", nameLabel, state.kind === "extension" ? t("capabilities.extension-name") : t("capabilities.e-g-github"), { maxLength: 80 }))
  body.append(buildTextField(state, "description", t("capabilities.description"), t("capabilities.a-one-sentence-description-of-this-capabilit"), { maxLength: 1024 }))
  if (state.kind === "skill") for (const node of buildSkillFields(state)) body.append(node)
  if (state.kind === "extension") for (const node of buildExtensionFields(state)) body.append(node)
  if (state.kind === "mcp") for (const node of buildMcpFields(state)) body.append(node)
  if (state.mode === "edit") body.append(buildEnabledRow(state))
  body.append(buildValidation(state))
  const foot = buildFoot(state)
  form.append(body, foot)
  form.addEventListener("submit", (event) => {
    if (event && typeof event.preventDefault === "function") event.preventDefault()
    void submitForm(state)
  })
  state.refs.form = form
  paintBusy(state)
  if (state.error !== "") setFormError(state, state.error)
  return form
}
setCapabilityOpener((id) => {
  void openCapabilityDetail(id)
})

import { t, onLocaleChange } from "./i18n.js"
import { messageOf, request, toast } from "./api.js"
import { ROLES_API, MACHINES_API } from "./constants.js"
import { applyRole, ensureRoleOptions, normalizeRole, removeRole, roleById, setRoleOpener } from "./roles.js"
import { createRoleFocusesSection } from "./role-focuses.js"
import { clearLoading } from "./skeleton.js"
import { paintRoleDetailSkeleton } from "./roles-skeleton.js"
import { el, fill, retryButton } from "./web-utils.js"
import { closeDetail, openDetail, setDetailTitle } from "./work.js"
import { isRemoteMachine, normalizeMachine } from "./machine-common.js"
import { defaultPolicy, normalizePolicy, payloadPolicy, validatePolicy } from "./roles-policy.js"
import { buildPolicySections, syncPolicyInputs, updateDerived } from "./role-policy-section.js"
import { selectedMachineIds, selectedMachinesFrom, syncExplicitPolicy } from "./role-machines-ui.js"

let NEW_LABEL = t("roles.new-role")
onLocaleChange(() => { NEW_LABEL = t("roles.new-role") })
let FIELD_KEYS = [
  { key: "skills", label: "skills", empty: t("roles.no-skills-available") },
  { key: "mcpServers", label: "MCP servers", empty: t("roles.no-mcp-servers-available") },
  { key: "extensions", label: t("capabilities.extension"), empty: t("roles.no-extensions-available") },
]
onLocaleChange(() => { FIELD_KEYS = [
  { key: "skills", label: "skills", empty: t("roles.no-skills-available") },
  { key: "mcpServers", label: "MCP servers", empty: t("roles.no-mcp-servers-available") },
  { key: "extensions", label: t("capabilities.extension"), empty: t("roles.no-extensions-available") },
] })

let SOURCE_LABELS = {
  upload: t("capabilities.upload"),
  "local-path": t("capabilities.local-directory"),
  "mcp-form": t("capabilities.form"),
  "mcp-json": "mcp.json",
  "legacy-file": t("capabilities.legacy-file"),
}
onLocaleChange(() => { SOURCE_LABELS = {
  upload: t("capabilities.upload"),
  "local-path": t("capabilities.local-directory"),
  "mcp-form": t("capabilities.form"),
  "mcp-json": "mcp.json",
  "legacy-file": t("capabilities.legacy-file"),
} })

function sourceLabel(source) {
  const key = typeof source === "string" ? source : ""
  return Object.hasOwn(SOURCE_LABELS, key) ? SOURCE_LABELS[key] : key
}

function optionHealth(option) {
  if (option.status === "disabled" || option.enabled === false) return t("roles.disabled-will-not-load")
  if (option.status === "error") return t("capabilities.error")
  if (option.status === "ok") return t("capabilities.ok")
  return t("capabilities.not-validated")
}

function optionHasMeta(option) {
  return (
    option.id !== undefined ||
    option.kind !== undefined ||
    option.enabled !== undefined ||
    option.status !== undefined ||
    typeof option.source === "string"
  )
}

function healthClass(option) {
  if (option.status === "disabled" || option.enabled === false) return "is-off"
  if (option.status === "error") return "is-error"
  if (option.status === "ok") return "is-ok"
  return "is-unchecked"
}

let detail = null

function byId(id) {
  return typeof document === "undefined" ? null : document.getElementById(id)
}

function blankRole() {
  return {
    id: "",
    name: "",
    description: "",
    workdir: "",
    systemPrompt: "",
    skills: [],
    mcpServers: [],
    extensions: [],
    machines: ["local"],
    machinePolicy: defaultPolicy(),
    legacyPolicy: false,
    createdAt: "",
    updatedAt: "",
  }
}

function selectedOf(role) {
  const selected = {}
  for (const spec of FIELD_KEYS) {
    const list = role !== null && Array.isArray(role[spec.key]) ? role[spec.key] : []
    selected[spec.key] = new Set(list)
  }
  return selected
}

function createState(key, mode, role) {
  const base = role ?? blankRole()
  return {
    key,
    mode,
    role: base,
    options: null,
    optionsError: "",
    form: { name: base.name, description: base.description, workdir: base.workdir, systemPrompt: base.systemPrompt },
    selected: selectedOf(base),
    policy: normalizePolicy(base.machinePolicy),
    legacyPolicy: base.legacyPolicy === true || !Object.hasOwn(base, "machinePolicy"),
    explicitMachines: mode === "new" || Array.isArray(base.machines),
    selectedMachines: new Set(mode === "new" ? ["local"] : Array.isArray(base.machines) ? base.machines : ["local"]),
    machines: [],
    machinesError: "",
    refs: { inputs: {}, groups: {} },
    saving: false,
    deleting: false,
    confirming: false,
    error: "",
  }
}

function loadingView(host, options) {
  return paintRoleDetailSkeleton(host, options)
}

function renderStateError(host, message, onRetry) {
  clearLoading(host)
  const box = el("div", "role-form-status")
  const line = el("p", "panel-note is-fail role-state-fail")
  line.setAttribute("role", "alert")
  line.append(el("span", null, message), retryButton(onRetry))
  box.append(line)
  fill(host, [box])
}

async function loadRole(id) {
  try {
    const data = await request(`${ROLES_API}/${encodeURIComponent(id)}`)
    const role = normalizeRole(data)
    if (role.id === "" || role.name === "") return { role: null, error: t("roles.role-not-found") }
    return { role, error: "" }
  } catch (error) {
    return { role: null, error: messageOf(error) }
  }
}

async function loadMachinesForPolicy() {
  try {
    const data = await request(MACHINES_API)
    const source = data !== null && typeof data === "object" ? data : {}
    const rows = Array.isArray(source.machines) ? source.machines.map(normalizeMachine).filter((item) => item.id !== "") : []
    return { machines: rows, error: "" }
  } catch (error) {
    return { machines: [], error: messageOf(error) }
  }
}

export async function openRoleDetail(id) {
  const key = String(id ?? "").trim()
  if (key === "") return false
  const isNew = key === "new"
  const cached = isNew ? null : roleById(key)
  const label = isNew ? NEW_LABEL : cached ? cached.name : t("focus.role")
  const opened = openDetail("roles", key, () => {
    detail = null
  }, label)
  if (!opened) return false
  const state = createState(key, isNew ? "new" : "edit", cached)
  detail = state
  const host = byId("roles-detail")
  if (host === null) return true
  loadingView(host, { recent: !isNew })
  const optionsTask = ensureRoleOptions()
    .then((options) => ({ options, error: "" }))
    .catch((error) => ({ options: null, error: messageOf(error) }))
  const roleTask = isNew || cached !== null ? Promise.resolve({ role: cached, error: "" }) : loadRole(key)
  const machinesTask = loadMachinesForPolicy()
  const [optionResult, roleResult, machineResult] = await Promise.all([optionsTask, roleTask, machinesTask])
  if (detail !== state) return true
  if (!isNew && roleResult.role === null) {
    const reason = roleResult.error === "" ? t("roles.role-not-found-2") : t("roles.failed-to-load-role-details-0", [roleResult.error])
    renderStateError(host, reason, () => void openRoleDetail(key))
    return true
  }
  const role = isNew ? blankRole() : roleResult.role
  state.role = role
  if (!isNew) setDetailTitle(role.name)
  state.options = optionResult.options
  state.optionsError = optionResult.error
  state.machines = machineResult.machines
  state.machinesError = machineResult.error
  state.policy = normalizePolicy(role.machinePolicy !== undefined ? role.machinePolicy : state.policy)
  state.legacyPolicy = role.legacyPolicy === true || role.machinePolicy === undefined || (role.machinePolicy === null && !isNew)
  state.explicitMachines = isNew || Array.isArray(role.machines)
  state.selectedMachines = new Set(selectedMachinesFrom(state, role))
  if (state.explicitMachines) syncExplicitPolicy(state)
  state.form = { name: role.name, description: role.description, workdir: role.workdir, systemPrompt: role.systemPrompt }
  state.selected = selectedOf(role)
  clearLoading(host)
  fill(host, [buildForm(state)])
  return true
}

function renderForm(state) {
  const host = byId("roles-detail")
  if (host === null) return
  clearLoading(host)
  fill(host, [buildForm(state)])
}

function buildField(labelText, control) {
  const field = el("label", "role-field")
  field.append(el("span", "role-label", labelText), control)
  return field
}

function clearValidation(state) {
  if (state.error === t("capabilities.name-cannot-be-empty")) setFormError(state, "")
}

function buildTextInput(state, field, placeholder, maxLength) {
  const input = el("input", "roles-input")
  input.type = "text"
  input.name = field
  input.value = state.form[field]
  input.placeholder = placeholder
  input.autocomplete = "off"
  input.spellcheck = false
  input.maxLength = maxLength
  input.addEventListener("input", () => {
    state.form[field] = input.value
    input.classList.remove("is-invalid")
    clearValidation(state)
    if (field === "workdir") updateDerived(state)
  })
  state.refs[field] = input
  return input
}

function buildPromptInput(state) {
  const input = el("textarea", "roles-input role-prompt-input")
  input.name = "systemPrompt"
  input.rows = 8
  input.maxLength = 32000
  input.value = state.form.systemPrompt
  input.placeholder = t("roles.describe-the-instructions-and-boundaries-thi")
  input.spellcheck = false
  input.addEventListener("input", () => {
    state.form.systemPrompt = input.value
  })
  state.refs.systemPrompt = input
  return input
}

function mergedOptions(state, key) {
  const merged = []
  const seen = new Set()
  for (const option of state.options ? state.options[key] : []) {
    if (seen.has(option.name)) continue
    seen.add(option.name)
    merged.push(option)
  }
  for (const name of state.selected[key]) {
    if (seen.has(name)) continue
    seen.add(name)
    merged.push({ name, description: "", missing: true })
  }
  return merged
}

function orderedNames(state, key) {
  const names = []
  const seen = new Set()
  for (const option of state.options ? state.options[key] : []) {
    if (!state.selected[key].has(option.name) || seen.has(option.name)) continue
    seen.add(option.name)
    names.push(option.name)
  }
  for (const name of state.selected[key]) {
    if (seen.has(name)) continue
    names.push(name)
  }
  return names
}

function knownNames(state, key) {
  const names = new Set()
  for (const option of state.options ? state.options[key] : []) names.add(option.name)
  return names
}

function invalidNames(state, key) {
  const known = knownNames(state, key)
  return [...state.selected[key]].filter((name) => !known.has(name))
}

function updateGroup(state, key) {
  const ref = state.refs.groups[key]
  if (!ref) return
  const count = state.selected[key].size
  ref.count.textContent = count > 0 ? t("roles.0-selected", [count]) : t("roles.none-selected")
  ref.clear.hidden = count === 0
  ref.clearInvalid.hidden = invalidNames(state, key).length === 0
}

function clearInvalidGroup(state, key) {
  const invalid = new Set(invalidNames(state, key))
  for (const name of invalid) state.selected[key].delete(name)
  for (const row of state.refs.inputs[key] ?? []) {
    if (!invalid.has(row.name)) continue
    row.input.checked = false
    if (row.label) row.label.classList.remove("is-selected")
  }
  updateGroup(state, key)
}

function clearGroup(state, key) {
  state.selected[key] = new Set()
  for (const row of state.refs.inputs[key] ?? []) {
    row.input.checked = false
    if (row.label) row.label.classList.remove("is-selected")
  }
  updateGroup(state, key)
}

function optionMeta(option) {
  const missing = option.missing === true
  if (!missing && !optionHasMeta(option)) return null
  const meta = el("span", "role-option-meta")
  if (missing) {
    meta.append(el("span", "role-option-state is-missing", t("roles.resource-not-found")))
    return meta
  }
  meta.append(el("span", `role-option-state ${healthClass(option)}`, optionHealth(option)))
  if (typeof option.source === "string" && option.source !== "") {
    meta.append(el("span", "role-source", sourceLabel(option.source)))
  }
  return meta
}

function optionRow(state, spec, option) {
  const label = el("label", "role-option")
  if (option.missing === true) label.classList.add("is-missing")
  if (option.status === "disabled" || option.enabled === false) label.classList.add("is-disabled")
  const input = el("input", "role-check role-check-input")
  input.type = "checkbox"
  input.name = spec.key
  input.value = option.name
  input.checked = state.selected[spec.key].has(option.name)
  const text = el("span", "role-option-text")
  text.append(el("span", "role-option-name", option.name))
  if (option.description !== "") text.append(el("span", "role-option-desc", option.description))
  const meta = optionMeta(option)
  if (meta !== null) text.append(meta)
  label.append(input, text)
  input.addEventListener("change", () => {
    if (input.checked) state.selected[spec.key].add(option.name)
    else state.selected[spec.key].delete(option.name)
    label.classList.toggle("is-selected", input.checked)
    updateGroup(state, spec.key)
  })
  label.classList.toggle("is-selected", input.checked)
  return { label, row: { name: option.name, input, label } }
}

function buildGroup(state, spec) {
  const group = el("section", "role-group")
  group.setAttribute("aria-label", spec.label)
  const head = el("div", "role-group-head")
  const meta = el("span", "role-group-meta")
  const count = el("span", "role-group-count")
  const clearInvalid = el("button", "role-clear-invalid", t("roles.remove-invalid-items"))
  clearInvalid.type = "button"
  clearInvalid.hidden = true
  const clear = el("button", "role-clear", t("roles.clear"))
  clear.type = "button"
  meta.append(count, clearInvalid, clear)
  head.append(el("h3", "role-group-title", spec.label), meta)
  const body = el("div", "role-group-body")
  group.append(head, body)
  state.refs.groups[spec.key] = { count, clear, clearInvalid }
  clear.addEventListener("click", () => clearGroup(state, spec.key))
  clearInvalid.addEventListener("click", () => clearInvalidGroup(state, spec.key))
  updateGroup(state, spec.key)
  const options = mergedOptions(state, spec.key)
  if (options.length === 0) {
    body.append(el("p", "panel-empty role-group-empty", spec.empty))
    state.refs.inputs[spec.key] = []
    return group
  }
  const rows = []
  for (const option of options) {
    const built = optionRow(state, spec, option)
    body.append(built.label)
    rows.push(built.row)
  }
  state.refs.inputs[spec.key] = rows
  return group
}

function buildOptionsBlock(state) {
  const wrap = el("div", "role-groups")
  if (state.optionsError !== "") {
    const fail = el("p", "panel-note is-fail role-options-fail")
    fail.setAttribute("role", "alert")
    fail.append(el("span", null, t("roles.failed-to-load-available-resources-0", [state.optionsError])), retryButton(() => void retryOptions(state)))
    wrap.append(fail)
    return wrap
  }
  const warnings = state.options && Array.isArray(state.options.errors) ? state.options.errors : []
  if (warnings.length > 0) wrap.append(el("p", "role-options-warn", warnings.join(t("format.clauseSeparator"))))
  for (const spec of FIELD_KEYS) wrap.append(buildGroup(state, spec))
  return wrap
}

function syncFields(state) {
  const refs = state.refs
  if (refs.name) state.form.name = refs.name.value
  if (refs.description) state.form.description = refs.description.value
  if (refs.workdir) state.form.workdir = refs.workdir.value
  if (refs.systemPrompt) state.form.systemPrompt = refs.systemPrompt.value
}

function syncSelections(state) {
  for (const spec of FIELD_KEYS) {
    const rows = state.refs.inputs[spec.key]
    if (!Array.isArray(rows) || rows.length === 0) continue
    const next = new Set()
    for (const row of rows) if (row.input.checked) next.add(row.name)
    state.selected[spec.key] = next
  }
}

async function retryOptions(state) {
  if (detail !== state) return
  syncFields(state)
  syncSelections(state)
  try {
    const options = await ensureRoleOptions(true)
    if (detail !== state) return
    state.options = options
    state.optionsError = ""
  } catch (error) {
    if (detail !== state) return
    state.optionsError = messageOf(error)
  }
  renderForm(state)
}

export function setFormError(state, message) {
  state.error = message === undefined || message === null ? "" : String(message)
  const node = state.refs.error
  if (!node) return
  node.hidden = state.error === ""
  node.textContent = state.error
}

function savedRole(state, saved, payload) {
  const raw = saved !== null && typeof saved === "object" ? saved : {}
  const missingId = raw.id === undefined || raw.id === null || raw.id === ""
  return normalizeRole({
    ...raw,
    id: missingId && state.mode === "edit" ? state.key : raw.id,
    name: typeof raw.name === "string" && raw.name !== "" ? raw.name : payload.name,
    description: typeof raw.description === "string" ? raw.description : payload.description,
    workdir: typeof raw.workdir === "string" ? raw.workdir : payload.workdir,
    systemPrompt: typeof raw.systemPrompt === "string" ? raw.systemPrompt : payload.systemPrompt,
    skills: Array.isArray(raw.skills) ? raw.skills : payload.skills,
    mcpServers: Array.isArray(raw.mcpServers) ? raw.mcpServers : payload.mcpServers,
    extensions: Array.isArray(raw.extensions) ? raw.extensions : payload.extensions,
    ...(raw.machines === undefined && Array.isArray(payload.machines) ? { machines: payload.machines } : {}),
    ...(raw.machinePolicy === undefined ? { machinePolicy: payload.machinePolicy } : {}),
  })
}

async function submitForm(state) {
  if (detail !== state || state.saving || state.deleting) return
  syncFields(state)
  syncSelections(state)
  const name = state.form.name.trim()
  if (name === "") {
    setFormError(state, t("capabilities.name-cannot-be-empty"))
    if (state.refs.name) {
      state.refs.name.classList.add("is-invalid")
      if (typeof state.refs.name.focus === "function") state.refs.name.focus()
    }
    return
  }
  syncPolicyInputs(state)
  const policyError = validatePolicy(state.policy, state.machines)
  if (policyError !== "") {
    setFormError(state, policyError)
    return
  }
  if (state.explicitMachines) {
    const unknown = selectedMachineIds(state).find((id) => id !== "local" && !state.machines.some((machine) => machine.id === id && isRemoteMachine(machine)))
    if (unknown !== undefined) {
      setFormError(state, t("roles.fixed-machine-references-a-nonexistent-machi", [unknown]))
      return
    }
  }
  setFormError(state, "")
  state.saving = true
  paintBusy(state)
  const payload = {
    name,
    description: state.form.description.trim(),
    workdir: state.form.workdir.trim(),
    systemPrompt: state.form.systemPrompt,
    skills: orderedNames(state, "skills"),
    mcpServers: orderedNames(state, "mcpServers"),
    extensions: orderedNames(state, "extensions"),
    ...(state.explicitMachines ? { machines: selectedMachineIds(state) } : {}),
    ...(state.legacyPolicy && state.policy.machines.mode === "local-only" ? {} : { machinePolicy: payloadPolicy(state.policy) }),
  }
  try {
    const saved =
      state.mode === "new"
        ? await request(ROLES_API, { method: "POST", body: payload })
        : await request(`${ROLES_API}/${encodeURIComponent(state.key)}`, { method: "PATCH", body: payload })
    if (detail !== state) return
    applyRole(savedRole(state, saved, payload))
    state.saving = false
    toast(state.mode === "new" ? t("roles.role-created") : t("roles.role-saved"))
    closeDetail()
  } catch (error) {
    if (detail !== state) return
    state.saving = false
    paintBusy(state)
    setFormError(state, t("capabilities.save-failed-0", [messageOf(error)]))
  }
}

async function deleteRole(state) {
  if (detail !== state || state.deleting || state.saving) return
  state.deleting = true
  setFormError(state, "")
  paintBusy(state)
  try {
    await request(`${ROLES_API}/${encodeURIComponent(state.key)}`, { method: "DELETE" })
    if (detail !== state) return
    removeRole(state.key)
    state.deleting = false
    toast(t("roles.role-deleted"))
    closeDetail()
  } catch (error) {
    if (detail !== state) return
    state.deleting = false
    paintBusy(state)
    setFormError(state, t("capabilities.delete-failed-0", [messageOf(error)]))
  }
}

function paintConfirm(state) {
  const refs = state.refs
  if (!refs.confirm) return
  refs.confirm.hidden = !state.confirming
  refs.actions.hidden = state.confirming
}

function paintBusy(state) {
  const refs = state.refs
  if (!refs.save) return
  const busy = state.saving || state.deleting
  refs.save.textContent = state.saving ? t("capabilities.saving") : t("capabilities.save")
  refs.save.disabled = busy
  refs.save.setAttribute("aria-busy", state.saving ? "true" : "false")
  refs.cancel.disabled = busy
  if (refs.delete) refs.delete.disabled = busy
  refs.confirmDelete.textContent = state.deleting ? t("capabilities.deleting") : t("capabilities.delete")
  refs.confirmDelete.disabled = busy
  refs.confirmCancel.disabled = busy
}

function buildFoot(state) {
  const foot = el("div", "role-foot")
  const error = el("p", "panel-note is-fail role-form-error")
  error.setAttribute("role", "alert")
  error.hidden = true
  const confirm = el("div", "role-confirm")
  confirm.hidden = true
  const confirmCancel = el("button", "role-btn role-btn-quiet", t("capabilities.cancel"))
  confirmCancel.type = "button"
  const confirmDelete = el("button", "role-btn role-btn-danger", t("capabilities.delete"))
  confirmDelete.type = "button"
  confirm.append(el("span", "role-confirm-text", t("roles.delete-this-role")), confirmCancel, confirmDelete)
  const actions = el("div", "role-actions")
  let remove = null
  if (state.mode === "edit") {
    remove = el("button", "role-btn role-btn-delete", t("capabilities.delete-2"))
    remove.type = "button"
    remove.addEventListener("click", () => {
      if (state.saving || state.deleting) return
      state.confirming = true
      setFormError(state, "")
      paintConfirm(state)
      if (typeof confirmCancel.focus === "function") confirmCancel.focus()
    })
    actions.append(remove)
  }
  const cancel = el("button", "role-btn role-btn-quiet", t("capabilities.cancel"))
  cancel.type = "button"
  cancel.addEventListener("click", () => {
    if (state.saving || state.deleting) return
    closeDetail()
  })
  const save = el("button", "role-btn role-btn-primary", t("capabilities.save"))
  save.type = "submit"
  actions.append(el("span", "role-actions-spacer"), cancel, save)
  confirmCancel.addEventListener("click", () => {
    if (state.deleting) return
    state.confirming = false
    paintConfirm(state)
  })
  confirmDelete.addEventListener("click", () => void deleteRole(state))
  foot.append(error, confirm, actions)
  state.refs.error = error
  state.refs.confirm = confirm
  state.refs.confirmCancel = confirmCancel
  state.refs.confirmDelete = confirmDelete
  state.refs.actions = actions
  state.refs.delete = remove
  state.refs.cancel = cancel
  state.refs.save = save
  paintConfirm(state)
  return foot
}

function buildConfigSection(state, rerender) {
  const section = el("section", "role-config")
  section.setAttribute("aria-label", t("roles.role-config"))
  section.append(el("h3", "role-config-title", t("roles.role-config")))
  section.append(buildField(t("capabilities.name"), buildTextInput(state, "name", t("roles.e-g-code-reviewer"), 80)))
  section.append(buildField(t("capabilities.description"), buildTextInput(state, "description", t("roles.describe-in-one-sentence-what-this-role-can"), 2000)))
  section.append(buildField(t("roles.default-working-directory"), buildTextInput(state, "workdir", t("roles.e-g-root-code-mqtt-workspace"), 1000)))
  section.append(buildField(t("roles.system-prompt"), buildPromptInput(state)))
  section.append(buildOptionsBlock(state))
  for (const policySection of buildPolicySections(state, rerender)) section.append(policySection)
  return section
}

function buildForm(state) {
  const form = el("form", "role-form")
  form.setAttribute("novalidate", "")
  const body = el("div", "role-form-body")
  const rerenderPolicy = () => {
    syncFields(state)
    syncSelections(state)
    renderForm(state)
  }
  body.append(buildConfigSection(state, rerenderPolicy))
  if (state.mode === "edit") body.append(createRoleFocusesSection(state.role, () => detail === state))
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

setRoleOpener((id) => {
  void openRoleDetail(id)
})

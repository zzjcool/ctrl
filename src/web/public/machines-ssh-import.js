import { t } from "./i18n.js"
import { clearRequestCache, messageOf, request } from "./api.js"
import { MACHINES_API } from "./constants.js"
import { el, fill } from "./web-utils.js"

const SSH_CONFIG_API = `${MACHINES_API}/ssh-config`

function objectOf(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {}
}

function textOf(value) {
  return typeof value === "string" ? value.trim() : ""
}

export function blankSshImport() {
  return { open: false, loading: false, loaded: false, error: "", permissionDenied: false, data: null, notice: "", selectedId: "" }
}

export function blankSshImportFields() {
  return { sshConfigCandidateId: "", sshConfigIdentities: [], sshConfigIdentityIndex: 0 }
}

function normalizeIdentity(raw, index) {
  const value = objectOf(raw)
  return {
    index: typeof value.index === "number" && Number.isInteger(value.index) ? value.index : index,
    basename: textOf(value.basename) || `key-${index}`,
    displayPath: textOf(value.displayPath),
    exists: value.exists === true,
    regularFile: value.regularFile === true,
    readable: value.readable === true,
    modeOk: value.modeOk === true,
  }
}

function normalizeCandidate(raw) {
  const value = objectOf(raw)
  const duplicate = objectOf(value.duplicateOf)
  const identityFiles = Array.isArray(value.identityFiles)
    ? value.identityFiles.map((entry, index) => normalizeIdentity(entry, index))
    : []
  const unsupported = Array.isArray(value.unsupported) ? value.unsupported.map(textOf).filter((entry) => entry !== "") : []
  const issues = Array.isArray(value.issues) ? value.issues.map(textOf).filter((entry) => entry !== "") : []
  const host = textOf(value.host)
  const port = typeof value.port === "number" && Number.isFinite(value.port) ? Math.trunc(value.port) : 22
  return {
    id: textOf(value.id),
    alias: textOf(value.alias),
    name: textOf(value.name) || textOf(value.alias),
    host,
    port,
    user: textOf(value.user),
    auth: value.auth === "key" ? "key" : "agent",
    identitiesOnly: value.identitiesOnly === true,
    identityFiles,
    supported: value.supported === true,
    unsupported,
    issues,
    ...(textOf(duplicate.id) === "" ? {} : { duplicateOf: { id: textOf(duplicate.id), name: textOf(duplicate.name) || textOf(duplicate.id) } }),
  }
}

function normalizeInventory(raw) {
  const value = objectOf(raw)
  const source = objectOf(value.source)
  const candidates = Array.isArray(value.candidates)
    ? value.candidates.map(normalizeCandidate).filter((entry) => entry.id !== "" && entry.alias !== "")
    : []
  const warnings = Array.isArray(value.warnings)
    ? value.warnings.map((entry) => {
        const warning = objectOf(entry)
        return { code: textOf(warning.code), detail: textOf(warning.detail) }
      }).filter((entry) => entry.code !== "")
    : []
  return {
    source: {
      path: textOf(source.path),
      displayPath: textOf(source.displayPath) || "~/.ssh/config",
      exists: source.exists === true,
      readable: source.readable === true,
      errorCode: textOf(source.errorCode),
      container: source.container === true,
    },
    candidates,
    warnings,
  }
}

function focusById(id) {
  if (typeof document === "undefined") return
  const node = document.getElementById(id)
  if (node && typeof node.focus === "function" && !node.disabled) node.focus()
}

function syncDraft(state) {
  if (typeof state.syncDraft === "function") state.syncDraft()
}

function issueText(code) {
  switch (code) {
    case "user-missing": return t("machines.ssh-config-issue-user-missing")
    case "user-invalid": return t("machines.ssh-config-issue-user-invalid")
    case "host-invalid": return t("machines.ssh-config-issue-host-invalid")
    case "port-invalid": return t("machines.ssh-config-issue-port-invalid")
    case "identity-file-missing": return t("machines.ssh-config-issue-identity-missing")
    case "identity-file-invalid": return t("machines.ssh-config-issue-identity-invalid")
    case "identity-file-unreadable": return t("machines.ssh-config-issue-identity-unreadable")
    case "identity-file-permissions": return t("machines.ssh-config-issue-identity-permissions")
    case "identity-file-token-unsupported": return t("machines.ssh-config-issue-identity-token")
    default: return ""
  }
}

function warningText(warning) {
  switch (warning.code) {
    case "wildcard-host": return t("machines.ssh-config-warning-wildcard-0", [warning.detail])
    case "match-ignored": return t("machines.ssh-config-warning-match")
    case "unsupported-directive": return t("machines.ssh-config-warning-unsupported-0", [warning.detail])
    case "include-denied": return t("machines.ssh-config-warning-include-denied-0", [warning.detail])
    case "include-missing": return t("machines.ssh-config-warning-include-missing-0", [warning.detail])
    case "include-cycle": return t("machines.ssh-config-warning-include-cycle-0", [warning.detail])
    case "include-unreadable": return t("machines.ssh-config-warning-include-unreadable-0", [warning.detail])
    case "include-too-large": return t("machines.ssh-config-warning-include-too-large-0", [warning.detail])
    case "include-too-deep": return t("machines.ssh-config-warning-include-too-deep-0", [warning.detail])
    case "include-glob-unsupported": return t("machines.ssh-config-warning-include-glob-unsupported-0", [warning.detail])
    case "too-many-includes": return t("machines.ssh-config-warning-too-many-includes")
    default: return t("machines.ssh-config-warning-generic-0", [warning.detail || warning.code])
  }
}

function authSummary(candidate) {
  if (candidate.identityFiles.length > 0) {
    const names = candidate.identityFiles.map((entry) => entry.basename).join(" · ")
    return t("machines.ssh-config-identity-summary-0", [names])
  }
  return t("machines.use-local-ssh-agent")
}

function sourceText(source) {
  const where = source.path || source.displayPath || "~/.ssh/config"
  if (source.container) return t("machines.ssh-config-container-source", [where])
  return t("machines.ssh-config-source-0", [where])
}

async function loadSshConfig(state, rerender, options = {}) {
  const imp = state.sshImport
  if (imp.loading) return
  syncDraft(state)
  if (options.refresh === true) clearRequestCache()
  imp.loading = true
  imp.error = ""
  imp.permissionDenied = false
  imp.notice = ""
  rerender()
  focusById(options.focusId || "machine-ssh-import-toggle")
  try {
    const raw = await request(SSH_CONFIG_API)
    imp.data = normalizeInventory(raw)
    imp.loaded = true
  } catch (error) {
    imp.data = null
    imp.loaded = false
    const status = error && typeof error.status === "number" ? error.status : 0
    if (status === 401 || status === 403) {
      imp.permissionDenied = true
      imp.error = ""
    } else {
      imp.error = t("machines.ssh-config-load-failed-0", [messageOf(error)])
    }
  } finally {
    imp.loading = false
  }
  rerender()
  focusById(options.focusId || "machine-ssh-import-toggle")
}

function sourceErrorNode(source) {
  if (source.errorCode === "not-found" || (!source.exists && source.errorCode === "")) {
    return el("p", "machine-wizard-note machine-ssh-import-empty", t("machines.ssh-config-not-found-0", [source.displayPath]))
  }
  if (source.errorCode === "too-large") {
    const node = el("p", "panel-note is-fail", t("machines.ssh-config-too-large"))
    node.setAttribute("role", "alert")
    return node
  }
  if (source.readable !== true) {
    const node = el("p", "panel-note is-fail", t("machines.ssh-config-unreadable"))
    node.setAttribute("role", "alert")
    return node
  }
  return null
}

function warningList(warnings) {
  const items = warnings.map(warningText).filter((text) => text !== "")
  const list = el("ul", "machine-ssh-import-notes")
  for (const text of items) list.append(el("li", "machine-wizard-hint machine-ssh-import-note", text))
  return items.length === 0 ? null : list
}

function candidateNode(state, candidate, rerender) {
  const item = el("li", "machine-ssh-import-item")
  const button = el("button", "machine-ssh-candidate")
  button.type = "button"
  button.dataset.candidateId = candidate.id
  button.dataset.supported = candidate.supported ? "true" : "false"
  const selected = state.form.sshConfigCandidateId === candidate.id
  button.setAttribute("aria-pressed", selected ? "true" : "false")
  if (selected) button.classList.add("is-selected")
  if (!candidate.supported) {
    button.disabled = true
    button.setAttribute("aria-disabled", "true")
  }
  const head = el("span", "machine-ssh-candidate-head")
  head.append(el("span", "machine-ssh-candidate-name", candidate.alias))
  head.append(el("span", "machine-ssh-candidate-target", `${candidate.user || "?"}@${candidate.host || "?"}:${candidate.port}`))
  button.append(head, el("span", "machine-ssh-candidate-meta", authSummary(candidate)))
  if (candidate.duplicateOf) {
    button.append(el("span", "machine-ssh-candidate-flag is-warn", t("machines.ssh-config-duplicate-0", [candidate.duplicateOf.name])))
  }
  if (candidate.unsupported.length > 0) {
    button.append(el("span", "machine-ssh-candidate-flag is-fail", t("machines.ssh-config-unsupported-0", [candidate.unsupported.join(", ")])))
  }
  for (const issue of candidate.issues) {
    const text = issueText(issue)
    if (text !== "") button.append(el("span", "machine-ssh-candidate-flag is-warn", text))
  }
  button.addEventListener("click", () => {
    if (!candidate.supported) return
    selectCandidate(state, candidate, rerender)
  })
  item.append(button)
  return item
}

function selectCandidate(state, candidate, rerender) {
  syncDraft(state)
  const form = state.form
  form.name = candidate.name
  form.host = candidate.host
  form.port = String(candidate.port)
  form.username = candidate.user
  form.sshConfigCandidateId = candidate.id
  form.sshConfigIdentities = candidate.identityFiles.map((entry) => ({
    index: entry.index,
    basename: entry.basename,
    displayPath: entry.displayPath,
    exists: entry.exists,
    readable: entry.readable,
    modeOk: entry.modeOk,
  }))
  const usable = candidate.identityFiles.find((entry) => entry.exists && entry.regularFile && entry.readable && entry.modeOk)
  const chosen = usable || candidate.identityFiles[0]
  form.sshConfigIdentityIndex = chosen ? chosen.index : 0
  form.privateKey = ""
  if (usable) {
    form.authType = "ssh-config"
    form.authChoice = "ssh-config"
  } else {
    form.authType = "agent"
    form.authChoice = "agent"
  }
  state.sshImport.selectedId = candidate.id
  state.sshImport.notice = candidate.duplicateOf
    ? t("machines.ssh-config-prefilled-duplicate-0", [candidate.alias, candidate.duplicateOf.name])
    : t("machines.ssh-config-prefilled-0", [candidate.alias])
  rerender()
  focusById("machine-name")
}

function appendActions(panel, state, rerender) {
  const actions = el("div", "machine-ssh-import-actions")
  const refresh = el("button", "machine-btn machine-btn-quiet machine-ssh-import-refresh", t("machines.import-refresh"))
  refresh.type = "button"
  refresh.id = "machine-ssh-import-refresh"
  refresh.disabled = state.sshImport.loading
  refresh.addEventListener("click", () => void loadSshConfig(state, rerender, { refresh: true, focusId: "machine-ssh-import-refresh" }))
  const manual = el("button", "machine-btn machine-btn-quiet machine-ssh-import-manual", t("machines.import-manual-entry"))
  manual.type = "button"
  manual.id = "machine-ssh-import-manual"
  manual.addEventListener("click", () => {
    syncDraft(state)
    state.sshImport.open = false
    rerender()
    focusById("machine-name")
  })
  actions.append(refresh, manual)
  panel.append(actions)
}

function buildPanel(state, rerender) {
  const imp = state.sshImport
  const panel = el("div", "machine-ssh-import-panel")
  panel.id = "machine-ssh-import-panel"
  panel.setAttribute("role", "region")
  panel.setAttribute("aria-label", t("machines.import-from-local-ssh-config"))
  if (imp.loading) {
    const loading = el("p", "machine-wizard-note", t("machines.ssh-config-loading"))
    loading.setAttribute("role", "status")
    panel.append(loading)
    return panel
  }
  if (imp.permissionDenied) {
    const error = el("p", "panel-note is-fail", t("machines.ssh-config-permission-denied"))
    error.setAttribute("role", "alert")
    panel.append(error)
    appendActions(panel, state, rerender)
    return panel
  }
  if (imp.error !== "") {
    const error = el("p", "panel-note is-fail", imp.error)
    error.setAttribute("role", "alert")
    panel.append(error)
    appendActions(panel, state, rerender)
    return panel
  }
  const data = imp.data
  if (!data) return panel
  if (imp.notice !== "") {
    const notice = el("p", "machine-wizard-note machine-ssh-import-notice", imp.notice)
    notice.setAttribute("role", "status")
    panel.append(notice)
  }
  panel.append(el("p", "machine-ssh-import-source", sourceText(data.source)))
  appendActions(panel, state, rerender)
  panel.append(el("p", "machine-wizard-hint", t("machines.ssh-config-import-hint")))
  const sourceError = sourceErrorNode(data.source)
  if (sourceError) panel.append(sourceError)
  const notes = warningList(data.warnings)
  if (notes) panel.append(notes)
  if (data.candidates.length === 0) {
    if (data.source.readable === true) panel.append(el("p", "machine-wizard-note machine-ssh-import-empty", t("machines.ssh-config-no-hosts")))
    return panel
  }
  const list = el("ul", "machine-ssh-import-list")
  fill(list, data.candidates.map((candidate) => candidateNode(state, candidate, rerender)))
  panel.append(list)
  return panel
}

export function sshImportSection(state, rerender) {
  const imp = state.sshImport
  const section = el("section", "machine-ssh-import")
  section.id = "machine-ssh-import"
  section.setAttribute("aria-label", t("machines.import-from-local-ssh-config"))
  const toggle = el("button", "machine-btn machine-ssh-import-toggle", t("machines.import-from-local-ssh-config"))
  toggle.type = "button"
  toggle.id = "machine-ssh-import-toggle"
  toggle.setAttribute("aria-expanded", imp.open ? "true" : "false")
  toggle.setAttribute("aria-controls", "machine-ssh-import-panel")
  toggle.addEventListener("click", () => {
    syncDraft(state)
    imp.open = !imp.open
    if (imp.open && !imp.loaded && !imp.loading) {
      void loadSshConfig(state, rerender, { focusId: "machine-ssh-import-toggle" })
      return
    }
    rerender()
    focusById("machine-ssh-import-toggle")
  })
  section.append(toggle)
  if (imp.open) section.append(buildPanel(state, rerender))
  return section
}

export function sshConfigKeyLabel(state) {
  const identities = Array.isArray(state.form.sshConfigIdentities) ? state.form.sshConfigIdentities : []
  const current = identities.find((entry) => entry.index === state.form.sshConfigIdentityIndex) || identities[0]
  return current && typeof current.basename === "string" ? current.basename : ""
}

export function sshConfigIdentityPicker(state) {
  const identities = Array.isArray(state.form.sshConfigIdentities) ? state.form.sshConfigIdentities : []
  if (identities.length === 0) return undefined
  const wrap = el("div", "machine-ssh-identity-picker")
  wrap.id = "machine-ssh-identity-picker"
  wrap.hidden = state.form.authType !== "ssh-config"
  const label = el("span", "machine-wizard-label", t("machines.ssh-config-identity-file"))
  const select = el("select", "machines-input machines-select machine-ssh-identity-select")
  select.setAttribute("aria-label", t("machines.ssh-config-identity-file"))
  for (const identity of identities) {
    const option = el("option", null, `${identity.basename} — ${identity.displayPath}`)
    option.value = String(identity.index)
    select.append(option)
  }
  select.value = String(state.form.sshConfigIdentityIndex)
  const hint = el("span", "machine-wizard-hint machine-ssh-identity-hint")
  const hintText = (identity) => {
    if (!identity) return ""
    if (!identity.exists || !identity.readable || !identity.modeOk) return t("machines.ssh-config-identity-unusable-short")
    return t("machines.ssh-config-identity-hint-0", [identity.displayPath])
  }
  const selected = () => identities.find((entry) => entry.index === state.form.sshConfigIdentityIndex) || identities[0]
  hint.textContent = hintText(selected())
  select.addEventListener("change", () => {
    const next = Number.parseInt(select.value, 10)
    state.form.sshConfigIdentityIndex = Number.isInteger(next) ? next : 0
    state.form.authType = "ssh-config"
    state.form.authChoice = "ssh-config"
    if (state.refs.authConfig) state.refs.authConfig.checked = true
    if (state.refs.privateKey) state.refs.privateKey.hidden = true
    hint.textContent = hintText(selected())
  })
  state.refs.identitySelect = select
  state.refs.identityPicker = wrap
  wrap.append(label, select, hint)
  return wrap
}

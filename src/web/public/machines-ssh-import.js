import { t } from "./i18n.js"
import { clearRequestCache, messageOf, request } from "./api.js"
import { MACHINES_API } from "./constants.js"
import { el, fill } from "./web-utils.js"
import { normalizeProxy, proxyFieldsFrom } from "./machines-proxy.js"

const SSH_CONFIG_API = `${MACHINES_API}/ssh-config`
const SSH_CONFIG_PARSE_API = `${SSH_CONFIG_API}/parse`
const LOCAL_MAX_BYTES = 128 * 1024

function objectOf(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {}
}

function textOf(value) {
  return typeof value === "string" ? value.trim() : ""
}

function byteLengthOf(value) {
  const text = String(value ?? "")
  if (typeof TextEncoder === "undefined") return text.length
  return new TextEncoder().encode(text).length
}

export function blankSshImport() {
  return {
    open: false, loading: false, loaded: false, error: "", permissionDenied: false, data: null, notice: "", selectedId: "",
    source: "server", localText: "", localFileName: "", localLoading: false, localError: "", localPermissionDenied: false,
    localData: null, localNotice: "", selectedLocalId: "", keyFileName: "", keyError: "",
  }
}

export function blankSshImportFields() {
  return { sshConfigCandidateId: "", sshConfigIdentities: [], sshConfigIdentityIndex: 0 }
}

export function clearSensitiveSshImport(state) {
  const imp = state && state.sshImport
  if (!imp) return
  imp.keyFileName = ""
  imp.keyError = ""
  imp.localText = ""
  imp.localFileName = ""
  imp.localError = ""
  imp.localPermissionDenied = false
  imp.localData = null
  imp.localNotice = ""
  imp.selectedLocalId = ""
}

function normalizeIdentity(raw, index) {
  const value = objectOf(raw)
  const at = typeof value.index === "number" && Number.isInteger(value.index) ? value.index : index
  return {
    index: at,
    path: textOf(value.path),
    basename: textOf(value.basename) || `key-${index}`,
    displayPath: textOf(value.displayPath),
    exists: value.exists === true,
    regularFile: value.regularFile === true,
    readable: value.readable === true,
    modeOk: value.modeOk === true,
    clientOnly: value.clientOnly === true,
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
  const proxy = normalizeProxy(value.proxy)
  return {
    id: textOf(value.id), alias: textOf(value.alias), name: textOf(value.name) || textOf(value.alias),
    host, port, user: textOf(value.user), auth: value.auth === "key" ? "key" : "agent",
    identitiesOnly: value.identitiesOnly === true, identityFiles, supported: value.supported === true,
    unsupported, issues, clientOnly: value.clientOnly === true,
    ...(proxy === undefined ? {} : { proxy }),
    ...(textOf(duplicate.id) === "" ? {} : { duplicateOf: { id: textOf(duplicate.id), name: textOf(duplicate.name) || textOf(duplicate.id) } }),
  }
}

function normalizeInventory(raw) {
  const value = objectOf(raw)
  const source = objectOf(value.source)
  const kind = textOf(source.kind) || "server"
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
      kind, path: textOf(source.path), displayPath: textOf(source.displayPath) || (kind === "server" ? "~/.ssh/config" : ""),
      exists: source.exists === true, readable: source.readable === true, errorCode: textOf(source.errorCode),
      container: source.container === true,
    },
    candidates, warnings,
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

function syncLocalText(state) {
  const node = state.refs && state.refs.localPaste
  if (node && typeof node.value === "string") state.sshImport.localText = node.value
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
    case "identity-file-client": return t("machines.ssh-config-issue-identity-client")
    case "proxy-invalid": return t("machines.ssh-config-issue-proxy-invalid")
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
    case "include-unavailable": return t("machines.ssh-config-warning-include-unavailable-0", [warning.detail])
    case "include-too-large": return t("machines.ssh-config-warning-include-too-large-0", [warning.detail])
    case "include-too-deep": return t("machines.ssh-config-warning-include-too-deep-0", [warning.detail])
    case "include-glob-unsupported": return t("machines.ssh-config-warning-include-glob-unsupported-0", [warning.detail])
    case "too-many-includes": return t("machines.ssh-config-warning-too-many-includes")
    default: return t("machines.ssh-config-warning-generic-0", [warning.detail || warning.code])
  }
}

function authSummary(candidate) {
  if (candidate.identityFiles.length === 0) return t("machines.use-local-ssh-agent")
  const names = candidate.identityFiles.map((entry) => entry.basename).join(" · ")
  return t("machines.ssh-config-identity-summary-0", [names])
}

function sourceText(source) {
  const where = source.path || source.displayPath || "~/.ssh/config"
  if (source.container) return t("machines.ssh-config-container-source", [where])
  return t("machines.ssh-config-source-0", [where])
}

function localSourceText(source, fileName) {
  if (source.kind === "file") {
    return t("machines.ssh-config-local-source-file-0", [fileName || t("machines.ssh-config-local-file-unnamed")])
  }
  return t("machines.ssh-config-local-source-paste")
}

function statusNode(text, className) {
  const node = el("p", className || "machine-wizard-note", text)
  node.setAttribute("role", "status")
  return node
}

function alertNode(text, className) {
  const node = el("p", className || "panel-note is-fail", text)
  node.setAttribute("role", "alert")
  return node
}

function failLocal(state, message, permissionDenied = false) {
  const imp = state.sshImport
  imp.localData = null
  imp.localNotice = ""
  imp.localError = permissionDenied ? "" : message
  imp.localPermissionDenied = permissionDenied === true
  imp.selectedLocalId = ""
}

function clearPrivateKeyState(state) {
  state.form.privateKey = ""
  state.sshImport.keyFileName = ""
  state.sshImport.keyError = ""
  if (state.refs && state.refs.privateKey) state.refs.privateKey.value = ""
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

async function parseLocalText(state, rerender, text, origin, fileName, focusId) {
  const imp = state.sshImport
  if (imp.localLoading) return
  syncDraft(state)
  syncLocalText(state)
  if (origin === "paste") imp.localText = text
  const value = String(text ?? "")
  if (value.trim() === "") {
    failLocal(state, t("machines.error-ssh-config-text-empty"))
    rerender()
    focusById(focusId)
    return
  }
  if (byteLengthOf(value) > LOCAL_MAX_BYTES) {
    failLocal(state, t("machines.error-ssh-config-text-too-large"))
    rerender()
    focusById(focusId)
    return
  }
  imp.localLoading = true
  imp.localError = ""
  imp.localPermissionDenied = false
  imp.localData = null
  imp.localNotice = ""
  imp.selectedLocalId = ""
  if (origin === "file") imp.localFileName = fileName
  rerender()
  focusById("machine-ssh-import-toggle")
  try {
    const raw = await request(SSH_CONFIG_PARSE_API, { method: "POST", body: { text: value, origin } })
    imp.localData = normalizeInventory(raw)
    if (origin === "paste") imp.localFileName = ""
  } catch (error) {
    const status = error && typeof error.status === "number" ? error.status : 0
    if (status === 401 || status === 403) failLocal(state, "", true)
    else failLocal(state, t("machines.ssh-config-local-parse-failed-0", [messageOf(error)]))
  } finally {
    imp.localLoading = false
  }
  rerender()
  focusById(focusId)
}

async function onLocalFileChange(state, rerender, input) {
  const imp = state.sshImport
  if (imp.localLoading) return
  const file = input.files && input.files[0]
  if (!file) return
  syncDraft(state)
  syncLocalText(state)
  const name = typeof file.name === "string" && file.name !== "" ? file.name : t("machines.ssh-config-local-file-unnamed")
  imp.localFileName = name
  if (file.size > LOCAL_MAX_BYTES) {
    failLocal(state, t("machines.error-ssh-config-text-too-large"))
    rerender()
    focusById("machine-ssh-local-file")
    return
  }
  let text = ""
  try {
    text = await file.text()
  } catch {
    failLocal(state, t("machines.ssh-config-local-file-read-failed"))
    rerender()
    focusById("machine-ssh-local-file")
    return
  }
  await parseLocalText(state, rerender, text, "file", name, "machine-ssh-local-file")
}

function updateKeyFileMessage(state) {
  const refs = state.refs || {}
  const imp = state.sshImport
  if (refs.privateKeyFileName) {
    refs.privateKeyFileName.textContent = imp.keyFileName === "" ? "" : t("machines.private-key-file-selected-0", [imp.keyFileName])
    refs.privateKeyFileName.hidden = imp.keyFileName === ""
  }
  if (refs.privateKeyFileError) {
    refs.privateKeyFileError.textContent = imp.keyError
    refs.privateKeyFileError.hidden = imp.keyError === ""
  }
}

export function syncPrivateKeyFileVisibility(state, visible) {
  const refs = state && state.refs ? state.refs : {}
  const show = visible === true
  if (refs.privateKeyFileArea) refs.privateKeyFileArea.hidden = !show
  if (refs.privateKeyFile) refs.privateKeyFile.hidden = !show
}

function applyKeyFile(state, file, text) {
  const form = state.form
  const imp = state.sshImport
  form.privateKey = text
  form.authType = "key"
  form.authChoice = "key"
  imp.keyFileName = typeof file.name === "string" && file.name !== "" ? file.name : "key"
  imp.keyError = ""
  const refs = state.refs || {}
  if (refs.privateKey) {
    refs.privateKey.value = text
    refs.privateKey.hidden = false
  }
  if (refs.authLocal) refs.authLocal.checked = false
  if (refs.authKey) refs.authKey.checked = true
  if (refs.authAgent) refs.authAgent.checked = false
  if (refs.authConfig) refs.authConfig.checked = false
  if (refs.identityPicker) refs.identityPicker.hidden = true
  syncPrivateKeyFileVisibility(state, true)
  updateKeyFileMessage(state)
}

async function onPrivateKeyFileChange(state, input) {
  const file = input.files && input.files[0]
  if (!file) return
  if (file.size > LOCAL_MAX_BYTES) {
    state.sshImport.keyError = t("machines.error-ssh-config-identity-too-large")
    updateKeyFileMessage(state)
    return
  }
  let text = ""
  try {
    text = await file.text()
  } catch {
    state.sshImport.keyError = t("machines.error-ssh-config-identity-read-failed")
    updateKeyFileMessage(state)
    return
  }
  if (text.trim() === "") {
    state.sshImport.keyError = t("machines.error-ssh-config-identity-empty")
    updateKeyFileMessage(state)
    return
  }
  applyKeyFile(state, file, text)
}

export function privateKeyFilePicker(state) {
  const imp = state.sshImport
  const area = el("div", "machine-private-key-file-area")
  area.id = "machine-private-key-file-area"
  const hidden = state.form.authType !== "key"
  area.hidden = hidden
  const label = el("label", "machine-wizard-label machine-private-key-file-label", t("machines.private-key-file-label"))
  label.htmlFor = "machine-private-key-file"
  const input = el("input", "machines-input machine-private-key-file-input")
  input.type = "file"
  input.id = "machine-private-key-file"
  input.hidden = hidden
  input.addEventListener("change", () => {
    void onPrivateKeyFileChange(state, input)
  })
  const name = el("p", "machine-wizard-hint machine-private-key-file-name")
  name.id = "machine-private-key-file-name"
  const hint = el("p", "machine-wizard-hint machine-private-key-file-hint", t("machines.private-key-file-hint"))
  const error = el("p", "panel-note is-fail machine-private-key-file-error")
  error.id = "machine-private-key-file-error"
  error.setAttribute("role", "alert")
  Object.assign(state.refs, { privateKeyFile: input, privateKeyFileArea: area, privateKeyFileName: name, privateKeyFileError: error })
  updateKeyFileMessage(state)
  area.append(label, input, name, hint, error)
  return area
}

function sourceErrorNode(state, rerender, source) {
  if (source.errorCode === "not-found" || (!source.exists && source.errorCode === "")) {
    const wrap = el("div", "machine-ssh-import-empty")
    wrap.id = "machine-ssh-import-empty"
    wrap.append(el("p", "machine-wizard-note machine-ssh-import-empty-text", t("machines.ssh-config-not-found-0", [source.displayPath])))
    const cta = el("button", "machine-btn machine-btn-quiet machine-ssh-import-local-cta", t("machines.ssh-config-local-cta"))
    cta.type = "button"
    cta.id = "machine-ssh-import-local-cta"
    cta.addEventListener("click", () => switchSource(state, rerender, "local", "machine-ssh-local-file"))
    wrap.append(cta)
    return wrap
  }
  if (source.errorCode === "too-large") return alertNode(t("machines.ssh-config-too-large"))
  if (source.readable !== true) return alertNode(t("machines.ssh-config-unreadable"))
  return null
}

function warningList(warnings) {
  const items = warnings.map(warningText).filter((text) => text !== "")
  const list = el("ul", "machine-ssh-import-notes")
  for (const text of items) list.append(el("li", "machine-wizard-hint machine-ssh-import-note", text))
  return items.length === 0 ? null : list
}

function candidateNode(state, candidate, rerender, mode) {
  const item = el("li", "machine-ssh-import-item")
  const button = el("button", "machine-ssh-candidate")
  button.type = "button"
  button.dataset.candidateId = candidate.id
  button.dataset.supported = candidate.supported ? "true" : "false"
  const selectedId = mode === "local" ? state.sshImport.selectedLocalId : state.sshImport.selectedId
  const selected = selectedId === candidate.id
  button.setAttribute("aria-pressed", selected ? "true" : "false")
  if (selected) button.classList.add("is-selected")
  if (!candidate.supported) {
    button.disabled = true
    button.setAttribute("aria-disabled", "true")
  }
  const head = el("span", "machine-ssh-candidate-head")
  head.append(el("span", "machine-ssh-candidate-name", candidate.alias), el("span", "machine-ssh-candidate-target", `${candidate.user || "?"}@${candidate.host || "?"}:${candidate.port}`))
  button.append(head, el("span", "machine-ssh-candidate-meta", authSummary(candidate)))
  if (candidate.duplicateOf) {
    button.append(el("span", "machine-ssh-candidate-flag is-warn", t("machines.ssh-config-duplicate-0", [candidate.duplicateOf.name])))
  }
  if (candidate.unsupported.length > 0) {
    button.append(el("span", "machine-ssh-candidate-flag is-fail", t("machines.ssh-config-unsupported-0", [candidate.unsupported.join(", ")])))
  }
  if (candidate.proxy) {
    const label = candidate.proxy.type === "jump"
      ? t("machines.proxy-jump-summary", [candidate.proxy.jump])
      : t("machines.proxy-command-summary")
    button.append(el("span", "machine-ssh-candidate-flag machine-ssh-candidate-proxy", label))
  }
  for (const issue of candidate.issues) {
    const text = issueText(issue)
    if (text !== "") button.append(el("span", "machine-ssh-candidate-flag is-warn", text))
  }
  button.addEventListener("click", () => {
    if (!candidate.supported) return
    if (mode === "local") selectLocalCandidate(state, candidate, rerender)
    else selectCandidate(state, candidate, rerender)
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
  Object.assign(form, proxyFieldsFrom(candidate.proxy))
  form.sshConfigCandidateId = candidate.id
  form.sshConfigIdentities = candidate.identityFiles.map((entry) => ({
    index: entry.index, basename: entry.basename, displayPath: entry.displayPath,
    exists: entry.exists, readable: entry.readable, modeOk: entry.modeOk,
  }))
  const usable = candidate.identityFiles.find((entry) => entry.exists && entry.regularFile && entry.readable && entry.modeOk)
  const chosen = usable || candidate.identityFiles[0]
  form.sshConfigIdentityIndex = chosen ? chosen.index : 0
  clearPrivateKeyState(state)
  form.authType = usable ? "ssh-config" : "agent"
  form.authChoice = form.authType
  state.sshImport.selectedId = candidate.id
  state.sshImport.selectedLocalId = ""
  state.sshImport.localNotice = ""
  state.sshImport.notice = candidate.duplicateOf
    ? t("machines.ssh-config-prefilled-duplicate-0", [candidate.alias, candidate.duplicateOf.name])
    : t("machines.ssh-config-prefilled-0", [candidate.alias])
  rerender()
  focusById("machine-name")
}

function selectLocalCandidate(state, candidate, rerender) {
  syncDraft(state)
  syncLocalText(state)
  const form = state.form
  form.name = candidate.name
  form.host = candidate.host
  form.port = String(candidate.port)
  form.username = candidate.user
  Object.assign(form, proxyFieldsFrom(candidate.proxy))
  form.sshConfigCandidateId = ""
  form.sshConfigIdentities = []
  form.sshConfigIdentityIndex = 0
  clearPrivateKeyState(state)
  form.authType = candidate.identityFiles.length > 0 ? "key" : "agent"
  form.authChoice = form.authType
  state.sshImport.selectedLocalId = candidate.id
  state.sshImport.selectedId = ""
  state.sshImport.notice = ""
  state.sshImport.localNotice = candidate.duplicateOf
    ? t("machines.ssh-config-local-prefilled-duplicate-0", [candidate.alias, candidate.duplicateOf.name])
    : t("machines.ssh-config-local-prefilled-0", [candidate.alias])
  rerender()
  focusById("machine-name")
}

function switchSource(state, rerender, source, focusId) {
  syncDraft(state)
  syncLocalText(state)
  state.sshImport.source = source === "local" ? "local" : "server"
  rerender()
  focusById(focusId)
}

function sourceButton(state, rerender, source) {
  const active = state.sshImport.source === source
  const button = el("button", "machine-btn machine-btn-quiet machine-ssh-import-source-btn")
  button.type = "button"
  button.id = `machine-ssh-import-source-${source}`
  button.textContent = t(source === "local" ? "machines.ssh-config-source-local" : "machines.ssh-config-source-server")
  button.setAttribute("aria-pressed", active ? "true" : "false")
  if (active) button.classList.add("is-selected")
  button.addEventListener("click", () => switchSource(state, rerender, source, button.id))
  return button
}

function sourceSwitcher(state, rerender) {
  const group = el("div", "machine-ssh-import-sources")
  group.setAttribute("role", "group")
  group.setAttribute("aria-label", t("machines.ssh-config-source-switch"))
  group.append(sourceButton(state, rerender, "server"), sourceButton(state, rerender, "local"))
  return group
}

function manualEntry(state, rerender) {
  const manual = el("button", "machine-btn machine-btn-quiet machine-ssh-import-manual", t("machines.import-manual-entry"))
  manual.type = "button"
  manual.id = "machine-ssh-import-manual"
  manual.addEventListener("click", () => {
    syncDraft(state)
    syncLocalText(state)
    state.sshImport.open = false
    rerender()
    focusById("machine-name")
  })
  return manual
}

function appendActions(panel, state, rerender, withRefresh) {
  const actions = el("div", "machine-ssh-import-actions")
  if (withRefresh) {
    const refresh = el("button", "machine-btn machine-btn-quiet machine-ssh-import-refresh", t("machines.import-refresh"))
    refresh.type = "button"
    refresh.id = "machine-ssh-import-refresh"
    refresh.disabled = state.sshImport.loading
    refresh.addEventListener("click", () => void loadSshConfig(state, rerender, { refresh: true, focusId: "machine-ssh-import-refresh" }))
    actions.append(refresh)
  }
  actions.append(manualEntry(state, rerender))
  panel.append(actions)
}

function localFileField(state, rerender) {
  const imp = state.sshImport
  const field = el("div", "machine-ssh-import-field")
  const label = el("label", "machine-wizard-label", t("machines.ssh-config-local-file-label"))
  label.htmlFor = "machine-ssh-local-file"
  const input = el("input", "machines-input machine-ssh-local-file-input")
  input.type = "file"
  input.id = "machine-ssh-local-file"
  input.disabled = imp.localLoading
  input.addEventListener("change", () => {
    void onLocalFileChange(state, rerender, input)
  })
  const name = el("p", "machine-wizard-hint machine-ssh-local-filename")
  name.id = "machine-ssh-local-filename"
  if (imp.localFileName !== "") name.textContent = t("machines.ssh-config-local-file-selected-0", [imp.localFileName])
  else name.hidden = true
  field.append(label, input, name, el("p", "machine-wizard-hint machine-ssh-local-file-hint", t("machines.ssh-config-local-file-hint")))
  return field
}

function localPasteField(state) {
  const imp = state.sshImport
  const field = el("div", "machine-ssh-import-field")
  const label = el("label", "machine-wizard-label", t("machines.ssh-config-local-paste-label"))
  label.htmlFor = "machine-ssh-local-paste"
  const paste = el("textarea", "machines-input machines-key-input machine-ssh-local-paste")
  paste.id = "machine-ssh-local-paste"
  paste.rows = 6
  paste.spellcheck = false
  paste.autocomplete = "off"
  paste.placeholder = t("machines.ssh-config-local-paste-placeholder")
  paste.setAttribute("aria-label", t("machines.ssh-config-local-paste-label"))
  paste.value = imp.localText
  const sync = () => {
    imp.localText = paste.value
  }
  paste.addEventListener("input", sync)
  paste.addEventListener("change", sync)
  state.refs.localPaste = paste
  field.append(label, paste)
  return field
}

function localActions(state, rerender) {
  const imp = state.sshImport
  const actions = el("div", "machine-ssh-import-actions")
  const parse = el("button", "machine-btn machine-btn-primary machine-ssh-local-parse", t("machines.ssh-config-local-parse"))
  parse.type = "button"
  parse.id = "machine-ssh-local-parse"
  parse.disabled = imp.localLoading
  parse.addEventListener("click", () => {
    const node = state.refs && state.refs.localPaste
    const text = node && typeof node.value === "string" ? node.value : imp.localText
    void parseLocalText(state, rerender, text, "paste", "", "machine-ssh-local-parse")
  })
  actions.append(parse, manualEntry(state, rerender))
  return actions
}

function appendLocalResults(panel, state, rerender) {
  const imp = state.sshImport
  const data = imp.localData
  if (!data) return
  if (imp.localNotice !== "") panel.append(statusNode(imp.localNotice, "machine-wizard-note machine-ssh-import-notice"))
  panel.append(el("p", "machine-ssh-import-source machine-ssh-local-source", localSourceText(data.source, imp.localFileName)))
  panel.append(el("p", "machine-wizard-hint", t("machines.ssh-config-import-hint")))
  const notes = warningList(data.warnings)
  if (notes) panel.append(notes)
  if (data.candidates.length === 0) {
    panel.append(el("p", "machine-wizard-note machine-ssh-import-empty machine-ssh-local-empty", t("machines.ssh-config-local-no-hosts")))
    return
  }
  const list = el("ul", "machine-ssh-import-list")
  fill(list, data.candidates.map((candidate) => candidateNode(state, candidate, rerender, "local")))
  panel.append(list)
}

function buildLocalBody(panel, state, rerender) {
  const imp = state.sshImport
  panel.append(el("p", "machine-wizard-hint machine-ssh-local-intro", t("machines.ssh-config-local-intro")))
  panel.append(localFileField(state, rerender), localPasteField(state))
  panel.append(localActions(state, rerender))
  if (imp.localLoading) {
    const status = statusNode(t("machines.ssh-config-local-loading"), "machine-wizard-note machine-ssh-local-status")
    status.id = "machine-ssh-local-status"
    panel.append(status)
  }
  if (imp.localPermissionDenied) {
    const error = alertNode(t("machines.ssh-config-local-permission-denied"), "panel-note is-fail machine-ssh-local-error")
    error.id = "machine-ssh-local-error"
    panel.append(error)
  } else if (imp.localError !== "") {
    const error = alertNode(imp.localError, "panel-note is-fail machine-ssh-local-error")
    error.id = "machine-ssh-local-error"
    panel.append(error)
  }
  appendLocalResults(panel, state, rerender)
}

function buildServerPanel(panel, state, rerender) {
  const imp = state.sshImport
  if (imp.loading) {
    panel.append(statusNode(t("machines.ssh-config-loading")))
    return
  }
  if (imp.permissionDenied) {
    panel.append(alertNode(t("machines.ssh-config-permission-denied")))
    appendActions(panel, state, rerender, false)
    return
  }
  if (imp.error !== "") {
    panel.append(alertNode(imp.error))
    appendActions(panel, state, rerender, false)
    return
  }
  const data = imp.data
  if (!data) return
  if (imp.notice !== "") panel.append(statusNode(imp.notice, "machine-wizard-note machine-ssh-import-notice"))
  panel.append(el("p", "machine-ssh-import-source", sourceText(data.source)))
  appendActions(panel, state, rerender, true)
  panel.append(el("p", "machine-wizard-hint", t("machines.ssh-config-import-hint")))
  const sourceError = sourceErrorNode(state, rerender, data.source)
  if (sourceError) panel.append(sourceError)
  const notes = warningList(data.warnings)
  if (notes) panel.append(notes)
  if (data.candidates.length === 0) {
    if (data.source.readable === true && !sourceError) panel.append(el("p", "machine-wizard-note machine-ssh-import-empty", t("machines.ssh-config-no-hosts")))
    return
  }
  const list = el("ul", "machine-ssh-import-list")
  fill(list, data.candidates.map((candidate) => candidateNode(state, candidate, rerender, "server")))
  panel.append(list)
}

function buildPanel(state, rerender) {
  const panel = el("div", "machine-ssh-import-panel")
  panel.id = "machine-ssh-import-panel"
  panel.setAttribute("role", "region")
  panel.setAttribute("aria-label", t("machines.import-from-local-ssh-config"))
  panel.append(sourceSwitcher(state, rerender))
  if (state.sshImport.source === "local") buildLocalBody(panel, state, rerender)
  else buildServerPanel(panel, state, rerender)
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
    if (imp.open && imp.source === "server" && !imp.loaded && !imp.loading) {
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
    if (state.refs.authLocal) state.refs.authLocal.checked = false
    if (state.refs.authConfig) state.refs.authConfig.checked = true
    if (state.refs.privateKey) state.refs.privateKey.hidden = true
    syncPrivateKeyFileVisibility(state, false)
    hint.textContent = hintText(selected())
  })
  state.refs.identitySelect = select
  state.refs.identityPicker = wrap
  wrap.append(label, select, hint)
  return wrap
}

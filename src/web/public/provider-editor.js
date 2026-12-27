import { t } from "./i18n.js"
import { el } from "./web-utils.js"
import { iconMarkup } from "./icons.js"
import { createModelPicker } from "./provider-model-picker.js"
import {
  PROTOCOLS,
  textOf,
  parseHeaderLines,
  parseTimeoutField,
  isHttpUrl,
  headerLinesOf,
  fieldWrap,
  makeInput,
  makeTextarea,
  makeProtocolSelect,
  makeSwitchField,
  providerDisplayName,
} from "./provider-util.js"

export function createProviderEditor(api) {
  const ctx = { api, state: api.state, refs: null, picker: null, copyTimer: null }
  return {
    render: (provider) => renderEditor(ctx, provider),
    updateChrome: () => updateChrome(ctx),
    setFeedback: (text, kind) => setEditorFeedback(ctx, text, kind),
    readFields: (provider, requireName) => readFields(ctx, provider, requireName),
    dirty: (provider) => editorDirty(ctx, provider),
    hasRefs: () => ctx.refs !== null,
    snapshot: () => snapshotEditor(ctx),
    restore: (snapshot) => restoreEditor(ctx, snapshot),
  }
}

function applyEditorFeedback(ctx) {
  const { refs, state } = ctx
  if (!refs || !refs.feedback) return
  refs.feedback.className = `provider-feedback${state.feedbackKind ? ` is-${state.feedbackKind}` : ""}`
  refs.feedback.textContent = state.feedback
  refs.feedback.hidden = state.feedback === ""
}

function setEditorFeedback(ctx, text, kind) {
  ctx.state.feedback = text
  ctx.state.feedbackKind = kind || ""
  applyEditorFeedback(ctx)
}

function updateKeyUi(ctx, provider) {
  const { refs, state } = ctx
  if (!refs) return
  const { apiKey: keyInput, keyStatus, keyHint, keyClear, keyToggle, keyChange } = refs
  const configured = provider.apiKey.configured
  const pending = state.pendingClearKey
  const masked = provider.apiKey.masked || t("providers.configured")
  keyInput.placeholder = pending
    ? t("providers.saving-will-clear-the-stored-api-key")
    : configured
      ? t("providers.configured-0-leave-blank-to-keep-it-unchange", [masked])
      : t("providers.not-configured-enter-a-new-api-key-optional")
  keyInput.type = keyToggle.getAttribute("aria-pressed") === "true" ? "text" : "password"
  keyStatus.textContent = pending ? t("providers.clear-api-key-after-saving") : configured ? t("providers.configured-0", [masked]) : t("providers.api-key-not-configured")
  keyStatus.classList.toggle("is-warn", pending)
  keyStatus.classList.toggle("is-off", !configured && !pending)
  keyHint.textContent = provider.apiKey.envOverride ? t("providers.overridden-by-environment-variable-2") : provider.apiKey.source === "env" ? t("providers.source-environment-variable") : configured ? t("providers.source-config") : t("providers.source-not-configured")
  keyHint.classList.toggle("is-warn", provider.apiKey.envOverride)
  keyClear.disabled = !configured || pending || state.busy
  keyClear.textContent = pending ? t("providers.clear-requested") : t("providers.clear-api-key")
  if (keyChange) keyChange.textContent = configured ? t("providers.change-api-key") : t("providers.configure-api-key")
}

function markEditing(ctx, provider) {
  if (ctx.state.mode !== "editing" && ctx.state.mode !== "testing") {
    ctx.state.mode = "editing"
    setEditorFeedback(ctx, "", "")
    updateChrome(ctx)
  }
  if (provider) updateKeyUi(ctx, provider)
}

function readConnectionFields(ctx, provider, requireName) {
  const { refs } = ctx
  if (!refs) return { error: t("providers.editor-is-not-open") }
  const name = refs.name.value.trim()
  if (requireName && name === "") return { error: t("providers.enter-an-endpoint-name") }
  const baseUrl = refs.baseUrl.value.trim()
  if (baseUrl === "") return { error: t("providers.enter-the-endpoint-address-baseurl") }
  if (!isHttpUrl(baseUrl)) return { error: t("providers.endpoint-url-must-be-an-http-or-https-url") }
  const timeout = parseTimeoutField(refs.timeout.value)
  if (timeout.error) return { error: timeout.error }
  const parsedHeaders = parseHeaderLines(refs.headers.value)
  if (parsedHeaders.error) return { error: parsedHeaders.error }
  return {
    name,
    protocol: refs.protocol.value,
    baseUrl,
    headers: parsedHeaders.headers,
    timeout,
    rawKey: refs.apiKey.value.trim(),
  }
}

function connectionBody(ctx, provider) {
  const connection = readConnectionFields(ctx, provider, false)
  if (connection.error) return { error: connection.error }
  const body = {
    id: provider.id,
    protocol: connection.protocol,
    baseUrl: connection.baseUrl,
    headers: connection.headers,
  }
  if (connection.rawKey !== "") body.apiKey = connection.rawKey
  if (connection.timeout.value !== undefined) body.timeoutMs = connection.timeout.value
  return { body }
}

function readFields(ctx, provider, requireName) {
  const connection = readConnectionFields(ctx, provider, requireName)
  if (connection.error) return { error: connection.error }
  const models = ctx.state.draftModels.slice()
  const selected = textOf(ctx.refs.defaultModel.value).trim()
  if (models.length === 0 && selected !== "") return { error: t("providers.the-default-model-must-be-selected-from-the") }
  if (models.length > 0 && !models.includes(selected)) return { error: t("providers.select-a-default-model-from-the-model-list") }
  const builtinDefault =
    requireName === true &&
    Boolean(provider) &&
    (provider.id === "any-endpoint" || provider.id === "ctrl-pi") &&
    provider.name === "默认接入点" &&
    connection.name === providerDisplayName(provider)
  const payload = {
    id: provider.id,
    name: requireName ? (builtinDefault ? provider.name : connection.name) : provider.name,
    protocol: connection.protocol,
    baseUrl: connection.baseUrl,
    headers: connection.headers,
    models,
    defaultModel: models.length > 0 ? selected : "",
    enabled: ctx.refs.enabled.checked === true,
    default: ctx.refs.isDefault.checked === true,
  }
  if (connection.timeout.value !== undefined) payload.timeoutMs = connection.timeout.value
  if (connection.rawKey !== "") payload.apiKey = connection.rawKey
  if (ctx.state.pendingClearKey) payload.clearApiKey = true
  return { payload, rawKey: connection.rawKey }
}

function editorDirty(ctx, provider) {
  const { refs, state, api } = ctx
  if (!refs) return false
  if (state.pendingClearKey) return true
  if (refs.name.value.trim() !== providerDisplayName(provider)) return true
  if (refs.protocol.value !== provider.protocol) return true
  if (refs.baseUrl.value.trim() !== provider.baseUrl) return true
  if (refs.apiKey.value.trim() !== "") return true
  if (refs.headers.value.trim() !== headerLinesOf(provider.headers).trim()) return true
  if (textOf(refs.timeout.value).trim() !== (typeof provider.timeoutMs === "number" ? String(provider.timeoutMs) : "")) return true
  if (refs.defaultModel.value.trim() !== provider.defaultModel) return true
  if (refs.enabled.checked !== provider.enabled) return true
  if (refs.isDefault.checked !== api.isDefault(provider)) return true
  return state.draftModels.join("\n") !== provider.models.map((model) => model.id).join("\n")
}

function copyText(text) {
  const fallback = () => {
    try {
      const area = document.createElement("textarea")
      area.className = "provider-copy-proxy provider-textarea"
      area.value = text
      area.setAttribute("readonly", "")
      document.body.appendChild(area)
      if (typeof area.select === "function") area.select()
      const ok = typeof document.execCommand === "function" ? document.execCommand("copy") : false
      area.remove()
      return Boolean(ok)
    } catch {
      return false
    }
  }
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      return navigator.clipboard.writeText(text).then(() => true, () => fallback())
    }
  } catch {}
  return Promise.resolve(fallback())
}

function copyEndpoint(ctx, provider) {
  const refs = ctx.refs
  const text = refs ? refs.baseUrl.value.trim() || provider.baseUrl : provider.baseUrl
  const label = refs ? refs.copyLabel : null
  void copyText(text).then((ok) => {
    if (label) {
      label.textContent = ok ? t("tools.copied") : t("focus.copy-failed")
      if (ctx.copyTimer) clearTimeout(ctx.copyTimer)
      ctx.copyTimer = setTimeout(() => { label.textContent = t("tools.copy") }, 1600)
    }
    setEditorFeedback(ctx, ok ? t("providers.endpoint-copied") : t("providers.copy-failed-please-copy-manually"), ok ? "" : "error")
  })
}

function buildEditorHead(provider, api) {
  const head = el("div", "provider-editor-head")
  const titleWrap = el("div", "provider-editor-title")
  const nameSpan = el("span", "provider-editor-name", providerDisplayName(provider))
  nameSpan.id = "provider-editor-name"
  const defaultBadge = el("span", "provider-default-tag", t("providers.default"))
  defaultBadge.id = "provider-editor-default-badge"
  defaultBadge.hidden = !api.isDefault(provider)
  const modeNote = el("span", "provider-mode-note", t("providers.unsaved"))
  modeNote.id = "provider-editor-mode-note"
  modeNote.hidden = true
  titleWrap.append(nameSpan, defaultBadge, modeNote)
  const statusWrap = el("div", "provider-status-line")
  const statusDot = el("span", "provider-dot")
  statusDot.id = "provider-status-dot"
  statusDot.setAttribute("aria-hidden", "true")
  const statusText = el("span", "provider-status-text")
  statusText.id = "provider-status-text"
  statusWrap.append(statusDot, statusText)
  head.append(titleWrap, statusWrap)
  return { head, modeNote, statusDot, statusText, defaultBadge }
}

function buildIdentityFields(fields, provider) {
  const nameInput = makeInput("provider-name", "text", providerDisplayName(provider), { required: true, placeholder: t("providers.provider-name") })
  fields.append(fieldWrap(t("providers.provider-name"), nameInput))
  const idInput = makeInput("provider-id", "text", provider.id, { readOnly: true })
  fields.append(fieldWrap("ID", idInput, t("providers.id-cannot-be-changed-after-creation")))
  const protocolSelect = makeProtocolSelect(provider.protocol)
  fields.append(fieldWrap(t("providers.protocol"), protocolSelect))
  const baseUrlInput = makeInput("provider-baseurl", "url", provider.baseUrl, { required: true, placeholder: "https://api.example.com/v1" })
  const baseRow = el("div", "provider-input-row")
  const copyBtn = el("button", "provider-btn provider-copy-btn", "")
  copyBtn.type = "button"
  copyBtn.id = "provider-copy-endpoint"
  copyBtn.setAttribute("aria-label", t("providers.copy-endpoint"))
  const copyIcon = el("span", "icon")
  copyIcon.setAttribute("aria-hidden", "true")
  copyIcon.innerHTML = iconMarkup("copy")
  const copyLabel = el("span", "provider-copy-label", t("tools.copy"))
  copyLabel.id = "provider-copy-label"
  copyBtn.append(copyIcon, copyLabel)
  baseRow.append(baseUrlInput, copyBtn)
  fields.append(fieldWrap(t("providers.endpoint-base-url"), baseRow, null, baseUrlInput.id))
  return { nameInput, idInput, protocolSelect, baseUrlInput, copyBtn, copyLabel }
}

function buildKeyField(fields) {
  const keyField = el("div", "provider-field")
  const keyLabel = el("label", "provider-field-label", "API Key")
  keyLabel.setAttribute("for", "provider-apikey")
  const keyRow = el("div", "provider-input-row")
  const keyInput = makeInput("provider-apikey", "password", "", { placeholder: t("providers.enter-api-key-optional") })
  keyInput.setAttribute("autocomplete", "off")
  const keyToggle = el("button", "provider-icon-btn")
  keyToggle.type = "button"
  keyToggle.id = "provider-key-toggle"
  keyToggle.setAttribute("aria-label", t("onboarding.show-api-key"))
  keyToggle.setAttribute("aria-pressed", "false")
  keyToggle.innerHTML = iconMarkup("eye")
  keyRow.append(keyInput, keyToggle)
  const keyActions = el("div", "provider-key-actions")
  const keyStatus = el("span", "provider-key-status")
  keyStatus.id = "provider-key-status"
  const keyChange = el("button", "provider-link", t("providers.change-api-key"))
  keyChange.type = "button"
  keyChange.id = "provider-key-change"
  const keyClear = el("button", "provider-link danger", t("providers.clear-api-key"))
  keyClear.type = "button"
  keyClear.id = "provider-key-clear"
  const keyHint = el("span", "provider-key-hint")
  keyHint.id = "provider-key-hint"
  keyActions.append(keyStatus, keyChange, keyClear, keyHint)
  keyField.append(keyLabel, keyRow, keyActions)
  fields.append(keyField)
  return { keyInput, keyToggle, keyStatus, keyChange, keyClear, keyHint }
}

function buildSwitchFields(fields, provider, api) {
  const enabledField = makeSwitchField(t("capabilities.enable"), "provider-enabled", provider.enabled, false, provider.enabled ? t("providers.enabled") : t("providers.not-enabled"))
  const enabledLabel = enabledField.textNode
  fields.append(enabledField.field)
  const currentDefault = api.isDefault(provider)
  const defaultField = makeSwitchField(t("providers.set-as-default"), "provider-default", currentDefault, currentDefault, currentDefault ? t("providers.current-default") : t("providers.set-as-default"))
  const defaultLabel = defaultField.textNode
  fields.append(defaultField.field)
  return { enabledField, enabledLabel, defaultField, defaultLabel }
}

function buildExtraFields(fields, provider) {
  const headersInput = makeTextarea("provider-headers", headerLinesOf(provider.headers), t("providers.one-per-line-key-value"))
  fields.append(fieldWrap(t("providers.headers-key-value-per-line"), headersInput))
  const timeoutInput = makeInput("provider-timeout", "number", typeof provider.timeoutMs === "number" ? String(provider.timeoutMs) : "", { placeholder: "1000-600000", min: "1000", max: "600000", step: "1" })
  fields.append(fieldWrap(t("providers.timeout-ms-optional"), timeoutInput))
  return { headers: headersInput, timeout: timeoutInput }
}

function buildEditorActions(form) {
  const feedback = el("p", "provider-feedback", "")
  feedback.id = "provider-feedback"
  feedback.setAttribute("role", "status")
  feedback.setAttribute("aria-live", "polite")
  feedback.hidden = true
  const actions = el("div", "provider-actions")
  const actionButtons = el("div", "provider-action-buttons")
  const testBtn = el("button", "provider-btn", t("machines.test-connection"))
  testBtn.type = "button"
  testBtn.id = "provider-test"
  testBtn.dataset.action = "test"
  const cancelBtn = el("button", "provider-btn", t("capabilities.cancel"))
  cancelBtn.type = "button"
  cancelBtn.id = "provider-cancel"
  cancelBtn.dataset.action = "cancel"
  cancelBtn.hidden = true
  const saveBtn = el("button", "provider-btn provider-btn-primary", t("providers.save-changes"))
  saveBtn.type = "submit"
  saveBtn.id = "provider-save"
  saveBtn.dataset.action = "save"
  const deleteBtn = el("button", "provider-btn provider-delete-btn", t("providers.delete-provider"))
  deleteBtn.type = "button"
  deleteBtn.id = "provider-delete"
  deleteBtn.dataset.action = "delete"
  actionButtons.append(testBtn, cancelBtn, saveBtn, deleteBtn)
  const secondary = el("div", "provider-secondary-actions")
  const makeDefaultBtn = el("button", "provider-link", t("providers.set-as-default"))
  makeDefaultBtn.type = "button"
  makeDefaultBtn.id = "provider-make-default"
  makeDefaultBtn.dataset.action = "default"
  const toggleBtn = el("button", "provider-link", t("capabilities.disable"))
  toggleBtn.type = "button"
  toggleBtn.id = "provider-toggle"
  toggleBtn.dataset.action = "toggle"
  secondary.append(makeDefaultBtn, toggleBtn)
  actions.append(feedback, actionButtons, secondary)
  form.append(actions)
  return {
    feedback, actions, test: testBtn, cancel: cancelBtn, save: saveBtn,
    del: deleteBtn, makeDefault: makeDefaultBtn, toggle: toggleBtn,
  }
}

function resetEditorFeedback(ctx, provider) {
  markEditing(ctx, provider)
  ctx.state.feedback = ""
  ctx.state.feedbackKind = ""
  applyEditorFeedback(ctx)
}

function bindFieldEvents(ctx, provider, refs, copyBtn) {
  const dirty = () => resetEditorFeedback(ctx, provider)
  for (const input of [refs.name, refs.protocol, refs.baseUrl, refs.headers, refs.timeout]) {
    input.addEventListener("input", dirty)
    input.addEventListener("change", dirty)
  }
  copyBtn.addEventListener("click", () => copyEndpoint(ctx, provider))
  refs.enabled.addEventListener("change", () => {
    refs.enabledLabel.textContent = refs.enabled.checked ? t("providers.enabled") : t("providers.not-enabled")
    dirty()
  })
  refs.isDefault.addEventListener("change", () => {
    refs.defaultLabel.textContent = refs.isDefault.checked ? t("providers.current-default") : t("providers.set-as-default")
    dirty()
  })
}

function bindKeyEvents(ctx, provider, refs) {
  const state = ctx.state
  const keyInput = refs.apiKey
  const keyToggle = refs.keyToggle
  keyInput.addEventListener("input", () => {
    if (keyInput.value.trim() !== "") state.pendingClearKey = false
    resetEditorFeedback(ctx, provider)
    updateKeyUi(ctx, provider)
  })
  keyInput.addEventListener("change", () => {
    resetEditorFeedback(ctx, provider)
    updateKeyUi(ctx, provider)
  })
  keyToggle.addEventListener("click", () => {
    const showing = keyToggle.getAttribute("aria-pressed") === "true"
    keyToggle.setAttribute("aria-pressed", showing ? "false" : "true")
    keyToggle.setAttribute("aria-label", showing ? t("onboarding.show-api-key") : t("onboarding.hide-api-key"))
    keyToggle.innerHTML = iconMarkup(showing ? "eye" : "eye-off")
    keyInput.type = showing ? "password" : "text"
  })
  refs.keyChange.addEventListener("click", () => {
    keyInput.value = ""
    state.pendingClearKey = false
    keyInput.focus()
    resetEditorFeedback(ctx, provider)
    updateKeyUi(ctx, provider)
  })
  refs.keyClear.addEventListener("click", () => ctx.api.onClearKey(provider))
}

function bindActionEvents(ctx, provider, refs) {
  const api = ctx.api
  refs.form.addEventListener("submit", (event) => {
    if (event && typeof event.preventDefault === "function") event.preventDefault()
    api.onSave(provider)
  })
  refs.cancel.addEventListener("click", () => api.onCancel())
  refs.test.addEventListener("click", () => api.onTest(provider))
  refs.del.addEventListener("click", () => api.onDelete(provider))
  refs.makeDefault.addEventListener("click", () => api.onMakeDefault(provider))
  refs.toggle.addEventListener("click", () => api.onToggle(provider))
}

function buildEditor(ctx, provider) {
  const api = ctx.api
  const form = el("form", "provider-form")
  form.id = "provider-form"
  form.noValidate = true
  form.setAttribute("novalidate", "")
  const headNodes = buildEditorHead(provider, api)
  form.append(headNodes.head)
  const fields = el("div", "provider-fields")
  const identity = buildIdentityFields(fields, provider)
  const keyNodes = buildKeyField(fields)
  const switches = buildSwitchFields(fields, provider, api)
  const picker = createModelPicker(ctx, provider, {
    markEditing: () => markEditing(ctx, provider),
    connectionPayload: () => connectionBody(ctx, provider),
    updateChrome: () => updateChrome(ctx),
  })
  ctx.picker = picker
  fields.append(picker.modelField, picker.defaultField)
  const optionNodes = buildExtraFields(fields, provider)
  form.append(fields)
  const actionNodes = buildEditorActions(form)
  const refs = {
    form,
    name: identity.nameInput,
    id: identity.idInput,
    protocol: identity.protocolSelect,
    baseUrl: identity.baseUrlInput,
    copyLabel: identity.copyLabel,
    apiKey: keyNodes.keyInput,
    keyToggle: keyNodes.keyToggle,
    keyStatus: keyNodes.keyStatus,
    keyChange: keyNodes.keyChange,
    keyClear: keyNodes.keyClear,
    keyHint: keyNodes.keyHint,
    enabled: switches.enabledField.input,
    enabledLabel: switches.enabledLabel,
    isDefault: switches.defaultField.input,
    defaultLabel: switches.defaultLabel,
    modelChips: picker.refs.modelChips,
    modelCount: picker.refs.modelCount,
    modelSearch: picker.refs.modelSearch,
    refresh: picker.refs.refresh,
    refreshLabel: picker.refs.refreshLabel,
    modelStatus: picker.refs.modelStatus,
    refreshError: picker.refs.refreshError,
    refreshErrorText: picker.refs.refreshErrorText,
    retry: picker.refs.retry,
    options: picker.refs.options,
    optionsEmpty: picker.refs.optionsEmpty,
    modelMessage: picker.refs.message,
    customDetails: picker.refs.customDetails,
    modelAddInput: picker.refs.modelAddInput,
    addModelButton: picker.refs.addModelButton,
    customError: picker.refs.customError,
    defaultModel: picker.refs.defaultModel,
    defaultModelHint: picker.refs.defaultModelHint,
    headers: optionNodes.headers,
    timeout: optionNodes.timeout,
    feedback: actionNodes.feedback,
    actions: actionNodes.actions,
    test: actionNodes.test,
    cancel: actionNodes.cancel,
    save: actionNodes.save,
    del: actionNodes.del,
    makeDefault: actionNodes.makeDefault,
    toggle: actionNodes.toggle,
    modeNote: headNodes.modeNote,
    statusDot: headNodes.statusDot,
    statusText: headNodes.statusText,
    defaultBadge: headNodes.defaultBadge,
  }
  ctx.refs = refs
  bindFieldEvents(ctx, provider, refs, identity.copyBtn)
  bindKeyEvents(ctx, provider, refs)
  bindActionEvents(ctx, provider, refs)
  updateKeyUi(ctx, provider)
  return { form, refs }
}

function updateChrome(ctx) {
  const { refs, state, api } = ctx
  if (!refs) return
  const provider = api.getProvider()
  if (!provider) return
  const node = api.getNode()
  if (node) node.dataset.mode = state.mode
  const busy = state.busy
  const testing = state.mode === "testing"
  refs.cancel.hidden = !(state.mode === "editing" || state.mode === "error")
  refs.modeNote.hidden = state.mode !== "editing"
  refs.save.disabled = busy || testing
  refs.test.disabled = busy || testing
  refs.test.setAttribute("aria-busy", testing ? "true" : "false")
  refs.test.textContent = testing ? t("machines.testing") : t("machines.test-connection")
  if (refs.del) refs.del.disabled = busy || testing
  if (refs.refresh) refs.refresh.disabled = busy || testing || state.modelLoading === true
  if (refs.toggle) {
    refs.toggle.disabled = busy || testing
    refs.toggle.textContent = provider.enabled ? t("capabilities.disable") : t("capabilities.enable")
  }
  if (refs.makeDefault) {
    refs.makeDefault.disabled = busy || testing || !provider.enabled
    refs.makeDefault.hidden = api.isDefault(provider) || !provider.enabled
  }
  refs.enabledLabel.textContent = provider.enabled ? t("providers.enabled") : t("providers.not-enabled")
  refs.defaultLabel.textContent = api.isDefault(provider) ? t("providers.current-default") : t("providers.set-as-default")
  refs.defaultBadge.hidden = !api.isDefault(provider)
  const status = testing
    ? { tone: "warn", text: t("providers.testing") }
    : state.mode === "error"
      ? { tone: "fail", text: t("providers.invalid-endpoint") }
      : api.status(provider)
  refs.statusDot.className = `provider-dot is-${status.tone}`
  refs.statusText.textContent = status.text
  api.updateRowStatus(provider)
  updateKeyUi(ctx, provider)
  applyEditorFeedback(ctx)
}

function snapshotEditor(ctx) {
  const { refs, state, api } = ctx
  if (!refs) return null
  const provider = api.getProvider()
  const shownName = provider ? providerDisplayName(provider) : ""
  const name = refs.name.value
  return {
    name,
    nameUntouched: Boolean(provider && shownName !== provider.name && name.trim() === shownName),
    protocol: refs.protocol.value,
    baseUrl: refs.baseUrl.value,
    apiKey: refs.apiKey.value,
    headers: refs.headers.value,
    timeout: refs.timeout.value,
    enabled: refs.enabled.checked === true,
    isDefault: refs.isDefault.checked === true,
    draftModels: state.draftModels.slice(),
    pendingClearKey: state.pendingClearKey,
    mode: state.mode,
    picker: ctx.picker ? ctx.picker.snapshot() : null,
  }
}

function restoreEditor(ctx, snapshot) {
  const { refs, state, api } = ctx
  if (!refs || !snapshot) return
  const provider = api.getProvider()
  refs.name.value = snapshot.nameUntouched && provider ? providerDisplayName(provider) : snapshot.name
  refs.protocol.value = snapshot.protocol
  refs.baseUrl.value = snapshot.baseUrl
  refs.apiKey.value = snapshot.apiKey
  refs.headers.value = snapshot.headers
  refs.timeout.value = snapshot.timeout
  refs.enabled.checked = snapshot.enabled === true
  refs.isDefault.checked = snapshot.isDefault === true
  state.draftModels = snapshot.draftModels.slice()
  state.pendingClearKey = snapshot.pendingClearKey === true
  state.mode = snapshot.mode === "editing" ? "editing" : "default"
  state.feedback = ""
  state.feedbackKind = ""
  if (ctx.picker) ctx.picker.restore(snapshot.picker)
  if (provider) updateKeyUi(ctx, provider)
  updateChrome(ctx)
}

function renderEditor(ctx, provider) {
  const { api, state } = ctx
  state.modelLoading = false
  const node = api.getNode()
  if (!node) return
  if (!state.editorOpen || !provider) {
    node.hidden = true
    node.replaceChildren()
    ctx.refs = null
    ctx.picker = null
    node.dataset.mode = "closed"
    return
  }
  ctx.refs = null
  ctx.picker = null
  state.draftModels = provider.models.map((model) => model.id)
  node.hidden = false
  node.dataset.provider = provider.id
  node.dataset.mode = state.mode
  const built = buildEditor(ctx, provider)
  node.replaceChildren(built.form)
  updateChrome(ctx)
}

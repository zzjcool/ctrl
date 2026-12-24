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
} from "./provider-util.js"

export function createProviderEditor(api) {
  const ctx = { api, state: api.state, refs: null, copyTimer: null }
  return {
    render: (provider) => renderEditor(ctx, provider),
    updateChrome: () => updateChrome(ctx),
    setFeedback: (text, kind) => setEditorFeedback(ctx, text, kind),
    readFields: (provider, requireName) => readFields(ctx, provider, requireName),
    dirty: (provider) => editorDirty(ctx, provider),
    hasRefs: () => ctx.refs !== null,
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
  const masked = provider.apiKey.masked || "已配置"
  keyInput.placeholder = pending
    ? "保存后将清除已保存密钥"
    : configured
      ? `已配置 ${masked}，留空保持不变`
      : "未配置，输入新 API Key（可选）"
  keyInput.type = keyToggle.getAttribute("aria-pressed") === "true" ? "text" : "password"
  keyStatus.textContent = pending ? "保存后清除密钥" : configured ? `已配置 · ${masked}` : "密钥未配置"
  keyStatus.classList.toggle("is-warn", pending)
  keyStatus.classList.toggle("is-off", !configured && !pending)
  keyHint.textContent = provider.apiKey.envOverride ? "环境变量覆盖" : provider.apiKey.source === "env" ? "来源：环境变量" : configured ? "来源：配置" : "来源：未配置"
  keyHint.classList.toggle("is-warn", provider.apiKey.envOverride)
  keyClear.disabled = !configured || pending || state.busy
  keyClear.textContent = pending ? "已请求清除" : "清除密钥"
  if (keyChange) keyChange.textContent = configured ? "更换密钥" : "配置密钥"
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
  if (!refs) return { error: "编辑器未打开" }
  const name = refs.name.value.trim()
  if (requireName && name === "") return { error: "请填写接入点名称" }
  const baseUrl = refs.baseUrl.value.trim()
  if (baseUrl === "") return { error: "请填写接入点地址（baseUrl）" }
  if (!isHttpUrl(baseUrl)) return { error: "接入点地址必须是 http 或 https URL" }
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
  if (models.length === 0 && selected !== "") return { error: "默认模型必须从模型列表中选择" }
  if (models.length > 0 && !models.includes(selected)) return { error: "请选择模型列表中的默认模型" }
  const payload = {
    id: provider.id,
    name: requireName ? connection.name : provider.name,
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
  if (refs.name.value.trim() !== provider.name) return true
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
      label.textContent = ok ? "已复制" : "复制失败"
      if (ctx.copyTimer) clearTimeout(ctx.copyTimer)
      ctx.copyTimer = setTimeout(() => { label.textContent = "复制" }, 1600)
    }
    setEditorFeedback(ctx, ok ? "已复制接入点" : "复制失败，请手动复制", ok ? "" : "error")
  })
}

function buildEditorHead(provider, api) {
  const head = el("div", "provider-editor-head")
  const titleWrap = el("div", "provider-editor-title")
  const nameSpan = el("span", "provider-editor-name", provider.name)
  nameSpan.id = "provider-editor-name"
  const defaultBadge = el("span", "provider-default-tag", "默认")
  defaultBadge.id = "provider-editor-default-badge"
  defaultBadge.hidden = !api.isDefault(provider)
  const modeNote = el("span", "provider-mode-note", "未保存")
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
  const nameInput = makeInput("provider-name", "text", provider.name, { required: true, placeholder: "供应商名称" })
  fields.append(fieldWrap("供应商名称", nameInput))
  const idInput = makeInput("provider-id", "text", provider.id, { readOnly: true })
  fields.append(fieldWrap("ID", idInput, "ID 创建后不可修改"))
  const protocolSelect = makeProtocolSelect(provider.protocol)
  fields.append(fieldWrap("协议", protocolSelect))
  const baseUrlInput = makeInput("provider-baseurl", "url", provider.baseUrl, { required: true, placeholder: "https://api.example.com/v1" })
  const baseRow = el("div", "provider-input-row")
  const copyBtn = el("button", "provider-btn provider-copy-btn", "")
  copyBtn.type = "button"
  copyBtn.id = "provider-copy-endpoint"
  copyBtn.setAttribute("aria-label", "复制接入点")
  const copyIcon = el("span", "icon")
  copyIcon.setAttribute("aria-hidden", "true")
  copyIcon.innerHTML = iconMarkup("copy")
  const copyLabel = el("span", "provider-copy-label", "复制")
  copyLabel.id = "provider-copy-label"
  copyBtn.append(copyIcon, copyLabel)
  baseRow.append(baseUrlInput, copyBtn)
  fields.append(fieldWrap("接入点 Base URL", baseRow, null, baseUrlInput.id))
  return { nameInput, idInput, protocolSelect, baseUrlInput, copyBtn, copyLabel }
}

function buildKeyField(fields) {
  const keyField = el("div", "provider-field")
  const keyLabel = el("label", "provider-field-label", "API Key")
  keyLabel.setAttribute("for", "provider-apikey")
  const keyRow = el("div", "provider-input-row")
  const keyInput = makeInput("provider-apikey", "password", "", { placeholder: "输入 API Key（可选）" })
  keyInput.setAttribute("autocomplete", "off")
  const keyToggle = el("button", "provider-icon-btn")
  keyToggle.type = "button"
  keyToggle.id = "provider-key-toggle"
  keyToggle.setAttribute("aria-label", "显示密钥")
  keyToggle.setAttribute("aria-pressed", "false")
  keyToggle.innerHTML = iconMarkup("eye")
  keyRow.append(keyInput, keyToggle)
  const keyActions = el("div", "provider-key-actions")
  const keyStatus = el("span", "provider-key-status")
  keyStatus.id = "provider-key-status"
  const keyChange = el("button", "provider-link", "更换密钥")
  keyChange.type = "button"
  keyChange.id = "provider-key-change"
  const keyClear = el("button", "provider-link danger", "清除密钥")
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
  const enabledField = makeSwitchField("启用", "provider-enabled", provider.enabled, false, provider.enabled ? "已启用" : "未启用")
  const enabledLabel = enabledField.textNode
  fields.append(enabledField.field)
  const currentDefault = api.isDefault(provider)
  const defaultField = makeSwitchField("设为默认", "provider-default", currentDefault, currentDefault, currentDefault ? "当前默认" : "设为默认")
  const defaultLabel = defaultField.textNode
  fields.append(defaultField.field)
  return { enabledField, enabledLabel, defaultField, defaultLabel }
}

function buildExtraFields(fields, provider) {
  const headersInput = makeTextarea("provider-headers", headerLinesOf(provider.headers), "每行一个：Key: Value")
  fields.append(fieldWrap("请求头（每行 Key: Value）", headersInput))
  const timeoutInput = makeInput("provider-timeout", "number", typeof provider.timeoutMs === "number" ? String(provider.timeoutMs) : "", { placeholder: "1000-600000", min: "1000", max: "600000", step: "1" })
  fields.append(fieldWrap("超时（毫秒，可选）", timeoutInput))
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
  const testBtn = el("button", "provider-btn", "测试连接")
  testBtn.type = "button"
  testBtn.id = "provider-test"
  testBtn.dataset.action = "test"
  const cancelBtn = el("button", "provider-btn", "取消")
  cancelBtn.type = "button"
  cancelBtn.id = "provider-cancel"
  cancelBtn.dataset.action = "cancel"
  cancelBtn.hidden = true
  const saveBtn = el("button", "provider-btn provider-btn-primary", "保存更改")
  saveBtn.type = "submit"
  saveBtn.id = "provider-save"
  saveBtn.dataset.action = "save"
  const deleteBtn = el("button", "provider-btn provider-delete-btn", "删除供应商")
  deleteBtn.type = "button"
  deleteBtn.id = "provider-delete"
  deleteBtn.dataset.action = "delete"
  actionButtons.append(testBtn, cancelBtn, saveBtn, deleteBtn)
  const secondary = el("div", "provider-secondary-actions")
  const makeDefaultBtn = el("button", "provider-link", "设为默认")
  makeDefaultBtn.type = "button"
  makeDefaultBtn.id = "provider-make-default"
  makeDefaultBtn.dataset.action = "default"
  const toggleBtn = el("button", "provider-link", "停用")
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
    refs.enabledLabel.textContent = refs.enabled.checked ? "已启用" : "未启用"
    dirty()
  })
  refs.isDefault.addEventListener("change", () => {
    refs.defaultLabel.textContent = refs.isDefault.checked ? "当前默认" : "设为默认"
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
    keyToggle.setAttribute("aria-label", showing ? "显示密钥" : "隐藏密钥")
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
  refs.test.textContent = testing ? "测试中…" : "测试连接"
  if (refs.del) refs.del.disabled = busy || testing
  if (refs.refresh) refs.refresh.disabled = busy || testing || state.modelLoading === true
  if (refs.toggle) {
    refs.toggle.disabled = busy || testing
    refs.toggle.textContent = provider.enabled ? "停用" : "启用"
  }
  if (refs.makeDefault) {
    refs.makeDefault.disabled = busy || testing || !provider.enabled
    refs.makeDefault.hidden = api.isDefault(provider) || !provider.enabled
  }
  refs.enabledLabel.textContent = provider.enabled ? "已启用" : "未启用"
  refs.defaultLabel.textContent = api.isDefault(provider) ? "当前默认" : "设为默认"
  refs.defaultBadge.hidden = !api.isDefault(provider)
  const status = testing
    ? { tone: "warn", text: "正在测试…" }
    : state.mode === "error"
      ? { tone: "fail", text: "接入点无效" }
      : api.status(provider)
  refs.statusDot.className = `provider-dot is-${status.tone}`
  refs.statusText.textContent = status.text
  api.updateRowStatus(provider)
  updateKeyUi(ctx, provider)
  applyEditorFeedback(ctx)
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
    node.dataset.mode = "closed"
    return
  }
  ctx.refs = null
  state.draftModels = provider.models.map((model) => model.id)
  node.hidden = false
  node.dataset.provider = provider.id
  node.dataset.mode = state.mode
  const built = buildEditor(ctx, provider)
  node.replaceChildren(built.form)
  updateChrome(ctx)
}

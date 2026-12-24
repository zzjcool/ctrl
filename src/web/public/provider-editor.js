import { el } from "./web-utils.js"
import { iconMarkup } from "./icons.js"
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

function modelsUi(ctx, provider) {
  const { refs, state } = ctx
  if (!refs) return
  const { modelChips, modelCount, modelOptions, defaultModelInput } = refs
  const chips = []
  for (const id of state.draftModels) {
    const chip = el("span", "provider-chip")
    chip.append(el("span", "provider-chip-id", id))
    const remove = el("button", "provider-chip-remove")
    remove.type = "button"
    remove.dataset.model = id
    remove.setAttribute("aria-label", `移除模型 ${id}`)
    remove.innerHTML = iconMarkup("x")
    remove.addEventListener("click", () => {
      state.draftModels = state.draftModels.filter((model) => model !== id)
      markEditing(ctx, provider)
      modelsUi(ctx, provider)
    })
    chip.append(remove)
    chips.push(chip)
  }
  if (chips.length === 0) chips.push(el("span", "provider-empty-models", "尚未配置模型"))
  modelChips.replaceChildren(...chips)
  modelCount.textContent = `${state.draftModels.length} 个`
  const options = state.draftModels.map((id) => {
    const option = el("option")
    option.value = id
    return option
  })
  modelOptions.replaceChildren(...options)
  if (defaultModelInput && defaultModelInput.value === "" && state.draftModels[0] !== undefined) {
    defaultModelInput.placeholder = state.draftModels[0]
  }
}

function addDraftModel(ctx, provider) {
  if (!ctx.refs) return
  const raw = textOf(ctx.refs.modelAddInput.value).trim()
  if (raw === "") return
  if (!ctx.state.draftModels.includes(raw)) ctx.state.draftModels.push(raw)
  ctx.refs.modelAddInput.value = ""
  markEditing(ctx, provider)
  modelsUi(ctx, provider)
}

function markEditing(ctx, provider) {
  if (ctx.state.mode !== "editing" && ctx.state.mode !== "testing") {
    ctx.state.mode = "editing"
    setEditorFeedback(ctx, "", "")
    updateChrome(ctx)
  }
  if (provider) updateKeyUi(ctx, provider)
}

function readFields(ctx, provider, requireName) {
  const { refs, state } = ctx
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
  const rawKey = refs.apiKey.value.trim()
  const payload = {
    id: provider.id,
    name: requireName ? name : provider.name,
    protocol: refs.protocol.value,
    baseUrl,
    headers: parsedHeaders.headers,
    models: state.draftModels.slice(),
    defaultModel: refs.defaultModel.value.trim(),
    enabled: refs.enabled.checked === true,
    default: refs.isDefault.checked === true,
  }
  if (timeout.value !== undefined) payload.timeoutMs = timeout.value
  if (rawKey !== "") payload.apiKey = rawKey
  if (state.pendingClearKey) payload.clearApiKey = true
  return { payload, rawKey }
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

function buildModelsField(fields, provider) {
  const modelsField = el("div", "provider-field")
  const modelHead = el("div", "provider-field-label-row")
  const modelsLabel = el("span", "provider-field-label", "模型列表")
  modelsLabel.id = "provider-models-label"
  const modelCount = el("span", "provider-field-hint", `${provider.models.length} 个`)
  modelCount.id = "provider-model-count"
  modelHead.append(modelsLabel, modelCount)
  const modelChips = el("div", "provider-chips")
  modelChips.id = "provider-model-chips"
  modelChips.setAttribute("aria-labelledby", "provider-models-label")
  const addRow = el("div", "provider-input-row")
  const modelAddInput = makeInput("provider-model-add", "text", "", { placeholder: "添加模型 ID，如 workbuddy/…" })
  modelAddInput.setAttribute("aria-label", "添加模型 ID")
  const addModelButton = el("button", "provider-btn provider-add-model", "添加")
  addModelButton.type = "button"
  addModelButton.id = "provider-add-model"
  addRow.append(modelAddInput, addModelButton)
  modelsField.append(modelHead, modelChips, addRow)
  fields.append(modelsField)
  return { modelChips, modelCount, modelAddInput, addModelButton }
}

function buildModelOptionFields(fields, provider) {
  const defaultModelInput = makeInput("provider-default-model", "text", provider.defaultModel, { placeholder: "选择或输入默认模型", list: "provider-model-options" })
  const defaultFieldWrap = fieldWrap("默认模型", defaultModelInput)
  const datalist = el("datalist")
  datalist.id = "provider-model-options"
  defaultFieldWrap.append(datalist)
  fields.append(defaultFieldWrap)
  const headersInput = makeTextarea("provider-headers", headerLinesOf(provider.headers), "每行一个：Key: Value")
  fields.append(fieldWrap("请求头（每行 Key: Value）", headersInput))
  const timeoutInput = makeInput("provider-timeout", "number", typeof provider.timeoutMs === "number" ? String(provider.timeoutMs) : "", { placeholder: "1000-600000", min: "1000", max: "600000", step: "1" })
  fields.append(fieldWrap("超时（毫秒，可选）", timeoutInput))
  return { defaultModelInput, modelOptions: datalist, headers: headersInput, timeout: timeoutInput }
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
  const refreshBtn = el("button", "provider-link", "拉取模型")
  refreshBtn.type = "button"
  refreshBtn.id = "provider-refresh"
  refreshBtn.dataset.action = "refresh"
  const makeDefaultBtn = el("button", "provider-link", "设为默认")
  makeDefaultBtn.type = "button"
  makeDefaultBtn.id = "provider-make-default"
  makeDefaultBtn.dataset.action = "default"
  const toggleBtn = el("button", "provider-link", "停用")
  toggleBtn.type = "button"
  toggleBtn.id = "provider-toggle"
  toggleBtn.dataset.action = "toggle"
  secondary.append(refreshBtn, makeDefaultBtn, toggleBtn)
  actions.append(feedback, actionButtons, secondary)
  form.append(actions)
  return {
    feedback, actions, test: testBtn, cancel: cancelBtn, save: saveBtn,
    del: deleteBtn, refresh: refreshBtn, makeDefault: makeDefaultBtn, toggle: toggleBtn,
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
  for (const input of [refs.name, refs.protocol, refs.baseUrl, refs.headers, refs.timeout, refs.defaultModel]) {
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
  refs.addModelButton.addEventListener("click", () => addDraftModel(ctx, provider))
  refs.modelAddInput.addEventListener("keydown", (event) => {
    if (!event || event.key !== "Enter") return
    if (typeof event.preventDefault === "function") event.preventDefault()
    addDraftModel(ctx, provider)
  })
  refs.form.addEventListener("submit", (event) => {
    if (event && typeof event.preventDefault === "function") event.preventDefault()
    api.onSave(provider)
  })
  refs.cancel.addEventListener("click", () => api.onCancel())
  refs.test.addEventListener("click", () => api.onTest(provider))
  refs.del.addEventListener("click", () => api.onDelete(provider))
  refs.refresh.addEventListener("click", () => api.onRefresh(provider))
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
  const modelNodes = buildModelsField(fields, provider)
  const optionNodes = buildModelOptionFields(fields, provider)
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
    modelChips: modelNodes.modelChips,
    modelCount: modelNodes.modelCount,
    modelAddInput: modelNodes.modelAddInput,
    addModelButton: modelNodes.addModelButton,
    modelOptions: optionNodes.modelOptions,
    defaultModel: optionNodes.defaultModelInput,
    headers: optionNodes.headers,
    timeout: optionNodes.timeout,
    feedback: actionNodes.feedback,
    actions: actionNodes.actions,
    test: actionNodes.test,
    cancel: actionNodes.cancel,
    save: actionNodes.save,
    del: actionNodes.del,
    refresh: actionNodes.refresh,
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
  modelsUi(ctx, provider)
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
  if (refs.refresh) refs.refresh.disabled = busy || testing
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

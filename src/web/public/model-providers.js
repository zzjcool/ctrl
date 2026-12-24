import { apiRoot, messageOf } from "./api.js"
import { el, retryButton } from "./web-utils.js"

const PROVIDERS_API = "/providers"

const PROTOCOLS = [
  { value: "openai-completions", label: "OpenAI Completions" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "anthropic-messages", label: "Anthropic Messages" },
  { value: "google-generative-ai", label: "Google Generative AI" },
]

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/

const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

const providersState = {
  defaultProvider: "",
  envOverrides: { baseUrl: false, apiKey: false },
  providers: [],
  loaded: false,
  loading: false,
  editingId: null,
  editingProvider: null,
  armedDeleteId: "",
  busy: false,
}

let wired = false

let armedButton = null

function byId(id) {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return null
  return document.getElementById(id)
}

function textOf(value) {
  return value === null || value === undefined ? "" : String(value)
}

function setStatus(text) {
  const node = byId("providers-status")
  if (!node) return
  node.textContent = text
  node.hidden = text === ""
}

function hideError() {
  const node = byId("providers-error")
  if (!node) return
  node.replaceChildren()
  node.hidden = true
}

function showError(message, allowRetry) {
  const node = byId("providers-error")
  if (!node) return
  const messageNode = el("span", "providers-error-text", message)
  if (allowRetry === true) node.replaceChildren(messageNode, retryButton(() => { void loadProviders() }))
  else node.replaceChildren(messageNode)
  node.hidden = false
}

function readApiKey(raw) {
  const source = raw && (raw.source === "env" || raw.source === "config") ? raw.source : "none"
  return {
    configured: Boolean(raw && raw.configured === true),
    masked: textOf(raw && raw.masked),
    source,
    envOverride: Boolean(raw && raw.envOverride === true),
  }
}

function readHeaders(raw) {
  const headers = {}
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return headers
  for (const [key, value] of Object.entries(raw)) {
    if (key === "") continue
    headers[key] = textOf(value)
  }
  return headers
}

function readModels(raw) {
  const models = []
  if (!Array.isArray(raw)) return models
  for (const item of raw) {
    if (typeof item === "string") {
      const id = item.trim()
      if (id !== "") models.push({ id })
      continue
    }
    if (!item || typeof item !== "object") continue
    const id = textOf(item.id).trim()
    if (id === "") continue
    const model = { id }
    if (typeof item.name === "string" && item.name !== "") model.name = item.name
    if (typeof item.contextWindow === "number") model.contextWindow = item.contextWindow
    if (typeof item.maxTokens === "number") model.maxTokens = item.maxTokens
    if (typeof item.reasoning === "boolean") model.reasoning = item.reasoning
    models.push(model)
  }
  return models
}

function readProvider(raw) {
  if (!raw || typeof raw !== "object") return null
  const id = textOf(raw.id)
  if (id === "") return null
  const provider = {
    id,
    name: textOf(raw.name) || id,
    protocol: textOf(raw.protocol),
    baseUrl: textOf(raw.baseUrl),
    enabled: raw.enabled === true,
    isDefault: raw.isDefault === true,
    apiKey: readApiKey(raw.apiKey),
    headers: readHeaders(raw.headers),
    models: readModels(raw.models),
    defaultModel: textOf(raw.defaultModel),
  }
  if (typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs)) provider.timeoutMs = raw.timeoutMs
  return provider
}

function applyPayload(data) {
  if (!data || typeof data !== "object") return
  if (Array.isArray(data.providers)) {
    providersState.providers = data.providers.map(readProvider).filter((provider) => provider !== null)
  }
  if (typeof data.defaultProvider === "string") providersState.defaultProvider = data.defaultProvider
  if (data.envOverrides && typeof data.envOverrides === "object") {
    providersState.envOverrides = {
      baseUrl: data.envOverrides.baseUrl === true,
      apiKey: data.envOverrides.apiKey === true,
    }
  }
  providersState.loaded = true
}

function isDefaultOf(provider) {
  return provider.isDefault === true || (providersState.defaultProvider !== "" && provider.id === providersState.defaultProvider)
}

function badge(text, className) {
  return el("span", className ? `provider-badge ${className}` : "provider-badge", text)
}

function keyNode(provider) {
  const apiKey = provider.apiKey
  const wrap = el("span", "provider-key")
  const value = apiKey.configured ? apiKey.masked || "已配置" : "未配置"
  wrap.append(el("span", apiKey.configured ? "provider-key-value" : "provider-key-value is-missing", value))
  const sourceText = apiKey.source === "env" ? "来源：环境变量" : apiKey.source === "config" ? "来源：配置" : "来源：未配置"
  wrap.append(el("span", "provider-key-hint", sourceText))
  if (apiKey.envOverride) wrap.append(el("span", "provider-key-hint is-warn", "环境变量覆盖"))
  return wrap
}

function metaRow(label, content, valueClass) {
  const row = el("div", "provider-meta-row")
  const dd = el("dd", valueClass || "provider-meta-value")
  if (typeof content === "string") dd.textContent = content
  else if (content) dd.append(content)
  row.append(el("dt", "", label), dd)
  return row
}

function providerMeta(provider) {
  const meta = el("dl", "provider-meta")
  const endpoint = el("code", "provider-endpoint", provider.baseUrl || "未设置")
  meta.append(metaRow("接入点", endpoint))
  meta.append(metaRow("协议", el("span", "provider-protocol", provider.protocol || "未设置")))
  meta.append(metaRow("API Key", keyNode(provider)))
  meta.append(metaRow("默认模型", el("span", "provider-default-model", provider.defaultModel || "未设置")))
  if (typeof provider.timeoutMs === "number") {
    meta.append(metaRow("超时", el("span", "provider-timeout", `${provider.timeoutMs} ms`)))
  }
  return meta
}

function headersNode(provider) {
  const entries = Object.entries(provider.headers)
  if (entries.length === 0) return null
  const wrap = el("div", "provider-headers")
  wrap.append(el("span", "provider-label", "请求头"))
  for (const [key, value] of entries) wrap.append(el("p", "provider-header", `${key}: ${value}`))
  return wrap
}

function modelsNode(provider) {
  const wrap = el("div", "provider-models-block")
  wrap.append(el("span", "provider-label", "模型"))
  const chips = el("div", "provider-models")
  if (provider.models.length === 0) chips.append(el("span", "provider-empty-models", "尚未配置模型"))
  else {
    for (const model of provider.models) {
      const chip = el("span", "provider-model", model.id)
      if (model.name) chip.setAttribute("title", model.name)
      chips.append(chip)
    }
  }
  wrap.append(chips)
  return wrap
}

function badgesNode(provider) {
  const wrap = el("div", "provider-badges")
  if (isDefaultOf(provider)) wrap.append(badge("默认", "is-default"))
  wrap.append(badge(provider.enabled ? "已启用" : "已停用", provider.enabled ? "is-enabled" : "is-disabled"))
  wrap.append(badge(provider.protocol || "未知协议", "is-protocol"))
  return wrap
}

function providerHead(provider) {
  const head = el("header", "provider-head")
  const title = el("div", "provider-title")
  title.append(el("h4", "provider-name", provider.name), el("span", "provider-id", provider.id))
  head.append(title, badgesNode(provider))
  return head
}

function actionButton(action, label, onClick) {
  const button = el("button", "provider-action", label)
  button.type = "button"
  button.setAttribute("data-action", action)
  button.dataset.action = action
  button.addEventListener("click", onClick)
  return button
}

function providerActions(provider) {
  const actions = el("div", "provider-actions")
  actions.append(actionButton("edit", "编辑", () => openEditor(provider)))
  if (!isDefaultOf(provider) && provider.enabled) {
    actions.append(actionButton("default", "设为默认", () => { void makeDefault(provider) }))
  }
  actions.append(actionButton("toggle", provider.enabled ? "停用" : "启用", () => { void toggleProvider(provider) }))
  actions.append(actionButton("refresh", "拉取模型", () => { void refreshProvider(provider) }))
  const remove = actionButton("delete", "删除", () => handleDeleteClick(provider, remove))
  actions.append(remove)
  return actions
}

function providerCard(provider) {
  const card = el("article", "provider-card")
  card.setAttribute("data-provider-id", provider.id)
  card.dataset.providerId = provider.id
  card.append(providerHead(provider), providerMeta(provider), modelsNode(provider))
  const headers = headersNode(provider)
  if (headers) card.append(headers)
  card.append(providerActions(provider))
  return card
}

function envNote() {
  const parts = []
  if (providersState.envOverrides.baseUrl) parts.push("接入点地址")
  if (providersState.envOverrides.apiKey) parts.push("API Key")
  return el("p", "providers-env-note", `环境变量覆盖：${parts.join("、")}`)
}

function renderList() {
  armedButton = null
  providersState.armedDeleteId = ""
  const list = byId("providers-list")
  if (!list) return
  const nodes = []
  if (providersState.envOverrides.baseUrl || providersState.envOverrides.apiKey) nodes.push(envNote())
  if (providersState.loading && !providersState.loaded) {
    nodes.push(el("p", "panel-empty providers-empty", "正在加载接入点…"))
  } else if (providersState.loaded && providersState.providers.length === 0) {
    nodes.push(el("p", "panel-empty providers-empty", "还没有配置接入点，点击“新建接入点”开始配置。"))
  } else {
    for (const provider of providersState.providers) nodes.push(providerCard(provider))
  }
  list.replaceChildren(...nodes)
}

function renderAll() {
  const count = byId("providers-count")
  if (count) count.textContent = String(providersState.providers.length)
  renderList()
}

async function loadProviders() {
  providersState.loading = true
  hideError()
  if (!providersState.loaded) renderList()
  try {
    const data = await apiRoot(PROVIDERS_API)
    applyPayload(data)
    providersState.loading = false
    renderAll()
  } catch (error) {
    providersState.loading = false
    renderList()
    showError(`加载接入点失败：${messageOf(error)}`, true)
  }
}

async function makeDefault(provider) {
  if (providersState.busy) return
  hideError()
  providersState.busy = true
  try {
    const data = await apiRoot(`${PROVIDERS_API}/${encodeURIComponent(provider.id)}/default`, { method: "POST", body: {} })
    applyPayload(data)
    renderAll()
    setStatus(`已设为默认接入点：${provider.name}`)
  } catch (error) {
    showError(messageOf(error))
  } finally {
    providersState.busy = false
  }
}

function togglePayload(provider, enabled) {
  const payload = {
    id: provider.id,
    name: provider.name,
    protocol: provider.protocol,
    baseUrl: provider.baseUrl,
    headers: provider.headers,
    models: provider.models.map((model) => model.id),
    defaultModel: provider.defaultModel,
    enabled,
    default: isDefaultOf(provider),
  }
  if (typeof provider.timeoutMs === "number") payload.timeoutMs = provider.timeoutMs
  return payload
}

async function toggleProvider(provider) {
  if (providersState.busy) return
  hideError()
  providersState.busy = true
  const enabled = !provider.enabled
  try {
    const data = await apiRoot(`${PROVIDERS_API}/${encodeURIComponent(provider.id)}`, {
      method: "PUT",
      body: togglePayload(provider, enabled),
    })
    applyPayload(data)
    renderAll()
    setStatus(enabled ? `已启用接入点：${provider.name}` : `已停用接入点：${provider.name}`)
  } catch (error) {
    showError(messageOf(error))
  } finally {
    providersState.busy = false
  }
}

function fetchedCount(data) {
  if (data && typeof data.fetched === "number" && Number.isFinite(data.fetched)) return data.fetched
  const provider = data && data.provider
  if (provider && Array.isArray(provider.models)) return provider.models.length
  return 0
}

async function refreshProvider(provider) {
  if (providersState.busy) return
  hideError()
  providersState.busy = true
  try {
    const data = await apiRoot(`${PROVIDERS_API}/${encodeURIComponent(provider.id)}/refresh-models`, { method: "POST", body: {} })
    applyPayload(data)
    renderAll()
    setStatus(`已拉取 ${fetchedCount(data)} 个模型`)
  } catch (error) {
    showError(messageOf(error))
  } finally {
    providersState.busy = false
  }
}

async function deleteProvider(provider) {
  if (providersState.busy) return
  hideError()
  providersState.busy = true
  try {
    const data = await apiRoot(`${PROVIDERS_API}/${encodeURIComponent(provider.id)}`, { method: "DELETE" })
    applyPayload(data)
    if (providersState.editingId === provider.id) closeEditor()
    renderAll()
    setStatus(`已删除接入点：${provider.name}`)
  } catch (error) {
    showError(messageOf(error))
  } finally {
    providersState.busy = false
  }
}

function clearArmedDelete() {
  if (armedButton) {
    armedButton.removeAttribute("data-armed")
    delete armedButton.dataset.armed
    armedButton.textContent = "删除"
  }
  armedButton = null
  providersState.armedDeleteId = ""
}

function handleDeleteClick(provider, button) {
  if (providersState.armedDeleteId === provider.id) {
    clearArmedDelete()
    void deleteProvider(provider)
    return
  }
  clearArmedDelete()
  providersState.armedDeleteId = provider.id
  armedButton = button
  button.setAttribute("data-armed", "true")
  button.dataset.armed = "true"
  button.textContent = "确认删除"
}

function parseModelLines(raw) {
  const seen = new Set()
  const models = []
  const lines = textOf(raw).split(/\r?\n/)
  for (const line of lines) {
    const id = line.trim()
    if (id === "" || seen.has(id)) continue
    seen.add(id)
    models.push(id)
  }
  return models
}

function parseHeaderLines(raw) {
  const headers = Object.create(null)
  const lines = textOf(raw).split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (line === "") continue
    const colon = line.indexOf(":")
    if (colon <= 0) return { error: `请求头第 ${index + 1} 行格式应为 Key: Value` }
    const key = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()
    if (key === "" || !HEADER_NAME_PATTERN.test(key)) return { error: `请求头第 ${index + 1} 行的键名不合法` }
    headers[key] = value
  }
  return { headers }
}

function parseTimeoutField(raw) {
  const text = textOf(raw).trim()
  if (text === "") return { value: undefined }
  if (!/^\d+$/.test(text)) return { error: "超时需为 1000 到 600000 之间的整数（毫秒）" }
  const value = Number(text)
  if (!Number.isInteger(value) || value < 1000 || value > 600000) return { error: "超时需为 1000 到 600000 之间的整数（毫秒）" }
  return { value }
}

function isHttpUrl(value) {
  try {
    const parsed = new URL(value)
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
}

function readFormPayload(fields, editing) {
  const name = fields.name.value.trim()
  if (name === "") return { error: "请填写接入点名称" }
  const id = fields.id.value.trim()
  if (!editing && id !== "" && !ID_PATTERN.test(id)) {
    return { error: "ID 需以小写字母或数字开头，仅含小写字母、数字、下划线或连字符，最多 64 位" }
  }
  const baseUrl = fields.baseUrl.value.trim()
  if (baseUrl === "") return { error: "请填写接入点地址（baseUrl）" }
  if (!isHttpUrl(baseUrl)) return { error: "接入点地址必须是 http 或 https URL" }
  const timeout = parseTimeoutField(fields.timeout.value)
  if (timeout.error) return { error: timeout.error }
  const parsedHeaders = parseHeaderLines(fields.headers.value)
  if (parsedHeaders.error) return { error: parsedHeaders.error }
  const payload = {
    name,
    protocol: fields.protocol.value,
    baseUrl,
    headers: parsedHeaders.headers,
    models: parseModelLines(fields.models.value),
    defaultModel: fields.defaultModel.value.trim(),
    enabled: fields.enabled.checked === true,
    default: fields.isDefault.checked === true,
  }
  if (id !== "") payload.id = id
  if (timeout.value !== undefined) payload.timeoutMs = timeout.value
  const apiKeyValue = fields.apiKey.value.trim()
  const clearKey = Boolean(fields.clearKey && fields.clearKey.checked === true)
  if (editing) {
    if (clearKey) payload.clearApiKey = true
    else if (apiKeyValue !== "") payload.apiKey = apiKeyValue
  } else {
    payload.apiKey = apiKeyValue
  }
  return { payload }
}

function fieldWrap(labelText, control, hintText) {
  const wrap = el("div", "provider-field")
  const label = el("label", "provider-field-label", labelText)
  label.setAttribute("for", control.id)
  wrap.append(label, control)
  if (hintText) wrap.append(el("span", "provider-field-hint", hintText))
  return wrap
}

function makeInput(id, type, value, options) {
  const input = el("input", "provider-input")
  input.id = id
  input.type = type
  input.value = textOf(value)
  input.setAttribute("autocomplete", "off")
  input.setAttribute("spellcheck", "false")
  if (options && options.readOnly) input.readOnly = true
  if (options && options.placeholder) input.placeholder = options.placeholder
  if (options && options.required) input.required = true
  if (options && options.min !== undefined) input.setAttribute("min", options.min)
  if (options && options.max !== undefined) input.setAttribute("max", options.max)
  if (options && options.step !== undefined) input.setAttribute("step", options.step)
  if (options && options.list) input.setAttribute("list", options.list)
  return input
}

function makeTextarea(id, value, placeholder) {
  const area = el("textarea", "provider-textarea")
  area.id = id
  area.rows = 3
  area.value = textOf(value)
  if (placeholder) area.placeholder = placeholder
  area.setAttribute("autocomplete", "off")
  area.setAttribute("spellcheck", "false")
  return area
}

function makeProtocolSelect(value) {
  const select = el("select", "provider-select")
  select.id = "provider-protocol"
  const values = []
  for (const protocol of PROTOCOLS) {
    const option = el("option", "", `${protocol.label} (${protocol.value})`)
    option.value = protocol.value
    select.append(option)
    values.push(protocol.value)
  }
  if (value !== "" && !values.includes(value)) {
    const option = el("option", "", value)
    option.value = value
    select.append(option)
    values.push(value)
  }
  select.value = value !== "" && values.includes(value) ? value : PROTOCOLS[0].value
  return select
}

function makeCheckRow(id, text, checked, disabled) {
  const row = el("div", "provider-check")
  const input = el("input", "provider-checkbox provider-check-input")
  input.type = "checkbox"
  input.id = id
  input.checked = checked === true
  input.disabled = disabled === true
  const label = el("label", "provider-check-label", text)
  label.setAttribute("for", id)
  row.append(input, label)
  return { row, input }
}

function headerLinesOf(headers) {
  return Object.entries(headers).map(([key, value]) => `${key}: ${value}`).join("\n")
}

function updateModelDatalist(datalist, raw) {
  const options = parseModelLines(raw).map((id) => {
    const option = el("option")
    option.value = id
    return option
  })
  datalist.replaceChildren(...options)
}

function buildProviderForm(provider) {
  const editing = provider !== null
  const form = el("form", "provider-form")
  form.id = "provider-form"
  form.noValidate = true
  form.setAttribute("novalidate", "")
  form.append(el("h4", "provider-editor-title", editing ? "编辑接入点" : "新建接入点"))
  const nameInput = makeInput("provider-name", "text", editing ? provider.name : "", { required: true, placeholder: "接入点名称" })
  form.append(fieldWrap("名称", nameInput))
  const idInput = makeInput("provider-id", "text", editing ? provider.id : "", { readOnly: editing, placeholder: editing ? "" : "留空自动生成" })
  form.append(fieldWrap(editing ? "ID" : "ID（可选）", idInput, editing ? null : "小写字母、数字、下划线或连字符，留空由后端生成"))
  const protocolSelect = makeProtocolSelect(editing ? provider.protocol : "")
  form.append(fieldWrap("协议", protocolSelect))
  const baseUrlInput = makeInput("provider-baseurl", "url", editing ? provider.baseUrl : "", { required: true, placeholder: "https://api.example.com/v1" })
  form.append(fieldWrap("接入点地址（baseUrl）", baseUrlInput))
  const keyConfigured = editing && provider.apiKey.configured
  const apiKeyInput = makeInput("provider-apikey", "password", "", { placeholder: keyConfigured ? "已配置，留空保持不变" : "输入 API Key（可选）" })
  apiKeyInput.setAttribute("autocomplete", keyConfigured ? "off" : "new-password")
  form.append(fieldWrap("API Key", apiKeyInput))
  let clearKeyInput = null
  if (keyConfigured) {
    const clearRow = makeCheckRow("provider-clear-key", "清除现有 API Key", false, false)
    clearKeyInput = clearRow.input
    form.append(clearRow.row)
  }
  const headersInput = makeTextarea("provider-headers", editing ? headerLinesOf(provider.headers) : "", "每行一个：Key: Value")
  form.append(fieldWrap("请求头（每行 Key: Value）", headersInput))
  const timeoutValue = editing && typeof provider.timeoutMs === "number" ? String(provider.timeoutMs) : ""
  const timeoutInput = makeInput("provider-timeout", "number", timeoutValue, { placeholder: "1000-600000", min: "1000", max: "600000", step: "1" })
  form.append(fieldWrap("超时（毫秒，可选）", timeoutInput))
  const modelLines = editing ? provider.models.map((model) => model.id).join("\n") : ""
  const modelsInput = makeTextarea("provider-models", modelLines, "每行一个模型 ID")
  form.append(fieldWrap("模型（每行一个）", modelsInput))
  const datalist = el("datalist")
  datalist.id = "provider-model-options"
  const defaultModelInput = makeInput("provider-default-model", "text", editing ? provider.defaultModel : "", { placeholder: "选择或输入默认模型", list: "provider-model-options" })
  const defaultField = fieldWrap("默认模型", defaultModelInput)
  defaultField.append(datalist)
  form.append(defaultField)
  updateModelDatalist(datalist, modelsInput.value)
  modelsInput.addEventListener("input", () => updateModelDatalist(datalist, modelsInput.value))
  const enabledRow = makeCheckRow("provider-enabled", "启用此接入点", editing ? provider.enabled : true, false)
  form.append(enabledRow.row)
  const currentDefault = editing && isDefaultOf(provider)
  const defaultRow = makeCheckRow("provider-default", "设为默认接入点", currentDefault, currentDefault)
  form.append(defaultRow.row)
  const actionRow = el("div", "provider-form-actions")
  const saveButton = el("button", "provider-btn provider-primary", "保存")
  saveButton.id = "provider-save"
  saveButton.type = "submit"
  const cancelButton = el("button", "provider-btn", "取消")
  cancelButton.id = "provider-cancel"
  cancelButton.type = "button"
  cancelButton.addEventListener("click", closeEditor)
  actionRow.append(saveButton, cancelButton)
  form.append(actionRow)
  const fields = {
    name: nameInput,
    id: idInput,
    protocol: protocolSelect,
    baseUrl: baseUrlInput,
    apiKey: apiKeyInput,
    clearKey: clearKeyInput,
    headers: headersInput,
    timeout: timeoutInput,
    models: modelsInput,
    defaultModel: defaultModelInput,
    enabled: enabledRow.input,
    isDefault: defaultRow.input,
  }
  form.addEventListener("submit", (event) => {
    if (event && typeof event.preventDefault === "function") event.preventDefault()
    void saveForm(fields, editing, saveButton)
  })
  return { form, nameInput }
}

function openEditor(provider) {
  clearArmedDelete()
  const editor = byId("provider-editor")
  if (!editor) return
  providersState.editingId = provider ? provider.id : null
  providersState.editingProvider = provider || null
  const built = buildProviderForm(provider || null)
  editor.replaceChildren(built.form)
  editor.hidden = false
  if (typeof built.nameInput.focus === "function") built.nameInput.focus()
}

function closeEditor() {
  const editor = byId("provider-editor")
  providersState.editingId = null
  providersState.editingProvider = null
  if (!editor) return
  editor.hidden = true
  editor.replaceChildren()
}

async function saveForm(fields, editing, saveButton) {
  if (providersState.busy) return
  const result = readFormPayload(fields, editing)
  if (result.error) {
    showError(result.error)
    return
  }
  hideError()
  providersState.busy = true
  if (saveButton) saveButton.disabled = true
  try {
    const path = editing ? `${PROVIDERS_API}/${encodeURIComponent(providersState.editingId)}` : PROVIDERS_API
    const data = await apiRoot(path, { method: editing ? "PUT" : "POST", body: result.payload })
    applyPayload(data)
    const saved = data && data.provider && typeof data.provider.name === "string" && data.provider.name !== ""
      ? data.provider.name
      : result.payload.name
    closeEditor()
    renderAll()
    setStatus(`已保存接入点：${saved}`)
  } catch (error) {
    showError(messageOf(error))
  } finally {
    providersState.busy = false
    if (saveButton) saveButton.disabled = false
  }
}

export function wireModelProviders() {
  if (wired) return
  if (typeof document === "undefined") return
  const list = byId("providers-list")
  const add = byId("provider-add")
  if (!list && !add) return
  wired = true
  if (add && typeof add.addEventListener === "function") add.addEventListener("click", () => openEditor(null))
  renderAll()
  void loadProviders()
}

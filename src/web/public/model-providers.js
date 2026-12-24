import { apiRoot, messageOf } from "./api.js"
import { el, retryButton } from "./web-utils.js"
import { iconMarkup } from "./icons.js"
import { PROTOCOLS, ID_PATTERN, textOf, readProvider, protocolLabel, isHttpUrl } from "./provider-util.js"
import { createProviderEditor } from "./provider-editor.js"

const PROVIDERS_API = "/providers"

const providersState = {
  defaultProvider: "",
  envOverrides: { baseUrl: false, apiKey: false },
  providers: [],
  loaded: false,
  loading: false,
  selectedId: null,
  editorOpen: false,
  mode: "default",
  pendingClearKey: false,
  feedback: "",
  feedbackKind: "",
  health: {},
  busy: false,
  initialized: false,
  dialogProviderId: "",
  draftModels: [],
  modelLoading: false,
}

let wired = false

let editorNode = null

let rowRefs = new Map()

const dialogOpeners = new Map()

function byId(id) {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return null
  return document.getElementById(id)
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

function selectedProvider() {
  return providersState.providers.find((provider) => provider.id === providersState.selectedId) || null
}

function providerStatus(provider) {
  const health = providersState.health[provider.id]
  if (!provider.enabled) return { tone: "off", text: "未启用" }
  if (health && health.ok === true) return { tone: "ok", text: `已连接 · ${health.latencyMs}ms` }
  if (health && health.ok === false) return { tone: "fail", text: "连接失败" }
  if (!provider.apiKey.configured) return { tone: "warn", text: "密钥未配置" }
  return { tone: "idle", text: "未测试" }
}

function updateRowStatus(provider) {
  const refs = rowRefs.get(provider.id)
  if (!refs) return
  const status = providerStatus(provider)
  refs.state.textContent = status.text
  refs.dot.className = `provider-dot is-${status.tone}`
}

function renderRowMeta(provider) {
  const status = provider.enabled ? "已启用" : "未启用"
  const keyText = provider.apiKey.configured ? `密钥 ${provider.apiKey.masked || "已配置"}` : "密钥未配置"
  const override = provider.apiKey.envOverride ? " · 环境变量覆盖" : ""
  return `${status} · ${protocolLabel(provider.protocol)} · ${keyText}${override} · ${provider.models.length} 个模型`
}

function providerRow(provider) {
  const row = el("button", "provider-row")
  row.type = "button"
  row.dataset.provider = provider.id
  row.setAttribute("aria-controls", "provider-editor")
  const open = providersState.editorOpen && providersState.selectedId === provider.id
  row.setAttribute("aria-expanded", open ? "true" : "false")
  row.setAttribute("aria-label", `选择供应商 ${provider.name}`)
  const status = providerStatus(provider)
  const top = el("span", "provider-row-top")
  const dot = el("span", `provider-dot is-${status.tone}`)
  dot.setAttribute("aria-hidden", "true")
  const name = el("span", "provider-row-name", provider.name)
  const defaultTag = el("span", "provider-default-tag", "默认")
  defaultTag.hidden = !isDefaultOf(provider)
  const stateNode = el("span", "provider-row-state", status.text)
  const chev = el("span", "icon provider-row-chev")
  chev.setAttribute("aria-hidden", "true")
  chev.innerHTML = iconMarkup("chevron-down")
  top.append(dot, name, defaultTag, stateNode, chev)
  const endpoint = el("span", "provider-row-endpoint", provider.baseUrl || "未设置")
  const meta = el("span", "provider-row-meta", renderRowMeta(provider))
  row.append(top, endpoint, meta)
  row.addEventListener("click", () => selectProvider(provider.id))
  rowRefs.set(provider.id, { dot, state: stateNode })
  return row
}

function envNote() {
  const parts = []
  if (providersState.envOverrides.baseUrl) parts.push("接入点地址")
  if (providersState.envOverrides.apiKey) parts.push("API Key")
  return el("p", "providers-env-note", `环境变量覆盖：${parts.join("、")}`)
}

function renderList() {
  const list = byId("providers-list")
  if (!list) return
  rowRefs = new Map()
  const nodes = []
  let editorPlaced = false
  if (providersState.envOverrides.baseUrl || providersState.envOverrides.apiKey) nodes.push(envNote())
  if (providersState.loading && !providersState.loaded) {
    nodes.push(el("p", "panel-empty providers-empty", "正在加载接入点…"))
  } else if (providersState.loaded && providersState.providers.length === 0) {
    nodes.push(el("p", "panel-empty providers-empty", "还没有配置接入点，点击“添加供应商”开始配置。"))
  } else {
    for (const provider of providersState.providers) {
      const item = el("div", "provider-item")
      item.dataset.providerId = provider.id
      item.dataset.providerItem = provider.id
      const open = providersState.editorOpen && providersState.selectedId === provider.id
      if (open) item.classList.add("is-open")
      item.append(providerRow(provider))
      if (open && editorNode) {
        item.append(editorNode)
        editorPlaced = true
      }
      nodes.push(item)
    }
  }
  if (editorNode && !editorPlaced) nodes.push(editorNode)
  list.replaceChildren(...nodes)
}

function renderAll() {
  const count = byId("providers-count")
  if (count) count.textContent = String(providersState.providers.length)
  renderList()
  editor.render(selectedProvider())
}

function closeDialog(dialog) {
  if (!dialog) return
  if (typeof dialog.close === "function") {
    if (dialog.open) dialog.close()
  } else if (dialog.removeAttribute) {
    dialog.removeAttribute("open")
    dialog.hidden = true
  }
}

function openDialog(dialog) {
  if (!dialog) return
  const active = typeof document !== "undefined" && document.activeElement ? document.activeElement : null
  if (active && active !== document.body && typeof active.focus === "function") dialogOpeners.set(dialog, active)
  if (typeof dialog.showModal === "function") {
    if (!dialog.open) dialog.showModal()
  } else {
    dialog.hidden = false
    if (dialog.setAttribute) dialog.setAttribute("open", "")
  }
}

function selectedProviderRowNode() {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return null
  return document.querySelector("#providers-list .provider-row[aria-expanded=\"true\"]")
}

function dialogFallbackFocus(dialog) {
  if (dialog.id === "provider-add-dialog") return byId("provider-add")
  if (dialog.id === "provider-clear-dialog") return byId("provider-key-change") || selectedProviderRowNode()
  return selectedProviderRowNode() || byId("provider-add")
}

function restoreDialogFocus(dialog) {
  const opener = dialogOpeners.get(dialog)
  dialogOpeners.delete(dialog)
  setTimeout(() => {
    const usable = opener && opener.isConnected !== false && typeof opener.focus === "function"
    const target = usable ? opener : dialogFallbackFocus(dialog)
    if (target && target.isConnected !== false && typeof target.focus === "function") target.focus()
  }, 0)
}

function selectProvider(id) {
  if (providersState.selectedId === id && providersState.editorOpen) {
    closeEditor()
    return
  }
  providersState.selectedId = id
  providersState.editorOpen = true
  providersState.mode = "default"
  providersState.pendingClearKey = false
  providersState.feedback = ""
  providersState.feedbackKind = ""
  hideError()
  renderAll()
}

function closeEditor() {
  providersState.editorOpen = false
  providersState.mode = "default"
  providersState.pendingClearKey = false
  providersState.feedback = ""
  providersState.feedbackKind = ""
  renderAll()
}

function cancelEditor() {
  providersState.mode = "default"
  providersState.pendingClearKey = false
  providersState.feedback = ""
  providersState.feedbackKind = ""
  renderAll()
}

function openClearDialog(provider) {
  const dialog = byId("provider-clear-dialog")
  providersState.dialogProviderId = provider.id
  const target = byId("provider-clear-target")
  if (target) target.textContent = `${provider.name} · ${provider.apiKey.masked || "未配置"}`
  openDialog(dialog)
  const cancel = byId("provider-clear-cancel")
  if (cancel && typeof cancel.focus === "function") cancel.focus()
}

function openDeleteDialog(provider) {
  const dialog = byId("provider-delete-dialog")
  providersState.dialogProviderId = provider.id
  const target = byId("provider-delete-target")
  if (target) target.textContent = provider.name
  openDialog(dialog)
  const cancel = byId("provider-delete-cancel")
  if (cancel && typeof cancel.focus === "function") cancel.focus()
}

async function loadProviders() {
  providersState.loading = true
  hideError()
  if (!providersState.loaded) renderAll()
  try {
    const data = await apiRoot(PROVIDERS_API)
    applyPayload(data)
    providersState.loading = false
    if (!providersState.initialized) {
      providersState.initialized = true
      const initial = providersState.providers.find(isDefaultOf) || providersState.providers[0] || null
      if (initial) {
        providersState.selectedId = initial.id
        providersState.editorOpen = true
        providersState.mode = "default"
      }
    }
    if (providersState.selectedId && !providersState.providers.some((provider) => provider.id === providersState.selectedId)) {
      providersState.selectedId = providersState.providers[0] ? providersState.providers[0].id : null
      providersState.editorOpen = providersState.selectedId !== null
    }
    renderAll()
  } catch (error) {
    providersState.loading = false
    renderAll()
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
    providersState.selectedId = provider.id
    providersState.editorOpen = true
    providersState.mode = "default"
    providersState.feedback = "已设为默认接入点"
    providersState.feedbackKind = "ok"
    renderAll()
    setStatus(`已设为默认接入点：${provider.name}`)
  } catch (error) {
    editor.setFeedback(messageOf(error), "error")
    if (editor.hasRefs()) providersState.mode = "error"
  } finally {
    providersState.busy = false
    editor.updateChrome()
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
    providersState.selectedId = provider.id
    providersState.editorOpen = true
    providersState.mode = "default"
    renderAll()
    setStatus(enabled ? `已启用接入点：${provider.name}` : `已停用接入点：${provider.name}`)
  } catch (error) {
    editor.setFeedback(messageOf(error), "error")
    if (editor.hasRefs()) providersState.mode = "error"
  } finally {
    providersState.busy = false
    editor.updateChrome()
  }
}

async function deleteProvider(provider) {
  if (providersState.busy) return
  hideError()
  providersState.busy = true
  try {
    const data = await apiRoot(`${PROVIDERS_API}/${encodeURIComponent(provider.id)}`, { method: "DELETE" })
    applyPayload(data)
    if (providersState.selectedId === provider.id) {
      const next = providersState.providers.find(isDefaultOf) || providersState.providers[0] || null
      providersState.selectedId = next ? next.id : null
      providersState.editorOpen = next !== null
      providersState.mode = "default"
      providersState.pendingClearKey = false
      providersState.feedback = ""
      providersState.feedbackKind = ""
    }
    closeDialog(byId("provider-delete-dialog"))
    renderAll()
    setStatus(`已删除接入点：${provider.name}`)
  } catch (error) {
    closeDialog(byId("provider-delete-dialog"))
    showError(messageOf(error))
  } finally {
    providersState.busy = false
    editor.updateChrome()
  }
}

async function clearProviderKey(provider) {
  if (providersState.busy) return
  hideError()
  providersState.busy = true
  try {
    const data = await apiRoot(`${PROVIDERS_API}/${encodeURIComponent(provider.id)}`, { method: "PUT", body: { clearApiKey: true } })
    applyPayload(data)
    providersState.selectedId = provider.id
    providersState.editorOpen = true
    providersState.pendingClearKey = false
    providersState.mode = "default"
    providersState.feedback = "密钥已清除"
    providersState.feedbackKind = "ok"
    closeDialog(byId("provider-clear-dialog"))
    renderAll()
    setStatus(`已清除密钥：${provider.name}`)
  } catch (error) {
    closeDialog(byId("provider-clear-dialog"))
    editor.setFeedback(messageOf(error), "error")
  } finally {
    providersState.busy = false
    editor.updateChrome()
  }
}

async function saveEditor(provider) {
  if (providersState.busy) return
  const read = editor.readFields(provider, true)
  if (read.error) {
    providersState.mode = "error"
    editor.setFeedback(read.error, "error")
    editor.updateChrome()
    return
  }
  hideError()
  providersState.busy = true
  providersState.mode = "editing"
  editor.setFeedback("", "")
  editor.updateChrome()
  try {
    const data = await apiRoot(`${PROVIDERS_API}/${encodeURIComponent(provider.id)}`, { method: "PUT", body: read.payload })
    applyPayload(data)
    providersState.selectedId = provider.id
    providersState.editorOpen = true
    providersState.pendingClearKey = false
    providersState.mode = "saved"
    providersState.feedback = "已保存更改"
    providersState.feedbackKind = "ok"
    renderAll()
    setStatus(`已保存接入点：${read.payload.name}`)
  } catch (error) {
    providersState.mode = "error"
    editor.setFeedback(messageOf(error), "error")
  } finally {
    providersState.busy = false
    editor.updateChrome()
  }
}

async function testConnection(provider) {
  if (providersState.busy) return
  const read = editor.readFields(provider, false)
  if (read.error) {
    providersState.mode = "error"
    editor.setFeedback(read.error, "error")
    editor.updateChrome()
    return
  }
  hideError()
  providersState.busy = true
  providersState.mode = "testing"
  editor.setFeedback("正在连接…", "testing")
  editor.updateChrome()
  const body = {
    id: provider.id,
    protocol: read.payload.protocol,
    baseUrl: read.payload.baseUrl,
    headers: read.payload.headers,
  }
  if (read.rawKey !== "") body.apiKey = read.rawKey
  if (read.payload.timeoutMs !== undefined) body.timeoutMs = read.payload.timeoutMs
  try {
    const result = await apiRoot(`${PROVIDERS_API}/test`, { method: "POST", body })
    const latencyMs = result && typeof result.latencyMs === "number" ? result.latencyMs : 0
    const modelCount = result && typeof result.modelCount === "number" ? result.modelCount : 0
    providersState.health[provider.id] = { ok: true, latencyMs, modelCount }
    providersState.mode = editor.dirty(provider) ? "editing" : "default"
    providersState.feedback = `连接成功 · ${latencyMs} ms · ${modelCount} 个模型`
    providersState.feedbackKind = "ok"
  } catch (error) {
    providersState.health[provider.id] = { ok: false }
    providersState.mode = "error"
    providersState.feedback = messageOf(error)
    providersState.feedbackKind = "error"
  } finally {
    providersState.busy = false
    editor.updateChrome()
  }
}

function showAddError(message) {
  const node = byId("provider-new-error")
  if (!node) return
  node.textContent = message
  node.hidden = message === ""
}

function resetAddDialog() {
  const form = byId("provider-add-form")
  if (form && typeof form.reset === "function") form.reset()
  for (const id of ["provider-new-name", "provider-new-baseurl", "provider-new-apikey", "provider-new-id"]) {
    const node = byId(id)
    if (node) node.value = ""
  }
  const protocol = byId("provider-new-protocol")
  if (protocol) protocol.value = PROTOCOLS[0].value
  showAddError("")
}

function openAddDialog() {
  resetAddDialog()
  openDialog(byId("provider-add-dialog"))
  const name = byId("provider-new-name")
  if (name && typeof name.focus === "function") name.focus()
}

function readAddFields() {
  const name = textOf(byId("provider-new-name") && byId("provider-new-name").value).trim()
  if (name === "") return { error: "请填写供应商名称" }
  const baseUrl = textOf(byId("provider-new-baseurl") && byId("provider-new-baseurl").value).trim()
  if (baseUrl === "") return { error: "请填写接入点地址（baseUrl）" }
  if (!isHttpUrl(baseUrl)) return { error: "接入点地址必须是 http 或 https URL" }
  const id = textOf(byId("provider-new-id") && byId("provider-new-id").value).trim()
  if (id !== "" && !ID_PATTERN.test(id)) return { error: "ID 需以小写字母或数字开头，仅含小写字母、数字、下划线或连字符，最多 64 位" }
  const protocolNode = byId("provider-new-protocol")
  const payload = {
    name,
    protocol: protocolNode ? protocolNode.value : PROTOCOLS[0].value,
    baseUrl,
    headers: {},
    models: [],
    defaultModel: "",
    enabled: true,
    default: false,
  }
  if (id !== "") payload.id = id
  const keyNode = byId("provider-new-apikey")
  const key = keyNode ? keyNode.value.trim() : ""
  if (key !== "") payload.apiKey = key
  return { payload, name }
}

async function submitAddDialog() {
  if (providersState.busy) return
  const read = readAddFields()
  if (read.error) {
    showAddError(read.error)
    return
  }
  showAddError("")
  providersState.busy = true
  try {
    const data = await apiRoot(PROVIDERS_API, { method: "POST", body: read.payload })
    applyPayload(data)
    const created = data && data.provider && typeof data.provider.id === "string"
      ? data.provider.id
      : providersState.providers[providersState.providers.length - 1]?.id
    providersState.selectedId = created || null
    providersState.editorOpen = created !== undefined && created !== null
    providersState.mode = "default"
    providersState.pendingClearKey = false
    providersState.feedback = ""
    providersState.feedbackKind = ""
    closeDialog(byId("provider-add-dialog"))
    resetAddDialog()
    renderAll()
    setStatus(`已添加接入点：${read.name}`)
  } catch (error) {
    showAddError(messageOf(error))
  } finally {
    providersState.busy = false
  }
}

const editor = createProviderEditor({
  state: providersState,
  getNode: () => editorNode,
  getProvider: selectedProvider,
  isDefault: isDefaultOf,
  status: providerStatus,
  updateRowStatus,
  onSave: (provider) => { void saveEditor(provider) },
  onCancel: () => cancelEditor(),
  onTest: (provider) => { void testConnection(provider) },
  onDelete: (provider) => openDeleteDialog(provider),
  onMakeDefault: (provider) => { void makeDefault(provider) },
  onToggle: (provider) => { void toggleProvider(provider) },
  onClearKey: (provider) => openClearDialog(provider),
  discover: (body) => apiRoot(`${PROVIDERS_API}/discover-models`, { method: "POST", body }),
})

function keepActiveControlVisible() {
  const active = document.activeElement
  if (!active || typeof active.scrollIntoView !== "function") return
  if (typeof active.closest !== "function") return
  if (!active.closest("#provider-form, #provider-add-dialog")) return
  active.scrollIntoView({ block: "center", inline: "nearest" })
}

function wireControlScroll() {
  if (typeof document.addEventListener !== "function") return
  document.addEventListener("focusin", () => {
    keepActiveControlVisible()
    setTimeout(keepActiveControlVisible, 120)
  })
  if (typeof window !== "undefined" && window.visualViewport && typeof window.visualViewport.addEventListener === "function") {
    window.visualViewport.addEventListener("resize", keepActiveControlVisible)
  }
}

export function wireModelProviders() {
  if (wired) return
  if (typeof document === "undefined") return
  const list = byId("providers-list")
  const add = byId("provider-add")
  if (!list && !add) return
  wired = true
  wireControlScroll()
  editorNode = byId("provider-editor")
  if (add && typeof add.addEventListener === "function") add.addEventListener("click", openAddDialog)
  const addForm = byId("provider-add-form")
  if (addForm && typeof addForm.addEventListener === "function") {
    addForm.addEventListener("submit", (event) => {
      if (event && typeof event.preventDefault === "function") event.preventDefault()
      void submitAddDialog()
    })
  }
  const addDialog = byId("provider-add-dialog")
  if (addDialog && typeof addDialog.addEventListener === "function") addDialog.addEventListener("cancel", resetAddDialog)
  const addCancel = byId("provider-add-cancel")
  if (addCancel && typeof addCancel.addEventListener === "function") {
    addCancel.addEventListener("click", () => {
      closeDialog(addDialog)
      resetAddDialog()
    })
  }
  const clearCancel = byId("provider-clear-cancel")
  if (clearCancel && typeof clearCancel.addEventListener === "function") clearCancel.addEventListener("click", () => closeDialog(byId("provider-clear-dialog")))
  const clearConfirm = byId("provider-clear-confirm")
  if (clearConfirm && typeof clearConfirm.addEventListener === "function") {
    clearConfirm.addEventListener("click", () => {
      const provider = providersState.providers.find((entry) => entry.id === providersState.dialogProviderId)
      if (provider) void clearProviderKey(provider)
    })
  }
  const deleteCancel = byId("provider-delete-cancel")
  if (deleteCancel && typeof deleteCancel.addEventListener === "function") deleteCancel.addEventListener("click", () => closeDialog(byId("provider-delete-dialog")))
  const deleteConfirm = byId("provider-delete-confirm")
  if (deleteConfirm && typeof deleteConfirm.addEventListener === "function") {
    deleteConfirm.addEventListener("click", () => {
      const provider = providersState.providers.find((entry) => entry.id === providersState.dialogProviderId)
      if (provider) void deleteProvider(provider)
    })
  }
  for (const id of ["provider-add-dialog", "provider-clear-dialog", "provider-delete-dialog"]) {
    const dialog = byId(id)
    if (!dialog || typeof dialog.addEventListener !== "function") continue
    dialog.addEventListener("close", () => {
      restoreDialogFocus(dialog)
      if (dialog === addDialog) resetAddDialog()
    })
    dialog.addEventListener("click", (event) => {
      if (event && event.target !== dialog) return
      closeDialog(dialog)
      if (dialog === addDialog) resetAddDialog()
    })
  }
  renderAll()
  void loadProviders()
}

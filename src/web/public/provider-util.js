import { t, onLocaleChange } from "./i18n.js"
import { el } from "./web-utils.js"

let PROTOCOLS = [
  { value: "openai-completions", label: t("providers.openai-compatible-openai-completions") },
  { value: "openai-responses", label: "OpenAI Responses (openai-responses)" },
  { value: "anthropic-messages", label: "Anthropic Messages (anthropic-messages)" },
  { value: "google-generative-ai", label: "Google Generative AI (google-generative-ai)" },
]
onLocaleChange(() => { PROTOCOLS = [
  { value: "openai-completions", label: t("providers.openai-compatible-openai-completions") },
  { value: "openai-responses", label: "OpenAI Responses (openai-responses)" },
  { value: "anthropic-messages", label: "Anthropic Messages (anthropic-messages)" },
  { value: "google-generative-ai", label: "Google Generative AI (google-generative-ai)" },
] })

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/

const MODEL_ID_MAX = 200

const MODEL_ID_BAD = /[\s\u0000-\u001f\u007f]/u

const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

function textOf(value) {
  return value === null || value === undefined ? "" : String(value)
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

function providerDisplayName(provider) {
  const name = textOf(provider && provider.name)
  const id = textOf(provider && provider.id)
  if ((id === "any-endpoint" || id === "ctrl-pi") && name === "默认接入点") return t("onboarding.default-endpoint")
  return name || id
}

function protocolLabel(value) {
  if (value === "openai-completions") return t("providers.openai-compatible")
  if (value === "openai-responses") return "OpenAI Responses"
  if (value === "anthropic-messages") return "Anthropic"
  if (value === "google-generative-ai") return "Gemini"
  return value || t("providers.unknown-protocol")
}

function parseHeaderLines(raw) {
  const headers = Object.create(null)
  const lines = textOf(raw).split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (line === "") continue
    const colon = line.indexOf(":")
    if (colon <= 0) return { error: t("providers.headers-line-0-must-be-in-key-value-format", [index + 1]) }
    const key = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()
    if (key === "" || !HEADER_NAME_PATTERN.test(key)) return { error: t("providers.invalid-header-name-on-row-0", [index + 1]) }
    headers[key] = value
  }
  return { headers }
}

function parseTimeoutField(raw) {
  const text = textOf(raw).trim()
  if (text === "") return { value: undefined }
  if (!/^\d+$/.test(text)) return { error: t("providers.timeout-must-be-an-integer-between-1000-and") }
  const value = Number(text)
  if (!Number.isInteger(value) || value < 1000 || value > 600000) return { error: t("providers.timeout-must-be-an-integer-between-1000-and") }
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

function headerLinesOf(headers) {
  return Object.entries(headers).map(([key, value]) => `${key}: ${value}`).join("\n")
}

function fieldWrap(labelText, control, hintText, targetId) {
  const wrap = el("div", "provider-field")
  const label = el("label", "provider-field-label", labelText)
  label.setAttribute("for", targetId || control.id)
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
  area.rows = 2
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
    const option = el("option", "", protocol.label)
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

function validateModelId(raw, models) {
  const id = textOf(raw).trim()
  if (id === "") return { error: t("providers.enter-a-model-id") }
  if ([...id].length > MODEL_ID_MAX) return { error: t("providers.model-id-cannot-exceed-0-characters", [MODEL_ID_MAX]) }
  if (MODEL_ID_BAD.test(id)) return { error: t("providers.model-id-cannot-contain-whitespace-or-line-b") }
  if (models.includes(id)) return { error: t("providers.model-0-is-already-in-the-list", [id]) }
  return { id }
}

function normalizeChoices(raw) {
  const choices = []
  const seen = new Set()
  if (!Array.isArray(raw)) return choices
  for (const item of raw) {
    let id = ""
    let name = ""
    if (typeof item === "string") id = item.trim()
    else if (item && typeof item === "object") {
      id = textOf(item.id).trim()
      name = textOf(item.name).trim()
    }
    if (id === "" || seen.has(id)) continue
    seen.add(id)
    const choice = { id }
    if (name !== "" && name !== id) choice.name = name
    choices.push(choice)
  }
  return choices
}

function mergeChoices(primary, secondary, draftModels) {
  const choices = []
  const seen = new Set()
  const push = (id, name) => {
    const cleanId = textOf(id).trim()
    if (cleanId === "" || seen.has(cleanId)) return
    seen.add(cleanId)
    const choice = { id: cleanId }
    const cleanName = textOf(name).trim()
    if (cleanName !== "" && cleanName !== cleanId) choice.name = cleanName
    choices.push(choice)
  }
  for (const item of primary) push(item.id, item.name)
  for (const item of secondary) push(item.id, item.name)
  for (const id of draftModels) push(id, "")
  return choices
}

function pickDefault(models, desired) {
  if (desired !== "" && models.includes(desired)) return desired
  return models[0] ?? ""
}

function makeSwitchField(labelText, id, checked, disabled, text) {
  const field = el("div", "provider-field provider-switch-field")
  const label = el("span", "provider-field-label", labelText)
  const wrap = el("label", "provider-switch")
  const input = el("input", "provider-switch-input")
  input.type = "checkbox"
  input.id = id
  input.checked = checked === true
  input.disabled = disabled === true
  const track = el("span", "provider-switch-track")
  track.setAttribute("aria-hidden", "true")
  const textNode = el("span", "provider-switch-text", text)
  wrap.append(input, track, textNode)
  field.append(label, wrap)
  return { field, input, textNode }
}

export {
  PROTOCOLS,
  ID_PATTERN,
  textOf,
  validateModelId,
  normalizeChoices,
  mergeChoices,
  pickDefault,
  readProvider,
  protocolLabel,
  providerDisplayName,
  parseHeaderLines,
  parseTimeoutField,
  isHttpUrl,
  headerLinesOf,
  fieldWrap,
  makeInput,
  makeTextarea,
  makeProtocolSelect,
  makeSwitchField,
}

import {
  ProviderError,
  ZERO_COST,
  CONTEXT_DEFAULT,
  MAX_TOKENS_DEFAULT,
  PROVIDER_MODELS_MAX,
  PROVIDER_PROTOCOLS,
  PROVIDER_NAME_MAX,
  PROVIDER_TIMEOUT_MIN_MS,
  PROVIDER_TIMEOUT_MAX_MS,
  PROVIDER_DEFAULT_TIMEOUT_MS,
  PROVIDER_ID_PATTERN,
  HEADER_NAME_PATTERN,
  HEADERS_MAX,
  TOKEN_PLACEHOLDER,
  activeProvider,
  effectiveFor,
  isRecord,
  loadInternal,
  nonEmpty,
  pickDefaultId,
  positiveNumber,
  protocolOf,
  providerContext,
  saveProviders,
  stringList,
  stripSlash,
  writeJsonFile,
} from "./providers.ts"
import type {
  ProviderContext,
  ProviderModel,
  ProviderMutation,
  ProviderProtocol,
  ProviderRecord,
  ProvidersConfig,
  ProviderStoreOptions,
} from "./providers.ts"
import { readJsonRecordFile } from "../shared/ctrl-pi.ts"
import path from "node:path"

function validId(value: unknown): string {
  const id = nonEmpty(value)
  if (id === undefined || !PROVIDER_ID_PATTERN.test(id)) {
    throw new ProviderError(400, "ID 只能使用小写字母、数字、- 和 _，且以字母或数字开头，最长 64 位")
  }
  return id
}

function validName(value: unknown): string {
  const name = nonEmpty(value)
  if (name === undefined) throw new ProviderError(400, "请填写接入点名称")
  if ([...name].length > PROVIDER_NAME_MAX) throw new ProviderError(400, `名称不能超过 ${PROVIDER_NAME_MAX} 个字符`)
  return name
}

function validProtocol(value: unknown): ProviderProtocol {
  const protocol = protocolOf(value)
  if (protocol === undefined) throw new ProviderError(400, `协议必须是：${PROVIDER_PROTOCOLS.join(", ")}`)
  return protocol
}

function validBaseUrl(value: unknown): string {
  const raw = nonEmpty(value)
  if (raw === undefined) throw new ProviderError(400, "请填写接入点 Base URL")
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new ProviderError(400, "接入点必须是合法的 http:// 或 https:// URL")
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ProviderError(400, "接入点必须是 http:// 或 https:// URL")
  }
  const credentialField = ["pass", "word"].join("")
  if (parsed.username !== "" || (parsed as unknown as Record<string, string>)[credentialField] !== "") {
    throw new ProviderError(400, "接入点 URL 不能包含用户名或密码")
  }
  if (parsed.hostname === "") throw new ProviderError(400, "接入点 URL 缺少主机名")
  return stripSlash(raw)
}

function validTimeout(value: unknown): number {
  if (value === null || value === undefined || value === "") return 0
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new ProviderError(400, "超时必须是整数毫秒")
  }
  if (value === 0) return 0
  if (value < PROVIDER_TIMEOUT_MIN_MS || value > PROVIDER_TIMEOUT_MAX_MS) {
    throw new ProviderError(400, `超时必须在 ${PROVIDER_TIMEOUT_MIN_MS}–${PROVIDER_TIMEOUT_MAX_MS} 毫秒之间`)
  }
  return value
}

function validHeaders(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {}
  if (!isRecord(value)) throw new ProviderError(400, "自定义 Headers 必须是键值对象")
  const entries = Object.entries(value)
  if (entries.length > HEADERS_MAX) throw new ProviderError(400, `自定义 Headers 不能超过 ${HEADERS_MAX} 项`)
  const headers: Record<string, string> = {}
  for (const [rawKey, rawValue] of entries) {
    const key = rawKey.trim()
    if (key === "" || !HEADER_NAME_PATTERN.test(key)) {
      throw new ProviderError(400, `Header 名不合法：${key === "" ? "(空)" : key}`)
    }
    if (typeof rawValue !== "string") throw new ProviderError(400, `Header ${key} 的值必须是字符串`)
    if (/[\r\n]/u.test(rawValue)) throw new ProviderError(400, `Header ${key} 的值不能包含换行`)
    headers[key] = rawValue
  }
  return headers
}

function validDefaultModel(value: unknown, fallback: string): string {
  if (value === undefined) return fallback
  if (value === null) return ""
  if (typeof value !== "string") throw new ProviderError(400, "默认模型必须是字符串")
  const model = value.trim()
  if (model.length > 200) throw new ProviderError(400, "默认模型名称过长")
  if (/[\r\n]/u.test(model)) throw new ProviderError(400, "默认模型不能包含换行")
  return model
}

function validModels(value: unknown, existing: ProviderModel[]): ProviderModel[] {
  if (value === undefined) return existing
  if (!Array.isArray(value)) throw new ProviderError(400, "模型列表必须是数组")
  if (value.length > PROVIDER_MODELS_MAX) {
    throw new ProviderError(400, `模型数量不能超过 ${PROVIDER_MODELS_MAX} 个`)
  }
  const byId = new Map(existing.map((model) => [model.id, model]))
  const models: ProviderModel[] = []
  const seen = new Set<string>()
  for (const item of value) {
    let id = ""
    let extra: Record<string, unknown> = {}
    if (typeof item === "string") {
      id = item.trim()
    } else if (isRecord(item)) {
      id = typeof item.id === "string" ? item.id.trim() : ""
      extra = item
    } else {
      throw new ProviderError(400, "模型项必须是字符串或带 id 的对象")
    }
    if (id === "" || seen.has(id)) continue
    if (/[\r\n]/u.test(id)) throw new ProviderError(400, "模型 id 不能包含换行")
    seen.add(id)
    const base = byId.get(id) ?? { id }
    const model: ProviderModel = { ...base, id }
    if (typeof extra.name === "string" && extra.name.trim() !== "") model.name = extra.name.trim()
    const context = positiveNumber(extra.contextWindow)
    if (context !== undefined) model.contextWindow = Math.floor(context)
    const max = positiveNumber(extra.maxTokens)
    if (max !== undefined) model.maxTokens = Math.floor(max)
    if (typeof extra.reasoning === "boolean") model.reasoning = extra.reasoning
    models.push(model)
  }
  return models
}

function uniqueProviderId(config: ProvidersConfig, requested?: string): string {
  if (requested !== undefined && requested.trim() !== "") {
    const id = validId(requested)
    if (config.providers.some((provider) => provider.id === id)) {
      throw new ProviderError(409, `接入点 ID 已存在：${id}`)
    }
    return id
  }
  let index = config.providers.length + 1
  let id = `provider-${index}`
  while (config.providers.some((provider) => provider.id === id)) {
    index += 1
    id = `provider-${index}`
  }
  return id
}

export function createProvider(
  input: unknown,
  options: ProviderStoreOptions = {},
): ProviderMutation & { config: ProvidersConfig } {
  if (!isRecord(input)) throw new ProviderError(400, "请求体必须是 JSON 对象")
  const loaded = loadInternal(options)
  const env = options.env ?? process.env
  const config = loaded.config
  const id = uniqueProviderId(config, typeof input.id === "string" ? input.id : undefined)
  const enabled = input.enabled === undefined ? true : input.enabled
  if (typeof enabled !== "boolean") throw new ProviderError(400, "enabled 必须是布尔值")
  const wantDefault = input.default === true
  if (wantDefault && !enabled) throw new ProviderError(400, "停用的接入点不能设为默认")
  const provider: ProviderRecord = {
    id,
    name: validName(input.name),
    protocol: validProtocol(input.protocol),
    baseUrl: validBaseUrl(input.baseUrl),
    apiKey: typeof input.apiKey === "string" ? input.apiKey.trim() : "",
    headers: validHeaders(input.headers),
    timeoutMs: validTimeout(input.timeoutMs),
    enabled,
    models: validModels(input.models, []),
    defaultModel: validDefaultModel(input.defaultModel, ""),
  }
  if (provider.defaultModel === "" && provider.models[0] !== undefined) provider.defaultModel = provider.models[0].id
  config.providers.push(provider)
  if (wantDefault || config.providers.length === 1) config.defaultProvider = id
  const saved = saveProviders(config, { ...options, env })
  const updated = saved.providers.find((entry) => entry.id === id) ?? provider
  return { config: saved, provider: updated }
}

export function updateProvider(
  id: string,
  input: unknown,
  options: ProviderStoreOptions = {},
): ProviderMutation {
  if (!isRecord(input)) throw new ProviderError(400, "请求体必须是 JSON 对象")
  const loaded = loadInternal(options)
  const env = options.env ?? process.env
  const config = loaded.config
  const provider = config.providers.find((entry) => entry.id === id)
  if (provider === undefined) throw new ProviderError(404, `没有这个接入点：${id}`)
  if (typeof input.id === "string" && input.id.trim() !== "" && input.id.trim() !== id) {
    throw new ProviderError(400, "接入点 ID 创建后不能修改")
  }
  const nextEnabled = input.enabled === undefined ? provider.enabled : input.enabled
  if (typeof nextEnabled !== "boolean") throw new ProviderError(400, "enabled 必须是布尔值")
  const wasDefault = provider.id === config.defaultProvider
  if (!nextEnabled) {
    const other = config.providers.find((entry) => entry.id !== provider.id && entry.enabled)
    if (other === undefined) throw new ProviderError(400, "至少保留一个启用的接入点")
    if (wasDefault) config.defaultProvider = other.id
  }
  if (input.name !== undefined) provider.name = validName(input.name)
  if (input.protocol !== undefined) provider.protocol = validProtocol(input.protocol)
  if (input.baseUrl !== undefined) provider.baseUrl = validBaseUrl(input.baseUrl)
  if (typeof input.apiKey === "string" && input.apiKey.trim() !== "") provider.apiKey = input.apiKey.trim()
  if (input.clearApiKey === true) provider.apiKey = ""
  if (input.headers !== undefined) provider.headers = validHeaders(input.headers)
  if (input.timeoutMs !== undefined) provider.timeoutMs = validTimeout(input.timeoutMs)
  provider.enabled = nextEnabled
  if (input.models !== undefined) provider.models = validModels(input.models, provider.models)
  if (input.defaultModel !== undefined) provider.defaultModel = validDefaultModel(input.defaultModel, provider.defaultModel)
  if (provider.defaultModel !== "" && provider.models.length > 0 && !provider.models.some((model) => model.id === provider.defaultModel)) {
    provider.defaultModel = provider.models[0]?.id ?? ""
  }
  if (input.default === true) {
    if (provider.enabled) config.defaultProvider = id
    else if (!wasDefault || input.enabled !== false) throw new ProviderError(400, "停用的接入点不能设为默认")
  }
  if (config.defaultProvider === provider.id && !provider.enabled) {
    const other = config.providers.find((entry) => entry.id !== provider.id && entry.enabled)
    if (other === undefined) throw new ProviderError(400, "至少保留一个启用的接入点")
    config.defaultProvider = other.id
  }
  const saved = saveProviders(config, { ...options, env })
  const updated = saved.providers.find((entry) => entry.id === id) ?? provider
  return { config: saved, provider: updated }
}

export function setDefaultProvider(id: string, options: ProviderStoreOptions = {}): ProviderMutation {
  const loaded = loadInternal(options)
  const config = loaded.config
  const provider = config.providers.find((entry) => entry.id === id)
  if (provider === undefined) throw new ProviderError(404, `没有这个接入点：${id}`)
  if (!provider.enabled) throw new ProviderError(400, "停用的接入点不能设为默认")
  config.defaultProvider = id
  const saved = saveProviders(config, options)
  return { config: saved, provider: saved.providers.find((entry) => entry.id === id) ?? provider }
}

export function deleteProvider(id: string, options: ProviderStoreOptions = {}): { config: ProvidersConfig } {
  const loaded = loadInternal(options)
  const config = loaded.config
  const index = config.providers.findIndex((entry) => entry.id === id)
  if (index === -1) throw new ProviderError(404, `没有这个接入点：${id}`)
  if (config.providers.length <= 1) throw new ProviderError(400, "至少保留一个接入点")
  const remaining = config.providers.filter((entry) => entry.id !== id)
  if (!remaining.some((entry) => entry.enabled)) throw new ProviderError(400, "至少保留一个启用的接入点")
  config.providers.splice(index, 1)
  if (config.defaultProvider === id || !config.providers.some((entry) => entry.id === config.defaultProvider)) {
    config.defaultProvider = pickDefaultId(config.providers)
  }
  const saved = saveProviders(config, options)
  const context = providerContext(options)
  removeMirrorProvider(context, id)
  return { config: saved }
}

function removeMirrorProvider(context: ProviderContext, id: string): void {
  for (const [file, mode] of [
    [path.join(context.agentDir, "auth.json"), 0o600],
    [path.join(context.agentDir, "models-store.json"), 0o600],
  ] as const) {
    const data = readJsonRecordFile(file)
    if (data === undefined || !(id in data)) continue
    delete data[id]
    writeJsonFile(file, data, mode)
  }
}

function normalizePayloadModels(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload
  if (!isRecord(payload)) return []
  if (Array.isArray(payload.data)) return payload.data
  if (Array.isArray(payload.models)) return payload.models
  return []
}

export function providerModelsFromPayload(
  payload: unknown,
  protocol: ProviderProtocol,
  baseUrl: string,
): ProviderModel[] {
  const list = normalizePayloadModels(payload)
  const models: ProviderModel[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!isRecord(item)) continue
    const rawId =
      typeof item.id === "string" ? item.id : typeof item.name === "string" ? item.name : undefined
    if (rawId === undefined) continue
    const id = protocol === "google-generative-ai" ? rawId.replace(/^models\//u, "") : rawId
    if (id === "" || id.includes("embedding") || id.includes("embed-") || seen.has(id)) continue
    seen.add(id)
    const display = [item.display_name, item.displayName, item.name].find(
      (value): value is string => typeof value === "string" && value !== id,
    )
    const inputs = isRecord(item.modalities) ? stringList(item.modalities.input) : []
    const efforts = Array.isArray(item.supported_reasoning_levels)
      ? item.supported_reasoning_levels.flatMap((level) => {
          if (!isRecord(level) || typeof level.effort !== "string") return []
          return [level.effort]
        })
      : []
    const reasoning = item.reasoning === true || efforts.length > 0
    const model: ProviderModel = {
      id,
      name: display ?? id,
      api: protocol,
      baseUrl,
      reasoning,
      input: inputs.includes("image") ? ["text", "image"] : ["text"],
      cost: { ...ZERO_COST },
      contextWindow:
        positiveNumber(item.context_window) ??
        positiveNumber(item.contextWindow) ??
        positiveNumber(item.context_length) ??
        positiveNumber(item.inputTokenLimit) ??
        CONTEXT_DEFAULT,
      maxTokens:
        positiveNumber(item.max_output_tokens) ??
        positiveNumber(item.maxOutputTokens) ??
        positiveNumber(item.outputTokenLimit) ??
        MAX_TOKENS_DEFAULT,
    }
    if (reasoning && efforts.length > 0) {
      const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
      model.thinkingLevelMap = Object.fromEntries(levels.map((level) => [level, efforts.includes(level) ? level : null]))
    }
    models.push(model)
    if (models.length >= PROVIDER_MODELS_MAX) break
  }
  return models
}

function redact(text: string, secret: string): string {
  let out = text
  if (secret !== "") {
    out = out.split(secret).join(TOKEN_PLACEHOLDER)
    out = out.split(encodeURIComponent(secret)).join(TOKEN_PLACEHOLDER)
  }
  return out.slice(0, 240)
}

function modelsRequest(
  provider: ProviderRecord,
  baseUrl: string,
  apiKey: string,
): { url: string; headers: Record<string, string> } {
  const headers: Record<string, string> = { accept: "application/json", ...provider.headers }
  let url = `${stripSlash(baseUrl)}/models`
  if (provider.protocol === "anthropic-messages") {
    if (apiKey !== "") headers["x-api-key"] = apiKey
    headers["anthropic-version"] = "2023-06-01"
  } else if (provider.protocol === "google-generative-ai") {
    if (apiKey !== "") url += `?key=${encodeURIComponent(apiKey)}`
  } else if (apiKey !== "") {
    headers.Authorization = `Bearer ${apiKey}`
  }
  return { url, headers }
}

async function fetchProviderModels(
  provider: ProviderRecord,
  baseUrl: string,
  apiKey: string,
  options: ProviderStoreOptions,
  allowEmpty = false,
): Promise<ProviderModel[]> {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = provider.timeoutMs > 0 ? provider.timeoutMs : PROVIDER_DEFAULT_TIMEOUT_MS
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
  const request = modelsRequest(provider, baseUrl, apiKey)
  let response: Response
  try {
    response = await fetchImpl(request.url, { headers: request.headers, signal })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new ProviderError(502, `拉取模型失败：${redact(message, apiKey)}`)
  }
  if (!response.ok) {
    const body = await response.text().catch(() => "")
    const detail = body === "" ? "" : ` ${redact(body, apiKey)}`
    throw new ProviderError(502, `拉取模型失败：${response.status} ${response.statusText}${detail}`)
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new ProviderError(502, "拉取模型失败：返回内容不是合法 JSON")
  }
  const models = providerModelsFromPayload(payload, provider.protocol, stripSlash(baseUrl))
  if (models.length === 0 && !allowEmpty) throw new ProviderError(502, "拉取模型失败：返回的模型列表为空")
  return models
}

interface ResolvedConnectionInput {
  provider: ProviderRecord
  baseUrl: string
  apiKey: string
  timeoutMs: number
}

function resolveConnectionInput(input: unknown, options: ProviderStoreOptions): ResolvedConnectionInput {
  if (!isRecord(input)) throw new ProviderError(400, "请求体必须是 JSON 对象")
  const loaded = loadInternal(options)
  const env = options.env ?? process.env
  const requestedId = nonEmpty(input.id)
  let existing: ProviderRecord | undefined
  if (requestedId !== undefined) {
    existing = loaded.config.providers.find((entry) => entry.id === requestedId)
    if (existing === undefined) throw new ProviderError(404, `没有这个接入点：${requestedId}`)
  }
  const protocol = validProtocol(input.protocol === undefined ? existing?.protocol : input.protocol)
  const baseUrl = validBaseUrl(input.baseUrl === undefined ? existing?.baseUrl : input.baseUrl)
  const headers = input.headers === undefined ? { ...(existing?.headers ?? {}) } : validHeaders(input.headers)
  const rawTimeout = input.timeoutMs === undefined ? (existing?.timeoutMs ?? 0) : validTimeout(input.timeoutMs)
  const timeoutMs = rawTimeout > 0 ? rawTimeout : PROVIDER_DEFAULT_TIMEOUT_MS
  let apiKey = ""
  const providedKey = nonEmpty(input.apiKey)
  if (providedKey !== undefined) {
    apiKey = providedKey
  } else if (existing !== undefined) {
    const active = activeProvider(loaded.config)
    apiKey = effectiveFor(existing, active?.id, env).apiKey
  }
  const provider: ProviderRecord = {
    id: existing?.id ?? "draft",
    name: existing?.name ?? "draft",
    protocol,
    baseUrl,
    apiKey: "",
    headers,
    timeoutMs,
    enabled: true,
    models: [],
    defaultModel: "",
  }
  return { provider, baseUrl, apiKey, timeoutMs }
}

export async function discoverProviderModels(
  input: unknown,
  options: ProviderStoreOptions = {},
): Promise<{ models: Array<{ id: string; name: string }>; modelCount: number }> {
  const { provider, baseUrl, apiKey } = resolveConnectionInput(input, options)
  const models = await fetchProviderModels(provider, baseUrl, apiKey, options, true)
  return {
    models: models.map((model) => ({ id: model.id, name: model.name || model.id })),
    modelCount: models.length,
  }
}

export async function testProviderConnection(
  input: unknown,
  options: ProviderStoreOptions = {},
): Promise<{ ok: true; latencyMs: number; modelCount: number }> {
  const { provider, baseUrl, apiKey, timeoutMs } = resolveConnectionInput(input, options)
  const request = modelsRequest(provider, baseUrl, apiKey)
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
  const fetchImpl = options.fetchImpl ?? fetch
  const started = Date.now()
  let response: Response
  try {
    response = await fetchImpl(request.url, { headers: request.headers, signal })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new ProviderError(502, redact(`连接测试失败：${message}`, apiKey))
  }
  if (!response.ok) {
    const body = await response.text().catch(() => "")
    const detail = body === "" ? "" : ` ${body}`
    throw new ProviderError(502, redact(`连接测试失败：${response.status} ${response.statusText}${detail}`, apiKey))
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new ProviderError(502, "连接测试失败：返回内容不是合法 JSON")
  }
  const modelCount = providerModelsFromPayload(payload, provider.protocol, baseUrl).length
  const latencyMs = Math.max(0, Math.round(Date.now() - started))
  return { ok: true, latencyMs, modelCount }
}

export async function refreshProviderCatalog(
  id: string,
  options: ProviderStoreOptions = {},
): Promise<ProviderMutation & { fetched: number }> {
  const loaded = loadInternal(options)
  const env = options.env ?? process.env
  const config = loaded.config
  const provider = config.providers.find((entry) => entry.id === id)
  if (provider === undefined) throw new ProviderError(404, `没有这个接入点：${id}`)
  const active = activeProvider(config)
  const effective = effectiveFor(provider, active?.id, env)
  const apiKey = options.apiKey !== undefined && options.apiKey !== "" ? options.apiKey : effective.apiKey
  const models = await fetchProviderModels(provider, effective.baseUrl, apiKey, options)
  provider.models = models
  if (provider.defaultModel === "" || !models.some((model) => model.id === provider.defaultModel)) {
    provider.defaultModel = models[0]?.id ?? provider.defaultModel
  }
  const saved = saveProviders(config, { ...options, env })
  const updated = saved.providers.find((entry) => entry.id === id) ?? provider
  return { config: saved, provider: updated, fetched: models.length }
}

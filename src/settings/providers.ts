import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { DEFAULT_LLM_BASE_URL } from "../shared/llm-defaults.ts"
import { CTRL_PI_MODEL, CTRL_PI_PROVIDER_ID, readJsonRecordFile, syncCtrlPiCompactionSettings } from "../shared/ctrl-pi.ts"

export const PROVIDERS_FILENAME = "providers.json"

export const PROVIDER_PROTOCOLS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
] as const

export type ProviderProtocol = (typeof PROVIDER_PROTOCOLS)[number]

export const PROVIDER_TIMEOUT_MIN_MS = 1_000
export const PROVIDER_TIMEOUT_MAX_MS = 600_000
export const PROVIDER_MODELS_MAX = 500
export const PROVIDER_DEFAULT_TIMEOUT_MS = 30_000
export const PROVIDER_NAME_MAX = 80
export const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u
export const HEADER_NAME_PATTERN = /^[A-Za-z0-9-]+$/u
export const HEADERS_MAX = 50
export const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
export const TOKEN_PLACEHOLDER = "credential"
export const CONTEXT_DEFAULT = 128_000
export const MAX_TOKENS_DEFAULT = 8_192

export interface ProviderModel {
  id: string
  name?: string
  api?: string
  baseUrl?: string
  reasoning?: boolean
  thinkingLevelMap?: Record<string, string | null>
  input?: string[]
  cost?: Record<string, number>
  contextWindow?: number
  maxTokens?: number
}

export interface ProviderRecord {
  id: string
  name: string
  protocol: ProviderProtocol
  baseUrl: string
  apiKey: string
  headers: Record<string, string>
  timeoutMs: number
  enabled: boolean
  models: ProviderModel[]
  defaultModel: string
}

export interface ProvidersConfig {
  version: 1
  defaultProvider: string
  providers: ProviderRecord[]
}

export interface ProviderApiKeyView {
  configured: boolean
  masked: string
  source: "config" | "env" | "none"
  envOverride: boolean
}

export interface ProviderModelView {
  id: string
  name: string
  contextWindow?: number
  maxTokens?: number
  reasoning?: boolean
}

export interface ProviderView {
  id: string
  name: string
  protocol: ProviderProtocol
  baseUrl: string
  enabled: boolean
  isDefault: boolean
  apiKey: ProviderApiKeyView
  headers: Record<string, string>
  timeoutMs?: number
  models: ProviderModelView[]
  defaultModel: string
  baseUrlEnvOverride: boolean
}

export interface ProvidersSnapshot {
  defaultProvider: string
  envOverrides: { baseUrl: boolean; apiKey: boolean }
  providers: ProviderView[]
}

export interface ProviderStoreOptions {
  root?: string
  agentDir?: string
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  apiKey?: string
}

export interface ProviderConnection {
  providerId: string
  protocol: ProviderProtocol
  baseUrl: string
  apiKey?: string
  headers: Record<string, string>
  model: string
}

export interface ProviderRuntimeEntry {
  provider: ProviderRecord
  baseUrl: string
  apiKey: string
  headers: Record<string, string>
}

export interface ProviderMutation {
  config: ProvidersConfig
  provider: ProviderRecord
}

export class ProviderError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = "ProviderError"
    this.status = status
  }
}

export interface ProviderContext {
  root: string
  agentDir: string
}

export interface LoadedProviders {
  context: ProviderContext
  config: ProvidersConfig
  stored: boolean
}

function ctrlRoot(env: NodeJS.ProcessEnv): string {
  const explicit = (env.CTRL_ROOT ?? "").trim()
  return explicit === "" ? path.join(homedir(), ".ctrl") : path.resolve(explicit)
}

export function providerContext(options: ProviderStoreOptions): ProviderContext {
  if (options.root !== undefined) {
    const root = path.resolve(options.root)
    const agentDir =
      options.agentDir !== undefined ? path.resolve(options.agentDir) : path.join(root, "pi-agent")
    return { root, agentDir }
  }
  if (options.agentDir !== undefined) {
    const agentDir = path.resolve(options.agentDir)
    const root = path.basename(agentDir) === "pi-agent" ? path.dirname(agentDir) : agentDir
    return { root, agentDir }
  }
  const env = options.env ?? process.env
  const root = ctrlRoot(env)
  return { root, agentDir: path.join(root, "pi-agent") }
}

function providersPath(context: ProviderContext): string {
  return path.join(context.root, PROVIDERS_FILENAME)
}

export function providersPathForTest(root: string): string {
  return path.join(path.resolve(root), PROVIDERS_FILENAME)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

export function protocolOf(value: unknown): ProviderProtocol | undefined {
  return typeof value === "string" && (PROVIDER_PROTOCOLS as readonly string[]).includes(value)
    ? (value as ProviderProtocol)
    : undefined
}

export function stripSlash(value: string): string {
  return value.replace(/\/+$/u, "")
}

export function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

export function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
}

function textRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {}
  const out: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== "string") continue
    const name = key.trim()
    if (name === "" || !HEADER_NAME_PATTERN.test(name)) continue
    if (/[\r\n]/u.test(raw)) continue
    out[name] = raw
  }
  return out
}

function storedModels(raw: unknown): ProviderModel[] {
  if (!Array.isArray(raw)) return []
  const models: ProviderModel[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!isRecord(item)) continue
    const id = typeof item.id === "string" ? item.id.trim() : ""
    if (id === "" || seen.has(id)) continue
    seen.add(id)
    const model: ProviderModel = { id }
    if (typeof item.name === "string" && item.name !== "") model.name = item.name
    if (typeof item.api === "string") model.api = item.api
    if (typeof item.baseUrl === "string") model.baseUrl = item.baseUrl
    if (typeof item.reasoning === "boolean") model.reasoning = item.reasoning
    if (isRecord(item.thinkingLevelMap)) {
      const map: Record<string, string | null> = {}
      for (const [key, entry] of Object.entries(item.thinkingLevelMap)) {
        if (typeof entry === "string" || entry === null) map[key] = entry
      }
      model.thinkingLevelMap = map
    }
    if (Array.isArray(item.input)) model.input = stringList(item.input)
    if (isRecord(item.cost)) {
      const cost: Record<string, number> = {}
      for (const [key, entry] of Object.entries(item.cost)) {
        if (typeof entry === "number" && Number.isFinite(entry)) cost[key] = entry
      }
      model.cost = cost
    }
    const contextWindow = positiveNumber(item.contextWindow) ?? positiveNumber(item.context_window)
    if (contextWindow !== undefined) model.contextWindow = contextWindow
    const maxTokens = positiveNumber(item.maxTokens) ?? positiveNumber(item.max_tokens)
    if (maxTokens !== undefined) model.maxTokens = maxTokens
    models.push(model)
    if (models.length >= PROVIDER_MODELS_MAX) break
  }
  return models
}

function storedProvider(raw: unknown): ProviderRecord | undefined {
  if (!isRecord(raw)) return undefined
  const id = nonEmpty(raw.id)
  if (id === undefined || !PROVIDER_ID_PATTERN.test(id)) return undefined
  const protocol = protocolOf(raw.protocol) ?? protocolOf(raw.api)
  if (protocol === undefined) return undefined
  const rawBase = nonEmpty(raw.baseUrl)
  if (rawBase === undefined) return undefined
  let baseUrl = rawBase
  try {
    const parsed = new URL(rawBase)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined
    baseUrl = stripSlash(rawBase)
  } catch {
    return undefined
  }
  const timeout = typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) ? raw.timeoutMs : 0
  return {
    id,
    name: nonEmpty(raw.name) ?? id,
    protocol,
    baseUrl,
    apiKey: typeof raw.apiKey === "string" ? raw.apiKey : "",
    headers: textRecord(raw.headers),
    timeoutMs: timeout >= PROVIDER_TIMEOUT_MIN_MS && timeout <= PROVIDER_TIMEOUT_MAX_MS ? Math.floor(timeout) : 0,
    enabled: raw.enabled !== false,
    models: storedModels(raw.models),
    defaultModel: nonEmpty(raw.defaultModel) ?? "",
  }
}

export function pickDefaultId(providers: ProviderRecord[]): string {
  const firstEnabled = providers.find((provider) => provider.enabled)
  return firstEnabled?.id ?? providers[0]?.id ?? ""
}

function normalizeConfig(providers: ProviderRecord[], defaultProvider: string): ProvidersConfig {
  const validDefault = providers.some((provider) => provider.id === defaultProvider && provider.enabled)
  const resolved = validDefault ? defaultProvider : pickDefaultId(providers)
  return { version: 1, defaultProvider: resolved, providers }
}

function readStored(context: ProviderContext): ProvidersConfig | undefined {
  let text: string
  try {
    text = readFileSync(providersPath(context), "utf8")
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.providers)) return undefined
  const providers: ProviderRecord[] = []
  const seen = new Set<string>()
  for (const item of parsed.providers) {
    const provider = storedProvider(item)
    if (provider === undefined || seen.has(provider.id)) continue
    seen.add(provider.id)
    providers.push(provider)
  }
  if (providers.length === 0 && parsed.providers.length > 0) return undefined
  const defaultProvider = nonEmpty(parsed.defaultProvider) ?? ""
  return normalizeConfig(providers, defaultProvider)
}

function legacyProvider(
  id: string,
  auth: Record<string, unknown>,
  store: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): ProviderRecord | undefined {
  const authRecord = isRecord(auth[id]) ? auth[id] : {}
  const storeRecord = isRecord(store[id]) ? store[id] : {}
  const protocol =
    protocolOf(authRecord.api) ?? protocolOf(storeRecord.api) ?? ("openai-completions" as ProviderProtocol)
  const rawBase =
    nonEmpty(authRecord.baseUrl) ??
    nonEmpty(storeRecord.baseUrl) ??
    (id === CTRL_PI_PROVIDER_ID ? nonEmpty(env.PI_DURABLE_BASE_URL) ?? DEFAULT_LLM_BASE_URL : undefined)
  if (rawBase === undefined) return undefined
  let baseUrl = stripSlash(rawBase)
  try {
    const parsed = new URL(rawBase)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined
    baseUrl = stripSlash(rawBase)
  } catch {
    if (id !== CTRL_PI_PROVIDER_ID) return undefined
    baseUrl = DEFAULT_LLM_BASE_URL
  }
  const apiKey =
    typeof authRecord.access === "string"
      ? authRecord.access
      : typeof authRecord.key === "string"
        ? authRecord.key
        : ""
  const models = storedModels(storeRecord.models).filter(
    (model) => model.baseUrl === undefined || stripSlash(model.baseUrl) === baseUrl,
  )
  return {
    id,
    name: id === CTRL_PI_PROVIDER_ID ? "默认接入点" : id,
    protocol,
    baseUrl,
    apiKey,
    headers: {},
    timeoutMs: 0,
    enabled: true,
    models,
    defaultModel: "",
  }
}

function migrateConfig(context: ProviderContext, env: NodeJS.ProcessEnv): ProvidersConfig {
  const auth = readJsonRecordFile(path.join(context.agentDir, "auth.json")) ?? {}
  const store = readJsonRecordFile(path.join(context.agentDir, "models-store.json")) ?? {}
  const settings = readJsonRecordFile(path.join(context.agentDir, "settings.json")) ?? {}
  const ids = new Set<string>()
  for (const [id, value] of Object.entries(auth)) {
    if (!PROVIDER_ID_PATTERN.test(id) || !isRecord(value)) continue
    if (protocolOf(value.api) !== undefined && nonEmpty(value.baseUrl) !== undefined) ids.add(id)
  }
  if (isRecord(auth[CTRL_PI_PROVIDER_ID])) ids.add(CTRL_PI_PROVIDER_ID)
  const providers: ProviderRecord[] = []
  for (const id of ids) {
    const provider = legacyProvider(id, auth, store, env)
    if (provider !== undefined) providers.push(provider)
  }
  if (providers.length === 0 && (nonEmpty(env.PI_DURABLE_BASE_URL) !== undefined || nonEmpty(env.PI_DURABLE_API_KEY) !== undefined)) {
    providers.push({
      id: CTRL_PI_PROVIDER_ID,
      name: "默认接入点",
      protocol: "openai-completions",
      baseUrl: nonEmpty(env.PI_DURABLE_BASE_URL) === undefined ? DEFAULT_LLM_BASE_URL : stripSlash(String(env.PI_DURABLE_BASE_URL).trim()),
      apiKey: "",
      headers: {},
      timeoutMs: 0,
      enabled: true,
      models: [],
      defaultModel: settings.defaultModel !== undefined && typeof settings.defaultModel === "string" ? settings.defaultModel : "",
    })
  }
  const preferredDefault = nonEmpty(settings.defaultProvider)
  const defaultProvider =
    preferredDefault !== undefined && providers.some((provider) => provider.id === preferredDefault)
      ? preferredDefault
      : (providers.find((provider) => provider.id === CTRL_PI_PROVIDER_ID)?.id ?? pickDefaultId(providers))
  const defaultModel = nonEmpty(settings.defaultModel) ?? ""
  for (const provider of providers) {
    const idsForProvider = provider.models.map((model) => model.id)
    provider.defaultModel =
      provider.id === defaultProvider ? (defaultModel || idsForProvider[0] || "") : (idsForProvider[0] ?? "")
    if (provider.defaultModel !== "" && !idsForProvider.includes(provider.defaultModel) && idsForProvider.length > 0) {
      provider.defaultModel = idsForProvider[0] ?? ""
    }
  }
  return normalizeConfig(providers, defaultProvider)
}

export function loadInternal(options: ProviderStoreOptions): LoadedProviders {
  const context = providerContext(options)
  const env = options.env ?? process.env
  const stored = readStored(context)
  if (stored !== undefined) return { context, config: stored, stored: true }
  return { context, config: migrateConfig(context, env), stored: false }
}

export function loadProviders(options: ProviderStoreOptions = {}): ProvidersConfig {
  return loadInternal(options).config
}

export function writeJsonFile(file: string, value: unknown, mode: number): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode })
  chmodSync(temporary, mode)
  renameSync(temporary, file)
}

function materializeModel(provider: ProviderRecord, baseUrl: string, model: ProviderModel): Record<string, unknown> {
  const input = Array.isArray(model.input) && model.input.includes("image") ? ["text", "image"] : ["text"]
  return {
    id: model.id,
    name: model.name ?? model.id,
    api: provider.protocol,
    baseUrl,
    reasoning: model.reasoning === true,
    ...(model.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: model.thinkingLevelMap }),
    input,
    cost: model.cost ?? ZERO_COST,
    contextWindow: positiveNumber(model.contextWindow) ?? CONTEXT_DEFAULT,
    maxTokens: positiveNumber(model.maxTokens) ?? MAX_TOKENS_DEFAULT,
  }
}

export function materializeProviderModels(provider: ProviderRecord, baseUrl: string): ProviderModel[] {
  return provider.models.map((model) => materializeModel(provider, baseUrl, model) as unknown as ProviderModel)
}

function mirrorPiFiles(context: ProviderContext, config: ProvidersConfig): void {
  mkdirSync(context.agentDir, { recursive: true, mode: 0o700 })
  const authFile = path.join(context.agentDir, "auth.json")
  const storeFile = path.join(context.agentDir, "models-store.json")
  const settingsFile = path.join(context.agentDir, "settings.json")
  const auth = readJsonRecordFile(authFile) ?? {}
  const store = readJsonRecordFile(storeFile) ?? {}
  const settings = readJsonRecordFile(settingsFile) ?? {}
  const active = activeProvider(config)
  const now = Date.now()
  for (const provider of config.providers) {
    auth[provider.id] = {
      type: "oauth",
      access: provider.apiKey,
      refresh: "none",
      expires: 4_102_444_800_000,
      baseUrl: provider.baseUrl,
      api: provider.protocol,
    }
    store[provider.id] = {
      checkedAt: now,
      models: materializeProviderModels(provider, provider.baseUrl),
    }
  }
  if (active !== undefined) {
    settings.defaultProvider = active.id
    settings.defaultModel = active.defaultModel || nonEmpty(settings.defaultModel) || active.models[0]?.id || CTRL_PI_MODEL
  }
  writeJsonFile(authFile, auth, 0o600)
  writeJsonFile(storeFile, store, 0o600)
  writeJsonFile(settingsFile, settings, 0o644)
  syncCtrlPiCompactionSettings(context.agentDir)
}

export function saveProviders(config: ProvidersConfig, options: ProviderStoreOptions = {}): ProvidersConfig {
  const context = providerContext(options)
  const normalized = normalizeConfig(config.providers, config.defaultProvider)
  writeJsonFile(providersPath(context), normalized, 0o600)
  mirrorPiFiles(context, normalized)
  return normalized
}

export function ensureProviders(options: ProviderStoreOptions = {}): ProvidersConfig {
  const loaded = loadInternal(options)
  if (!loaded.stored) {
    writeJsonFile(providersPath(loaded.context), loaded.config, 0o600)
  }
  return loaded.config
}

export function activeProvider(config: ProvidersConfig): ProviderRecord | undefined {
  const preferred = config.providers.find((provider) => provider.id === config.defaultProvider && provider.enabled)
  if (preferred !== undefined) return preferred
  const enabled = config.providers.find((provider) => provider.enabled)
  if (enabled !== undefined) return enabled
  return undefined
}

function envBaseUrl(env: NodeJS.ProcessEnv): string | undefined {
  const raw = nonEmpty(env.PI_DURABLE_BASE_URL)
  return raw === undefined ? undefined : stripSlash(raw)
}

function envApiKey(env: NodeJS.ProcessEnv): string | undefined {
  return nonEmpty(env.PI_DURABLE_API_KEY)
}

export function effectiveFor(provider: ProviderRecord, activeId: string | undefined, env: NodeJS.ProcessEnv): {
  baseUrl: string
  apiKey: string
  baseOverride: boolean
  keyOverride: boolean
} {
  const active = provider.id === activeId
  const base = active ? envBaseUrl(env) : undefined
  const key = active ? envApiKey(env) : undefined
  return {
    baseUrl: base ?? provider.baseUrl,
    apiKey: key ?? provider.apiKey,
    baseOverride: base !== undefined,
    keyOverride: key !== undefined,
  }
}

export function runtimeProviders(options: ProviderStoreOptions = {}): ProviderRuntimeEntry[] {
  const loaded = loadInternal(options)
  const env = options.env ?? process.env
  const active = activeProvider(loaded.config)
  const enabled = loaded.config.providers.filter((provider) => provider.enabled)
  const ordered = active === undefined ? enabled : [active, ...enabled.filter((provider) => provider.id !== active.id)]
  return ordered.map((provider) => {
    const effective = effectiveFor(provider, active?.id, env)
    return { provider, baseUrl: effective.baseUrl, apiKey: effective.apiKey, headers: provider.headers }
  })
}

export function providerConnection(options: ProviderStoreOptions = {}): ProviderConnection | undefined {
  const loaded = loadInternal(options)
  const env = options.env ?? process.env
  const active = activeProvider(loaded.config)
  if (active === undefined) return undefined
  const effective = effectiveFor(active, active.id, env)
  return {
    providerId: active.id,
    protocol: active.protocol,
    baseUrl: effective.baseUrl,
    ...(effective.apiKey === "" ? {} : { apiKey: effective.apiKey }),
    headers: active.headers,
    model: active.defaultModel,
  }
}

export function providerModelNames(options: ProviderStoreOptions = {}): string[] {
  const config = loadProviders(options)
  const ids: string[] = []
  for (const provider of config.providers) {
    if (!provider.enabled) continue
    for (const model of provider.models) {
      if (model.id !== "" && !ids.includes(model.id)) ids.push(model.id)
    }
  }
  return ids
}

function maskSecret(secret: string): string {
  if (secret === "") return ""
  if (secret.length <= 8) return "••••••"
  return `••••${secret.slice(-4)}`
}

function viewModel(model: ProviderModel): ProviderModelView {
  const view: ProviderModelView = { id: model.id, name: model.name ?? model.id }
  const contextWindow = positiveNumber(model.contextWindow)
  const maxTokens = positiveNumber(model.maxTokens)
  if (contextWindow !== undefined) view.contextWindow = Math.floor(contextWindow)
  if (maxTokens !== undefined) view.maxTokens = Math.floor(maxTokens)
  if (typeof model.reasoning === "boolean") view.reasoning = model.reasoning
  return view
}

function providerViewOf(
  provider: ProviderRecord,
  isDefault: boolean,
  activeId: string | undefined,
  env: NodeJS.ProcessEnv,
): ProviderView {
  const effective = effectiveFor(provider, activeId, env)
  const source: ProviderApiKeyView["source"] =
    effective.keyOverride ? "env" : provider.apiKey !== "" ? "config" : "none"
  const view: ProviderView = {
    id: provider.id,
    name: provider.name,
    protocol: provider.protocol,
    baseUrl: effective.baseUrl,
    enabled: provider.enabled,
    isDefault,
    apiKey: {
      configured: effective.apiKey !== "",
      masked: maskSecret(effective.apiKey),
      source,
      envOverride: effective.keyOverride,
    },
    headers: { ...provider.headers },
    models: provider.models.map(viewModel),
    defaultModel: provider.defaultModel,
    baseUrlEnvOverride: effective.baseOverride,
  }
  if (provider.timeoutMs > 0) view.timeoutMs = provider.timeoutMs
  return view
}

export function describeConfig(config: ProvidersConfig, env: NodeJS.ProcessEnv = process.env): ProvidersSnapshot {
  const active = activeProvider(config)
  const validDefault =
    config.defaultProvider !== "" && config.providers.some((provider) => provider.id === config.defaultProvider)
      ? config.defaultProvider
      : (active?.id ?? pickDefaultId(config.providers))
  return {
    defaultProvider: validDefault,
    envOverrides: { baseUrl: envBaseUrl(env) !== undefined, apiKey: envApiKey(env) !== undefined },
    providers: config.providers.map((provider) =>
      providerViewOf(provider, provider.id === validDefault, active?.id, env),
    ),
  }
}

export function describeProviders(options: ProviderStoreOptions = {}): ProvidersSnapshot {
  const loaded = loadInternal(options)
  const env = options.env ?? process.env
  return describeConfig(loaded.config, env)
}


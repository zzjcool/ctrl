import path from "node:path"
import type { ExtensionAPI, ProviderConfig, ProviderModelConfig, ToolCallEvent } from "@earendil-works/pi-coding-agent"
import { identityHeaders } from "../engine/llm.ts"
import { truncateBashToolResult } from "./bash-result-truncation.ts"
import { boundCompactionPreviousSummary } from "./compaction-guard.ts"
import { createResponsesStreamSimple } from "./responses-chain.ts"
import { retainRecentImages } from "./pi-image-retention.ts"
import { resolveImageKeepRecent } from "../shared/image-retention.ts"
import { stripThinkingBlocks, thinkingReplayEnabled } from "../shared/thinking-replay.ts"
import {
  CTRL_PI_AGENT_ENV,
  CTRL_PI_PROVIDER_ID,
  CTRL_PI_TASK_ENV,
  ctrlPiAgentDir,
  readJsonRecordFile,
} from "../shared/ctrl-pi.ts"

export interface CtrlPiIdentity {
  agent?: string
  task?: string
}

export const FOCUS_PI_IDENTITY: CtrlPiIdentity = { agent: "focus", task: "focus_actor" }

export const WORKER_PI_IDENTITY: CtrlPiIdentity = { agent: "worker", task: "worker" }

export const JOB_PI_IDENTITY: CtrlPiIdentity = { agent: "worker", task: "job" }

export const DEFAULT_BASH_TIMEOUT_SECONDS = 600

export const MAX_BASH_TIMEOUT_SECONDS = 600

export function enforceBashTimeoutGuard(event: ToolCallEvent): void {
  if (event.toolName !== "bash") return
  const input = event.input as unknown as Record<string, unknown>
  const timeout = input.timeout
  if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0) {
    input.timeout = DEFAULT_BASH_TIMEOUT_SECONDS
    return
  }
  if (timeout > MAX_BASH_TIMEOUT_SECONDS) input.timeout = MAX_BASH_TIMEOUT_SECONDS
}

export function identityFromEnv(env: NodeJS.ProcessEnv = process.env): CtrlPiIdentity {
  const agent = env[CTRL_PI_AGENT_ENV]?.trim()
  const task = env[CTRL_PI_TASK_ENV]?.trim()
  return {
    agent: agent !== undefined && agent !== "" ? agent : JOB_PI_IDENTITY.agent,
    task: task !== undefined && task !== "" ? task : JOB_PI_IDENTITY.task,
  }
}

export function applyCtrlIdentityHeaders(
  headers: Record<string, string | null>,
  identity: CtrlPiIdentity | undefined,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const desired = identityHeaders(identity, env)
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase()
    if (lower === "user-agent" || lower.startsWith("x-ctrl-")) delete headers[key]
  }
  headers["User-Agent"] = desired["user-agent"] ?? ""
  headers["x-ctrl-client"] = desired["x-ctrl-client"] ?? ""
  headers["x-ctrl-agent"] = desired["x-ctrl-agent"] ?? ""
  headers["x-ctrl-task"] = desired["x-ctrl-task"] ?? ""
}

type RefreshContext = Parameters<NonNullable<ProviderConfig["refreshModels"]>>[0]
type EndpointApi = "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai"

const PROTOCOLS: readonly EndpointApi[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
]

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

interface EndpointCredentials {
  access: string
  baseUrl: string
  api: EndpointApi
  refresh?: string
  expires?: number
}

interface RawModel {
  id?: unknown
  name?: unknown
  display_name?: unknown
  displayName?: unknown
  context_window?: unknown
  contextWindow?: unknown
  context_length?: unknown
  inputTokenLimit?: unknown
  max_output_tokens?: unknown
  maxOutputTokens?: unknown
  outputTokenLimit?: unknown
  reasoning?: unknown
  supported_reasoning_levels?: unknown
  modalities?: { input?: unknown }
}

function protocolOf(value: unknown): EndpointApi | undefined {
  return typeof value === "string" && (PROTOCOLS as readonly string[]).includes(value)
    ? (value as EndpointApi)
    : undefined
}

function credentialsOf(value: unknown): EndpointCredentials | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Record<string, unknown>
  const access = typeof record.access === "string" ? record.access : ""
  const baseUrl = typeof record.baseUrl === "string" ? record.baseUrl.replace(/\/+$/u, "") : ""
  const api = protocolOf(record.api)
  if (access === "" || baseUrl === "" || api === undefined) return undefined
  return {
    access,
    baseUrl,
    api,
    ...(typeof record.refresh === "string" ? { refresh: record.refresh } : {}),
    ...(typeof record.expires === "number" ? { expires: record.expires } : {}),
  }
}

function savedCredentials(agentDir: string): EndpointCredentials | undefined {
  const stored = readJsonRecordFile(path.join(agentDir, "auth.json"))
  return credentialsOf(stored?.[CTRL_PI_PROVIDER_ID])
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
}

function toModel(raw: RawModel, api: EndpointApi, baseUrl: string): ProviderModelConfig | undefined {
  const rawId = typeof raw.id === "string" ? raw.id : typeof raw.name === "string" ? raw.name : undefined
  if (rawId === undefined) return undefined
  const id = api === "google-generative-ai" ? rawId.replace(/^models\//u, "") : rawId
  if (id === "" || id.includes("embedding") || id.includes("embed-")) return undefined
  const display = [raw.display_name, raw.displayName, raw.name].find(
    (value): value is string => typeof value === "string" && value !== rawId,
  )
  const inputs = stringList(raw.modalities?.input)
  const efforts = Array.isArray(raw.supported_reasoning_levels)
    ? raw.supported_reasoning_levels.flatMap((level) => {
        if (typeof level !== "object" || level === null) return []
        const effort = (level as { effort?: unknown }).effort
        return typeof effort === "string" ? [effort] : []
      })
    : []
  const reasoning = raw.reasoning === true || efforts.length > 0
  return {
    id,
    name: display ?? id,
    api,
    baseUrl,
    reasoning,
    ...(reasoning && efforts.length > 0
      ? {
          thinkingLevelMap: Object.fromEntries(
            THINKING_LEVELS.map((level) => [level, efforts.includes(level) ? level : null]),
          ),
        }
      : {}),
    input: inputs.includes("image") ? ["text", "image"] : ["text"],
    cost: ZERO_COST,
    contextWindow:
      positiveNumber(raw.context_window) ??
      positiveNumber(raw.contextWindow) ??
      positiveNumber(raw.context_length) ??
      positiveNumber(raw.inputTokenLimit) ??
      128000,
    maxTokens:
      positiveNumber(raw.max_output_tokens) ??
      positiveNumber(raw.maxOutputTokens) ??
      positiveNumber(raw.outputTokenLimit) ??
      8192,
  } as ProviderModelConfig
}

function modelsFromPayload(payload: unknown, api: EndpointApi, baseUrl: string): ProviderModelConfig[] {
  const list = Array.isArray(payload)
    ? payload
    : typeof payload === "object" && payload !== null && Array.isArray((payload as { data?: unknown }).data)
      ? (payload as { data: unknown[] }).data
      : typeof payload === "object" && payload !== null && Array.isArray((payload as { models?: unknown }).models)
        ? (payload as { models: unknown[] }).models
        : []
  const seen = new Set<string>()
  const models: ProviderModelConfig[] = []
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue
    const model = toModel(item as RawModel, api, baseUrl)
    if (model === undefined || seen.has(model.id)) continue
    seen.add(model.id)
    models.push(model)
  }
  return models
}

async function fetchModels(
  credentials: EndpointCredentials,
  signal: AbortSignal,
  identity: CtrlPiIdentity,
): Promise<ProviderModelConfig[]> {
  const headers: Record<string, string> = { Accept: "application/json" }
  let url = `${credentials.baseUrl}/models`
  if (credentials.api === "anthropic-messages") {
    headers["x-api-key"] = credentials.access
    headers["anthropic-version"] = "2023-06-01"
  } else if (credentials.api === "google-generative-ai") {
    url += `?key=${encodeURIComponent(credentials.access)}`
  } else {
    headers.Authorization = `Bearer ${credentials.access}`
  }
  applyCtrlIdentityHeaders(headers, identity)
  const response = await fetch(url, { headers, signal })
  if (!response.ok) {
    const body = await response.text().catch(() => "")
    throw new Error(`${CTRL_PI_PROVIDER_ID}: ${response.status} ${response.statusText} ${body.slice(0, 200)}`)
  }
  const models = modelsFromPayload(await response.json(), credentials.api, credentials.baseUrl)
  if (models.length === 0) throw new Error(`${CTRL_PI_PROVIDER_ID}: model list was empty`)
  return models
}

function storedModelOf(raw: unknown, credentials: EndpointCredentials): ProviderModelConfig | undefined {
  if (typeof raw !== "object" || raw === null) return undefined
  const record = raw as Record<string, unknown>
  const id = typeof record.id === "string" ? record.id : ""
  if (id === "") return undefined
  const api = protocolOf(record.api) ?? credentials.api
  const baseUrl = typeof record.baseUrl === "string" && record.baseUrl !== "" ? record.baseUrl : credentials.baseUrl
  if (baseUrl !== credentials.baseUrl) return undefined
  const inputs = stringList(record.input)
  return {
    id,
    name: typeof record.name === "string" && record.name !== "" ? record.name : id,
    api,
    baseUrl,
    reasoning: record.reasoning === true,
    ...(typeof record.thinkingLevelMap === "object" && record.thinkingLevelMap !== null
      ? { thinkingLevelMap: record.thinkingLevelMap }
      : {}),
    input: inputs.includes("image") ? ["text", "image"] : ["text"],
    cost: typeof record.cost === "object" && record.cost !== null ? record.cost : ZERO_COST,
    contextWindow: positiveNumber(record.contextWindow) ?? 128000,
    maxTokens: positiveNumber(record.maxTokens) ?? 8192,
  } as ProviderModelConfig
}

function matchingStoredModels(raw: unknown, credentials: EndpointCredentials): ProviderModelConfig[] {
  if (!Array.isArray(raw)) return []
  const models: ProviderModelConfig[] = []
  for (const item of raw) {
    const model = storedModelOf(item, credentials)
    if (model !== undefined) models.push(model)
  }
  return models
}

function fileStoredModels(agentDir: string, credentials: EndpointCredentials): ProviderModelConfig[] {
  const store = readJsonRecordFile(path.join(agentDir, "models-store.json"))
  const entry = store?.[CTRL_PI_PROVIDER_ID]
  if (typeof entry !== "object" || entry === null) return []
  return matchingStoredModels((entry as { models?: unknown }).models, credentials)
}

interface CtrlProviderExtensionOptions {
  env?: NodeJS.ProcessEnv
  memoryDbPath?: string
  chainEnabled?: () => boolean
}

export function createCtrlProviderExtension(
  agentDir: string = defaultAgentDir(),
  identity?: CtrlPiIdentity,
  options: CtrlProviderExtensionOptions = {},
): (pi: ExtensionAPI) => void {
  const env = options.env ?? process.env
  return (pi: ExtensionAPI): void => {
    const resolvedIdentity = identity ?? identityFromEnv(env)
    pi.on("before_provider_headers", (event) => {
      applyCtrlIdentityHeaders(event.headers, resolvedIdentity)
    })
    pi.on("tool_call", (event) => enforceBashTimeoutGuard(event))
    pi.on("context", (event) => {
      const messages = retainRecentImages(event.messages, resolveImageKeepRecent(env))
      const settings = readJsonRecordFile(path.join(agentDir, "settings.json"))
      return { messages: thinkingReplayEnabled(settings?.thinkingReplay, env) ? messages : stripThinkingBlocks(messages) }
    })
    pi.on("tool_result", (event) => truncateBashToolResult(event))
    pi.on("session_before_compact", (event) => boundCompactionPreviousSummary(event))
    const saved = savedCredentials(agentDir)
    const stored = saved === undefined ? [] : fileStoredModels(agentDir, saved)
    const streamSimple = saved?.api === "openai-responses"
      ? createResponsesStreamSimple({
          agentDir,
          identity: resolvedIdentity,
          env,
          ...(options.memoryDbPath === undefined ? {} : { memoryDbPath: options.memoryDbPath }),
          ...(options.chainEnabled === undefined ? {} : { chainEnabled: options.chainEnabled }),
        })
      : undefined
    pi.registerProvider(CTRL_PI_PROVIDER_ID, {
      name: "Custom endpoint",
      baseUrl: saved?.baseUrl ?? "https://placeholder.invalid/v1",
      api: (saved?.api ?? "openai-completions") as ProviderConfig["api"],
      models: stored,
      ...(streamSimple === undefined ? {} : { streamSimple }),
      oauth: {
        name: "Custom endpoint (URL + key)",
        login: async () => {
          throw new Error("ctrl credentials live in the ctrl pi agent directory")
        },
        refreshToken: async (credentials) => credentials,
        getApiKey: (credentials) => String((credentials as unknown as Record<string, unknown>).access ?? ""),
      },
      refreshModels: async (context: RefreshContext): Promise<ProviderModelConfig[]> => {
        const credential = credentialsOf(context.credential) ?? savedCredentials(agentDir)
        const cached = credential === undefined ? [] : matchingStoredModels(context.stored?.models, credential)
        const fallback = credential === undefined ? [] : fileStoredModels(agentDir, credential)
        const restored = cached.length > 0 ? cached : fallback
        if (credential === undefined || !context.allowNetwork || context.signal.aborted) return restored
        try {
          const models = await fetchModels(credential, context.signal, resolvedIdentity)
          if (context.signal.aborted) return restored
          await context.publish({ persist: { models: models as never, checkedAt: Date.now() } })
          return models
        } catch (error) {
          if (context.signal.aborted || restored.length === 0) throw error
          return restored
        }
      },
    })
  }
}

function defaultAgentDir(): string {
  const explicit = process.env.PI_CODING_AGENT_DIR?.trim()
  return explicit !== undefined && explicit !== "" ? path.resolve(explicit) : ctrlPiAgentDir()
}

export default function ctrlProviderExtension(pi: ExtensionAPI): void {
  createCtrlProviderExtension(defaultAgentDir(), identityFromEnv())(pi)
}

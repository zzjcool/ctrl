import path from "node:path"
import type { ExtensionAPI, ProviderConfig, ProviderModelConfig, ToolCallEvent } from "@earendil-works/pi-coding-agent"
import { identityHeaders } from "../engine/llm.ts"
import { truncateBashToolResult } from "./bash-result-truncation.ts"
import { boundCompactionPreviousSummary } from "./compaction-guard.ts"
import { createResponsesStreamSimple } from "./responses-chain.ts"
import { retainRecentImages } from "./pi-image-retention.ts"
import { resolveImageKeepRecent } from "../shared/image-retention.ts"
import { stripThinkingBlocks, thinkingReplayEnabled } from "../shared/thinking-replay.ts"
import { DEFAULT_LLM_BASE_URL } from "../shared/llm-defaults.ts"
import {
  CTRL_PI_AGENT_ENV,
  CTRL_PI_MODEL,
  CTRL_PI_PROVIDER_ID,
  CTRL_PI_TASK_ENV,
  ctrlPiAgentDir,
  readJsonRecordFile,
} from "../shared/ctrl-pi.ts"
import { materializeProviderModels, runtimeProviders } from "../settings/providers.ts"
import type { ProviderModel, ProviderRecord, ProviderRuntimeEntry } from "../settings/providers.ts"
import { refreshProviderCatalog } from "../settings/provider-admin.ts"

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

interface CtrlProviderExtensionOptions {
  env?: NodeJS.ProcessEnv
  memoryDbPath?: string
  chainEnabled?: () => boolean
  ctrlRoot?: string
}

type RefreshContext = Parameters<NonNullable<ProviderConfig["refreshModels"]>>[0]

function accessOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const access = (value as Record<string, unknown>).access
  return typeof access === "string" && access !== "" ? access : undefined
}

function fallbackEntry(): ProviderRuntimeEntry {
  const provider: ProviderRecord = {
    id: CTRL_PI_PROVIDER_ID,
    name: "默认接入点",
    protocol: "openai-completions",
    baseUrl: DEFAULT_LLM_BASE_URL,
    apiKey: "",
    headers: {},
    timeoutMs: 0,
    enabled: true,
    models: [],
    defaultModel: CTRL_PI_MODEL,
  }
  return { provider, baseUrl: DEFAULT_LLM_BASE_URL, apiKey: "", headers: {} }
}

function asModelConfigs(models: ProviderModel[]): ProviderModelConfig[] {
  return models as unknown as ProviderModelConfig[]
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
    const storeOptions = {
      agentDir,
      ...(options.ctrlRoot === undefined ? {} : { root: options.ctrlRoot }),
      env,
    }
    const loaded = runtimeProviders(storeOptions)
    const entries = loaded.length === 0 ? [fallbackEntry()] : loaded
    for (const entry of entries) {
      registerEntry(pi, entry, storeOptions, resolvedIdentity, agentDir, options)
    }
  }
}

function registerEntry(
  pi: ExtensionAPI,
  entry: ProviderRuntimeEntry,
  storeOptions: { agentDir: string; root?: string; env: NodeJS.ProcessEnv },
  resolvedIdentity: CtrlPiIdentity,
  agentDir: string,
  options: CtrlProviderExtensionOptions,
): void {
  const provider = entry.provider
  const restored = asModelConfigs(materializeProviderModels(provider, entry.baseUrl))
  const streamSimple =
    provider.protocol === "openai-responses"
      ? createResponsesStreamSimple({
          agentDir,
          identity: resolvedIdentity,
          env: storeOptions.env,
          ...(options.memoryDbPath === undefined ? {} : { memoryDbPath: options.memoryDbPath }),
          ...(options.chainEnabled === undefined ? {} : { chainEnabled: options.chainEnabled }),
        })
      : undefined
  const config: ProviderConfig = {
    name: provider.name,
    baseUrl: entry.baseUrl,
    api: provider.protocol as ProviderConfig["api"],
    ...(Object.keys(entry.headers).length === 0 ? {} : { headers: entry.headers }),
    models: restored,
    ...(streamSimple === undefined ? {} : { streamSimple }),
    oauth: {
      name: provider.name,
      login: async () => {
        throw new Error("ctrl credentials live in the ctrl pi agent directory")
      },
      refreshToken: async (credentials) => credentials,
      getApiKey: (credentials) => String((credentials as unknown as Record<string, unknown>).access ?? ""),
    },
    refreshModels: async (context: RefreshContext): Promise<ProviderModelConfig[]> => {
      if (!context.allowNetwork || context.signal.aborted) return restored
      const credential = accessOf(context.credential)
      try {
        const result = await refreshProviderCatalog(provider.id, {
          ...storeOptions,
          signal: context.signal,
          ...(credential === undefined ? {} : { apiKey: credential }),
        })
        const updated = materializeProviderModels(result.provider, result.provider.baseUrl)
        const models = asModelConfigs(updated)
        if (context.signal.aborted) return restored
        await context.publish({ persist: { models: models as never, checkedAt: Date.now() } })
        return models
      } catch (error) {
        if (context.signal.aborted || restored.length > 0) return restored
        throw error
      }
    },
  }
  pi.registerProvider(provider.id, config)
}

function defaultAgentDir(): string {
  const explicit = process.env.PI_CODING_AGENT_DIR?.trim()
  return explicit !== undefined && explicit !== "" ? path.resolve(explicit) : ctrlPiAgentDir()
}

export default function ctrlProviderExtension(pi: ExtensionAPI): void {
  createCtrlProviderExtension(defaultAgentDir(), identityFromEnv(), { env: process.env })(pi)
}

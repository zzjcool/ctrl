import { createChatCompletionsClient, MODEL_INHERIT } from "../engine/llm.ts"
import type { ChatCompletionsClientOptions } from "../engine/llm.ts"
import { promptCacheKeyFor } from "../engine/llm-cache.ts"
import type { LlmClient } from "../engine/types.ts"
import type { UsageKind } from "../memory/usage.ts"
import { getSetting, isOverridden } from "../settings/settings.ts"
import { knownModels } from "../settings/models.ts"
import { providerConnection } from "../settings/providers.ts"

const MODEL_SETTING_BY_KIND: Readonly<Record<UsageKind, string>> = {
  turn: "turnModel",
  focus_actor: "turnModel",
  subagent: "turnModel",
  wake: "turnModel",
  heartbeat: "turnModel",
  dream: "dreamModel",
  scheduler: "schedulerModel",
  worker: "turnModel",
  compaction: "dreamModel",
}

const EFFORT_SETTING_BY_KIND: Readonly<Record<UsageKind, string>> = {
  turn: "turnEffort",
  focus_actor: "turnEffort",
  subagent: "turnEffort",
  wake: "turnEffort",
  heartbeat: "turnEffort",
  dream: "dreamEffort",
  scheduler: "schedulerEffort",
  worker: "turnEffort",
  compaction: "dreamEffort",
}

export function resolveModelSetting(kind: UsageKind, requested: string): string {
  const choice = String(getSetting(MODEL_SETTING_BY_KIND[kind]))
  if (choice === MODEL_INHERIT) return requested
  if (!knownModels().includes(choice)) return requested
  return choice
}

export function resolveEffortSetting(kind: UsageKind, base: string | undefined): string | undefined {
  const key = EFFORT_SETTING_BY_KIND[kind]
  return isOverridden(key) ? String(getSetting(key)) : base
}

interface CompactionLlmSource {
  createLlm: (requested: string, kind?: UsageKind) => LlmClient
  defaultModel: string
}

export function compactingLlm(source: CompactionLlmSource): LlmClient {
  return source.createLlm(source.defaultModel, "compaction")
}

export const MAX_CACHED_CLIENTS = 8

export interface DynamicClientResolution {
  signature: string
  model?: string
  options: Partial<ChatCompletionsClientOptions>
}

interface SettingLlmFactoryOptions {
  baseModel: string
  baseEffort?: string
  env: NodeJS.ProcessEnv
  maxTokens: number
  agent?: string
  clientOptions?: Partial<ChatCompletionsClientOptions>
  resolveClient?: () => DynamicClientResolution | undefined
  cache?: Map<string, LlmClient>
  wrap?: (client: LlmClient, kind: UsageKind) => LlmClient
}

export function providerClientResolver(input: { root: string; env: NodeJS.ProcessEnv; explicitModel?: string }): () => DynamicClientResolution | undefined {
  const explicit = input.explicitModel?.trim() ?? ""
  return () => {
    const current = providerConnection(input)
    if (current === undefined) return undefined
    const signature = [current.providerId, current.baseUrl, current.apiKey ?? "", JSON.stringify(current.headers), current.model].join("\u0000")
    return {
      signature,
      ...(explicit !== "" || current.model === "" ? {} : { model: current.model }),
      options: {
        baseUrl: current.baseUrl,
        ...(current.apiKey === undefined ? {} : { apiKey: current.apiKey }),
        headers: current.headers,
      },
    }
  }
}

export type SettingLlmFactory = (requested: string, kind?: UsageKind) => LlmClient

export function createSettingLlmFactory(opts: SettingLlmFactoryOptions): SettingLlmFactory {
  const clients = opts.cache ?? new Map<string, LlmClient>()
  return (requested: string, kind: UsageKind = "turn"): LlmClient => {
    const resolved = opts.resolveClient?.()
    const baseModel = resolved?.model ?? opts.baseModel
    const asked = requested === "" || requested === opts.baseModel ? baseModel : requested
    const model = resolveModelSetting(kind, asked)
    const signature = resolved?.signature ?? ""
    const cacheKey = signature === "" ? `${kind}\u0000${model}` : `${kind}\u0000${signature}\u0000${model}`
    const cached = clients.get(cacheKey)
    if (cached !== undefined) {
      clients.delete(cacheKey)
      clients.set(cacheKey, cached)
      return cached
    }
    const built = createChatCompletionsClient({
      ...opts.clientOptions,
      ...(resolved?.options ?? {}),
      model,
      env: opts.env,
      maxTokens: opts.maxTokens,
      sessionId: opts.clientOptions?.sessionId ?? promptCacheKeyFor(opts.agent, kind),
      reasoningEffort: () => resolveEffortSetting(kind, opts.baseEffort),
      identity: {
        ...(opts.agent === undefined ? {} : { agent: opts.agent }),
        task: kind,
      },
    })
    const client = opts.wrap === undefined ? built : opts.wrap(built, kind)
    if (clients.size >= MAX_CACHED_CLIENTS) {
      const oldest = clients.keys().next().value
      if (oldest !== undefined) clients.delete(oldest)
    }
    clients.set(cacheKey, client)
    return client
  }
}

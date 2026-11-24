import { createChatCompletionsClient, MODEL_INHERIT } from "../engine/llm.ts"
import type { ChatCompletionsClientOptions } from "../engine/llm.ts"
import type { LlmClient } from "../engine/types.ts"
import type { UsageKind } from "../memory/usage.ts"
import { getSetting, isOverridden } from "../settings/settings.ts"
import { knownModels } from "../settings/models.ts"

export const MODEL_SETTING_BY_KIND: Readonly<Record<UsageKind, string>> = {
  turn: "turnModel",
  wake: "turnModel",
  heartbeat: "turnModel",
  dream: "dreamModel",
  scheduler: "schedulerModel",
}

export const EFFORT_SETTING_BY_KIND: Readonly<Record<UsageKind, string>> = {
  turn: "turnEffort",
  wake: "turnEffort",
  heartbeat: "turnEffort",
  dream: "dreamEffort",
  scheduler: "schedulerEffort",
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

export interface SettingLlmFactoryOptions {
  baseModel: string
  baseEffort?: string
  env: NodeJS.ProcessEnv
  maxTokens: number
  agent?: string
  clientOptions?: Partial<ChatCompletionsClientOptions>
  wrap?: (client: LlmClient, kind: UsageKind) => LlmClient
}

export type SettingLlmFactory = (requested: string, kind?: UsageKind) => LlmClient

export function createSettingLlmFactory(opts: SettingLlmFactoryOptions): SettingLlmFactory {
  const clients = new Map<string, LlmClient>()
  return (requested: string, kind: UsageKind = "turn"): LlmClient => {
    const model = resolveModelSetting(kind, requested === "" ? opts.baseModel : requested)
    const cacheKey = `${kind}\u0000${model}`
    const cached = clients.get(cacheKey)
    if (cached !== undefined) return cached
    const built = createChatCompletionsClient({
      ...opts.clientOptions,
      model,
      env: opts.env,
      maxTokens: opts.maxTokens,
      reasoningEffort: () => resolveEffortSetting(kind, opts.baseEffort),
      identity: {
        ...(opts.agent === undefined ? {} : { agent: opts.agent }),
        task: kind,
      },
    })
    const client = opts.wrap === undefined ? built : opts.wrap(built, kind)
    clients.set(cacheKey, client)
    return client
  }
}

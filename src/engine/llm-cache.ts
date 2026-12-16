import type { LlmCompleteRequest } from "./types.ts"

export const PROMPT_CACHE_KEY_MAX_CHARS = 64

export interface PromptCacheOptions {
  identity?: { agent?: string; task?: string }
  sessionId?: string
  promptCacheKey?: string
}

export interface PromptCacheIdentity {
  sessionId: string
  cacheKey: string
}

export function clampPromptCacheKey(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  if (value === "") return undefined
  return value.length <= PROMPT_CACHE_KEY_MAX_CHARS ? value : value.slice(0, PROMPT_CACHE_KEY_MAX_CHARS)
}

export function defaultPromptCacheKey(identity: { agent?: string; task?: string } | undefined): string {
  const agent = identity?.agent !== undefined && identity.agent !== "" ? identity.agent : "ctrl"
  const task = identity?.task !== undefined && identity.task !== "" ? identity.task : "turn"
  return `ctrl:${agent}:${task}`
}

export function promptCacheKeyFor(agent: string | undefined, kind: string): string {
  return defaultPromptCacheKey({ agent: agent ?? "ctrl", task: kind })
}

export function resolvePromptCache(
  req: Pick<LlmCompleteRequest, "sessionId" | "promptCacheKey">,
  opts: PromptCacheOptions,
): PromptCacheIdentity {
  const explicitSession = req.sessionId ?? opts.sessionId
  const explicitKey = req.promptCacheKey ?? opts.promptCacheKey
  const fallback = defaultPromptCacheKey(opts.identity)
  const sessionId = clampPromptCacheKey(explicitSession ?? explicitKey ?? fallback) ?? fallback
  const cacheKey = clampPromptCacheKey(explicitKey ?? explicitSession ?? fallback) ?? fallback
  return { sessionId, cacheKey }
}

export function promptCacheRefused(error: { status: number; body: string }): boolean {
  return (error.status === 400 || error.status === 422) && /prompt_cache_key/i.test(error.body)
}

export function sessionAffinityHeaders(sessionId: string | undefined): Record<string, string> {
  const value = clampPromptCacheKey(sessionId)
  if (value === undefined) return {}
  return {
    "session-id": value,
    "session_id": value,
    "x-client-request-id": value,
    "x-session-affinity": value,
  }
}

export function withCacheHeaders(
  base: Record<string, string>,
  sessionId: string | undefined,
): Record<string, string> {
  return { ...base, ...sessionAffinityHeaders(sessionId) }
}

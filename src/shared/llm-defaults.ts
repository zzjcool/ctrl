import { readFileSync } from "node:fs"
import { join } from "node:path"
import { ctrlPiAgentDir } from "./ctrl-pi.ts"

export const DEFAULT_TURN_MODEL = "workbuddy/deepseek-v4.1-flash"
export const DEFAULT_LLM_MODEL = "workbuddy/hy4-preview-ioa"
export const DEFAULT_LLM_BASE_URL = "http://localhost:3425/v1"
export const DEFAULT_MAX_TOKENS = 16384

export const MODEL_INHERIT = "inherit"

export const MODEL_CHOICES = [MODEL_INHERIT, DEFAULT_TURN_MODEL, DEFAULT_LLM_MODEL] as const

export const REASONING_EFFORT_VALUES = ["off", "low", "medium", "high", "max"] as const

export const DEFAULT_REASONING_EFFORT = "max"

export const TURN_RETRY_POLICY = {
  attempts: 5,
  baseDelayMs: 500,
  maxDelayMs: 20_000,
} as const

export const MAX_RETRY_AFTER_MS = 300_000

export interface ResolveApiKeyOptions {
  env?: NodeJS.ProcessEnv
  authPath?: string
}

export function resolveApiKey(options: ResolveApiKeyOptions = {}): string | undefined {
  const env = options.env ?? process.env
  const environmentKey = env.PI_DURABLE_API_KEY
  if (environmentKey) return environmentKey

  const authPath = options.authPath ?? join(ctrlPiAgentDir({ env }), "auth.json")
  try {
    const auth = JSON.parse(readFileSync(authPath, "utf8")) as {
      [key: string]: unknown
    }
    const endpoint = auth["any-endpoint"]
    if (typeof endpoint !== "object" || endpoint === null) return undefined
    const access = (endpoint as Record<string, unknown>).access
    return typeof access === "string" && access.length > 0 ? access : undefined
  } catch {
    return undefined
  }
}

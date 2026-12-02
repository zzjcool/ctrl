import { readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { MODEL_CHOICES, MODEL_INHERIT } from "../engine/llm.ts"
import { remoteModels } from "./remote-models.ts"

export const MODELS_ENV = "CTRL_MODELS"

export const PI_MODEL_ENV = "PI_DURABLE_MODEL"

export const CONFIG_MODELS_KEY = "models"

export const CONFIG_FILENAME = "config.json"

export const BUILTIN_MODELS: readonly string[] = MODEL_CHOICES.filter((name) => name !== MODEL_INHERIT)

interface ConfigCacheEntry {
  mtimeMs: number
  size: number
  models: readonly string[]
}

const CONFIG_CACHE_LIMIT = 8

const configCache = new Map<string, ConfigCacheEntry>()

export const MODEL_CONTEXT_WINDOW_DEFAULT = 1_000_000

export const MODEL_CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
  claude: 200_000,
  sonnet: 200_000,
  opus: 200_000,
  haiku: 200_000,
  "gpt-4o": 128_000,
  "gpt-4.1": 1_000_000,
  "gpt-5": 400_000,
  o1: 200_000,
  o3: 200_000,
  o4: 200_000,
  "deepseek-v4": 1_000_000,
  "deepseek-v3": 128_000,
  "deepseek-chat": 128_000,
  "deepseek-reasoner": 128_000,
  deepseek: 128_000,
  gemini: 1_000_000,
  qwen: 128_000,
  kimi: 256_000,
  glm: 200_000,
}

export const COMPACTION_RESERVE_RATIO = 0.3

export const COMPACTION_KEEP_RECENT_RATIO = 0.15

export const COMPACTION_KEEP_RECENT_MIN = 8_000

export const COMPACTION_KEEP_RECENT_MAX = 64_000

const COMPACTION_RESERVE_MIN = 4_096

const SHORT_MODEL_KEY = 2

export interface CompactionBudget {
  model: string
  contextWindow: number
  reserveTokens: number
  keepRecentTokens: number
  triggerTokens: number
}

export function contextWindowForModel(model: string | undefined): number {
  const name = (model ?? "").trim().toLowerCase()
  if (name === "") return MODEL_CONTEXT_WINDOW_DEFAULT
  let best: string | undefined
  for (const key of Object.keys(MODEL_CONTEXT_WINDOWS)) {
    if (!modelKeyMatches(name, key)) continue
    if (best === undefined || key.length > best.length) best = key
  }
  return best === undefined ? MODEL_CONTEXT_WINDOW_DEFAULT : MODEL_CONTEXT_WINDOWS[best]!
}

function modelKeyMatches(name: string, key: string): boolean {
  if (name === key) return true
  if (key.length > SHORT_MODEL_KEY) return name.includes(key)
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
  return new RegExp(`(^|[-_/:. ])${escaped}([-_/:. ]|$)`, "u").test(name)
}

export function compactionBudgetFor(model: string | undefined, reserveOverride?: number): CompactionBudget {
  const contextWindow = contextWindowForModel(model)
  const keepRecentTokens = clampInteger(
    Math.round(contextWindow * COMPACTION_KEEP_RECENT_RATIO),
    COMPACTION_KEEP_RECENT_MIN,
    COMPACTION_KEEP_RECENT_MAX,
  )
  const reserveTokens = reserveFor(contextWindow, reserveOverride, keepRecentTokens)
  return {
    model: (model ?? "").trim(),
    contextWindow,
    reserveTokens,
    keepRecentTokens,
    triggerTokens: Math.max(0, contextWindow - reserveTokens),
  }
}

function reserveFor(contextWindow: number, reserveOverride: number | undefined, keepRecentTokens: number): number {
  const ceiling = Math.max(1, contextWindow - keepRecentTokens - 1)
  if (typeof reserveOverride === "number" && Number.isFinite(reserveOverride)) {
    const requested = Math.trunc(reserveOverride)
    if (requested >= COMPACTION_RESERVE_MIN && requested <= ceiling) return requested
  }
  return clampInteger(Math.round(contextWindow * COMPACTION_RESERVE_RATIO), COMPACTION_RESERVE_MIN, ceiling)
}

function clampInteger(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(Math.min(Math.trunc(value), max), Math.min(min, max))
}

export function knownModels(env: NodeJS.ProcessEnv = process.env, root?: string): readonly string[] {
  const configured = [...configModels(root ?? ctrlRoot(env)), ...envModels(env), ...BUILTIN_MODELS]
  return [MODEL_INHERIT, ...sortNames([...configured, ...remoteModels()])]
}

function ctrlRoot(env: NodeJS.ProcessEnv): string {
  const explicit = (env.CTRL_ROOT ?? "").trim()
  return explicit === "" ? join(homedir(), ".ctrl") : explicit
}

function configModels(root: string): readonly string[] {
  const configPath = join(root, CONFIG_FILENAME)
  let mtimeMs: number
  let size: number
  try {
    const info = statSync(configPath)
    mtimeMs = info.mtimeMs
    size = info.size
  } catch {
    configCache.delete(configPath)
    return []
  }
  const cached = configCache.get(configPath)
  if (cached !== undefined && cached.mtimeMs === mtimeMs && cached.size === size) return cached.models
  const models = readConfigModels(configPath)
  rememberConfig(configPath, { mtimeMs, size, models })
  return models
}

function rememberConfig(configPath: string, entry: ConfigCacheEntry): void {
  configCache.delete(configPath)
  configCache.set(configPath, entry)
  while (configCache.size > CONFIG_CACHE_LIMIT) {
    const oldest = configCache.keys().next().value
    if (oldest === undefined) return
    configCache.delete(oldest)
  }
}

function readConfigModels(configPath: string): readonly string[] {
  const config = readConfig(configPath)
  if (config === undefined) return []
  const listed = config[CONFIG_MODELS_KEY]
  if (!Array.isArray(listed)) return []
  return sortNames(listed.filter((entry): entry is string => typeof entry === "string"))
}

function readConfig(configPath: string): Record<string, unknown> | undefined {
  let text: string
  try {
    text = readFileSync(configPath, "utf8")
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined
  return parsed as Record<string, unknown>
}

function envModels(env: NodeJS.ProcessEnv): readonly string[] {
  const listed = (env[MODELS_ENV] ?? "").split(",")
  const single = (env[PI_MODEL_ENV] ?? "").trim()
  return sortNames(single === "" ? listed : [...listed, single])
}

function sortNames(names: readonly string[]): string[] {
  const cleaned = names.map((name) => name.trim()).filter((name) => name !== "")
  return [...new Set(cleaned)].sort()
}

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const CTRL_PI_AGENT_DIRNAME = "pi-agent"

export const CTRL_PI_PROVIDER_ID = "any-endpoint"

export const CTRL_PI_AGENT_ENV = "CTRL_PI_AGENT"

export const CTRL_PI_TASK_ENV = "CTRL_PI_TASK"

export const CTRL_PI_ALLOWED_PROVIDERS = [CTRL_PI_PROVIDER_ID] as const

export const CTRL_PI_MODEL = "workbuddy/deepseek-v4.1-flash"

export const CTRL_PI_COMPACTION_THRESHOLD_RATIO = 0.35

const CTRL_PI_COMPACTION_MIN_THRESHOLD = 24_000

const CTRL_PI_COMPACTION_KEEP_RECENT_CAP = 50_000

const CTRL_PI_COMPACTION_KEEP_RECENT_FLOOR = 12_000

const CTRL_PI_COMPACTION_KEEP_RECENT_RATIO = 0.15

const CTRL_PI_DEFAULT_MODEL_KEY = `${CTRL_PI_PROVIDER_ID}/${CTRL_PI_MODEL}`

const CTRL_PI_KNOWN_MODEL_WINDOWS: Readonly<Record<string, number>> = {
  [CTRL_PI_DEFAULT_MODEL_KEY]: 1_000_000,
  "any-endpoint/workbuddy/hy4std": 960_000,
  "any-endpoint/workbuddy/hy4flash": 960_000,
  "any-endpoint/workbuddy/glm-5.4": 1_000_000,
  "any-endpoint/workbuddy/minimax-m4": 1_000_000,
  "any-endpoint/cursor/gemini-4-neon@1m": 1_000_000,
  "any-endpoint/cursor/grok-4.7@500k": 500_000,
  "any-endpoint/openrouter/meta/muse-ember-1.1:free": 1_048_576,
}

const CTRL_PI_LEGACY_RESERVE_WINDOWS = new Map<number, number>([
  [870_000, 1_000_000],
  [700_000, 1_000_000],
  [660_000, 960_000],
  [650_000, 1_000_000],
])

const CTRL_PI_LEGACY_KEEP_RECENT = 80_000

const CTRL_PI_FALLBACK_MODEL_WINDOW = 128_000

export interface PiCompactionOverride {
  reserveTokens: number
  keepRecentTokens: number
}

export function piCompactionOverrideForWindow(contextWindow: number): PiCompactionOverride {
  const window = Number.isFinite(contextWindow) && contextWindow > 0 ? Math.floor(contextWindow) : 0
  const threshold = Math.max(
    CTRL_PI_COMPACTION_MIN_THRESHOLD,
    Math.floor(window * CTRL_PI_COMPACTION_THRESHOLD_RATIO),
  )
  const reserveTokens = Math.max(0, window - threshold)
  const keepRecentTokens = Math.min(
    CTRL_PI_COMPACTION_KEEP_RECENT_CAP,
    Math.max(CTRL_PI_COMPACTION_KEEP_RECENT_FLOOR, Math.floor(threshold * CTRL_PI_COMPACTION_KEEP_RECENT_RATIO)),
  )
  return { reserveTokens, keepRecentTokens }
}

function defaultModelOverrides(): Record<string, PiCompactionOverride> {
  const overrides: Record<string, PiCompactionOverride> = {}
  for (const [key, window] of Object.entries(CTRL_PI_KNOWN_MODEL_WINDOWS)) {
    overrides[key] = piCompactionOverrideForWindow(window)
  }
  return overrides
}

export const CTRL_PI_DEFAULT_SETTINGS = {
  defaultProvider: CTRL_PI_PROVIDER_ID,
  defaultModel: CTRL_PI_MODEL,
  defaultThinkingLevel: "max",
  defaultTools: ["+codemode"],
  compaction: {
    enabled: true,
    reserveTokens: 16384,
    keepRecentTokens: 40000,
    modelOverrides: defaultModelOverrides(),
  },
  retry: { enabled: true, maxRetries: 3, baseDelayMs: 2000 },
}

export interface CtrlPiLocationOptions {
  ctrlRoot?: string
  env?: NodeJS.ProcessEnv
  homeDir?: string
  sourceDir?: string
}

export interface CtrlPiLocation {
  agentDir: string
  ctrlRoot: string
  sourceDir: string | undefined
}

export function resolveCtrlPiLocation(opts: CtrlPiLocationOptions = {}): CtrlPiLocation {
  const env = opts.env ?? process.env
  const home = path.resolve(opts.homeDir ?? homedir())
  const explicitRoot = nonEmpty(opts.ctrlRoot) ?? nonEmpty(env.CTRL_ROOT)
  const ctrlRoot = path.resolve(explicitRoot === undefined ? path.join(home, ".ctrl") : expandHome(explicitRoot, home))
  const agentDir = path.join(ctrlRoot, "pi-agent")
  const defaultRoot = path.join(home, ".ctrl")
  const explicitSource = nonEmpty(opts.sourceDir) ?? nonEmpty(env.CTRL_PI_SOURCE_DIR)
  const sourceDir = explicitSource !== undefined
    ? path.resolve(expandHome(explicitSource, home))
    : path.resolve(ctrlRoot) === path.resolve(defaultRoot)
      ? path.join(home, ".pi", "agent")
      : undefined
  return { agentDir, ctrlRoot, sourceDir }
}

export function ctrlPiAgentDir(opts: CtrlPiLocationOptions = {}): string {
  return resolveCtrlPiLocation(opts).agentDir
}

export function isUserAgentsSkillPath(filePath: string, home: string = homedir()): boolean {
  const root = path.resolve(home, ".agents", "skills")
  const target = path.resolve(filePath)
  return target === root || target.startsWith(`${root}${path.sep}`)
}

export function piProviderExtensionPath(moduleUrl: string = import.meta.url): string {
  const self = fileURLToPath(moduleUrl)
  const extension = path.extname(self) === ".js" ? ".js" : ".ts"
  return path.join(path.dirname(self), "..", "runtime", `pi-provider-extension${extension}`)
}

export function ensureCtrlPiAgentDir(location: CtrlPiLocation): void {
  mkdirSync(location.agentDir, { recursive: true, mode: 0o700 })
  writeJsonIfMissing(path.join(location.agentDir, "settings.json"), CTRL_PI_DEFAULT_SETTINGS)
  writeJsonIfMissing(path.join(location.agentDir, "models.json"), { providers: {} })
  writeJsonIfMissing(
    path.join(location.agentDir, "auth.json"),
    allowlistedJson(location.sourceDir, "auth.json"),
    0o600,
  )
  writeJsonIfMissing(
    path.join(location.agentDir, "models-store.json"),
    allowlistedJson(location.sourceDir, "models-store.json"),
    0o600,
  )
  syncCtrlPiCompactionSettings(location.agentDir)
}

export function syncCtrlPiCompactionSettings(agentDir: string): void {
  const file = path.join(agentDir, "settings.json")
  const settings = readJsonRecordFile(file)
  if (settings === undefined) return
  const desired = desiredCompactionOverrides(agentDir, settings)
  let changed = false
  const compaction = recordField(settings, "compaction")
  if (compaction === undefined) {
    settings.compaction = {}
    changed = true
  }
  const compactionRecord = compaction ?? (settings.compaction as Record<string, unknown>)
  const existing = recordField(compactionRecord, "modelOverrides")
  if (existing === undefined) {
    compactionRecord.modelOverrides = {}
    changed = true
  }
  const overrides = existing ?? (compactionRecord.modelOverrides as Record<string, unknown>)
  for (const [key, desiredOverride] of desired) {
    if (applyCompactionOverride(overrides, key, desiredOverride)) changed = true
  }
  if (!changed) return
  writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`)
}

function desiredCompactionOverrides(
  agentDir: string,
  settings: Record<string, unknown>,
): Map<string, PiCompactionOverride> {
  const windows = new Map<string, number>(Object.entries(CTRL_PI_KNOWN_MODEL_WINDOWS))
  for (const [key, window] of storedModelWindows(agentDir)) windows.set(key, window)
  const overrides = recordField(recordField(settings, "compaction"), "modelOverrides") ?? {}
  for (const [key, raw] of Object.entries(overrides)) {
    if (windows.has(key)) continue
    const window = windowFromModelKey(key) ?? legacyWindowFromOverride(raw)
    if (window !== undefined) windows.set(key, window)
  }
  const desired = new Map<string, PiCompactionOverride>()
  for (const [key, window] of windows) desired.set(key, piCompactionOverrideForWindow(window))
  return desired
}

function storedModelWindows(agentDir: string): Map<string, number> {
  const windows = new Map<string, number>()
  const store = readJsonRecordFile(path.join(agentDir, "models-store.json"))
  const provider = recordField(store, CTRL_PI_PROVIDER_ID)
  const models = provider?.models
  if (!Array.isArray(models)) return windows
  for (const raw of models) {
    if (!isRecord(raw)) continue
    const id = typeof raw.id === "string" ? raw.id.trim() : ""
    if (id === "") continue
    const key = id.startsWith(`${CTRL_PI_PROVIDER_ID}/`) ? id : `${CTRL_PI_PROVIDER_ID}/${id}`
    const explicit = positiveInteger(raw.contextWindow) ?? positiveInteger(raw.context_window)
    const known = CTRL_PI_KNOWN_MODEL_WINDOWS[key]
    windows.set(key, explicit ?? known ?? CTRL_PI_FALLBACK_MODEL_WINDOW)
  }
  return windows
}

function windowFromModelKey(key: string): number | undefined {
  const match = /@(\d+)([km])$/iu.exec(key.trim())
  if (match === null) return undefined
  const amount = Number(match[1])
  if (!Number.isFinite(amount) || amount <= 0) return undefined
  const unit = match[2]?.toLowerCase() === "m" ? 1_000_000 : 1_000
  return Math.floor(amount * unit)
}

function legacyWindowFromOverride(raw: unknown): number | undefined {
  if (!isRecord(raw)) return undefined
  const reserve = positiveInteger(raw.reserveTokens)
  if (reserve !== undefined) {
    const mapped = CTRL_PI_LEGACY_RESERVE_WINDOWS.get(reserve)
    if (mapped !== undefined) return mapped
  }
  if (raw.keepRecentTokens === CTRL_PI_LEGACY_KEEP_RECENT) {
    if (reserve === undefined) return undefined
    if (reserve >= 650_000) return 1_000_000
    if (reserve >= 600_000) return 960_000
  }
  return undefined
}

function applyCompactionOverride(
  overrides: Record<string, unknown>,
  key: string,
  desired: PiCompactionOverride,
): boolean {
  const current = overrides[key]
  if (
    isRecord(current) &&
    current.reserveTokens === desired.reserveTokens &&
    current.keepRecentTokens === desired.keepRecentTokens
  ) {
    return false
  }
  const base = isRecord(current) ? current : {}
  overrides[key] = {
    ...base,
    reserveTokens: desired.reserveTokens,
    keepRecentTokens: desired.keepRecentTokens,
  }
  return true
}

function recordField(record: Record<string, unknown> | undefined, key: string): Record<string, unknown> | undefined {
  if (!isRecord(record)) return undefined
  const value = record[key]
  return isRecord(value) ? value : undefined
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined
}

export function readJsonRecordFile(file: string): Record<string, unknown> | undefined {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return undefined
  }
  const trimmed = text.trim()
  if (trimmed === "") return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function allowlistedJson(sourceDir: string | undefined, file: string): Record<string, unknown> {
  if (sourceDir === undefined) return {}
  const source = readJsonRecordFile(path.join(sourceDir, file))
  if (source === undefined) return {}
  const picked: Record<string, unknown> = {}
  for (const provider of CTRL_PI_ALLOWED_PROVIDERS) {
    if (provider in source) picked[provider] = source[provider]
  }
  return picked
}

function writeJsonIfMissing(file: string, value: unknown, mode?: number): void {
  if (existsSync(file)) return
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const options = mode === undefined ? { flag: "wx" as const } : { flag: "wx" as const, mode }
  try {
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, options)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed === "" ? undefined : trimmed
}

function expandHome(value: string, home: string): string {
  if (value === "~") return home
  if (value.startsWith("~/")) return path.join(home, value.slice(2))
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

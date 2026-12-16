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

export const CTRL_PI_DEFAULT_SETTINGS = {
  defaultProvider: CTRL_PI_PROVIDER_ID,
  defaultModel: CTRL_PI_MODEL,
  defaultThinkingLevel: "max",
  defaultTools: ["+codemode"],
  compaction: {
    enabled: true,
    reserveTokens: 16384,
    keepRecentTokens: 40000,
    modelOverrides: {
      "any-endpoint/workbuddy/deepseek-v4.1-flash": { reserveTokens: 870000, keepRecentTokens: 80000 },
      "any-endpoint/workbuddy/hy4std": { reserveTokens: 660000, keepRecentTokens: 80000 },
      "any-endpoint/workbuddy/glm-5.4": { reserveTokens: 650000 },
      "any-endpoint/workbuddy/minimax-m4": { reserveTokens: 650000 },
    },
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

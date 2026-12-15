import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import type {
  AgentSessionServices,
  DefaultResourceLoader,
  ModelRuntime,
  SettingsManager,
} from "@earendil-works/pi-coding-agent"

export const FOCUS_PI_CONFIG_FILES = ["settings.json", "models.json", "auth.json"] as const

export type FocusPiConfigFile = (typeof FOCUS_PI_CONFIG_FILES)[number]

export interface FocusPiConfigOptions {
  ctrlRoot?: string
  env?: NodeJS.ProcessEnv
  homeDir?: string
}

export interface FocusPiConfig {
  agentDir: string
  baseDir: string
  overrideDir: string
  hasOverride: boolean
}

export interface FocusPiMergedConfig {
  config: FocusPiConfig
  settings: Record<string, unknown> | undefined
  models: Record<string, unknown> | undefined
  auth: Record<string, unknown> | undefined
}

export interface FocusPiResources {
  readonly config: FocusPiConfig
  services(cwd: string): Promise<AgentSessionServices>
  modelRuntime(): Promise<ModelRuntime>
  settingsManager(cwd: string): Promise<SettingsManager>
  resourceLoader(cwd: string): Promise<DefaultResourceLoader>
  dispose(): Promise<void>
}

export function resolveFocusPiConfig(opts: FocusPiConfigOptions = {}): FocusPiConfig {
  const env = opts.env ?? process.env
  const home = opts.homeDir ?? homedir()
  const homeResolved = path.resolve(home)
  const baseDir = path.join(homeResolved, ".pi", "agent")
  const ctrlRoot = opts.ctrlRoot ?? path.join(homeResolved, ".ctrl")
  const overrideDir = path.join(path.resolve(ctrlRoot), "pi")
  const explicit = env.PI_CODING_AGENT_DIR?.trim()
  const overrideExists = existsSync(overrideDir)
  const agentDir = explicit !== undefined && explicit !== ""
    ? path.resolve(explicit)
    : overrideExists ? overrideDir : baseDir
  const hasOverride = overrideExists && agentDir === overrideDir
  return { agentDir, baseDir, overrideDir, hasOverride }
}

export function readFocusPiJsonFile(file: string): Record<string, unknown> | undefined {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return undefined
  }
  return parseJsonRecord(text)
}

export function mergeFocusPiRecords(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(override)) {
    const existing = merged[key]
    if (isRecord(existing) && isRecord(value)) {
      merged[key] = mergeFocusPiRecords(existing, value)
      continue
    }
    merged[key] = value
  }
  return merged
}

export function readMergedFocusPiConfig(config: FocusPiConfig = resolveFocusPiConfig()): FocusPiMergedConfig {
  const dirs = configSources(config)
  return {
    config,
    settings: mergeFile(dirs, "settings.json"),
    models: mergeFile(dirs, "models.json"),
    auth: mergeFile(dirs, "auth.json"),
  }
}

export function createFocusPiResources(config: FocusPiConfig = resolveFocusPiConfig()): FocusPiResources {
  return new SharedFocusPiResources(config)
}

class SharedFocusPiResources implements FocusPiResources {
  readonly config: FocusPiConfig
  private runtimePromise: Promise<ModelRuntime> | undefined
  private readonly servicesCache = new Map<string, Promise<AgentSessionServices>>()
  private readonly settingsCache = new Map<string, Promise<SettingsManager>>()
  private readonly loaderCache = new Map<string, Promise<DefaultResourceLoader>>()

  constructor(config: FocusPiConfig) {
    this.config = config
  }

  services(cwd: string): Promise<AgentSessionServices> {
    const key = path.resolve(cwd)
    let pending = this.servicesCache.get(key)
    if (pending === undefined) {
      pending = this.createServices(key)
      this.servicesCache.set(key, pending)
    }
    return pending
  }

  modelRuntime(): Promise<ModelRuntime> {
    if (this.runtimePromise === undefined) {
      this.runtimePromise = this.createModelRuntime()
    }
    return this.runtimePromise
  }

  settingsManager(cwd: string): Promise<SettingsManager> {
    const key = path.resolve(cwd)
    let pending = this.settingsCache.get(key)
    if (pending === undefined) {
      pending = this.createSettingsManager(key)
      this.settingsCache.set(key, pending)
    }
    return pending
  }

  resourceLoader(cwd: string): Promise<DefaultResourceLoader> {
    const key = path.resolve(cwd)
    let pending = this.loaderCache.get(key)
    if (pending === undefined) {
      pending = this.createResourceLoader(key)
      this.loaderCache.set(key, pending)
    }
    return pending
  }

  async dispose(): Promise<void> {
    this.runtimePromise = undefined
    this.servicesCache.clear()
    this.settingsCache.clear()
    this.loaderCache.clear()
  }

  private async createServices(cwd: string): Promise<AgentSessionServices> {
    const pi = await import("@earendil-works/pi-coding-agent")
    return await pi.createAgentSessionServices({
      cwd,
      agentDir: this.config.agentDir,
      resourceLoaderOptions: {
        extensionFactories: [{ name: "codemode", factory: pi.createCodemodeExtension(), replaceable: true }],
      },
    })
  }

  private async createModelRuntime(): Promise<ModelRuntime> {
    const pi = await import("@earendil-works/pi-coding-agent")
    return await pi.ModelRuntime.create({
      authPath: path.join(this.config.agentDir, "auth.json"),
      modelsPath: path.join(this.config.agentDir, "models.json"),
    })
  }

  private async createSettingsManager(cwd: string): Promise<SettingsManager> {
    const pi = await import("@earendil-works/pi-coding-agent")
    return pi.SettingsManager.create(cwd, this.config.agentDir, { projectTrusted: true })
  }

  private async createResourceLoader(cwd: string): Promise<DefaultResourceLoader> {
    const pi = await import("@earendil-works/pi-coding-agent")
    const settingsManager = await this.settingsManager(cwd)
    const loader = new pi.DefaultResourceLoader({
      cwd,
      agentDir: this.config.agentDir,
      settingsManager,
    })
    await loader.reload()
    return loader
  }
}

function configSources(config: FocusPiConfig): string[] {
  const dirs = [config.baseDir]
  if (config.agentDir !== config.baseDir) dirs.push(config.agentDir)
  if (config.hasOverride && !dirs.includes(config.overrideDir)) dirs.push(config.overrideDir)
  return dirs
}

function mergeFile(dirs: string[], file: FocusPiConfigFile): Record<string, unknown> | undefined {
  let merged: Record<string, unknown> | undefined
  for (const dir of dirs) {
    const record = readFocusPiJsonFile(path.join(dir, file))
    if (record === undefined) continue
    merged = merged === undefined ? { ...record } : mergeFocusPiRecords(merged, record)
  }
  return merged
}

function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim()
  if (trimmed === "") return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  return isRecord(parsed) ? parsed : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

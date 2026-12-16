import path from "node:path"
import type {
  AgentSessionServices,
  DefaultResourceLoader,
  ModelRuntime,
  SettingsManager,
} from "@earendil-works/pi-coding-agent"
import { ensureCtrlPiAgentDir, isUserAgentsSkillPath, resolveCtrlPiLocation } from "../shared/ctrl-pi.ts"
import type { CtrlPiLocation, CtrlPiLocationOptions } from "../shared/ctrl-pi.ts"
import { FOCUS_PI_IDENTITY, WORKER_PI_IDENTITY, createCtrlProviderExtension } from "./pi-provider-extension.ts"
import type { CtrlPiIdentity } from "./pi-provider-extension.ts"

export type FocusPiConfigOptions = CtrlPiLocationOptions

export type FocusPiConfig = CtrlPiLocation

export interface FocusPiResources {
  readonly config: FocusPiConfig
  services(cwd: string): Promise<AgentSessionServices>
  modelRuntime(): Promise<ModelRuntime>
  settingsManager(cwd: string): Promise<SettingsManager>
  resourceLoader(cwd: string): Promise<DefaultResourceLoader>
  dispose(): Promise<void>
}

export function resolveFocusPiConfig(opts: FocusPiConfigOptions = {}): FocusPiConfig {
  return resolveCtrlPiLocation(opts)
}

export function createFocusPiResources(
  config: FocusPiConfig = resolveFocusPiConfig(),
  identity: CtrlPiIdentity = FOCUS_PI_IDENTITY,
): FocusPiResources {
  return new SharedFocusPiResources(config, identity)
}

export interface FocusDaemonPiResources {
  focus: FocusPiResources
  worker: FocusPiResources
}

export function createFocusDaemonPiResources(
  config: FocusPiConfig,
  shared?: FocusPiResources,
): FocusDaemonPiResources {
  return shared === undefined
    ? { focus: createFocusPiResources(config, FOCUS_PI_IDENTITY), worker: createFocusPiResources(config, WORKER_PI_IDENTITY) }
    : { focus: shared, worker: shared }
}

class SharedFocusPiResources implements FocusPiResources {
  readonly config: FocusPiConfig
  private readonly identity: CtrlPiIdentity
  private prepared = false
  private runtimePromise: Promise<ModelRuntime> | undefined
  private readonly servicesCache = new Map<string, Promise<AgentSessionServices>>()
  private readonly settingsCache = new Map<string, Promise<SettingsManager>>()
  private readonly loaderCache = new Map<string, Promise<DefaultResourceLoader>>()

  constructor(config: FocusPiConfig, identity: CtrlPiIdentity) {
    this.config = config
    this.identity = identity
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

  private prepare(): void {
    if (this.prepared) return
    ensureCtrlPiAgentDir(this.config)
    this.prepared = true
  }

  private extensionFactories(pi: typeof import("@earendil-works/pi-coding-agent")) {
    return [
      { name: "ctrl-provider", factory: createCtrlProviderExtension(this.config.agentDir, this.identity), replaceable: true },
      { name: "codemode", factory: pi.createCodemodeExtension(), replaceable: true },
    ]
  }

  private async createServices(cwd: string): Promise<AgentSessionServices> {
    this.prepare()
    const pi = await import("@earendil-works/pi-coding-agent")
    return await pi.createAgentSessionServices({
      cwd,
      agentDir: this.config.agentDir,
      resourceLoaderOptions: {
        extensionFactories: this.extensionFactories(pi),
        skillsOverride: (base) => ({
          ...base,
          skills: base.skills.filter((skill) => !isUserAgentsSkillPath(skill.filePath)),
        }),
      },
    })
  }

  private async createModelRuntime(): Promise<ModelRuntime> {
    this.prepare()
    const pi = await import("@earendil-works/pi-coding-agent")
    return await pi.ModelRuntime.create({
      authPath: path.join(this.config.agentDir, "auth.json"),
      modelsPath: path.join(this.config.agentDir, "models.json"),
    })
  }

  private async createSettingsManager(cwd: string): Promise<SettingsManager> {
    this.prepare()
    const pi = await import("@earendil-works/pi-coding-agent")
    return pi.SettingsManager.create(cwd, this.config.agentDir, { projectTrusted: true })
  }

  private async createResourceLoader(cwd: string): Promise<DefaultResourceLoader> {
    this.prepare()
    const pi = await import("@earendil-works/pi-coding-agent")
    const settingsManager = await this.settingsManager(cwd)
    const loader = new pi.DefaultResourceLoader({
      cwd,
      agentDir: this.config.agentDir,
      settingsManager,
      extensionFactories: this.extensionFactories(pi),
      skillsOverride: (base) => ({
        ...base,
        skills: base.skills.filter((skill) => !isUserAgentsSkillPath(skill.filePath)),
      }),
    })
    await loader.reload()
    return loader
  }
}

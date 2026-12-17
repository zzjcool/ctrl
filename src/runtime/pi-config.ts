import { createHash } from "node:crypto"
import path from "node:path"
import type {
  AgentSessionServices,
  DefaultResourceLoader,
  ModelRuntime,
  SettingsManager,
} from "@earendil-works/pi-coding-agent"
import type { Role } from "../shared/role-types.ts"
import { roleSnapshotKey } from "../shared/role-types.ts"
import { ensureCtrlPiAgentDir, isUserAgentsSkillPath, resolveCtrlPiLocation } from "../shared/ctrl-pi.ts"
import type { CtrlPiLocation, CtrlPiLocationOptions } from "../shared/ctrl-pi.ts"
import { FOCUS_PI_IDENTITY, WORKER_PI_IDENTITY, createCtrlProviderExtension } from "./pi-provider-extension.ts"
import type { CtrlPiIdentity } from "./pi-provider-extension.ts"
import { discoverRoleRegistry, roleLoaderOptions } from "../shared/role-resources.ts"

type FocusPiConfigOptions = CtrlPiLocationOptions

export type FocusPiConfig = CtrlPiLocation

export interface FocusPiResources {
  readonly config: FocusPiConfig
  services(cwd: string, role?: Role): Promise<AgentSessionServices>
  modelRuntime(): Promise<ModelRuntime>
  settingsManager(cwd: string, role?: Role): Promise<SettingsManager>
  resourceLoader(cwd: string, role?: Role): Promise<DefaultResourceLoader>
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
  private readonly settingsCache = new Map<string, Promise<SettingsManager>>()
  private readonly loaderCache = new Map<string, Promise<DefaultResourceLoader>>()

  constructor(config: FocusPiConfig, identity: CtrlPiIdentity) {
    this.config = config
    this.identity = identity
  }

  services(cwd: string, role?: Role): Promise<AgentSessionServices> {
    return this.createServices(path.resolve(cwd), role)
  }

  modelRuntime(): Promise<ModelRuntime> {
    if (this.runtimePromise === undefined) {
      this.runtimePromise = this.createModelRuntime()
    }
    return this.runtimePromise
  }

  settingsManager(cwd: string, role?: Role): Promise<SettingsManager> {
    const key = cacheKey(cwd, role)
    let pending = this.settingsCache.get(key)
    if (pending === undefined) {
      pending = this.createSettingsManager(path.resolve(cwd), role)
      this.settingsCache.set(key, pending)
    }
    return pending
  }

  resourceLoader(cwd: string, role?: Role): Promise<DefaultResourceLoader> {
    const key = cacheKey(cwd, role)
    let pending = this.loaderCache.get(key)
    if (pending === undefined) {
      pending = this.createResourceLoader(path.resolve(cwd), role)
      this.loaderCache.set(key, pending)
    }
    return pending
  }

  async dispose(): Promise<void> {
    this.runtimePromise = undefined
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

  private async createServices(cwd: string, role?: Role): Promise<AgentSessionServices> {
    this.prepare()
    const pi = await import("@earendil-works/pi-coding-agent")
    if (role === undefined) {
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
    const registry = await discoverRoleRegistry(this.config)
    const extra = roleLoaderOptions(pi, this.config, role, registry)
    const extensionFactories = [...this.extensionFactories(pi), ...(extra.extensionFactories ?? [])]
    const settingsManager = await this.settingsManager(cwd, role)
    return await pi.createAgentSessionServices({
      cwd,
      agentDir: this.config.agentDir,
      settingsManager,
      resourceLoaderOptions: {
        ...extra,
        extensionFactories,
        skillsOverride: extra.skillsOverride,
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

  private async createSettingsManager(cwd: string, role?: Role): Promise<SettingsManager> {
    this.prepare()
    const pi = await import("@earendil-works/pi-coding-agent")
    if (role === undefined) return pi.SettingsManager.create(cwd, this.config.agentDir, { projectTrusted: true })
    return pi.SettingsManager.create(cwd, this.config.agentDir, { projectTrusted: false })
  }

  private async createResourceLoader(cwd: string, role?: Role): Promise<DefaultResourceLoader> {
    this.prepare()
    const pi = await import("@earendil-works/pi-coding-agent")
    const settingsManager = await this.settingsManager(cwd, role)
    if (role === undefined) {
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
    const registry = await discoverRoleRegistry(this.config)
    const extra = roleLoaderOptions(pi, this.config, role, registry)
    const extensionFactories = [...this.extensionFactories(pi), ...(extra.extensionFactories ?? [])]
    const loader = new pi.DefaultResourceLoader({
      cwd,
      agentDir: this.config.agentDir,
      settingsManager,
      ...extra,
      extensionFactories,
      skillsOverride: extra.skillsOverride,
    })
    await loader.reload()
    return loader
  }
}

function cacheKey(cwd: string, role: Role | undefined): string {
  const root = path.resolve(cwd)
  if (role === undefined) return root
  const hash = createHash("sha256").update(roleSnapshotKey(role)).digest("hex")
  return `${root}\u0000${hash}`
}

import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import type { LoadedMcpConfig, McpServerConfig, McpServerEntry } from "@earendil-works/pi-coding-agent"
import type { Role, RoleOption, RoleOptions } from "./role-types.ts"
import { isUserAgentsSkillPath } from "./ctrl-pi.ts"
import type { CtrlPiLocation } from "./ctrl-pi.ts"
import { createMcpCredentialStore } from "./mcp-credentials.ts"

type PiModule = typeof import("@earendil-works/pi-coding-agent")
type ResourceLoaderOptions = ConstructorParameters<PiModule["DefaultResourceLoader"]>[0]

export interface RoleRegistryMeta {
  id?: string
  enabled?: boolean
  status?: "ok" | "unchecked" | "error" | "disabled"
  sourceType?: string
}

export interface RoleRegistrySkill extends RoleRegistryMeta {
  name: string
  description: string
  filePath: string
}

export interface RoleRegistryMcpServer extends RoleRegistryMeta {
  name: string
  description?: string
  config: Record<string, unknown>
  source: string
}

export interface RoleRegistryExtension extends RoleRegistryMeta {
  name: string
  description?: string
  path: string
}

export interface RoleRegistry {
  skills: RoleRegistrySkill[]
  mcpServers: RoleRegistryMcpServer[]
  extensions: RoleRegistryExtension[]
  errors: string[]
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function compareName(a: { name: string }, b: { name: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

async function discoverSkills(config: CtrlPiLocation, errors: string[]): Promise<RoleRegistrySkill[]> {
  try {
    const pi = await import("@earendil-works/pi-coding-agent")
    const settingsManager = pi.SettingsManager.create(config.ctrlRoot, config.agentDir, { projectTrusted: false })
    const loader = new pi.DefaultResourceLoader({
      cwd: config.ctrlRoot,
      agentDir: config.agentDir,
      settingsManager,
      extensionFactories: [],
      skillsOverride: (base) => ({
        ...base,
        skills: base.skills.filter((skill) => !isUserAgentsSkillPath(skill.filePath)),
      }),
      noExtensions: true,
      noPromptTemplates: true,
      noThemes: true,
    })
    await loader.reload()
    const seen = new Map<string, RoleRegistrySkill>()
    for (const skill of loader.getSkills().skills) {
      const name = skill.name.trim()
      if (name === "" || seen.has(name)) continue
      seen.set(name, {
        name,
        description: typeof skill.description === "string" ? skill.description : "",
        filePath: skill.filePath,
      })
    }
    return [...seen.values()].sort(compareName)
  } catch (error) {
    errors.push(`skills discovery failed: ${errorMessage(error)}`)
    return []
  }
}

function readJsonFile(file: string, label: string, errors: string[]): { present: boolean; value: unknown } {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT") return { present: false, value: undefined }
    errors.push(`${label}: could not read file (${errorMessage(error)})`)
    return { present: false, value: undefined }
  }
  try {
    return { present: true, value: JSON.parse(stripBom(text)) }
  } catch (error) {
    errors.push(`${label}: invalid JSON (${errorMessage(error)})`)
    return { present: true, value: undefined }
  }
}

function readMcpRegistry(config: CtrlPiLocation, errors: string[]): RoleRegistryMcpServer[] {
  const file = path.join(config.ctrlRoot, "mcp.json")
  const loaded = readJsonFile(file, "mcp.json", errors)
  if (!loaded.present || loaded.value === undefined) return []
  if (!isRecord(loaded.value)) {
    errors.push("mcp.json: top level must be an object")
    return []
  }
  const rawServers = loaded.value.mcpServers
  if (rawServers === undefined) return []
  if (!isRecord(rawServers)) {
    errors.push("mcp.json: mcpServers must be an object")
    return []
  }
  const seen = new Set<string>()
  const result: RoleRegistryMcpServer[] = []
  for (const [rawName, rawEntry] of Object.entries(rawServers)) {
    const name = rawName.trim()
    if (name === "") {
      errors.push("mcp.json: server name must be non-empty")
      continue
    }
    if (seen.has(name)) {
      errors.push(`mcp.json: duplicate server "${name}"`)
      continue
    }
    if (!isRecord(rawEntry)) {
      errors.push(`mcp.json: server "${name}" must be an object`)
      continue
    }
    if (rawEntry.enabled === false) continue
    const entryConfig = { ...rawEntry }
    const command = typeof entryConfig.command === "string" ? entryConfig.command.trim() : ""
    const url = typeof entryConfig.url === "string" ? entryConfig.url.trim() : ""
    if (command === "" && url === "") {
      errors.push(`mcp.json: server "${name}" needs a non-empty command or url`)
      continue
    }
    const rawDescription = entryConfig.description
    if (rawDescription !== undefined && typeof rawDescription !== "string") {
      errors.push(`mcp.json: server "${name}" description must be a string`)
      continue
    }
    const description = typeof rawDescription === "string" && rawDescription !== "" ? rawDescription : undefined
    seen.add(name)
    result.push({
      name,
      ...(description === undefined ? {} : { description }),
      config: entryConfig,
      source: file,
    })
  }
  return result.sort(compareName)
}

function readExtensionRegistry(config: CtrlPiLocation, errors: string[]): RoleRegistryExtension[] {
  const file = path.join(config.ctrlRoot, "extensions.json")
  const loaded = readJsonFile(file, "extensions.json", errors)
  if (!loaded.present || loaded.value === undefined) return []
  if (!isRecord(loaded.value)) {
    errors.push("extensions.json: top level must be an object")
    return []
  }
  const rawExtensions = loaded.value.extensions
  if (rawExtensions === undefined) return []
  if (!Array.isArray(rawExtensions)) {
    errors.push("extensions.json: extensions must be an array")
    return []
  }
  const seen = new Set<string>()
  const result: RoleRegistryExtension[] = []
  for (let index = 0; index < rawExtensions.length; index += 1) {
    const entry = rawExtensions[index]
    if (!isRecord(entry)) {
      errors.push(`extensions.json: extensions[${index}] must be an object`)
      continue
    }
    const name = typeof entry.name === "string" ? entry.name.trim() : ""
    if (name === "") {
      errors.push(`extensions.json: extensions[${index}] name must be a non-empty string`)
      continue
    }
    if (seen.has(name)) {
      errors.push(`extensions.json: duplicate extension "${name}"`)
      continue
    }
    const rawPath = typeof entry.path === "string" ? entry.path.trim() : ""
    if (rawPath === "") {
      errors.push(`extensions.json: extension "${name}" path must be a non-empty string`)
      continue
    }
    const rawDescription = entry.description
    if (rawDescription !== undefined && typeof rawDescription !== "string") {
      errors.push(`extensions.json: extension "${name}" description must be a string`)
      continue
    }
    const resolvedPath = path.resolve(config.ctrlRoot, rawPath)
    if (!existsSync(resolvedPath)) {
      errors.push(`extensions.json: extension "${name}" path does not exist: ${resolvedPath}`)
      continue
    }
    const description = typeof rawDescription === "string" && rawDescription !== "" ? rawDescription : undefined
    seen.add(name)
    result.push({
      name,
      ...(description === undefined ? {} : { description }),
      path: resolvedPath,
    })
  }
  return result.sort(compareName)
}

export async function discoverRoleRegistry(config: CtrlPiLocation): Promise<RoleRegistry> {
  const errors: string[] = []
  const skills = await discoverSkills(config, errors)
  const mcpServers = readMcpRegistry(config, errors)
  const extensions = readExtensionRegistry(config, errors)
  return { skills, mcpServers, extensions, errors }
}

function roleOptionOf(
  entry: RoleRegistryMeta & { name: string; description?: string },
  kind: "skill" | "mcp" | "extension",
): RoleOption {
  const option: RoleOption = { name: entry.name, kind }
  if (entry.description !== undefined && entry.description !== "") option.description = entry.description
  if (entry.id !== undefined) option.id = entry.id
  if (entry.enabled !== undefined) option.enabled = entry.enabled
  if (entry.status !== undefined) option.status = entry.status
  if (entry.sourceType !== undefined) option.source = entry.sourceType
  return option
}

export function roleOptionsFromRegistry(registry: RoleRegistry): RoleOptions {
  return {
    skills: registry.skills.map((skill) => roleOptionOf(skill, "skill")),
    mcpServers: registry.mcpServers.map((server) => roleOptionOf(server, "mcp")),
    extensions: registry.extensions.map((extension) => roleOptionOf(extension, "extension")),
    errors: [...registry.errors],
  }
}

export function roleLoaderOptions(
  pi: PiModule,
  config: CtrlPiLocation,
  role: Role | undefined,
  registry: RoleRegistry,
): Omit<ResourceLoaderOptions, "cwd" | "agentDir" | "settingsManager"> {
  const roleSkills = new Set(role?.skills ?? [])
  const roleServers = new Set(role?.mcpServers ?? [])
  const roleExtensions = new Set(role?.extensions ?? [])
  const selectedSkills = registry.skills.filter(
    (skill) => roleSkills.has(skill.name) && skill.enabled !== false && !isUserAgentsSkillPath(skill.filePath),
  )
  const selectedServers = registry.mcpServers.filter(
    (server) => roleServers.has(server.name) && server.enabled !== false,
  )
  const selectedExtensions = registry.extensions.filter(
    (extension) => roleExtensions.has(extension.name) && extension.enabled !== false,
  )
  const additionalExtensionPaths = selectedExtensions.map((extension) => extension.path)
  const extensionFactories: NonNullable<ResourceLoaderOptions["extensionFactories"]> = []
  if (selectedServers.length > 0) {
    additionalExtensionPaths.push("builtin:mcp")
    const selectedEntries: McpServerEntry[] = selectedServers.map((server) => ({
      name: server.name,
      config: { ...server.config } as unknown as McpServerConfig,
      source: server.source,
      scope: "global",
    }))
    extensionFactories.push({
      name: "mcp",
      builtin: true,
      replaceable: true,
      factory: pi.createMcpExtension({
        loadConfig: (): LoadedMcpConfig => ({
          servers: selectedEntries,
          errors: [],
          autoEnableCodemode: true,
        }),
        credentials: createMcpCredentialStore(path.join(config.agentDir, "mcp-auth.json")) as never,
        logPath: path.join(config.agentDir, "mcp.log"),
        updateConfig: () => {},
      }),
    })
  }
  return {
    extensionFactories,
    additionalExtensionPaths,
    additionalSkillPaths: selectedSkills.map((skill) => skill.filePath),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    skillsOverride: (base) => ({
      ...base,
      skills: base.skills.filter(
        (skill) => roleSkills.has(skill.name) && !isUserAgentsSkillPath(skill.filePath),
      ),
    }),
  }
}

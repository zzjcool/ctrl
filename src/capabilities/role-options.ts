import type { LoadedMcpConfig, McpServerConfig, McpServerEntry } from "@earendil-works/pi-coding-agent"
import type { CtrlPiLocation } from "../shared/ctrl-pi.ts"
import { roleLoaderOptions } from "../shared/role-resources.ts"
import type { RoleRegistryExtension, RoleRegistryMcpServer, RoleRegistrySkill } from "../shared/role-resources.ts"
import type { Role } from "../shared/role-types.ts"
import { resolveConfigSecrets } from "./secrets.ts"

type PiModule = typeof import("@earendil-works/pi-coding-agent")
type ResourceLoaderOptions = ConstructorParameters<PiModule["DefaultResourceLoader"]>[0]

export function roleSnapshotLoaderOptions(
  pi: PiModule,
  config: CtrlPiLocation,
  role: Role,
): Omit<ResourceLoaderOptions, "cwd" | "agentDir" | "settingsManager"> {
  const entries = role.capabilities ?? []
  const skills: RoleRegistrySkill[] = []
  const mcpServers: RoleRegistryMcpServer[] = []
  const extensions: RoleRegistryExtension[] = []
  for (const entry of entries) {
    if (!entry.enabled) continue
    if (entry.kind === "skill" && typeof entry.path === "string") {
      skills.push({ name: entry.name, description: entry.description ?? "", filePath: entry.path, id: entry.id, enabled: true })
      continue
    }
    if (entry.kind === "extension" && typeof entry.path === "string") {
      extensions.push({
        name: entry.name,
        ...(entry.description === undefined ? {} : { description: entry.description }),
        path: entry.path,
        id: entry.id,
        enabled: true,
      })
      continue
    }
    if (entry.kind === "mcp" && entry.config !== undefined) {
      mcpServers.push({
        name: entry.name,
        ...(entry.description === undefined ? {} : { description: entry.description }),
        config: resolveConfigSecrets(entry.config, config.ctrlRoot),
        source: `capability:${entry.id}`,
        id: entry.id,
        enabled: true,
      })
    }
  }
  return roleLoaderOptions(pi, config, role, { skills, mcpServers, extensions, errors: [] })
}

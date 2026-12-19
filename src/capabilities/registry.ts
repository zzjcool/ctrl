import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"
import type { CtrlPiLocation } from "../shared/ctrl-pi.ts"
import { capabilityStatus } from "../shared/capability-types.ts"
import type { CapabilityKind, CapabilitySource, CapabilityStatus, CapabilityValidation } from "../shared/capability-types.ts"
import { parseSource, parseValidation, resolveConfigSecrets, secureMcpConfig } from "./secrets.ts"
import { copyExtensionToManaged, copySkillSourceToManaged } from "./managed-files.ts"
import { discoverRoleRegistry } from "../shared/role-resources.ts"
import type { RoleRegistry, RoleRegistryExtension, RoleRegistryMcpServer, RoleRegistrySkill } from "../shared/role-resources.ts"

const LEGACY_FLAG = "capability.legacyImported"

const LEGACY_ERRORS = "capability.legacyImportErrors"

export interface CapabilityRow {
  id: string
  kind: CapabilityKind
  name: string
  description: string
  source: CapabilitySource
  config: Record<string, unknown>
  enabled: boolean
  validation: CapabilityValidation | null
  createdAt: string
  updatedAt: string
}

interface RawRow {
  id: unknown
  kind: unknown
  name: unknown
  description: unknown
  source_json: unknown
  config_json: unknown
  enabled: unknown
  validation_json: unknown
  created_at: unknown
  updated_at: unknown
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseJsonRecord(text: unknown): Record<string, unknown> {
  if (typeof text !== "string" || text.trim() === "") return {}
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function hasCapabilitiesTable(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'capabilities'")
    .get() as { name?: unknown } | undefined
  return row !== undefined
}

export function readCapabilityRows(db: DatabaseSync): CapabilityRow[] {
  if (!hasCapabilitiesTable(db)) return []
  const rows = db
    .prepare(
      "SELECT id, kind, name, description, source_json, config_json, enabled, validation_json, created_at, updated_at FROM capabilities ORDER BY name ASC, id ASC",
    )
    .all() as unknown as RawRow[]
  const result: CapabilityRow[] = []
  for (const row of rows) {
    const kind = row.kind
    if (kind !== "skill" && kind !== "mcp" && kind !== "extension") continue
    result.push({
      id: String(row.id),
      kind,
      name: String(row.name),
      description: String(row.description ?? ""),
      source: parseSource(parseJsonRecord(row.source_json)),
      config: parseJsonRecord(row.config_json),
      enabled: Number(row.enabled ?? 1) !== 0,
      validation:
        row.validation_json === null || row.validation_json === undefined
          ? null
          : parseValidation(parseJsonRecord(row.validation_json)),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    })
  }
  return result
}

function metaValue(db: DatabaseSync, key: string): string | undefined {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value?: unknown } | undefined
    return row === undefined || row.value === undefined ? undefined : String(row.value)
  } catch {
    return undefined
  }
}

function setMetaValue(db: DatabaseSync, key: string, value: string): void {
  try {
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(key, value)
  } catch {}
}

function insertImported(
  db: DatabaseSync,
  row: { id: string; kind: CapabilityKind; name: string; description: string; source: CapabilitySource; config: Record<string, unknown>; now: string },
): void {
  db.prepare(
    `INSERT OR IGNORE INTO capabilities (id, kind, name, description, source_json, config_json, enabled, validation_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)`,
  ).run(
    row.id,
    row.kind,
    row.name,
    row.description,
    JSON.stringify(row.source),
    JSON.stringify(row.config),
    row.now,
    row.now,
  )
}

export async function ensureLegacyCapabilityImport(db: DatabaseSync, config: CtrlPiLocation): Promise<void> {
  if (!hasCapabilitiesTable(db)) return
  if (metaValue(db, LEGACY_FLAG) === "1") return
  const errors: string[] = []
  const now = new Date().toISOString()
  let legacy: RoleRegistry | undefined
  try {
    legacy = await discoverRoleRegistry(config)
  } catch (error) {
    errors.push(`legacy import failed: ${errorText(error)}`)
  }
  if (legacy !== undefined) {
    for (const skill of legacy.skills) {
      const id = `cap-${randomUUID()}`
      try {
        const copied = copySkillSourceToManaged(config.ctrlRoot, id, skill.filePath)
        insertImported(db, {
          id,
          kind: "skill",
          name: skill.name,
          description: skill.description,
          source: { type: "legacy-file", path: skill.filePath },
          config: { path: copied.path },
          now,
        })
      } catch (error) {
        errors.push(`skill "${skill.name}" could not be copied: ${errorText(error)}`)
      }
    }
    for (const server of legacy.mcpServers) {
      const id = `cap-${randomUUID()}`
      let secured: Record<string, unknown>
      try {
        secured = secureMcpConfig(id, server.config, undefined, config.ctrlRoot)
      } catch (error) {
        errors.push(`mcp.json: server "${server.name}" could not import secrets: ${errorText(error)}`)
        continue
      }
      insertImported(db, {
        id,
        kind: "mcp",
        name: server.name,
        description: server.description ?? "",
        source: { type: "mcp-json", path: server.source },
        config: secured,
        now,
      })
    }
    for (const extension of legacy.extensions) {
      const id = `cap-${randomUUID()}`
      try {
        const copied = copyExtensionToManaged(config.ctrlRoot, id, extension.path)
        insertImported(db, {
          id,
          kind: "extension",
          name: extension.name,
          description: extension.description ?? "",
          source: { type: "legacy-file", path: extension.path },
          config: { path: copied.path },
          now,
        })
      } catch (error) {
        errors.push(`extension "${extension.name}" could not be copied: ${errorText(error)}`)
      }
    }
    errors.push(...legacy.errors)
  }
  setMetaValue(db, LEGACY_ERRORS, JSON.stringify([...new Set(errors)]))
  setMetaValue(db, LEGACY_FLAG, "1")
}

export function readCapabilityImportErrors(db: DatabaseSync): string[] {
  return importErrors(db)
}

function importErrors(db: DatabaseSync): string[] {
  const raw = metaValue(db, LEGACY_ERRORS)
  if (raw === undefined) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : []
  } catch {
    return []
  }
}

function compareName(a: { name: string }, b: { name: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

function metaOf(row: CapabilityRow): {
  id: string
  enabled: boolean
  status: CapabilityStatus
  sourceType: string
} {
  return {
    id: row.id,
    enabled: row.enabled,
    status: capabilityStatus(row.enabled, row.validation),
    sourceType: row.source.type || "legacy-file",
  }
}

function skillEntry(row: CapabilityRow, errors: string[]): RoleRegistrySkill | undefined {
  const filePath = typeof row.config.path === "string" ? row.config.path : ""
  if (filePath === "" || !existsSync(filePath)) {
    errors.push(`skill "${row.name}" path does not exist: ${filePath}`)
    return undefined
  }
  return { ...metaOf(row), name: row.name, description: row.description, filePath }
}

function mcpEntry(row: CapabilityRow, config: CtrlPiLocation): RoleRegistryMcpServer {
  const resolved = resolveConfigSecrets(row.config, config.ctrlRoot)
  const source = typeof row.source.path === "string" && row.source.path !== "" ? row.source.path : `capability:${row.id}`
  return {
    ...metaOf(row),
    name: row.name,
    ...(row.description === "" ? {} : { description: row.description }),
    config: resolved,
    source,
  }
}

function extensionEntry(row: CapabilityRow, errors: string[]): RoleRegistryExtension | undefined {
  const extensionPath = typeof row.config.path === "string" ? row.config.path : ""
  if (extensionPath === "" || !existsSync(extensionPath)) {
    errors.push(`extension "${row.name}" path does not exist: ${extensionPath}`)
    return undefined
  }
  return {
    ...metaOf(row),
    name: row.name,
    ...(row.description === "" ? {} : { description: row.description }),
    path: extensionPath,
  }
}

export async function capabilityRegistryFromDb(db: DatabaseSync, config: CtrlPiLocation): Promise<RoleRegistry> {
  await ensureLegacyCapabilityImport(db, config)
  const rows = readCapabilityRows(db)
  const errors = new Set<string>(importErrors(db))
  const dynamicErrors: string[] = []
  const skills: RoleRegistrySkill[] = []
  const mcpServers: RoleRegistryMcpServer[] = []
  const extensions: RoleRegistryExtension[] = []
  for (const row of rows) {
    if (row.kind === "skill") {
      const entry = skillEntry(row, dynamicErrors)
      if (entry !== undefined) skills.push(entry)
    } else if (row.kind === "mcp") {
      mcpServers.push(mcpEntry(row, config))
    } else {
      const entry = extensionEntry(row, dynamicErrors)
      if (entry !== undefined) extensions.push(entry)
    }
  }
  for (const message of dynamicErrors) errors.add(message)
  return {
    skills: skills.sort(compareName),
    mcpServers: mcpServers.sort(compareName),
    extensions: extensions.sort(compareName),
    errors: [...errors],
  }
}

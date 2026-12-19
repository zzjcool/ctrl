import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type { CtrlPiLocation } from "../shared/ctrl-pi.ts"
import { ensureLegacyCapabilityImport, readCapabilityRows } from "../capabilities/registry.ts"
import type { CapabilityRow } from "../capabilities/registry.ts"
import type { CapabilityKind } from "../shared/capability-types.ts"
import { cloneRole } from "../shared/role-types.ts"
import type { Role, RoleCapabilitySnapshot, RoleSnapshot } from "../shared/role-types.ts"

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (typeof value !== "object" || value === null) return value
  const record = value as Record<string, unknown>
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort()) sorted[key] = canonicalValue(record[key])
  return sorted
}

export function capabilityConfigHash(config: Record<string, unknown>): string {
  const hash = createHash("sha256").update(JSON.stringify(canonicalValue(config))).digest("hex")
  return `sha256:${hash}`
}

function snapshotEntry(row: CapabilityRow): RoleCapabilitySnapshot {
  const entry: RoleCapabilitySnapshot = {
    id: row.id,
    kind: row.kind,
    name: row.name,
    updatedAt: row.updatedAt,
    enabled: row.enabled,
    source: row.source,
    configHash: capabilityConfigHash(row.config),
  }
  if (row.description !== "") entry.description = row.description
  if (row.kind === "mcp") entry.config = row.config
  else if (typeof row.config.path === "string") entry.path = row.config.path
  return entry
}

const BINDING_COLUMNS: ReadonlyArray<readonly [CapabilityKind, keyof Pick<Role, "skills" | "mcpServers" | "extensions">]> = [
  ["skill", "skills"],
  ["mcp", "mcpServers"],
  ["extension", "extensions"],
]

export function buildRoleCapabilitySnapshot(db: DatabaseSync, role: Role): RoleCapabilitySnapshot[] {
  const rows = readCapabilityRows(db)
  const byKey = new Map<string, CapabilityRow>()
  for (const row of rows) byKey.set(`${row.kind}:${row.name}`, row)
  const entries: RoleCapabilitySnapshot[] = []
  for (const [kind, binding] of BINDING_COLUMNS) {
    for (const name of role[binding]) {
      const row = byKey.get(`${kind}:${name}`)
      if (row !== undefined) entries.push(snapshotEntry(row))
    }
  }
  return entries
}

export async function snapshotRoleForFocus(
  db: DatabaseSync,
  role: Role,
  config?: CtrlPiLocation,
): Promise<RoleSnapshot> {
  if (config !== undefined) await ensureLegacyCapabilityImport(db, config)
  return { ...cloneRole(role), capabilities: buildRoleCapabilitySnapshot(db, role) }
}

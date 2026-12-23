import { randomUUID } from "node:crypto"
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import type { CtrlPiLocation } from "../shared/ctrl-pi.ts"
import {
  isCapabilityKind,
  isRecord,
  type Capability,
  type CapabilityImportError,
  type CapabilityKind,
  type CapabilitySource,
  type CapabilityValidation,
  type CapabilityRef,
} from "../shared/capability-types.ts"
import { readCapabilityRows, ensureLegacyCapabilityImport, readCapabilityImportErrors } from "./registry.ts"
import type { CapabilityRow } from "./registry.ts"
import { maskConfigForApi, pruneCapabilitySecrets, resolveConfigSecrets, secureMcpConfig, parseSource } from "./secrets.ts"
import { probeMcp } from "./deep-probe.ts"
import { copyExtensionToManaged, managedCapabilityDir, removeManagedCapabilityDir } from "./managed-files.ts"
import {
  CAPABILITY_DESCRIPTION_LIMIT,
  validateDraftInput,
  validateMcpDraft,
  validateSkillDraft,
  validateStoredCapability,
  type DraftResult,
} from "./validate.ts"
import { limitExceededMessage } from "../shared/limits.ts"
import type { LimitSpec } from "../shared/limits.ts"

export { CAPABILITY_DESCRIPTION_MAX, CAPABILITY_DESCRIPTION_LIMIT, CAPABILITY_DESCRIPTION_MAX_HARD } from "./validate.ts"

const CREATE_FIELDS: ReadonlySet<string> = new Set([
  "kind",
  "name",
  "description",
  "content",
  "path",
  "config",
  "source",
  "enabled",
])

const PATCH_FIELDS: ReadonlySet<string> = new Set([
  "kind",
  "name",
  "description",
  "content",
  "path",
  "config",
  "source",
  "enabled",
])

export class CapabilityError extends Error {
  readonly status: number
  readonly body: Record<string, unknown> | undefined

  constructor(status: number, message: string, body?: Record<string, unknown>) {
    super(message)
    this.name = "CapabilityError"
    this.status = status
    this.body = body
  }
}

export interface CapabilityServiceOptions {
  db: DatabaseSync | undefined
  config: CtrlPiLocation
  now?: () => Date
}

export interface CapabilityListResult {
  capabilities: Capability[]
  errors: CapabilityImportError[]
}

export interface CapabilityService {
  listCapabilities(kind?: string): Promise<CapabilityListResult>
  getCapability(id: string): Promise<Capability | undefined>
  createCapability(input: unknown): Promise<Capability>
  updateCapability(id: string, patch: unknown): Promise<Capability>
  deleteCapability(id: string, force: boolean): Promise<void>
  validateDraft(input: unknown): Promise<DraftResult>
  validateCapability(id: string, deep: boolean): Promise<CapabilityValidation>
}

interface RoleBindingRow {
  id: string
  name: string
  skills_json: unknown
  mcp_servers_json: unknown
  extensions_json: unknown
}

function requireDb(db: DatabaseSync | undefined): DatabaseSync {
  if (db === undefined) throw new CapabilityError(503, "memory database unavailable")
  return db
}

function inputObject(value: unknown, allowed: ReadonlySet<string>, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new CapabilityError(400, `${label} must be a JSON object`)
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new CapabilityError(400, `unknown field: ${key}`, { field: key })
  }
  return value
}

function has(body: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined
}

function parseText(body: Record<string, unknown>, key: string, spec: LimitSpec): string | undefined {
  if (!has(body, key)) return undefined
  const value = body[key]
  if (typeof value !== "string") throw new CapabilityError(400, `${key} must be a string`, { field: key })
  const trimmed = value.trim()
  const length = Array.from(trimmed).length
  if (length > spec.hard) {
    throw new CapabilityError(
      400,
      limitExceededMessage({
        label: `capability ${key}`,
        current: length,
        spec,
        kind: "char",
        fix: `请缩短到 ≤${spec.nominal} 字（示例：一句话说明能力用途）`,
      }),
      { field: key },
    )
  }
  return trimmed
}

function columnOf(kind: CapabilityKind): "skills_json" | "mcp_servers_json" | "extensions_json" {
  if (kind === "skill") return "skills_json"
  if (kind === "mcp") return "mcp_servers_json"
  return "extensions_json"
}

function parseNames(value: unknown): string[] {
  if (typeof value !== "string") return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : []
  } catch {
    return []
  }
}

function roleRows(db: DatabaseSync): RoleBindingRow[] {
  return db
    .prepare("SELECT id, name, skills_json, mcp_servers_json, extensions_json FROM roles ORDER BY name ASC")
    .all() as unknown as RoleBindingRow[]
}

function rolesFor(db: DatabaseSync, kind: CapabilityKind, name: string): CapabilityRef[] {
  const column = columnOf(kind)
  const refs: CapabilityRef[] = []
  for (const row of roleRows(db)) {
    if (parseNames(row[column]).includes(name)) refs.push({ id: String(row.id), name: String(row.name) })
  }
  return refs
}

function refCounts(db: DatabaseSync): Map<string, number> {
  const counts = new Map<string, number>()
  for (const row of roleRows(db)) {
    for (const [kind, column] of [
      ["skill", "skills_json"],
      ["mcp", "mcp_servers_json"],
      ["extension", "extensions_json"],
    ] as const) {
      for (const name of parseNames(row[column])) {
        const key = `${kind}:${name}`
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
    }
  }
  return counts
}

function toDto(row: CapabilityRow, refs: number, config: CtrlPiLocation): Capability {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    description: row.description,
    source: row.source,
    config: maskConfigForApi(row.config, config.ctrlRoot),
    enabled: row.enabled,
    validation: row.validation,
    refs,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function findRow(db: DatabaseSync, id: string): CapabilityRow | undefined {
  return readCapabilityRows(db).find((row) => row.id === id)
}

function nameTaken(db: DatabaseSync, kind: CapabilityKind, name: string, exceptId?: string): boolean {
  const row = db.prepare("SELECT id FROM capabilities WHERE kind = ? AND name = ?").get(kind, name) as
    | { id?: unknown }
    | undefined
  if (row === undefined) return false
  return exceptId === undefined || String(row.id) !== exceptId
}

function managedSkillDir(config: CtrlPiLocation, id: string): string {
  return managedCapabilityDir(config.ctrlRoot, "skill", id)
}

function writeSkillFiles(
  config: CtrlPiLocation,
  id: string,
  content: string,
  sourcePath: string | undefined,
  localPath: boolean,
): { config: Record<string, unknown>; source: CapabilitySource } {
  const dir = managedSkillDir(config, id)
  if (localPath && sourcePath !== undefined && existsSync(sourcePath) && statSync(sourcePath).isDirectory()) {
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    cpSync(sourcePath, dir, { recursive: true })
  } else {
    mkdirSync(dir, { recursive: true })
    const target = path.join(dir, "SKILL.md")
    if (localPath && sourcePath !== undefined && existsSync(sourcePath) && statSync(sourcePath).isFile()) {
      if (path.resolve(sourcePath) !== path.resolve(target)) copyFileSync(sourcePath, target)
    }
  }
  const file = path.join(dir, "SKILL.md")
  writeFileSync(file, content, "utf8")
  return {
    config: { path: file },
    source: { type: localPath ? "local-path" : "upload", path: sourcePath ?? file },
  }
}

function sourceFromInput(input: Record<string, unknown>, fallbackType: string): CapabilitySource {
  const parsed = parseSource(input.source)
  const type = parsed.type === "" ? fallbackType : parsed.type
  return { ...parsed, type }
}

function skillPatchInput(
  existing: CapabilityRow,
  body: Record<string, unknown>,
  config: CtrlPiLocation,
): { normalized?: ReturnType<typeof validateSkillDraft>["normalized"]; description?: string; changed: boolean; write: boolean } {
  const existingPath = typeof existing.config.path === "string" ? existing.config.path : ""
  const rawContent = has(body, "content") && typeof body.content === "string" && body.content.trim() !== "" ? body.content : undefined
  const rawPath = has(body, "path") && typeof body.path === "string" ? body.path.trim() : ""
  const resolvedPath = rawPath === "" ? "" : path.resolve(config.ctrlRoot, rawPath)
  const pathChanged = resolvedPath !== "" && resolvedPath !== path.resolve(existingPath)
  const contentChanged = rawContent !== undefined || pathChanged
  const description = parseText(body, "description", CAPABILITY_DESCRIPTION_LIMIT)
  if (!contentChanged && description === undefined) return { changed: false, write: false }
  const existingContent = existsSync(existingPath) ? readFileSync(existingPath, "utf8") : ""
  const draftInput: Record<string, unknown> = {
    name: existing.name,
    ...(description === undefined ? { description: existing.description } : { description }),
  }
  if (rawContent !== undefined) draftInput.content = rawContent
  else if (pathChanged) draftInput.path = rawPath
  else draftInput.content = existingContent
  const draft = validateSkillDraft(draftInput, config.ctrlRoot)
  if (!draft.ok || draft.normalized?.kind !== "skill") {
    throw new CapabilityError(400, draft.error ?? "invalid skill", draft.field === undefined ? undefined : { field: draft.field })
  }
  return {
    normalized: draft.normalized,
    description: draft.normalized.description,
    changed: contentChanged,
    write: contentChanged || description !== undefined,
  }
}

function buildMcpConfig(
  config: CtrlPiLocation,
  id: string,
  input: Record<string, unknown>,
  body: Record<string, unknown>,
  existing: CapabilityRow | undefined,
): { config: Record<string, unknown>; description: string; changed: boolean } {
  const configChanged = has(body, "config")
  const description = parseText(body, "description", CAPABILITY_DESCRIPTION_LIMIT)
  if (!configChanged && description === undefined && existing !== undefined) {
    return { config: existing.config, description: existing.description, changed: false }
  }
  const nextConfig = configChanged ? body.config : existing?.config
  if (!isRecord(nextConfig)) throw new CapabilityError(400, "MCP config must be an object", { field: "config" })
  const name = existing === undefined ? String(input.name ?? "") : existing.name
  const nextDescription = description === undefined ? existing?.description ?? "" : description
  const draft = validateMcpDraft({ name, description: nextDescription, config: nextConfig, source: input.source })
  if (!draft.ok || draft.normalized?.kind !== "mcp") {
    throw new CapabilityError(400, draft.error ?? "invalid MCP config", draft.field === undefined ? undefined : { field: draft.field })
  }
  const secured = secureMcpConfig(id, draft.normalized.config, existing?.config, config.ctrlRoot)
  return { config: secured, description: draft.normalized.description, changed: configChanged }
}

function buildExtensionConfig(
  config: CtrlPiLocation,
  input: Record<string, unknown>,
  body: Record<string, unknown>,
  existing: CapabilityRow | undefined,
): { config: Record<string, unknown>; description: string; source: CapabilitySource; changed: boolean } {
  const rawPathInput = has(body, "path")
    ? body.path
    : has(body, "config") && isRecord(body.config)
      ? body.config.path
      : has(input, "path")
        ? input.path
        : existing?.config.path
  const existingPath = typeof existing?.config.path === "string" ? path.resolve(existing.config.path) : ""
  const candidatePath = typeof rawPathInput === "string" && rawPathInput.trim() !== "" ? path.resolve(config.ctrlRoot, rawPathInput) : ""
  const pathChanged = existing === undefined || (candidatePath !== "" && candidatePath !== existingPath)
  const description = parseText(body, "description", CAPABILITY_DESCRIPTION_LIMIT)
  if (!pathChanged && description === undefined && existing !== undefined) {
    return {
      config: existing.config,
      description: existing.description,
      source: existing.source,
      changed: false,
    }
  }
  const name = existing === undefined ? String(input.name ?? "") : existing.name
  const rawPath = rawPathInput
  const nextDescription = description === undefined ? existing?.description ?? "" : description
  const draft = validateDraftInput(
    {
      kind: "extension",
      name,
      description: nextDescription,
      path: rawPath,
      ...(input.source === undefined ? {} : { source: input.source }),
    },
    config.ctrlRoot,
  )
  if (!draft.ok || draft.normalized?.kind !== "extension") {
    throw new CapabilityError(400, draft.error ?? "invalid extension", draft.field === undefined ? undefined : { field: draft.field })
  }
  return {
    config: { path: pathChanged ? draft.normalized.path : existingPath },
    description: draft.normalized.description,
    source: pathChanged ? { type: draft.normalized.sourceType, path: draft.normalized.path } : existing?.source ?? { type: draft.normalized.sourceType },
    changed: pathChanged,
  }
}

function createFromSkill(
  db: DatabaseSync,
  config: CtrlPiLocation,
  input: Record<string, unknown>,
  draft: DraftResult,
  id: string,
  stamp: string,
): CapabilityRow {
  if (draft.normalized?.kind !== "skill") throw new CapabilityError(400, "invalid skill")
  const skill = draft.normalized
  const files = writeSkillFiles(config, id, skill.content, skill.sourcePath, skill.sourceType === "local-path")
  const row: CapabilityRow = {
    id,
    kind: "skill",
    name: skill.name,
    description: skill.description,
    source: files.source,
    config: files.config,
    enabled: input.enabled !== false,
    validation: null,
    createdAt: stamp,
    updatedAt: stamp,
  }
  insertCapabilityRow(db, row)
  return row
}

function createFromMcp(
  db: DatabaseSync,
  config: CtrlPiLocation,
  input: Record<string, unknown>,
  draft: DraftResult,
  id: string,
  stamp: string,
): CapabilityRow {
  if (draft.normalized?.kind !== "mcp") throw new CapabilityError(400, "invalid MCP config")
  const mcp = draft.normalized
  const secured = secureMcpConfig(id, mcp.config, undefined, config.ctrlRoot)
  const row: CapabilityRow = {
    id,
    kind: "mcp",
    name: mcp.name,
    description: mcp.description,
    source: sourceFromInput(input, mcp.sourceType),
    config: secured,
    enabled: input.enabled !== false,
    validation: null,
    createdAt: stamp,
    updatedAt: stamp,
  }
  insertCapabilityRow(db, row)
  return row
}

function createFromExtension(
  db: DatabaseSync,
  config: CtrlPiLocation,
  input: Record<string, unknown>,
  draft: DraftResult,
  id: string,
  stamp: string,
): CapabilityRow {
  if (draft.normalized?.kind !== "extension") throw new CapabilityError(400, "invalid extension")
  const extension = draft.normalized
  const copied = copyExtensionToManaged(config.ctrlRoot, id, extension.path)
  const row: CapabilityRow = {
    id,
    kind: "extension",
    name: extension.name,
    description: extension.description,
    source: { type: extension.sourceType, path: extension.path },
    config: { path: copied.path },
    enabled: input.enabled !== false,
    validation: null,
    createdAt: stamp,
    updatedAt: stamp,
  }
  insertCapabilityRow(db, row)
  return row
}

function insertCapabilityRow(db: DatabaseSync, row: CapabilityRow): void {
  db.prepare(
    `INSERT INTO capabilities (id, kind, name, description, source_json, config_json, enabled, validation_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.kind,
    row.name,
    row.description,
    JSON.stringify(row.source),
    JSON.stringify(row.config),
    row.enabled ? 1 : 0,
    row.validation === null ? null : JSON.stringify(row.validation),
    row.createdAt,
    row.updatedAt,
  )
}

function writeCapabilityRow(db: DatabaseSync, row: CapabilityRow): void {
  db.prepare(
    `UPDATE capabilities SET description = ?, source_json = ?, config_json = ?, enabled = ?, validation_json = ?, updated_at = ? WHERE id = ?`,
  ).run(
    row.description,
    JSON.stringify(row.source),
    JSON.stringify(row.config),
    row.enabled ? 1 : 0,
    row.validation === null ? null : JSON.stringify(row.validation),
    row.updatedAt,
    row.id,
  )
}

async function createCapability(opts: CapabilityServiceOptions, raw: unknown): Promise<Capability> {
  const db = requireDb(opts.db)
  const input = inputObject(raw, CREATE_FIELDS, "capability")
  await ensureLegacyCapabilityImport(db, opts.config)
  if (has(input, "description")) parseText(input, "description", CAPABILITY_DESCRIPTION_LIMIT)
  const draft = validateDraftInput(input, opts.config.ctrlRoot)
  if (!draft.ok || draft.normalized === undefined) {
    throw new CapabilityError(400, draft.error ?? "invalid capability", draft.field === undefined ? undefined : { field: draft.field })
  }
  const normalized = draft.normalized
  if (nameTaken(db, normalized.kind, normalized.name)) {
    throw new CapabilityError(409, `capability already exists: ${normalized.name}`, { field: "name" })
  }
  const id = `cap-${randomUUID()}`
  const stamp = (opts.now ?? (() => new Date()))().toISOString()
  const row =
    normalized.kind === "skill"
      ? createFromSkill(db, opts.config, input, draft, id, stamp)
      : normalized.kind === "mcp"
        ? createFromMcp(db, opts.config, input, draft, id, stamp)
        : createFromExtension(db, opts.config, input, draft, id, stamp)
  return toDto(row, 0, opts.config)
}

async function updateCapability(opts: CapabilityServiceOptions, id: string, raw: unknown): Promise<Capability> {
  const db = requireDb(opts.db)
  const body = inputObject(raw, PATCH_FIELDS, "capability patch")
  await ensureLegacyCapabilityImport(db, opts.config)
  const existing = findRow(db, id)
  if (existing === undefined) throw new CapabilityError(404, `capability ${id} not found`)
  if (has(body, "kind") && body.kind !== existing.kind) {
    throw new CapabilityError(400, "kind cannot be changed", { field: "kind" })
  }
  if (has(body, "name") && body.name !== existing.name) {
    throw new CapabilityError(400, "name cannot be changed", { field: "name" })
  }
  const next: CapabilityRow = { ...existing }
  let contentChanged = false
  if (has(body, "enabled")) {
    if (typeof body.enabled !== "boolean") throw new CapabilityError(400, "enabled must be a boolean", { field: "enabled" })
    next.enabled = body.enabled
  }
  if (existing.kind === "skill") {
    const patched = skillPatchInput(existing, body, opts.config)
    if (patched.normalized?.kind === "skill") {
      next.description = patched.normalized.description
      if (patched.changed) {
        const files = writeSkillFiles(
          opts.config,
          existing.id,
          patched.normalized.content,
          patched.normalized.sourcePath,
          patched.normalized.sourceType === "local-path",
        )
        next.config = files.config
        next.source = files.source
        contentChanged = true
      } else if (patched.write && typeof existing.config.path === "string") {
        writeFileSync(existing.config.path, patched.normalized.content, "utf8")
      }
    }
  } else if (existing.kind === "mcp") {
    const patched = buildMcpConfig(opts.config, existing.id, { name: existing.name }, body, existing)
    next.description = patched.description
    next.config = patched.config
    if (has(body, "source")) next.source = sourceFromInput(body, existing.source.type || "mcp-form")
    contentChanged = patched.changed
  } else {
    const patched = buildExtensionConfig(opts.config, { name: existing.name }, body, existing)
    next.description = patched.description
    if (patched.changed) {
      const originalPath = typeof patched.config.path === "string" ? patched.config.path : ""
      const copied = copyExtensionToManaged(opts.config.ctrlRoot, existing.id, originalPath)
      next.config = { path: copied.path }
      next.source = { type: existing.source.type || "local-path", path: originalPath }
      contentChanged = true
    }
  }
  if (contentChanged) next.validation = null
  next.updatedAt = (opts.now ?? (() => new Date()))().toISOString()
  writeCapabilityRow(db, next)
  return toDto(next, rolesFor(db, next.kind, next.name).length, opts.config)
}

async function deleteCapability(opts: CapabilityServiceOptions, id: string, force: boolean): Promise<void> {
  const db = requireDb(opts.db)
  await ensureLegacyCapabilityImport(db, opts.config)
  const existing = findRow(db, id)
  if (existing === undefined) throw new CapabilityError(404, `capability ${id} not found`)
  const refs = rolesFor(db, existing.kind, existing.name)
  if (refs.length > 0 && !force) {
    throw new CapabilityError(409, `capability "${existing.name}" is referenced by ${refs.length} role(s)`, {
      roles: refs,
    })
  }
  if (refs.length > 0) removeFromRoles(db, existing, opts.now ?? (() => new Date()))
  db.prepare("DELETE FROM capabilities WHERE id = ?").run(id)
  if (existing.kind === "skill") removeManagedCapabilityDir(opts.config.ctrlRoot, "skill", existing.id)
  if (existing.kind === "extension") removeManagedCapabilityDir(opts.config.ctrlRoot, "extension", existing.id)
  pruneCapabilitySecrets(existing.id, opts.config.ctrlRoot)
}

function removeFromRoles(db: DatabaseSync, row: CapabilityRow, now: () => Date): void {
  const column = columnOf(row.kind)
  const stamp = now().toISOString()
  for (const binding of roleRows(db)) {
    const names = parseNames(binding[column])
    if (!names.includes(row.name)) continue
    const next = names.filter((entry) => entry !== row.name)
    db.prepare(`UPDATE roles SET ${column} = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify(next), stamp, String(binding.id))
  }
}

async function listCapabilities(opts: CapabilityServiceOptions, kind?: string): Promise<CapabilityListResult> {
  const db = requireDb(opts.db)
  if (kind !== undefined && kind !== "" && !isCapabilityKind(kind)) {
    throw new CapabilityError(400, "kind must be skill, mcp or extension", { field: "kind" })
  }
  await ensureLegacyCapabilityImport(db, opts.config)
  const counts = refCounts(db)
  const rows = readCapabilityRows(db).filter((row) => kind === undefined || kind === "" || row.kind === kind)
  const errors: CapabilityImportError[] = readCapabilityImportErrors(db).map((message) => ({
    source: "legacy-import",
    message,
  }))
  return {
    capabilities: rows.map((row) => toDto(row, counts.get(`${row.kind}:${row.name}`) ?? 0, opts.config)),
    errors,
  }
}

async function validateCapability(
  opts: CapabilityServiceOptions,
  id: string,
  deep: boolean,
): Promise<CapabilityValidation> {
  const db = requireDb(opts.db)
  await ensureLegacyCapabilityImport(db, opts.config)
  const row = findRow(db, id)
  if (row === undefined) throw new CapabilityError(404, `capability ${id} not found`)
  const at = (opts.now ?? (() => new Date()))().toISOString()
  const resolved = resolveConfigSecrets(row.config, opts.config.ctrlRoot)
  const validation = await validateRow(opts.config, row, resolved, deep, at)
  db.prepare("UPDATE capabilities SET validation_json = ? WHERE id = ?").run(JSON.stringify(validation), id)
  return validation
}

async function validateRow(
  config: CtrlPiLocation,
  row: CapabilityRow,
  resolved: Record<string, unknown>,
  deep: boolean,
  at: string,
): Promise<CapabilityValidation> {
  if (row.kind === "mcp") {
    const staticResult = validateMcpDraft({ name: row.name, description: row.description, config: resolved })
    if (!staticResult.ok) return { ok: false, at, error: staticResult.error, warnings: staticResult.warnings }
    const warnings = staticResult.warnings
    if (!deep) {
      return { ok: true, at, details: { ...staticResult.details, warnings }, warnings }
    }
    const probe = await probeMcp(resolved)
    if (!probe.ok) {
      return {
        ok: false,
        at,
        error: probe.error,
        warnings,
        details: {
          durationMs: probe.durationMs,
          ...(probe.needsAuth === true ? { needsAuth: true } : {}),
          ...(probe.statusCode === undefined ? {} : { statusCode: probe.statusCode }),
          ...(probe.auth === undefined ? {} : { auth: probe.auth }),
        },
      }
    }
    return {
      ok: true,
      at,
      warnings,
      details: {
        ...staticResult.details,
        tools: probe.tools ?? [],
        toolCount: probe.toolCount ?? 0,
        durationMs: probe.durationMs,
      },
    }
  }
  const check = validateStoredCapability(row.kind, row.name, row.description, resolved, config.ctrlRoot)
  if (!check.ok) return { ok: false, at, error: check.error, warnings: check.warnings }
  return {
    ok: true,
    at,
    warnings: check.warnings,
    details: { ...check.details, ...(row.kind === "extension" ? { note: "extension load check runs in Phase 2" } : {}) },
  }
}

export function createCapabilityService(opts: CapabilityServiceOptions): CapabilityService {
  return {
    listCapabilities: (kind) => listCapabilities(opts, kind),
    async getCapability(id: string): Promise<Capability | undefined> {
      const db = requireDb(opts.db)
      await ensureLegacyCapabilityImport(db, opts.config)
      const row = findRow(db, id)
      if (row === undefined) return undefined
      return toDto(row, rolesFor(db, row.kind, row.name).length, opts.config)
    },
    createCapability: (input) => createCapability(opts, input),
    updateCapability: (id, patch) => updateCapability(opts, id, patch),
    deleteCapability: (id, force) => deleteCapability(opts, id, force),
    async validateDraft(input: unknown): Promise<DraftResult> {
      if (!isRecord(input)) return { ok: false, error: "capability must be a JSON object", field: "body", warnings: [] }
      return validateDraftInput(input, opts.config.ctrlRoot)
    },
    validateCapability: (id, deep) => validateCapability(opts, id, deep),
  }
}

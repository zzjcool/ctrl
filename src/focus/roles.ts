import { randomUUID } from "node:crypto"
import { statSync } from "node:fs"
import path from "node:path"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import type { CtrlPiLocation } from "../shared/ctrl-pi.ts"
import { discoverRoleRegistry, roleOptionsFromRegistry } from "../shared/role-resources.ts"
import { capabilityRegistryFromDb } from "../capabilities/registry.ts"
import type { RoleRegistry } from "../shared/role-resources.ts"
import { cloneRole } from "../shared/role-types.ts"
import type { Role, RoleOptions } from "../shared/role-types.ts"
import { listRoleFocuses } from "./role-focuses.ts"
import type { RoleFocusList } from "./role-focuses.ts"

const ROLE_NAME_MAX = 80
const ROLE_DESCRIPTION_MAX = 2000
const ROLE_SYSTEM_PROMPT_MAX = 32000
const ROLE_LIST_MAX = 64
const ROLE_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "systemPrompt",
  "workdir",
  "skills",
  "mcpServers",
  "extensions",
])
const ROLE_COLUMNS =
  "id, name, description, system_prompt, workdir, skills_json, mcp_servers_json, extensions_json, created_at, updated_at"

export class RoleError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = "RoleError"
    this.status = status
  }
}

export interface RoleServiceOptions {
  db: MemoryDb | undefined
  config: CtrlPiLocation
  now?: () => Date
}

export interface RoleService {
  listRoles(): Role[]
  getRole(id: string): Role | undefined
  createRole(input: unknown): Promise<Role>
  updateRole(id: string, patch: unknown): Promise<Role>
  deleteRole(id: string): Promise<void>
  listRoleOptions(): Promise<RoleOptions>
  resolveRole(ref: string): Role | undefined
  roleSnapshot(ref: string): Role | undefined
  roleFocuses(id: string, options?: { limit?: number; offset?: number }): RoleFocusList | undefined
}

interface RoleRow {
  id: string
  name: string
  description: string
  system_prompt: string
  workdir: string
  skills_json: string
  mcp_servers_json: string
  extensions_json: string
  created_at: string
  updated_at: string
}

interface CreateInput {
  name: string
  description: string
  systemPrompt: string
  workdir: string
  skills: string[]
  mcpServers: string[]
  extensions: string[]
}

interface UpdateInput {
  name?: string
  description?: string
  systemPrompt?: string
  workdir?: string
  skills?: string[]
  mcpServers?: string[]
  extensions?: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isUniqueViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes("UNIQUE constraint failed")
}

function parseStringArray(text: string): string[] {
  try {
    const parsed: unknown = JSON.parse(text)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry): entry is string => typeof entry === "string")
  } catch {
    return []
  }
}

function mapRoleRow(row: RoleRow): Role {
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description ?? ""),
    systemPrompt: String(row.system_prompt ?? ""),
    workdir: String(row.workdir ?? ""),
    skills: parseStringArray(String(row.skills_json ?? "[]")),
    mcpServers: parseStringArray(String(row.mcp_servers_json ?? "[]")),
    extensions: parseStringArray(String(row.extensions_json ?? "[]")),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

function readRowById(db: MemoryDb, id: string): RoleRow | undefined {
  const row = db.prepare(`SELECT ${ROLE_COLUMNS} FROM roles WHERE id = ?`).get(id)
  return row === undefined ? undefined : (row as unknown as RoleRow)
}

function readRowByName(db: MemoryDb, name: string): RoleRow | undefined {
  const row = db.prepare(`SELECT ${ROLE_COLUMNS} FROM roles WHERE name = ?`).get(name)
  return row === undefined ? undefined : (row as unknown as RoleRow)
}

function requireDb(db: MemoryDb | undefined): MemoryDb {
  if (db === undefined) throw new RoleError(503, "memory database unavailable")
  return db
}

function inputObject(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new RoleError(400, `${label} must be a JSON object`)
  for (const key of Object.keys(value)) {
    if (!ROLE_FIELDS.has(key)) throw new RoleError(400, `unknown field: ${key}`)
  }
  return value
}

function hasProvided(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined
}

function parseName(value: unknown): string {
  if (typeof value !== "string") throw new RoleError(400, "name must be a string")
  const name = value.trim()
  if (name === "") throw new RoleError(400, "name must be a non-empty string")
  const length = Array.from(name).length
  if (length > ROLE_NAME_MAX) {
    throw new RoleError(
      400,
      `role name 当前 ${length} 字，超过上限 ${ROLE_NAME_MAX} 字（has ${length} characters, max ${ROLE_NAME_MAX}）；请缩短到 ≤${ROLE_NAME_MAX} 字（示例 api-role）`,
    )
  }
  return name
}

function parseText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") throw new RoleError(400, `${field} must be a string`)
  const text = value.trim()
  const length = Array.from(text).length
  if (length > max) {
    throw new RoleError(
      400,
      `role ${field} 当前 ${length} 字，超过上限 ${max} 字（has ${length} characters, max ${max}）；请缩短到 ≤${max} 字`,
    )
  }
  return text
}

function parseWorkdir(value: unknown): string {
  if (typeof value !== "string") throw new RoleError(400, "workdir must be a string")
  const raw = value.trim()
  if (raw === "") return ""
  if (!path.isAbsolute(raw)) throw new RoleError(400, "workdir must be an absolute path")
  const resolved = path.resolve(raw)
  let info
  try {
    info = statSync(resolved)
  } catch {
    throw new RoleError(400, `workdir directory does not exist: ${resolved}`)
  }
  if (!info.isDirectory()) throw new RoleError(400, `workdir must be a directory: ${resolved}`)
  return resolved
}

function parseNameList(value: unknown, field: string, available: ReadonlySet<string>): string[] {
  if (!Array.isArray(value)) {
    throw new RoleError(400, `${field} must be an array of registered capability names（最多 ${ROLE_LIST_MAX} 项；示例 [\"my-skill\"]）`)
  }
  if (value.length > ROLE_LIST_MAX) {
    throw new RoleError(
      400,
      `${field} 收到 ${value.length} 项，超过上限 ${ROLE_LIST_MAX} 项（has ${value.length} entries, max ${ROLE_LIST_MAX}）；请只保留最关键的前 ${ROLE_LIST_MAX} 个名称`,
    )
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index]
    if (typeof entry !== "string") {
      throw new RoleError(400, `${field}[${index}]（第 ${index + 1} 项）must be a string; 请传已注册的能力名字符串`)
    }
    const name = entry.trim()
    if (name === "") {
      throw new RoleError(400, `${field}[${index}]（第 ${index + 1} 项）must be a non-empty string; 请填写已注册的能力名`)
    }
    if (seen.has(name)) continue
    if (!available.has(name)) {
      throw new RoleError(
        400,
        `${field}[${index}] references unknown resource: ${name}（未注册的能力名）；请先在 capability 里创建并注册该能力，或改成已注册名称`,
      )
    }
    seen.add(name)
    result.push(name)
  }
  return result
}

function registrySets(registry: RoleRegistry): {
  skills: Set<string>
  mcpServers: Set<string>
  extensions: Set<string>
} {
  return {
    skills: new Set(registry.skills.map((skill) => skill.name)),
    mcpServers: new Set(registry.mcpServers.map((server) => server.name)),
    extensions: new Set(registry.extensions.map((extension) => extension.name)),
  }
}

function nameTaken(db: MemoryDb, name: string, exceptId?: string): boolean {
  const row = db.prepare("SELECT id FROM roles WHERE name = ?").get(name) as { id?: unknown } | undefined
  if (row === undefined) return false
  if (exceptId === undefined) return true
  return String(row.id) !== exceptId
}

function parseCreateInput(input: unknown): Omit<CreateInput, "skills" | "mcpServers" | "extensions"> & {
  rawSkills: unknown
  rawMcpServers: unknown
  rawExtensions: unknown
  needsRegistry: boolean
} {
  const body = inputObject(input, "role")
  if (!hasProvided(body, "name")) throw new RoleError(400, "name is required")
  const name = parseName(body.name)
  const description = hasProvided(body, "description")
    ? parseText(body.description, "description", ROLE_DESCRIPTION_MAX)
    : ""
  const systemPrompt = hasProvided(body, "systemPrompt")
    ? parseText(body.systemPrompt, "systemPrompt", ROLE_SYSTEM_PROMPT_MAX)
    : ""
  const workdir = hasProvided(body, "workdir") ? parseWorkdir(body.workdir) : ""
  const needsRegistry =
    hasProvided(body, "skills") || hasProvided(body, "mcpServers") || hasProvided(body, "extensions")
  return {
    name,
    description,
    systemPrompt,
    workdir,
    rawSkills: body.skills,
    rawMcpServers: body.mcpServers,
    rawExtensions: body.extensions,
    needsRegistry,
  }
}

function parseUpdateInput(patch: unknown): UpdateInput & { needsRegistry: boolean } {
  const body = inputObject(patch, "role patch")
  const result: UpdateInput & { needsRegistry: boolean } = { needsRegistry: false }
  if (hasProvided(body, "name")) result.name = parseName(body.name)
  if (hasProvided(body, "description")) {
    result.description = parseText(body.description, "description", ROLE_DESCRIPTION_MAX)
  }
  if (hasProvided(body, "systemPrompt")) {
    result.systemPrompt = parseText(body.systemPrompt, "systemPrompt", ROLE_SYSTEM_PROMPT_MAX)
  }
  if (hasProvided(body, "workdir")) {
    result.workdir = parseWorkdir(body.workdir)
  }
  if (hasProvided(body, "skills")) {
    result.skills = body.skills as string[]
    result.needsRegistry = true
  }
  if (hasProvided(body, "mcpServers")) {
    result.mcpServers = body.mcpServers as string[]
    result.needsRegistry = true
  }
  if (hasProvided(body, "extensions")) {
    result.extensions = body.extensions as string[]
    result.needsRegistry = true
  }
  return result
}

export function resolveRoleRef(db: MemoryDb | undefined, ref: string): Role | undefined {
  if (db === undefined) return undefined
  const key = ref.trim()
  if (key === "") return undefined
  try {
    const byId = readRowById(db, key)
    if (byId !== undefined) return mapRoleRow(byId)
    const byName = readRowByName(db, key)
    if (byName !== undefined) return mapRoleRow(byName)
  } catch {
    return undefined
  }
  return undefined
}

async function registryFor(opts: RoleServiceOptions): Promise<RoleRegistry> {
  if (opts.db === undefined) return await discoverRoleRegistry(opts.config)
  return await capabilityRegistryFromDb(opts.db, opts.config)
}

async function createRole(opts: RoleServiceOptions, input: unknown): Promise<Role> {
  const store = requireDb(opts.db)
  const parsed = parseCreateInput(input)
  let skills: string[] = []
  let mcpServers: string[] = []
  let extensions: string[] = []
  if (parsed.needsRegistry) {
    const registry = await registryFor(opts)
    const available = registrySets(registry)
    skills = parsed.rawSkills === undefined ? [] : parseNameList(parsed.rawSkills, "skills", available.skills)
    mcpServers =
      parsed.rawMcpServers === undefined
        ? []
        : parseNameList(parsed.rawMcpServers, "mcpServers", available.mcpServers)
    extensions =
      parsed.rawExtensions === undefined
        ? []
        : parseNameList(parsed.rawExtensions, "extensions", available.extensions)
  }
  if (nameTaken(store, parsed.name)) throw new RoleError(409, `role name already exists: ${parsed.name}`)
  const id = `role-${randomUUID()}`
  const stamp = (opts.now ?? (() => new Date()))().toISOString()
  try {
    store
      .prepare(
        `INSERT INTO roles (id, name, description, system_prompt, workdir, skills_json, mcp_servers_json, extensions_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        parsed.name,
        parsed.description,
        parsed.systemPrompt,
        parsed.workdir,
        JSON.stringify(skills),
        JSON.stringify(mcpServers),
        JSON.stringify(extensions),
        stamp,
        stamp,
      )
  } catch (error) {
    if (isUniqueViolation(error)) throw new RoleError(409, `role name already exists: ${parsed.name}`)
    throw error
  }
  return {
    id,
    name: parsed.name,
    description: parsed.description,
    systemPrompt: parsed.systemPrompt,
    workdir: parsed.workdir,
    skills,
    mcpServers,
    extensions,
    createdAt: stamp,
    updatedAt: stamp,
  }
}

async function resolveUpdateLists(
  opts: RoleServiceOptions,
  existing: Role,
  parsed: UpdateInput & { needsRegistry: boolean },
): Promise<Pick<Role, "skills" | "mcpServers" | "extensions">> {
  let skills = existing.skills
  let mcpServers = existing.mcpServers
  let extensions = existing.extensions
  if (parsed.needsRegistry) {
    const registry = await registryFor(opts)
    const available = registrySets(registry)
    if (parsed.skills !== undefined) skills = parseNameList(parsed.skills, "skills", available.skills)
    if (parsed.mcpServers !== undefined) {
      mcpServers = parseNameList(parsed.mcpServers, "mcpServers", available.mcpServers)
    }
    if (parsed.extensions !== undefined) {
      extensions = parseNameList(parsed.extensions, "extensions", available.extensions)
    }
  }
  return { skills, mcpServers, extensions }
}

async function updateRole(opts: RoleServiceOptions, id: string, patch: unknown): Promise<Role> {
  const store = requireDb(opts.db)
  const existingRow = readRowById(store, id)
  if (existingRow === undefined) throw new RoleError(404, `role ${id} not found`)
  const existing = mapRoleRow(existingRow)
  const parsed = parseUpdateInput(patch)
  const { skills, mcpServers, extensions } = await resolveUpdateLists(opts, existing, parsed)
  const nextName = parsed.name ?? existing.name
  if (parsed.name !== undefined && nameTaken(store, nextName, id)) {
    throw new RoleError(409, `role name already exists: ${nextName}`)
  }
  const name = nextName
  const description = parsed.description ?? existing.description
  const systemPrompt = parsed.systemPrompt ?? existing.systemPrompt
  const workdir = parsed.workdir ?? existing.workdir
  const updatedAt = (opts.now ?? (() => new Date()))().toISOString()
  try {
    const result = store
      .prepare(
        `UPDATE roles SET name = ?, description = ?, system_prompt = ?, workdir = ?, skills_json = ?, mcp_servers_json = ?, extensions_json = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        name,
        description,
        systemPrompt,
        workdir,
        JSON.stringify(skills),
        JSON.stringify(mcpServers),
        JSON.stringify(extensions),
        updatedAt,
        id,
      )
    if (Number(result.changes ?? 0) === 0) throw new RoleError(404, `role ${id} not found`)
  } catch (error) {
    if (error instanceof RoleError) throw error
    if (isUniqueViolation(error)) throw new RoleError(409, `role name already exists: ${name}`)
    throw error
  }
  return {
    id: existing.id,
    name,
    description,
    systemPrompt,
    workdir,
    skills,
    mcpServers,
    extensions,
    createdAt: existing.createdAt,
    updatedAt,
  }
}

export function createRoleService(opts: RoleServiceOptions): RoleService {
  const now = opts.now ?? (() => new Date())
  const resolved: RoleServiceOptions = { ...opts, now }
  const db = opts.db
  return {
    listRoles(): Role[] {
      const store = requireDb(db)
      const rows = store.prepare(`SELECT ${ROLE_COLUMNS} FROM roles ORDER BY name ASC, id ASC`).all() as unknown as RoleRow[]
      return rows.map(mapRoleRow)
    },
    getRole(id: string): Role | undefined {
      const store = requireDb(db)
      const row = readRowById(store, id)
      return row === undefined ? undefined : mapRoleRow(row)
    },
    createRole: (input) => createRole(resolved, input),
    updateRole: (id, patch) => updateRole(resolved, id, patch),
    async deleteRole(id: string): Promise<void> {
      const store = requireDb(db)
      const result = store.prepare("DELETE FROM roles WHERE id = ?").run(id)
      if (Number(result.changes ?? 0) === 0) throw new RoleError(404, `role ${id} not found`)
    },
    async listRoleOptions(): Promise<RoleOptions> {
      return roleOptionsFromRegistry(await registryFor(opts))
    },
    resolveRole(ref: string): Role | undefined {
      return resolveRoleRef(db, ref)
    },
    roleSnapshot(ref: string): Role | undefined {
      const role = resolveRoleRef(db, ref)
      return role === undefined ? undefined : cloneRole(role)
    },
    roleFocuses(id: string, options?: { limit?: number; offset?: number }): RoleFocusList | undefined {
      const store = requireDb(db)
      const row = readRowById(store, id)
      if (row === undefined) return undefined
      const role = mapRoleRow(row)
      return listRoleFocuses(store, { id: role.id, name: role.name }, options)
    },
  }
}

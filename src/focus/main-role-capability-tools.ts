import { CapabilityError } from "../capabilities/service.ts"
import type { CapabilityService } from "../capabilities/service.ts"
import { capabilityStatus } from "../shared/capability-types.ts"
import type { Capability, CapabilityKind } from "../shared/capability-types.ts"
import type { ToolResult, ToolSpec } from "../engine/types.ts"
import type { Role } from "../shared/role-types.ts"
import type { RoleOption, RoleOptions } from "../shared/role-types.ts"
import type { RoleService } from "./roles.ts"

export const ROLE_CAPABILITY_TOOL_NAMES = ["role_capability"] as const

const RESOURCES = ["capability", "role"] as const
const ACTIONS = ["list", "get", "create", "update", "delete", "probe"] as const
const CAPABILITY_KINDS = ["skill", "mcp", "extension"] as const

const ALL_KEYS = [
  "resource",
  "action",
  "id",
  "kind",
  "name",
  "description",
  "enabled",
  "content",
  "path",
  "config",
  "source",
  "force",
  "systemPrompt",
  "workdir",
  "skills",
  "mcpServers",
  "extensions",
  "machines",
  "machinePolicy",
] as const

const CAPABILITY_ACTION_KEYS: Record<string, readonly string[]> = {
  list: ["kind"],
  get: ["id", "kind"],
  create: ["kind", "name", "description", "content", "path", "config", "source", "enabled"],
  update: ["id", "description", "enabled", "content", "path", "config", "source"],
  delete: ["id", "force"],
  probe: ["id", "kind"],
}

const ROLE_ACTION_KEYS: Record<string, readonly string[]> = {
  list: [],
  get: ["id"],
  create: ["name", "description", "systemPrompt", "workdir", "skills", "mcpServers", "extensions", "machines", "machinePolicy"],
  update: ["id", "name", "description", "systemPrompt", "workdir", "skills", "mcpServers", "extensions", "machines", "machinePolicy"],
  delete: ["id"],
}

const ROLE_CREATE_FIELDS = ["name", "description", "systemPrompt", "workdir", "skills", "mcpServers", "extensions", "machines", "machinePolicy"] as const

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function ok(output: string): ToolResult {
  return { ok: true, output }
}

function fail(output: string): ToolResult {
  return { ok: false, output }
}

function unknownKeys(args: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  const extra = Object.keys(args).filter((key) => !allowed.includes(key) && args[key] !== undefined)
  if (extra.length === 0) return undefined
  return `unexpected parameter(s): ${extra.join(", ")}`
}

function requiredText(args: Record<string, unknown>, key: string): { value?: string; problem?: string } {
  const raw = args[key]
  if (raw === undefined || raw === null) return { problem: `${key} is required` }
  if (typeof raw !== "string") return { problem: `${key} must be a string` }
  const value = raw.trim()
  if (value === "") return { problem: `${key} must be a non-empty string` }
  return { value }
}

function parseKindOption(raw: unknown): { value?: CapabilityKind; problem?: string } {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== "string" || !(CAPABILITY_KINDS as readonly string[]).includes(raw)) {
    return { problem: "kind must be skill, mcp or extension" }
  }
  return { value: raw as CapabilityKind }
}

function parseForce(raw: unknown): { value?: boolean; problem?: string } {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== "boolean") return { problem: "force must be a boolean" }
  return { value: raw }
}

function roleNamesOf(role: Role, kind: CapabilityKind): readonly string[] {
  if (kind === "skill") return role.skills
  if (kind === "mcp") return role.mcpServers
  return role.extensions
}

function boundRolesOf(roles: readonly Role[], capability: Capability): Array<{ id: string; name: string }> {
  return roles
    .filter((role) => roleNamesOf(role, capability.kind).includes(capability.name))
    .map((role) => ({ id: role.id, name: role.name }))
}

function enrichCapability(capability: Capability, roles: readonly Role[]): Record<string, unknown> {
  return {
    ...capability,
    status: capabilityStatus(capability.enabled, capability.validation),
    boundRoles: boundRolesOf(roles, capability),
  }
}

function capabilityFailure(error: unknown, forceHint: boolean = false): ToolResult {
  let message = errorText(error)
  if (error instanceof CapabilityError && error.body !== undefined) {
    const body = error.body
    if (typeof body.field === "string") message = `${message} (field: ${body.field})`
    if (Array.isArray(body.roles) && body.roles.length > 0) {
      const refs = body.roles
        .map((entry) => {
          if (typeof entry !== "object" || entry === null) return String(entry)
          const record = entry as Record<string, unknown>
          const id = typeof record.id === "string" ? record.id : ""
          const name = typeof record.name === "string" ? record.name : ""
          if (id !== "" && name !== "") return `${id} (${name})`
          return id !== "" ? id : name
        })
        .filter((entry) => entry !== "")
        .join(", ")
      if (refs !== "") message = `${message}; referenced by role(s): ${refs}`
      if (forceHint && error.status === 409) {
        message = `${message}; pass force=true to unlink those roles and delete the capability`
      }
    }
  }
  return fail(message)
}

async function resolveCapability(
  service: CapabilityService,
  ref: string,
  kind?: CapabilityKind,
): Promise<Capability> {
  const listed = await service.listCapabilities()
  const byId = listed.capabilities.find((entry) => entry.id === ref)
  if (byId !== undefined) {
    if (kind !== undefined && byId.kind !== kind) {
      throw new CapabilityError(404, `capability ${ref} is ${byId.kind}, not ${kind}`, { field: "kind" })
    }
    return byId
  }
  const matches = listed.capabilities.filter(
    (entry) => entry.name === ref && (kind === undefined || entry.kind === kind),
  )
  if (matches.length === 1) return matches[0] as Capability
  if (matches.length > 1) {
    const kinds = matches.map((entry) => entry.kind).join(", ")
    throw new CapabilityError(400, `capability name "${ref}" matches multiple kinds: ${kinds}; pass kind`, {
      field: "kind",
    })
  }
  throw new CapabilityError(404, `capability not found: ${ref}`, { field: "id" })
}

function resolveRoleOrFail(service: RoleService, ref: string): { role?: Role; failure?: ToolResult } {
  const role = service.resolveRole(ref)
  if (role === undefined) return { failure: fail(`role not found: ${ref}`) }
  return { role }
}

function bindNames(names: readonly string[], options: readonly RoleOption[]): Record<string, unknown>[] {
  return names.map((name) => {
    const option = options.find((entry) => entry.name === name)
    if (option === undefined) return { name, registered: false }
    return { ...option, registered: true }
  })
}

function bindingsOf(role: Role, options: RoleOptions): Record<string, unknown> {
  return {
    skills: bindNames(role.skills, options.skills),
    mcpServers: bindNames(role.mcpServers, options.mcpServers),
    extensions: bindNames(role.extensions, options.extensions),
  }
}

async function capabilityListAction(args: Record<string, unknown>, service: CapabilityService, roleService: RoleService): Promise<ToolResult> {
  const kind = parseKindOption(args.kind)
  if (kind.problem !== undefined) return fail(kind.problem)
  try {
    const listed = await service.listCapabilities(kind.value)
    const roles = roleService.listRoles()
    return ok(
      JSON.stringify({
        capabilities: listed.capabilities.map((entry) => enrichCapability(entry, roles)),
        errors: listed.errors,
      }),
    )
  } catch (error) {
    return capabilityFailure(error)
  }
}

async function capabilityGetAction(args: Record<string, unknown>, service: CapabilityService, roleService: RoleService): Promise<ToolResult> {
  const id = requiredText(args, "id")
  if (id.problem !== undefined || id.value === undefined) return fail(id.problem ?? "id is required")
  const kind = parseKindOption(args.kind)
  if (kind.problem !== undefined) return fail(kind.problem)
  try {
    const capability = await resolveCapability(service, id.value, kind.value)
    return ok(JSON.stringify(enrichCapability(capability, roleService.listRoles())))
  } catch (error) {
    return capabilityFailure(error)
  }
}

async function capabilityCreateAction(args: Record<string, unknown>, service: CapabilityService): Promise<ToolResult> {
  if (args.kind === undefined) return fail("kind is required: skill, mcp or extension")
  const input: Record<string, unknown> = {}
  for (const key of CAPABILITY_ACTION_KEYS.create ?? []) {
    if (args[key] !== undefined) input[key] = args[key]
  }
  try {
    const created = await service.createCapability(input)
    return ok(
      JSON.stringify({
        ...created,
        status: capabilityStatus(created.enabled, created.validation),
        boundRoles: [],
      }),
    )
  } catch (error) {
    return capabilityFailure(error)
  }
}

async function capabilityUpdateAction(args: Record<string, unknown>, service: CapabilityService, roleService: RoleService): Promise<ToolResult> {
  const id = requiredText(args, "id")
  if (id.problem !== undefined || id.value === undefined) return fail(id.problem ?? "id is required")
  const patch: Record<string, unknown> = {}
  for (const key of ["description", "content", "path", "config", "source", "enabled"] as const) {
    if (args[key] !== undefined) patch[key] = args[key]
  }
  if (Object.keys(patch).length === 0) {
    return fail("at least one field must be provided: description, enabled, content, path, config or source")
  }
  try {
    const existing = await resolveCapability(service, id.value)
    const updated = await service.updateCapability(existing.id, patch)
    return ok(JSON.stringify(enrichCapability(updated, roleService.listRoles())))
  } catch (error) {
    return capabilityFailure(error)
  }
}

async function capabilityDeleteAction(args: Record<string, unknown>, service: CapabilityService, roleService: RoleService): Promise<ToolResult> {
  const id = requiredText(args, "id")
  if (id.problem !== undefined || id.value === undefined) return fail(id.problem ?? "id is required")
  const force = parseForce(args.force)
  if (force.problem !== undefined) return fail(force.problem)
  try {
    const capability = await resolveCapability(service, id.value)
    const unboundRoles = boundRolesOf(roleService.listRoles(), capability)
    const forced = force.value === true
    await service.deleteCapability(capability.id, forced)
    return ok(
      JSON.stringify({
        deleted: true,
        id: capability.id,
        kind: capability.kind,
        name: capability.name,
        forced,
        unboundRoles: forced ? unboundRoles : [],
      }),
    )
  } catch (error) {
    return capabilityFailure(error, true)
  }
}

async function capabilityProbeAction(args: Record<string, unknown>, service: CapabilityService): Promise<ToolResult> {
  const id = requiredText(args, "id")
  if (id.problem !== undefined || id.value === undefined) return fail(id.problem ?? "id is required")
  const kind = parseKindOption(args.kind)
  if (kind.problem !== undefined) return fail(kind.problem)
  try {
    const capability = await resolveCapability(service, id.value, kind.value)
    const validation = await service.validateCapability(capability.id, true)
    return ok(JSON.stringify(validation))
  } catch (error) {
    return capabilityFailure(error)
  }
}

async function executeCapability(
  action: (typeof ACTIONS)[number],
  args: Record<string, unknown>,
  service: CapabilityService,
  roleService: RoleService,
): Promise<ToolResult> {
  const allowed = CAPABILITY_ACTION_KEYS[action]
  if (allowed === undefined) return fail(`action ${action} is not valid for resource=capability`)
  const extra = unknownKeys(args, ["resource", "action", ...allowed])
  if (extra !== undefined) {
    return fail(`${extra}; resource=capability action=${action} accepts: ${allowed.join(", ") || "no extra fields"}`)
  }
  if (action === "list") return await capabilityListAction(args, service, roleService)
  if (action === "get") return await capabilityGetAction(args, service, roleService)
  if (action === "create") return await capabilityCreateAction(args, service)
  if (action === "update") return await capabilityUpdateAction(args, service, roleService)
  if (action === "delete") return await capabilityDeleteAction(args, service, roleService)
  return await capabilityProbeAction(args, service)
}

async function executeRole(
  action: (typeof ACTIONS)[number],
  args: Record<string, unknown>,
  service: RoleService,
): Promise<ToolResult> {
  const allowed = ROLE_ACTION_KEYS[action]
  if (allowed === undefined) {
    return fail(`action ${action} is not valid for resource=role; role supports list, get, create, update, delete`)
  }
  const extra = unknownKeys(args, ["resource", "action", ...allowed])
  if (extra !== undefined) {
    return fail(`${extra}; resource=role action=${action} accepts: ${allowed.join(", ") || "no extra fields"}`)
  }
  if (action === "list") {
    try {
      return ok(JSON.stringify({ roles: service.listRoles() }))
    } catch (error) {
      return fail(errorText(error))
    }
  }
  if (action === "create") {
    const input: Record<string, unknown> = {}
    for (const key of ROLE_CREATE_FIELDS) {
      if (args[key] !== undefined) input[key] = args[key]
    }
    try {
      const role = await service.createRole(input)
      return ok(JSON.stringify(role))
    } catch (error) {
      return fail(errorText(error))
    }
  }
  if (action === "get") {
    const id = requiredText(args, "id")
    if (id.problem !== undefined || id.value === undefined) return fail(id.problem ?? "id is required")
    try {
      const resolved = resolveRoleOrFail(service, id.value)
      if (resolved.failure !== undefined || resolved.role === undefined) return resolved.failure ?? fail("role not found")
      const options = await service.listRoleOptions()
      return ok(JSON.stringify({ role: resolved.role, bindings: bindingsOf(resolved.role, options) }))
    } catch (error) {
      return fail(errorText(error))
    }
  }
  if (action === "update") {
    const id = requiredText(args, "id")
    if (id.problem !== undefined || id.value === undefined) return fail(id.problem ?? "id is required")
    const patch: Record<string, unknown> = {}
    for (const key of ROLE_CREATE_FIELDS) {
      if (args[key] !== undefined) patch[key] = args[key]
    }
    if (Object.keys(patch).length === 0) {
      return fail("at least one field must be provided: name, description, systemPrompt, workdir, skills, mcpServers, extensions, machines or machinePolicy")
    }
    try {
      const resolved = resolveRoleOrFail(service, id.value)
      if (resolved.failure !== undefined || resolved.role === undefined) return resolved.failure ?? fail("role not found")
      const updated = await service.updateRole(resolved.role.id, patch)
      return ok(JSON.stringify(updated))
    } catch (error) {
      return fail(errorText(error))
    }
  }
  const id = requiredText(args, "id")
  if (id.problem !== undefined || id.value === undefined) return fail(id.problem ?? "id is required")
  try {
    const resolved = resolveRoleOrFail(service, id.value)
    if (resolved.failure !== undefined || resolved.role === undefined) return resolved.failure ?? fail("role not found")
    await service.deleteRole(resolved.role.id)
    return ok(JSON.stringify({ deleted: true, id: resolved.role.id, name: resolved.role.name }))
  } catch (error) {
    return fail(errorText(error))
  }
}

const ROLE_CAPABILITY_DESCRIPTION =
  "Manage roles and capabilities via resource + action. resource=capability: list/get/create/update/delete/probe; role: list/get/create/update/delete (probe capability-only). get/update/delete/probe need id (id or exact name); capability create needs kind; role create needs name. Secrets stay masked; capability delete conflict needs force=true. " +
  "Limits: role name ≤80, description ≤2000, systemPrompt ≤32000, workdir absolute existing directory; skills/mcpServers/extensions ≤64 registered names each; skill name ≤64 lowercase letters/digits/hyphens, mcp/extension name ≤80; oversized/malformed input rejected with a fix hint. Example: {resource:\"capability\",action:\"list\"}."

const ROLE_CAPABILITY_PARAMETERS = {
  type: "object",
  properties: {
    resource: { type: "string", enum: [...RESOURCES], description: "capability or role" },
    action: { type: "string", enum: [...ACTIONS], description: "list/get/create/update/delete/probe (probe is capability-only)" },
    id: { type: "string", description: "id or exact name; required for get/update/delete/probe" },
    kind: { type: "string", enum: [...CAPABILITY_KINDS], description: "skill/mcp/extension (required on capability create)" },
    name: {
      type: "string",
      description: "Name: role ≤80 chars; skill ≤64 lowercase letters/digits/hyphens; mcp ≤80 letters/digits/_/-; extension ≤80 chars without control chars; required on role/capability create; longer or malformed names rejected.",
    },
    description: { type: "string", description: "Description ≤2000 chars (skill description in SKILL.md ≤1024 chars); longer rejected with a fix hint." },
    enabled: { type: "boolean", description: "enabled flag" },
    content: { type: "string", description: "skill content (SKILL.md with YAML frontmatter; name/description limits apply)" },
    path: { type: "string", description: "source path for skill (file or directory with SKILL.md) or extension (file/directory with index.* or package.json)" },
    config: { type: "object", description: "MCP config object (type stdio|http|streamable-http, command or url, args array, env/headers string map; timeout positive number); secrets stay masked" },
    source: { type: "object", description: "source metadata object" },
    force: { type: "boolean", description: "unlink roles on delete" },
    systemPrompt: { type: "string", description: "role prompt, at most 32000 chars (longer rejected)" },
    workdir: { type: "string", description: "role default working directory: absolute path; for local-only roles it must exist on this machine, for remote machine-binding roles it is resolved on the selected remote machine when a Focus opens" },
    machines: { type: "array", items: { type: "string" }, description: "explicit available machine ids (local plus remote machine ids); Focus creation accepts only these machines and defaults to local when no machine is specified; clears to [\"local\"]; legacy machinePolicy-only roles omit this field" },
    machinePolicy: { type: "object", description: "legacy-compatible tool/approval policy: {version:1,machines:{mode:'local-only'|'selected'|'tagged'|'any',ids,tags,default},tools:{read,grep,find,ls,write,edit,bash,codemode,...},approval:{remoteBash,remoteWrite,machineManage},limits:{bashTimeoutSec,maxConcurrent}}; tools/approval stay authoritative, machines section syncs to explicit machines; omitted/{} = local-only legacy behavior" },
    skills: { type: "array", items: { type: "string" }, description: "role skill names: up to 64 registered capability names (non-empty strings; unknown names or overflow rejected)" },
    mcpServers: { type: "array", items: { type: "string" }, description: "role MCP names: up to 64 registered capability names (non-empty strings; unknown names or overflow rejected)" },
    extensions: { type: "array", items: { type: "string" }, description: "role extension names: up to 64 registered capability names (non-empty strings; unknown names or overflow rejected)" },
  },
  required: ["resource", "action"],
  additionalProperties: false,
}

export function createMainRoleCapabilityTools(
  capabilityService: CapabilityService,
  roleService: RoleService,
): ToolSpec[] {
  return [
    {
      name: "role_capability",
      description: ROLE_CAPABILITY_DESCRIPTION,
      parameters: ROLE_CAPABILITY_PARAMETERS,
      async execute(args): Promise<ToolResult> {
        const extra = unknownKeys(args, ALL_KEYS)
        if (extra !== undefined) return fail(extra)
        if (args.resource === undefined || args.resource === null) {
          return fail("resource is required: capability or role")
        }
        if (typeof args.resource !== "string" || !(RESOURCES as readonly string[]).includes(args.resource)) {
          return fail("resource must be capability or role")
        }
        if (args.action === undefined || args.action === null) {
          return fail("action is required: list, get, create, update, delete or probe")
        }
        if (typeof args.action !== "string" || !(ACTIONS as readonly string[]).includes(args.action)) {
          return fail("action must be list, get, create, update, delete or probe")
        }
        const resource = args.resource as (typeof RESOURCES)[number]
        const action = args.action as (typeof ACTIONS)[number]
        if (resource === "role" && action === "probe") {
          return fail("action probe is only valid for resource=capability; role supports list, get, create, update, delete")
        }
        try {
          if (resource === "capability") return await executeCapability(action, args, capabilityService, roleService)
          return await executeRole(action, args, roleService)
        } catch (error) {
          return fail(errorText(error))
        }
      },
    },
  ]
}

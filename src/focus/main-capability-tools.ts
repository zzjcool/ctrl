import { CapabilityError } from "../capabilities/service.ts"
import type { CapabilityService } from "../capabilities/service.ts"
import { capabilityStatus } from "../shared/capability-types.ts"
import type { Capability, CapabilityKind } from "../shared/capability-types.ts"
import type { ToolResult, ToolSpec } from "../engine/types.ts"
import type { Role } from "../shared/role-types.ts"
import type { RoleService } from "./roles.ts"

export const CAPABILITY_TOOL_NAMES = [
  "capability_list",
  "capability_get",
  "capability_create",
  "capability_update",
  "capability_delete",
  "capability_probe",
] as const

const CAPABILITY_KINDS = ["skill", "mcp", "extension"] as const

const CREATE_FIELDS = ["kind", "name", "description", "content", "path", "config", "source", "enabled"] as const

const PATCH_FIELDS = ["description", "content", "path", "config", "source", "enabled"] as const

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

function capabilityListTool(service: CapabilityService, roleService: RoleService): ToolSpec {
  return {
    name: "capability_list",
    parallel: true,
    description:
      "List capabilities (kind skill, mcp or extension) with id, name, description, enabled flag, health status, source path, masked config, validation result and the roles that bind them. MCP env/header secrets are masked as {$secret:true, ref, hasValue, hint}; raw secret values are never returned.",
    parameters: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: [...CAPABILITY_KINDS],
          description: "Optional filter: skill, mcp or extension. Omit to list all capabilities.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    async execute(args): Promise<ToolResult> {
      const extra = unknownKeys(args, ["kind"])
      if (extra !== undefined) return fail(extra)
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
    },
  }
}

function capabilityGetTool(service: CapabilityService, roleService: RoleService): ToolSpec {
  return {
    name: "capability_get",
    parallel: true,
    description:
      "Read one capability by id (cap-...) or exact name, including its config with secrets masked, source path, enabled flag, validation/health status and every role that binds it. When a name exists for more than one kind, pass kind to disambiguate.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Capability id (cap-...) or exact capability name." },
        kind: {
          type: "string",
          enum: [...CAPABILITY_KINDS],
          description: "Optional kind filter when resolving a capability by name.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    async execute(args): Promise<ToolResult> {
      const extra = unknownKeys(args, ["id", "kind"])
      if (extra !== undefined) return fail(extra)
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
    },
  }
}

function capabilityCreateTool(service: CapabilityService): ToolSpec {
  return {
    name: "capability_create",
    description:
      "Create a capability using the same validation as the ctrl API. kind is required: skill needs content (SKILL.md with YAML frontmatter name/description) or path to a skill file/directory; mcp needs config {command,args,env,headers,cwd,url,type,exposure,timeout,toolExposure,auth}; extension needs path to a file/directory exporting default (extension code runs with ctrl privileges). Optional name/description/source/enabled. Literal values in config.env and config.headers are stored as secrets and returned only masked as {$secret:true, ref, hasValue, hint}. Returns the created capability including its id; prefer capability_get/capability_probe afterwards.",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: [...CAPABILITY_KINDS], description: "Capability kind: skill, mcp or extension." },
        name: {
          type: "string",
          description: "Capability name (required for mcp and extension; optional for skill when frontmatter or path provides it).",
        },
        description: { type: "string", description: "Optional human-readable description." },
        content: { type: "string", description: "Skill only: SKILL.md content including YAML frontmatter." },
        path: {
          type: "string",
          description: "Skill: path to SKILL.md or skill directory. Extension: path to entry file or directory.",
        },
        config: {
          type: "object",
          description:
            "MCP only: {command, args, env, headers, cwd, url, type, exposure, timeout, toolExposure, auth}. Provide command (stdio) or url (http/streamable-http), not both. env/headers literal strings become masked secrets.",
        },
        source: { type: "object", description: "Optional source metadata such as {type, path, package, ref, version, origin}." },
        enabled: { type: "boolean", description: "Whether the capability is enabled (default true)." },
      },
      required: ["kind"],
      additionalProperties: false,
    },
    async execute(args): Promise<ToolResult> {
      const extra = unknownKeys(args, CREATE_FIELDS)
      if (extra !== undefined) return fail(extra)
      if (args.kind === undefined) return fail("kind is required: skill, mcp or extension")
      const input: Record<string, unknown> = {}
      for (const key of CREATE_FIELDS) {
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
    },
  }
}

function capabilityUpdateTool(service: CapabilityService, roleService: RoleService): ToolSpec {
  return {
    name: "capability_update",
    description:
      "Update a capability by id or exact name; kind and name are immutable. Fields: description, enabled, content (skill), path (skill or extension), config (mcp), source. For MCP secrets: omit config to leave config untouched; passing config replaces config, so include every field to keep. Inside config.env/config.headers pass back the masked {$secret:true, ref:...} object from capability_get (or {$secret:true}) to keep an existing stored secret, pass a new plain string to replace it, omit the key to remove it, or use \"\" / ${VAR} / !command as API literal non-secret values. Secrets live outside the database and every response stays masked.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Capability id (cap-...) or exact capability name." },
        description: { type: "string", description: "New description; pass an empty string to clear." },
        enabled: { type: "boolean", description: "Enable or disable the capability." },
        content: { type: "string", description: "Skill only: replacement SKILL.md content." },
        path: { type: "string", description: "Skill or extension: replacement source path." },
        config: {
          type: "object",
          description:
            "MCP only: replacement config object {command, args, env, headers, cwd, url, type, exposure, timeout, toolExposure, auth}; include the fields to keep.",
        },
        source: { type: "object", description: "Optional replacement source metadata." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    async execute(args): Promise<ToolResult> {
      const extra = unknownKeys(args, ["id", ...PATCH_FIELDS])
      if (extra !== undefined) return fail(extra)
      const id = requiredText(args, "id")
      if (id.problem !== undefined || id.value === undefined) return fail(id.problem ?? "id is required")
      const patch: Record<string, unknown> = {}
      for (const key of PATCH_FIELDS) {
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
    },
  }
}

function capabilityDeleteTool(service: CapabilityService, roleService: RoleService): ToolSpec {
  return {
    name: "capability_delete",
    description:
      "Delete a capability by id or exact name. If roles bind it, the call fails with a conflict listing those roles; pass force=true to remove the capability from those roles and delete it (managed skill/extension files and stored secrets are cleaned up). Returns the deleted capability identity and any roles that were unbound.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Capability id (cap-...) or exact capability name." },
        force: {
          type: "boolean",
          description: "When true, unlink the capability from roles that reference it and delete it. Default false returns a conflict.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    async execute(args): Promise<ToolResult> {
      const extra = unknownKeys(args, ["id", "force"])
      if (extra !== undefined) return fail(extra)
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
    },
  }
}

function capabilityProbeTool(service: CapabilityService): ToolSpec {
  return {
    name: "capability_probe",
    description:
      "Deep-validate a capability by id or exact name and store the validation result. For MCP servers this actually connects and calls tools/list, returning ok, error, warnings and details.tools/toolCount/durationMs; for skills and extensions it runs the static validation and returns the result and warnings.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Capability id (cap-...) or exact capability name." },
        kind: {
          type: "string",
          enum: [...CAPABILITY_KINDS],
          description: "Optional kind filter when resolving a capability by name.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    async execute(args): Promise<ToolResult> {
      const extra = unknownKeys(args, ["id", "kind"])
      if (extra !== undefined) return fail(extra)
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
    },
  }
}

export function createMainCapabilityTools(capabilityService: CapabilityService, roleService: RoleService): ToolSpec[] {
  return [
    capabilityListTool(capabilityService, roleService),
    capabilityGetTool(capabilityService, roleService),
    capabilityCreateTool(capabilityService),
    capabilityUpdateTool(capabilityService, roleService),
    capabilityDeleteTool(capabilityService, roleService),
    capabilityProbeTool(capabilityService),
  ]
}

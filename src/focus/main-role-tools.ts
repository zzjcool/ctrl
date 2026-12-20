import type { ToolResult, ToolSpec } from "../engine/types.ts"
import type { Role, RoleOption, RoleOptions } from "../shared/role-types.ts"
import type { RoleService } from "./roles.ts"

export const ROLE_TOOL_NAMES = ["role_create", "role_list", "role_get", "role_update", "role_delete"] as const

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function fail(output: string): ToolResult {
  return { ok: false, output }
}

function ok(output: string): ToolResult {
  return { ok: true, output }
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

function roleCreateTool(service: RoleService): ToolSpec {
  return {
    name: "role_create",
    description:
      "Create a reusable Focus Agent role from a name, optional description and system prompt, and optional skill, MCP server and extension names that must already be registered capabilities (check capability_list). Use role_get/role_update/role_delete to inspect and manage roles.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Unique role name." },
        description: { type: "string", description: "Optional short description of the role." },
        systemPrompt: { type: "string", description: "Optional role instructions appended after the Focus protocol." },
        skills: { type: "array", items: { type: "string" }, description: "Optional registered skill capability names." },
        mcpServers: {
          type: "array",
          items: { type: "string" },
          description: "Optional registered MCP server capability names.",
        },
        extensions: {
          type: "array",
          items: { type: "string" },
          description: "Optional registered extension capability names.",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
    async execute(args): Promise<ToolResult> {
      try {
        const role = await service.createRole(args)
        return ok(JSON.stringify(role))
      } catch (error) {
        return fail(errorText(error))
      }
    },
  }
}

function roleListTool(service: RoleService): ToolSpec {
  return {
    name: "role_list",
    parallel: true,
    description: "List the available Focus Agent roles so focus_open can reference one by id or name. Use role_get for bindings and capability health.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
    async execute(args): Promise<ToolResult> {
      const extra = Object.keys(args).filter((key) => args[key] !== undefined)
      if (extra.length > 0) return fail(`unexpected parameter(s): ${extra.join(", ")}`)
      try {
        return ok(JSON.stringify({ roles: service.listRoles() }))
      } catch (error) {
        return fail(errorText(error))
      }
    },
  }
}

function roleGetTool(service: RoleService): ToolSpec {
  return {
    name: "role_get",
    parallel: true,
    description:
      "Read one role by id (role-...) or exact name, including its system prompt and resolved capability bindings with capability id, enabled flag, health status and source.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Role id (role-...) or exact role name." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    async execute(args): Promise<ToolResult> {
      const extra = unknownKeys(args, ["id"])
      if (extra !== undefined) return fail(extra)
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
    },
  }
}

function roleUpdateTool(service: RoleService): ToolSpec {
  return {
    name: "role_update",
    description:
      "Update a role by id or exact name: rename, change description or systemPrompt, or replace skills/mcpServers/extensions lists. Every referenced skill, MCP server or extension name must be a registered capability name (use capability_list). Existing focuses keep their snapshot; new focus_open calls see the update.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Role id (role-...) or exact role name." },
        name: { type: "string", description: "New unique role name." },
        description: { type: "string", description: "New role description; pass an empty string to clear." },
        systemPrompt: { type: "string", description: "New role instructions; pass an empty string to clear." },
        skills: {
          type: "array",
          items: { type: "string" },
          description: "Replacement list of registered skill capability names; pass [] to clear.",
        },
        mcpServers: {
          type: "array",
          items: { type: "string" },
          description: "Replacement list of registered MCP server capability names; pass [] to clear.",
        },
        extensions: {
          type: "array",
          items: { type: "string" },
          description: "Replacement list of registered extension capability names; pass [] to clear.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    async execute(args): Promise<ToolResult> {
      const allowed = ["id", "name", "description", "systemPrompt", "skills", "mcpServers", "extensions"] as const
      const extra = unknownKeys(args, allowed)
      if (extra !== undefined) return fail(extra)
      const id = requiredText(args, "id")
      if (id.problem !== undefined || id.value === undefined) return fail(id.problem ?? "id is required")
      const patch: Record<string, unknown> = {}
      for (const key of ["name", "description", "systemPrompt", "skills", "mcpServers", "extensions"] as const) {
        if (args[key] !== undefined) patch[key] = args[key]
      }
      if (Object.keys(patch).length === 0) {
        return fail("at least one field must be provided: name, description, systemPrompt, skills, mcpServers or extensions")
      }
      try {
        const resolved = resolveRoleOrFail(service, id.value)
        if (resolved.failure !== undefined || resolved.role === undefined) return resolved.failure ?? fail("role not found")
        const updated = await service.updateRole(resolved.role.id, patch)
        return ok(JSON.stringify(updated))
      } catch (error) {
        return fail(errorText(error))
      }
    },
  }
}

function roleDeleteTool(service: RoleService): ToolSpec {
  return {
    name: "role_delete",
    description:
      "Delete a role by id or exact name. Existing focuses keep their snapshotted role and continue unchanged; new focus_open calls can no longer use the deleted role.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Role id (role-...) or exact role name." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    async execute(args): Promise<ToolResult> {
      const extra = unknownKeys(args, ["id"])
      if (extra !== undefined) return fail(extra)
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
    },
  }
}

export function createMainRoleTools(service: RoleService): ToolSpec[] {
  return [
    roleCreateTool(service),
    roleListTool(service),
    roleGetTool(service),
    roleUpdateTool(service),
    roleDeleteTool(service),
  ]
}

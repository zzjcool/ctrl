import type { ToolResult, ToolSpec } from "../engine/types.ts"
import type { RoleService } from "./roles.ts"

export const ROLE_TOOL_NAMES = ["role_create", "role_list"] as const

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function roleCreateTool(service: RoleService): ToolSpec {
  return {
    name: "role_create",
    description:
      "Create a reusable Focus Agent role from a name, optional description and system prompt, and optional skill, MCP server and extension names that must already be registered with this ctrl.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Unique role name." },
        description: { type: "string", description: "Optional short description of the role." },
        systemPrompt: { type: "string", description: "Optional role instructions appended after the Focus protocol." },
        skills: { type: "array", items: { type: "string" }, description: "Optional registered skill names." },
        mcpServers: { type: "array", items: { type: "string" }, description: "Optional registered MCP server names." },
        extensions: { type: "array", items: { type: "string" }, description: "Optional registered extension names." },
      },
      required: ["name"],
      additionalProperties: false,
    },
    async execute(args): Promise<ToolResult> {
      try {
        const role = await service.createRole(args)
        return { ok: true, output: JSON.stringify(role) }
      } catch (error) {
        return { ok: false, output: errorText(error) }
      }
    },
  }
}

function roleListTool(service: RoleService): ToolSpec {
  return {
    name: "role_list",
    parallel: true,
    description: "List the available Focus Agent roles so focus_open can reference one by id or name.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
    async execute(args): Promise<ToolResult> {
      const extra = Object.keys(args).filter((key) => args[key] !== undefined)
      if (extra.length > 0) return { ok: false, output: `unexpected parameter(s): ${extra.join(", ")}` }
      try {
        return { ok: true, output: JSON.stringify({ roles: service.listRoles() }) }
      } catch (error) {
        return { ok: false, output: errorText(error) }
      }
    },
  }
}

export function createMainRoleTools(service: RoleService): ToolSpec[] {
  return [roleCreateTool(service), roleListTool(service)]
}

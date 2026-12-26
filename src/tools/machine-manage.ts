import type { MemoryDb } from "../memory/store-sqlite.ts"
import type { ToolResult, ToolSpec } from "../engine/types.ts"
import { MachineError, MachineService } from "../machines/service.ts"
import { isMachineFailure } from "../machines/ssh.ts"

export const MACHINE_MANAGE_TOOL_NAME = "machine_manage"

const ACTIONS = ["list", "get", "test", "probe", "add", "update", "remove", "trust_host"] as const

const ALLOWED_KEYS = [
  "action",
  "id",
  "name",
  "kind",
  "host",
  "port",
  "username",
  "auth",
  "tags",
  "roots",
  "defaultRoot",
  "fingerprint",
  "confirm",
] as const

const WRITE_ACTIONS = new Set(["add", "update", "remove", "trust_host"])

const PARAMETERS = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [...ACTIONS],
      description: "list/get/test/probe are available to the main agent; add/update/remove/trust_host are reserved for human UI/HTTP actions in MVP and return PERMISSION_DENIED.",
    },
    id: { type: "string", description: "machine id (mach-...) or exact name where allowed" },
    name: { type: "string", description: "Reserved (human-only add/update): machine name ≤80 chars" },
    kind: { type: "string", enum: ["ssh"], description: "Reserved (human-only add/update): ssh only in P1" },
    host: { type: "string", description: "Reserved (human-only add/update): hostname or IP" },
    port: { type: "integer", minimum: 1, maximum: 65535, description: "Reserved (human-only add/update): SSH port" },
    username: { type: "string", description: "Reserved (human-only add/update): SSH username" },
    auth: {
      type: "object",
      description: "Reserved (human-only add/update): model tools never accept key material; the UI/API imports credentials.",
      properties: {
        type: { type: "string", enum: ["agent", "secret-ref"] },
        ref: { type: "string" },
      },
      additionalProperties: false,
    },
    tags: { type: "array", items: { type: "string" }, maxItems: 12, description: "Reserved (human-only add/update): machine tags" },
    roots: {
      type: "array",
      items: {
        type: "object",
        properties: {
          path: { type: "string" },
          label: { type: "string" },
          access: { type: "string", enum: ["ro", "rw"] },
        },
        required: ["path"],
        additionalProperties: false,
      },
      description: "Reserved (human-only add/update): file-tool root directories",
    },
    defaultRoot: { type: "string", description: "Reserved (human-only add/update): default remote working directory inside roots" },
    fingerprint: { type: "string", description: "Reserved (human-only trust_host): must exactly match the fingerprint returned by test; model tools cannot trust host keys in MVP" },
    confirm: { type: "boolean", description: "Reserved (human-only destructive actions); model tools refuse write actions in MVP" },
  },
  required: ["action"],
  additionalProperties: false,
} as const

function ok(output: string): ToolResult {
  return { ok: true, output }
}

function fail(output: string): ToolResult {
  return { ok: false, output }
}

function errorText(error: unknown): string {
  if (error instanceof MachineError) return error.message
  if (isMachineFailure(error)) return error.message
  return error instanceof Error ? error.message : String(error)
}

function unknownKeys(args: Record<string, unknown>): string | undefined {
  const extra = Object.keys(args).filter((key) => args[key] !== undefined && !(ALLOWED_KEYS as readonly string[]).includes(key))
  return extra.length === 0 ? undefined : `unexpected parameter(s): ${extra.join(", ")}`
}

export function createMachineManageTool(options: { db: MemoryDb | undefined; ctrlRoot: string }): ToolSpec {
  const service = options.db === undefined ? undefined : new MachineService({ db: options.db, ctrlRoot: options.ctrlRoot })
  return {
    name: MACHINE_MANAGE_TOOL_NAME,
    description:
      "Manage execution machines (single tool, multiple actions). In MVP the model may only list/get/test/probe; add/update/remove/trust_host are human-only UI/HTTP actions and return PERMISSION_DENIED. Secrets are never returned; list/get mask host fingerprints. Examples: {action:\"list\"}, {action:\"get\",id:\"dev-box\"}, {action:\"test\",id:\"mach-...\"}, {action:\"probe\",id:\"dev-box\"}.",
    parameters: PARAMETERS as unknown as Record<string, unknown>,
    async execute(args): Promise<ToolResult> {
      const extra = unknownKeys(args)
      if (extra !== undefined) return fail(extra)
      const action = args.action
      if (typeof action !== "string" || !(ACTIONS as readonly string[]).includes(action)) {
        return fail(`action must be one of: ${ACTIONS.join(", ")}`)
      }
      if (WRITE_ACTIONS.has(action)) {
        return fail(
          `PERMISSION_DENIED: machine_manage action=${action} is a human-only action in P1 MVP; use the Machines UI or the authenticated HTTP API (the agent cannot create machines, import credentials or trust host keys)`,
        )
      }
      if (service === undefined) return fail("MACHINE_UNKNOWN: memory database is unavailable")
      if (action === "list") {
        try {
          return ok(JSON.stringify({ machines: service.list() }))
        } catch (error) {
          return fail(errorText(error))
        }
      }
      const id = typeof args.id === "string" ? args.id.trim() : ""
      if (id === "") return fail(`id is required for action=${action} (machine id mach-... or exact name)`)
      try {
        if (action === "get") {
          return ok(JSON.stringify(service.view(id, { detail: true })))
        }
        if (action === "test") {
          return ok(JSON.stringify(await service.test(id, "agent:main")))
        }
        return ok(JSON.stringify(await service.probe(id)))
      } catch (error) {
        return fail(errorText(error))
      }
    },
  }
}

import type { ToolResult } from "../engine/durable.ts"
import { openMemoryDb } from "../memory/db.ts"
import {
  parseRememberArgs,
  readSharedMemoryEnv,
  recallSharedMemory,
  rememberSharedMemory,
  RECALL_TOOL_DESCRIPTION,
  RECALL_TOOL_PARAMETERS,
  RECALL_TOOL_NAME,
  REMEMBER_TOOL_DESCRIPTION,
  REMEMBER_TOOL_PARAMETERS,
  REMEMBER_TOOL_NAME,
} from "../memory/shared-memory.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"

interface ExtensionToolResult {
  content: Array<{ type: "text"; text: string }>
  details: { ok: boolean }
}

interface ExtensionTool {
  name: string
  label: string
  description: string
  parameters: unknown
  execute(toolCallId: string, params: unknown): Promise<ExtensionToolResult>
}

interface ExtensionHost {
  registerTool(tool: ExtensionTool): void
}

function asArgs(params: unknown): Record<string, unknown> {
  return typeof params === "object" && params !== null && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {}
}

function toolResult(result: ToolResult): ExtensionToolResult {
  return { content: [{ type: "text", text: result.output }], details: { ok: result.ok } }
}

export default function sharedMemoryExtension(api: ExtensionHost): void {
  const config = readSharedMemoryEnv(process.env)
  let db: MemoryDb | undefined
  let failed: string | undefined
  const open = (): { db?: MemoryDb; error?: string } => {
    if (db !== undefined) return { db }
    if (config.dbPath === undefined) return { error: "shared memory is unavailable: CTRL_MEMORY_DB is not set" }
    if (failed !== undefined) return { error: failed }
    try {
      db = openMemoryDb(config.dbPath)
      return { db }
    } catch (error) {
      failed = `shared memory is unavailable: ${error instanceof Error ? error.message : String(error)}`
      return { error: failed }
    }
  }
  api.registerTool({
    name: RECALL_TOOL_NAME,
    label: "Recall",
    description: RECALL_TOOL_DESCRIPTION,
    parameters: RECALL_TOOL_PARAMETERS,
    async execute(_toolCallId, params) {
      const opened = open()
      if (opened.db === undefined) return toolResult({ ok: true, output: opened.error ?? "recall is unavailable" })
      return toolResult(await recallSharedMemory(opened.db, asArgs(params)))
    },
  })
  api.registerTool({
    name: REMEMBER_TOOL_NAME,
    label: "Remember",
    description: REMEMBER_TOOL_DESCRIPTION,
    parameters: REMEMBER_TOOL_PARAMETERS,
    async execute(_toolCallId, params) {
      const opened = open()
      if (opened.db === undefined) return toolResult({ ok: false, output: "memory unavailable" })
      const parsed = parseRememberArgs(asArgs(params))
      if (!parsed.ok) return toolResult({ ok: false, output: parsed.output })
      try {
        const entry = rememberSharedMemory(opened.db, parsed.input, {
          ...(config.origin === undefined ? {} : { origin: config.origin }),
        })
        return toolResult({ ok: true, output: JSON.stringify(entry) })
      } catch (error) {
        return toolResult({ ok: false, output: `remember failed: ${error instanceof Error ? error.message : String(error)}` })
      }
    },
  })
}

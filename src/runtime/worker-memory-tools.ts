import { dirname, join } from "node:path"
import { createMemoryIndex, type MemoryIndex } from "../memory/index.ts"
import { openMemoryDb } from "../memory/db.ts"
import { RECALL_TOOL_DESCRIPTION, RECALL_TOOL_NAME, RECALL_TOOL_PARAMETERS } from "../memory/recall.ts"
import { createSearchContextTool } from "../memory/search-context-tool.ts"
import {
  parseRememberBatchArgs,
  recallSharedMemory,
  rememberManySharedMemory,
  rememberSharedMemory,
  REMEMBER_TOOL_DESCRIPTION,
  REMEMBER_TOOL_NAME,
  REMEMBER_TOOL_PARAMETERS,
} from "../memory/shared-memory.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"

export interface WorkerCustomToolResult {
  content: Array<{ type: "text"; text: string }>
  details: { ok: boolean }
}

export interface WorkerCustomToolDefinition {
  name: string
  label: string
  description: string
  parameters: unknown
  execute(toolCallId: string, params: unknown): Promise<WorkerCustomToolResult>
}

function customToolResult(ok: boolean, output: string): WorkerCustomToolResult {
  return { content: [{ type: "text", text: output }], details: { ok } }
}

function asArgs(params: unknown): Record<string, unknown> {
  return typeof params === "object" && params !== null && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {}
}

const searchIndexes = new Map<string, MemoryIndex>()

function sharedSearchIndex(dbPath: string): MemoryIndex {
  const existing = searchIndexes.get(dbPath)
  if (existing !== undefined) return existing
  const agentHome = dirname(dbPath)
  const index = createMemoryIndex({
    agentHome,
    dbPath,
    eventsFile: join(agentHome, "sessions", "main", "events.jsonl"),
  })
  searchIndexes.set(dbPath, index)
  return index
}

export function workerMemoryToolDefinitions(dbPath: string, origin: string): WorkerCustomToolDefinition[] {
  let db: MemoryDb | undefined
  let failed: string | undefined
  const open = (): { db?: MemoryDb; error?: string } => {
    if (db !== undefined) return { db }
    if (failed !== undefined) return { error: failed }
    try {
      db = openMemoryDb(dbPath)
      return { db }
    } catch (error) {
      failed = `shared memory is unavailable: ${error instanceof Error ? error.message : String(error)}`
      return { error: failed }
    }
  }
  return [
    {
      name: "search_context",
      label: "Search Context",
      description: createSearchContextTool({ index: sharedSearchIndex(dbPath) }).description,
      parameters: createSearchContextTool({ index: sharedSearchIndex(dbPath) }).parameters,
      async execute(_toolCallId, params) {
        const tool = createSearchContextTool({ index: sharedSearchIndex(dbPath) })
        const result = await tool.execute(asArgs(params), {
          cwd: dirname(dbPath),
          allowBash: false,
          timeoutMs: 60_000,
          maxOutputChars: 32_000,
          signal: new AbortController().signal,
        })
        return customToolResult(result.ok, result.output)
      },
    },
    {
      name: RECALL_TOOL_NAME,
      label: "Recall",
      description: RECALL_TOOL_DESCRIPTION,
      parameters: RECALL_TOOL_PARAMETERS,
      async execute(_toolCallId, params) {
        const opened = open()
        if (opened.db === undefined) return customToolResult(true, opened.error ?? "recall is unavailable")
        const result = await recallSharedMemory(opened.db, asArgs(params))
        return customToolResult(result.ok, result.output)
      },
    },
    {
      name: REMEMBER_TOOL_NAME,
      label: "Remember",
      description: REMEMBER_TOOL_DESCRIPTION,
      parameters: REMEMBER_TOOL_PARAMETERS,
      async execute(_toolCallId, params) {
        const opened = open()
        if (opened.db === undefined) return customToolResult(false, "memory unavailable")
        const parsed = parseRememberBatchArgs(asArgs(params))
        if (!parsed.ok) return customToolResult(false, parsed.output)
        try {
          if (parsed.single) {
            const entry = rememberSharedMemory(opened.db, parsed.inputs[0]!, { origin })
            return customToolResult(true, JSON.stringify(entry))
          }
          const entries = rememberManySharedMemory(opened.db, parsed.inputs, { origin })
          return customToolResult(true, JSON.stringify({ count: entries.length, entries }))
        } catch (error) {
          return customToolResult(false, `remember failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
    },
  ]
}

import { existsSync } from "node:fs"
import { openReadOnlyStore } from "../engine/log-store.ts"
import { engineDatabase } from "../engine/durable/paths.ts"
import { IUI_PROMPT_COMPONENT_KEYS } from "../shared/iui-prompt.ts"
import { CONTROL_PLANE_TOOL_NAMES } from "../tools/index.ts"
import { buildSystemPrompt, checkSystemPrompt } from "./system-prompt.ts"

export interface PromptInjectionSnapshot {
  ok: boolean
  available: boolean
  engineDatabase: string
  expectedInstructionsLength: number
  effectiveInstructionsLength: number
  instructionsDrift: boolean
  hasIntelligentUi: boolean
  missingComponents: string[]
  expectedTools: string[]
  effectiveTools: string[]
  missingTools: string[]
  staleTools: string[]
  lastSystemEntryId: number | null
  lastSystemAt: string | null
  problems: string[]
}

interface RawRecord {
  model?: unknown
}

interface RawMessage {
  role?: unknown
  toolsAdded?: unknown
  toolsRemoved?: unknown
  sections?: unknown
  timestamp?: unknown
}

interface SystemRow {
  id: unknown
  record: unknown
}

interface ReplayedSystem {
  instructions?: string
  tools: Set<string>
  lastEntryId: number | null
  lastAt: string | null
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value
  try {
    return JSON.parse(value) as unknown
  } catch {
    return undefined
  }
}

function toolNameOf(value: unknown): string | undefined {
  if (typeof value === "string") return value
  if (value === null || typeof value !== "object") return undefined
  const name = (value as { name?: unknown }).name
  return typeof name === "string" ? name : undefined
}

function messagesOf(record: unknown): RawMessage[] {
  if (record === null || typeof record !== "object") return []
  const model = (record as RawRecord).model
  if (!Array.isArray(model)) return []
  return model.filter((message): message is RawMessage => message !== null && typeof message === "object")
}

function unwrapInstructions(value: string): string {
  const prefix = "<instructions>\n"
  const suffix = "\n</instructions>"
  if (value.startsWith(prefix) && value.endsWith(suffix)) {
    return value.slice(prefix.length, value.length - suffix.length)
  }
  return value
}

function uniqueProblems(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function emptySnapshot(
  database: string,
  expectedLength: number,
  expectedTools: string[],
  problem: string,
): PromptInjectionSnapshot {
  return {
    ok: false,
    available: false,
    engineDatabase: database,
    expectedInstructionsLength: expectedLength,
    effectiveInstructionsLength: 0,
    instructionsDrift: true,
    hasIntelligentUi: false,
    missingComponents: [...IUI_PROMPT_COMPONENT_KEYS],
    expectedTools,
    effectiveTools: [],
    missingTools: [...expectedTools],
    staleTools: [],
    lastSystemEntryId: null,
    lastSystemAt: null,
    problems: [problem],
  }
}

function querySystemRows(database: string): { rows?: SystemRow[]; problem?: string } {
  if (!existsSync(database)) return { problem: "durable engine database not found" }
  const db = openReadOnlyStore(database, 100)
  if (db === undefined) return { problem: "durable engine database unreadable" }
  try {
    const rows = db
      .prepare("SELECT id, record FROM entries WHERE json_extract(record, '$.kind') = 'pi.system' ORDER BY id ASC")
      .all() as unknown as SystemRow[]
    return { rows }
  } catch (error) {
    return { problem: `durable engine database unreadable: ${error instanceof Error ? error.message : String(error)}` }
  } finally {
    try {
      db.close()
    } catch {}
  }
}

function replaySystem(rows: readonly SystemRow[]): ReplayedSystem {
  let instructions: string | undefined
  const tools = new Set<string>()
  let lastEntryId: number | null = null
  let lastAt: string | null = null
  for (const row of rows) {
    const record = parseJson(row.record)
    for (const message of messagesOf(record)) {
      if (message.role !== "system") continue
      lastEntryId = Number(row.id)
      if (typeof message.timestamp === "number" && Number.isFinite(message.timestamp)) {
        lastAt = new Date(message.timestamp).toISOString()
      }
      if (Array.isArray(message.toolsRemoved)) {
        for (const item of message.toolsRemoved) {
          const name = toolNameOf(item)
          if (name !== undefined) tools.delete(name)
        }
      }
      if (Array.isArray(message.toolsAdded)) {
        for (const item of message.toolsAdded) {
          const name = toolNameOf(item)
          if (name !== undefined) tools.add(name)
        }
      }
      if (message.sections !== null && typeof message.sections === "object") {
        const sections = message.sections as Record<string, unknown>
        if (Object.prototype.hasOwnProperty.call(sections, "instructions")) {
          const value = sections.instructions
          if (value === null) instructions = undefined
          else if (typeof value === "string") instructions = value
        }
      }
    }
  }
  return { ...(instructions === undefined ? {} : { instructions }), tools, lastEntryId, lastAt }
}

function missingComponentList(actualCheck: ReturnType<typeof checkSystemPrompt> | null): string[] {
  if (actualCheck === null) return [...IUI_PROMPT_COMPONENT_KEYS]
  const prefix = "missing UI component: "
  return actualCheck.problems.filter((problem) => problem.startsWith(prefix)).map((problem) => problem.slice(prefix.length))
}

export function readPromptInjection(agentHome: string, agentName: string, cwd: string): PromptInjectionSnapshot {
  const database = engineDatabase(agentHome)
  const expected = buildSystemPrompt({ name: agentName, cwd })
  const expectedTools = [...CONTROL_PLANE_TOOL_NAMES]
  const queried = querySystemRows(database)
  if (queried.problem !== undefined || queried.rows === undefined) {
    return emptySnapshot(database, expected.length, expectedTools, queried.problem ?? "durable engine database not found")
  }
  const replayed = replaySystem(queried.rows)
  const unwrapped = replayed.instructions === undefined ? undefined : unwrapInstructions(replayed.instructions)
  const actualCheck = unwrapped === undefined ? null : checkSystemPrompt(unwrapped)
  const missingComponents = missingComponentList(actualCheck)
  const effectiveTools = [...replayed.tools]
  const expectedSet = new Set(expectedTools)
  const effectiveSet = new Set(effectiveTools)
  const missingTools = expectedTools.filter((name) => !effectiveSet.has(name))
  const staleTools = effectiveTools.filter((name) => !expectedSet.has(name))
  const sourceCheck = checkSystemPrompt(expected)
  const actualProblems =
    actualCheck === null
      ? ["no effective instructions recorded"]
      : actualCheck.problems.filter((problem) => !problem.startsWith("tool inventory missing or stale"))
  const problems = uniqueProblems([
    ...sourceCheck.problems.map((problem) => `source prompt: ${problem}`),
    ...actualProblems.map((problem) => `effective prompt: ${problem}`),
    ...(unwrapped !== expected ? ["effective instructions differ from current buildSystemPrompt"] : []),
    ...missingTools.map((name) => `missing tool: ${name}`),
    ...staleTools.map((name) => `stale tool: ${name}`),
  ])
  return {
    ok: sourceCheck.ok && problems.length === 0,
    available: true,
    engineDatabase: database,
    expectedInstructionsLength: expected.length,
    effectiveInstructionsLength: replayed.instructions?.length ?? 0,
    instructionsDrift: unwrapped !== expected,
    hasIntelligentUi: unwrapped !== undefined && unwrapped.includes("intelligent-ui fence"),
    missingComponents,
    expectedTools,
    effectiveTools,
    missingTools,
    staleTools,
    lastSystemEntryId: replayed.lastEntryId,
    lastSystemAt: replayed.lastAt,
    problems,
  }
}

import { existsSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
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

export function readPromptInjection(agentHome: string, agentName: string, cwd: string): PromptInjectionSnapshot {
  const database = engineDatabase(agentHome)
  const expected = buildSystemPrompt({ name: agentName, cwd })
  const expectedTools = [...CONTROL_PLANE_TOOL_NAMES]
  const empty = {
    engineDatabase: database,
    expectedInstructionsLength: expected.length,
    expectedTools,
  }
  if (!existsSync(database)) {
    return {
      ...empty,
      ok: false,
      available: false,
      effectiveInstructionsLength: 0,
      instructionsDrift: true,
      hasIntelligentUi: false,
      missingComponents: [...IUI_PROMPT_COMPONENT_KEYS],
      effectiveTools: [],
      missingTools: [...expectedTools],
      staleTools: [],
      lastSystemEntryId: null,
      lastSystemAt: null,
      problems: ["durable engine database not found"],
    }
  }
  let rows: { id: unknown; record: unknown }[]
  try {
    const db = new DatabaseSync(database, { readOnly: true })
    try {
      rows = db
        .prepare("SELECT id, record FROM entries WHERE json_extract(record, '$.kind') = 'pi.system' ORDER BY id ASC")
        .all() as { id: unknown; record: unknown }[]
    } finally {
      db.close()
    }
  } catch (error) {
    return {
      ...empty,
      ok: false,
      available: false,
      effectiveInstructionsLength: 0,
      instructionsDrift: true,
      hasIntelligentUi: false,
      missingComponents: [...IUI_PROMPT_COMPONENT_KEYS],
      effectiveTools: [],
      missingTools: [...expectedTools],
      staleTools: [],
      lastSystemEntryId: null,
      lastSystemAt: null,
      problems: [`durable engine database unreadable: ${error instanceof Error ? error.message : String(error)}`],
    }
  }
  let effectiveInstructions: string | undefined
  const tools = new Set<string>()
  let lastSystemEntryId: number | null = null
  let lastSystemAt: string | null = null
  for (const row of rows) {
    const record = parseJson(row.record)
    for (const message of messagesOf(record)) {
      if (message.role !== "system") continue
      lastSystemEntryId = Number(row.id)
      if (typeof message.timestamp === "number" && Number.isFinite(message.timestamp)) {
        lastSystemAt = new Date(message.timestamp).toISOString()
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
          if (value === null) effectiveInstructions = undefined
          else if (typeof value === "string") effectiveInstructions = value
        }
      }
    }
  }
  const unwrapped = effectiveInstructions === undefined ? undefined : unwrapInstructions(effectiveInstructions)
  const instructionsDrift = unwrapped !== expected
  const hasIntelligentUi = unwrapped !== undefined && unwrapped.includes("intelligent-ui fence")
  const actualCheck = unwrapped === undefined ? null : checkSystemPrompt(unwrapped)
  const missingComponents =
    actualCheck === null
      ? [...IUI_PROMPT_COMPONENT_KEYS]
      : actualCheck.problems
          .filter((problem) => problem.startsWith("missing UI component: "))
          .map((problem) => problem.slice("missing UI component: ".length))
  const effectiveTools = [...tools]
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
    ...(instructionsDrift ? ["effective instructions differ from current buildSystemPrompt"] : []),
    ...missingTools.map((name) => `missing tool: ${name}`),
    ...staleTools.map((name) => `stale tool: ${name}`),
  ])
  return {
    ...empty,
    ok: sourceCheck.ok && problems.length === 0,
    available: true,
    effectiveInstructionsLength: effectiveInstructions?.length ?? 0,
    instructionsDrift,
    hasIntelligentUi,
    missingComponents,
    effectiveTools,
    missingTools,
    staleTools,
    lastSystemEntryId,
    lastSystemAt,
    problems,
  }
}

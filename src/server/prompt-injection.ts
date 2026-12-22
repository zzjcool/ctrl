import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { openReadOnlyStore } from "../engine/log-store.ts"
import { engineDatabase } from "../engine/durable/paths.ts"
import { IUI_PROMPT_COMPONENT_KEYS } from "../shared/iui-prompt.ts"
import { CONTROL_PLANE_TOOL_NAMES } from "../tools/index.ts"
import { SEARCH_CONTEXT_PROMPT_LEAD, TOOL_INVENTORY_LEAD, buildSystemPrompt, checkSystemPrompt } from "./system-prompt.ts"

export const PROMPT_SELF_CHECK_KEY = "prompt_self_check"

export interface PromptSegment {
  name: string
  length: number
  hash: string
}

export interface PromptSelfCheckRecord {
  at: string
  ok: boolean
  problems: string[]
  length: number
  hash: string
  segments: PromptSegment[]
}

export interface PromptInjectionSnapshot {
  ok: boolean
  available: boolean
  engineDatabase: string
  expectedInstructionsLength: number
  effectiveInstructionsLength: number
  expectedInstructionsHash: string
  effectiveInstructionsHash: string
  instructionsDrift: boolean
  hasIntelligentUi: boolean
  missingComponents: string[]
  expectedTools: string[]
  effectiveTools: string[]
  missingTools: string[]
  staleTools: string[]
  segments: PromptSegment[]
  lastSystemEntryId: number | null
  lastSystemAt: string | null
  problems: string[]
  lastSelfCheck?: PromptSelfCheckRecord | null
}

export function promptDigest(prompt: string): string {
  return createHash("sha256").update(prompt, "utf8").digest("hex")
}

const SEGMENT_STARTS: ReadonlyArray<readonly [string, string | undefined]> = [
  ["identity", undefined],
  ["tools", TOOL_INVENTORY_LEAD],
  ["focus-flow", "Read what the human sends as work to route"],
  ["search-context", SEARCH_CONTEXT_PROMPT_LEAD],
  ["limits", "Argument limits are strict"],
  ["ui", "Interactive UI in chat"],
]

function segmentBoundaries(prompt: string): number[] {
  const raw = SEGMENT_STARTS.map(([, marker], index) => {
    if (index === 0 || marker === undefined) return 0
    const at = prompt.indexOf(marker)
    return at < 0 ? -1 : at
  })
  const resolved = [...raw]
  let bound = prompt.length
  for (let index = resolved.length - 1; index > 0; index -= 1) {
    const value = resolved[index] ?? -1
    if (value >= 0 && value <= bound) bound = value
    resolved[index] = bound
  }
  resolved[0] = 0
  return resolved.map((value) => Math.max(0, Math.min(prompt.length, value)))
}

export function segmentManifest(prompt: string): PromptSegment[] {
  const boundaries = segmentBoundaries(prompt)
  return SEGMENT_STARTS.map(([name], index) => {
    const start = boundaries[index] ?? 0
    const end = boundaries[index + 1] ?? prompt.length
    const body = prompt.slice(start, end)
    return { name, length: body.length, hash: promptDigest(body) }
  })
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
  expected: string,
  expectedTools: string[],
  problem: string,
): PromptInjectionSnapshot {
  return {
    ok: false,
    available: false,
    engineDatabase: database,
    expectedInstructionsLength: expected.length,
    effectiveInstructionsLength: 0,
    expectedInstructionsHash: promptDigest(expected),
    effectiveInstructionsHash: promptDigest(""),
    instructionsDrift: true,
    hasIntelligentUi: false,
    missingComponents: [...IUI_PROMPT_COMPONENT_KEYS],
    expectedTools,
    effectiveTools: [],
    missingTools: [...expectedTools],
    staleTools: [],
    segments: segmentManifest(expected),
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
    return emptySnapshot(database, expected, expectedTools, queried.problem ?? "durable engine database not found")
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
    expectedInstructionsHash: promptDigest(expected),
    effectiveInstructionsHash: promptDigest(unwrapped ?? ""),
    instructionsDrift: unwrapped !== expected,
    hasIntelligentUi: unwrapped !== undefined && unwrapped.includes("intelligent-ui fence"),
    missingComponents,
    expectedTools,
    effectiveTools,
    missingTools,
    staleTools,
    segments: segmentManifest(expected),
    lastSystemEntryId: replayed.lastEntryId,
    lastSystemAt: replayed.lastAt,
    problems,
  }
}

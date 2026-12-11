import type { DatabaseSync } from "node:sqlite"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { LlmCompleteRequest, LlmResponse, LlmToolCall, ToolSpec } from "../../src/engine/types.ts"
import { createCompactionRunState, type CompactionRunState } from "../../src/memory/compaction-run-state.ts"
import { createCompactionTools } from "../../src/memory/compaction-tools.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { createMemoryIndex, type MemoryIndex } from "../../src/memory/index.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { rmTreeSync } from "../support/scratch.ts"
import type { AddMemoryInput } from "../../src/memory/memories.ts"

export interface Fixture {
  home: string
  db: DatabaseSync
}

export interface Seeded {
  ids: string[]
}

export interface ScriptedLlm {
  llm: { model: string; complete: (request: LlmCompleteRequest) => Promise<LlmResponse> }
  requests: LlmCompleteRequest[]
  calls: () => number
}

export interface ToolHarness {
  tools: ToolSpec[]
  state: CompactionRunState
  index: MemoryIndex
  close: () => void
}

const ZERO_USAGE = { promptTokens: 7, completionTokens: 5, totalTokens: 12 }

export function newFixture(prefix: string = "ctrl-compaction-"): Fixture {
  const home = mkdtempSync(path.join(tmpdir(), prefix))
  const db = openMemoryDb(memoryDbPath(home))
  return { home, db }
}

export function closeFixture(fixture: Fixture): void {
  fixture.db.close()
  rmTreeSync(fixture.home)
}

export function seedMemories(fixture: Fixture, inputs: AddMemoryInput[]): Seeded {
  const ids: string[] = []
  for (const input of inputs) ids.push(addMemory(fixture.db, input).memory.id)
  return { ids }
}

export function seedTexts(fixture: Fixture, texts: string[], kind: string = "fact"): Seeded {
  return seedMemories(
    fixture,
    texts.map((text) => ({ text, kind, ...(kind === "lesson" ? { importance: 0.6 } : {}) })),
  )
}

let callSeq = 0

export function call(name: string, args: Record<string, unknown>, callId?: string): LlmToolCall {
  callSeq += 1
  return { callId: callId ?? `c-${callSeq}`, name, args }
}

export function reply(text: string, calls: LlmToolCall[] = []): LlmResponse {
  return { text, toolCalls: calls, usage: ZERO_USAGE, finishReason: calls.length > 0 ? "tool_calls" : "stop" }
}

export function scriptedLlm(responses: LlmResponse[], fallback: LlmResponse = reply("done")): ScriptedLlm {
  const requests: LlmCompleteRequest[] = []
  let index = 0
  return {
    requests,
    calls: () => index,
    llm: {
      model: "fake-model",
      async complete(request) {
        requests.push(request)
        const next = responses[index] ?? fallback
        index += 1
        return next
      },
    },
  }
}

export function failingLlm(message: string = "the model went away"): ScriptedLlm {
  const requests: LlmCompleteRequest[] = []
  return {
    requests,
    calls: () => requests.length,
    llm: {
      model: "fake-model",
      async complete(request) {
        requests.push(request)
        throw new Error(message)
      },
    },
  }
}

export function toolHarness(fixture: Fixture, batch: string[], now?: () => Date, stagingId?: () => string): ToolHarness {
  const index = createMemoryIndex({
    agentHome: fixture.home,
    eventsFile: path.join(fixture.home, "events.jsonl"),
    warn: () => undefined,
  })
  const state = createCompactionRunState("run-test", batch)
  const tools = createCompactionTools({
    db: fixture.db,
    index,
    state,
    home: fixture.home,
    ...(now === undefined ? {} : { now }),
    ...(stagingId === undefined ? {} : { stagingId }),
  })
  return { tools, state, index, close: () => index.close() }
}

export function toolNamed(tools: ToolSpec[], name: string): ToolSpec {
  const found = tools.find((tool) => tool.name === name)
  if (found === undefined) throw new Error(`tool ${name} is missing`)
  return found
}

export async function runTool(
  harness: ToolHarness,
  name: string,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; output: string; ledger: { applied: Array<{ op: string; ids: string[]; createdId?: string }>; rejected: Array<{ op: string; ids: string[]; reason: string }> } }> {
  const tool = toolNamed(harness.tools, name)
  const result = await tool.execute(args, { cwd: "/w", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 })
  const empty = { applied: [], rejected: [] }
  return { ...result, ledger: name.startsWith("memory_") ? parseLedger(result.output) : empty }
}

function parseLedger(output: string): {
  applied: Array<{ op: string; ids: string[]; createdId?: string }>
  rejected: Array<{ op: string; ids: string[]; reason: string }>
} {
  if (!output.startsWith("{")) throw new Error(`a compaction tool answered with a non-ledger line: ${output}`)
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    throw new Error(`a compaction tool answered with a ledger that does not parse: ${output}`)
  }
  const ledger = parsed as { applied?: unknown; rejected?: unknown }
  if (!Array.isArray(ledger.applied) || !Array.isArray(ledger.rejected)) {
    throw new Error(`a compaction ledger must carry applied and rejected lists: ${output}`)
  }
  return parsed as never
}

export function stateOf(fixture: Fixture, id: string): string {
  const row = fixture.db.prepare("SELECT state FROM memories WHERE id = ?").get(id)
  return typeof row?.state === "string" ? row.state : "missing"
}

export function textOf(fixture: Fixture, id: string): string {
  const row = fixture.db.prepare("SELECT text FROM memories WHERE id = ?").get(id)
  return typeof row?.text === "string" ? row.text : ""
}

export function ftsHits(fixture: Fixture, term: string): number {
  const quoted = `"${term.replace(/"/g, '""')}"`
  const row = fixture.db
    .prepare("SELECT count(*) AS n FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid WHERE memories_fts MATCH ?")
    .get(quoted)
  return typeof row?.n === "number" ? row.n : Number(row?.n ?? 0)
}

export function activeCount(fixture: Fixture): number {
  const row = fixture.db.prepare("SELECT count(*) AS n FROM memories WHERE state IN ('raw', 'live')").get()
  return Number(row?.n ?? 0)
}

export function opsRows(fixture: Fixture): Array<Record<string, unknown>> {
  return fixture.db.prepare("SELECT * FROM memory_ops ORDER BY at ASC, rowid ASC").all() as Array<Record<string, unknown>>
}

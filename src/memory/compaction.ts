import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { createSession } from "../engine/log.ts"
import type { Session } from "../engine/log.ts"
import { runAgent } from "../engine/sdk-agent.ts"
import type { AgentRunResult } from "../engine/sdk-agent.ts"
import type { LlmClient, ToolSpec } from "../engine/types.ts"
import { errorMessage } from "./events.ts"
import { createCompactionTools } from "./compaction-tools.ts"
import { recordCompactionFailure } from "./compaction-backoff.ts"
import { createMemoryIndex, type MemoryIndex } from "./index.ts"
import {
  createCompactionRunState,
  startCompactionRound,
  type CompactionRunState,
  type RejectedCompactionOp,
} from "./compaction-run-state.ts"
import { pendingBatchIds } from "./compaction-guards.ts"
import { getMemory } from "./memories.ts"
import { asInteger } from "./values.ts"
import { recordUsage } from "./usage.ts"

export const COMPACTION_STOPS = ["batch-empty", "no-progress", "round-cap", "budget", "failed"] as const

export type CompactionStop = (typeof COMPACTION_STOPS)[number]

export const COMPACTION_DEFAULT_BATCH = 20
export const COMPACTION_MAX_BATCH = 100
export const COMPACTION_ROUND_CAP = 12
export const COMPACTION_TOKEN_BUDGET = 400_000
export const COMPACTION_MAX_STEPS = 8
export const COMPACTION_SESSION_PREFIX = "compaction-"
export const COMPACTION_USAGE_KIND = "compaction"
export const COMPACTION_EVENTS_FILE = join("sessions", "main", "events.jsonl")
export const COMPACTION_PENDING_PREVIEW = 40
export const COMPACTION_ROW_CHARS = 200

export const COMPACTION_CONTRACT = [
  "You are the compaction pass over your own memory library. Your only way to change memory is the memory_* tools;",
  "you cannot write files and you cannot talk to the user.",
  "",
  "memory_keep — the memory is right as written: raw becomes live and leaves the batch.",
  "memory_merge — several memories say the same thing: fold them into one row. Members become merged.",
  "memory_supersede — old memories are out of date: write one new row and point the olds at it.",
  "memory_retire — a memory should stop shaping future work. Lossy: evidence must name the memories it rests on.",
  "memory_edge — link two memories with refines, contradicts, supports, derives or related.",
  "memory_promote — something belongs in the profile or in AGENTS.md: it files a proposal for a human.",
  "",
  "The host checks every call and rejects what it cannot verify, and the rejection names what went wrong:",
  "- Ids must be real: either in the batch below or returned by recall this round. Invented ids are rejected.",
  "- A merged or superseding text must keep every number, every path and every command line its members hold.",
  "  Abstracting 'npm run typecheck fails after 3 retries in src/memory/db.ts' into 'tests are flaky' is rejected.",
  "- Retiring needs evidence. Pinned, high-importance, decision and keeper rows are protected: retiring one only",
  "  files a proposal a human must approve.",
  "",
  "Work through the batch until nothing is left to do, then stop calling tools and say what you changed.",
].join("\n")

export interface CompactionRunOptions {
  db: DatabaseSync
  llm: LlmClient
  home: string
  cwd?: string
  model?: string
  batchLimit?: number
  roundCap?: number
  tokenBudget?: number
  maxSteps?: number
  signal?: AbortSignal
  now?: () => Date
}

export interface CompactionRunSummary {
  runId: string
  batch: string[]
  pending: string[]
  rounds: number
  opsAccepted: number
  opsRejected: number
  hallucinated: number
  digested: number
  charsIn: number
  charsOut: number
  tokensIn: number
  tokensOut: number
  stopped: CompactionStop
  error?: string
  rejected: RejectedCompactionOp[]
  createdIds: string[]
}

interface RunContext {
  db: DatabaseSync
  llm: LlmClient
  state: CompactionRunState
  clock: () => Date
  runId: string
  charsIn: number
  rounds: number
  roundCap: number
  tokenBudget: number
  maxSteps: number
  tokensIn: number
  tokensOut: number
  stopped: CompactionStop
  error?: string
  sessionId?: string
  tools?: ToolSpec[]
  cwd?: string
  signal?: AbortSignal
}

export async function runCompaction(opts: CompactionRunOptions): Promise<CompactionRunSummary> {
  const clock = opts.now ?? (() => new Date())
  const startedAt = clock()
  const runId = newCompactionRunId(startedAt)
  const batch = selectMemoryBatch(opts.db, opts.batchLimit)
  insertCompactionRun(opts.db, { id: runId, startedAt, batch })
  const state = createCompactionRunState(runId, batch)
  const ctx: RunContext = {
    db: opts.db,
    llm: opts.llm,
    state,
    clock,
    runId,
    charsIn: batchChars(opts.db, batch),
    rounds: 0,
    roundCap: clampCount(opts.roundCap, COMPACTION_ROUND_CAP, 1),
    tokenBudget: clampCount(opts.tokenBudget, COMPACTION_TOKEN_BUDGET, 1),
    maxSteps: clampCount(opts.maxSteps, COMPACTION_MAX_STEPS, 1),
    tokensIn: 0,
    tokensOut: 0,
    stopped: "failed",
    ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
    ...(opts.signal === undefined ? {} : { signal: opts.signal }),
  }
  if (batch.length === 0) {
    ctx.stopped = "batch-empty"
    return finishRun(ctx)
  }
  const index = createMemoryIndex({ agentHome: opts.home, eventsFile: join(opts.home, COMPACTION_EVENTS_FILE) })
  try {
    ctx.tools = createCompactionTools({ db: opts.db, index, state, now: clock })
    const session = createSession({
      sessionId: `${COMPACTION_SESSION_PREFIX}${runId}`,
      home: opts.home,
      cwd: opts.cwd ?? process.cwd(),
      ...(opts.model === undefined ? {} : { model: opts.model }),
    })
    ctx.sessionId = session.sessionId
    await runRounds(ctx, session)
  } catch (error) {
    ctx.error = errorMessage(error)
    ctx.stopped = "failed"
    recordCompactionFailure(opts.db, clock())
  } finally {
    closeIndex(index)
  }
  return finishRun(ctx)
}

async function runRounds(ctx: RunContext, session: Session): Promise<void> {
  while (true) {
    const pending = pendingBatchIds(ctx.db, ctx.state.batch)
    if (pending.length === 0) return stopRun(ctx, "batch-empty")
    if (ctx.rounds >= ctx.roundCap) return stopRun(ctx, "round-cap")
    if (ctx.tokensIn + ctx.tokensOut >= ctx.tokenBudget) return stopRun(ctx, "budget")
    const feedback = [...ctx.state.rejected]
    startCompactionRound(ctx.state)
    const acceptedBefore = ctx.state.opsAccepted
    const result = await runRound(ctx, session, pending, feedback)
    if (result === undefined) return stopRun(ctx, "failed")
    const after = pendingBatchIds(ctx.db, ctx.state.batch).length
    ctx.state.digested += Math.max(0, pending.length - after)
    if (ctx.state.opsAccepted === acceptedBefore && after >= pending.length) return stopRun(ctx, "no-progress")
  }
}

async function runRound(
  ctx: RunContext,
  session: Session,
  pending: readonly string[],
  feedback: readonly RejectedCompactionOp[],
): Promise<AgentRunResult | undefined> {
  const startedAt = Date.now()
  let result: AgentRunResult
  try {
    result = await runAgent({
      sessionId: ctx.sessionId ?? ctx.runId,
      input: renderRoundInput(ctx.db, ctx.state, pending, ctx.rounds, feedback),
      llm: ctx.llm,
      tools: ctx.tools ?? [],
      session,
      systemPrompt: COMPACTION_CONTRACT,
      maxSteps: ctx.maxSteps,
      memory: undefined,
      promptTail: undefined,
      ...(ctx.cwd === undefined ? {} : { cwd: ctx.cwd }),
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
    })
  } catch (error) {
    ctx.error = errorMessage(error)
    recordCompactionFailure(ctx.db, ctx.clock())
    return undefined
  }
  ctx.rounds += 1
  ctx.tokensIn += Math.max(0, result.usage.promptTokens)
  ctx.tokensOut += Math.max(0, result.usage.completionTokens)
  recordUsage(ctx.db, {
    kind: COMPACTION_USAGE_KIND,
    model: ctx.llm.model,
    promptTokens: result.usage.promptTokens,
    completionTokens: result.usage.completionTokens,
    cachedTokens: result.usage.cacheReadTokens,
    ms: Date.now() - startedAt,
    ok: true,
  })
  return result
}

function renderRoundInput(
  db: DatabaseSync,
  state: CompactionRunState,
  pending: readonly string[],
  round: number,
  feedback: readonly RejectedCompactionOp[],
): string {
  const lines = [
    `round ${round + 1}: ${pending.length} unprocessed raw memories are left in this batch.`,
    `unprocessed raw (${COMPACTION_PENDING_PREVIEW} at most):`,
  ]
  const rows = listBatchRows(db, pending)
  if (rows.length === 0) lines.push("(none)")
  lines.push(...rows)
  if (pending.length > rows.length) lines.push(`…(${pending.length - rows.length} more, read them with recall)`)
  if (state.createdIds.length > 0) lines.push(`created this run: ${state.createdIds.join(", ")}`)
  if (feedback.length > 0) {
    lines.push("", "rejected last round — fix the reason and try again:")
    for (const entry of feedback) lines.push(`- ${entry.op} [${entry.ids.join(", ")}]: ${entry.reason}`)
  }
  return lines.join("\n")
}

function listBatchRows(db: DatabaseSync, pending: readonly string[]): string[] {
  const rows: string[] = []
  for (const id of pending.slice(0, COMPACTION_PENDING_PREVIEW)) {
    const row = getMemory(db, id)
    if (row === undefined) continue
    const text = row.text.replace(/\s+/gu, " ").trim()
    const clipped = Array.from(text).length > COMPACTION_ROW_CHARS
      ? `${Array.from(text).slice(0, COMPACTION_ROW_CHARS).join("")}…`
      : text
    rows.push(`[${row.id} ${row.kind} imp ${row.importance.toFixed(2)}] ${clipped}`)
  }
  return rows
}

function stopRun(ctx: RunContext, stop: CompactionStop): void {
  ctx.stopped = stop
}

function finishRun(ctx: RunContext): CompactionRunSummary {
  const pending = pendingBatchIds(ctx.db, ctx.state.batch)
  const charsOut = activeChars(ctx.db, [...ctx.state.batch, ...ctx.state.createdIds])
  const summary: CompactionRunSummary = {
    runId: ctx.runId,
    batch: [...ctx.state.batch],
    pending,
    rounds: ctx.rounds,
    opsAccepted: ctx.state.opsAccepted,
    opsRejected: ctx.state.opsRejected,
    hallucinated: ctx.state.hallucinated,
    digested: ctx.state.digested,
    charsIn: ctx.charsIn,
    charsOut,
    tokensIn: ctx.tokensIn,
    tokensOut: ctx.tokensOut,
    stopped: ctx.stopped,
    ...(ctx.error === undefined ? {} : { error: ctx.error }),
    rejected: [...ctx.state.rejected],
    createdIds: [...ctx.state.createdIds],
  }
  updateCompactionRun(ctx.db, summary, ctx.clock())
  return summary
}

function newCompactionRunId(now: Date): string {
  return `run-${Math.max(0, now.getTime()).toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function selectMemoryBatch(db: DatabaseSync, limit: unknown): string[] {
  const cap = clampCount(limit, COMPACTION_DEFAULT_BATCH, 1, COMPACTION_MAX_BATCH)
  const rows = db.prepare("SELECT id FROM memories WHERE state = 'raw' ORDER BY created_at ASC, id ASC LIMIT ?").all(cap)
  const ids: string[] = []
  for (const row of rows as Array<Record<string, unknown>>) {
    const id = row.id
    if (typeof id === "string" && id !== "") ids.push(id)
  }
  return ids
}

function insertCompactionRun(db: DatabaseSync, input: { id: string; startedAt: Date; batch: readonly string[] }): void {
  db.prepare(
    "INSERT INTO compaction_runs(id, started_at, ended_at, batch, rounds, ops_accepted, ops_rejected, digested, " +
      "chars_in, chars_out, tokens_in, tokens_out, stopped, error) " +
      "VALUES (?, ?, NULL, ?, 0, 0, 0, 0, 0, 0, 0, 0, ?, NULL)",
  ).run(input.id, input.startedAt.toISOString(), JSON.stringify(input.batch), "running")
}

function updateCompactionRun(db: DatabaseSync, summary: CompactionRunSummary, endedAt: Date): void {
  db.prepare(
    "UPDATE compaction_runs SET ended_at = ?, rounds = ?, ops_accepted = ?, ops_rejected = ?, digested = ?, " +
      "chars_in = ?, chars_out = ?, tokens_in = ?, tokens_out = ?, stopped = ?, error = ? WHERE id = ?",
  ).run(
    endedAt.toISOString(),
    summary.rounds,
    summary.opsAccepted,
    summary.opsRejected,
    summary.digested,
    summary.charsIn,
    summary.charsOut,
    summary.tokensIn,
    summary.tokensOut,
    summary.stopped,
    summary.error ?? null,
    summary.runId,
  )
}

function batchChars(db: DatabaseSync, batch: readonly string[]): number {
  let total = 0
  for (const id of batch) {
    const row = db.prepare("SELECT text FROM memories WHERE id = ?").get(id)
    const text = row === undefined ? undefined : (row as Record<string, unknown>).text
    if (typeof text === "string") total += Array.from(text).length
  }
  return total
}

function activeChars(db: DatabaseSync, ids: readonly string[]): number {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return 0
  const placeholders = unique.map(() => "?").join(", ")
  const rows = db
    .prepare(`SELECT text FROM memories WHERE state IN ('raw', 'live') AND id IN (${placeholders})`)
    .all(...unique)
  let total = 0
  for (const row of rows as Array<Record<string, unknown>>) {
    if (typeof row.text === "string") total += Array.from(row.text).length
  }
  return total
}

function clampCount(value: unknown, fallback: number, min: number, max: number = Number.MAX_SAFE_INTEGER): number {
  const parsed = asInteger(value)
  if (parsed === undefined) return fallback
  return Math.max(min, Math.min(parsed, max))
}

function closeIndex(index: MemoryIndex): void {
  try {
    index.close()
  } catch (error) {
    process.stderr.write(`ctrl: compaction index close failed: ${errorMessage(error)}\n`)
  }
}

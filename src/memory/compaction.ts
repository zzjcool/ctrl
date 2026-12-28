import { join } from "node:path"
import { createSession } from "../engine/log.ts"
import type { Session } from "../engine/log.ts"
import { runMinimalAgent } from "../engine/minimal.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse, ToolSpec } from "../engine/types.ts"
import { errorMessage, isRecord } from "./events.ts"
import { COMPACTION_PROPOSAL_TOOL_NAMES, createCompactionTools } from "./compaction-tools.ts"
import { clearCompactionFailure, recordCompactionFailure } from "./compaction-backoff.ts"
import { COMPACTION_CLAIM_STALE_MS } from "./compaction-claim.ts"
import { retireIdleMemories } from "./compaction-evict.ts"
import { pendingBatchIds } from "./compaction-guards.ts"
import { createMemoryIndex, type MemoryIndex } from "./index.ts"
import { PROFILE_MAX_BYTES, PROFILE_SHRINK_GUARD_MIN_BYTES } from "./profile.ts"
import { profileBudgetLine } from "./profile-promote.ts"
import {
  compactionCount,
  compactionRowLine,
  compactionSelectCap,
  nextRoundStop,
  renderCompactionRoundInput,
  roundProgress,
} from "./domain-dream.ts"
import {
  createCompactionRunState,
  startCompactionRound,
  type CompactionRunState,
  type RejectedCompactionOp,
} from "./compaction-run-state.ts"
import { getMemory } from "./memories.ts"
import { newPrefixedId } from "./values.ts"
import { llmProviderLabel, recordLlmRequest } from "./llm-requests.ts"
import { llmFailureMeta, recordUsage } from "./usage.ts"
import {
  insertCompactionRunRow,
  listActiveMemoryTextRows,
  listRawMemoryIdRows,
  markStaleCompactionRuns,
  pruneCompactionRunRows,
  updateCompactionRunRow,
  type MemoryDb,
} from "./store-compaction.ts"
import { readMemoryRow } from "./store-sqlite.ts"

export const COMPACTION_STOPS = ["batch-empty", "no-progress", "round-cap", "budget", "failed", "aborted"] as const

type CompactionStop = (typeof COMPACTION_STOPS)[number]

const COMPACTION_RUNNING = "running"

export { COMPACTION_DEFAULT_BATCH, COMPACTION_MAX_BATCH } from "./domain-dream.ts"

const COMPACTION_ROUND_CAP = 12
const COMPACTION_TOKEN_BUDGET = 400_000
export const COMPACTION_ROUND_MAX_STEPS = 40
const COMPACTION_REPEAT_CALL_LIMIT = 3
const COMPACTION_SESSION_PREFIX = "compaction-"
const COMPACTION_USAGE_KIND = "compaction"
const COMPACTION_EVENTS_FILE = join("sessions", "main", "events.jsonl")
const COMPACTION_PENDING_PREVIEW = 40
const COMPACTION_ROW_CHARS = 200
export const COMPACTION_STALE_ERROR = "stale run: the process that started it never finished it"
const COMPACTION_RUN_TIMEOUT_MS = 45 * 60_000
export const COMPACTION_RUN_HISTORY = 200
export const COMPACTION_TIMEOUT_ERROR = "compaction timed out"

export const COMPACTION_CONTRACT = [
  "You are the compaction pass over your own memory library. Your only way to change memory is the memory_* tools;",
  "you cannot write files and you cannot talk to the user.",
  "",
  "The user message lists this round's batch: each unprocessed raw line is an item to handle and its id is in scope.",
  "Use those ids directly with memory_keep, memory_merge, memory_supersede, memory_retire, memory_edge or memory_promote.",
  "Do not call recall(mode=ls) to find or list the batch; recall and search_context are only for extra context when needed.",
  "",
  "memory_keep — the memory is right as written: raw becomes live and leaves the batch.",
  "memory_merge — several memories say the same thing: fold them into one row. Members become merged.",
  "memory_supersede — old memories are out of date: write one new row and point the olds at it.",
  "memory_retire — a memory should stop shaping future work. Lossy: evidence must name the memories it rests on.",
  "memory_edge — link two memories with refines, contradicts, supports, derives or related.",
  "memory_promote — something belongs in the profile or in AGENTS.md. target=profile writes profile.md straight away;",
  "  target=agents_md writes directly into AGENTS.md under its section heading, the receipt carries the diff and",
  "  rollback restores the file.",
  "",
  "The host checks every call and rejects what it cannot verify, and the rejection names what went wrong:",
  "- Ids must be real: either in the batch below or returned by recall this round (recall mode is optional: ids→read, pattern/patterns→grep, none→ls). Invented ids are rejected.",
  "- A merged text must keep every number, every path and every command line its members hold.",
  "  Abstracting 'npm run typecheck fails after 3 retries in src/memory/db.ts' into 'tests are flaky' is rejected.",
  "- A superseding text replaces the olds, so it may carry different numbers and paths; evidence must still name them.",
  `- The profile is capped at ${PROFILE_MAX_BYTES} bytes, and the prompt tail injects at most ${PROFILE_MAX_BYTES} bytes of it:`,
  "  an append that would grow an over-budget profile is rejected, while a shrinking replace may cut as deep as it likes",
  `  as long as it sheds at least ${PROFILE_SHRINK_GUARD_MIN_BYTES} bytes (or 1% of the file) in one go.`,
  "- Retiring needs evidence. Pinned, high-importance and keeper rows can be retired too: the row stays as a",
  "  tombstone, its protection reason is recorded in the retire reason, and rollback restores it.",
  "  Decisions are never retired.",
  "",
  "Work through the batch until nothing is left to do, then stop calling tools and say what you changed.",
].join("\n")

export const COMPACTION_BATCH_HINT =
  "Use these ids directly with the memory_* tools; do not call recall just to list this batch."

interface CompactionRunOptions {
  db: MemoryDb
  llm: LlmClient
  home: string
  cwd?: string
  model?: string
  batchLimit?: number
  roundCap?: number
  tokenBudget?: number
  maxStepsPerRound?: number
  timeoutMs?: number
  evictionBaseDays?: number
  signal?: AbortSignal
  now?: () => Date
}

export interface CompactionRunSummary {
  runId: string
  batch: string[]
  pendingAtStart: number
  pending: string[]
  rounds: number
  opsAccepted: number
  opsRejected: number
  hallucinated: number
  digested: number
  retired: string[]
  charsIn: number
  charsOut: number
  tokensIn: number
  tokensOut: number
  stopped: CompactionStop
  error?: string
  rejected: RejectedCompactionOp[]
  createdIds: string[]
}

interface RoundUsage {
  promptTokens: number
  completionTokens: number
  cachedTokens: number
}

interface RunContext {
  db: MemoryDb
  llm: LlmClient
  home: string
  state: CompactionRunState
  clock: () => Date
  runId: string
  charsIn: number
  rounds: number
  roundCap: number
  tokenBudget: number
  maxStepsPerRound: number
  tokensIn: number
  tokensOut: number
  stopped: CompactionStop
  error?: string
  sessionId?: string
  tools?: ToolSpec[]
  cwd?: string
  evictionBaseDays?: number
  retired: string[]
  signal: AbortSignal
  timeout: AbortSignal
  callerSignal?: AbortSignal
}

export async function runCompaction(opts: CompactionRunOptions): Promise<CompactionRunSummary> {
  const clock = opts.now ?? (() => new Date())
  const startedAt = clock()
  const timeout = AbortSignal.timeout(compactionCount(opts.timeoutMs, COMPACTION_RUN_TIMEOUT_MS, 1))
  const signal = opts.signal === undefined ? timeout : AbortSignal.any([opts.signal, timeout])
  pruneCompactionRuns(opts.db)
  recoverStaleCompactionRuns(opts.db, startedAt)
  const runId = newPrefixedId("run", startedAt)
  const batch = selectMemoryBatch(opts.db, opts.batchLimit)
  insertCompactionRun(opts.db, { id: runId, startedAt, batch })
  const state = createCompactionRunState(runId, batch)
  const ctx: RunContext = {
    db: opts.db,
    llm: opts.llm,
    home: opts.home,
    state,
    clock,
    runId,
    charsIn: batchChars(opts.db, batch),
    rounds: 0,
    roundCap: compactionCount(opts.roundCap, COMPACTION_ROUND_CAP, 1),
    tokenBudget: compactionCount(opts.tokenBudget, COMPACTION_TOKEN_BUDGET, 1),
    maxStepsPerRound: compactionCount(opts.maxStepsPerRound, COMPACTION_ROUND_MAX_STEPS, 1),
    tokensIn: 0,
    tokensOut: 0,
    stopped: "failed",
    retired: [],
    signal,
    timeout,
    ...(opts.signal === undefined ? {} : { callerSignal: opts.signal }),
    ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
    ...(opts.evictionBaseDays === undefined ? {} : { evictionBaseDays: opts.evictionBaseDays }),
  }
  if (batch.length === 0) {
    ctx.stopped = "batch-empty"
  } else {
    const index = createMemoryIndex({ agentHome: opts.home, eventsFile: join(opts.home, COMPACTION_EVENTS_FILE) })
    try {
      ctx.tools = createCompactionTools({ db: opts.db, index, state, home: opts.home, now: clock })
      const session = createSession({
        sessionId: `${COMPACTION_SESSION_PREFIX}${runId}`,
        home: opts.home,
        cwd: opts.cwd ?? process.cwd(),
        ...(opts.model === undefined ? {} : { model: opts.model }),
      })
      ctx.sessionId = session.sessionId
      await runRounds(ctx, session)
    } catch (error) {
      failRun(ctx, errorMessage(error))
    } finally {
      closeIndex(index)
    }
  }
  ctx.retired = evictIdle(ctx)
  return finishRun(ctx)
}

function evictIdle(ctx: RunContext): string[] {
  if (ctx.stopped === "aborted") return []
  try {
    const result = retireIdleMemories(ctx.db, {
      now: ctx.clock(),
      runId: ctx.runId,
      ...(ctx.evictionBaseDays === undefined ? {} : { baseDays: ctx.evictionBaseDays }),
    })
    return [...result.retired]
  } catch (error) {
    process.stderr.write(`ctrl: memory eviction failed: ${errorMessage(error)}\n`)
    return []
  }
}

async function runRounds(ctx: RunContext, session: Session): Promise<void> {
  while (true) {
    const pending = pendingBatchIds(ctx.db, ctx.state.batch)
    const stop = nextRoundStop({
      pending: pending.length,
      rounds: ctx.rounds,
      roundCap: ctx.roundCap,
      tokensIn: ctx.tokensIn,
      tokensOut: ctx.tokensOut,
      tokenBudget: ctx.tokenBudget,
    })
    if (stop !== undefined) return stopRun(ctx, stop)
    const feedback = [...ctx.state.rejected]
    const omitted = ctx.state.rejectedOmitted
    startCompactionRound(ctx.state)
    const acceptedBefore = ctx.state.opsAccepted
    const result = await runRound(ctx, session, pending, feedback, omitted)
    if (result === "failed") return
    const after = pendingBatchIds(ctx.db, ctx.state.batch).length
    const outcome = roundProgress({
      acceptedBefore,
      acceptedAfter: ctx.state.opsAccepted,
      pendingBefore: pending.length,
      pendingAfter: after,
    })
    ctx.state.digested += outcome.digested
    if (result === "budget") return stopRun(ctx, "budget")
    if (outcome.noProgress) return stopRun(ctx, "no-progress")
  }
}

async function runRound(
  ctx: RunContext,
  session: Session,
  pending: readonly string[],
  feedback: readonly RejectedCompactionOp[],
  omitted: number,
): Promise<"done" | "budget" | "failed"> {
  const startedAt = Date.now()
  const meter: RoundUsage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0 }
  ctx.rounds += 1
  let failure: string | undefined
  let budgetHit = false
  try {
    await runMinimalAgent({
      sessionId: ctx.sessionId ?? ctx.runId,
      input: renderRoundInput(ctx, pending, ctx.rounds, feedback, omitted),
      llm: meteredLlm(ctx, meter),
      tools: ctx.tools ?? [],
      session,
      systemPrompt: COMPACTION_CONTRACT,
      memory: undefined,
      promptTail: undefined,
      signal: ctx.signal,
      maxSteps: ctx.maxStepsPerRound,
      repeatCallLimit: COMPACTION_REPEAT_CALL_LIMIT,
      isWriteTool: isCompactionWriteTool,
      replayThinking: false,
      shouldStop: (usage) => {
        const spent =
          ctx.tokensIn + ctx.tokensOut + useCount(usage.promptTokens) + useCount(usage.completionTokens)
        if (spent < ctx.tokenBudget) return false
        budgetHit = true
        return true
      },
      ...(ctx.cwd === undefined ? {} : { cwd: ctx.cwd }),
    })
  } catch (error) {
    failure = errorMessage(error)
  } finally {
    recordUsage(ctx.db, {
      kind: COMPACTION_USAGE_KIND,
      model: ctx.llm.model,
      promptTokens: meter.promptTokens,
      completionTokens: meter.completionTokens,
      cachedTokens: meter.cachedTokens,
      ms: Date.now() - startedAt,
      ok: failure === undefined,
    })
    ctx.tokensIn += Math.max(0, meter.promptTokens)
    ctx.tokensOut += Math.max(0, meter.completionTokens)
  }
  if (failure === undefined) return budgetHit ? "budget" : "done"
  failRun(ctx, failure)
  return "failed"
}

function isCompactionWriteTool(name: string): boolean {
  return COMPACTION_PROPOSAL_TOOL_NAMES.includes(name)
}

function meteredLlm(ctx: RunContext, meter: RoundUsage): LlmClient {
  return {
    model: ctx.llm.model,
    async complete(request: LlmCompleteRequest): Promise<LlmResponse> {
      const startedAt = Date.now()
      try {
        const response = await ctx.llm.complete(request)
        addRoundUsage(meter, response)
        writeCompactionLlmRequest(ctx, response, Date.now() - startedAt, undefined)
        return response
      } catch (error) {
        writeCompactionLlmRequest(ctx, undefined, Date.now() - startedAt, error)
        throw error
      }
    },
  }
}

function addRoundUsage(meter: RoundUsage, response: LlmResponse): void {
  meter.promptTokens += useCount(response.usage?.promptTokens)
  meter.completionTokens += useCount(response.usage?.completionTokens)
  meter.cachedTokens += useCount(response.usage?.cacheReadTokens)
}

function writeCompactionLlmRequest(
  ctx: RunContext,
  response: LlmResponse | undefined,
  durationMs: number,
  error: unknown,
): void {
  const ok = response !== undefined
  const usage = response === undefined ? undefined : usageRecordOf(response.usage)
  const inputTokens = useCount(usage?.promptTokens)
  const outputTokens = useCount(usage?.completionTokens)
  const meta = ok ? undefined : llmFailureMeta(error)
  recordLlmRequest(ctx.db, {
    kind: COMPACTION_USAGE_KIND,
    agentKind: "compaction",
    focusId: null,
    jobId: `compaction:${ctx.runId}`,
    model: ctx.llm.model,
    provider: llmProviderLabel(),
    inputTokens,
    outputTokens,
    cachedTokens: useCount(usage?.cacheReadTokens),
    thoughtTokens: useCount(usage?.thoughtTokens) || useCount(usage?.reasoningTokens) || useCount(usage?.reasoning),
    totalTokens: inputTokens + outputTokens,
    durationMs,
    ttftMs: null,
    ok,
    error: ok ? null : errorMessage(error),
    httpStatus: ok ? 200 : meta?.httpStatus ?? null,
    retries: ok ? 0 : meta?.retries ?? 0,
  })
}

function usageRecordOf(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

function useCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
}

function failRun(ctx: RunContext, message: string): void {
  ctx.error = message
  if (ctx.callerSignal?.aborted === true) {
    ctx.stopped = "aborted"
    ctx.error = `compaction aborted by the caller: ${message}`
    return
  }
  if (ctx.timeout.aborted) {
    ctx.stopped = "failed"
    ctx.error = `${COMPACTION_TIMEOUT_ERROR}: ${message}`
    recordCompactionFailure(ctx.db, ctx.clock())
    return
  }
  ctx.stopped = "failed"
  recordCompactionFailure(ctx.db, ctx.clock())
}

function renderRoundInput(
  ctx: RunContext,
  pending: readonly string[],
  round: number,
  feedback: readonly RejectedCompactionOp[],
  omitted: number,
): string {
  return renderCompactionRoundInput({
    round,
    pending: pending.length,
    budgetLine: profileBudgetLine(ctx.home),
    hint: COMPACTION_BATCH_HINT,
    previewLimit: COMPACTION_PENDING_PREVIEW,
    rows: listBatchRows(ctx.db, pending),
    createdIds: ctx.state.createdIds,
    feedback,
    omitted,
  })
}

function listBatchRows(db: MemoryDb, pending: readonly string[]): string[] {
  const rows: string[] = []
  for (const id of pending.slice(0, COMPACTION_PENDING_PREVIEW)) {
    const row = getMemory(db, id)
    if (row === undefined) continue
    rows.push(compactionRowLine(row, COMPACTION_ROW_CHARS))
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
    pendingAtStart: ctx.state.batch.length,
    pending,
    rounds: ctx.rounds,
    opsAccepted: ctx.state.opsAccepted,
    opsRejected: ctx.state.opsRejected,
    hallucinated: ctx.state.hallucinated,
    digested: ctx.state.digested,
    retired: [...ctx.retired],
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
  if (ctx.state.opsAccepted > 0 || ctx.state.digested > 0) clearCompactionFailure(ctx.db)
  return summary
}

export function recoverStaleCompactionRuns(
  db: MemoryDb,
  now: Date = new Date(),
  staleMs: number = COMPACTION_CLAIM_STALE_MS,
): number {
  const cutoff = new Date(now.getTime() - Math.max(0, staleMs)).toISOString()
  const recovered = markStaleCompactionRuns(db, {
    now: now.toISOString(),
    error: COMPACTION_STALE_ERROR,
    running: COMPACTION_RUNNING,
    cutoff,
  })
  for (let index = 0; index < recovered; index += 1) recordCompactionFailure(db, now)
  return recovered
}

function pruneCompactionRuns(db: MemoryDb, keep: number = COMPACTION_RUN_HISTORY): void {
  pruneCompactionRunRows(db, keep)
}

function selectMemoryBatch(db: MemoryDb, limit: unknown): string[] {
  const cap = compactionSelectCap(limit)
  const rows = listRawMemoryIdRows(db, [], cap)
  const ids: string[] = []
  for (const row of rows as Array<Record<string, unknown>>) {
    const id = row.id
    if (typeof id === "string" && id !== "") ids.push(id)
  }
  return ids
}

function insertCompactionRun(db: MemoryDb, input: { id: string; startedAt: Date; batch: readonly string[] }): void {
  insertCompactionRunRow(db, {
    id: input.id,
    startedAt: input.startedAt.toISOString(),
    batch: JSON.stringify(input.batch),
    pendingAtStart: input.batch.length,
    running: COMPACTION_RUNNING,
  })
}

function updateCompactionRun(db: MemoryDb, summary: CompactionRunSummary, endedAt: Date): void {
  updateCompactionRunRow(db, {
    id: summary.runId,
    endedAt: endedAt.toISOString(),
    rounds: summary.rounds,
    opsAccepted: summary.opsAccepted,
    opsRejected: summary.opsRejected,
    digested: summary.digested,
    hallucinated: summary.hallucinated,
    charsIn: summary.charsIn,
    charsOut: summary.charsOut,
    tokensIn: summary.tokensIn,
    tokensOut: summary.tokensOut,
    pendingAtStart: summary.pendingAtStart,
    stopped: summary.stopped,
    error: summary.error ?? null,
  })
}

function batchChars(db: MemoryDb, batch: readonly string[]): number {
  let total = 0
  for (const id of batch) {
    const row = readMemoryRow(db, id)
    const text = row === undefined ? undefined : (row as Record<string, unknown>).text
    if (typeof text === "string") total += Array.from(text).length
  }
  return total
}

function activeChars(db: MemoryDb, ids: readonly string[]): number {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return 0
  const rows = listActiveMemoryTextRows(db, unique)
  let total = 0
  for (const row of rows as Array<Record<string, unknown>>) {
    if (typeof row.text === "string") total += Array.from(row.text).length
  }
  return total
}

function closeIndex(index: MemoryIndex): void {
  try {
    index.close()
  } catch (error) {
    process.stderr.write(`ctrl: compaction index close failed: ${errorMessage(error)}\n`)
  }
}

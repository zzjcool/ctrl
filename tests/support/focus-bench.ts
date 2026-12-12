import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { LOG_FILENAME, META_FILENAME, jobsDir } from "../../src/jobs/store.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { schedulerBudgetState } from "../../src/kernel/schedule/budget.ts"
import type { BlockedRef, FocusItem } from "../../src/kernel/focus/types.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { listFocusRevisions, listSchedulableFocus, resolveRef, upsertFocusStrict } from "../../src/memory/focus.ts"
import type { FocusRevision, UpsertFocusInput } from "../../src/memory/focus.ts"
import { createScheduler } from "../../src/server/scheduler.ts"
import type { Scheduler, SchedulerDeps } from "../../src/server/scheduler.ts"
import type { FocusAdvanceDeps, FocusAdvanceNotice } from "../../src/server/focus-advance.ts"
import { schedulerRevisionBindings, settleJobFocus } from "../../src/server/focus-settle.ts"
import { rmTreeSync } from "./scratch.ts"

export const FOCUS_BENCH_START = Date.parse("2026-12-01T09:00:00.000Z")

export interface FocusBenchDispatch {
  focusId: string
  jobId: string
  task: string
}

export interface FocusBenchAttention {
  focusId: string
  kind: string
  summary: string
}

export interface FocusBenchSettleOptions {
  state?: JobView["state"]
  code?: number | null
  jobId?: string
}

export interface FocusBenchOptions {
  dispatch?: (focusId: string, task: string, jobId: string) => string | Promise<string>
}

export interface FocusBench {
  db: DatabaseSync
  home: string
  notices: FocusAdvanceNotice[]
  attentions: FocusBenchAttention[]
  dispatches: FocusBenchDispatch[]
  logs: string[]
  advance: FocusAdvanceDeps
  scheduler: Scheduler
  seed(input: UpsertFocusInput): FocusItem
  settle(focusId: string, log: string, opts?: FocusBenchSettleOptions): FocusItem | undefined
  tick(): boolean
  revisions(focusId: string): FocusRevision[]
  close(): void
}

let tick = 0

export function focusBenchJobId(): string {
  tick += 1
  const stamp = new Date(FOCUS_BENCH_START + tick * 1_000)
    .toISOString()
    .replace(/[-:]/gu, "")
    .replace(/\.\d{3}Z$/u, "Z")
  return `${stamp}-job${String(tick).padStart(3, "0")}`
}

export function focusBenchJson(payload: unknown): string {
  return `干活\nFOCUS_OUTCOME_JSON: ${JSON.stringify(payload)}\n`
}

export function writeFocusBenchJob(
  home: string,
  id: string,
  focusId: string,
  log: string,
  opts: FocusBenchSettleOptions = {},
): JobView {
  mkdirSync(jobsDir(home), { recursive: true })
  const dir = path.join(jobsDir(home), id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, LOG_FILENAME), log)
  const state = opts.state ?? "exited"
  const code = opts.code === undefined ? (state === "exited" ? 0 : 1) : opts.code
  const stamp = new Date(FOCUS_BENCH_START + tick * 1_000).toISOString()
  writeFileSync(
    path.join(dir, META_FILENAME),
    JSON.stringify({
      id,
      task: `自动派单：focus ${focusId}`,
      cwd: "/tmp",
      model: "fake-model",
      thinking: "max",
      pid: 1,
      focusId,
      startedAt: new Date(FOCUS_BENCH_START).toISOString(),
      exitedAt: stamp,
      code,
      ...(state === "killed" ? { signal: "SIGTERM" } : {}),
    }),
  )
  return {
    id,
    task: `自动派单：focus ${focusId}`,
    cwd: "/tmp",
    model: "fake-model",
    thinking: "max",
    startedAt: new Date(FOCUS_BENCH_START).toISOString(),
    pid: 1,
    state,
    elapsedMs: 1_000,
    code,
    focusId,
  }
}

interface BenchState {
  home: string
  db: DatabaseSync
  notices: FocusAdvanceNotice[]
  attentions: FocusBenchAttention[]
  dispatches: FocusBenchDispatch[]
  logs: string[]
  attempts: Map<string, number>
  failures: Map<string, number>
}

function benchState(home: string, db: DatabaseSync): BenchState {
  return {
    home,
    db,
    notices: [],
    attentions: [],
    dispatches: [],
    logs: [],
    attempts: new Map(),
    failures: new Map(),
  }
}

function benchScheduler(state: BenchState, opts: FocusBenchOptions): SchedulerDeps {
  return {
    now: () => FOCUS_BENCH_START + tick * 60_000,
    listFocus: () => listSchedulableFocus(state.db),
    resolveRef: (ref: BlockedRef) => resolveRef({ db: state.db, agentHome: state.home }, ref),
    budget: () => schedulerBudgetState(0, 0, 0),
    dispatch: (focusId, task) => {
      const jobId = focusBenchJobId()
      state.dispatches.push({ focusId, jobId, task })
      return opts.dispatch === undefined ? jobId : opts.dispatch(focusId, task, jobId)
    },
    slots: () => ({ running: 0, max: 3 }),
    noteAttention: (input) => {
      state.attentions.push({ focusId: input.focusId, kind: input.kind, summary: input.summary })
    },
    clearAttention: () => {},
    log: (line) => {
      state.logs.push(line)
    },
    readAttempts: (focusId) => state.attempts.get(focusId) ?? 0,
    writeAttempts: (focusId, _day, n) => {
      state.attempts.set(focusId, n)
    },
    markExhausted: () => {},
    clearExhausted: () => {},
    readFailures: (focusId) => state.failures.get(focusId) ?? 0,
    writeFailures: (focusId, _day, n) => {
      state.failures.set(focusId, n)
    },
    readDispatches: () => 0,
    writeDispatches: () => {},
    ...schedulerRevisionBindings({ handle: () => state.db }),
  }
}

function benchAdvance(state: BenchState): FocusAdvanceDeps {
  return {
    now: () => new Date(FOCUS_BENCH_START + tick * 60_000),
    notice: (notice) => {
      state.notices.push(notice)
    },
    notifyScheduler: () => {},
    limits: () => ({ maxRelaysPerFocus: 8, maxSplitFanOut: 6, maxGoalChildren: 12 }),
  }
}

export function createFocusBench(items: UpsertFocusInput[] = [], opts: FocusBenchOptions = {}): FocusBench {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-focus-bench-"))
  const db = openMemoryDb(":memory:")
  for (const item of items) upsertFocusStrict(db, item)
  const state = benchState(home, db)
  const scheduler = createScheduler(benchScheduler(state, opts), { debounceMs: 0, tickMs: 0, cooldownMs: 0, maxAttemptsPerDay: 0 })
  const advance = benchAdvance(state)
  return {
    db,
    home,
    notices: state.notices,
    attentions: state.attentions,
    dispatches: state.dispatches,
    logs: state.logs,
    advance,
    scheduler,
    seed(input) {
      return upsertFocusStrict(db, input)
    },
    settle(focusId, log, opts = {}) {
      const id = opts.jobId ?? focusBenchJobId()
      const job = writeFocusBenchJob(home, id, focusId, log, opts)
      const settled = settleJobFocus({ db, agentHome: home, job, advance })
      state.attempts.clear()
      return settled
    },
    tick() {
      return scheduler.tick()
    },
    revisions(focusId) {
      return listFocusRevisions(db, focusId)
    },
    close() {
      scheduler.stop()
      db.close()
      rmTreeSync(home)
    },
  }
}

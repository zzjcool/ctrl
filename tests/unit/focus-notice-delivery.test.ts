import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import type { FocusNoticeData } from "../../src/kernel/events/notice.ts"
import { readRecords } from "../../src/engine/durable.ts"
import { createSession, isSessionEvent } from "../../src/engine/log.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { transitionFocus, upsertFocus } from "../../src/memory/focus.ts"
import { logPath } from "../../src/server/agents.ts"
import { createWaker, attentionNotice } from "../../src/server/wake.ts"
import { pendingWakeNotice } from "../../src/server/focus-notice.ts"
import { jobPaths, readJobMeta, writeJobMeta } from "../../src/jobs/store.ts"
import type { JobView } from "../../src/jobs/store.ts"
import type { AppContext } from "../../src/server/route-shared.ts"
import { rmTreeSync } from "../support/scratch.ts"

interface Bench {
  home: string
  db: DatabaseSync
  published: Array<{ topic: string; data: unknown }>
  turns: { started: number }
  ctx: AppContext
}

function bench(): Bench {
  const home = mkdtempSync(join(tmpdir(), "ctrl-notice-delivery-"))
  createSession({ sessionId: "main", home, cwd: home, model: "fake-model" })
  const db = openMemoryDb(":memory:")
  const published: Array<{ topic: string; data: unknown }> = []
  const turns = { started: 0 }
  const ctx = {
    agentHome: home,
    memory: { handle: () => db },
    eventBus: {
      publish: (topic: string, data: unknown) => {
        published.push({ topic, data })
      },
    },
    turns: {
      start: () => {
        turns.started += 1
        throw new Error("no background path may start a main-conversation turn")
      },
      isRunning: () => false,
    },
  } as unknown as AppContext
  return { home, db, published, turns, ctx }
}

function finishedJob(bench: Bench, focusId: string | undefined, overrides: Partial<JobView> = {}): JobView {
  const id = `20261201T0000${String(Math.floor(Math.random() * 89) + 10).padStart(2, "0")}Z-ab12cd`
  writeJobMeta(bench.home, {
    id,
    task: "把 cards 投影补上",
    cwd: bench.home,
    model: "fake-model",
    thinking: "max",
    startedAt: "2026-12-01T00:00:00.000Z",
    exitedAt: "2026-12-01T00:00:09.000Z",
    code: 0,
    pid: 1,
    ...(focusId === undefined ? {} : { focusId }),
  })
  return {
    id,
    task: "把 cards 投影补上",
    cwd: bench.home,
    model: "fake-model",
    thinking: "max",
    startedAt: "2026-12-01T00:00:00.000Z",
    pid: 1,
    state: "exited",
    elapsedMs: 9_000,
    code: 0,
    ...(focusId === undefined ? {} : { focusId }),
    ...overrides,
  }
}

function notices(home: string): FocusNoticeData[] {
  const written: FocusNoticeData[] = []
  for (const record of readRecords<unknown>(logPath(home))) {
    if (!isSessionEvent(record)) continue
    if (record.type !== "focus_notice") continue
    written.push(record.data)
  }
  return written
}

function openFocus(bench: Bench, id: string, state: "open" | "review" | "blocked", extra: Record<string, unknown> = {}): void {
  upsertFocus(bench.db, { id, text: "把 cards 投影补上", title: "cards 投影", state: "open", source: "agent" })
  if (state === "open") return
  transitionFocus(bench.db, { id, state, source: "agent", ...extra })
}

function finishFocus(bench: Bench, id: string): void {
  transitionFocus(bench.db, { id, state: "doing", evidence: ["worker claimed it"], source: "agent" })
  transitionFocus(bench.db, { id, state: "done", evidence: ["worker finished"], source: "agent" })
}

function writeLog(bench: Bench, job: JobView, lines: string[]): void {
  writeFileSync(jobPaths(bench.home, job.id).logPath, `${lines.join("\n")}\n`, "utf8")
}

const ASSISTANT_FRAGMENT =
  'assistant: t.ts:120` — `assert.equal(toggleWaiting(), true, "and the hump keeps its dot instead of flipping back to a chevron on a failed read")` - `DESIGN.md:10` — ...'

const COLOUR_TABLE =
  "← LIGHT #A31621 HSL 355 S76 L36 LabHue 31 C64 candy/terra light=7.62 forest light=7.34 dusk light=7.43 candy dE=19 candy …"

test("a finished worker writes one focus notice and starts no turn", () => {
  const b = bench()
  try {
    openFocus(b, "foc-done", "open")
    finishFocus(b, "foc-done")
    const job = finishedJob(b, "foc-done")
    createWaker(b.ctx).notify(job)
    assert.equal(b.turns.started, 0, "a worker exit must never start a main-conversation turn")
    const written = notices(b.home)
    assert.equal(written.length, 1, "exactly one structured notice")
    const data = written[0]
    assert.equal(data?.focusId, "foc-done")
    assert.equal(data?.kind, "done")
    assert.equal(data?.jobId, job.id)
    assert.ok(b.published.some((entry) => entry.topic === "events.append"), "the console is told to pull the new row")
    assert.equal(typeof readJobMeta(b.home, job.id)?.notifiedAt, "string", "the job is marked so a restart does not repeat it")
  } finally {
    rmTreeSync(b.home)
  }
})

test("the same job never becomes two notices", () => {
  const b = bench()
  try {
    openFocus(b, "foc-review", "review")
    const job = finishedJob(b, "foc-review")
    const waker = createWaker(b.ctx)
    waker.notify(job)
    waker.notify(job)
    assert.equal(notices(b.home).length, 1, "a repeated notify is swallowed by the job mark")
  } finally {
    rmTreeSync(b.home)
  }
})

test("a focus still in flight stays quiet", () => {
  const b = bench()
  try {
    openFocus(b, "foc-open", "open")
    const job = finishedJob(b, "foc-open")
    createWaker(b.ctx).notify(job)
    assert.deepEqual(notices(b.home), [], "an intermediate step is not worth a notice")
    assert.equal(typeof readJobMeta(b.home, job.id)?.notifiedAt, "string", "a quiet step is still settled once")
  } finally {
    rmTreeSync(b.home)
  }
})

test("a blocked focus carries why the human is needed", () => {
  const b = bench()
  try {
    openFocus(b, "foc-blocked", "blocked", {
      why: "等你选 A 还是 B",
      blockedBy: [{ kind: "user", id: "u-1", note: "等你选 A 还是 B" }],
    })
    createWaker(b.ctx).notify(finishedJob(b, "foc-blocked"))
    const written = notices(b.home)
    assert.equal(written.length, 1)
    const data = written[0]
    assert.equal(data?.kind, "blocked_user")
    assert.match(data === undefined ? "" : data.summary, /等你选 A 还是 B/u)
  } finally {
    rmTreeSync(b.home)
  }
})

test("a job without a focus reports on its own exit", () => {
  const b = bench()
  try {
    const job = finishedJob(b, undefined, { state: "failed", code: 2 })
    createWaker(b.ctx).notify(job)
    const written = notices(b.home)
    assert.equal(written.length, 1)
    const data = written[0]
    assert.equal(data?.focusId, job.id)
    assert.equal(data?.kind, "failed")
  } finally {
    rmTreeSync(b.home)
  }
})

test("a stopped job is never announced", () => {
  const b = bench()
  try {
    const job = finishedJob(b, undefined)
    const waker = createWaker(b.ctx)
    waker.suppress(job.id)
    waker.notify(job)
    assert.deepEqual(notices(b.home), [], "the user already knows they stopped it")
  } finally {
    rmTreeSync(b.home)
  }
})

test("the conclusion a worker declared is the summary, not its raw tail", () => {
  const b = bench()
  try {
    openFocus(b, "foc-declared", "open")
    finishFocus(b, "foc-declared")
    const job = finishedJob(b, "foc-declared")
    writeLog(b, job, [
      "assistant: l 0` / `# cancelled 0`；`typecheck` → `TYPECHECK_EXIT=0`；`build` → `BUILD_EXIT=0`",
      "- `diff -rq src/web/public dist/web/public` → 无输出，exit 0",
      "FOCUS_OUTCOME: done — main 从 2498e99 fast-forward 到 4e13555",
    ])
    createWaker(b.ctx).notify(job)
    assert.equal(notices(b.home)[0]?.summary, "main 从 2498e99 fast-forward 到 4e13555")
  } finally {
    rmTreeSync(b.home)
  }
})

test("a handoff wrapped across log lines still reaches the card", () => {
  const b = bench()
  try {
    openFocus(b, "foc-wrapped", "open")
    finishFocus(b, "foc-wrapped")
    const job = finishedJob(b, "foc-wrapped")
    writeLog(b, job, ['FOCUS_OUTCOME_JSON: {"outcome":"done",', '"summary":"弧峰加宽并上线红点"}', ASSISTANT_FRAGMENT])
    createWaker(b.ctx).notify(job)
    assert.equal(notices(b.home)[0]?.summary, "弧峰加宽并上线红点")
  } finally {
    rmTreeSync(b.home)
  }
})

test("the sentence a handoff carries is written through untouched", () => {
  const b = bench()
  try {
    openFocus(b, "foc-through", "open")
    finishFocus(b, "foc-through")
    const job = finishedJob(b, "foc-through")
    writeLog(b, job, [
      'FOCUS_OUTCOME_JSON: {"outcome":"done","summary":"把 `inbox.ts` 与 `focus.ts` 拆开，卡片只留一行"}',
    ])
    createWaker(b.ctx).notify(job)
    assert.equal(notices(b.home)[0]?.summary, "把 `inbox.ts` 与 `focus.ts` 拆开，卡片只留一行")
  } finally {
    rmTreeSync(b.home)
  }
})

test("a card of pure noise falls back to a sentence a human can read", () => {
  const b = bench()
  try {
    openFocus(b, "foc-noise", "open")
    finishFocus(b, "foc-noise")
    const job = finishedJob(b, "foc-noise")
    writeLog(b, job, [COLOUR_TABLE, ASSISTANT_FRAGMENT])
    createWaker(b.ctx).notify(job)
    const data = notices(b.home)[0]
    assert.equal(data?.summary, `任务已完成（worker ${job.id}）`)
    assert.equal(data?.summary.includes("A31621"), false)
    assert.equal(data?.summary.includes("assistant:"), false)
  } finally {
    rmTreeSync(b.home)
  }
})

test("why a focus is parked outranks the worker tail", () => {
  const b = bench()
  try {
    openFocus(b, "foc-parked", "blocked", {
      why: "等你选 A 还是 B",
      blockedBy: [{ kind: "user", id: "u-2", note: "等你选 A 还是 B" }],
    })
    const job = finishedJob(b, "foc-parked")
    writeLog(b, job, ["assistant: 我先停在这里"])
    createWaker(b.ctx).notify(job)
    assert.equal(notices(b.home)[0]?.summary, "等你选 A 还是 B")
  } finally {
    rmTreeSync(b.home)
  }
})

test("a notice written straight with a raw tail still lands clean", () => {
  const b = bench()
  try {
    attentionNotice(b.ctx, {
      focusId: "foc-attn",
      kind: "done",
      title: "把卡片收成一行",
      summary: ASSISTANT_FRAGMENT,
    })
    assert.equal(notices(b.home)[0]?.summary, "任务已完成")
  } finally {
    rmTreeSync(b.home)
  }
})

test("a pending wake note keeps its story and drops the role prefixes", () => {
  const notice = pendingWakeNotice("applied self-edit\nassistant: applied 3 files")
  assert.equal(notice.title, "applied self-edit")
  assert.equal(notice.summary, "applied 3 files")
})

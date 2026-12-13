import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { createSession } from "../../src/engine/durable.ts"
import { META_FILENAME } from "../../src/jobs/store.ts"
import { AGENT_FOCUS_STATES } from "../../src/kernel/focus/types.ts"
import { watchdogPromptItem } from "../../src/kernel/focus/watchdog.ts"
import { readyQueue } from "../../src/kernel/schedule/readiness.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  completeFocus,
  getFocus,
  listFocus,
  transitionFocus,
  upsertFocus,
  upsertFocusStrict,
} from "../../src/memory/focus.ts"
import { unsettledFocus } from "../../src/memory/focus-read.ts"
import { resolveRef } from "../../src/memory/focus-resolve.ts"
import { REOPEN_CLEARED_EVIDENCE } from "../../src/memory/focus-set-guard.ts"
import { createFocusListTool, createFocusSetTool } from "../../src/memory/tools.ts"
import { createQuestion } from "../../src/memory/questions.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import { EventBus } from "../../src/server/event-bus.ts"
import { sweepDueWatchdogFocus } from "../../src/server/focus-watchdog-loop.ts"
import { drainInbox } from "../../src/server/inbox.ts"
import type { AppContext, InboxTurnRequest } from "../../src/server/route-shared.ts"
import { TurnRegistry } from "../../src/server/turns.ts"
import { clearSettingsCache, setSettings } from "../../src/settings/settings.ts"
import { rmTreeSync } from "../support/scratch.ts"

const NOW = new Date("2026-12-14T10:00:00.000Z")

const STALLED_AT = new Date("2026-12-14T09:30:00.000Z")

const EXITED_JOB = "20261214T083000Z-ax1b2c"

const RUNNING_JOB = "20261214T090000Z-zz9y8x"

const CONTEXT = { cwd: "/w", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }

function toolContext() {
  return CONTEXT
}

function jobMeta(id: string, exited: boolean): string {
  return JSON.stringify({
    id,
    pid: exited ? 0 : process.pid,
    startedAt: "2026-12-14T08:00:00.000Z",
    ...(exited ? { exitedAt: "2026-12-14T08:30:00.000Z", code: 1 } : {}),
  })
}

function jobDir(home: string, id: string): string {
  const dir = path.join(home, "jobs", id)
  mkdirSync(dir, { recursive: true })
  return dir
}

function writeJob(home: string, id: string, exited: boolean): void {
  writeFileSync(path.join(jobDir(home, id), META_FILENAME), jobMeta(id, exited))
}

function readyIds(db: DatabaseSync, home: string, now: number): string[] {
  return readyQueue(unsettledFocus(db), (ref) => resolveRef({ db, agentHome: home }, ref, now)).map((item) => item.id)
}

interface Harness {
  ctx: AppContext
  db: DatabaseSync
  home: string
  requests: InboxTurnRequest[]
  last(): InboxTurnRequest
  cleanup(): void
}

function harness(): Harness {
  clearSettingsCache()
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-focus-deadlock-"))
  const db = openMemoryDb(":memory:")
  setSettings(db, { focusWatchdogMinutes: 30, focusWatchdogMaxRenewals: 3 })
  const session = createSession({ sessionId: LOG_ID, home, cwd: home, model: "fake-model" })
  try {
    session.appendUserMessage("[ctrl] seed")
  } finally {
    session.close()
  }
  const requests: InboxTurnRequest[] = []
  const ctx = {
    agentHome: home,
    turns: new TurnRegistry(),
    memory: { handle: () => db },
    eventBus: new EventBus(),
    inboxStart: (request: InboxTurnRequest) => {
      requests.push(request)
      return true
    },
  } as unknown as AppContext
  return {
    ctx,
    db,
    home,
    requests,
    last(): InboxTurnRequest {
      const request = requests[requests.length - 1]
      assert.ok(request !== undefined, "a turn was started")
      return request
    },
    cleanup(): void {
      clearSettingsCache()
      db.close()
      rmTreeSync(home)
    },
  }
}

function waitDrain(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

test("focus_set refuses doing on a new item and on an update, and its schema no longer offers it", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createFocusSetTool({ db })
    const schema = (tool.parameters as { properties: Record<string, { enum?: string[] }> }).properties
    assert.equal(schema.state?.enum?.includes("doing"), false, "doing is not a callable state")
    assert.deepEqual([...(schema.state?.enum ?? [])], [...AGENT_FOCUS_STATES], "the schema offers exactly the agent states")
    assert.deepEqual([...AGENT_FOCUS_STATES], ["open", "blocked", "review", "done", "dropped"])

    const created = await tool.execute({ text: "手设进行中", title: "手设进行中", state: "doing" }, toolContext())
    assert.match(String(created.output), /state "doing" is owned by the scheduler when a worker runs/u)
    assert.match(String(created.output), /use "open" so the scheduler dispatches a worker/u)
    assert.equal(listFocus(db, { limit: "all" }).length, 0, "the refused create opened nothing")

    upsertFocusStrict(db, { id: "foc-live", text: "自己的活", title: "自己的活", state: "open", accept: "完成" })
    const moved = await tool.execute({ id: "foc-live", state: "doing", evidence: ["动工了"] }, toolContext())
    assert.match(String(moved.output), /state "doing" is owned by the scheduler/u)
    assert.equal(getFocus(db, "foc-live")?.state, "open", "the refused update wrote nothing")
  } finally {
    db.close()
  }
})

test("focus_set opens a new item as open or blocked only, while an existing row still moves on", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createFocusSetTool({ db })
    for (const state of ["done", "dropped", "review"]) {
      const refused = await tool.execute({ text: `直接 ${state}`, title: `直接 ${state}`, state }, toolContext())
      assert.match(String(refused.output), new RegExp(`a new item cannot start as "${state}"`, "u"), String(refused.output))
      assert.match(String(refused.output), /open it as open or blocked and move it on once the work lands/u)
    }
    assert.equal(listFocus(db, { limit: "all" }).length, 0, "no refused create left a row behind")

    const opened = await tool.execute({ text: "改侧栏", title: "侧栏收口" }, toolContext())
    assert.match(String(opened.output), /^已新建：\[open\]/u, String(opened.output))
    const reused = await tool.execute({ text: "改侧栏", state: "review" }, toolContext())
    assert.match(String(reused.output), /\[review\]/u, "an existing row may still move to review")
    const blocked = await tool.execute(
      { text: "等前置", title: "等前置", state: "blocked", why: "等前置", blocked_by: [{ kind: "focus", id: "foc-none" }] },
      toolContext(),
    )
    assert.match(String(blocked.output), /^已新建：\[blocked\]/u, String(blocked.output))
  } finally {
    db.close()
  }
})

test("reopening the reviewed incident clears the exited job and the orphan note and lands in the ready queue", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-reopen-"))
  const db = openMemoryDb(":memory:")
  try {
    writeJob(home, EXITED_JOB, true)
    writeJob(home, RUNNING_JOB, false)
    const id = "foc-mxku9aua-d80j"
    upsertFocusStrict(db, { id, text: "派单到复核", title: "派单到复核", state: "open", accept: "面板正常", now: NOW })
    transitionFocus(db, { id, state: "review", now: NOW })
    upsertFocusStrict(db, {
      id,
      blockedBy: [
        { kind: "job", id: EXITED_JOB },
        { kind: "user", note: "worker 没给出 FOCUS_OUTCOME 结案声明，等你核实是否真正完成" },
      ],
      now: NOW,
    })
    assert.equal(readyIds(db, home, NOW.getTime()).includes(id), false, "the dead refs keep it out of the queue")

    const tool = createFocusSetTool({ db, agentHome: home })
    const reopened = await tool.execute({ id, state: "open" }, toolContext())
    assert.doesNotMatch(String(reopened.output), /clear_blocked_by/u, "one plain reopen needs no extra flag")
    assert.match(String(reopened.output), /^\[open\]/u, String(reopened.output))
    assert.doesNotMatch(String(reopened.output), /⚠/u, "nothing is left blocking it")

    const row = getFocus(db, id)
    assert.deepEqual(row?.blockedBy ?? [], [], "the exited job and the orphan note are gone")
    assert.ok((row?.evidence ?? []).includes(REOPEN_CLEARED_EVIDENCE), "the cleared refs leave an evidence line")
    assert.ok(readyIds(db, home, NOW.getTime()).includes(id), "the scheduler now sees it as ready")
  } finally {
    db.close()
    rmTreeSync(home)
  }
})

test("reopening keeps a live job and an open question and warns the caller that it still waits", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-reopen-warn-"))
  const db = openMemoryDb(":memory:")
  try {
    writeJob(home, RUNNING_JOB, false)
    const busy = "foc-live-job"
    upsertFocusStrict(db, {
      id: busy,
      text: "等正在跑的 job",
      title: "等正在跑的 job",
      state: "blocked",
      why: "等 job",
      accept: "跑完",
      blockedBy: [{ kind: "job", id: RUNNING_JOB }],
      now: NOW,
    })
    const asking = "foc-asking"
    const question = createQuestion(db, { text: "要不要 force push？", options: ["要", "不要"] })
    upsertFocusStrict(db, {
      id: asking,
      text: "等用户拍板",
      title: "等用户拍板",
      state: "blocked",
      why: "等用户",
      accept: "拍板",
      blockedBy: [{ kind: "user", id: question.id, note: question.text }],
      now: NOW,
    })

    const tool = createFocusSetTool({ db, agentHome: home })
    const live = await tool.execute({ id: busy, state: "open" }, toolContext())
    assert.match(String(live.output), /⚠ 该 focus 仍被未满足依赖阻塞/u, String(live.output))
    assert.match(String(live.output), /job:/u)
    assert.match(String(live.output), /在依赖满足前不会被调度器派单/u)
    assert.equal(getFocus(db, busy)?.blockedBy?.length, 1, "a running worker is a real wait and stays")
    assert.equal(getFocus(db, busy)?.blockedBy?.[0]?.kind, "job")

    const asked = await tool.execute({ id: asking, state: "open" }, toolContext())
    assert.match(String(asked.output), /⚠ 该 focus 仍被未满足依赖阻塞/u, String(asked.output))
    assert.match(String(asked.output), /user:/u)
    assert.equal(getFocus(db, asking)?.blockedBy?.length, 1, "an open question is a real wait and stays")
  } finally {
    db.close()
    rmTreeSync(home)
  }
})

test("focus_list names why nothing was dispatched, down to the unmet ref", async () => {
  const db = openMemoryDb(":memory:")
  try {
    upsertFocusStrict(db, { id: "foc-dep", text: "前置还在跑", title: "前置", state: "doing", evidence: ["job-1"], now: NOW })
    upsertFocusStrict(db, {
      id: "foc-waiting",
      text: "等前置",
      title: "等前置",
      state: "blocked",
      why: "等前置",
      accept: "前置完成",
      blockedBy: [{ kind: "focus", id: "foc-dep" }],
      now: NOW,
    })
    upsertFocusStrict(db, { id: "foc-burned", text: "今日额度用完", title: "额度", state: "open", accept: "完成", now: NOW })
    upsertFocusStrict(db, { id: "foc-queued", text: "槽位满", title: "槽位", state: "open", accept: "完成", now: NOW })

    const tool = createFocusListTool({
      db,
      now: () => NOW,
      dispatchability: () =>
        new Map([
          ["foc-waiting", { attempts: 0, dispatchedToday: 0, backedOff: false, inFlight: false, whyNotDispatchable: "not-ready" }],
          ["foc-burned", { attempts: 3, dispatchedToday: 3, backedOff: false, inFlight: false, whyNotDispatchable: "attempts-exhausted" }],
          ["foc-queued", { attempts: 1, dispatchedToday: 1, backedOff: false, inFlight: false, whyNotDispatchable: "no-slot" }],
        ]),
    })
    const output = String((await tool.execute({}, toolContext())).output)
    assert.match(output, /foc-burned .*未派发=attempts-exhausted\(今日尝试 3 次已用尽，派单 3 次\)/u)
    assert.match(output, /foc-waiting .*未派发=not-ready\(等 focus:foc-dep（state=doing）\)/u)
    assert.match(output, /foc-queued .*未派发=no-slot\(worker 槽位已满\)/u)

    const bare = String((await createFocusListTool({ db, now: () => NOW }).execute({}, toolContext())).output)
    assert.doesNotMatch(bare, /未派发=/u, "without a scheduler the line reads as before")
  } finally {
    db.close()
  }
})

test("a watchdog prompt reports the real stall, so a thirty minute stall says thirty", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const item = upsertFocusStrict(db, {
      id: "foc-stall",
      text: "慢慢跑",
      title: "慢慢跑",
      state: "doing",
      evidence: ["job-1"],
      now: STALLED_AT,
    })
    const prompt = watchdogPromptItem(item, { nowMs: NOW.getTime(), watchdogMinutes: 30, maxRenewals: 3 })
    assert.equal(prompt.stalledMinutes, 30, "a stall that just reached the limit reads as thirty minutes, not zero")
    const later = watchdogPromptItem(item, { nowMs: NOW.getTime() + 3 * 60_000, watchdogMinutes: 30, maxRenewals: 3 })
    assert.equal(later.stalledMinutes, 33, "the clock counts from the last move, not from the due instant")
  } finally {
    db.close()
  }
})

test("a queued watchdog check skips an item that moved, settled or gained an open question", async () => {
  const h = harness()
  try {
    upsertFocusStrict(h.db, {
      id: "foc-moved",
      text: "继续推进",
      title: "继续推进",
      state: "doing",
      evidence: ["job-1"],
      now: STALLED_AT,
    })
    assert.equal(sweepDueWatchdogFocus(h.ctx, { now: NOW.getTime(), watchdogMinutes: 30, maxRenewals: 3 }), 1)
    upsertFocus(h.db, { id: "foc-moved", text: "刚推进了一行", now: new Date(NOW.getTime() + 1_000) })
    await waitDrain()
    assert.equal(h.requests.length, 0, "an item that moved while queued costs no turn")

    const finished = "foc-finished"
    upsertFocusStrict(h.db, {
      id: finished,
      text: "正在收尾",
      title: "正在收尾",
      state: "doing",
      evidence: ["job-2"],
      now: STALLED_AT,
    })
    assert.equal(sweepDueWatchdogFocus(h.ctx, { now: NOW.getTime() + 120_000, watchdogMinutes: 30, maxRenewals: 3 }), 1)
    completeFocus(h.db, finished)
    await waitDrain()
    assert.equal(h.requests.length, 0, "an item settled while queued costs no turn")

    const asked = "foc-asked"
    upsertFocusStrict(h.db, {
      id: asked,
      text: "等一个信号",
      title: "等一个信号",
      state: "blocked",
      why: "等 job",
      accept: "跑完",
      blockedBy: [{ kind: "job", id: RUNNING_JOB }],
      now: STALLED_AT,
    })
    assert.equal(sweepDueWatchdogFocus(h.ctx, { now: NOW.getTime() + 240_000, watchdogMinutes: 30, maxRenewals: 3 }), 1)
    const question = createQuestion(h.db, { text: "这条要不要现在合？", options: ["合", "等等"], focusId: asked })
    await waitDrain()
    assert.equal(h.requests.length, 0, "an item that just started waiting on a human costs no turn")

    const still = "foc-still"
    upsertFocusStrict(h.db, {
      id: still,
      text: "真的卡住了",
      title: "真的卡住了",
      state: "doing",
      evidence: ["job-3"],
      now: STALLED_AT,
    })
    assert.equal(sweepDueWatchdogFocus(h.ctx, { now: NOW.getTime() + 360_000, watchdogMinutes: 30, maxRenewals: 3 }), 1)
    await waitDrain()
    const request = h.last()
    assert.ok(request.text.includes(still), request.text)
    assert.match(request.text, /stalled: 36 分钟/u, request.text)
    assert.equal(question.status, "open", "the open question is untouched")
    request.onSettled({ kind: "done" })
    drainInbox(h.ctx)
  } finally {
    h.cleanup()
  }
})

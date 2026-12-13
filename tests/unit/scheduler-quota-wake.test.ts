import assert from "node:assert/strict"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { writeFocus } from "../../src/memory/focus.ts"
import { schedulerDay } from "../../src/kernel/schedule/keys.ts"
import type { SessionEvent } from "../../src/engine/types.ts"
import type { FocusNoticeData } from "../../src/kernel/events/notice.ts"
import { focusNoticeDayKey, writeFocusNotice, type FocusNoticeWriter } from "../../src/server/focus-notice.ts"
import { createScheduler, type SchedulerDeps } from "../../src/server/scheduler.ts"
import type { FocusItem } from "../../src/kernel/focus/types.ts"

interface Attention {
  focusId: string
  kind: string
  summary: string
  day?: string
}

function item(id: string): FocusItem {
  return {
    id,
    text: `${id} 的正文`,
    title: `${id} 的标题`,
    state: "open",
    accept: "做完就算",
    updatedAt: "2026-12-13T00:00:00.000Z",
  }
}

const ATTEMPT_CAP = 3

function bench(items: FocusItem[]): {
  deps: SchedulerDeps
  attentions: Attention[]
  dispatches: string[]
  logs: string[]
  clock: { now: number }
  attempts: Map<string, number>
} {
  const attentions: Attention[] = []
  const dispatches: string[] = []
  const logs: string[] = []
  const clock = { now: Date.parse("2026-12-13T02:00:00.000Z") }
  const attempts = new Map<string, number>()
  const deps: SchedulerDeps = {
    now: () => clock.now,
    listFocus: () => items,
    resolveRef: (ref) => ({ kind: ref.kind, id: "id" in ref ? String(ref.id ?? "") : "", met: true, detail: "met" }),
    budget: () => ({ paused: false, reason: null, todayTokens: 0, todayBillableTokens: 0, budget: 0 }),
    dispatch: (focusId) => {
      dispatches.push(focusId)
      return `job-${dispatches.length}`
    },
    slots: () => ({ running: 0, max: 2 }),
    jobAlive: () => false,
    noteAttention: (input) => {
      attentions.push({
        focusId: input.focusId,
        kind: input.kind,
        summary: input.summary,
        ...(input.day === undefined ? {} : { day: input.day }),
      })
    },
    clearAttention: () => {},
    log: (line) => {
      logs.push(line)
    },
    readAttempts: (id, day) => attempts.get(`${id}:${day}`) ?? 0,
    writeAttempts: (id, day, n) => {
      attempts.set(`${id}:${day}`, n)
    },
    markExhausted: () => {},
  }
  return { deps, attentions, dispatches, logs, clock, attempts }
}

function exhaust(h: ReturnType<typeof bench>, id: string, at = h.clock.now): void {
  h.attempts.set(`${id}:${schedulerDay(at)}`, ATTEMPT_CAP)
}

test("an exhausted quota wakes the main conversation once, with the day on the notice", () => {
  const h = bench([item("foc-a")])
  exhaust(h, "foc-a")
  const scheduler = createScheduler(h.deps, { debounceMs: 0, tickMs: 0, maxAttemptsPerDay: ATTEMPT_CAP })
  try {
    assert.equal(scheduler.tick(), false, "nothing is dispatched")
    assert.deepEqual(h.dispatches, [], "no worker runs on the spent quota")
    assert.equal(h.attentions.length, 1, "the human is told instead of waiting for tomorrow")
    assert.equal(h.attentions[0]?.focusId, "foc-a")
    assert.equal(h.attentions[0]?.kind, "blocked_user")
    assert.equal(h.attentions[0]?.day, "2026-12-13", "the notice is scoped to the day it was spent on")
    assert.match(String(h.attentions[0]?.summary), /派单次数已经用完/u)
    assert.match(String(h.attentions[0]?.summary), /已经叫醒 main 来定/u)
    assert.ok(
      h.logs.some((line) => line.includes("quota exhausted on 2026-12-13") && line.includes("waking the main conversation")),
      `the scheduler says it woke main: ${h.logs.join(" | ")}`,
    )
    h.clock.now += 300_000
    assert.equal(scheduler.tick(), false)
    assert.equal(h.attentions.length, 1, "a second tick the same day does not repeat the wake")
    assert.equal(h.logs.filter((line) => line.includes("quota exhausted on")).length, 1)
  } finally {
    scheduler.stop()
  }
})

test("the next day wakes main again instead of being swallowed by yesterday's notice", () => {
  const h = bench([item("foc-a")])
  exhaust(h, "foc-a")
  const day2 = h.clock.now + 24 * 60 * 60 * 1000
  exhaust(h, "foc-a", day2)
  const scheduler = createScheduler(h.deps, { debounceMs: 0, tickMs: 0, maxAttemptsPerDay: ATTEMPT_CAP })
  try {
    assert.equal(scheduler.tick(), false)
    h.clock.now = day2
    assert.equal(scheduler.tick(), false)
    assert.equal(h.attentions.length, 2, "a new day gets its own escalation")
    assert.deepEqual(h.attentions.map((entry) => entry.day), ["2026-12-13", "2026-12-14"])
    assert.equal(h.logs.filter((line) => line.includes("quota exhausted on")).length, 2)
  } finally {
    scheduler.stop()
  }
})

test("every exhausted focus is named, not only the first one in the queue", () => {
  const h = bench([item("foc-a"), item("foc-b"), item("foc-c")])
  exhaust(h, "foc-a")
  exhaust(h, "foc-b")
  exhaust(h, "foc-c")
  const scheduler = createScheduler(h.deps, { debounceMs: 0, tickMs: 0, maxAttemptsPerDay: ATTEMPT_CAP })
  try {
    assert.equal(scheduler.tick(), false)
    assert.deepEqual(
      h.attentions.map((entry) => entry.focusId).sort(),
      ["foc-a", "foc-b", "foc-c"],
      "every exhausted focus reaches a human, not just the first",
    )
    assert.match(String(h.attentions[0]?.summary), /3 条 ready 卡住/u)
  } finally {
    scheduler.stop()
  }
})

test("a spent quota still speaks when another focus keeps the pump busy", () => {
  const h = bench([item("foc-spent"), item("foc-live")])
  exhaust(h, "foc-spent")
  const scheduler = createScheduler(h.deps, { debounceMs: 0, tickMs: 0, maxAttemptsPerDay: ATTEMPT_CAP })
  try {
    assert.equal(scheduler.tick(), true, "the live focus is dispatched")
    assert.deepEqual(h.dispatches, ["foc-live"])
    assert.deepEqual(h.attentions.map((entry) => entry.focusId), ["foc-spent"])
    h.clock.now += 300_000
    assert.equal(scheduler.tick(), true, "the live focus can go out again")
    assert.equal(h.attentions.length, 1, "the same spent focus is not re-noted on every tick")
  } finally {
    scheduler.stop()
  }
})

function noticeWriterFor(db: DatabaseSync, written: FocusNoticeData[]): FocusNoticeWriter {
  return {
    db: () => db,
    session: () => ({
      appendFocusNotice: (input: FocusNoticeData): SessionEvent => {
        written.push(input)
        return {
          seq: written.length,
          ts: `2026-12-13T00:00:0${written.length}.000Z`,
          type: "focus_notice",
          data: input,
        } as unknown as SessionEvent
      },
    }),
  }
}

test("the day-scoped notice key lets the next day speak while the same day stays quiet", () => {
  const db = openMemoryDb(":memory:")
  try {
    const created = writeFocus(db, { text: "配额耗尽的一条", title: "配额耗尽的一条", accept: "做完" })
    const written: FocusNoticeData[] = []
    const writer = noticeWriterFor(db, written)
    const notice: FocusNoticeData = {
      focusId: created.item.id,
      kind: "blocked_user",
      title: "配额耗尽的一条",
      summary: "派单次数已经用完（每天 3 次）（2026-12-13）",
    }
    const first = writeFocusNotice(writer, notice, focusNoticeDayKey(notice, "2026-12-13"))
    assert.equal(first.kind, "written")
    const same = writeFocusNotice(writer, notice, focusNoticeDayKey(notice, "2026-12-13"))
    assert.equal(same.kind, "duplicate", "the same day never speaks twice")
    const next = writeFocusNotice(writer, notice, focusNoticeDayKey(notice, "2026-12-14"))
    assert.equal(next.kind, "written", "tomorrow is a new escalation")
    assert.equal(written.length, 2)
    const undated = writeFocusNotice(writer, notice)
    assert.equal(undated.kind, "written", "the undated namespace is a different key, so other notice paths still speak")
  } finally {
    db.close()
  }
})

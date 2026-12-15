import assert from "node:assert/strict"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createActorFocus, updateActorFocusState } from "../../src/memory/focus-actor-ledger.ts"
import { completeFocus, transitionFocus, upsertFocus } from "../../src/memory/focus.ts"
import { backfillFocusStateEvents } from "../../src/memory/store-focus.ts"
import { syncJobRecord } from "../../src/jobs/records.ts"
import type { JobRecord } from "../../src/jobs/records.ts"
import { readTodayStats } from "../../src/server/today-stats.ts"
import { clearSettingsCache, setSettings } from "../../src/settings/settings.ts"

const NOW = new Date("2026-12-12T12:00:00+08:00")
const TODAY = "2026-12-12T04:00:00.000Z"
const YESTERDAY = "2026-12-11T04:00:00.000Z"

function job(id: string, overrides: Partial<JobRecord>): JobRecord {
  return {
    id,
    state: "exited",
    task: "work",
    cwd: "/tmp",
    model: "",
    startedAt: TODAY,
    elapsedMs: 1000,
    updatedAt: TODAY,
    ...overrides,
  }
}

test("today counts focus resolutions from the state trail, dropped apart, active from open rows", () => {
  const db = openMemoryDb(":memory:")
  setSettings(db, { timezone: "Asia/Shanghai" })
  try {
    const done = upsertFocus(db, { text: "landed today" })
    completeFocus(db, done.id, new Date(TODAY))
    const rearmed = upsertFocus(db, { text: "landed twice", accept: "the second landing still counts" })
    completeFocus(db, rearmed.id, new Date(TODAY))
    transitionFocus(db, { id: rearmed.id, state: "open", now: new Date(TODAY), clearWhy: true, clearBlockedBy: true, evidence: ["re-armed"] })
    completeFocus(db, rearmed.id, new Date(TODAY))
    const dropped = upsertFocus(db, { text: "dropped today" })
    transitionFocus(db, { id: dropped.id, state: "dropped", reason: "not worth it", now: new Date(TODAY) })
    const old = upsertFocus(db, { text: "landed yesterday" })
    completeFocus(db, old.id, new Date(YESTERDAY))
    upsertFocus(db, { text: "still open" })
    upsertFocus(db, { text: "doing", state: "doing" })

    const stats = readTodayStats(db, NOW)
    assert.equal(stats.date, "2026-12-12")
    assert.equal(stats.timezone, "Asia/Shanghai")
    assert.equal(stats.focus.done, 3, "two happens today, plus the second landing of the re-armed one")
    assert.equal(stats.focus.dropped, 1)
    assert.equal(stats.focus.active, 2, "open and doing stay unsettled")
  } finally {
    clearSettingsCache()
    db.close()
  }
})

test("today counts each worker dispatch once and buckets it by how the job ended", () => {
  const db = openMemoryDb(":memory:")
  setSettings(db, { timezone: "Asia/Shanghai" })
  try {
    syncJobRecord(db, job("running-1", { state: "running" }))
    syncJobRecord(db, job("queued-1", { state: "queued" }))
    syncJobRecord(db, job("ok-1", { state: "exited", code: 0 }))
    syncJobRecord(db, job("ok-2", { state: "exited", code: 0 }))
    syncJobRecord(db, job("failed-1", { state: "failed", code: 1 }))
    syncJobRecord(db, job("exit-143", { state: "exited", code: 143 }))
    syncJobRecord(db, job("timeout-1", { state: "killed", signal: "SIGKILL" }))
    syncJobRecord(db, job("killed-1", { state: "killed", signal: "SIGINT" }))
    syncJobRecord(db, job("old-1", { state: "exited", code: 0, startedAt: YESTERDAY }))

    const stats = readTodayStats(db, NOW)
    assert.equal(stats.workers.total, 8, "yesterday's row is outside the day window")
    assert.equal(stats.workers.running, 2)
    assert.equal(stats.workers.succeeded, 2)
    assert.equal(stats.workers.failed, 2, "one failed and one exited non-zero")
    assert.equal(stats.workers.timeout, 1)
    assert.equal(stats.workers.killed, 1)
  } finally {
    clearSettingsCache()
    db.close()
  }
})

test("today counts focus an actor settles, not only the legacy state writer", () => {
  const db = openMemoryDb(":memory:")
  setSettings(db, { timezone: "Asia/Shanghai" })
  try {
    for (let index = 0; index < 3; index += 1) {
      const id = `foc-actor-done-${index}`
      createActorFocus(db, { id, title: `actor done ${index}`, goal: "ship it", cwd: "/tmp", sessionDir: "/tmp", now: TODAY })
      updateActorFocusState(db, id, "done", { now: TODAY })
    }
    createActorFocus(db, { id: "foc-actor-dropped", title: "actor dropped", goal: "drop it", cwd: "/tmp", sessionDir: "/tmp", now: TODAY })
    updateActorFocusState(db, "foc-actor-dropped", "dropped", { now: TODAY, reason: "not needed" })
    createActorFocus(db, { id: "foc-actor-reopened", title: "actor reopened", goal: "twice", cwd: "/tmp", sessionDir: "/tmp", now: TODAY })
    updateActorFocusState(db, "foc-actor-reopened", "done", { now: TODAY })
    updateActorFocusState(db, "foc-actor-reopened", "active", { now: TODAY, reason: "reopen" })
    updateActorFocusState(db, "foc-actor-reopened", "done", { now: TODAY })

    const stats = readTodayStats(db, NOW)
    assert.equal(stats.focus.done, 5, "three actor completions plus the two landings of the reopened one")
    assert.equal(stats.focus.dropped, 1)
  } finally {
    clearSettingsCache()
    db.close()
  }
})

test("a settled focus row without a state event is backfilled once from its updated time", () => {
  const db = openMemoryDb(":memory:")
  setSettings(db, { timezone: "Asia/Shanghai" })
  try {
    createActorFocus(db, { id: "foc-settled-before-fix", title: "settled before the fix", goal: "x", cwd: "/tmp", sessionDir: "/tmp", now: TODAY })
    db.prepare("UPDATE focus SET state = ?, actor_state = ?, updated_at = ? WHERE id = ?").run("done", "done", TODAY, "foc-settled-before-fix")
    backfillFocusStateEvents(db)
    backfillFocusStateEvents(db)

    const stats = readTodayStats(db, NOW)
    assert.equal(stats.focus.done, 1, "the settlement lands on the day it was recorded, never dropped to zero")
    const row = db.prepare("SELECT count(*) AS n FROM focus_state_events WHERE focus_id = ?").get("foc-settled-before-fix")
    assert.equal(Number(row?.n), 1, "a second backfill never doubles the event")
  } finally {
    clearSettingsCache()
    db.close()
  }
})

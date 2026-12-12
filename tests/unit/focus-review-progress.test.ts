import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { writeJobMeta } from "../../src/jobs/store.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getFocus, reconcileTickets, upsertFocusStrict } from "../../src/memory/focus.ts"
import type { FocusItem } from "../../src/memory/focus.ts"
import { rmTreeSync } from "../support/scratch.ts"

const NOW = Date.parse("2026-12-02T09:00:00.000Z")

const CLEAN = "20261202T080000Z-cccccc"

const RUNNING = "20261202T080001Z-dddddd"

function home(): string {
  return mkdtempSync(path.join(tmpdir(), "ctrl-focus-review-"))
}

function seedJobs(dir: string): void {
  const base = { task: "复核", cwd: dir, model: "fake-model", thinking: "off", startedAt: "2026-12-02T08:00:00.000Z" }
  writeJobMeta(dir, { ...base, id: CLEAN, pid: process.pid, exitedAt: "2026-12-02T08:30:00.000Z", code: 0 })
  writeJobMeta(dir, { ...base, id: RUNNING, pid: process.pid })
}

function reviewed(db: ReturnType<typeof openMemoryDb>, extra: Record<string, unknown> = {}): FocusItem {
  return upsertFocusStrict(db, {
    id: "foc-review",
    text: "活干完了等复核",
    accept: "复核通过",
    state: "review",
    evidence: ["merged abc123"],
    now: new Date(NOW - 60_000),
    ...extra,
  })
}

test("a review focus settles itself to done once the job it waited on exited clean", () => {
  const db = openMemoryDb(":memory:")
  const dir = home()
  seedJobs(dir)
  try {
    reviewed(db, { why: "等复核 job", blockedBy: [{ kind: "job", id: CLEAN }] })
    assert.equal((getFocus(db, "foc-review") as FocusItem).state, "review", "nothing moves it before the sweep")

    const result = reconcileTickets({ db, agentHome: dir, now: new Date(NOW) })
    assert.deepEqual(result.changed, [{ id: "foc-review", rule: "dependencies-met", from: "review", to: "done" }])

    const after = getFocus(db, "foc-review") as FocusItem
    assert.equal(after.state, "done", "the review settles itself with nobody touching it")
    assert.equal(after.why, undefined, "a settled review carries no park note")
    assert.equal(after.blockedBy, undefined, "a settled review waits on nothing")
    assert.ok((after.evidence ?? []).includes("merged abc123"), "the review keeps the evidence it came with")
    assert.equal(reconcileTickets({ db, agentHome: dir, now: new Date(NOW) }).changed.length, 0, "one sweep is enough")
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("a review focus whose output already landed settles itself without any dependency", () => {
  const db = openMemoryDb(":memory:")
  const dir = home()
  seedJobs(dir)
  try {
    reviewed(db, { evidence: ["merged abc123", "applied:0123456789ab"] })
    const result = reconcileTickets({ db, agentHome: dir, now: new Date(NOW) })
    assert.deepEqual(result.changed, [{ id: "foc-review", rule: "review-settled", from: "review", to: "done" }])
    assert.equal((getFocus(db, "foc-review") as FocusItem).state, "done")
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("a review focus with nothing to show for itself goes back to open instead of parking", () => {
  const db = openMemoryDb(":memory:")
  const dir = home()
  seedJobs(dir)
  try {
    upsertFocusStrict(db, {
      id: "foc-bare",
      text: "没人知道做完了没",
      accept: "跑一遍",
      state: "review",
      blockedBy: [{ kind: "job", id: CLEAN }],
      now: new Date(NOW - 60_000),
    })
    const result = reconcileTickets({ db, agentHome: dir, now: new Date(NOW) })
    assert.deepEqual(result.changed, [{ id: "foc-bare", rule: "dependencies-met", from: "review", to: "open" }])
    const after = getFocus(db, "foc-bare") as FocusItem
    assert.equal(after.state, "open", "a review with no evidence is work again, not a review")
    assert.ok((after.evidence ?? []).includes("dependencies met"))
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("a review focus still waiting on its dependency is left exactly where it is", () => {
  const db = openMemoryDb(":memory:")
  const dir = home()
  seedJobs(dir)
  try {
    reviewed(db, { blockedBy: [{ kind: "job", id: RUNNING }] })
    const before = getFocus(db, "foc-review") as FocusItem
    const result = reconcileTickets({ db, agentHome: dir, now: new Date(NOW) })
    assert.deepEqual(result.changed, [], "a live dependency keeps the review where it is")
    assert.equal((getFocus(db, "foc-review") as FocusItem).updatedAt, before.updatedAt)
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("a review focus that names nothing at all keeps waiting for its own check", () => {
  const db = openMemoryDb(":memory:")
  const dir = home()
  seedJobs(dir)
  try {
    reviewed(db)
    const result = reconcileTickets({ db, agentHome: dir, now: new Date(NOW) })
    assert.deepEqual(result.changed, [], "a review nobody declared a dependency for is not guessed at")
    assert.equal((getFocus(db, "foc-review") as FocusItem).state, "review")
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

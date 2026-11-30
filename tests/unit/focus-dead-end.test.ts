import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getFocus, reconcileTickets, upsertFocusStrict } from "../../src/memory/focus.ts"

const NOW = new Date("2026-11-28T10:00:00.000Z")

const DUE = "2026-11-27T10:00:00.000Z"

const LATER = "2026-12-01T10:00:00.000Z"

function home(): string {
  return mkdtempSync(path.join(tmpdir(), "ctrl-focus-dead-end-"))
}

function applied(db: ReturnType<typeof openMemoryDb>, id: string): void {
  db.prepare("INSERT INTO proposals(id, branch, base, task, status, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    id,
    "self/test",
    "main",
    "和这条 focus 有关的提案",
    "applied",
    NOW.toISOString(),
  )
}

test("all non-job dependencies met reopens the ticket and clears the park note", () => {
  const db = openMemoryDb(":memory:")
  const dir = home()
  try {
    applied(db, "20261120-101010")
    upsertFocusStrict(db, { id: "foc-upstream", text: "前置", accept: "前置做完", state: "review" })
    upsertFocusStrict(db, {
      id: "foc-waiting",
      text: "等三个不是 job 的东西",
      accept: "都能自己解锁",
      state: "blocked",
      why: "还在等",
      blockedBy: [
        { kind: "focus", id: "foc-upstream" },
        { kind: "proposal", id: "20261120-101010" },
        { kind: "signal", name: "deploy", until: DUE },
      ],
    })
    const result = reconcileTickets({ db, agentHome: dir, now: NOW })
    assert.deepEqual(
      result.changed,
      [{ id: "foc-waiting", rule: "dependencies-met", from: "blocked", to: "open" }],
      "the all-met ticket comes back without waiting for a job to succeed",
    )
    const item = getFocus(db, "foc-waiting")
    assert.equal(item?.state, "open")
    assert.equal(item?.why, undefined, "the stale park note is cleared")
    assert.equal(item?.blockedBy?.length, 3, "the satisfied refs stay as a record")
    assert.deepEqual(result.changed[0], { id: "foc-waiting", rule: "dependencies-met", from: "blocked", to: "open" })
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a ticket still waiting on a due signal or a user is left parked", () => {
  const db = openMemoryDb(":memory:")
  const dir = home()
  try {
    upsertFocusStrict(db, {
      id: "foc-later",
      text: "等一个还没到点的信号",
      accept: "信号到点",
      state: "blocked",
      why: "还没到点",
      blockedBy: [{ kind: "signal", name: "deploy", until: LATER }],
    })
    upsertFocusStrict(db, {
      id: "foc-user",
      text: "等用户拍板",
      accept: "用户点头",
      state: "blocked",
      why: "等用户拍板",
      blockedBy: [{ kind: "user", note: "等接口联调" }],
    })
    const result = reconcileTickets({ db, agentHome: dir, now: NOW })
    assert.deepEqual(result.changed, [], "nothing unlocked itself")
    assert.equal(getFocus(db, "foc-later")?.state, "blocked")
    assert.equal(getFocus(db, "foc-user")?.state, "blocked")
    assert.equal(getFocus(db, "foc-user")?.why, "等用户拍板")
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the reopen is a system transition, so a second sweep is a no-op", () => {
  const db = openMemoryDb(":memory:")
  const dir = home()
  try {
    upsertFocusStrict(db, {
      id: "foc-twice",
      text: "只解锁一次",
      accept: "面板能用",
      state: "blocked",
      why: "等信号",
      blockedBy: [{ kind: "signal", name: "deploy", until: DUE }],
    })
    const first = reconcileTickets({ db, agentHome: dir, now: NOW })
    assert.equal(first.changed.length, 1)
    const second = reconcileTickets({ db, agentHome: dir, now: NOW })
    assert.deepEqual(second.changed, [], "an open ticket is no longer a reconcile candidate")
    const item = getFocus(db, "foc-twice")
    assert.equal(item?.state, "open")
    assert.ok(
      (item?.evidence ?? []).includes("dependencies met"),
      "the reopen records why the park note disappeared",
    )
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { META_FILENAME } from "../../src/jobs/store.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  evaluateBlocked,
  getFocus,
  normalizeBlockedRefs,
  resolveBlocked,
  resolveRef,
  upsertFocus,
  upsertFocusStrict,
} from "../../src/memory/focus.ts"
import type { BlockedRef, FocusItem } from "../../src/memory/focus.ts"
import { rmTreeSync } from "../support/scratch.ts"

const DAY_MS = 24 * 60 * 60 * 1000

interface Home {
  dir: string
  db: DatabaseSync
  close(): void
}

function home(): Home {
  const dir = mkdtempSync(path.join(tmpdir(), "focus-resolver-"))
  return {
    dir,
    db: openMemoryDb(":memory:"),
    close() {
      this.db.close()
      rmTreeSync(dir)
    },
  }
}

function writeJobMeta(dir: string, id: string, meta: Record<string, unknown>): void {
  const jobs = path.join(dir, "jobs", id)
  mkdirSync(jobs, { recursive: true })
  writeFileSync(
    path.join(jobs, META_FILENAME),
    JSON.stringify({
      id,
      task: "resolver probe",
      cwd: dir,
      model: "fake-model",
      thinking: "off",
      startedAt: "2026-11-23T10:10:10.000Z",
      pid: process.pid,
      ...meta,
    }),
  )
}

function seedProposal(db: DatabaseSync, id: string, status: string): void {
  db.prepare("INSERT INTO proposals(id, branch, base, task, status, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    id,
    `self/${id}`,
    "main",
    "resolver probe",
    status,
    "2026-11-23T10:00:00.000Z",
  )
}

function item(blockedBy: BlockedRef[]): FocusItem {
  return { id: "foc-probe", text: "probe", state: "blocked", updatedAt: "2026-11-23T10:00:00.000Z", blockedBy }
}

test("a focus ref reads the target state and refuses to unlock when the target is gone", () => {
  const h = home()
  try {
    upsertFocus(h.db, { id: "foc-done", text: "done target", state: "done" })
    upsertFocus(h.db, { id: "foc-dropped", text: "dropped target", state: "dropped" })
    upsertFocus(h.db, { id: "foc-doing", text: "doing target", state: "doing" })

    assert.deepEqual(resolveRef(h.db, { kind: "focus", id: "foc-done" }), {
      kind: "focus",
      id: "foc-done",
      met: true,
      detail: "state=done",
    })
    assert.deepEqual(resolveRef(h.db, { kind: "focus", id: "foc-dropped" }), {
      kind: "focus",
      id: "foc-dropped",
      met: true,
      detail: "state=dropped",
    })
    assert.deepEqual(resolveRef(h.db, { kind: "focus", id: "foc-doing" }), {
      kind: "focus",
      id: "foc-doing",
      met: false,
      detail: "state=doing",
    })
    assert.deepEqual(resolveRef(h.db, { kind: "focus", id: "foc-vanished" }), {
      kind: "focus",
      id: "foc-vanished",
      met: false,
      detail: "missing",
    })
  } finally {
    h.close()
  }
})

test("a job ref only clears on a clean exit and reports the exit code", () => {
  const h = home()
  try {
    writeJobMeta(h.dir, "20261123T101010Z-abc123", { exitedAt: "2026-11-23T10:20:00.000Z", code: 7 })
    writeJobMeta(h.dir, "20261123T101011Z-abc123", { exitedAt: "2026-11-23T10:20:00.000Z" })
    writeJobMeta(h.dir, "20261123T101012Z-abc123", {})
    writeJobMeta(h.dir, "20261123T101014Z-abc123", { exitedAt: "2026-11-23T10:20:00.000Z", code: 0 })
    const source = { db: h.db, agentHome: h.dir }

    assert.deepEqual(resolveRef(source, { kind: "job", id: "20261123T101010Z-abc123" }), {
      kind: "job",
      id: "20261123T101010Z-abc123",
      met: false,
      detail: "exit=7",
    })
    assert.deepEqual(resolveRef(source, { kind: "job", id: "20261123T101011Z-abc123" }), {
      kind: "job",
      id: "20261123T101011Z-abc123",
      met: false,
      detail: "exit=?",
    })
    assert.deepEqual(resolveRef(source, { kind: "job", id: "20261123T101014Z-abc123" }), {
      kind: "job",
      id: "20261123T101014Z-abc123",
      met: true,
      detail: "exit=0",
    })
    assert.deepEqual(resolveRef(source, { kind: "job", id: "20261123T101012Z-abc123" }), {
      kind: "job",
      id: "20261123T101012Z-abc123",
      met: false,
      detail: "running",
    })
    assert.deepEqual(resolveRef(source, { kind: "job", id: "20261123T101013Z-abc123" }), {
      kind: "job",
      id: "20261123T101013Z-abc123",
      met: false,
      detail: "missing",
    })
    assert.equal(resolveRef(h.db, { kind: "job", id: "20261123T101010Z-abc123" }).detail, "missing")
  } finally {
    h.close()
  }
})

test("a proposal ref only clears on applied or discarded", () => {
  const h = home()
  try {
    seedProposal(h.db, "prop-applied", "applied")
    seedProposal(h.db, "prop-discarded", "discarded")
    seedProposal(h.db, "prop-open", "open")
    seedProposal(h.db, "prop-failed", "failed")

    assert.deepEqual(resolveRef(h.db, { kind: "proposal", id: "prop-applied" }), {
      kind: "proposal",
      id: "prop-applied",
      met: true,
      detail: "status=applied",
    })
    assert.deepEqual(resolveRef(h.db, { kind: "proposal", id: "prop-discarded" }), {
      kind: "proposal",
      id: "prop-discarded",
      met: true,
      detail: "status=discarded",
    })
    assert.deepEqual(resolveRef(h.db, { kind: "proposal", id: "prop-open" }), {
      kind: "proposal",
      id: "prop-open",
      met: false,
      detail: "status=open",
    })
    assert.deepEqual(resolveRef(h.db, { kind: "proposal", id: "prop-failed" }), {
      kind: "proposal",
      id: "prop-failed",
      met: false,
      detail: "status=failed",
    })
    assert.deepEqual(resolveRef(h.db, { kind: "proposal", id: "prop-gone" }), {
      kind: "proposal",
      id: "prop-gone",
      met: false,
      detail: "missing",
    })
  } finally {
    h.close()
  }
})

test("a user ref never clears itself, whatever clock it is asked about", () => {
  const h = home()
  try {
    const target = item([{ kind: "user", note: "等用户拍板" }])
    const now = Date.now()
    const today = resolveBlocked(h.db, target, now)
    const tenYears = resolveBlocked(h.db, target, now + 10 * 365 * DAY_MS)
    assert.deepEqual(today.blockedBy, [{ kind: "user", id: "等用户拍板", met: false, detail: "等用户拍板" }])
    assert.equal(today.ready, false)
    assert.deepEqual(tenYears.blockedBy, today.blockedBy)
    assert.equal(tenYears.ready, false)
  } finally {
    h.close()
  }
})

test("a signal ref clears only once its until timestamp is due", () => {
  const h = home()
  try {
    const now = Date.parse("2026-11-23T10:00:00.000Z")
    const past = resolveRef(h.db, { kind: "signal", name: "deploy", until: "2026-11-23T09:59:00.000Z" }, now)
    assert.deepEqual(past, { kind: "signal", id: "deploy", met: true, detail: "due" })

    const future = resolveRef(h.db, { kind: "signal", name: "deploy", until: "2026-11-23T10:00:02.500Z" }, now)
    assert.deepEqual(future, { kind: "signal", id: "deploy", met: false, detail: "in 2500ms" })

    const garbage = resolveRef(h.db, { kind: "signal", name: "deploy", until: "not a date" }, now)
    assert.deepEqual(garbage, { kind: "signal", id: "deploy", met: false, detail: "invalid-until" })
  } finally {
    h.close()
  }
})

test("evaluateBlocked is ready only when every declared ref is met", () => {
  const target = item([{ kind: "focus", id: "foc-a" }, { kind: "focus", id: "foc-b" }])
  const met = [
    { kind: "focus" as const, id: "foc-a", met: true, detail: "state=done" },
    { kind: "focus" as const, id: "foc-b", met: true, detail: "state=dropped" },
  ]
  assert.deepEqual(evaluateBlocked(target, met), { ready: true, blockedBy: met })
  assert.deepEqual(evaluateBlocked(item([]), []), { ready: true, blockedBy: [] })

  const half = [met[0], { ...met[1], met: false, detail: "state=doing" }]
  assert.deepEqual(evaluateBlocked(target, half), { ready: false, blockedBy: half })
  assert.deepEqual(evaluateBlocked(target, []), { ready: false, blockedBy: [] })
})

test("a stored blocked_by comes back through the resolver with the same verdict", () => {
  const h = home()
  try {
    upsertFocusStrict(h.db, {
      id: "foc-stored",
      text: "存的 refs",
      state: "blocked",
      why: "等 job",
      blockedBy: [{ kind: "job", id: "20261123T101010Z-abc123" }, { kind: "user", note: "等确认" }],
    })
    const stored = getFocus(h.db, "foc-stored") as FocusItem
    assert.deepEqual(stored.blockedBy, [
      { kind: "job", id: "20261123T101010Z-abc123" },
      { kind: "user", note: "等确认" },
    ])
    const verdict = resolveBlocked({ db: h.db, agentHome: h.dir }, stored)
    assert.equal(verdict.ready, false)
    assert.deepEqual(verdict.blockedBy.map((ref) => [ref.kind, ref.met, ref.detail]), [
      ["job", false, "missing"],
      ["user", false, "等确认"],
    ])

    writeJobMeta(h.dir, "20261123T101010Z-abc123", { exitedAt: "2026-11-23T10:20:00.000Z", code: 0 })
    const afterJob = resolveBlocked({ db: h.db, agentHome: h.dir }, getFocus(h.db, "foc-stored") as FocusItem)
    assert.equal(afterJob.ready, false, "the user ref still holds it")
    assert.deepEqual(afterJob.blockedBy.map((ref) => ref.met), [true, false])
  } finally {
    h.close()
  }
})

test("a question reference keeps its id through a store and a resolve", () => {
  const h = home()
  try {
    upsertFocusStrict(h.db, {
      id: "foc-ask",
      text: "等你回答",
      state: "blocked",
      why: "等你回答",
      blockedBy: [{ kind: "user", id: "ask-abc", note: "要不要 force push" }],
    })
    const stored = getFocus(h.db, "foc-ask") as FocusItem
    assert.deepEqual(stored.blockedBy, [{ kind: "user", id: "ask-abc", note: "要不要 force push" }])
    const verdict = resolveBlocked({ db: h.db, agentHome: h.dir }, stored)
    assert.equal(verdict.ready, false, "an unanswered question holds the item")
    assert.deepEqual(verdict.blockedBy.map((ref) => [ref.kind, ref.id, ref.met]), [["user", "ask-abc", false]])
  } finally {
    h.close()
  }
})

test("garbage blocked_by entries are dropped instead of trusted", () => {
  assert.deepEqual(normalizeBlockedRefs(undefined), [])
  assert.deepEqual(normalizeBlockedRefs("focus"), [])
  assert.deepEqual(normalizeBlockedRefs([null, 1, "focus", [], { kind: "nope", id: "x" }]), [])
  assert.deepEqual(normalizeBlockedRefs([{ kind: "focus" }, { kind: "user" }, { kind: "signal", name: "s" }]), [])
  assert.deepEqual(
    normalizeBlockedRefs([
      { kind: "focus", id: " foc-a " },
      { kind: "focus", id: "foc-a" },
      { kind: "job", id: "20261123T101010Z-abc123" },
      { kind: "user", note: "等确认", id: "ignored" },
      { kind: "signal", name: "deploy", until: "2026-11-24T00:00:00.000Z", extra: 1 },
    ]),
    [
      { kind: "focus", id: "foc-a" },
      { kind: "job", id: "20261123T101010Z-abc123" },
      { kind: "user", note: "等确认", id: "ignored" },
      { kind: "signal", name: "deploy", until: "2026-11-24T00:00:00.000Z" },
    ],
  )
  assert.deepEqual(normalizeBlockedRefs([{ kind: "focus", id: "foc-a", id2: "x" }]), [{ kind: "focus", id: "foc-a" }])
})

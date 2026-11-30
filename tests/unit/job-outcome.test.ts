import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getFocus, upsertFocusStrict } from "../../src/memory/focus.ts"
import {
  OUTCOME_FILENAME,
  LOG_FILENAME,
  META_FILENAME,
  jobsDir,
  readJobOutcome,
  writeJobOutcome,
} from "../../src/jobs/store.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { jobRecordFromView, listJobRecords, syncJobRecord } from "../../src/jobs/records.ts"
import { FOCUS_OUTCOME_MARKER, focusOutcomeTaskLines, schedulerWorkerTask } from "../../src/server/scheduler.ts"
import { parseFocusOutcome } from "../../src/server/focus-outcome.ts"
import { settleJobFocus } from "../../src/server/server.ts"

const JOB_ID = "20261128T014359Z-abc123"

function home(): string {
  return mkdtempSync(path.join(tmpdir(), "ctrl-job-outcome-"))
}

function seedJob(dir: string, log: string): void {
  mkdirSync(path.join(jobsDir(dir), JOB_ID), { recursive: true })
  writeFileSync(path.join(jobsDir(dir), JOB_ID, LOG_FILENAME), log)
  writeFileSync(
    path.join(jobsDir(dir), JOB_ID, META_FILENAME),
    JSON.stringify({
      id: JOB_ID,
      task: "自动派单：focus foc-review",
      cwd: "/tmp",
      model: "fake-model",
      thinking: "max",
      pid: 1,
      focusId: "foc-review",
    }),
  )
}

function jobView(overrides: Partial<JobView> = {}): JobView {
  return {
    id: JOB_ID,
    task: "自动派单：focus foc-review",
    cwd: "/tmp",
    model: "fake-model",
    thinking: "max",
    pid: 1,
    state: "exited",
    startedAt: "2026-11-28T01:43:59.000Z",
    elapsedMs: 1_500,
    code: 0,
    focusId: "foc-review",
    ...overrides,
  }
}

test("the outcome file round-trips and a broken one is ignored", () => {
  const dir = home()
  try {
    const written = writeJobOutcome(dir, JOB_ID, { state: "done", detail: "  npm   test 全绿  ", step: "verify" })
    assert.deepEqual(
      { state: written?.state, detail: written?.detail, step: written?.step },
      { state: "done", detail: "npm test 全绿", step: "verify" },
    )
    assert.deepEqual(readJobOutcome(dir, JOB_ID), written)

    writeFileSync(path.join(jobsDir(dir), JOB_ID, OUTCOME_FILENAME), "{not json")
    assert.equal(readJobOutcome(dir, JOB_ID), undefined)

    writeFileSync(path.join(jobsDir(dir), JOB_ID, OUTCOME_FILENAME), JSON.stringify({ state: "maybe" }))
    assert.equal(readJobOutcome(dir, JOB_ID), undefined, "an unknown state is not an outcome")
    assert.equal(readJobOutcome(dir, "nope"), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the settlement prefers outcome.json over the log it was printed into", () => {
  const dir = home()
  const db = openMemoryDb(":memory:")
  try {
    seedJob(dir, `${FOCUS_OUTCOME_MARKER}: dropped — 日志说做不了\n`)
    upsertFocusStrict(db, { id: "foc-review", text: "跑一遍", accept: "跑完", state: "review" })
    writeJobOutcome(dir, JOB_ID, { state: "done", detail: "结构化结论赢了" })

    const settled = settleJobFocus({ db, agentHome: dir, job: jobView() })
    assert.equal(settled?.state, "done", "the structured outcome wins over the log")
    assert.ok((getFocus(db, "foc-review")?.evidence ?? []).includes("结构化结论赢了"))
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("without an outcome file the log is still parsed", () => {
  const dir = home()
  const db = openMemoryDb(":memory:")
  try {
    seedJob(dir, "干活\nFOCUS_OUTCOME: dropped — 环境里没有 pi 二进制\n")
    upsertFocusStrict(db, { id: "foc-review", text: "跑一遍", accept: "跑完", state: "review" })
    const settled = settleJobFocus({ db, agentHome: dir, job: jobView({ state: "failed", code: 1 }) })
    assert.equal(settled?.state, "dropped")
    assert.equal(settled?.reason, "环境里没有 pi 二进制")
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the task book template lines are not mistaken for a report", () => {
  const task = schedulerWorkerTask({
    id: "foc-review",
    text: "把 pump 改成直接派 worker",
    state: "open",
    updatedAt: "2026-11-20T00:00:00.000Z",
  })
  assert.match(task, /收尾（必须做）/u)
  assert.equal(parseFocusOutcome(task), undefined, "the echoed task book says nothing about the work")
  for (const line of focusOutcomeTaskLines()) {
    if (!line.includes(FOCUS_OUTCOME_MARKER)) continue
    assert.equal(parseFocusOutcome(line), undefined, `template line is ignored: ${line}`)
  }
  assert.deepEqual(parseFocusOutcome(`${task}\n${FOCUS_OUTCOME_MARKER}: done — 改了 schedular.ts`), {
    outcome: "done",
    detail: "改了 schedular.ts",
  })
})

test("every settled job is mirrored into the jobs table without touching meta.json", () => {
  const dir = home()
  const db = openMemoryDb(":memory:")
  try {
    seedJob(dir, "done\n")
    upsertFocusStrict(db, { id: "foc-review", text: "跑一遍", accept: "跑完", state: "review" })
    settleJobFocus({ db, agentHome: dir, job: jobView() })

    const rows = listJobRecords(db)
    assert.equal(rows.length, 1)
    assert.deepEqual(
      { id: rows[0]?.id, state: rows[0]?.state, focus: rows[0]?.focusId, code: rows[0]?.code },
      { id: JOB_ID, state: "exited", focus: "foc-review", code: 0 },
    )
    assert.deepEqual(listJobRecords(db, { focusId: "foc-review" }).map((row) => row.id), [JOB_ID])
    assert.deepEqual(listJobRecords(db, { focusId: "foc-other" }), [])

    const meta = JSON.parse(
      readFileSync(path.join(jobsDir(dir), JOB_ID, META_FILENAME), "utf8"),
    ) as Record<string, unknown>
    assert.deepEqual(Object.keys(meta).sort(), ["cwd", "focusId", "id", "model", "pid", "task", "thinking"])
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("syncJobRecord is idempotent, keeps the newest state and preserves earlier metadata columns", () => {
  const db = openMemoryDb(":memory:")
  try {
    const first = jobRecordFromView(jobView({ state: "running" }), {
      repo: "/repo/ctrl",
      dispatchKind: "self_edit",
      queuedAt: 1700000000000,
    })
    syncJobRecord(db, first)
    syncJobRecord(db, jobRecordFromView(jobView({ state: "exited" })))
    const rows = listJobRecords(db)
    assert.equal(rows.length, 1, "the same job id is one row")
    assert.equal(rows[0]?.state, "exited")
    assert.equal(rows[0]?.repo, "/repo/ctrl")
    assert.equal(rows[0]?.dispatchKind, "self_edit")
    assert.equal(rows[0]?.queuedAt, 1700000000000)
    assert.equal(listJobRecords(db, { limit: 1 }).length, 1)
    assert.deepEqual(listJobRecords(db, { state: "running" }), [])
  } finally {
    db.close()
  }
})

test("settleJobFocus still settles the focus if the jobs mirror table is unavailable", () => {
  const dir = home()
  const db = openMemoryDb(":memory:")
  try {
    seedJob(dir, "FOCUS_OUTCOME: done 实测全绿\n")
    upsertFocusStrict(db, { id: "foc-review", text: "跑一遍", accept: "跑完", state: "review" })
    db.exec("DROP TABLE jobs")
    const settled = settleJobFocus({ db, agentHome: dir, job: jobView() })
    assert.equal(settled?.state, "done")
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

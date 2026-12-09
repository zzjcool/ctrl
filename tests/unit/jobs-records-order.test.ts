import assert from "node:assert/strict"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { listJobRecords, syncJobRecord, type JobRecord } from "../../src/jobs/records.ts"

const STAMP = "2026-12-10T01:30:43.000Z"

function record(id: string): JobRecord {
  return {
    id,
    state: "exited",
    task: `task ${id}`,
    cwd: "/tmp/ctrl",
    model: "m",
    startedAt: STAMP,
    elapsedMs: 0,
    updatedAt: STAMP,
  }
}

function seeded(ids: readonly string[]) {
  const db = openMemoryDb(":memory:")
  for (const id of ids) syncJobRecord(db, record(id))
  return db
}

test("jobs started in the same millisecond come back in insertion order, not id order", () => {
  const db = seeded(["job-1kz9q0-z", "job-1kz9q0-a", "job-1kz9q0-m", "job-1kz9q0-b"])
  try {
    assert.deepEqual(
      listJobRecords(db).map((job) => job.id),
      ["job-1kz9q0-b", "job-1kz9q0-m", "job-1kz9q0-a", "job-1kz9q0-z"],
      "every row shares one started_at, so insertion order is the only truth",
    )
  } finally {
    db.close()
  }
})

test("pages over rows started in the same millisecond neither drop nor repeat a job", () => {
  const ids = ["job-1kz9q0-z", "job-1kz9q0-a", "job-1kz9q0-m", "job-1kz9q0-b", "job-1kz9q0-c"]
  const db = seeded(ids)
  try {
    const first = listJobRecords(db, { limit: 2 })
    const second = listJobRecords(db, { limit: 2, offset: 2 })
    const third = listJobRecords(db, { limit: 2, offset: 4 })
    assert.deepEqual(first.map((job) => job.id), ["job-1kz9q0-c", "job-1kz9q0-b"])
    assert.deepEqual(second.map((job) => job.id), ["job-1kz9q0-m", "job-1kz9q0-a"])
    assert.deepEqual(third.map((job) => job.id), ["job-1kz9q0-z"])
    const walked = [...first, ...second, ...third].map((job) => job.id)
    assert.deepEqual(walked, [...ids].reverse(), "three pages cover all five jobs newest first")
    assert.equal(new Set(walked).size, ids.length, "no job appears on two pages")
  } finally {
    db.close()
  }
})

test("a second write that only updates a job keeps its original place", () => {
  const db = seeded(["job-1kz9q0-z", "job-1kz9q0-a"])
  try {
    syncJobRecord(db, { ...record("job-1kz9q0-z"), state: "running", elapsedMs: 1200 })
    assert.deepEqual(
      listJobRecords(db).map((job) => [job.id, job.state]),
      [
        ["job-1kz9q0-a", "exited"],
        ["job-1kz9q0-z", "running"],
      ],
      "an update does not move a job ahead of the one inserted after it",
    )
  } finally {
    db.close()
  }
})

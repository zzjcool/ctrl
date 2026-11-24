import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT, listJobs } from "../../src/jobs/store.ts"
import { clampListLimit, clampListOffset } from "../../src/server/job-routes.ts"

test("a bad or missing limit falls back instead of returning everything", () => {
  assert.equal(clampListLimit(null), DEFAULT_LIST_LIMIT)
  assert.equal(clampListLimit("0"), DEFAULT_LIST_LIMIT)
  assert.equal(clampListLimit("-5"), DEFAULT_LIST_LIMIT)
  assert.equal(clampListLimit("nonsense"), DEFAULT_LIST_LIMIT)
  assert.equal(clampListLimit("7"), 7)
  assert.equal(clampListLimit(String(MAX_LIST_LIMIT + 1)), MAX_LIST_LIMIT, "one request cannot ask for the whole history")
})

test("a negative offset is zero, and a page steps forward without dropping the tail", async () => {
  assert.equal(clampListOffset("-1"), 0)
  assert.equal(clampListOffset("nonsense"), 0)
  assert.equal(clampListOffset("40"), 40)

  const home = await mkdtemp(path.join(tmpdir(), "ctrl-jobs-page-"))
  for (let index = 0; index < 5; index += 1) {
    const id = `2026010${index}T000000Z-page0${index}`
    const dir = path.join(home, "jobs", id)
    await mkdir(dir, { recursive: true })
    await writeFile(
      path.join(dir, "meta.json"),
      JSON.stringify({ id, task: `task ${index}`, cwd: home, model: "m", thinking: "off", startedAt: `2026-01-0${index + 1}T00:00:00.000Z`, exitedAt: `2026-01-0${index + 1}T00:01:00.000Z`, code: 0, pid: 1 }),
    )
  }

  const first = listJobs(home, { limit: 2 })
  const second = listJobs(home, { limit: 2, offset: 2 })
  assert.equal(first.length, 2)
  assert.equal(second.length, 2)
  assert.deepEqual(
    first.map((job) => job.id),
    ["20260104T000000Z-page04", "20260103T000000Z-page03"],
    "newest first",
  )
  assert.deepEqual(second.map((job) => job.id), ["20260102T000000Z-page02", "20260101T000000Z-page01"])
  assert.equal(first.length + second.length, 4, "two pages of two cover four of five jobs")
})

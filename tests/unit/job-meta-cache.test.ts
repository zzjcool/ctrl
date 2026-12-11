import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import {
  __resetJobMetaCacheForTests,
  jobMetaCacheSize,
  jobPaths,
  jobsByFocus,
  listJobs,
  readJobMetaCached,
  updateJobMeta,
  writeJobMeta,
} from "../../src/jobs/store.ts"
import { rmTreeSync } from "../support/scratch.ts"

const ID = "20260101T000000Z-cache1"

const OTHER = "20260102T000000Z-cache2"

const scratch: string[] = []

after(() => {
  __resetJobMetaCacheForTests()
  for (const dir of scratch.splice(0)) rmTreeSync(dir)
})

function makeHome(): string {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-meta-cache-"))
  scratch.push(home)
  __resetJobMetaCacheForTests()
  return home
}

function seed(home: string, id: string, task: string, focusId?: string): void {
  writeJobMeta(home, {
    id,
    task,
    cwd: "/w",
    model: "m",
    thinking: "",
    pid: 0,
    startedAt: "2026-01-01T00:00:00.000Z",
    ...(focusId === undefined ? {} : { focusId }),
  })
}

test("a cached meta is served only while the file on disk stays the same", () => {
  const home = makeHome()
  seed(home, ID, "first")
  assert.equal(readJobMetaCached(home, ID)?.task, "first")
  assert.equal(readJobMetaCached(home, ID)?.task, "first", "the second read comes from the cache")
  assert.equal(jobMetaCacheSize(), 1)

  updateJobMeta(home, ID, { task: "second, and a good deal longer than the first" })
  assert.equal(readJobMetaCached(home, ID)?.task, "second, and a good deal longer than the first")

  const file = jobPaths(home, ID).metaPath
  const record = JSON.parse(readFileSync(file, "utf8"))
  record.task = "third"
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, "utf8")
  assert.equal(readJobMetaCached(home, ID)?.task, "third", "a write that keeps the inode is still seen")
})

test("a directory without a meta never caches a miss", () => {
  const home = makeHome()
  assert.equal(readJobMetaCached(home, ID), undefined)
  assert.equal(jobMetaCacheSize(), 0, "a miss is not worth a cache entry")
  seed(home, ID, "arrived late")
  assert.equal(readJobMetaCached(home, ID)?.task, "arrived late")
  rmSync(jobPaths(home, ID).metaPath, { force: true })
  assert.equal(readJobMetaCached(home, ID), undefined, "a deleted meta reads as gone")
  assert.equal(existsSync(jobPaths(home, ID).metaPath), false)
})

test("listJobs and jobsByFocus hand out the same numbers a full read would", () => {
  const home = makeHome()
  seed(home, ID, "with a focus", "foc-one")
  seed(home, OTHER, "no focus")
  const first = listJobs(home, { limit: 0 })
  assert.equal(first.length, 2)
  assert.deepEqual(first.map((job) => job.id).sort(), [ID, OTHER].sort())
  assert.equal(jobsByFocus(home).get("foc-one")?.length, 1)

  updateJobMeta(home, OTHER, { focusId: "foc-one" })
  assert.equal(jobsByFocus(home).get("foc-one")?.length, 2, "a patched focus shows up in the next read")
  const second = listJobs(home, { limit: 0 })
  assert.equal(second.length, 2)
  assert.equal(second.filter((job) => job.focusId === "foc-one").length, 2)
  assert.equal(jobMetaCacheSize(), 2, "one entry per meta file")

  writeFileSync(jobPaths(home, OTHER).metaPath, "{}\n", "utf8")
  assert.equal(listJobs(home, { limit: 0 }).length, 1, "a meta that no longer parses drops out")
})

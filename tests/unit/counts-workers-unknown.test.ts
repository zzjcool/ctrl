import assert from "node:assert/strict"
import { test } from "node:test"
import { runningWorkers } from "../../src/server/agent-routes.ts"
import { readCounts } from "../../src/server/counts-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"

function unreadable(): never {
  throw new Error("the live job sources are unreadable")
}

function ids(values: string[]): () => Set<string> {
  return () => new Set(values)
}

function context(spawned: () => Set<string>, attached: () => string[]): AppContext {
  return {
    jobs: { liveJobIds: spawned },
    liveJobs: { jobs: attached },
    memory: { handle: unreadable },
  } as unknown as AppContext
}

test("a worker count no source could read is unknown, never a zero", () => {
  const ctx = context(unreadable, unreadable)
  const { workers, memories } = readCounts(ctx)
  assert.equal(workers.known, false, "two unreadable sources are not a measurement")
  assert.equal(workers.count, null, "an unknown count carries no number at all, so nothing can paint a 0")
  assert.notEqual(workers.count, 0, "an unreadable worker count must not look like zero")
  assert.equal(runningWorkers(ctx), 0, "the jobs.running field keeps its bare number shape")
  assert.equal(memories.known, false, "an unreadable memory db is unknown too")
  assert.equal(memories.count, null, "and it carries no number, so the rail paints a dash")
})

test("one unreadable source leaves the other source's ids as the count", () => {
  const spawnedUnreadable = context(unreadable, () => ["a", "b"])
  assert.deepEqual(readCounts(spawnedUnreadable).workers, { count: 2, known: true })

  const attachedUnreadable = context(ids(["a"]), unreadable)
  assert.deepEqual(readCounts(attachedUnreadable).workers, { count: 1, known: true })
})

test("two readable sources still count their union once", () => {
  const ctx = context(ids(["a", "b"]), () => ["b", "c"])
  assert.deepEqual(readCounts(ctx).workers, { count: 3, known: true }, "a and b overlap, so the union is three")
  assert.equal(runningWorkers(ctx), 3)
})

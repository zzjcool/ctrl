import assert from "node:assert/strict"
import { test } from "node:test"
import { runningWorkers } from "../../src/server/agent-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"

function context(spawned: string[], attached: string[]): AppContext {
  return {
    jobs: {
      liveJobIds: () => new Set(spawned),
      livePids: () => new Set([11, 22]),
    },
    liveJobs: { jobs: () => attached, stop: () => {} },
  } as unknown as AppContext
}

test("a job both spawned here and seen by the attach poller counts once", () => {
  assert.equal(runningWorkers(context(["a"], ["a"])), 1)
  assert.equal(runningWorkers(context(["a", "b"], ["a", "b"])), 2)
})

test("spawned and attached jobs are unioned by id", () => {
  assert.equal(runningWorkers(context(["a"], ["b"])), 2)
  assert.equal(runningWorkers(context([], ["b", "c"])), 2)
  assert.equal(runningWorkers(context(["a", "b"], [])), 2)
})

test("no attach handle counts only the spawned jobs", () => {
  const ctx = { jobs: { liveJobIds: () => new Set(["a", "b"]) } } as unknown as AppContext
  assert.equal(runningWorkers(ctx), 2)
})

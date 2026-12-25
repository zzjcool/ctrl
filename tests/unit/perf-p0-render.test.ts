import assert from "node:assert/strict"
import { test } from "node:test"
import { loadApp } from "./app-module.ts"

const app = await loadApp()
const jobs = (await import(new URL("../../src/web/public/jobs.js", import.meta.url).href)) as Record<string, any>

test("identical job snapshots skip the focus card rerender while a worker state change repaints", () => {
  let calls = 0
  jobs.wireJobs({ updateHead: () => undefined, scheduleStickToBottom: () => undefined, renderFocusCards: () => { calls += 1 } })
  const payload = { jobs: [{ id: "job-1", state: "running", task: "build", focusId: "foc-1", elapsedMs: 10 }], focusActors: [] }
  assert.equal(jobs.applyJobs(payload), true)
  assert.equal(calls, 1)
  assert.equal(jobs.applyJobs({ jobs: [{ ...payload.jobs[0], elapsedMs: 4500 }], focusActors: [] }), true)
  assert.equal(calls, 1, "elapsed drift alone never rebuilds the focus cards")
  assert.equal(jobs.applyJobs({ jobs: [{ ...payload.jobs[0], state: "exited", code: 0 }], focusActors: [] }), true)
  assert.equal(calls, 2, "a worker state change repaints the card")
  assert.equal(typeof app.refreshFocus, "function")
})

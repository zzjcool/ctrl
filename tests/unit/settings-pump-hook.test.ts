import assert from "node:assert/strict"
import { after, afterEach, beforeEach, test } from "node:test"
import type { TestContext } from "node:test"
import { countQueuedJobs } from "../../src/jobs/runner.ts"
import { countRunning, readJob } from "../../src/jobs/store.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { pumpQueueOnSettingsChange } from "../../src/server/server.ts"
import { onSettingsChange, setSettings } from "../../src/settings/settings.ts"
import { cleanupHomes, fakeProcs, makeHome, makeRunner, seedJob, stubSpawn } from "./jobs-runner-harness.ts"
import { resetSettings, seedSettings } from "./settings-harness.ts"

const START = Date.parse("2026-11-24T12:00:00.000Z")

after(async () => {
  await cleanupHomes()
})

beforeEach(() => {
  resetSettings()
})

afterEach(() => {
  onSettingsChange(undefined)
})

function writeSettings(patch: Record<string, number>): void {
  const db = openMemoryDb(":memory:")
  try {
    setSettings(db, patch)
  } finally {
    db.close()
  }
}

test("raising focusMaxPerFocus starts queued jobs without waiting for any worker to exit", async (t: TestContext) => {
  const home = await makeHome("settings-pump-hook")
  const alive = fakeProcs(t, [7_800_001, 7_800_002])
  const first = await seedJob(home, "20261124T131001Z-run001", START, { pid: 7_800_001, focusId: "foc-pump" })
  const second = await seedJob(home, "20261124T131002Z-run002", START, { pid: 7_800_002, focusId: "foc-pump" })
  const oldest = await seedJob(home, "20261124T131003Z-que001", START, { pid: 0, queuedAt: START + 1_000, focusId: "foc-pump" })
  const later = await seedJob(home, "20261124T131004Z-que002", START, { pid: 0, queuedAt: START + 2_000, focusId: "foc-pump" })

  seedSettings({ focusMaxPerFocus: 2 })
  const runner = makeRunner(home)
  stubSpawn(runner, home, alive, 7_800_100)
  pumpQueueOnSettingsChange(runner)

  assert.equal(countRunning(home), 2, "the cap of two holds both waiting jobs")
  assert.equal(countQueuedJobs(home), 2)
  assert.equal(readJob(home, first)?.state, "running")
  assert.equal(readJob(home, second)?.state, "running")
  assert.equal(readJob(home, oldest)?.state, "queued")
  assert.equal(readJob(home, later)?.state, "queued")

  writeSettings({ focusMaxPerFocus: 4 })

  assert.equal(runner.focusMaxPerFocus, 4, "the runner reads the new cap straight from the settings cache")
  assert.equal(countRunning(home), 4, "both queued jobs start on the settings write alone")
  assert.equal(countQueuedJobs(home), 0)
  assert.equal(readJob(home, oldest)?.state, "running", "the oldest queued job moved first")
  assert.equal(readJob(home, later)?.state, "running", "the newer queued job moved too")
  assert.equal(alive.has(7_800_001), true, "neither worker that was already running was touched")
  assert.equal(alive.has(7_800_002), true)
})

test("a settings write that changes nothing pumps nothing", async (t: TestContext) => {
  const home = await makeHome("settings-pump-quiet")
  const alive = fakeProcs(t, [7_810_001])
  await seedJob(home, "20261124T132001Z-run001", START, { pid: 7_810_001, focusId: "foc-quiet" })
  await seedJob(home, "20261124T132002Z-que001", START, { pid: 0, queuedAt: START + 1_000, focusId: "foc-quiet" })

  seedSettings({ focusMaxPerFocus: 1 })
  const runner = makeRunner(home)
  stubSpawn(runner, home, alive, 7_810_100)
  pumpQueueOnSettingsChange(runner)
  assert.equal(countQueuedJobs(home), 1)

  writeSettings({ focusMaxPerFocus: 1 })

  assert.equal(countQueuedJobs(home), 1, "the same value is not a change")
  assert.equal(countRunning(home), 1)
})

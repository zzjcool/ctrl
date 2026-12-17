import assert from "node:assert/strict"
import { utimes, writeFile } from "node:fs/promises"
import { after, beforeEach, test } from "node:test"
import type { TestContext } from "node:test"
import {
  DEFAULT_JOB_TIMEOUT_MINUTES,
  DEFAULT_MAX_QUEUED_JOBS,
  DEFAULT_STALL_MINUTES,
  STALL_GRACE_MS,
  countQueuedJobs,
} from "../../src/jobs/runner.ts"
import { countRunning, jobPaths, readJob } from "../../src/jobs/store.ts"
import { DEFAULT_FOCUS_MAX_PER_FOCUS_SUBAGENTS } from "../../src/settings/defaults.ts"
import { getIntSetting } from "../../src/settings/settings.ts"
import {
  cleanupHomes,
  fakeProcs,
  makeHome,
  makeRunner,
  seedJob,
  stubSpawn,
} from "./jobs-runner-harness.ts"
import { resetSettings, seedSettings } from "./settings-harness.ts"

const START = Date.parse("2026-11-24T12:00:00.000Z")

after(async () => {
  await cleanupHomes()
})

beforeEach(() => {
  resetSettings()
})

test("raising focusMaxPerFocus starts queued workers on the runner that was already built", async (t: TestContext) => {
  const home = await makeHome("settings-core-workers")
  const alive = fakeProcs(t, [7_100_001, 7_100_002, 7_100_003])
  await seedJob(home, "20261124T120001Z-wrk001", START, { pid: 7_100_001, focusId: "foc-a" })
  await seedJob(home, "20261124T120002Z-wrk002", START, { pid: 7_100_002, focusId: "foc-a" })
  await seedJob(home, "20261124T120003Z-wrk003", START, { pid: 7_100_003, focusId: "foc-a" })

  seedSettings({ focusMaxPerFocus: 3 })
  const runner = makeRunner(home)
  stubSpawn(runner, home, alive, 7_100_100)

  const fourth = runner.delegate({ task: "the fourth worker", focusId: "foc-a" }, home)
  assert.equal(fourth.state, "queued", fourth.output)
  assert.equal(countRunning(home), 3, "the cap of three still holds the fourth job back")

  seedSettings({ focusMaxPerFocus: 5 })
  assert.deepEqual(runner.pumpQueue(), [String(fourth.id)], "raising the cap starts the queued worker")
  const fifth = runner.delegate({ task: "the fifth worker", focusId: "foc-a" }, home)
  assert.equal(fifth.state, "running", fifth.output)
  assert.equal(countRunning(home), 5, "one new worker starts without rebuilding the runner")
})

test("queued jobs start on the next pump at the new focusMaxPerFocus", async (t: TestContext) => {
  const home = await makeHome("settings-core-pump")
  const alive = fakeProcs(t, [7_200_001, 7_200_002, 7_200_003])
  await seedJob(home, "20261124T121001Z-run001", START, { pid: 7_200_001, focusId: "foc-a" })
  await seedJob(home, "20261124T121002Z-run002", START, { pid: 7_200_002, focusId: "foc-a" })
  await seedJob(home, "20261124T121003Z-run003", START, { pid: 7_200_003, focusId: "foc-a" })
  const oldest = await seedJob(home, "20261124T121004Z-que001", START, { pid: 0, queuedAt: START + 1_000, focusId: "foc-a" })
  const later = await seedJob(home, "20261124T121005Z-que002", START, { pid: 0, queuedAt: START + 2_000, focusId: "foc-a" })

  seedSettings({ focusMaxPerFocus: 3 })
  const runner = makeRunner(home)
  stubSpawn(runner, home, alive, 7_200_100)
  assert.equal(countQueuedJobs(home), 2)
  assert.deepEqual(runner.pumpQueue(), [], "the old cap of three has no room")

  seedSettings({ focusMaxPerFocus: 5 })
  assert.deepEqual(runner.pumpQueue(), [oldest, later], "the next pump starts both, oldest first")
  assert.equal(countQueuedJobs(home), 0)
  assert.equal(countRunning(home), 5)
})

test("excess workers queue without a queue-size refusal even when maxQueuedJobs is 0", async (t: TestContext) => {
  const home = await makeHome("settings-core-noqueue")
  fakeProcs(t, [7_300_001, 7_300_002, 7_300_003])
  await seedJob(home, "20261124T122001Z-run001", START, { pid: 7_300_001, focusId: "foc-a" })
  await seedJob(home, "20261124T122002Z-run002", START, { pid: 7_300_002, focusId: "foc-a" })
  await seedJob(home, "20261124T122003Z-run003", START, { pid: 7_300_003, focusId: "foc-a" })

  seedSettings({ focusMaxPerFocus: 3, maxQueuedJobs: 0 })
  const runner = makeRunner(home)
  const queued = runner.delegate({ task: "the one too many", focusId: "foc-a" }, home)
  assert.equal(queued.ok, true, queued.output)
  assert.equal(queued.state, "queued")
  assert.ok(queued.id !== undefined)
  assert.equal(countQueuedJobs(home), 1, "the worker waits for a focus slot")
  assert.equal(countRunning(home), 3)
})

test("jobTimeoutMinutes 0 leaves a job that has been running for hours alone", async (t: TestContext) => {
  const home = await makeHome("settings-core-notimeout")
  const alive = fakeProcs(t, [7_400_001])
  const id = await seedJob(home, "20261124T123001Z-lon001", START, { pid: 7_400_001 })
  const now = START + 3 * 60 * 60_000

  seedSettings({ jobTimeoutMinutes: 0 })
  const runner = makeRunner(home)
  assert.deepEqual(await runner.sweepTimeouts(now), [], "0 turns the hard timeout off")
  assert.equal(readJob(home, id)?.state, "running")

  seedSettings({ jobTimeoutMinutes: 30 })
  assert.deepEqual(await runner.sweepTimeouts(now), [id], "the same job dies once a limit is back")
  assert.equal(readJob(home, id)?.state, "killed")
  assert.equal(alive.has(7_400_001), false, "the worker was signalled exactly once")
})

test("stallMinutes 0 leaves a job whose log has been quiet for an hour alone", async (t: TestContext) => {
  const home = await makeHome("settings-core-nostall")
  const alive = fakeProcs(t, [7_500_001])
  const startedAt = START - 60 * 60_000
  const id = await seedJob(home, "20261124T124001Z-qut001", startedAt, { pid: 7_500_001 })
  const logPath = jobPaths(home, id).logPath
  await writeFile(logPath, "quiet for an hour\n")
  const quietSince = new Date(startedAt)
  await utimes(logPath, quietSince, quietSince)

  seedSettings({ stallMinutes: 0 })
  const runner = makeRunner(home)
  assert.deepEqual(await runner.sweepStalls(START), [], "0 turns the stall guard off")
  assert.equal(readJob(home, id)?.state, "running")

  seedSettings({ stallMinutes: 8 })
  assert.deepEqual(await runner.sweepStalls(START), [id], "eight quiet minutes kill the same job")
  assert.equal(readJob(home, id)?.state, "killed")
  assert.equal(alive.has(7_500_001), false, "the worker was signalled exactly once")
})

test("getIntSetting answers the code constants before any settings are loaded", async () => {
  resetSettings()
  assert.equal(getIntSetting("focusMaxPerFocus"), DEFAULT_FOCUS_MAX_PER_FOCUS_SUBAGENTS)
  assert.equal(getIntSetting("maxQueuedJobs"), DEFAULT_MAX_QUEUED_JOBS)
  assert.equal(getIntSetting("jobTimeoutMinutes"), DEFAULT_JOB_TIMEOUT_MINUTES)
  assert.equal(getIntSetting("stallMinutes"), DEFAULT_STALL_MINUTES)
  assert.equal(getIntSetting("stallGraceMs"), STALL_GRACE_MS)

  const runner = makeRunner(await makeHome("settings-core-defaults"))
  assert.equal(runner.focusMaxPerFocus, DEFAULT_FOCUS_MAX_PER_FOCUS_SUBAGENTS)
  assert.equal(runner.maxQueuedJobs, DEFAULT_MAX_QUEUED_JOBS)
  assert.equal(runner.jobTimeoutMinutes, DEFAULT_JOB_TIMEOUT_MINUTES)
  assert.equal(runner.stallMinutes, DEFAULT_STALL_MINUTES)
  assert.equal(runner.jobTimeoutMs, DEFAULT_JOB_TIMEOUT_MINUTES * 60_000)
  assert.equal(runner.stallMs, DEFAULT_STALL_MINUTES * 60_000)
})

test("lowering jobTimeoutMinutes kills a job that is already past the new limit", async (t: TestContext) => {
  const home = await makeHome("settings-core-shorter")
  fakeProcs(t, [7_600_001])
  const startedAt = START - 10 * 60_000
  const id = await seedJob(home, "20261124T125001Z-ten001", startedAt, { pid: 7_600_001 })

  seedSettings({ jobTimeoutMinutes: 30 })
  const runner = makeRunner(home)
  assert.deepEqual(await runner.sweepTimeouts(START), [], "ten minutes is inside the old thirty")
  assert.equal(readJob(home, id)?.state, "running")

  seedSettings({ jobTimeoutMinutes: 5 })
  assert.deepEqual(await runner.sweepTimeouts(START), [id], "the new five minute limit kills it at the next sweep")
  assert.equal(readJob(home, id)?.state, "killed")
})

test("stallGraceMs 0 drops the grace that protects a young job", async (t: TestContext) => {
  const home = await makeHome("settings-core-grace")
  fakeProcs(t, [7_700_001])
  const id = await seedJob(home, "20261124T126001Z-yng001", START - 10_000, { pid: 7_700_001 })
  const logPath = jobPaths(home, id).logPath
  await writeFile(logPath, "nothing for an hour\n")
  const quietSince = new Date(START - 60 * 60_000)
  await utimes(logPath, quietSince, quietSince)

  seedSettings({ stallMinutes: 8, stallGraceMs: STALL_GRACE_MS })
  const runner = makeRunner(home)
  assert.deepEqual(await runner.sweepStalls(START), [], "the two minute grace covers a ten second old job")

  seedSettings({ stallGraceMs: 0 })
  assert.deepEqual(await runner.sweepStalls(START), [id], "with no grace the quiet log is enough")
  assert.equal(readJob(home, id)?.state, "killed")
})

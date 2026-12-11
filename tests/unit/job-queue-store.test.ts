import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { attachLiveJobs } from "../../src/jobs/attach.ts"
import { ORPHAN_REASON, reconcileOrphanedJobs } from "../../src/jobs/reconcile.ts"
import { deriveState, isProcessAlive, isQueuedJob, jobPaths, readJob, readJobMeta, writeJobMeta } from "../../src/jobs/store.ts"
import type { JobMeta } from "../../src/jobs/store.ts"
import { rmTree } from "../support/scratch.ts"

const QUEUED_AT = Date.parse("2026-11-24T09:00:00.000Z")
const STARTED_AT = "2026-11-24T09:00:00.000Z"
const SPAWNED_AT = "2026-11-24T09:00:02.000Z"

const QUEUED_ID = "20261124T090000Z-queue1"
const RUNNING_ID = "20261124T090001Z-run001"
const FINISHED_ID = "20261124T090002Z-done01"

const scratch: string[] = []

after(async () => {
  for (const dir of scratch) await rmTree(dir)
})

async function makeAgentHome(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `ctrl-${prefix}-`))
  scratch.push(dir)
  return dir
}

function deadPid(): number {
  for (let pid = 900_600; pid < 901_000; pid += 1) {
    if (!isProcessAlive(pid)) return pid
  }
  throw new Error("no dead pid in the scanned range")
}

async function seedJob(home: string, id: string, meta: Partial<JobMeta> = {}): Promise<string> {
  await mkdir(jobPaths(home, id).dir, { recursive: true })
  writeJobMeta(home, {
    id,
    task: `seeded ${id}`,
    cwd: home,
    model: "test-model",
    thinking: "max",
    pid: 0,
    ...meta,
  })
  return id
}

async function rawMeta(home: string, id: string): Promise<string> {
  return await readFile(jobPaths(home, id).metaPath, "utf8")
}

test("writeJobMeta persists queuedAt and readJobMeta reads it back", async () => {
  const home = await makeAgentHome("queue-store")
  const id = await seedJob(home, QUEUED_ID, { queuedAt: QUEUED_AT })
  const meta = readJobMeta(home, id)
  assert.equal(meta?.queuedAt, QUEUED_AT)
  const raw = JSON.parse(await rawMeta(home, id)) as Record<string, unknown>
  assert.equal(raw.queuedAt, QUEUED_AT)
  assert.equal(readJobMeta(home, id)?.pid, 0)
})

test("a job without queuedAt never grows the field", async () => {
  const home = await makeAgentHome("queue-store")
  const id = await seedJob(home, RUNNING_ID, { pid: process.pid, startedAt: STARTED_AT })
  const meta = readJobMeta(home, id)
  assert.ok(meta !== undefined)
  assert.equal("queuedAt" in meta, false)
  const raw = JSON.parse(await rawMeta(home, id)) as Record<string, unknown>
  assert.equal("queuedAt" in raw, false)
})

test("deriveState reports queued for a queued pid-0 job with no exit record", async () => {
  const home = await makeAgentHome("queue-store")
  const id = await seedJob(home, QUEUED_ID, { queuedAt: QUEUED_AT, pid: 0 })
  const meta = readJobMeta(home, id)
  assert.ok(meta !== undefined)
  assert.equal(deriveState(meta), "queued")
  assert.equal(isQueuedJob(meta), true)
})

test("a job that already started is never queued, whatever its pid says", async () => {
  const home = await makeAgentHome("queue-store-spawned")
  const id = await seedJob(home, QUEUED_ID, { queuedAt: QUEUED_AT, startedAt: SPAWNED_AT, pid: 0 })
  const meta = readJobMeta(home, id)
  assert.ok(meta !== undefined)
  assert.equal(meta.startedAt, SPAWNED_AT)
  assert.equal(meta.exitedAt, undefined)
  assert.equal(isQueuedJob(meta), false, "a started job is not waiting in line")
  assert.equal(deriveState(meta), "lost", "spawned without a pid is a lost job, not a queued one")
  assert.equal(readJob(home, id)?.state, "lost")
  assert.deepEqual(reconcileOrphanedJobs({ agentHome: home, warn: () => {} }), [id])
  const orphaned = readJobMeta(home, id)
  assert.ok(orphaned !== undefined)
  assert.equal(orphaned.orphaned, true)
  assert.equal(orphaned.orphanReason, ORPHAN_REASON)
  assert.equal(isQueuedJob(orphaned), false, "an orphaned job never returns to the queue")
  assert.equal(deriveState(orphaned), "exited")
})

test("a queued job keeps its place and a started job is never picked up by the pump shape", () => {
  const queued: JobMeta = {
    id: QUEUED_ID,
    task: "t",
    cwd: "/tmp",
    model: "m",
    thinking: "max",
    pid: 0,
    queuedAt: QUEUED_AT,
  }
  assert.equal(isQueuedJob(queued), true, "a job with no start stamp is still waiting")
  assert.equal(deriveState(queued), "queued")

  const started: JobMeta = { ...queued, startedAt: SPAWNED_AT }
  assert.equal(isQueuedJob(started), false)
  assert.equal(deriveState(started), "lost")

  const running: JobMeta = { ...started, pid: process.pid }
  assert.equal(isQueuedJob(running), false)
  assert.equal(deriveState(running), "running", "a started job with a live pid runs")

  const finished: JobMeta = {
    ...running,
    pid: 0,
    exitedAt: "2026-11-24T09:05:00.000Z",
    code: 0,
    signal: null,
  }
  assert.equal(isQueuedJob(finished), false)
  assert.equal(deriveState(finished), "exited", "a finished job keeps its exit record")
})

test("deriveState prefers the exit record when a job has both queuedAt and exitedAt", async () => {
  const home = await makeAgentHome("queue-store")
  const failedId = await seedJob(home, QUEUED_ID, {
    queuedAt: QUEUED_AT,
    pid: 0,
    exitedAt: "2026-11-24T09:10:00.000Z",
    code: 3,
    signal: null,
  })
  const failed = readJobMeta(home, failedId)
  assert.ok(failed !== undefined)
  assert.notEqual(deriveState(failed), "queued")
  assert.equal(deriveState(failed), "failed")

  const killedId = await seedJob(home, FINISHED_ID, {
    queuedAt: QUEUED_AT,
    pid: 0,
    exitedAt: "2026-11-24T09:11:00.000Z",
    code: null,
    signal: "SIGKILL",
  })
  const killed = readJobMeta(home, killedId)
  assert.ok(killed !== undefined)
  assert.notEqual(deriveState(killed), "queued")
  assert.equal(deriveState(killed), "killed")
})

test("deriveState of a job with no queuedAt is unchanged", async () => {
  const home = await makeAgentHome("queue-store")
  const liveId = await seedJob(home, RUNNING_ID, { pid: process.pid, startedAt: STARTED_AT })
  const live = readJobMeta(home, liveId)
  assert.ok(live !== undefined)
  assert.equal(isQueuedJob(live), false)
  assert.equal(deriveState(live), "running")

  const lostId = await seedJob(home, FINISHED_ID, { pid: deadPid(), startedAt: STARTED_AT })
  const lost = readJobMeta(home, lostId)
  assert.ok(lost !== undefined)
  assert.equal(deriveState(lost), "lost")

  const exited: JobMeta = {
    id: RUNNING_ID,
    task: "t",
    cwd: home,
    model: "m",
    thinking: "max",
    startedAt: "2026-11-24T09:00:00.000Z",
    pid: 0,
    exitedAt: "2026-11-24T09:05:00.000Z",
    code: 0,
    signal: null,
  }
  assert.equal(deriveState(exited), "exited")
  assert.equal(deriveState({ ...exited, orphaned: true }), "exited")
  assert.equal(deriveState({ ...exited, recovered: true }), "exited")
  assert.equal(deriveState({ ...exited, code: 2 }), "failed")
})

test("isProcessAlive rejects non-positive pids and still sees the current process", () => {
  assert.equal(isProcessAlive(0), false)
  assert.equal(isProcessAlive(-1), false)
  assert.equal(isProcessAlive(-987_654), false)
  assert.equal(isProcessAlive(process.pid), true)
})

test("reconcile leaves a queued job alone instead of marking it orphaned", async () => {
  const home = await makeAgentHome("job-queue-reconcile")
  const id = await seedJob(home, QUEUED_ID, { queuedAt: QUEUED_AT, pid: 0 })
  const before = await rawMeta(home, id)
  const marked = reconcileOrphanedJobs({ agentHome: home, warn: () => {} })
  assert.deepEqual(marked, [])
  assert.equal(await rawMeta(home, id), before)
  const meta = readJobMeta(home, id)
  assert.ok(meta !== undefined)
  assert.equal(meta.orphaned, undefined)
  assert.equal(meta.exitedAt, undefined)
  assert.equal(meta.orphanReason, undefined)
  assert.equal(meta.queuedAt, QUEUED_AT)
  assert.equal(deriveState(meta), "queued")
})

test("reconcile still orphans a dead running job next to a queued one", async () => {
  const home = await makeAgentHome("job-queue-reconcile")
  const queuedId = await seedJob(home, QUEUED_ID, { queuedAt: QUEUED_AT, pid: 0 })
  const deadId = await seedJob(home, RUNNING_ID, { pid: deadPid(), startedAt: STARTED_AT })
  const marked = reconcileOrphanedJobs({ agentHome: home, warn: () => {} })
  assert.deepEqual(marked, [deadId])
  assert.equal(readJobMeta(home, deadId)?.orphanReason, ORPHAN_REASON)
  assert.equal(readJobMeta(home, queuedId)?.orphaned, undefined)
  assert.equal(readJobMeta(home, queuedId)?.exitedAt, undefined)
})

test("attachLiveJobs does not recover a queued job even when a self-edit is pending", async () => {
  const home = await makeAgentHome("job-queue-attach")
  const id = await seedJob(home, QUEUED_ID, { queuedAt: QUEUED_AT, pid: 0 })
  const before = await rawMeta(home, id)
  const exited: string[] = []
  const handle = attachLiveJobs({
    agentHome: home,
    hasPendingEdit: () => true,
    onExit: (job) => exited.push(job.id),
    isAlive: () => false,
    pollMs: 5,
    warn: () => {},
  })
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.deepEqual(handle.jobs(), [])
  handle.stop()
  assert.deepEqual(exited, [])
  assert.equal(await rawMeta(home, id), before)
  const meta = readJobMeta(home, id)
  assert.ok(meta !== undefined)
  assert.equal(meta.exitedAt, undefined)
  assert.equal(meta.recovered, undefined)
  assert.equal(deriveState(meta), "queued")
})

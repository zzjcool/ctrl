import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { ORPHAN_REASON, reconcileOrphanedJobs } from "../../src/jobs/reconcile.ts"
import { deriveState, isProcessAlive, jobPaths, readJob, readJobMeta, updateJobMeta, writeJobMeta } from "../../src/jobs/store.ts"
import type { JobMeta } from "../../src/jobs/store.ts"
import { rmTree } from "../support/scratch.ts"

const scratch: string[] = []

async function makeAgentHome(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-reconcile-"))
  scratch.push(dir)
  return dir
}

function deadPid(): number {
  for (let pid = 900_000; pid < 900_400; pid += 1) {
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
    startedAt: "2026-11-20T08:00:00.000Z",
    pid: deadPid(),
    ...meta,
  })
  return id
}

async function rawMeta(home: string, id: string): Promise<string> {
  return await readFile(jobPaths(home, id).metaPath, "utf8")
}

after(async () => {
  for (const dir of scratch) await rmTree(dir)
})

test("a dead pid with no exit record is reconciled into exited + orphaned", async () => {
  const home = await makeAgentHome()
  const pid = deadPid()
  const id = await seedJob(home, "20261120T080001Z-dead01", { pid })
  const warnings: string[] = []

  const marked = reconcileOrphanedJobs({ agentHome: home, warn: (message) => warnings.push(message) })

  assert.deepEqual(marked, [id])
  const meta = readJobMeta(home, id)
  assert.equal(meta?.orphaned, true)
  assert.equal(meta?.orphanReason, ORPHAN_REASON)
  assert.equal(meta?.orphanReason, "server restarted while the job was running")
  assert.equal(typeof meta?.exitedAt, "string")
  assert.equal(meta?.code, null)
  assert.equal(meta?.signal, null)
  assert.equal(readJob(home, id)?.state, "exited")
  assert.deepEqual(warnings, [`job ${id} pid=${pid} was left running by a restart; marked orphaned`])
})

test("a live pid with no exit record is left exactly as it was", async () => {
  const home = await makeAgentHome()
  const id = await seedJob(home, "20261120T080002Z-live01", { pid: process.pid })
  const before = await rawMeta(home, id)

  const marked = reconcileOrphanedJobs({ agentHome: home, warn: () => {} })

  assert.deepEqual(marked, [])
  assert.equal(await rawMeta(home, id), before, "meta.json is byte-for-byte untouched")
  assert.equal(readJob(home, id)?.state, "running")
})

test("a job that already recorded an exit is never reconciled", async () => {
  const home = await makeAgentHome()
  const pid = deadPid()
  const id = await seedJob(home, "20261120T080003Z-done01", {
    pid,
    exitedAt: "2026-11-20T08:10:00.000Z",
    code: 0,
    signal: null,
  })
  const before = await rawMeta(home, id)

  const marked = reconcileOrphanedJobs({ agentHome: home, warn: () => {} })

  assert.deepEqual(marked, [])
  assert.equal(await rawMeta(home, id), before)
  assert.equal(readJob(home, id)?.state, "exited")
  assert.equal(readJobMeta(home, id)?.orphaned, undefined)
})

test("an already orphaned job is not rewritten on the next boot", async () => {
  const home = await makeAgentHome()
  const id = await seedJob(home, "20261120T080004Z-orph01", {
    pid: deadPid(),
    exitedAt: "2026-11-20T09:00:00.000Z",
    code: null,
    signal: null,
    orphaned: true,
    orphanReason: ORPHAN_REASON,
  })
  const before = await rawMeta(home, id)

  assert.deepEqual(reconcileOrphanedJobs({ agentHome: home, warn: () => {} }), [])
  assert.equal(await rawMeta(home, id), before)
  assert.equal(readJobMeta(home, id)?.exitedAt, "2026-11-20T09:00:00.000Z")
})

test("a pid the current process still tracks is never marked orphaned", async () => {
  const home = await makeAgentHome()
  const pid = deadPid()
  const id = await seedJob(home, "20261120T080005Z-track1", { pid })
  const before = await rawMeta(home, id)

  const marked = reconcileOrphanedJobs({ agentHome: home, livePids: () => new Set([pid]), warn: () => {} })

  assert.deepEqual(marked, [], "the live registry wins over a stale kill(0) answer")
  assert.equal(await rawMeta(home, id), before)
  assert.equal(readJobMeta(home, id)?.orphaned, undefined)
})

test("deriveState reports an orphaned job as exited, not failed", () => {
  const meta: JobMeta = {
    id: "20261120T080006Z-state1",
    task: "t",
    cwd: "/tmp",
    model: "m",
    thinking: "low",
    startedAt: "2026-11-20T08:00:00.000Z",
    pid: 1,
    exitedAt: "2026-11-20T08:30:00.000Z",
    code: null,
    signal: null,
  }

  assert.equal(deriveState({ ...meta, code: null, orphaned: true }), "exited")
  assert.notEqual(deriveState({ ...meta, code: null, orphaned: true }), "failed")
  assert.equal(deriveState(meta), "failed", "a null code without the orphan marker stays a failure")
  assert.equal(deriveState({ ...meta, orphaned: false }), "failed")
})

test("the orphan fields survive a write and read round trip", async () => {
  const home = await makeAgentHome()
  const id = await seedJob(home, "20261120T080007Z-round1", {
    pid: deadPid(),
    orphaned: true,
    orphanReason: ORPHAN_REASON,
  })

  const read = readJobMeta(home, id)
  assert.equal(read?.orphaned, true)
  assert.equal(read?.orphanReason, ORPHAN_REASON)

  const patched = updateJobMeta(home, id, { notifiedAt: "2026-11-20T08:20:00.000Z" })
  assert.equal(patched?.orphaned, true, "another update must not drop the marker")
  assert.equal(readJobMeta(home, id)?.orphanReason, ORPHAN_REASON)
})

test("a dry run reports the same jobs without touching the disk", async () => {
  const home = await makeAgentHome()
  const id = await seedJob(home, "20261120T080008Z-dry001")
  const before = await rawMeta(home, id)
  const warnings: string[] = []

  const marked = reconcileOrphanedJobs({ agentHome: home, dryRun: true, warn: (message) => warnings.push(message) })

  assert.deepEqual(marked, [id])
  assert.equal(await rawMeta(home, id), before)
  assert.match(warnings[0] ?? "", /would be marked orphaned \(dry run\)$/)
})

test("a dead pid that still owns a pending self-edit is left to attach", async () => {
  const home = await makeAgentHome()
  const pid = deadPid()
  const id = await seedJob(home, "20261120T080009Z-pend01", { pid })
  const before = await rawMeta(home, id)
  const asked: string[] = []

  const marked = reconcileOrphanedJobs({
    agentHome: home,
    hasPendingEdit: (jobId) => {
      asked.push(jobId)
      return jobId === id
    },
    warn: () => {},
  })

  assert.deepEqual(marked, [])
  assert.deepEqual(asked, [id])
  assert.equal(await rawMeta(home, id), before, "the job with a pending self-edit is byte-for-byte untouched")
  assert.equal(readJob(home, id)?.state, "lost", "attach takes the job over from here")
})

test("a throwing hasPendingEdit does not hide an orphaned job", async () => {
  const home = await makeAgentHome()
  const id = await seedJob(home, "20261120T080010Z-pend02")
  const warnings: string[] = []

  const marked = reconcileOrphanedJobs({
    agentHome: home,
    hasPendingEdit: () => {
      throw new Error("db is gone")
    },
    warn: (message) => warnings.push(message),
  })

  assert.deepEqual(marked, [id])
  assert.equal(readJobMeta(home, id)?.orphaned, true)
  assert.match(warnings[0] ?? "", /could not check the pending self-edit for job .*db is gone/)
})

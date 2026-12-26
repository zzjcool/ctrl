import assert from "node:assert/strict"
import { mkdir, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, beforeEach, test } from "node:test"
import { reconcileOrphanedJobs } from "../../src/jobs/reconcile.ts"
import { JobRunner, countQueuedJobs } from "../../src/jobs/runner.ts"
import {
  countRunning,
  deriveState,
  isProcessAlive,
  isQueuedJob,
  jobPaths,
  listJobs,
  queueWaitMs,
  readJob,
  readJobMeta,
  writeJobMeta,
} from "../../src/jobs/store.ts"
import type { JobMeta, JobView } from "../../src/jobs/store.ts"
import { jobSummary } from "../../src/server/job-routes.ts"
import { resetSettings, seedSettings } from "./settings-harness.ts"
import { appSources } from "./app-source.ts"
import { rmTree } from "../support/scratch.ts"
import { fakeLauncher } from "./jobs-runner-harness.ts"
import type { JobWorkerStartSpec } from "../../src/jobs/worker-handle.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const scratch: string[] = []
async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

after(async () => {
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

beforeEach(() => {
  resetSettings()
})

function makeRunner(
  agentHome: string,
  onStart?: (spec: JobWorkerStartSpec, runner: JobRunner) => void,
): JobRunner {
  const runner = new JobRunner({
    agentHome,
    model: "test-model",
    thinking: "max",
  })
  fakeLauncher().bind(runner, {
    ...(onStart === undefined
      ? {}
      : {
          onStart: (spec: JobWorkerStartSpec) => onStart(spec, runner),
        }),
  })
  return runner
}

function settleFrame(jobId: string, outcome: "exited" | "failed", code: number) {
  return { v: 1 as const, type: "settled" as const, jobId, outcome, code, at: new Date().toISOString() }
}

function deadPid(): number {
  for (let pid = 900_400; pid < 900_800; pid += 1) {
    if (!isProcessAlive(pid)) return pid
  }
  throw new Error("no dead pid in the scanned range")
}

async function waitFor(
  read: () => JobView | undefined,
  done: (job: JobView) => boolean,
  label: string,
  timeoutMs = 15_000,
): Promise<JobView> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const job = read()
    if (job !== undefined && done(job)) return job
    if (Date.now() > deadline) throw new Error(`${label} (last: ${JSON.stringify(job)})`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

async function drain(runner: JobRunner, agentHome: string): Promise<void> {
  for (let round = 0; round < 16; round += 1) {
    const live = listJobs(agentHome, { limit: 0 }).filter((job) => job.state === "running" || job.state === "queued")
    if (live.length === 0) return
    for (const job of live) await runner.stop(job.id)
  }
}

async function seedMeta(agentHome: string, meta: JobMeta): Promise<string> {
  await mkdir(jobPaths(agentHome, meta.id).dir, { recursive: true })
  writeJobMeta(agentHome, meta)
  return meta.id
}

function baseMeta(agentHome: string, id: string, patch: Partial<JobMeta>): JobMeta {
  return { id, task: `seeded ${id}`, cwd: agentHome, model: "test-model", thinking: "max", pid: 0, ...patch }
}

test("a job that waited keeps queuedAt and reports the wait once it starts", async () => {
  const agentHome = await scratchDir("ctrl-queue-wait-keeps-")
  const work = await scratchDir("ctrl-queue-wait-keeps-work-")
  const id = "20261125T090000Z-wait01"
  const queuedAt = Date.now() - 5 * 60_000

  const runner = makeRunner(agentHome, (spec, r) => {
    setTimeout(() => {
      void r.settleWorker(spec.jobId, settleFrame(spec.jobId, "exited", 0), undefined)
    }, 30)
  })
  try {
    await new Promise((resolve) => setImmediate(resolve))
    await seedMeta(agentHome, baseMeta(agentHome, id, { cwd: work, task: "waited five minutes", queuedAt }))
    assert.deepEqual(runner.pumpQueue(), [id])

    const meta = readJobMeta(agentHome, id)
    assert.ok(meta !== undefined)
    assert.equal(meta.queuedAt, queuedAt, "starting must not destroy the queue timestamp")
    assert.equal(typeof meta.startedAt, "string", "starting writes the start stamp")
    const started = Date.parse(String(meta.startedAt))
    const expected = Math.max(0, started - queuedAt)
    assert.ok(expected >= 5 * 60_000, `the wait is measured from the queue stamp, got ${expected}ms`)

    const running = readJob(agentHome, id)
    assert.equal(running?.state, "running")
    assert.equal(running?.queuedMs, expected, "a running job still knows how long it waited")
    assert.equal(queueWaitMs(meta), expected)
    assert.equal(jobSummary(running as JobView).queuedMs, expected, "/api/jobs carries the wait")

    const settled = await waitFor(
      () => readJob(agentHome, id),
      (job) => job.state === "exited" || job.state === "failed",
      "the started job never exited",
    )
    assert.equal(settled.state, "exited")
    assert.equal(settled.queuedMs, expected, "a finished job keeps the number")
    assert.equal(readJobMeta(agentHome, id)?.queuedAt, queuedAt)
    assert.equal(jobSummary(settled).queuedMs, expected)
  } finally {
    await drain(runner, agentHome)
  }
})

test("a job without a start stamp is queued, while the older pair of stamps reads as a started job", async () => {
  const agentHome = await scratchDir("ctrl-queue-wait-derive-")
  const queuedAt = Date.parse("2026-11-25T09:00:00.000Z")
  const fresh = await seedMeta(agentHome, baseMeta(agentHome, "20261125T090001Z-fresh1", { queuedAt }))
  const legacy = await seedMeta(
    agentHome,
    baseMeta(agentHome, "20261125T090002Z-lege01", { startedAt: new Date(queuedAt).toISOString(), queuedAt }),
  )

  const freshMeta = readJobMeta(agentHome, fresh)
  assert.ok(freshMeta !== undefined)
  assert.equal("startedAt" in freshMeta, false, "a queued job has no start stamp")
  assert.equal(freshMeta.queuedAt, queuedAt)
  assert.equal(isQueuedJob(freshMeta), true)
  assert.equal(deriveState(freshMeta), "queued")

  const freshView = readJob(agentHome, fresh)
  assert.equal(freshView?.state, "queued")
  assert.equal(freshView?.queuedMs, undefined, "a job that is still waiting has no wait number")
  assert.equal(freshView?.startedAt, new Date(queuedAt).toISOString(), "the view still knows when it got in line")

  const legacyMeta = readJobMeta(agentHome, legacy)
  assert.ok(legacyMeta !== undefined)
  assert.equal(isQueuedJob(legacyMeta), false, "a start stamp means the job already started, so it is not queued")
  assert.equal(deriveState(legacyMeta), "lost", "it started but no process answers for its pid")
  assert.equal(readJob(agentHome, legacy)?.state, "lost")
  assert.equal(readJob(agentHome, legacy)?.queuedMs, 0, "the wait it recorded stays on the record")
  assert.equal(countQueuedJobs(agentHome), 1)
})

test("an old meta with only startedAt still derives running, lost, exited and failed", async () => {
  const agentHome = await scratchDir("ctrl-queue-wait-legacy-")
  const startedAt = "2026-11-25T08:00:00.000Z"
  const alive = await seedMeta(agentHome, baseMeta(agentHome, "20261125T080001Z-alive1", { startedAt, pid: process.pid }))
  const lost = await seedMeta(agentHome, baseMeta(agentHome, "20261125T080002Z-lost01", { startedAt, pid: deadPid() }))
  const finished = await seedMeta(
    agentHome,
    baseMeta(agentHome, "20261125T080003Z-done01", {
      startedAt,
      pid: deadPid(),
      exitedAt: "2026-11-25T08:05:00.000Z",
      code: 0,
      signal: null,
    }),
  )
  const failed = await seedMeta(
    agentHome,
    baseMeta(agentHome, "20261125T080004Z-fail01", {
      startedAt,
      pid: deadPid(),
      exitedAt: "2026-11-25T08:05:00.000Z",
      code: 3,
      signal: null,
    }),
  )

  const aliveMeta = readJobMeta(agentHome, alive)
  assert.ok(aliveMeta !== undefined)
  assert.equal("queuedAt" in aliveMeta, false)
  assert.equal(isQueuedJob(aliveMeta), false, "a started job is never queued")
  assert.equal(deriveState(aliveMeta), "running")
  assert.equal(readJobMeta(agentHome, lost) !== undefined, true)
  assert.equal(readJob(agentHome, lost)?.state, "lost")
  assert.equal(readJob(agentHome, finished)?.state, "exited")
  assert.equal(readJob(agentHome, failed)?.state, "failed")

  for (const id of [alive, lost, finished, failed]) {
    const job = readJob(agentHome, id)
    assert.equal(job?.startedAt, startedAt)
    assert.equal(job?.queuedMs, undefined, "a job that never queued has no wait number")
    assert.equal("queuedMs" in (job as object), false, "the key stays out of the view")
  }
  assert.equal(countQueuedJobs(agentHome), 0)
})

test("a clock that runs backwards never reports a negative queue wait", async () => {
  const agentHome = await scratchDir("ctrl-queue-wait-clock-")
  const queuedAt = Date.parse("2026-11-25T09:10:00.000Z")
  const id = await seedMeta(
    agentHome,
    baseMeta(agentHome, "20261125T090000Z-clock1", {
      startedAt: "2026-11-25T09:00:00.000Z",
      pid: process.pid,
      queuedAt,
    }),
  )

  const meta = readJobMeta(agentHome, id)
  assert.ok(meta !== undefined)
  assert.equal(queueWaitMs(meta), 0, "a start stamp before the queue stamp clamps to zero")
  const view = readJob(agentHome, id)
  assert.equal(view?.state, "running")
  assert.equal(view?.queuedMs, 0)
  assert.equal(jobSummary(view as JobView).queuedMs, 0)
})

test("a job that never queued reports a null queuedMs in the api payload", async () => {
  const agentHome = await scratchDir("ctrl-queue-wait-nokey-")
  const id = await seedMeta(
    agentHome,
    baseMeta(agentHome, "20261125T070000Z-plain1", { startedAt: "2026-11-25T07:00:00.000Z", pid: process.pid }),
  )

  const view = readJob(agentHome, id)
  assert.ok(view !== undefined)
  assert.equal("queuedMs" in (view as object), false)
  const summary = jobSummary(view)
  assert.deepEqual(Object.keys(summary).sort(), [
    "branch",
    "code",
    "elapsedMs",
    "finishedAt",
    "focusId",
    "id",
    "lastLine",
    "model",
    "output",
    "queuedMs",
    "role",
    "startedAt",
    "state",
    "task",
    "tokens",
  ])
  assert.equal(summary.queuedMs, null, "no measured wait is a null, never a missing key")
  assert.equal(summary.output, "")
})

test("a running job and an exited job answer with exactly the same keys", async () => {
  const agentHome = await scratchDir("ctrl-queue-wait-shape-")
  const startedAt = "2026-11-25T10:00:00.000Z"
  const runningId = await seedMeta(
    agentHome,
    baseMeta(agentHome, "20261125T100001Z-run001", { startedAt, pid: process.pid }),
  )
  const exitedId = await seedMeta(
    agentHome,
    baseMeta(agentHome, "20261125T100002Z-exit01", {
      startedAt,
      pid: deadPid(),
      queuedAt: Date.parse("2026-11-25T09:58:00.000Z"),
      exitedAt: "2026-11-25T10:05:00.000Z",
      code: 0,
      signal: null,
    }),
  )

  const running = readJob(agentHome, runningId)
  const exited = readJob(agentHome, exitedId)
  assert.ok(running !== undefined)
  assert.ok(exited !== undefined)
  assert.equal(running.state, "running")
  assert.equal(exited.state, "exited")

  const runningSummary = jobSummary(running)
  const exitedSummary = jobSummary(exited)
  const jobKeys = [
    "branch",
    "code",
    "elapsedMs",
    "finishedAt",
    "focusId",
    "id",
    "lastLine",
    "model",
    "output",
    "queuedMs",
    "role",
    "startedAt",
    "state",
    "task",
    "tokens",
  ]
  assert.deepEqual(Object.keys(runningSummary).sort(), jobKeys)
  assert.deepEqual(Object.keys(exitedSummary).sort(), jobKeys)
  assert.deepEqual(
    Object.keys(runningSummary).sort(),
    Object.keys(exitedSummary).sort(),
    "the payload shape cannot depend on the job state",
  )
  assert.equal(runningSummary.code, null, "a job that has not exited has no exit code")
  assert.equal(runningSummary.queuedMs, null, "a job that never queued has no wait number")
  assert.equal(exitedSummary.code, 0)
  assert.equal(exitedSummary.queuedMs, 120_000)
})

const appJs = appSources()

function sliceFrom(marker: string, until: string): string {
  const start = appJs.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = appJs.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return appJs.slice(start, end)
}

const waitFormat = new Function(
  `${sliceFrom("function formatQueueWait(ms) {", "export {")}\nreturn { formatQueueWait, queueWaitLabel }`,
)() as {
  formatQueueWait: (ms: number) => string
  queueWaitLabel: (job: { state?: string; queuedMs?: number | null }) => string
}

test("the drawer says how long the job waited, in seconds under a minute and in minutes after", () => {
  assert.equal(waitFormat.formatQueueWait(0), "1 秒")
  assert.equal(waitFormat.formatQueueWait(900), "1 秒")
  assert.equal(waitFormat.formatQueueWait(59_400), "59 秒")
  assert.equal(waitFormat.formatQueueWait(59_600), "1 分钟")
  assert.equal(waitFormat.formatQueueWait(60_000), "1 分钟")
  assert.equal(waitFormat.formatQueueWait(720_000), "12 分钟")
  assert.equal(waitFormat.formatQueueWait(Number.NaN), "")
  assert.equal(waitFormat.formatQueueWait(-1), "")

  assert.equal(waitFormat.queueWaitLabel({ state: "queued" }), "排队中")
  assert.equal(waitFormat.queueWaitLabel({ state: "running", queuedMs: 720_000 }), "排队 12 分钟")
  assert.equal(waitFormat.queueWaitLabel({ state: "exited", queuedMs: 720_000 }), "排队 12 分钟")
  assert.equal(waitFormat.queueWaitLabel({ state: "exited", queuedMs: 0 }), "排队 1 秒")
  assert.equal(waitFormat.queueWaitLabel({ state: "exited" }), "—")
  assert.equal(waitFormat.queueWaitLabel({ state: "running", queuedMs: null }), "—", "a null wait renders nothing")
  assert.ok(appJs.includes('[t("job.queue"), queueWaitLabel(job)]'), "the drawer rows carry the queue wait")
})

test("a delegated job still runs to exited and a failing one still ends failed", async () => {
  const agentHome = await scratchDir("ctrl-queue-wait-life-")
  const work = await scratchDir("ctrl-queue-wait-life-work-")
  const runner = makeRunner(agentHome, (spec, r) => {
    const clean = spec.task === "run clean"
    void r.settleWorker(spec.jobId, settleFrame(spec.jobId, clean ? "exited" : "failed", clean ? 0 : 3), undefined)
  })
  try {
    const clean = runner.delegate({ task: "run clean" }, work)
    assert.equal(clean.state, "running", clean.output)
    const dirty = runner.delegate({ task: "run dirty" }, work)
    assert.equal(dirty.state, "running", dirty.output)

    const exited = await waitFor(
      () => readJob(agentHome, String(clean.id)),
      (job) => job.exitedAt !== undefined,
      "the clean job never exited",
    )
    assert.equal(exited.state, "exited")
    assert.equal(exited.code, 0)
    assert.ok(exited.elapsedMs >= 0)
    assert.equal(exited.queuedMs, undefined, "a job that started at once never queued")

    const failed = await waitFor(
      () => readJob(agentHome, String(dirty.id)),
      (job) => job.exitedAt !== undefined,
      "the failing job never exited",
    )
    assert.equal(failed.state, "failed")
    assert.equal(failed.code, 3)
    assert.equal(failed.queuedMs, undefined)
    assert.equal(countRunning(agentHome), 0)
  } finally {
    await drain(runner, agentHome)
  }
})

test("a dead worker with no exit record is still reconciled while a queued job is left alone", async () => {
  const agentHome = await scratchDir("ctrl-queue-wait-reconcile-")
  const dead = await seedMeta(
    agentHome,
    baseMeta(agentHome, "20261125T091000Z-dead01", { startedAt: "2026-11-25T09:10:00.000Z", pid: deadPid() }),
  )
  const waiting = await seedMeta(agentHome, baseMeta(agentHome, "20261125T091001Z-wait02", { queuedAt: Date.now() }))

  const marked = reconcileOrphanedJobs({ agentHome, warn: () => {} })
  assert.deepEqual(marked, [dead])
  assert.equal(readJob(agentHome, dead)?.state, "exited")
  assert.equal(readJobMeta(agentHome, waiting)?.exitedAt, undefined)
  assert.equal(readJob(agentHome, waiting)?.state, "queued")
  assert.equal(countQueuedJobs(agentHome), 1)
})

test("excess focus workers queue without a cap, keep the queue timestamps in order and dedupe a repeat task", async () => {
  seedSettings({ focusMaxPerFocus: 1 })
  const agentHome = await scratchDir("ctrl-queue-wait-cap-")
  const work = await scratchDir("ctrl-queue-wait-cap-work-")
  const runner = makeRunner(agentHome)
  try {
    const holder = runner.delegate({ task: "hold the only slot", cwd: work, focusId: "foc-q" }, work)
    assert.equal(holder.state, "running", holder.output)
    const first = runner.delegate({ task: "wait one", cwd: work, focusId: "foc-q" }, work)
    const second = runner.delegate({ task: "wait two", cwd: work, focusId: "foc-q" }, work)
    assert.equal(first.state, "queued")
    assert.equal(second.state, "queued")

    const duplicate = runner.delegate({ task: "wait one", cwd: work, focusId: "foc-q" }, work)
    assert.equal(duplicate.state, "queued")
    assert.equal(duplicate.id, first.id, "a repeat task never grows the queue")
    assert.match(duplicate.output, /already queued/)

    const overflow = runner.delegate({ task: "wait three", cwd: work, focusId: "foc-q" }, work)
    assert.equal(overflow.ok, true, overflow.output)
    assert.equal(overflow.state, "queued")
    assert.ok(overflow.id !== undefined)

    const waiting = listJobs(agentHome, { limit: 0 }).filter((job) => job.state === "queued")
    assert.deepEqual(waiting.map((job) => job.id).sort(), [first.id, second.id, overflow.id].sort())
    const firstQueuedAt = Number(readJobMeta(agentHome, String(first.id))?.queuedAt)
    const secondQueuedAt = Number(readJobMeta(agentHome, String(second.id))?.queuedAt)
    const overflowQueuedAt = Number(readJobMeta(agentHome, String(overflow.id))?.queuedAt)
    assert.ok(Number.isFinite(firstQueuedAt) && Number.isFinite(secondQueuedAt) && Number.isFinite(overflowQueuedAt))
    assert.ok(firstQueuedAt < secondQueuedAt && secondQueuedAt < overflowQueuedAt, "the older job keeps the smaller queue stamp")
    assert.equal(countQueuedJobs(agentHome), 3)
    assert.equal(countRunning(agentHome), 1)
  } finally {
    await drain(runner, agentHome)
  }
})

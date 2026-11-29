import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import type { Proposal } from "../../src/memory/proposals.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { jobExitHandler } from "../../src/server/server.ts"
import type { JobExitWiring } from "../../src/server/server.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const JOB: JobView = {
  id: "20261122T012128Z-abc123",
  task: "add the answer file",
  cwd: "/tmp",
  model: "fake-model",
  thinking: "max",
  startedAt: new Date(2026, 10, 22, 1, 21, 28).toISOString(),
  pid: 1,
  state: "exited",
  elapsedMs: 1_500,
  code: 0,
}

interface Recorder {
  order: string[]
  warnings: string[]
  wiring: JobExitWiring
}

function recorder(overrides: Partial<JobExitWiring> = {}): Recorder {
  const order: string[] = []
  const warnings: string[] = []
  const wiring: JobExitWiring = {
    handleExit: async () => undefined,
    notifyScheduler: () => {
      order.push("scheduler")
    },
    wake: () => {
      order.push("wake")
    },
    warn: (line) => {
      warnings.push(line)
    },
    ...overrides,
  }
  return { order, warnings, wiring }
}

test("a failing handleExit still delivers the wake", async () => {
  const rec = recorder({
    handleExit: async () => {
      throw new Error("the settle refused")
    },
  })
  const handler = jobExitHandler(rec.wiring)
  await assert.rejects(handler(JOB), /the settle refused/)
  assert.deepEqual(rec.order, ["scheduler", "wake"], "the wake must survive a failed exit handler")
})

test("the scheduler hears about the exit before the wake takes the turn slot", async () => {
  const rec = recorder()
  const handler = jobExitHandler(rec.wiring)
  assert.equal(await handler(JOB), undefined)
  assert.deepEqual(rec.order, ["scheduler", "wake"])
  assert.ok(
    rec.order.indexOf("scheduler") < rec.order.indexOf("wake"),
    "notifying the scheduler after the synchronous wake leaves the scheduler two seconds behind a taken slot",
  )
})

test("a wake that throws is logged and never replaces the exit error", async () => {
  const rec = recorder({
    handleExit: async () => {
      throw new Error("the settle refused")
    },
    wake: () => {
      throw new Error("no turn slot is open")
    },
  })
  const handler = jobExitHandler(rec.wiring)
  await assert.rejects(handler(JOB), (error: unknown) => error instanceof Error && error.message === "the settle refused")
  assert.equal(rec.warnings.length, 1, JSON.stringify(rec.warnings))
  assert.ok(rec.warnings[0]?.includes(JOB.id), rec.warnings[0])
  assert.ok(rec.warnings[0]?.includes("no turn slot is open"), rec.warnings[0])
})

test("a scheduler notify that throws cannot swallow the wake", async () => {
  const rec = recorder({
    notifyScheduler: () => {
      throw new Error("scheduler is gone")
    },
  })
  const handler = jobExitHandler(rec.wiring)
  assert.equal(await handler(JOB), undefined)
  assert.deepEqual(rec.order, ["wake"])
  assert.equal(rec.warnings.length, 1, JSON.stringify(rec.warnings))
  assert.ok(rec.warnings[0]?.includes(JOB.id), rec.warnings[0])
  assert.ok(rec.warnings[0]?.includes("scheduler is gone"), rec.warnings[0])
})

test("a settled exit hands the proposal back to the runner", async () => {
  const proposal: Proposal = {
    id: "20261122-012128",
    branch: "self/20261122-012128",
    base: "main",
    task: "add the answer file",
    status: "open",
    createdAt: JOB.startedAt,
    jobId: JOB.id,
  }
  const rec = recorder({ handleExit: async () => proposal })
  const handler = jobExitHandler(rec.wiring)
  assert.equal(await handler(JOB), proposal)
  assert.deepEqual(rec.order, ["scheduler", "wake"])
})

test("the runner wires its exit callback through the ordered handler", () => {
  const source = readFileSync(path.join(repoRoot, "src/server/server.ts"), "utf8")
  assert.match(source, /runner\.onExit = jobExitHandler\(\{/, "the exit path has to stay on the shared handler")
  assert.match(source, /notifyScheduler: \(\) => notifyScheduler\(ctx, "job"\)/, "the job exit must notify the scheduler")
  assert.match(source, /wake: \(job\) => ctx\.wake\.notify\(job\)/, "the job exit must still wake the agent")
})

test("a job that never started settles and notifies without waking anyone", async () => {
  const steps: string[] = []
  const rec = recorder({
    handleExit: async () => {
      steps.push("exit")
      return undefined
    },
    settleFocus: () => {
      steps.push("settle")
    },
  })
  const handler = jobExitHandler(rec.wiring)
  assert.equal(await handler({ ...JOB, neverStarted: true }), undefined)
  assert.deepEqual(steps, ["exit", "settle"], "the gate and the focus still hear about it")
  assert.deepEqual(rec.order, ["scheduler"], "a cancelled queue entry is not something to narrate")
  assert.equal(rec.warnings.length, 0, JSON.stringify(rec.warnings))
})

test("a self-edit job that never started still wakes, because its branch needs a report", async () => {
  const rec = recorder({ isSelfEdit: () => true })
  const handler = jobExitHandler(rec.wiring)
  assert.equal(await handler({ ...JOB, neverStarted: true }), undefined)
  assert.deepEqual(rec.order, ["scheduler", "wake"])
})

test("a started job keeps its wake even when the self-edit probe misses", async () => {
  const rec = recorder({ isSelfEdit: () => false })
  const handler = jobExitHandler(rec.wiring)
  assert.equal(await handler(JOB), undefined)
  assert.deepEqual(rec.order, ["scheduler", "wake"])
})

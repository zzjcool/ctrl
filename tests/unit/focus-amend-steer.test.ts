import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { readJob } from "../../src/jobs/store.ts"
import { readyQueue } from "../../src/kernel/schedule/readiness.ts"
import type { BlockedRef } from "../../src/kernel/focus/types.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getFocus, renewFocusLease, transitionFocus, upsertFocus } from "../../src/memory/focus.ts"
import { createFocusAmendTool, FOCUS_AMEND_TOOL } from "../../src/memory/focus-amend.ts"
import type { FocusAmendWorker } from "../../src/memory/focus-amend.ts"
import { appendFocusRevision, listFocusOrigins, listFocusRevisions } from "../../src/memory/focus-ledger.ts"
import { resolveRef } from "../../src/memory/focus-resolve.ts"
import { memoryDbPath } from "../../src/memory/db.ts"
import type {
  ControlFrame,
  Frame,
  SettledFrame,
  SubmitFrame,
  WorkerCommandAck,
  WorkerHandle,
  WorkerSpawnSpec,
  WorkerSteerInput,
} from "../../src/ports/worker.ts"
import { WORKER_PROTOCOL_VERSION } from "../../src/ports/worker.ts"
import type { WorkerSupervisorOptions } from "../../src/workers/supervisor.ts"
import { rmTree } from "../support/scratch.ts"

const scratch: string[] = []

after(async () => {
  for (const dir of scratch) await rmTree(dir)
})

async function home(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-focus-amend-"))
  scratch.push(dir)
  return dir
}

interface Steered {
  steers: WorkerSteerInput[]
  aborts: Array<{ clearQueue?: boolean } | undefined>
  options: WorkerSupervisorOptions[]
}

interface RecordedWorker extends FocusAmendWorker {
  steers: WorkerSteerInput[]
  aborts: Array<{ clearQueue?: boolean } | undefined>
  stops: string[]
}

function recordingWorker(steerable: boolean): RecordedWorker {
  const worker: RecordedWorker = {
    steers: [],
    aborts: [],
    stops: [],
    isSteerable: () => steerable,
    steer: async (_jobId, input) => {
      worker.steers.push(input)
      return { ok: true, disposition: "queued" }
    },
    abortJob: async (_jobId, opts) => {
      worker.aborts.push(opts)
      return { ok: true, disposition: "handled" }
    },
    stop: async (jobId) => {
      worker.stops.push(jobId)
      return { ok: true, output: `stopped ${jobId}` }
    },
  }
  return worker
}

function fakeWorkerFactory(state: Steered, ack: WorkerCommandAck, steerable = true) {
  return (_spec: WorkerSpawnSpec, options: WorkerSupervisorOptions): WorkerHandle => {
    state.options.push(options)
    const listeners = new Set<(frame: Frame) => void>()
    const handle: WorkerHandle = {
      jobId: options.jobId,
      pid: process.pid,
      steerable,
      submit: (frame: SubmitFrame) => void frame,
      control: (frame: ControlFrame) => {
        if (frame.action !== "cancel" && frame.action !== "interrupt") return
        const settled: SettledFrame = {
          v: WORKER_PROTOCOL_VERSION,
          type: "settled",
          jobId: options.jobId,
          outcome: "cancelled",
          code: null,
          reason: frame.reason ?? "cancel",
          at: new Date().toISOString(),
        }
        for (const listener of listeners) listener(settled)
      },
      steer: async (input: WorkerSteerInput) => {
        state.steers.push(input)
        return ack
      },
      abort: async (input?: { clearQueue?: boolean }) => {
        state.aborts.push(input)
        return { ok: true, disposition: "handled" }
      },
      onFrame: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      close: async () => undefined,
    }
    return handle
  }
}

async function waitForRunning(runner: JobRunner, agentHome: string, id: string): Promise<void> {
  const deadline = Date.now() + 5_000
  for (;;) {
    const job = readJob(agentHome, id)
    if (job !== undefined && job.state === "running" && runner.liveJobIds().has(id)) return
    if (Date.now() > deadline) throw new Error(`job ${id} never started (last: ${JSON.stringify(job)})`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function context(originSeqs?: readonly number[]): ToolContext {
  return {
    cwd: "/tmp",
    allowBash: false,
    timeoutMs: 10_000,
    maxOutputChars: 8_000,
    ...(originSeqs === undefined ? {} : { originSeqs }),
  }
}

interface LiveBench {
  agentHome: string
  db: ReturnType<typeof openMemoryDb>
  runner: JobRunner
  state: Steered
  focusId: string
  jobId: string
  tool: ToolSpec
  changed: string[]
  close: () => Promise<void>
}

async function liveBench(
  ack: WorkerCommandAck = { ok: true, disposition: "queued" },
  steerable = true,
): Promise<LiveBench> {
  const agentHome = await home()
  const cwd = await home()
  const state: Steered = { steers: [], aborts: [], options: [] }
  const runner = new JobRunner({
    agentHome,
    piBin: process.execPath,
    piProvider: "any-endpoint",
    model: "test-model",
    thinking: "max",
    workerFactory: fakeWorkerFactory(state, ack, steerable),
  })
  const db = openMemoryDb(memoryDbPath(agentHome))
  const focusId = "foc-amend-live"
  upsertFocus(db, {
    id: focusId,
    text: "把收件箱收尾",
    title: "收件箱收尾",
    accept: "连发不丢",
    state: "doing",
    evidence: ["seeded doing item"],
  })
  const reply = runner.delegate({ task: "只读 count the files", cwd, focusId }, cwd)
  assert.equal(reply.ok, true, reply.output)
  const jobId = reply.id as string
  await waitForRunning(runner, agentHome, jobId)
  renewFocusLease(db, focusId, jobId)
  const changed: string[] = []
  const tool = createFocusAmendTool({
    db,
    worker: runner,
    runningJobIds: () => [],
    onFocusChange: (id) => changed.push(id),
  })
  return {
    agentHome,
    db,
    runner,
    state,
    focusId,
    jobId,
    tool,
    changed,
    close: async () => {
      await runner.stop(jobId)
      db.close()
    },
  }
}

test("the amend tool is named focus_amend and takes focus_id, text, mode and images", () => {
  const tool = createFocusAmendTool({ db: undefined })
  assert.equal(tool.name, FOCUS_AMEND_TOOL)
  const properties = tool.parameters.properties as Record<string, { enum?: readonly string[] }>
  assert.deepEqual(tool.parameters.required, ["focus_id", "text"])
  assert.deepEqual(properties.mode?.enum, ["append", "redirect"])
  assert.equal("images" in properties, true)
})

test("append reaches the live rpc worker and marks the revision steered", async () => {
  const bench = await liveBench()
  try {
    const result = await bench.tool.execute(
      { focus_id: bench.focusId, text: "顺手把测试数量也带上" },
      context([301, 302]),
    )
    assert.equal(result.ok, true, result.output)
    assert.match(result.output, new RegExp(`已实时注入运行中 worker ${bench.jobId}`))
    assert.match(result.output, /disposition=queued/)
    const revisions = listFocusRevisions(bench.db, bench.focusId)
    assert.equal(revisions.length, 1)
    const revision = revisions[0]
    assert.ok(revision !== undefined)
    assert.equal(revision.kind, "append")
    assert.equal(revision.status, "steered")
    assert.equal(revision.deliveredJobId, bench.jobId)
    assert.deepEqual(bench.state.steers, [
      { id: revision.id, text: "顺手把测试数量也带上", mode: "steer" },
    ])
    assert.deepEqual(listFocusOrigins(bench.db, bench.focusId), [301, 302])
    assert.deepEqual(bench.changed, [bench.focusId])
  } finally {
    await bench.close()
  }
})

test("append on a worker that is settling keeps the revision pending instead of losing it", async () => {
  const bench = await liveBench({ ok: false, reason: "settling" })
  try {
    const result = await bench.tool.execute({ focus_id: bench.focusId, text: "别忘了截图" }, context([303]))
    assert.equal(result.ok, true, result.output)
    assert.match(result.output, new RegExp(`worker ${bench.jobId}`))
    assert.match(result.output, /settling/)
    assert.match(result.output, /pending/)
    const revision = listFocusRevisions(bench.db, bench.focusId)[0]
    assert.ok(revision !== undefined)
    assert.equal(revision.status, "pending", "a refused steer must not eat the words")
    assert.equal(revision.deliveredJobId, undefined)
    assert.deepEqual(bench.state.steers.map((steer) => steer.text), ["别忘了截图"])
    assert.deepEqual(bench.changed, [bench.focusId], "the scheduler is nudged for the fallback run")
  } finally {
    await bench.close()
  }
})

test("redirect aborts the worker, supersedes the open revision and reopens the item", async () => {
  const bench = await liveBench()
  try {
    const stale = appendFocusRevision(bench.db, { focusId: bench.focusId, kind: "append", text: "旧的口径" })
    const result = await bench.tool.execute(
      { focus_id: bench.focusId, text: "不要收件箱了，改成做 steer 面板", mode: "redirect" },
      context([401]),
    )
    assert.equal(result.ok, true, result.output)
    assert.match(result.output, new RegExp(`已中止 worker ${bench.jobId}`))
    assert.deepEqual(bench.state.aborts, [{ clearQueue: true }])
    const revisions = listFocusRevisions(bench.db, bench.focusId)
    assert.equal(revisions.find((revision) => revision.id === stale.id)?.status, "superseded")
    const fresh = revisions.find((revision) => revision.kind === "redirect")
    assert.ok(fresh !== undefined)
    assert.equal(fresh.status, "pending")
    const item = getFocus(bench.db, bench.focusId)
    assert.equal(item?.state, "open", "the item is dispatched again from the new words")
    assert.equal(item?.leaseJobId, undefined, "the old lease is released")
    assert.deepEqual(bench.changed, [bench.focusId])
  } finally {
    await bench.close()
  }
})

test("append with no worker on the item waits as a pending revision", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const item = upsertFocus(db, { text: "写 v7 的验收记录", title: "验收记录", accept: "四条门禁都贴出来" })
    const changed: string[] = []
    const tool = createFocusAmendTool({ db, onFocusChange: (id) => changed.push(id) })
    const result = await tool.execute({ focus_id: item.id, text: "顺带贴上 typecheck 的输出" }, context([9]))
    assert.equal(result.ok, true, result.output)
    assert.match(result.output, /下次派单自动生效/)
    const revision = listFocusRevisions(db, item.id)[0]
    assert.ok(revision !== undefined)
    assert.equal(revision.status, "pending")
    assert.deepEqual(listFocusOrigins(db, item.id), [9])
    assert.deepEqual(changed, [item.id])
  } finally {
    db.close()
  }
})

test("a done or dropped item is never rewritten in place", async () => {
  const db = openMemoryDb(":memory:")
  try {
    upsertFocus(db, { id: "foc-closed", text: "已经做完的事", title: "做完", state: "done", evidence: ["ci green"] })
    const tool = createFocusAmendTool({ db })
    const append = await tool.execute({ focus_id: "foc-closed", text: "再来一条" }, context([7]))
    assert.equal(append.ok, true, append.output)
    assert.match(append.output, /已经 done/)
    assert.match(append.output, /parent="foc-closed"/)
    const redirect = await tool.execute({ focus_id: "foc-closed", text: "改个方向", mode: "redirect" }, context())
    assert.equal(redirect.ok, true, redirect.output)
    assert.match(redirect.output, /redirect 也不会/)
    assert.deepEqual(listFocusRevisions(db, "foc-closed"), [], "the closed item keeps its evidence trail")
    assert.equal(getFocus(db, "foc-closed")?.state, "done")
  } finally {
    db.close()
  }
})

test("an unknown focus and an empty text are refused before anything is written", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createFocusAmendTool({ db })
    const missing = await tool.execute({ focus_id: "foc-ghost", text: "有内容" }, context())
    assert.match(missing.output, /foc-ghost/)
    const blank = await tool.execute({ focus_id: "foc-ghost", text: "   " }, context())
    assert.match(blank.output, /requires text/)
  } finally {
    db.close()
  }
})

test("redirect stops a running worker that cannot be steered instead of leaving it beside a new one", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const item = upsertFocus(db, {
      id: "foc-attached",
      text: "重启后接管的活",
      title: "接管",
      accept: "不并发撞车",
      state: "doing",
      evidence: ["attached at boot"],
      blockedBy: [{ kind: "job", id: "job-attached" }],
    })
    renewFocusLease(db, item.id, "job-attached")
    const worker = recordingWorker(false)
    const tool = createFocusAmendTool({ db, worker, runningJobIds: () => [] })
    const result = await tool.execute({ focus_id: item.id, text: "改方向", mode: "redirect" }, context([11]))
    assert.equal(result.ok, true, result.output)
    assert.match(result.output, /已中止 worker job-attached/)
    assert.deepEqual(worker.stops, ["job-attached"], "an unstereable process is stopped, never ignored")
    assert.deepEqual(worker.aborts, [], "a process without stdin has no rpc channel to abort")
    assert.deepEqual(worker.steers, [], "redirect never steers")
    const reopened = getFocus(db, item.id)
    assert.equal(reopened?.state, "open")
    assert.equal(reopened?.leaseJobId, undefined)
    assert.deepEqual(reopened?.blockedBy ?? [], [], "the stopped job is no longer a dependency")
  } finally {
    db.close()
  }
})

test("redirect drops the stopped job from blockedBy so the scheduler sees the item as ready again", async () => {
  const agentHome = await home()
  const db = openMemoryDb(":memory:")
  try {
    const prereq = upsertFocus(db, {
      id: "foc-prereq",
      text: "前置",
      title: "前置",
      state: "done",
      evidence: ["shipped"],
    })
    const item = upsertFocus(db, {
      id: "foc-waiting",
      text: "等旧 job 的活",
      title: "等旧 job",
      accept: "立刻可重派",
      state: "open",
      blockedBy: [
        { kind: "job", id: "job-live" },
        { kind: "focus", id: prereq.id },
      ],
    })
    const resolve = (ref: BlockedRef) => resolveRef({ db, agentHome }, ref)
    assert.equal(
      readyQueue([item], resolve).some((entry) => entry.id === item.id),
      false,
      "a job that has not succeeded holds the item back",
    )
    const worker = recordingWorker(false)
    const tool = createFocusAmendTool({ db, worker, runningJobIds: () => ["job-live"] })
    const result = await tool.execute({ focus_id: item.id, text: "换个做法", mode: "redirect" }, context([12]))
    assert.equal(result.ok, true, result.output)
    assert.deepEqual(worker.stops, ["job-live"])
    const reopened = getFocus(db, item.id)
    assert.ok(reopened !== undefined)
    assert.deepEqual(
      reopened.blockedBy,
      [{ kind: "focus", id: prereq.id }],
      "the stopped job ref is gone, the real dependency stays",
    )
    assert.equal(
      readyQueue([reopened, prereq], resolve).some((entry) => entry.id === item.id),
      true,
      "the scheduler dispatches it again at once",
    )
  } finally {
    db.close()
  }
})

test("redirect tears down an attached, unstereable worker through the runner and reopens the item", async () => {
  const bench = await liveBench({ ok: true, disposition: "queued" }, false)
  try {
    transitionFocus(bench.db, {
      id: bench.focusId,
      blockedBy: [{ kind: "job", id: bench.jobId }],
      system: true,
      systemKind: "dispatch-claim",
      systemReason: "the worker took the ticket",
    })
    assert.equal(bench.runner.isSteerable(bench.jobId), false, "a job attached at boot has no stdin")
    const result = await bench.tool.execute(
      { focus_id: bench.focusId, text: "不要这个方向了", mode: "redirect" },
      context([13]),
    )
    assert.equal(result.ok, true, result.output)
    assert.match(result.output, new RegExp(`已中止 worker ${bench.jobId}`))
    assert.equal(bench.runner.liveJobIds().has(bench.jobId), false, "the old process is gone before a new one starts")
    assert.notEqual(readJob(bench.agentHome, bench.jobId)?.state, "running")
    assert.deepEqual(bench.state.steers, [], "redirect never steers")
    assert.deepEqual(bench.state.aborts, [], "no rpc abort on a process without stdin")
    const reopened = getFocus(bench.db, bench.focusId)
    assert.equal(reopened?.state, "open")
    assert.equal(reopened?.leaseJobId, undefined)
    assert.deepEqual(reopened?.blockedBy ?? [], [])
  } finally {
    await bench.close()
  }
})

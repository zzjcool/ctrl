import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent"
import { JobRunner } from "../../src/jobs/runner.ts"
import { InProcessWorkers } from "../../src/runtime/inprocess-dispatch.ts"
import { listJobIds, readJob, readJobLog, readJobMeta } from "../../src/jobs/store.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  encodeFocusFrame,
  isFocusDaemonWorkerSettledPush,
  parseFocusFrame,
  splitFocusFrames,
} from "../../src/runtime/focus-protocol.ts"
import type { FocusDaemonWorkerStartSpec } from "../../src/runtime/focus-protocol.ts"
import { startFocusDaemon } from "../../src/runtime/focus-daemon.ts"
import { DaemonFocusActorRuntime } from "../../src/runtime/focus-client.ts"
import { createEchoFocusSessionFactory } from "../../src/runtime/focus-session.ts"
import { daemonWorkerStatus, stopDaemonWorker } from "../../src/runtime/focus-worker-client.ts"
import { workerMemoryToolDefinitions, workerSystemAppend, workerToolNames } from "../../src/runtime/inprocess-worker.ts"
import { workerMemoryOrigin } from "../../src/memory/shared-memory.ts"
import type { WorkerRunSpec, WorkerSessionFactory, WorkerSessionLike } from "../../src/runtime/inprocess-worker.ts"
import { git } from "../../src/selfedit/git.ts"
import { clearSettingsCache } from "../../src/settings/settings.ts"
import { rmTreeSync } from "../support/scratch.ts"

interface TokenUsageBehavior {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
}

interface CompactionBehavior {
  aborted?: boolean
  usage?: TokenUsageBehavior
}

interface Behavior {
  ms?: number
  fail?: string
  text?: string
  toolDelta?: string
  usage?: TokenUsageBehavior
  compaction?: CompactionBehavior
}

interface FakeHarness {
  factory: WorkerSessionFactory
  specs: Map<string, WorkerRunSpec>
  sessions: Map<string, FakeSession>
  peak: () => number
  track(on: boolean): void
}

class FakeSession implements WorkerSessionLike {
  readonly spec: WorkerRunSpec
  readonly behavior: Behavior
  readonly steered: string[] = []
  aborted = false
  private readonly listeners = new Set<(event: AgentSessionEvent) => void>()
  private readonly harness: FakeHarness
  private wake: (() => void) | undefined

  constructor(spec: WorkerRunSpec, behavior: Behavior, harness: FakeHarness) {
    this.spec = spec
    this.behavior = behavior
    this.harness = harness
  }

  subscribe(listener: (event: AgentSessionEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(record: Record<string, unknown>): void {
    for (const listener of [...this.listeners]) listener(record as unknown as AgentSessionEvent)
  }

  private wait(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      if (ms <= 0) {
        resolve()
        return
      }
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        if (this.wake === finish) this.wake = undefined
        resolve()
      }
      const timer = setTimeout(finish, ms)
      timer.unref?.()
      this.wake = finish
    })
  }

  async prompt(text: string): Promise<void> {
    this.harness.track(true)
    try {
      this.emit({ type: "turn_start" })
      this.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `working: ${text}` } })
      if (this.behavior.toolDelta !== undefined) {
        this.emit({
          type: "message_update",
          assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: this.behavior.toolDelta },
        })
      }
      this.emit({
        type: "tool_execution_start",
        toolCallId: `${this.spec.jobId}-call`,
        toolName: "bash",
        args: { command: "echo hi" },
      })
      this.emit({
        type: "tool_execution_end",
        toolCallId: `${this.spec.jobId}-call`,
        toolName: "bash",
        result: "hi",
        isError: false,
      })
      await this.wait(this.behavior.ms ?? 0)
      if (this.behavior.fail !== undefined) throw new Error(this.behavior.fail)
      if (this.behavior.compaction !== undefined) {
        this.emit({
          type: "compaction_end",
          reason: "threshold",
          aborted: this.behavior.compaction.aborted === true,
          result: { usage: this.behavior.compaction.usage ?? {} },
        })
      }
      this.emit({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: this.behavior.text ?? `done ${this.spec.jobId}` }],
          usage: this.behavior.usage ?? { input: 20, output: 7, cacheRead: 4, cacheWrite: 6 },
          model: "fake-model",
        },
      })
      this.emit({ type: "turn_end" })
    } finally {
      this.harness.track(false)
    }
  }

  async steer(text: string): Promise<void> {
    this.steered.push(text)
  }

  async followUp(text: string): Promise<void> {
    this.steered.push(text)
  }

  async abort(): Promise<void> {
    this.aborted = true
    this.wake?.()
  }

  dispose(): void {
    this.listeners.clear()
  }
}

function makeFakeHarness(behaviorOf: (spec: WorkerRunSpec) => Behavior = () => ({})): FakeHarness {
  const specs = new Map<string, WorkerRunSpec>()
  const sessions = new Map<string, FakeSession>()
  let active = 0
  let peak = 0
  const harness: FakeHarness = {
    specs,
    sessions,
    peak: () => peak,
    track: (on: boolean): void => {
      active = on ? active + 1 : Math.max(0, active - 1)
      peak = Math.max(peak, active)
    },
    factory: async ({ spec }) => {
      specs.set(spec.jobId, spec)
      const session = new FakeSession(spec, behaviorOf(spec), harness)
      sessions.set(spec.jobId, session)
      return session
    },
  }
  return harness
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitUntil(read: () => boolean | Promise<boolean>, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await read()) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(20)
  }
}

async function mustGit(repo: string, args: string[]): Promise<void> {
  const result = await git(repo, args)
  assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
}

async function makeRepo(): Promise<string> {
  const repo = mkdtempSync(path.join(tmpdir(), "ctrl-inproc-repo-"))
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["config", "user.email", "inproc@example.com"],
    ["config", "user.name", "inproc"],
    ["config", "commit.gpgsign", "false"],
  ]) {
    await mustGit(repo, args)
  }
  writeFileSync(path.join(repo, "README.md"), "# scratch\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

interface Harness {
  agentHome: string
  socketPath: string
  runtime: DaemonFocusActorRuntime
  runner: JobRunner
  workers: InProcessWorkers
  fakes: FakeHarness
  db: ReturnType<typeof openMemoryDb>
  close(): Promise<void>
}

async function startHarness(
  options: { behavior?: (spec: WorkerRunSpec) => Behavior; workspace?: string } = {},
): Promise<Harness> {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-inproc-root-"))
  const agentHome = path.join(root, "home")
  mkdirSync(agentHome, { recursive: true })
  const socketPath = path.join(root, "focus.sock")
  const fakes = makeFakeHarness(options.behavior)
  const daemon = await startFocusDaemon({
    socketPath,
    agentHome,
    sessionFactory: createEchoFocusSessionFactory(),
    workerFactory: fakes.factory,
  })
  const runtime = new DaemonFocusActorRuntime({ agentHome, socketPath })
  const db = openMemoryDb(":memory:")
  const runner = new JobRunner({ agentHome, usageDb: () => db })
  const workers = new InProcessWorkers({ runtime, jobs: runner, agentHome, memoryDbPath: path.join(agentHome, "memory.db") })
  await runtime.pingDaemon()
  return {
    agentHome,
    socketPath,
    runtime,
    runner,
    workers,
    fakes,
    db,
    close: async () => {
      await runtime.close().catch(() => undefined)
      await daemon.close().catch(() => undefined)
      runtime.setWorkerSettledHandler(undefined)
      db.close()
      clearSettingsCache()
      rmTreeSync(root)
      if (options.workspace !== undefined) rmTreeSync(options.workspace)
    },
  }
}

function settleSpec(jobId: string, extra: Partial<FocusDaemonWorkerStartSpec> = {}): FocusDaemonWorkerStartSpec {
  return {
    jobId,
    cwd: "/tmp",
    task: "do the thing",
    readOnly: false,
    sessionDir: "/tmp",
    logPath: "/tmp/out.log",
    ...extra,
  }
}

test("worker daemon frames round-trip and malformed worker specs are rejected", () => {
  const spec = settleSpec("20260101T000000Z-abcdef")
  const frames = [
    { id: "1", op: "worker_start", spec },
    { id: "2", op: "worker_stop", jobId: spec.jobId, reason: "stop" },
    { id: "3", op: "worker_steer", jobId: spec.jobId, text: "keep going", mode: "follow_up" },
    { id: "4", op: "worker_status", jobId: spec.jobId },
    { id: "5", op: "worker_list" },
  ]
  for (const frame of frames) {
    const parsed = parseFocusFrame(encodeFocusFrame(frame as never))
    assert.deepEqual(parsed, frame, `frame ${String(frame.op)} must round-trip`)
  }
  const settled = {
    push: "worker_settled",
    frame: {
      v: 1,
      type: "settled",
      jobId: spec.jobId,
      outcome: "exited",
      code: 0,
      at: new Date().toISOString(),
      usage: { calls: 1, promptTokens: 10, completionTokens: 2 },
    },
  }
  const parsedPush = parseFocusFrame(encodeFocusFrame(settled as never))
  assert.ok(parsedPush !== undefined && isFocusDaemonWorkerSettledPush(parsedPush))
  assert.equal(parsedPush.frame.outcome, "exited")
  const badSpec = parseFocusFrame(JSON.stringify({ id: "6", op: "worker_start", spec: { jobId: "x" } }))
  assert.equal(badSpec, undefined)
  const badOutcome = parseFocusFrame(
    JSON.stringify({ push: "worker_settled", frame: { ...settled.frame, outcome: "exploded" } }),
  )
  assert.equal(badOutcome, undefined)
})

test("readOnly workers get the read-only tool whitelist and full workers keep bash/edit/write", () => {
  const readOnly = workerToolNames(settleSpec("20260101T000000Z-aaaaaa", { readOnly: true }))
  assert.deepEqual(readOnly, ["read", "grep", "find", "ls", "search_context", "recall", "remember", "codemode"])
  const full = workerToolNames(settleSpec("20260101T000000Z-bbbbbb", { readOnly: false }))
  for (const tool of ["read", "bash", "edit", "write", "grep", "find", "ls", "search_context", "recall", "remember", "codemode"]) {
    assert.ok(full.includes(tool), `${tool} must stay available to a full worker`)
  }
})

test("worker prompts prioritize codemode and batch memory calls for read-only and full workers", () => {
  const full = workerSystemAppend(settleSpec("20260101T000000Z-cccccc"))
  const readOnly = workerSystemAppend(settleSpec("20260101T000000Z-dddddd", { readOnly: true }))
  for (const prompt of [full, readOnly]) {
    assert.match(prompt, /优先用 codemode/u)
    assert.match(prompt, /recall.*patterns/u)
    assert.match(prompt, /remember.*entries/u)
  }
  assert.match(readOnly, /codemode/u)
  assert.doesNotMatch(readOnly, /\bbash\b/u)
  assert.doesNotMatch(readOnly, /\bedit\b/u)
})

test("worker memory tools support batch remember entries and batch recall patterns", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-inproc-mem-"))
  const dbPath = path.join(dir, "memory.db")
  const origin = workerMemoryOrigin("20260101T000000Z-batch")
  try {
    const tools = workerMemoryToolDefinitions(dbPath, origin)
    const remember = tools.find((tool) => tool.name === "remember")
    const recall = tools.find((tool) => tool.name === "recall")
    assert.ok(remember !== undefined && recall !== undefined)
    const written = await remember.execute("call-1", {
      entries: [
        { kind: "fact", text: "worker batch alpha fact" },
        { kind: "lesson", text: "worker batch beta lesson" },
      ],
    })
    assert.equal(written.details.ok, true, written.content[0]?.text)
    const parsed = JSON.parse(written.content[0]?.text ?? "{}") as { count?: number; entries?: unknown[] }
    assert.equal(parsed.count, 2)
    assert.equal(parsed.entries?.length, 2)
    const db = openMemoryDb(dbPath)
    try {
      const rows = db.prepare("SELECT text, origin FROM memories ORDER BY id").all() as Array<{
        text: string
        origin: string
      }>
      assert.equal(rows.length, 2)
      assert.ok(rows.every((row) => row.origin === origin), `rows must carry ${origin}`)
      assert.deepEqual(rows.map((row) => row.text).sort(), ["worker batch alpha fact", "worker batch beta lesson"])
    } finally {
      db.close()
    }
    const recalled = await recall.execute("call-2", { mode: "grep", patterns: ["alpha", "beta"] })
    assert.equal(recalled.details.ok, true, recalled.content[0]?.text)
    const text = recalled.content[0]?.text ?? ""
    assert.match(text, /alpha/u)
    assert.match(text, /beta/u)
    assert.match(text, /2 patterns/u)
  } finally {
    rmTreeSync(dir)
  }
})

test("an in-process worker runs in the daemon, logs, and settles through the runner", async () => {
  const h = await startHarness({ behavior: () => ({ ms: 30, text: "all done here" }) })
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-inproc-work-"))
  try {
    const reply = await h.workers.dispatch({ task: "say hi", cwd: workspace, focusId: "foc-1" })
    assert.equal(reply.ok, true, reply.error)
    const jobId = reply.jobId
    assert.ok(jobId !== undefined && jobId !== "")
    const meta = readJobMeta(h.agentHome, jobId)
    assert.equal(meta?.backend, "inprocess")
    assert.equal(meta?.focusId, "foc-1")
    assert.equal(meta?.pid, h.runtime.daemonPid)
    await waitUntil(() => readJob(h.agentHome, jobId)?.state === "exited", "in-process worker settle")
    const log = readJobLog(h.agentHome, jobId, { lines: 0 }).text
    assert.match(log, /→ bash/u)
    assert.match(log, /← hi/u)
    assert.match(log, /assistant: all done here/u)
    const view = readJob(h.agentHome, jobId)
    assert.equal(view?.usage?.promptTokens, 30)
    assert.equal(view?.usage?.completionTokens, 7)
    const usageRows = (): Array<Record<string, unknown>> =>
      h.db
        .prepare("SELECT kind, prompt_tokens, completion_tokens, cached_tokens, ms FROM usage WHERE job_id = ?")
        .all(jobId) as Array<Record<string, unknown>>
    await waitUntil(() => usageRows().length === 1, "worker usage row")
    const rows = usageRows()
    assert.equal(rows[0]?.kind, "worker")
    assert.equal(rows[0]?.prompt_tokens, 30)
    assert.equal(rows[0]?.completion_tokens, 7)
    assert.equal(rows[0]?.cached_tokens, 4)
    assert.ok(typeof rows[0]?.ms === "number" && (rows[0]?.ms as number) > 0, "worker usage records the run duration")
  } finally {
    await h.close()
    rmTreeSync(workspace)
  }
})

test("in-process worker streamed tool-call arguments feed the speed meter", async () => {
  const h = await startHarness({
    behavior: () => ({
      ms: 900,
      text: "done",
      toolDelta: "x".repeat(150),
      usage: { input: 20, output: 70, cacheRead: 0, cacheWrite: 0 },
    }),
  })
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-inproc-work-"))
  const speeds: number[] = []
  const workerSpeeds: Array<{ focusId: string; tps: number }> = []
  h.runtime.setSpeedHandler((tps) => speeds.push(tps))
  h.runtime.setWorkerSpeedHandler((focusId, tps) => workerSpeeds.push({ focusId, tps }))
  try {
    const reply = await h.workers.dispatch({ task: "say hi", cwd: workspace, focusId: "foc-1" })
    assert.equal(reply.ok, true, reply.error)
    await waitUntil(() => speeds.some((tps) => tps >= 20), "worker speed push with tool delta", 5_000)
    await waitUntil(() => workerSpeeds.some((entry) => entry.focusId === "foc-1" && entry.tps >= 20), "per-focus worker speed push", 5_000)
    assert.equal(workerSpeeds.some((entry) => entry.focusId !== "foc-1"), false, "worker speed is attributed to its focus")
    await waitUntil(() => readJob(h.agentHome, reply.jobId ?? "")?.state === "exited", "in-process worker settle")
    await waitUntil(
      () => workerSpeeds.some((entry) => entry.focusId === "foc-1" && entry.tps === 0),
      "per-focus worker speed decays to zero",
      4_000,
    )
  } finally {
    await h.close()
    rmTreeSync(workspace)
  }
})

test("parallel workers add per-focus speed and a reconnecting client recovers the live worker rate", async () => {
  const h = await startHarness({
    behavior: () => ({
      ms: 1_200,
      text: "done",
      toolDelta: "x".repeat(300),
      usage: { input: 20, output: 100, cacheRead: 0, cacheWrite: 0 },
    }),
  })
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-inproc-work-"))
  const perFocus = new Map<string, number>()
  h.runtime.setWorkerSpeedHandler((focusId, tps) => {
    perFocus.set(focusId, Math.max(perFocus.get(focusId) ?? 0, tps))
  })
  const reconnected: Array<{ focusId: string; tps: number }> = []
  const second = new DaemonFocusActorRuntime({ agentHome: h.agentHome, socketPath: h.socketPath })
  second.setWorkerSpeedHandler((focusId, tps) => reconnected.push({ focusId, tps }))
  try {
    const [first, other] = await Promise.all([
      h.workers.dispatch({ task: "first", cwd: workspace, focusId: "foc-a" }),
      h.workers.dispatch({ task: "second", cwd: workspace, focusId: "foc-a" }),
    ])
    assert.equal(first.ok, true, first.error)
    assert.equal(other.ok, true, other.error)
    await waitUntil(() => (perFocus.get("foc-a") ?? 0) >= 90, "two workers add up on one focus", 5_000)
    assert.equal(perFocus.has("foc-other"), false)
    await second.pingDaemon()
    await waitUntil(() => reconnected.some((entry) => entry.focusId === "foc-a" && entry.tps > 0), "reconnected client receives current worker rate", 2_000)
    await waitUntil(() => reconnected.some((entry) => entry.focusId === "foc-a" && entry.tps === 0), "reconnected client sees worker rate decay", 4_000)
  } finally {
    await second.close()
    await h.close()
    rmTreeSync(workspace)
  }
})

test("compaction_end usage is merged into the settled in-process worker usage", async () => {
  const h = await startHarness({
    behavior: () => ({
      ms: 10,
      usage: { input: 20, output: 7, cacheRead: 4, cacheWrite: 1 },
      compaction: { usage: { input: 1300, output: 120, cacheRead: 0, cacheWrite: 300 } },
    }),
  })
  try {
    const reply = await h.workers.dispatch({ task: "compact", cwd: "/tmp", focusId: "foc-compact" })
    assert.equal(reply.ok, true, reply.error)
    const jobId = reply.jobId ?? ""
    await waitUntil(() => readJob(h.agentHome, jobId)?.state === "exited", "compacting worker settle")
    const view = readJob(h.agentHome, jobId)
    assert.equal(view?.usage?.calls, 2)
    assert.equal(view?.usage?.promptTokens, 1625)
    assert.equal(view?.usage?.completionTokens, 127)
    assert.equal(view?.usage?.cachedTokens, 4)
    assert.equal(view?.usage?.model, "fake-model")
  } finally {
    await h.close()
  }
})

test("an aborted compaction_end adds no usage to the settled worker", async () => {
  const h = await startHarness({
    behavior: () => ({
      ms: 5,
      usage: { input: 20, output: 7, cacheRead: 4, cacheWrite: 0 },
      compaction: { aborted: true, usage: { input: 1300, output: 120, cacheRead: 0, cacheWrite: 0 } },
    }),
  })
  try {
    const reply = await h.workers.dispatch({ task: "aborted compaction", cwd: "/tmp", focusId: "foc-compact-abort" })
    assert.equal(reply.ok, true, reply.error)
    const jobId = reply.jobId ?? ""
    await waitUntil(() => readJob(h.agentHome, jobId)?.state === "exited", "aborted compact worker settle")
    const view = readJob(h.agentHome, jobId)
    assert.equal(view?.usage?.calls, 1)
    assert.equal(view?.usage?.promptTokens, 24)
    assert.equal(view?.usage?.completionTokens, 7)
    assert.equal(view?.usage?.cachedTokens, 4)
  } finally {
    await h.close()
  }
})

test("two in-process workers run in parallel and share the focus cwd prefix", async () => {
  const workspace = await makeRepo()
  const h = await startHarness({ behavior: () => ({ ms: 400 }), workspace })
  try {
    const started = Date.now()
    const replies = await Promise.all([
      h.workers.dispatch({ task: "first task", cwd: workspace, focusId: "foc-2" }),
      h.workers.dispatch({ task: "second task", cwd: workspace, focusId: "foc-2" }),
    ])
    const ids = replies.map((reply) => {
      assert.equal(reply.ok, true, reply.error)
      assert.ok(reply.jobId !== undefined)
      return reply.jobId
    })
    await waitUntil(
      () => ids.every((id) => readJob(h.agentHome, id)?.state === "exited"),
      "both in-process workers settle",
    )
    const elapsed = Date.now() - started
    assert.equal(h.fakes.peak(), 2, "both workers were running at the same time")
    assert.ok(elapsed < 900, `2 x 400ms workers must overlap, took ${elapsed}ms instead of ~400ms`)
    const specs = ids.map((id) => h.fakes.specs.get(id))
    assert.ok(specs[0] !== undefined && specs[1] !== undefined)
    assert.equal(specs[0].cwd, workspace)
    assert.equal(specs[1].cwd, workspace)
    assert.equal(workerSystemAppend(specs[0]), workerSystemAppend(specs[1]))
    for (const meta of ids.map((id) => readJobMeta(h.agentHome, id))) {
      assert.equal(meta?.cwd, workspace)
      assert.equal(meta?.worktree, undefined)
      assert.equal(meta?.branch, undefined)
      assert.ok(existsSync(path.join(workspace, "README.md")), "the shared focus cwd holds the repo content")
    }
    assert.deepEqual(listJobIds(h.agentHome).sort(), [...ids].sort())
  } finally {
    await h.close()
  }
})

test("readOnly and full in-process workers share the focus cwd without per-worker worktrees", async () => {
  const workspace = await makeRepo()
  const h = await startHarness({ behavior: () => ({ ms: 20 }), workspace })
  try {
    const inputs = [
      { task: "survey the repo", cwd: workspace, focusId: "foc-ro", readOnly: true },
      { task: "edit the repo", cwd: workspace, focusId: "foc-rw", readOnly: false },
    ]
    const replies = await Promise.all(inputs.map((input) => h.workers.dispatch(input)))
    const ids = replies.map((reply) => {
      assert.equal(reply.ok, true, reply.error)
      const jobId = reply.jobId
      assert.ok(jobId !== undefined && jobId !== "")
      assert.equal(reply.output, `in-process worker ${jobId} in ${workspace}`)
      return jobId
    })
    await waitUntil(
      () => ids.every((id) => readJob(h.agentHome, id)?.state === "exited"),
      "readOnly and full workers settle",
    )
    for (const [index, id] of ids.entries()) {
      const expected = inputs[index]
      assert.ok(expected !== undefined)
      const meta = readJobMeta(h.agentHome, id)
      assert.equal(meta?.cwd, workspace)
      assert.equal(meta?.worktree, undefined)
      assert.equal(meta?.branch, undefined)
      const spec = h.fakes.specs.get(id)
      assert.equal(spec?.cwd, workspace)
      assert.equal(spec?.task, expected.task)
      assert.equal(spec?.readOnly, expected.readOnly)
    }
    assert.equal(existsSync(path.join(h.agentHome, "worktrees", "delegate")), false)
    assert.equal(existsSync(path.join(workspace, ".git", "worktrees")), false)
  } finally {
    await h.close()
  }
})

test("readOnly dispatch is forwarded to the daemon worker spec", async () => {
  const h = await startHarness({ behavior: () => ({ ms: 10 }) })
  try {
    const reply = await h.workers.dispatch({
      task: "survey the repo",
      cwd: "/tmp",
      focusId: "foc-3",
      readOnly: true,
    })
    assert.equal(reply.ok, true, reply.error)
    const spec = h.fakes.specs.get(reply.jobId ?? "")
    assert.equal(spec?.readOnly, true)
    await waitUntil(() => readJob(h.agentHome, reply.jobId ?? "")?.state === "exited", "readOnly worker settle")
  } finally {
    await h.close()
  }
})

test("a failing worker is captured as failed metadata and the daemon keeps serving", async () => {
  const h = await startHarness({
    behavior: (spec) => (spec.task.includes("boom") ? { fail: "model exploded" } : { ms: 10 }),
  })
  try {
    const bad = await h.workers.dispatch({ task: "boom", cwd: "/tmp", focusId: "foc-4" })
    assert.equal(bad.ok, true, bad.error)
    await waitUntil(() => readJob(h.agentHome, bad.jobId ?? "")?.state === "failed", "failed worker settle")
    const meta = readJobMeta(h.agentHome, bad.jobId ?? "")
    assert.equal(meta?.settleOutcome, "failed")
    const good = await h.workers.dispatch({ task: "still working", cwd: "/tmp", focusId: "foc-4" })
    assert.equal(good.ok, true, good.error)
    await waitUntil(() => readJob(h.agentHome, good.jobId ?? "")?.state === "exited", "second worker settle")
    const ping = await h.runtime.pingDaemon()
    assert.equal(ping.active >= 0, true)
    const status = await daemonWorkerStatus(h.runtime, good.jobId ?? "")
    assert.equal(status.state, "settled")
  } finally {
    await h.close()
  }
})

test("a worker timeout aborts the session and settles failed with the timeout reason", async () => {
  const h = await startHarness({ behavior: () => ({ ms: 5_000 }) })
  try {
    const workers = new InProcessWorkers({
      runtime: h.runtime,
      jobs: h.runner,
      agentHome: h.agentHome,
      memoryDbPath: path.join(h.agentHome, "memory.db"),
      timeoutMs: 80,
    })
    const started = Date.now()
    const reply = await workers.dispatch({ task: "slow", cwd: "/tmp", focusId: "foc-5" })
    assert.equal(reply.ok, true, reply.error)
    const jobId = reply.jobId ?? ""
    await waitUntil(() => readJob(h.agentHome, jobId)?.state === "failed", "timed-out worker settle")
    const meta = readJobMeta(h.agentHome, jobId)
    assert.equal(meta?.settleOutcome, "failed")
    assert.equal(h.fakes.sessions.get(jobId)?.aborted, true, "the daemon aborted the session on timeout")
    assert.ok(Date.now() - started < 3_000, "the timeout must fire long before the 5s prompt finishes")
  } finally {
    await h.close()
  }
})

test("subagent stop aborts a running in-process worker and the job reports killed", async () => {
  const h = await startHarness({ behavior: () => ({ ms: 5_000 }) })
  try {
    const reply = await h.workers.dispatch({ task: "long", cwd: "/tmp", focusId: "foc-6" })
    assert.equal(reply.ok, true, reply.error)
    const jobId = reply.jobId ?? ""
    assert.equal(readJob(h.agentHome, jobId)?.state, "running")
    const stopped = await h.runner.stop(jobId)
    assert.equal(stopped.ok, true, stopped.output)
    assert.equal(readJob(h.agentHome, jobId)?.state, "killed")
    const session = h.fakes.sessions.get(jobId)
    assert.equal(session?.aborted, true)
    const stoppedAgain = await stopDaemonWorker(h.runtime, jobId)
    assert.equal(stoppedAgain.ok, false)
  } finally {
    await h.close()
  }
})

test("a daemon that does not advertise worker support is never asked to run a worker", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-inproc-legacy-"))
  const socketPath = path.join(dir, "focus.sock")
  const calls: string[] = []
  const server = createServer((socket) => {
    let buffer = ""
    socket.on("data", (chunk) => {
      const split = splitFocusFrames(`${buffer}${chunk.toString("utf8")}`)
      buffer = split.rest
      for (const line of split.frames) {
        const frame = JSON.parse(line) as { id?: string; op?: string }
        if (frame.id === undefined || frame.op === undefined) continue
        calls.push(frame.op)
        if (frame.op === "ping") {
          socket.write(encodeFocusFrame({ id: frame.id, ok: true, data: { pid: 4242, version: 1, active: 0, buildId: "legacy-no-workers" } }))
          continue
        }
        socket.write(encodeFocusFrame({ id: frame.id, ok: false, error: "unsupported op" }))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  const runtime = new DaemonFocusActorRuntime({ agentHome: dir, socketPath, buildId: "legacy-no-workers" })
  try {
    assert.equal(await runtime.workersSupported(), false)
    assert.equal(await runtime.workersSupported(), false, "the capability is cached after the first probe")
    assert.deepEqual([...new Set(calls)], ["ping"], "only ping was sent, no worker op")
  } finally {
    await runtime.close().catch(() => undefined)
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
    rmTreeSync(dir)
  }
})

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent"
import type { ToolContext } from "../../src/engine/types.ts"
import type { FocusActorService } from "../../src/focus/service.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { readJob, readJobMeta } from "../../src/jobs/store.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { DaemonFocusActorRuntime } from "../../src/runtime/focus-client.ts"
import { startFocusDaemon } from "../../src/runtime/focus-daemon.ts"
import { createEchoFocusSessionFactory } from "../../src/runtime/focus-session.ts"
import type { WorkerRunSpec, WorkerSessionLike } from "../../src/runtime/inprocess-worker.ts"
import { createServerFocusActors } from "../../src/server/focus-runtime-wiring.ts"
import { loadSettings, setSettings } from "../../src/settings/settings.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

const FAKE_PI = `#!/bin/sh
IFS= read -r line
sleep 0.05
exit 0
`

interface FakeWorkerState {
  peak: number
  readonly specs: Map<string, WorkerRunSpec>
}

function fakeSessionFactory(state: FakeWorkerState, delayMs: number) {
  let active = 0
  return async ({ spec }: { spec: WorkerRunSpec }): Promise<WorkerSessionLike> => {
    state.specs.set(spec.jobId, spec)
    const listeners = new Set<(event: AgentSessionEvent) => void>()
    let wake: (() => void) | undefined
    return {
      async prompt(text: string) {
        active += 1
        state.peak = Math.max(state.peak, active)
        for (const listener of [...listeners]) {
          listener({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `run ${text}` } } as unknown as AgentSessionEvent)
        }
        await new Promise<void>((resolve) => {
          let done = false
          const finish = (): void => {
            if (done) return
            done = true
            clearTimeout(timer)
            if (wake === finish) wake = undefined
            resolve()
          }
          const timer = setTimeout(finish, delayMs)
          timer.unref?.()
          wake = finish
        })
        active = Math.max(0, active - 1)
        for (const listener of [...listeners]) {
          listener({
            type: "message_end",
            message: { role: "assistant", content: [{ type: "text", text: `result ${spec.jobId}` }], usage: { input: 5, output: 2 } },
          } as unknown as AgentSessionEvent)
        }
      },
      async steer() {},
      async followUp() {},
      async abort() {
        wake?.()
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      dispose() {
        listeners.clear()
      },
    }
  }
}

interface Harness {
  agentHome: string
  workspace: string
  db: ReturnType<typeof openMemoryDb>
  runtime: DaemonFocusActorRuntime
  runner: JobRunner
  service: FocusActorService
  state: FakeWorkerState
  close(): Promise<void>
}

async function startHarness(delayMs = 120): Promise<Harness> {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-backend-root-"))
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-backend-work-"))
  const agentHome = path.join(root, "home")
  const binDir = path.join(root, "bin")
  mkdirSync(agentHome, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  const fakePi = path.join(binDir, "pi")
  writeFileSync(fakePi, FAKE_PI, { mode: 0o755 })
  const socketPath = path.join(root, "focus.sock")
  const state: FakeWorkerState = { peak: 0, specs: new Map() }
  const daemon = await startFocusDaemon({
    socketPath,
    agentHome,
    sessionFactory: createEchoFocusSessionFactory(),
    workerFactory: fakeSessionFactory(state, delayMs),
  })
  const runtime = new DaemonFocusActorRuntime({ agentHome, socketPath })
  const db = openMemoryDb(":memory:")
  loadSettings(db)
  const runner = new JobRunner({ agentHome, piBin: fakePi, usageDb: () => db })
  const service = createServerFocusActors({ db, agentHome, workspace, jobs: runner, runtime })
  await runtime.pingDaemon()
  return {
    agentHome,
    workspace,
    db,
    runtime,
    runner,
    service,
    state,
    close: async () => {
      await runtime.close().catch(() => undefined)
      await daemon.close().catch(() => undefined)
      db.close()
      rmTreeSync(root)
      rmTreeSync(workspace)
    },
  }
}

async function openFocus(h: Harness): Promise<string> {
  const focus = await h.service.openFocus({
    title: "backend switch",
    goal: "prove the worker backend switch",
    cwd: h.workspace,
    checks: [{ kind: "command", run: "true" }],
    deployRequired: false,
  })
  return focus.id
}

function toolOf(h: Harness, focusId: string, name: string) {
  const tool = h.service.createToolsForFocus(focusId).find((entry) => entry.name === name)
  assert.ok(tool, `${name} is missing`)
  return tool
}

async function waitUntil(read: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (read()) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test("the default backend dispatches a parallel batch in-process and subagent_wait collects results", async () => {
  const h = await startHarness(150)
  try {
    const focusId = await openFocus(h)
    const started = Date.now()
    const batch = await toolOf(h, focusId, "dispatch_workers").execute(
      { tasks: [{ task: "one" }, { task: "two" }] },
      CTX,
    )
    assert.equal(batch.ok, true, batch.output)
    const ids = [...batch.output.matchAll(/#\d (\d{8}T\d{6}Z-[a-z0-9]{6})/gu)].map((match) => match[1] as string)
    assert.equal(ids.length, 2, batch.output)
    const waited = await toolOf(h, focusId, "subagent_wait").execute({ timeoutMs: 4_000 }, CTX)
    assert.equal(waited.ok, true, waited.output)
    const payload = JSON.parse(waited.output) as Record<string, any>
    assert.deepEqual([...payload.settled].sort(), [...ids].sort())
    assert.equal(payload.running.length, 0)
    assert.equal(payload.timedOut, false)
    assert.ok(Date.now() - started < 900, "the two 150ms workers must overlap")
    assert.equal(h.state.peak, 2)
    for (const worker of payload.workers as Array<Record<string, any>>) {
      assert.equal(worker.state, "exited")
      assert.match(String(worker.output), /result /u)
      assert.equal(worker.backend, "inprocess")
      const meta = readJobMeta(h.agentHome, String(worker.jobId))
      assert.equal(meta?.backend, "inprocess")
      assert.equal(meta?.focusId, focusId)
    }
    assert.equal(h.service.inspectFocus().find((item) => item.id === focusId)?.activeSubagents.length, 0)
    assert.equal(await h.runtime.workersSupported(), true, "the daemon advertises worker support")
  } finally {
    await h.close()
  }
})

test("workerBackend=job falls back to the job runner process path", async () => {
  const h = await startHarness(120)
  try {
    const focusId = await openFocus(h)
    setSettings(h.db, { workerBackend: "job" })
    const single = await toolOf(h, focusId, "dispatch_subagent").execute({ task: "run through the runner" }, CTX)
    assert.equal(single.ok, true, single.output)
    const jobId = single.output.match(/^subagent (\S+) dispatched/u)?.[1]
    assert.ok(jobId !== undefined, single.output)
    const meta = readJobMeta(h.agentHome, jobId)
    assert.notEqual(meta?.backend, "inprocess")
    assert.equal(h.state.specs.size, 0, "no in-process worker was created")
    await waitUntil(() => {
      const view = readJob(h.agentHome, jobId)
      return view !== undefined && view.state !== "running" && view.state !== "queued"
    }, "job backend worker settles")
    setSettings(h.db, { workerBackend: "inprocess" })
    const second = await toolOf(h, focusId, "dispatch_subagent").execute({ task: "back in process" }, CTX)
    assert.equal(second.ok, true, second.output)
    assert.equal(readJobMeta(h.agentHome, second.output.match(/^subagent (\S+) dispatched/u)?.[1] ?? "")?.backend, "inprocess")
  } finally {
    await h.close()
  }
})

test("focusMaxPerFocus and maxWorkers settings drive the dispatch guardrails", async () => {
  const h = await startHarness(40)
  try {
    const focusId = await openFocus(h)
    setSettings(h.db, { focusMaxPerFocus: 1 })
    const refused = await toolOf(h, focusId, "dispatch_workers").execute(
      { tasks: [{ task: "one" }, { task: "two" }] },
      CTX,
    )
    assert.equal(refused.ok, false)
    assert.match(refused.output, /focus .* limit reached: 0\/1 slots busy, 2 requested/u)
    setSettings(h.db, { focusMaxPerFocus: 4, maxWorkers: 1 })
    const capped = await toolOf(h, focusId, "dispatch_workers").execute(
      { tasks: [{ task: "one" }, { task: "two" }] },
      CTX,
    )
    assert.equal(capped.ok, false)
    assert.match(capped.output, /global subagent concurrency limit reached: 0\/1 slots busy, 2 requested/u)
    setSettings(h.db, { focusMaxPerFocus: 4, maxWorkers: 6 })
    const allowed = await toolOf(h, focusId, "dispatch_workers").execute(
      { tasks: [{ task: "one" }] },
      CTX,
    )
    assert.equal(allowed.ok, true, allowed.output)
    const waited = await toolOf(h, focusId, "subagent_wait").execute({ timeoutMs: 3_000 }, CTX)
    assert.equal(waited.ok, true, waited.output)
  } finally {
    await h.close()
  }
})

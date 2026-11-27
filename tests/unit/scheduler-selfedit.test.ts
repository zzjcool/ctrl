import assert from "node:assert/strict"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { readJobMeta } from "../../src/jobs/store.ts"
import type { JobRunner } from "../../src/jobs/runner.ts"
import { createSchedulerDispatch } from "../../src/server/server.ts"
import type { SelfEditGate, SelfEditStart, SelfEditStartOptions } from "../../src/selfedit/gate.ts"

const scratch: string[] = []

after(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return realpath(dir)
}

interface GateCall {
  task: string
  focusId?: string
}

interface DelegateCall {
  task: string
  cwd?: string
  focusId?: string
}

function fakeRunner(calls: DelegateCall[]): JobRunner {
  return {
    delegate: (input: DelegateCall) => {
      calls.push(input)
      return { ok: true, output: "started", id: `job-delegate-${calls.length}` }
    },
  } as unknown as JobRunner
}

function fakeGate(started: SelfEditStart, calls: GateCall[]): SelfEditGate {
  return {
    repoRoot: "/tmp/fake-repo",
    busy: false,
    start: async (task: string, opts: SelfEditStartOptions = {}) => {
      calls.push({ task, ...(opts.focusId === undefined ? {} : { focusId: opts.focusId }) })
      return started
    },
  } as unknown as SelfEditGate
}

test("a code focus starts a self-edit instead of an unprotected delegate job", async () => {
  const home = await scratchDir("ctrl-scheduler-selfedit-home-")
  const calls: GateCall[] = []
  const warnings: string[] = []
  const gate = fakeGate(
    { ok: true, output: "started", jobId: "job-selfedit", branch: "self/20261128-030000", worktree: "/tmp/self-wt" },
    calls,
  )
  const dispatch = createSchedulerDispatch({
    runner: fakeRunner([]),
    agentHome: home,
    workspace: "/tmp/not-a-repo",
    selfEdit: gate,
    warn: (line) => {
      warnings.push(line)
    },
  })
  const jobId = await dispatch("foc-code", "自动派单：focus foc-code\n\n任务：把 pump 派单改成走 self_edit", "self-edit")
  assert.equal(jobId, "job-selfedit", "the self-edit job id is what the scheduler claims")
  assert.deepEqual(
    calls.map((call) => call.focusId),
    ["foc-code"],
    "the focus is handed to the gate instead of being guessed from the doing list",
  )
  assert.match(calls[0]?.task ?? "", /把 pump 派单改成走 self_edit/u, "the task book reaches the worker whole")
  assert.equal(await readJobMeta(home, "job-selfedit"), undefined, "no delegate job is created")
  assert.match(warnings.join("\n"), /lands as a proposal, never straight on main/u)
})

test("a code focus is not dispatched at all when no self-edit gate is wired", async () => {
  const home = await scratchDir("ctrl-scheduler-selfedit-home-")
  const warnings: string[] = []
  const dispatch = createSchedulerDispatch({
    runner: fakeRunner([]),
    agentHome: home,
    workspace: "/tmp/not-a-repo",
    warn: (line) => {
      warnings.push(line)
    },
  })
  const jobId = await dispatch("foc-code", "把 pump 派单改成走 self_edit", "self-edit")
  assert.equal(jobId, undefined, "an unguarded write dispatch is refused")
  assert.match(warnings.join("\n"), /the focus changes code and no self-edit gate is wired/u)
  assert.match(warnings.join("\n"), /falling back to agent wake/u)
})

test("a self-edit the gate refuses falls back to the agent instead of running unguarded", async () => {
  const home = await scratchDir("ctrl-scheduler-selfedit-home-")
  const calls: GateCall[] = []
  const warnings: string[] = []
  const gate = fakeGate(
    { ok: false, output: "the workspace is not clean — commit or stash the changes before self_edit" },
    calls,
  )
  const dispatch = createSchedulerDispatch({
    runner: fakeRunner([]),
    agentHome: home,
    workspace: "/tmp/not-a-repo",
    selfEdit: gate,
    warn: (line) => {
      warnings.push(line)
    },
  })
  const jobId = await dispatch("foc-code", "把 pump 派单改成走 self_edit", "self-edit")
  assert.equal(jobId, undefined)
  assert.equal(calls.length, 1, "the gate is asked once")
  assert.match(warnings.join("\n"), /could not start a self-edit for foc-code: the workspace is not clean/u)
})

test("a self-edit that throws falls back to the agent instead of running unguarded", async () => {
  const home = await scratchDir("ctrl-scheduler-selfedit-home-")
  const gate = {
    repoRoot: "/tmp/fake-repo",
    busy: false,
    start: async () => {
      throw new Error("git is gone")
    },
  } as unknown as SelfEditGate
  const warnings: string[] = []
  const dispatch = createSchedulerDispatch({
    runner: fakeRunner([]),
    agentHome: home,
    workspace: "/tmp/not-a-repo",
    selfEdit: gate,
    warn: (line) => {
      warnings.push(line)
    },
  })
  const jobId = await dispatch("foc-code", "把 pump 派单改成走 self_edit", "self-edit")
  assert.equal(jobId, undefined)
  assert.match(warnings.join("\n"), /could not start a self-edit for foc-code: git is gone/u)
})

test("a read-only focus never reaches the self-edit gate", async () => {
  const home = await scratchDir("ctrl-scheduler-selfedit-home-")
  const workspace = await scratchDir("ctrl-scheduler-selfedit-ws-")
  const calls: GateCall[] = []
  const delegated: DelegateCall[] = []
  const gate = fakeGate({ ok: true, output: "started", jobId: "job-selfedit" }, calls)
  const dispatch = createSchedulerDispatch({
    runner: fakeRunner(delegated),
    agentHome: home,
    workspace,
    selfEdit: gate,
    warn: () => undefined,
  })
  const jobId = await dispatch("foc-read", "只读 where am i", "delegate")
  assert.equal(jobId, "job-delegate-1", "the read-only focus keeps the delegate path")
  assert.deepEqual(calls, [], "the read-only focus is not turned into a self-edit")
  assert.equal(delegated.length, 1)
  assert.match(delegated[0]?.task ?? "", /只读 where am i/u)
  assert.equal(delegated[0]?.focusId, "foc-read")
})

test("a dispatch with no path keeps the delegate behaviour it had before", async () => {
  const home = await scratchDir("ctrl-scheduler-selfedit-home-")
  const workspace = await scratchDir("ctrl-scheduler-selfedit-ws-")
  const calls: GateCall[] = []
  const delegated: DelegateCall[] = []
  const gate = fakeGate({ ok: true, output: "started", jobId: "job-selfedit" }, calls)
  const dispatch = createSchedulerDispatch({
    runner: fakeRunner(delegated),
    agentHome: home,
    workspace,
    selfEdit: gate,
    warn: () => undefined,
  })
  const jobId = await dispatch("foc-old", "只读 run here")
  assert.equal(jobId, "job-delegate-1")
  assert.deepEqual(calls, [], "a caller that passes no path is not silently upgraded to self-edit")
})

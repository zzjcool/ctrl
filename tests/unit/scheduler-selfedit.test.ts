import assert from "node:assert/strict"
import { mkdtemp, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { readJobMeta, writeJobMeta } from "../../src/jobs/store.ts"
import type { JobRunner } from "../../src/jobs/runner.ts"
import { createFocusSetTool } from "../../src/memory/tools.ts"
import { createSchedulerDispatch } from "../../src/server/server.ts"
import { git } from "../../src/selfedit/git.ts"
import type { SelfEditGate, SelfEditStart, SelfEditStartOptions } from "../../src/selfedit/gate.ts"
import { rmTree } from "../support/scratch.ts"

const scratch: string[] = []

after(async () => {
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return realpath(dir)
}

async function makeRepo(): Promise<string> {
  const repo = await scratchDir("ctrl-scheduler-selfedit-repo-")
  const init = await git(repo, ["init", "-q", "-b", "main"])
  assert.equal(init.ok, true, `git init failed in ${repo}: ${init.stderr}`)
  return repo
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

function fakeGate(started: SelfEditStart, calls: GateCall[], repoRoot = "/tmp/fake-repo"): SelfEditGate {
  return {
    repoRoot,
    busy: false,
    start: async (task: string, opts: SelfEditStartOptions = {}) => {
      calls.push({ task, ...(opts.focusId === undefined ? {} : { focusId: opts.focusId }) })
      return started
    },
  } as unknown as SelfEditGate
}

test("a code focus starts a self-edit instead of an unprotected delegate job", async () => {
  const home = await scratchDir("ctrl-scheduler-selfedit-home-")
  const repo = await makeRepo()
  const calls: GateCall[] = []
  const warnings: string[] = []
  const gate = fakeGate(
    { ok: true, output: "started", jobId: "job-selfedit", branch: "self/20261128-030000", worktree: "/tmp/self-wt" },
    calls,
    repo,
  )
  const dispatch = createSchedulerDispatch({
    runner: fakeRunner([]),
    agentHome: home,
    workspace: repo,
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
  const repo = await makeRepo()
  const calls: GateCall[] = []
  const warnings: string[] = []
  const gate = fakeGate(
    { ok: false, output: "the workspace is not clean — commit or stash the changes before self_edit" },
    calls,
    repo,
  )
  const dispatch = createSchedulerDispatch({
    runner: fakeRunner([]),
    agentHome: home,
    workspace: repo,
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
  const repo = await makeRepo()
  const gate = {
    repoRoot: repo,
    busy: false,
    start: async () => {
      throw new Error("git is gone")
    },
  } as unknown as SelfEditGate
  const warnings: string[] = []
  const dispatch = createSchedulerDispatch({
    runner: fakeRunner([]),
    agentHome: home,
    workspace: repo,
    selfEdit: gate,
    warn: (line) => {
      warnings.push(line)
    },
  })
  const jobId = await dispatch("foc-code", "把 pump 派单改成走 self_edit", "self-edit")
  assert.equal(jobId, undefined)
  assert.match(warnings.join("\n"), /could not start a self-edit for foc-code: git is gone/u)
})

test("a self-edit is refused when the workspace is a different repo than the one the gate guards", async () => {
  const home = await scratchDir("ctrl-scheduler-selfedit-home-")
  const workspace = await makeRepo()
  const guarded = await makeRepo()
  const calls: GateCall[] = []
  const warnings: string[] = []
  const gate = fakeGate({ ok: true, output: "started", jobId: "20261128T030000Z-aaaaaa" }, calls, guarded)
  const dispatch = createSchedulerDispatch({
    runner: fakeRunner([]),
    agentHome: home,
    workspace,
    selfEdit: gate,
    warn: (line) => {
      warnings.push(line)
    },
  })
  const jobId = await dispatch("foc-elsewhere", "把 pump 派单改成走 self_edit", "self-edit")
  assert.equal(jobId, undefined, "the wrong repo is refused before any branch is made")
  assert.deepEqual(calls, [], "the gate is never asked to start on a repo it does not guard")
  assert.match(warnings.join("\n"), /but the gate guards/u)
  assert.match(warnings.join("\n"), /falling back to agent wake instead of gating the wrong repo/u)
  assert.equal(await readJobMeta(home, "20261128T030000Z-aaaaaa"), undefined, "no job is started")
})

test("a self-edit is refused when the workspace is not a git work tree at all", async () => {
  const home = await scratchDir("ctrl-scheduler-selfedit-home-")
  const workspace = await scratchDir("ctrl-scheduler-selfedit-ws-")
  const repo = await makeRepo()
  const calls: GateCall[] = []
  const warnings: string[] = []
  const gate = fakeGate({ ok: true, output: "started", jobId: "20261128T030000Z-bbbbbb" }, calls, repo)
  const dispatch = createSchedulerDispatch({
    runner: fakeRunner([]),
    agentHome: home,
    workspace,
    selfEdit: gate,
    warn: (line) => {
      warnings.push(line)
    },
  })
  const jobId = await dispatch("foc-norepo", "把 pump 派单改成走 self_edit", "self-edit")
  assert.equal(jobId, undefined, "an unreadable guard is a refusal, not a silent pass")
  assert.deepEqual(calls, [])
  assert.match(warnings.join("\n"), /not a git work tree/u)
  assert.match(warnings.join("\n"), /instead of gating the wrong repo/u)
})

test("a self-edit job that does not carry the focus says the focus will not be settled", async () => {
  const home = await scratchDir("ctrl-scheduler-selfedit-home-")
  const repo = await makeRepo()
  const calls: GateCall[] = []
  const warnings: string[] = []
  const gate = fakeGate({ ok: true, output: "started", jobId: "20261128T030000Z-cccccc" }, calls, repo)
  const dispatch = createSchedulerDispatch({
    runner: fakeRunner([]),
    agentHome: home,
    workspace: repo,
    selfEdit: gate,
    warn: (line) => {
      warnings.push(line)
    },
  })
  const jobId = await dispatch("foc-untagged", "把 pump 派单改成走 self_edit", "self-edit")
  assert.equal(jobId, "20261128T030000Z-cccccc", "the job still runs: only the settlement is in doubt")
  assert.match(warnings.join("\n"), /does not carry foc-untagged in its job meta/u)
  assert.match(warnings.join("\n"), /this job will not settle that focus: foc-untagged stays in its current state/u)
})

test("a self-edit job that carries the dispatched focus produces no settlement warning", async () => {
  const home = await scratchDir("ctrl-scheduler-selfedit-home-")
  const repo = await makeRepo()
  const calls: GateCall[] = []
  const warnings: string[] = []
  const gate = fakeGate({ ok: true, output: "started", jobId: "20261128T030000Z-dddddd" }, calls, repo)
  writeJobMeta(home, {
    id: "20261128T030000Z-dddddd",
    task: "把 pump 派单改成走 self_edit",
    cwd: repo,
    model: "test-model",
    thinking: "max",
    pid: 1234,
    startedAt: "2026-11-28T03:00:00.000Z",
    focusId: "foc-tagged",
  })
  const dispatch = createSchedulerDispatch({
    runner: fakeRunner([]),
    agentHome: home,
    workspace: repo,
    selfEdit: gate,
    warn: (line) => {
      warnings.push(line)
    },
  })
  const jobId = await dispatch("foc-tagged", "把 pump 派单改成走 self_edit", "self-edit")
  assert.equal(jobId, "20261128T030000Z-dddddd")
  assert.doesNotMatch(warnings.join("\n"), /will not settle that focus/u)
  assert.match(warnings.join("\n"), /lands as a proposal, never straight on main/u)
})

test("the focus_set description tells the model how to declare how an item lands", () => {
  const tool = createFocusSetTool({ db: undefined })
  assert.match(tool.description, /只读/u)
  assert.match(tool.description, /手工合并/u)
  assert.match(tool.description, /self_edit/u)
  assert.match(tool.description, /declares neither is a code change/u)
})

test("the focus_set description says when a plan and a checkpoint are needed, not only what they are", () => {
  const tool = createFocusSetTool({ db: undefined })
  assert.match(tool.description, /When the work will run past this turn/u, "the multi-turn moment is named")
  assert.match(tool.description, /open it with `plan` \(its stages\) and `stage` \(the one you are on\)/u)
  assert.match(tool.description, /write `checkpoint` before you stop or hand it off/u)
  assert.match(tool.description, /A one-turn item needs none of them/u, "and the one-turn case is ruled out")
})

test("the focus_set schema says a stage is a plan id verbatim and names what a wrong one does", () => {
  const tool = createFocusSetTool({ db: undefined })
  assert.match(tool.description, /one of those plan ids written verbatim/u, "the description spells out the id rule")
  assert.match(tool.description, /one of those plan ids written verbatim, `s2` and never `2`/u)
  const properties = tool.parameters.properties as Record<string, { description?: string }>
  assert.match(
    properties.stage?.description ?? "",
    /one of the plan ids, written exactly as the plan declares it \(s2, not 2 or its title\)/u,
    "the stage parameter carries the same rule and its counter-example",
  )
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

import assert from "node:assert/strict"
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, afterEach, before, test } from "node:test"
import { delegateWorktreeRoot, planDelegateWorktree } from "../../src/jobs/delegate-worktree.ts"
import type { WorktreeOptions } from "../../src/jobs/delegate-worktree.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { listJobIds, readJobMeta } from "../../src/jobs/store.ts"
import {
  createScheduler,
  schedulerBudgetState,
  type FocusItem,
  type ResolvedRef,
  type SchedulerDeps,
} from "../../src/server/scheduler.ts"
import { createSchedulerDispatch } from "../../src/server/server.ts"
import { git } from "../../src/selfedit/git.ts"
import { resetSettings } from "./settings-harness.ts"
import { rmTree } from "../support/scratch.ts"

const FAKE_PI_SOURCE = `#!/bin/sh
printf '%s' "$2" > "\${FAKE_PI_TASK_FILE}"
pwd > "\${FAKE_PI_CWD_FILE}"
exit 0
`

const PROBE_ENV = ["FAKE_PI_CWD_FILE", "FAKE_PI_TASK_FILE"]

const scratch: string[] = []

const running: { runner: JobRunner; id: string }[] = []

let fakePi = ""

before(async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-scheduler-wt-pi-"))
  scratch.push(dir)
  fakePi = path.join(dir, "pi")
  await writeFile(fakePi, FAKE_PI_SOURCE, { mode: 0o755 })
})

after(async () => {
  for (const job of running.splice(0)) await job.runner.stop(job.id)
  for (const name of PROBE_ENV) delete process.env[name]
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

afterEach(async () => {
  for (const name of PROBE_ENV) delete process.env[name]
  for (const job of running.splice(0)) await job.runner.stop(job.id)
  resetSettings()
})

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return realpath(dir)
}

async function waitFor(check: () => boolean, label: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((done) => setTimeout(done, 10))
  }
  assert.fail(`timed out waiting for ${label}`)
}

async function mustGit(repo: string, args: string[]): Promise<string> {
  const result = await git(repo, args)
  assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function makeRepo(): Promise<string> {
  const repo = await scratchDir("ctrl-scheduler-wt-repo-")
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["config", "user.email", "scheduler@example.com"],
    ["config", "user.name", "scheduler"],
    ["config", "commit.gpgsign", "false"],
  ]) {
    await mustGit(repo, args)
  }
  await writeFile(path.join(repo, "README.md"), "# scratch\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

function makeRunner(home: string): JobRunner {
  return new JobRunner({
    agentHome: home,
    piBin: fakePi,
    piProvider: "any-endpoint",
    model: "test-model",
    thinking: "max",
  })
}

function probeFiles(dir: string): { cwd: string; task: string } {
  const cwd = path.join(dir, "worker-cwd.txt")
  const task = path.join(dir, "worker-task.txt")
  process.env.FAKE_PI_CWD_FILE = cwd
  process.env.FAKE_PI_TASK_FILE = task
  return { cwd, task }
}

async function waitForFile(file: string, ms = 10_000): Promise<string> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    try {
      return await readFile(file, "utf8")
    } catch {
      await new Promise((done) => setTimeout(done, 25))
    }
  }
  assert.fail(`timed out waiting for ${file}`)
}

function failingPlanner(options: WorktreeOptions) {
  return planDelegateWorktree({
    ...options,
    create: () => {
      throw new Error("no worktrees today")
    },
  })
}

function item(id: string): FocusItem {
  return { id, text: `条目 ${id}`, state: "open", updatedAt: "2026-11-20T00:00:00.000Z" }
}

interface PumpHarness {
  deps: SchedulerDeps
  logs: string[]
  attempts: Map<string, number>
  attentions: string[]
}

function pumpHarness(items: FocusItem[]): PumpHarness {
  const logs: string[] = []
  const attempts = new Map<string, number>()
  const attentions: string[] = []
  const resolved: ResolvedRef = { kind: "user", id: "note", met: true, detail: "met" }
  const deps: SchedulerDeps = {
    listFocus: () => items,
    resolveRef: () => resolved,
    budget: () => schedulerBudgetState(0, 0, 1_000_000),
    noteAttention: (input) => {
      attentions.push(input.focusId)
    },
    log: (line) => {
      logs.push(line)
    },
    readAttempts: (id, day) => attempts.get(`${id}:${day}`) ?? 0,
    writeAttempts: (id, day, n) => {
      attempts.set(`${id}:${day}`, n)
    },
    markExhausted: () => undefined,
    slots: () => ({ running: 0, max: 2 }),
    readFailures: () => 0,
    writeFailures: () => undefined,
    readDispatches: () => 0,
    writeDispatches: () => undefined,
  }
  return { deps, logs, attempts, attentions }
}

function schedulerFor(h: PumpHarness) {
  return createScheduler(h.deps, { debounceMs: 0, cooldownMs: 0, maxAttemptsPerDay: 3, tickMs: 0 })
}

function firstJob(home: string) {
  const ids = listJobIds(home)
  assert.equal(ids.length, 1, `exactly one job should exist, got ${ids.join(", ")}`)
  const id = ids[0] as string
  const meta = readJobMeta(home, id)
  assert.ok(meta, `no meta for ${id}`)
  return { id, meta }
}

test("the scheduler dispatch runs the worker inside a delegate worktree and records it in the job meta", async () => {
  const home = await scratchDir("ctrl-scheduler-wt-home-")
  const repo = await makeRepo()
  const probes = probeFiles(home)
  const runner = makeRunner(home)
  const warnings: string[] = []
  const dispatch = createSchedulerDispatch({
    runner,
    agentHome: home,
    workspace: repo,
    warn: (line) => {
      warnings.push(line)
    },
  })
  const jobId = await dispatch("foc-1", "只读 where am i")
  assert.equal(typeof jobId, "string", warnings.join("\n"))
  running.push({ runner, id: jobId as string })
  const { id, meta } = firstJob(home)
  assert.equal(meta.id, jobId)
  const liveCwd = await realpath(meta.cwd)
  assert.notEqual(liveCwd, await realpath(repo), "the worker must not run in the live checkout")
  assert.equal(
    liveCwd.startsWith(`${await realpath(delegateWorktreeRoot(home, repo))}${path.sep}`),
    true,
    `unexpected cwd ${meta.cwd}`,
  )
  assert.equal(meta.worktree, meta.cwd, "the automatic dispatch records its worktree in the job meta")
  assert.equal(meta.focusId, "foc-1")
  assert.match(meta.task, /^\[工作目录\] 你已在 /u, "the worker task opens with the work directory boundary")
  assert.equal(await realpath((await waitForFile(probes.cwd)).trim()), liveCwd)
  assert.equal(
    warnings.some((line) => line.includes(`scheduler worker ${id} on foc-1 runs in ${meta.cwd}`)),
    true,
    `no dispatch line names the worktree: ${warnings.join("\n")}`,
  )
})

test("the scheduler dispatch keeps a plain directory in place instead of refusing it", async () => {
  const home = await scratchDir("ctrl-scheduler-wt-home-")
  const work = await scratchDir("ctrl-scheduler-wt-plain-")
  const probes = probeFiles(home)
  const runner = makeRunner(home)
  const warnings: string[] = []
  const dispatch = createSchedulerDispatch({
    runner,
    agentHome: home,
    workspace: work,
    warn: (line) => {
      warnings.push(line)
    },
  })
  const jobId = await dispatch("foc-1", "只读 run here")
  assert.equal(typeof jobId, "string", warnings.join("\n"))
  running.push({ runner, id: jobId as string })
  const { meta } = firstJob(home)
  assert.equal(
    await realpath(meta.cwd),
    await realpath(work),
    "a cwd that is not a git work tree has no checkout to pollute",
  )
  assert.equal(meta.worktree, undefined)
  assert.equal(await realpath((await waitForFile(probes.cwd)).trim()), await realpath(work))
})

test("the scheduler dispatch refuses the live checkout when the worktree cannot be created", async () => {
  const home = await scratchDir("ctrl-scheduler-wt-home-")
  const repo = await makeRepo()
  probeFiles(home)
  const runner = makeRunner(home)
  const warnings: string[] = []
  const dispatch = createSchedulerDispatch({
    runner,
    agentHome: home,
    workspace: repo,
    planWorktree: failingPlanner,
    warn: (line) => {
      warnings.push(line)
    },
  })
  const jobId = await dispatch("foc-1", "只读 must be isolated")
  assert.equal(jobId, undefined, "no worker starts in the live checkout")
  assert.deepEqual(listJobIds(home), [], "runner.delegate was never called")
  const log = warnings.join("\n")
  assert.match(log, /no worktrees today/u)
  assert.match(log, /cwd is not isolated, falling back to agent wake/u)
})

test("a dispatch that cannot be isolated leaves the focus ready for the next tick", async () => {
  const home = await scratchDir("ctrl-scheduler-wt-home-")
  const repo = await makeRepo()
  probeFiles(home)
  const runner = makeRunner(home)
  const warnings: string[] = []
  const h = pumpHarness([{ ...item("foc-1"), text: "只读 where am i" }])
  const scheduler = createScheduler(
    {
      ...h.deps,
      dispatch: createSchedulerDispatch({
        runner,
        agentHome: home,
        workspace: repo,
        planWorktree: failingPlanner,
        warn: (line) => {
          warnings.push(line)
        },
      }),
    },
    { debounceMs: 0, cooldownMs: 0, maxAttemptsPerDay: 3, tickMs: 0 },
  )
  try {
    assert.equal(scheduler.tick(), true, "the tick hands the slow dispatch off instead of blocking")
    await waitFor(
      () => scheduler.activity().pump.lastReason === "dispatch-failed",
      "the refused worktree to settle as a failed dispatch",
    )
    assert.deepEqual(listJobIds(home), [], "no worker job is created")
    assert.deepEqual(h.attentions, [], "a refused worktree is not a human decision")
    assert.equal(scheduler.activity().pump.lastReason, "dispatch-failed")
    assert.equal(scheduler.activity().pump.workersStarted, 0)
    assert.deepEqual(scheduler.activity().pump.claimed, [], "the claim is released for the next tick")
    assert.equal(h.attempts.size, 0, "a worker that never started spends no attempt")
    assert.match(warnings.join("\n"), /cwd is not isolated, falling back to agent wake/u)
  } finally {
    scheduler.stop()
  }
})

test("a dispatch line with no worktree says so, so the log cannot imply isolation", async () => {
  const home = await scratchDir("ctrl-scheduler-wt-home-")
  const work = await scratchDir("ctrl-scheduler-wt-plain-")
  probeFiles(home)
  const runner = makeRunner(home)
  const warnings: string[] = []
  const dispatch = createSchedulerDispatch({
    runner,
    agentHome: home,
    workspace: work,
    warn: (line) => {
      warnings.push(line)
    },
  })
  const jobId = await dispatch("foc-1", "只读 run here")
  assert.equal(typeof jobId, "string")
  running.push({ runner, id: jobId as string })
  assert.match(warnings.join("\n"), /\(no worktree\)/u)
})

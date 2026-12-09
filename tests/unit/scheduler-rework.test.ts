import assert from "node:assert/strict"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, afterEach, test } from "node:test"
import type { JobRunner } from "../../src/jobs/runner.ts"
import { readJob, readJobMeta } from "../../src/jobs/store.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { jobRecordFromView, syncJobRecord } from "../../src/jobs/records.ts"
import { upsertFocus } from "../../src/memory/focus.ts"
import { createSchedulerDispatch } from "../../src/server/server.ts"
import { git } from "../../src/selfedit/git.ts"
import type { SelfEditGate, SelfEditStart, SelfEditStartOptions } from "../../src/selfedit/gate.ts"
import { setSettings } from "../../src/settings/settings.ts"
import { dropScratch, makeJob, scratchDir } from "./rework-fixture.ts"
import { resetSettings } from "./settings-harness.ts"

const scratch: string[] = []

after(async () => {
  await dropScratch()
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true })
})

afterEach(() => {
  resetSettings()
})

async function makeRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-scheduler-rework-repo-"))
  scratch.push(dir)
  const repo = await realpath(dir)
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["config", "user.email", "scheduler@example.com"],
    ["config", "user.name", "scheduler"],
    ["config", "commit.gpgsign", "false"],
  ]) {
    const result = await git(repo, args)
    assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  }
  await writeFile(path.join(repo, "README.md"), "# scratch\n", "utf8")
  const added = await git(repo, ["add", "-A"])
  assert.equal(added.ok, true, added.stderr)
  const committed = await git(repo, ["commit", "-q", "-m", "init"])
  assert.equal(committed.ok, true, committed.stderr)
  return repo
}

interface ContinueCall {
  parentId: string
  message: string
  sessionPath: string
  cwd?: string
}

interface DelegateCall {
  task: string
  cwd?: string
  focusId?: string
}

interface RunnerCalls {
  continues: ContinueCall[]
  delegates: DelegateCall[]
}

function fakeRunner(calls: RunnerCalls, refuseContinue?: string): JobRunner {
  return {
    continueJob: (input: { parent: { id: string }; message: string; sessionPath: string; cwd?: string }) => {
      calls.continues.push({
        parentId: input.parent.id,
        message: input.message,
        sessionPath: input.sessionPath,
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      })
      if (refuseContinue !== undefined) return { ok: false, output: refuseContinue }
      return { ok: true, output: `started job continued-${calls.continues.length}`, id: `continued-${calls.continues.length}`, state: "running" }
    },
    delegate: (input: DelegateCall) => {
      calls.delegates.push(input)
      return { ok: true, output: "started", id: `fresh-${calls.delegates.length}`, state: "running" }
    },
  } as unknown as JobRunner
}

interface GateCall {
  task: string
  focusId?: string
  sessionPath?: string
}

function fakeGate(calls: GateCall[], repoRoot: string, started?: SelfEditStart): SelfEditGate {
  return {
    repoRoot,
    busy: false,
    start: async (task: string, opts: SelfEditStartOptions = {}) => {
      calls.push({
        task,
        ...(opts.focusId === undefined ? {} : { focusId: opts.focusId }),
        ...(opts.sessionPath === undefined ? {} : { sessionPath: opts.sessionPath }),
      })
      return started ?? { ok: true, output: "started", jobId: "self-edit-job", branch: "self/20261130-120000", worktree: repoRoot }
    },
  } as unknown as SelfEditGate
}

test("a delegate dispatch continues the finished worker session instead of starting a new one", async () => {
  const home = await scratchDir("ctrl-scheduler-rework-home-")
  const repo = await makeRepo()
  const prior = await makeJob(home, { focusId: "foc-rework", cwd: repo })
  const calls: RunnerCalls = { continues: [], delegates: [] }
  const warnings: string[] = []
  const dispatch = createSchedulerDispatch({
    runner: fakeRunner(calls),
    agentHome: home,
    workspace: repo,
    warn: (line) => {
      warnings.push(line)
    },
  })
  const jobId = await dispatch("foc-rework", "自动派单：focus foc-rework\n\n任务：把返工接上", "delegate")
  assert.equal(jobId, "continued-1", "the continuation job is what the scheduler claims")
  assert.equal(calls.delegates.length, 0, "no fresh worker is dispatched")
  assert.equal(calls.continues.length, 1)
  const continued = calls.continues[0] as ContinueCall
  assert.equal(continued.parentId, prior)
  assert.match(continued.sessionPath, /session\.jsonl$/u)
  assert.equal(continued.cwd, repo, "the continuation keeps the cwd the old job ran in")
  assert.match(continued.message, /这是返工，不是新任务/u)
  assert.match(continued.message, new RegExp(`上一个 job：${prior}`, "u"))
  assert.match(continued.message, /任务：把返工接上/u)
  assert.match(
    warnings.join("\n"),
    new RegExp(`scheduler continues job ${prior} for foc-rework instead of dispatching a new worker`, "u"),
  )
})

test("turning workerReworkContinue off dispatches a brand new worker again", async () => {
  const home = await scratchDir("ctrl-scheduler-rework-home-")
  const repo = await makeRepo()
  await makeJob(home, { focusId: "foc-rework", cwd: repo })
  const db = openMemoryDb(":memory:")
  try {
    setSettings(db, { workerReworkContinue: "off" })
    const calls: RunnerCalls = { continues: [], delegates: [] }
    const warnings: string[] = []
    const dispatch = createSchedulerDispatch({
      runner: fakeRunner(calls),
      agentHome: home,
      workspace: repo,
      warn: (line) => {
        warnings.push(line)
      },
    })
    const jobId = await dispatch("foc-rework", "自动派单：focus foc-rework\n\n任务：把返工接上", "delegate")
    assert.equal(jobId, "fresh-1", "the switch off path is exactly today's behaviour")
    assert.equal(calls.continues.length, 0, "no session is continued while the switch is off")
    assert.equal(calls.delegates.length, 1)
    assert.match(warnings.join("\n"), /scheduler worker fresh-1 on foc-rework runs in/u)
  } finally {
    db.close()
  }
})

test("a recurring focus starts each run in a new session", async () => {
  const home = await scratchDir("ctrl-scheduler-rework-home-")
  const repo = await makeRepo()
  const prior = await makeJob(home, { focusId: "foc-cron", cwd: repo })
  const db = openMemoryDb(":memory:")
  try {
    const view = readJob(home, prior)
    assert.ok(view !== undefined)
    syncJobRecord(db, jobRecordFromView(view))
    upsertFocus(db, { id: "foc-cron", text: "每小时巡检一次", state: "open", schedule: "every 1h" })
    const calls: RunnerCalls = { continues: [], delegates: [] }
    const dispatch = createSchedulerDispatch({
      runner: fakeRunner(calls),
      agentHome: home,
      workspace: repo,
      db,
      warn: () => {},
    })
    const jobId = await dispatch("foc-cron", "自动派单：focus foc-cron\n\n任务：巡检", "delegate")
    assert.equal(jobId, "fresh-1", "a recurring run is a new occurrence, not a rework")
    assert.equal(calls.continues.length, 0, "the previous occurrence is never resumed")
    assert.equal(calls.delegates.length, 1)
  } finally {
    db.close()
  }
})

test("a continuation the runner refuses falls back to a fresh worker and says why", async () => {
  const home = await scratchDir("ctrl-scheduler-rework-home-")
  const repo = await makeRepo()
  const prior = await makeJob(home, { focusId: "foc-rework", cwd: repo })
  const calls: RunnerCalls = { continues: [], delegates: [] }
  const warnings: string[] = []
  const dispatch = createSchedulerDispatch({
    runner: fakeRunner(calls, `job ${prior} already has an active continuation (other, state: running)`),
    agentHome: home,
    workspace: repo,
    warn: (line) => {
      warnings.push(line)
    },
  })
  const jobId = await dispatch("foc-rework", "自动派单：focus foc-rework\n\n任务：把返工接上", "delegate")
  assert.equal(jobId, "fresh-1", "the scheduler still gets a worker")
  assert.equal(calls.continues.length, 1)
  assert.equal(calls.delegates.length, 1)
  assert.match(warnings.join("\n"), new RegExp(`scheduler could not continue job ${prior} for foc-rework`, "u"))
  assert.match(warnings.join("\n"), /already has an active continuation/u)
  assert.match(warnings.join("\n"), /dispatching a new worker instead/u)
})

test("the self-edit path hands the old session to the gate on a new branch", async () => {
  const home = await scratchDir("ctrl-scheduler-rework-home-")
  const repo = await makeRepo()
  const prior = await makeJob(home, { focusId: "foc-rework", cwd: repo })
  const gateCalls: GateCall[] = []
  const warnings: string[] = []
  const calls: RunnerCalls = { continues: [], delegates: [] }
  const dispatch = createSchedulerDispatch({
    runner: fakeRunner(calls),
    agentHome: home,
    workspace: repo,
    selfEdit: fakeGate(gateCalls, repo),
    warn: (line) => {
      warnings.push(line)
    },
  })
  const jobId = await dispatch("foc-rework", "自动派单：focus foc-rework\n\n任务：把返工接上", "self-edit")
  assert.equal(jobId, "self-edit-job")
  assert.equal(gateCalls.length, 1)
  assert.equal(gateCalls[0]?.focusId, "foc-rework")
  assert.match(gateCalls[0]?.sessionPath ?? "", new RegExp(`${prior}/pi/session\\.jsonl$`, "u"))
  assert.equal(calls.continues.length, 0, "the gate starts the continuation, not the scheduler")
  assert.match(warnings.join("\n"), new RegExp(`it continues job ${prior} for foc-rework on the same pi session`, "u"))
  assert.match(warnings.join("\n"), new RegExp(`scheduler self-edit self-edit-job on foc-rework runs in ${repo}`, "u"))
})

test("a self-edit dispatch with no finished session starts from a clean one", async () => {
  const home = await scratchDir("ctrl-scheduler-rework-home-")
  const repo = await makeRepo()
  const silent = await makeJob(home, { focusId: "foc-rework", cwd: repo, session: false })
  const gateCalls: GateCall[] = []
  const warnings: string[] = []
  const dispatch = createSchedulerDispatch({
    runner: fakeRunner({ continues: [], delegates: [] }),
    agentHome: home,
    workspace: repo,
    selfEdit: fakeGate(gateCalls, repo),
    warn: (line) => {
      warnings.push(line)
    },
  })
  const jobId = await dispatch("foc-rework", "自动派单：focus foc-rework\n\n任务：把返工接上", "self-edit")
  assert.equal(jobId, "self-edit-job")
  assert.equal(gateCalls[0]?.sessionPath, undefined, "no session means no sessionPath option")
  assert.doesNotMatch(warnings.join("\n"), /on the same pi session/u)
  assert.equal(await readJobMeta(home, silent) === undefined, false, "the silent job is still on disk, it just has no pi log")
})

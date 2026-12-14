import assert from "node:assert/strict"
import path from "node:path"
import { after, test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { jobRecordFromView, syncJobRecord } from "../../src/jobs/records.ts"
import {
  awaitJobExit,
  reworkCandidate,
  reworkContinueEnabled,
  reworkCwd,
  reworkMessage,
} from "../../src/jobs/rework.ts"
import { readJob } from "../../src/jobs/store.ts"
import { setSettings } from "../../src/settings/settings.ts"
import { dropScratch, makeJob, scratchDir } from "./rework-fixture.ts"
import { resetSettings } from "./settings-harness.ts"

after(async () => {
  await dropScratch()
  resetSettings()
})

test("a running or queued job is never the candidate, the finished one before it is", async () => {
  const home = await scratchDir("ctrl-rework-candidate-")
  const running = await makeJob(home, { focusId: "foc-a", state: "running", startedAt: "2026-11-30T12:00:00.000Z" })
  const queued = await makeJob(home, { focusId: "foc-a", state: "queued", startedAt: "2026-11-30T11:59:00.000Z" })
  const older = await makeJob(home, { focusId: "foc-a", startedAt: "2026-11-30T11:00:00.000Z" })
  const candidate = reworkCandidate({ agentHome: home, focusId: "foc-a" })
  assert.ok(candidate !== undefined, "the oldest finished job is the one to continue")
  assert.equal(candidate.job.id, older)
  assert.notEqual(candidate.job.id, running, "a running job is not a rework candidate")
  assert.notEqual(candidate.job.id, queued, "a queued job is not a rework candidate")
  assert.match(candidate.sessionPath, /session\.jsonl$/u)
})

test("a finished job that wrote no session is skipped for the older one that did", async () => {
  const home = await scratchDir("ctrl-rework-candidate-")
  const silent = await makeJob(home, { focusId: "foc-b", session: false, startedAt: "2026-11-30T12:00:00.000Z" })
  const talking = await makeJob(home, { focusId: "foc-b", startedAt: "2026-11-30T11:00:00.000Z" })
  const candidate = reworkCandidate({ agentHome: home, focusId: "foc-b" })
  assert.equal(candidate?.job.id, talking, "a job without a pi session cannot be continued")
  assert.notEqual(candidate?.job.id, silent)
  assert.equal(reworkCandidate({ agentHome: home, focusId: "foc-missing" }), undefined)
})

test("a killed job still offers its session, and no job means no candidate", async () => {
  const home = await scratchDir("ctrl-rework-candidate-")
  const killed = await makeJob(home, { focusId: "foc-c", state: "killed" })
  const failed = await makeJob(home, { focusId: "foc-d", state: "failed" })
  assert.equal(reworkCandidate({ agentHome: home, focusId: "foc-c" })?.job.id, killed)
  assert.equal(reworkCandidate({ agentHome: home, focusId: "foc-d" })?.job.id, failed)
  assert.equal(reworkCandidate({ agentHome: home }), undefined, "neither a focus nor a job id selects nothing")
  assert.equal(reworkCandidate({ agentHome: home, jobId: "not-a-job-id" }), undefined)
})

test("the candidate runs in its worktree while the worktree is there, and in the recorded cwd after", async () => {
  const home = await scratchDir("ctrl-rework-candidate-")
  const worktree = await scratchDir("ctrl-rework-worktree-", "wt")
  const kept = await makeJob(home, { focusId: "foc-e", worktree, cwd: home })
  const candidate = reworkCandidate({ agentHome: home, focusId: "foc-e" })
  assert.equal(candidate?.cwd, worktree, "the worktree of the finished job is where the rework continues")

  const gone = path.join(home, "worktree-that-was-gc'd")
  const swept = await makeJob(home, { focusId: "foc-f", worktree: gone, cwd: home })
  const sweptCandidate = reworkCandidate({ agentHome: home, focusId: "foc-f" })
  assert.equal(sweptCandidate?.cwd, home, "a worktree that no longer exists falls back to the job cwd")
  assert.notEqual(sweptCandidate?.job.id, kept)
  const job = readJob(home, swept)
  assert.ok(job !== undefined)
  assert.equal(reworkCwd(job), home)
})

test("an explicit job id wins over the newest job of the focus", async () => {
  const home = await scratchDir("ctrl-rework-candidate-")
  const older = await makeJob(home, { focusId: "foc-g", startedAt: "2026-11-30T10:00:00.000Z" })
  const newer = await makeJob(home, { focusId: "foc-g", startedAt: "2026-11-30T12:00:00.000Z" })
  assert.equal(reworkCandidate({ agentHome: home, focusId: "foc-g" })?.job.id, newer)
  assert.equal(
    reworkCandidate({ agentHome: home, focusId: "foc-g", jobId: older })?.job.id,
    older,
    "a named job is used even though the focus has a newer one",
  )
})

test("a wired memory db is the list of candidates, and its newest row is tried first", async () => {
  const home = await scratchDir("ctrl-rework-candidate-")
  const db = openMemoryDb(":memory:")
  try {
    const onlyOnDisk = await makeJob(home, { focusId: "foc-h", startedAt: "2026-11-30T12:00:00.000Z" })
    const silent = await makeJob(home, { focusId: "foc-h", session: false, startedAt: "2026-11-30T11:00:00.000Z" })
    const listed = await makeJob(home, { focusId: "foc-h", startedAt: "2026-11-30T10:00:00.000Z" })
    for (const id of [silent, listed]) {
      const view = readJob(home, id)
      assert.ok(view !== undefined)
      syncJobRecord(db, jobRecordFromView(view))
    }
    const candidate = reworkCandidate({ agentHome: home, focusId: "foc-h", db })
    assert.equal(candidate?.job.id, listed, "the db decides which jobs count, its newest row without a session is skipped")
    assert.notEqual(candidate?.job.id, onlyOnDisk, "a job the db never recorded is not a candidate")
  } finally {
    db.close()
  }
})

test("the rework message says it is a continuation of a named job and repeats the task", () => {
  const message = reworkMessage({
    task: "自动派单：focus foc-a\n\n任务：把 pump 派单改成走 self_edit",
    prior: { jobId: "20261130T120000Z-abcdef", exitedAt: "2026-11-30T12:30:00.000Z" },
  })
  assert.match(message, /这是返工，不是新任务/u)
  assert.match(message, /上一个 job：20261130T120000Z-abcdef/u)
  assert.match(message, /退出于 2026-11-30T12:30:00.000Z/u)
  assert.match(message, /把 pump 派单改成走 self_edit/u)
  assert.doesNotMatch(message, /计划：/u, "a focus without a plan adds no plan lines")
})

test("the rework message carries the plan, stage and checkpoint of the focus", () => {
  const message = reworkMessage({
    task: "任务：补上返工续会话",
    prior: { jobId: "20261130T120000Z-abcdef" },
    focus: {
      plan: [
        { id: "wire", title: "接线" },
        { id: "test", title: "补测试" },
      ],
      stage: "test",
      checkpoint: "scheduler 路径已接好，self-edit 还没接",
    },
  })
  assert.match(message, /计划：1\. wire 接线 → 2\. test 补测试/u)
  assert.match(message, /当前阶段：2\/2 补测试/u)
  assert.match(message, /断点：scheduler 路径已接好，self-edit 还没接/u)
  assert.match(message, /上一个 job：20261130T120000Z-abcdef/u)
})

test("awaitJobExit hands back the settled job and gives up on a timeout", async () => {
  const home = await scratchDir("ctrl-rework-candidate-")
  const done = await makeJob(home, { focusId: "foc-i", code: 3 })
  const exit = await awaitJobExit(home, done, { timeoutMs: 1_000, intervalMs: 10 })
  assert.equal(exit?.id, done)
  assert.equal(exit?.state, "failed")
  assert.equal(exit?.code, 3)

  const stuck = await makeJob(home, { focusId: "foc-i", state: "running" })
  assert.equal(await awaitJobExit(home, stuck, { timeoutMs: 50, intervalMs: 10 }), undefined)
  assert.equal(await awaitJobExit(home, "20261130T120000Z-missing", { timeoutMs: 50, intervalMs: 10 }), undefined)
})

test("the switch is on by default and only off turns the continuation off", () => {
  resetSettings()
  assert.equal(reworkContinueEnabled(), true, "continuing is the default")
  const db = openMemoryDb(":memory:")
  try {
    setSettings(db, { workerReworkContinue: "off" })
    assert.equal(reworkContinueEnabled(), false)
    setSettings(db, { workerReworkContinue: "on" })
    assert.equal(reworkContinueEnabled(), true)
  } finally {
    db.close()
    resetSettings()
  }
})

import assert from "node:assert/strict"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { after, test } from "node:test"
import { JobRunner } from "../../src/jobs/runner.ts"
import { jobPaths, jobSessionFiles, readJobMeta } from "../../src/jobs/store.ts"
import type { JobWorkerStartSpec } from "../../src/jobs/worker-handle.ts"
import { dropScratch, makeJob, scratchDir } from "./rework-fixture.ts"
import { fakeLauncher, type FakeWorkerLauncher } from "./jobs-runner-harness.ts"
import { resetSettings, seedSettings } from "./settings-harness.ts"

let lastLauncher: FakeWorkerLauncher | undefined

after(async () => {
  await dropScratch()
})

function makeRunner(home: string): JobRunner {
  const runner = new JobRunner({ agentHome: home, model: "test-model", thinking: "max" })
  const launcher = fakeLauncher()
  launcher.bind(runner)
  lastLauncher = launcher
  return runner
}

function specOf(jobId: string): JobWorkerStartSpec {
  const spec = lastLauncher?.started.find((entry) => entry.jobId === jobId)
  assert.ok(spec, `no start spec was captured for ${jobId}`)
  return spec
}

test("a delegate that carries a session continues it and records which job it came from", async () => {
  const home = await scratchDir("ctrl-rework-delegate-home-")
  const repo = await scratchDir("ctrl-rework-delegate-repo-", "wt")
  const prior = await makeJob(home, { focusId: "foc-a", cwd: repo })
  const sessionPath = path.join(home, "jobs", prior, "pi", "session.jsonl")
  const runner = makeRunner(home)
  const reply = runner.delegate({ task: "接着改", cwd: repo, focusId: "foc-a", sessionPath }, repo)
  assert.equal(reply.ok, true, reply.output)
  assert.equal(reply.id !== undefined, true)
  const id = reply.id as string
  const meta = readJobMeta(home, id)
  assert.equal(meta?.continuedFrom, prior, "the new job records the job whose session it opened")
  assert.equal(meta?.focusId, "foc-a")
  const spec = specOf(id)
  assert.equal(spec.sessionPath, sessionPath)
  assert.equal(spec.sessionDir, jobPaths(home, id).piDir)
})

test("a session path outside the job tree still opens it but records no lineage", async () => {
  const home = await scratchDir("ctrl-rework-delegate-home-")
  const aside = await scratchDir("ctrl-rework-delegate-aside-", "sessions")
  const repo = await scratchDir("ctrl-rework-delegate-repo-", "wt")
  const sessionPath = path.join(aside, "session.jsonl")
  await writeFile(sessionPath, "{}\n", "utf8")
  const runner = makeRunner(home)
  const reply = runner.delegate({ task: "接着改", cwd: repo, sessionPath }, repo)
  assert.equal(reply.ok, true, reply.output)
  const id = reply.id as string
  assert.equal(readJobMeta(home, id)?.continuedFrom, undefined)
  assert.equal(specOf(id).sessionPath, sessionPath)
})

test("a session whose recorded cwd is gone is resumed from a copy inside the new job", async () => {
  const home = await scratchDir("ctrl-rework-delegate-home-")
  const repo = await scratchDir("ctrl-rework-delegate-repo-", "wt")
  const prior = await makeJob(home, { focusId: "foc-b", cwd: repo })
  const sessionPath = path.join(home, "jobs", prior, "pi", "session.jsonl")
  const gone = path.join(home, "worktrees", "delegate", "20261209T032211Z-727776")
  const history = `{"type":"message","text":"edited ${gone}/src/a.ts"}\n`
  const original = `${JSON.stringify({ type: "session", version: 3, id: "sess-1", cwd: gone })}\n${history}`
  await writeFile(sessionPath, original, "utf8")
  const runner = makeRunner(home)
  const reply = runner.delegate({ task: "接着改", cwd: repo, focusId: "foc-b", sessionPath }, repo)
  assert.equal(reply.ok, true, reply.output)
  const id = reply.id as string
  const copy = path.join(home, "jobs", id, "pi", "session.jsonl")
  assert.equal(specOf(id).sessionPath, copy, "the new job resumes the copy, not the vanished tree")
  const text = await readFile(copy, "utf8")
  const header = JSON.parse(text.slice(0, text.indexOf("\n"))) as { cwd?: string }
  assert.equal(header.cwd, repo, "the copy is opened in the cwd the new job runs in")
  assert.equal(text.slice(text.indexOf("\n") + 1), history, "the history after the header is carried over verbatim, old paths included")
  assert.equal(await readFile(sessionPath, "utf8"), original, "the original session file is not rewritten")
  assert.equal(readJobMeta(home, id)?.continuedFrom, prior, "the lineage still names the job whose session it came from")
  assert.equal(readJobMeta(home, id)?.focusId, "foc-b")
})

test("a queued continuation prepares its session once and leaves the original alone", async () => {
  const home = await scratchDir("ctrl-rework-delegate-home-")
  const repo = await scratchDir("ctrl-rework-delegate-repo-", "wt")
  const prior = await makeJob(home, { cwd: repo })
  const sessionPath = path.join(home, "jobs", prior, "pi", "session.jsonl")
  const gone = path.join(home, "worktrees", "delegate", "20261209T032111Z-111111")
  const original = `${JSON.stringify({ type: "session", version: 3, id: "sess-2", cwd: gone })}\n{"type":"message","text":"keep"}\n`
  await writeFile(sessionPath, original, "utf8")
  seedSettings({ focusMaxPerFocus: 1 })
  try {
    await makeJob(home, { state: "running", cwd: repo, focusId: "foc-b" })
    const runner = makeRunner(home)
    const reply = runner.delegate({ task: "接着改", cwd: repo, focusId: "foc-b", sessionPath }, repo)
    assert.equal(reply.ok, true, reply.output)
    assert.equal(reply.state, "queued")
    const id = reply.id as string
    const copy = path.join(home, "jobs", id, "pi", "session.jsonl")
    assert.deepEqual(jobSessionFiles(home, id), [copy], "the queued job holds exactly one prepared copy")
    assert.equal(readJobMeta(home, id)?.continuedFrom, prior, "the queued job keeps the lineage of the session it was handed")
    assert.equal(await readFile(sessionPath, "utf8"), original, "queueing does not touch the original session")
    seedSettings({ focusMaxPerFocus: 4 })
    runner.pumpQueue()
    assert.equal(specOf(id).sessionPath, copy, "the queued job starts on the copy it prepared")
    assert.deepEqual(jobSessionFiles(home, id), [copy], "starting the queued job prepares no second copy")
  } finally {
    resetSettings()
  }
})

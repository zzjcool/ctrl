import assert from "node:assert/strict"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { JobRunner } from "../../src/jobs/runner.ts"
import { jobSessionFiles, readJobLog, readJobMeta } from "../../src/jobs/store.ts"
import { dropScratch, makeJob, scratchDir } from "./rework-fixture.ts"
import { resetSettings, seedSettings } from "./settings-harness.ts"
import { rmTree } from "../support/scratch.ts"

const FAKE_PI_SOURCE = `#!/bin/sh
printf 'args: %s\\n' "$*"
exit 0
`

const scratch: string[] = []

let fakePi = ""

before(async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-rework-delegate-pi-"))
  scratch.push(dir)
  fakePi = path.join(dir, "pi")
  await writeFile(fakePi, FAKE_PI_SOURCE, { mode: 0o755 })
})

after(async () => {
  await dropScratch()
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

function makeRunner(home: string): JobRunner {
  return new JobRunner({ agentHome: home, piBin: fakePi, model: "test-model", thinking: "max" })
}

async function settledArgv(home: string, id: string): Promise<string> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const log = readJobLog(home, id, { full: true }).text
    if (log.includes("args:")) return log
    await new Promise((done) => setTimeout(done, 20))
  }
  assert.fail(`timed out waiting for the fake pi of job ${id}`)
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
  const log = await settledArgv(home, id)
  assert.match(log, new RegExp(`--session ${sessionPath}`, "u"))
  assert.match(log, new RegExp(`--session-dir ${path.join(home, "jobs", id, "pi")}`, "u"))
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
  const log = await settledArgv(home, id)
  assert.match(log, new RegExp(`--session ${sessionPath}`, "u"))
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
  const log = await settledArgv(home, id)
  assert.match(log, new RegExp(`--session ${copy}(?:\\s|$)`, "u"), "the new job resumes the copy, not the vanished tree")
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
  seedSettings({ maxWorkers: 1 })
  try {
    await makeJob(home, { state: "running", cwd: repo })
    const runner = makeRunner(home)
    const reply = runner.delegate({ task: "接着改", cwd: repo, sessionPath }, repo)
    assert.equal(reply.ok, true, reply.output)
    assert.equal(reply.state, "queued")
    const id = reply.id as string
    const copy = path.join(home, "jobs", id, "pi", "session.jsonl")
    assert.deepEqual(jobSessionFiles(home, id), [copy], "the queued job holds exactly one prepared copy")
    assert.equal(readJobMeta(home, id)?.continuedFrom, prior, "the queued job keeps the lineage of the session it was handed")
    assert.equal(await readFile(sessionPath, "utf8"), original, "queueing does not touch the original session")
    seedSettings({ maxWorkers: 4 })
    runner.pumpQueue()
    const log = await settledArgv(home, id)
    assert.match(log, new RegExp(`--session ${copy}(?:\\s|$)`, "u"), "the queued job starts on the copy it prepared")
    assert.deepEqual(jobSessionFiles(home, id), [copy], "starting the queued job prepares no second copy")
  } finally {
    resetSettings()
  }
})

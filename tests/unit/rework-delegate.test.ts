import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { JobRunner } from "../../src/jobs/runner.ts"
import { readJobLog, readJobMeta } from "../../src/jobs/store.ts"
import { dropScratch, makeJob, scratchDir } from "./rework-fixture.ts"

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
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true })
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

import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, afterEach, before, beforeEach, test } from "node:test"
import type { ToolContext } from "../../src/engine/durable.ts"
import { MAX_WAIT_MS } from "../../src/jobs/limits.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { createJobTools } from "../../src/jobs/tools.ts"
import { getIntSetting } from "../../src/settings/settings.ts"
import { resetSettings, seedSettings } from "./settings-harness.ts"

const SLOW_PI_SOURCE = `#!/bin/sh
sleep "\${FAKE_PI_SLEEP:-30}"
exit 0
`

const scratch: string[] = []

const liveJobs: { runner: JobRunner; id: string }[] = []

let fakePi = ""

let agentHome = ""

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

function makeRunner(): JobRunner {
  return new JobRunner({
    agentHome,
    piBin: fakePi,
    piProvider: "any-endpoint",
    model: "test-model",
    thinking: "max",
    piExtension: "",
  })
}

function toolContext(): ToolContext {
  return { cwd: agentHome, allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }
}

function jobTool(runner: JobRunner, name: string) {
  const tool = createJobTools({ runner, agentHome }).find((candidate) => candidate.name === name)
  assert.ok(tool, `tool ${name} is missing`)
  return tool
}

function jobIdOf(output: string): string {
  const match = /job (\S+)/.exec(output)
  assert.ok(match, `unexpected delegate output: ${output}`)
  return match[1] as string
}

function track(runner: JobRunner, id: string): string {
  liveJobs.push({ runner, id })
  return id
}

async function startSlowJob(runner: JobRunner): Promise<string> {
  const reply = await jobTool(runner, "delegate").execute({ task: "sleepy", wait: 0 }, toolContext())
  assert.equal(reply.ok, true, reply.output)
  return track(runner, jobIdOf(reply.output))
}

async function timed(run: () => Promise<unknown>): Promise<number> {
  const started = Date.now()
  await run()
  return Date.now() - started
}

before(async () => {
  const dir = await scratchDir("ctrl-cap-pi-")
  fakePi = path.join(dir, "pi")
  await writeFile(fakePi, SLOW_PI_SOURCE, { mode: 0o755 })
  agentHome = await scratchDir("ctrl-cap-home-")
})

beforeEach(() => {
  resetSettings()
})

afterEach(async () => {
  for (const item of liveJobs.splice(0)) await item.runner.stop(item.id)
})

after(async () => {
  for (const dir of scratch) await rm(dir, { recursive: true, force: true })
})

test("job_status caps its default wait with jobStatusMaxWaitMs", async () => {
  seedSettings({ jobStatusWaitMs: 5_000, jobStatusMaxWaitMs: 1_000 })
  const runner = makeRunner()
  const id = await startSlowJob(runner)
  const status = jobTool(runner, "job_status")
  let output = ""
  const wait = await timed(async () => {
    output = (await status.execute({ id }, toolContext())).output
  })
  assert.match(output, /state: running/)
  assert.ok(wait < 3_000, `job_status with no wait must stop at the 1000ms cap, waited ${wait}ms`)
  assert.ok(wait >= 600, `job_status with no wait must still block up to the cap, waited ${wait}ms`)
})

test("job_status caps an explicit wait with jobStatusMaxWaitMs", async () => {
  seedSettings({ jobStatusWaitMs: 5_000, jobStatusMaxWaitMs: 1_000 })
  const runner = makeRunner()
  const id = await startSlowJob(runner)
  const status = jobTool(runner, "job_status")
  let output = ""
  const wait = await timed(async () => {
    output = (await status.execute({ id, wait: 15_000 }, toolContext())).output
  })
  assert.match(output, /state: running/)
  assert.ok(wait < 3_000, `an explicit wait of 15000 must stop at the 1000ms cap, waited ${wait}ms`)
  assert.ok(wait >= 600, `an explicit wait must still block up to the cap, waited ${wait}ms`)
})

test("job_status caps the wait it uses for a non-numeric argument", async () => {
  seedSettings({ jobStatusWaitMs: 5_000, jobStatusMaxWaitMs: 1_000 })
  const runner = makeRunner()
  const id = await startSlowJob(runner)
  const status = jobTool(runner, "job_status")
  let output = ""
  const wait = await timed(async () => {
    output = (await status.execute({ id, wait: "soon" }, toolContext())).output
  })
  assert.match(output, /state: running/)
  assert.ok(wait < 3_000, `a non-numeric wait must fall back to a capped default, waited ${wait}ms`)
  assert.ok(wait >= 600, `a non-numeric wait must still block up to the cap, waited ${wait}ms`)
})

test("job_status keeps a zero or negative wait immediate under a tight cap", async () => {
  seedSettings({ jobStatusWaitMs: 5_000, jobStatusMaxWaitMs: 1_000 })
  const runner = makeRunner()
  const id = await startSlowJob(runner)
  const status = jobTool(runner, "job_status")
  const zero = await status.execute({ id, wait: 0 }, toolContext())
  const negative = await timed(() => status.execute({ id, wait: -4_000 }, toolContext()))
  assert.match(zero.output, /state: running/)
  assert.ok(negative < 400, `a negative wait must return at once, waited ${negative}ms`)
})

test("delegate caps its default blocking wait with jobStatusMaxWaitMs", async () => {
  seedSettings({ jobStatusWaitMs: 5_000, jobStatusMaxWaitMs: 1_000 })
  const runner = makeRunner()
  const delegate = jobTool(runner, "delegate")
  let output = ""
  const wait = await timed(async () => {
    output = (await delegate.execute({ task: "sleepy" }, toolContext())).output
  })
  track(runner, jobIdOf(output))
  assert.match(output, /started job/)
  assert.ok(wait < 3_000, `delegate with no wait must stop at the 1000ms cap, waited ${wait}ms`)
  assert.ok(wait >= 600, `delegate with no wait must still block up to the cap, waited ${wait}ms`)
})

test("delegate caps an explicit blocking wait with jobStatusMaxWaitMs", async () => {
  seedSettings({ jobStatusWaitMs: 5_000, jobStatusMaxWaitMs: 1_000 })
  const runner = makeRunner()
  const delegate = jobTool(runner, "delegate")
  let output = ""
  const wait = await timed(async () => {
    output = (await delegate.execute({ task: "sleepy", wait: 15_000 }, toolContext())).output
  })
  track(runner, jobIdOf(output))
  assert.match(output, /started job/)
  assert.ok(wait < 3_000, `an explicit delegate wait must stop at the 1000ms cap, waited ${wait}ms`)
  assert.ok(wait >= 600, `an explicit delegate wait must still block up to the cap, waited ${wait}ms`)
})

test("without the cap setting the default wait keeps its old behavior", async () => {
  seedSettings({ jobStatusWaitMs: 800 })
  assert.equal(getIntSetting("jobStatusMaxWaitMs"), MAX_WAIT_MS)
  const runner = makeRunner()
  const id = await startSlowJob(runner)
  const status = jobTool(runner, "job_status")
  let output = ""
  const wait = await timed(async () => {
    output = (await status.execute({ id }, toolContext())).output
  })
  assert.match(output, /state: running/)
  assert.ok(wait >= 500, `the default wait must still block for jobStatusWaitMs, waited ${wait}ms`)
  assert.ok(wait < 3_000, `the fallback cap must not stretch the default wait, waited ${wait}ms`)
})

test("an unfinished job keeps reporting running while the cap is tight", async () => {
  seedSettings({ jobStatusMaxWaitMs: 1_000 })
  const runner = makeRunner()
  const id = await startSlowJob(runner)
  const shown = await jobTool(runner, "job_status").execute({ id, wait: 30_000 }, toolContext())
  assert.match(shown.output, /state: running/)
  assert.match(shown.output, /still working/)
})

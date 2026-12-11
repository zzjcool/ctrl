import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, afterEach, before, beforeEach, test } from "node:test"
import type { ToolContext } from "../../src/engine/durable.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { createJobTools } from "../../src/jobs/tools.ts"
import { resetSettings } from "./settings-harness.ts"
import { rmTree } from "../support/scratch.ts"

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
  const reply = await jobTool(runner, "delegate").execute({ task: "只读 sleepy" }, toolContext())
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
  for (const dir of scratch) await rmTree(dir)
})

test("job_status takes no wait argument at all", () => {
  const runner = makeRunner()
  const properties = jobTool(runner, "job_status").parameters.properties as Record<string, unknown>
  assert.equal(properties.wait, undefined, "job_status must not advertise a wait parameter")
  assert.deepEqual(
    Object.keys(properties).sort(),
    ["full", "id", "lines"],
    "job_status keeps only the id, lines and full parameters",
  )
})

test("job_status answers a running job at once", async () => {
  const runner = makeRunner()
  const id = await startSlowJob(runner)
  const status = jobTool(runner, "job_status")
  let output = ""
  const wait = await timed(async () => {
    output = (await status.execute({ id }, toolContext())).output
  })
  assert.match(output, /state: running/)
  assert.ok(wait < 200, `job_status must not block on a running job, waited ${wait}ms`)
})

test("a leftover wait argument does not make job_status block", async () => {
  const runner = makeRunner()
  const id = await startSlowJob(runner)
  const status = jobTool(runner, "job_status")
  let output = ""
  const wait = await timed(async () => {
    output = (await status.execute({ id, wait: 15_000 }, toolContext())).output
  })
  assert.match(output, /state: running/)
  assert.ok(wait < 200, `a leftover wait argument must not block, waited ${wait}ms`)
})

test("an unfinished job keeps reporting running", async () => {
  const runner = makeRunner()
  const id = await startSlowJob(runner)
  const shown = await jobTool(runner, "job_status").execute({ id }, toolContext())
  assert.match(shown.output, /state: running/)
  assert.match(shown.output, /still working/)
})

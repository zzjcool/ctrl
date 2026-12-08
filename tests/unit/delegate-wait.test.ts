import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, afterEach, before, beforeEach, test } from "node:test"
import type { ToolContext } from "../../src/engine/durable.ts"
import { DEFAULT_MAX_WORKERS } from "../../src/jobs/limits.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { DELEGATE_WAIT_MS, createJobTools } from "../../src/jobs/tools.ts"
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
  })
}

function toolContext(): ToolContext {
  return { cwd: agentHome, allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }
}

function delegateTool(runner: JobRunner) {
  const tool = createJobTools({ runner, agentHome }).find((candidate) => candidate.name === "delegate")
  assert.ok(tool, "delegate is missing")
  return tool
}

function jobIdOf(output: string): string {
  const match = /job (\S+)/.exec(output)
  assert.ok(match, `unexpected delegate output: ${output}`)
  return match[1] as string
}

async function timed(run: () => Promise<unknown>): Promise<number> {
  const started = Date.now()
  await run()
  return Date.now() - started
}

before(async () => {
  const dir = await scratchDir("ctrl-delegate-wait-pi-")
  fakePi = path.join(dir, "pi")
  await writeFile(fakePi, SLOW_PI_SOURCE, { mode: 0o755 })
  agentHome = await scratchDir("ctrl-delegate-wait-home-")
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

test("an omitted wait is the documented default 0 and returns at once", async () => {
  seedSettings({ jobStatusWaitMs: 5_000 })
  assert.equal(DELEGATE_WAIT_MS, 0)
  const runner = makeRunner()
  const delegate = delegateTool(runner)
  let output = ""
  const wait = await timed(async () => {
    output = (await delegate.execute({ task: "只读 sleepy" }, toolContext())).output
  })
  liveJobs.push({ runner, id: jobIdOf(output) })
  assert.match(output, /started job/)
  assert.ok(wait < 400, `delegate without wait must not block on jobStatusWaitMs, waited ${wait}ms`)
})

test("wait: 0 still returns immediately with the started job id", async () => {
  const runner = makeRunner()
  const delegate = delegateTool(runner)
  let output = ""
  const wait = await timed(async () => {
    output = (await delegate.execute({ task: "只读 sleepy", wait: 0 }, toolContext())).output
  })
  liveJobs.push({ runner, id: jobIdOf(output) })
  assert.match(output, /started job /)
  assert.ok(wait < 400, `wait: 0 must return at once, waited ${wait}ms`)
})

test("a non-zero wait returns at once because the delegate budget is zero", async () => {
  const runner = makeRunner()
  const delegate = delegateTool(runner)
  let output = ""
  const wait = await timed(async () => {
    output = (await delegate.execute({ task: "只读 sleepy", wait: 1_200 }, toolContext())).output
  })
  liveJobs.push({ runner, id: jobIdOf(output) })
  assert.match(output, /started job /)
  assert.ok(wait < 400, `wait: 1200 must not block under the zero budget, waited ${wait}ms`)
})

test("a large explicit wait is clamped to the zero delegate budget instead of ignored", async () => {
  seedSettings({ jobStatusMaxWaitMs: 1_500 })
  const runner = makeRunner()
  const delegate = delegateTool(runner)
  let output = ""
  const wait = await timed(async () => {
    output = (await delegate.execute({ task: "只读 sleepy", wait: 60_000 }, toolContext())).output
  })
  liveJobs.push({ runner, id: jobIdOf(output) })
  assert.match(output, /started job /)
  assert.ok(wait < 400, `a large wait must stop at the zero cap, waited ${wait}ms`)
})

test("an explicit wait of 15000 returns at once instead of blocking", async () => {
  seedSettings({ jobStatusMaxWaitMs: 30_000 })
  const runner = makeRunner()
  const delegate = delegateTool(runner)
  let output = ""
  const wait = await timed(async () => {
    output = (await delegate.execute({ task: "只读 sleepy", wait: 15_000 }, toolContext())).output
  })
  liveJobs.push({ runner, id: jobIdOf(output) })
  assert.match(output, /started job /)
  assert.ok(wait < 400, `wait: 15000 must be clamped to 0, waited ${wait}ms`)
})

test("the delegate description tracks the configured maxWorkers", () => {
  const runner = makeRunner()
  seedSettings({ maxWorkers: 2 })
  assert.match(delegateTool(runner).description, /At most 2 workers run at once/)
  seedSettings({ maxWorkers: 6 })
  assert.match(delegateTool(runner).description, /At most 6 workers run at once/)
  resetSettings()
  assert.match(delegateTool(runner).description, new RegExp(`At most ${DEFAULT_MAX_WORKERS} workers run at once`))
})

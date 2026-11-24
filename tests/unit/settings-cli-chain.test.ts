import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, beforeEach, test } from "node:test"
import type { TestContext } from "node:test"
import { DEFAULT_JOB_TIMEOUT_MINUTES, DEFAULT_MAX_WORKERS } from "../../src/jobs/runner.ts"
import { countRunning, listJobs } from "../../src/jobs/store.ts"
import { readMetaPrefix } from "../../src/memory/db.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import { SETTING_PREFIX, getIntSetting, isOverridden, setSettings } from "../../src/settings/settings.ts"
import { resetSettings } from "./settings-harness.ts"

const FAKE_PI = `#!/bin/sh
printf 'args: %s\\n' "$*"
sleep 30
`

const scratch: string[] = []
const booted: RunningServer[] = []

beforeEach(() => {
  resetSettings()
})

after(async () => {
  for (const running of booted.splice(0)) await shutdown(running)
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

async function makePi(): Promise<string> {
  const dir = await scratchDir("ctrl-cli-chain-bin-")
  const piBin = path.join(dir, "pi")
  await writeFile(piBin, FAKE_PI, { mode: 0o755 })
  return piBin
}

interface BootOptions {
  root: string
  work: string
  piBin: string
  maxWorkers?: number
  jobTimeoutMinutes?: number
  stallMinutes?: number
  sweepIntervalMs?: number
}

async function boot(opts: BootOptions): Promise<RunningServer> {
  const running = await startServer({
    root: opts.root,
    agent: "core",
    workspace: opts.work,
    port: 0,
    host: "127.0.0.1",
    model: "test-model",
    piBin: opts.piBin,
    piProvider: "any-endpoint",
    piExtension: "",
    dream: false,
    ...(opts.maxWorkers !== undefined ? { maxWorkers: opts.maxWorkers } : {}),
    ...(opts.jobTimeoutMinutes !== undefined ? { jobTimeoutMinutes: opts.jobTimeoutMinutes } : {}),
    ...(opts.stallMinutes !== undefined ? { stallMinutes: opts.stallMinutes } : {}),
    ...(opts.sweepIntervalMs !== undefined ? { sweepIntervalMs: opts.sweepIntervalMs } : {}),
  })
  booted.push(running)
  return running
}

async function shutdown(running: RunningServer): Promise<void> {
  const index = booted.indexOf(running)
  if (index >= 0) booted.splice(index, 1)
  for (const job of listJobs(running.ctx.agentHome, { limit: 0 })) {
    if (job.state === "running" || job.state === "queued") await running.ctx.jobs.stop(job.id)
  }
  await running.close()
}

function storedSettings(running: RunningServer): Record<string, string> {
  const db = running.ctx.memory.handle()
  if (db === undefined) throw new Error("the agent has no memory database")
  return readMetaPrefix(db, SETTING_PREFIX)
}

test("startServer with maxWorkers 8 lets the fourth worker start", async () => {
  const root = await scratchDir("ctrl-cli-chain-root-")
  const work = await scratchDir("ctrl-cli-chain-work-")
  const running = await boot({ root, work, piBin: await makePi(), maxWorkers: 8 })
  try {
    const replies = [1, 2, 3, 4].map((n) => running.ctx.jobs.delegate({ task: `worker ${n}` }, work))
    const fourth = replies[3]
    assert.equal(fourth?.state, "running", fourth?.output)
    assert.equal(
      replies.filter((reply) => reply.state === "queued").length,
      0,
      "no worker was queued",
    )
    assert.equal(countRunning(running.ctx.agentHome), 4, "four workers run at once")
    assert.equal(getIntSetting("maxWorkers"), 8)
  } finally {
    await shutdown(running)
  }
})

test("a maxWorkers the user already set beats the CLI flag on the next start", async () => {
  const root = await scratchDir("ctrl-cli-chain-user-")
  const work = await scratchDir("ctrl-cli-chain-user-work-")
  const piBin = await makePi()

  const first = await boot({ root, work, piBin })
  assert.equal(first.ctx.jobs.maxWorkers, DEFAULT_MAX_WORKERS, "a fresh agent uses the code default")
  setSettings(first.ctx.memory.handle(), { maxWorkers: 2 })
  await shutdown(first)

  const second = await boot({ root, work, piBin, maxWorkers: 8 })
  try {
    assert.equal(getIntSetting("maxWorkers"), 2)
    assert.equal(second.ctx.jobs.maxWorkers, 2, "the stored setting wins over --max-workers 8")
    assert.equal(storedSettings(second)["setting.maxWorkers"], "2")
  } finally {
    await shutdown(second)
  }
})

test("startServer without a flag keeps the code default and stores nothing", async () => {
  const root = await scratchDir("ctrl-cli-chain-default-")
  const work = await scratchDir("ctrl-cli-chain-default-work-")
  const running = await boot({ root, work, piBin: await makePi() })
  try {
    assert.equal(running.ctx.jobs.maxWorkers, DEFAULT_MAX_WORKERS)
    assert.equal(isOverridden("maxWorkers"), false)
    assert.equal(storedSettings(running)["setting.maxWorkers"], undefined, "no flag leaves no row behind")
  } finally {
    await shutdown(running)
  }
})

test("ctx.jobTimeoutMinutes follows a change made after boot", async () => {
  const root = await scratchDir("ctrl-cli-chain-live-")
  const work = await scratchDir("ctrl-cli-chain-live-work-")
  const running = await boot({ root, work, piBin: await makePi() })
  try {
    assert.equal(running.ctx.jobTimeoutMinutes, DEFAULT_JOB_TIMEOUT_MINUTES)
    setSettings(running.ctx.memory.handle(), { jobTimeoutMinutes: 11 })
    assert.equal(running.ctx.jobTimeoutMinutes, 11, "the context reads the setting instead of a boot snapshot")
  } finally {
    await shutdown(running)
  }
})

test("the sweep timer runs even when the hard timeout and the stall guard are both off", async (t: TestContext) => {
  const root = await scratchDir("ctrl-cli-chain-sweep-")
  const work = await scratchDir("ctrl-cli-chain-sweep-work-")
  const piBin = await makePi()
  const realSetInterval = globalThis.setInterval
  const delays: number[] = []
  const patched = (fn: (...args: unknown[]) => void, ms?: number): NodeJS.Timeout => {
    delays.push(Number(ms))
    return realSetInterval(fn as () => void, ms)
  }
  globalThis.setInterval = patched as unknown as typeof globalThis.setInterval
  t.after(() => {
    globalThis.setInterval = realSetInterval
  })

  const running = await boot({ root, work, piBin, jobTimeoutMinutes: 0, stallMinutes: 0, sweepIntervalMs: 4747 })
  try {
    assert.equal(running.ctx.jobTimeoutMinutes, 0)
    assert.equal(running.ctx.jobs.stallMinutes, 0)
    assert.ok(delays.includes(4747), "the sweep timer is created with both limits off")
  } finally {
    await shutdown(running)
  }
})

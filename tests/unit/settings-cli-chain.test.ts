import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, beforeEach, test } from "node:test"
import type { TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { parseArgs } from "../../src/cli/index.ts"
import { DEFAULT_JOB_TIMEOUT_MINUTES, DEFAULT_MAX_WORKERS } from "../../src/jobs/runner.ts"
import { countRunning, listJobs } from "../../src/jobs/store.ts"
import { readMetaPrefix } from "../../src/memory/db.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import { settingSpec } from "../../src/settings/registry.ts"
import { SETTING_AMOUNT_CEILING } from "../../src/settings/limits.ts"
import { SETTING_PREFIX, SettingsError, getIntSetting, isOverridden, setSettings } from "../../src/settings/settings.ts"
import { resetSettings } from "./settings-harness.ts"
import { rmTree } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const CLI_SCRIPT = path.join(repoRoot, "src/cli/index.ts")
const CLI_DEADLINE_MS = 30_000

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
  for (const dir of scratch.splice(0)) await rmTree(dir)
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

interface CliRun {
  code: number | null
  stdout: string
  stderr: string
}

function runCli(args: string[]): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", CLI_SCRIPT, ...args], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const deadline = setTimeout(() => {
      child.kill("SIGKILL")
      reject(new Error(`ctrl did not exit within ${CLI_DEADLINE_MS}ms for ${args.join(" ")}`))
    }, CLI_DEADLINE_MS)
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })
    child.on("close", (code) => {
      clearTimeout(deadline)
      resolve({ code, stdout, stderr })
    })
  })
}

function refused(error: unknown, pattern: RegExp): boolean {
  return error instanceof SettingsError && pattern.test(error.message)
}

const SEEDED_FLAGS: Array<[string, string, (flags: ReturnType<typeof parseArgs>) => number | undefined]> = [
  ["--max-workers", "maxWorkers", (flags) => flags.maxWorkers],
  ["--job-timeout", "jobTimeoutMinutes", (flags) => flags.jobTimeoutMinutes],
  ["--stall-minutes", "stallMinutes", (flags) => flags.stallMinutes],
  ["--heartbeat", "heartbeatIdleMinutes", (flags) => flags.heartbeatMinutes],
  ["--heartbeat-budget", "heartbeatTokenBudget", (flags) => flags.heartbeatBudget],
  ["--heartbeat-max", "heartbeatMaxPerDay", (flags) => flags.heartbeatMax],
]

test("every seeded flag accepts exactly the range the settings registry allows", () => {
  for (const [flag, key, read] of SEEDED_FLAGS) {
    const spec = settingSpec(key)
    assert.ok(spec?.min !== undefined && spec.max !== undefined, `${key} needs a registry range`)
    const min = spec.min
    const max = spec.max
    assert.equal(read(parseArgs([flag, String(min)])), min, `${flag} must accept the ${key} min ${min}`)
    assert.equal(read(parseArgs([flag, String(max)])), max, `${flag} must accept the ${key} max ${max}`)
    assert.throws(
      () => parseArgs([flag, String(max + 1)]),
      new RegExp(`${flag} must be between ${min} and ${max}`),
      `${flag} ${max + 1} is above the ${key} max and must be refused, not clamped to ${max}`,
    )
    if (min > 0) {
      assert.throws(
        () => parseArgs([flag, String(min - 1)]),
        new RegExp(`${flag} must be between ${min} and ${max}`),
        `${flag} ${min - 1} is below the ${key} min and must be refused, not clamped to ${min}`,
      )
    }
  }
})

test("ctrl refuses a flag above the registry max instead of booting with a clamped value", async () => {
  const root = await scratchDir("ctrl-cli-refuse-max-")
  const spec = settingSpec("stallMinutes")
  assert.ok(spec?.min !== undefined && spec.max !== undefined)
  const above = spec.max + 1
  const run = await runCli(["--stall-minutes", String(above), "--root", root, "--port", "0", "--workspace", root])
  assert.equal(run.code, 2, `ctrl must exit 2, not boot: ${run.stderr}`)
  assert.match(run.stderr, new RegExp(`--stall-minutes must be between ${spec.min} and ${spec.max}`), run.stderr)
  assert.match(run.stderr, /setting stallMinutes/, "the error must name the setting behind the flag")
  assert.match(run.stderr, new RegExp(`got ${above}`), "the error must echo the value that was passed")
  assert.doesNotMatch(run.stdout, /listening on/, "a refused flag must not reach the listening server")
  assert.equal(existsSync(path.join(root, "agents")), false, "a refused flag must not create an agent")
})

test("ctrl refuses a flag below the registry min instead of booting with a clamped value", async () => {
  const root = await scratchDir("ctrl-cli-refuse-min-")
  const run = await runCli(["--max-workers", "0", "--root", root, "--port", "0", "--workspace", root])
  assert.equal(run.code, 2, `ctrl must exit 2, not boot: ${run.stderr}`)
  assert.match(run.stderr, /--max-workers must be between 1 and 999/, run.stderr)
  assert.match(run.stderr, /got 0/, "the error must echo the value that was passed")
  assert.doesNotMatch(run.stdout, /listening on/, "a refused flag must not reach the listening server")
  assert.equal(existsSync(path.join(root, "agents")), false, "a refused flag must not create an agent")
})

test("startServer refuses an out-of-range seed and never writes a clamped row", async () => {
  const root = await scratchDir("ctrl-cli-seed-max-root-")
  const work = await scratchDir("ctrl-cli-seed-max-work-")
  const piBin = await makePi()
  await assert.rejects(
    boot({ root, work, piBin, stallMinutes: SETTING_AMOUNT_CEILING + 1 }),
    (error: unknown) => refused(error, new RegExp(`stallMinutes=${SETTING_AMOUNT_CEILING + 1} \\(allowed 0\\.\\.${SETTING_AMOUNT_CEILING}\\)`)),
    "one minute past the typo guard is refused, not clamped",
  )
  assert.equal(existsSync(path.join(root, "agents")), false, "a refused seed must not boot far enough to write")
  await assert.rejects(
    boot({ root, work, piBin, maxWorkers: 1000 }),
    (error: unknown) => refused(error, /maxWorkers=1000 \(allowed 1\.\.999\)/),
    "1000 used to be clamped and stored behind the user's back",
  )
  const running = await boot({ root, work, piBin, stallMinutes: 120, maxWorkers: 999 })
  try {
    assert.equal(getIntSetting("stallMinutes"), 120, "the legal value at the max is stored as passed")
    assert.equal(getIntSetting("maxWorkers"), 999)
    assert.equal(storedSettings(running)["setting.stallMinutes"], "120")
    assert.deepEqual(
      Object.keys(storedSettings(running)).sort(),
      ["setting.maxWorkers", "setting.stallMinutes"],
      "the refused boots left no row of their own behind",
    )
  } finally {
    await shutdown(running)
  }
})

test("startServer refuses a seed below the registry min", async () => {
  const root = await scratchDir("ctrl-cli-seed-min-root-")
  const work = await scratchDir("ctrl-cli-seed-min-work-")
  const piBin = await makePi()
  await assert.rejects(
    boot({ root, work, piBin, maxWorkers: 0 }),
    (error: unknown) => refused(error, /maxWorkers=0 \(allowed 1\.\.999\)/),
    "0 used to be clamped to 1 and stored behind the user's back",
  )
  await assert.rejects(
    boot({ root, work, piBin, jobTimeoutMinutes: -5 }),
    (error: unknown) => refused(error, /jobTimeoutMinutes=-5 \(allowed 0\.\.1000000\)/),
  )
  assert.equal(existsSync(path.join(root, "agents")), false)
})

test("a week-long stall guard and a day-long timeout are accepted now that the old caps are gone", async () => {
  const root = await scratchDir("ctrl-cli-seed-released-root-")
  const work = await scratchDir("ctrl-cli-seed-released-work-")
  const running = await boot({ root, work, piBin: await makePi(), stallMinutes: 10_080, jobTimeoutMinutes: 1_440 })
  try {
    assert.equal(getIntSetting("stallMinutes"), 10_080, "a week-long stall guard is stored as passed")
    assert.equal(getIntSetting("jobTimeoutMinutes"), 1_440, "a day-long timeout is stored as passed")
    assert.equal(running.ctx.jobs.stallMinutes, 10_080)
    assert.equal(running.ctx.jobTimeoutMinutes, 1_440)
    assert.deepEqual(storedSettings(running), {
      "setting.jobTimeoutMinutes": "1440",
      "setting.stallMinutes": "10080",
    })
  } finally {
    await shutdown(running)
  }
})

test("a seed inside the registry range is still written exactly as passed", async () => {
  const root = await scratchDir("ctrl-cli-seed-legal-root-")
  const work = await scratchDir("ctrl-cli-seed-legal-work-")
  const running = await boot({ root, work, piBin: await makePi(), maxWorkers: 8, jobTimeoutMinutes: 1440, stallMinutes: 120 })
  try {
    assert.equal(getIntSetting("maxWorkers"), 8)
    assert.equal(getIntSetting("jobTimeoutMinutes"), 1440)
    assert.equal(getIntSetting("stallMinutes"), 120)
    assert.equal(running.ctx.jobs.maxWorkers, 8, "the runner follows the seeded setting")
    assert.equal(running.ctx.jobTimeoutMinutes, 1440)
    assert.equal(running.ctx.jobs.stallMinutes, 120)
    assert.deepEqual(storedSettings(running), {
      "setting.jobTimeoutMinutes": "1440",
      "setting.maxWorkers": "8",
      "setting.stallMinutes": "120",
    })
  } finally {
    await shutdown(running)
  }
})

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

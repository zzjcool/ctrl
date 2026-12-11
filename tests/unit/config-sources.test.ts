import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp } from "node:fs/promises"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, beforeEach, test } from "node:test"
import { fileURLToPath } from "node:url"
import { parseArgs } from "../../src/cli/index.ts"
import { readMetaPrefix } from "../../src/memory/db.ts"
import {
  DEFAULT_HEARTBEAT_IDLE_MINUTES,
  DEFAULT_HEARTBEAT_MAX_PER_DAY,
  DEFAULT_HEARTBEAT_TOKEN_BUDGET,
} from "../../src/server/heartbeat.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import { SETTING_PREFIX, getIntSetting, isOverridden, setSettings } from "../../src/settings/settings.ts"
import { resetSettings } from "./settings-harness.ts"
import { rmTree } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const verifyScript = path.join(repoRoot, "scripts", "verify-boot.mjs")
const VERIFY_TIMEOUT_MS = 2_000
const VERIFY_DEADLINE_MS = 60_000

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

interface BootOptions {
  root: string
  work: string
  env?: NodeJS.ProcessEnv
  host?: string
  heartbeatIdleMinutes?: number
  heartbeatBudget?: number
  heartbeatMaxPerDay?: number
}

async function boot(opts: BootOptions): Promise<RunningServer> {
  const running = await startServer({
    root: opts.root,
    agent: "core",
    workspace: opts.work,
    port: 0,
    model: "test-model",
    dream: false,
    env: opts.env ?? { ...process.env },
    ...(opts.host !== undefined ? { host: opts.host } : {}),
    ...(opts.heartbeatIdleMinutes !== undefined ? { heartbeatIdleMinutes: opts.heartbeatIdleMinutes } : {}),
    ...(opts.heartbeatBudget !== undefined ? { heartbeatBudget: opts.heartbeatBudget } : {}),
    ...(opts.heartbeatMaxPerDay !== undefined ? { heartbeatMaxPerDay: opts.heartbeatMaxPerDay } : {}),
  })
  booted.push(running)
  return running
}

async function shutdown(running: RunningServer): Promise<void> {
  const index = booted.indexOf(running)
  if (index >= 0) booted.splice(index, 1)
  await running.close()
}

function listenAddress(running: RunningServer): string {
  const address = running.server.address()
  if (typeof address !== "object" || address === null) throw new Error("the server is not listening")
  return address.address
}

function storedSettings(running: RunningServer): Record<string, string> {
  const db = running.ctx.memory.handle()
  if (db === undefined) throw new Error("the agent has no memory database")
  return readMetaPrefix(db, SETTING_PREFIX)
}

interface SettingsEntry {
  key: string
  value: unknown
  fallback: unknown
  overridden: boolean
}

interface SettingsBody {
  settings: SettingsEntry[]
}

async function apiSettings(running: RunningServer): Promise<SettingsEntry[]> {
  const response = await fetch(`${running.url}/api/settings`)
  assert.equal(response.status, 200)
  const body = (await response.json()) as SettingsBody
  return body.settings
}

function entryOf(entries: SettingsEntry[], key: string): SettingsEntry {
  const found = entries.find((entry) => entry.key === key)
  if (found === undefined) throw new Error(`/api/settings has no ${key}`)
  return found
}

function healthyBody(pathname: string): string {
  if (pathname === "/api/health") return JSON.stringify({ status: "ok" })
  if (pathname === "/api/agent") return JSON.stringify({ turn: { running: false } })
  if (pathname === "/api/memories") return JSON.stringify({ memories: [{ id: "m1", text: "记一条" }] })
  if (pathname === "/api/proposals") return JSON.stringify({ proposals: [] })
  if (pathname === "/api/focus") return JSON.stringify({ items: [] })
  return '<!doctype html><html><body><div id="timeline"></div></body></html>'
}

interface Probe {
  base: string
  port: number
  hits: string[]
  stop: () => Promise<void>
}

async function probe(): Promise<Probe> {
  const hits: string[] = []
  const handler = (request: IncomingMessage, response: ServerResponse): void => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname
    hits.push(pathname)
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    response.end(healthyBody(pathname), "utf8")
  }
  const server = createServer(handler)
  server.unref()
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0
  return {
    base: `http://127.0.0.1:${port}`,
    port,
    hits,
    stop: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}

interface VerifyRun {
  code: number | null
  stdout: string
}

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.CTRL_VERIFY_BASE
  delete env.CTRL_HOST
  delete env.CTRL_PORT
  return { ...env, ...extra }
}

function runVerify(args: string[], env: NodeJS.ProcessEnv): Promise<VerifyRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [verifyScript, ...args], { env, stdio: ["ignore", "pipe", "pipe"] })
    const deadline = setTimeout(() => {
      child.kill("SIGKILL")
      reject(new Error(`verify-boot did not exit within ${VERIFY_DEADLINE_MS}ms`))
    }, VERIFY_DEADLINE_MS)
    let stdout = ""
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr.resume()
    child.on("close", (code) => {
      clearTimeout(deadline)
      resolve({ code, stdout })
    })
  })
}

test("without CTRL_HOST ctrl listens on the loopback address", async () => {
  const running = await boot({ root: await scratchDir("ctrl-cfg-host-root-"), work: await scratchDir("ctrl-cfg-host-work-"), env: {} })
  try {
    assert.equal(listenAddress(running), "127.0.0.1")
    assert.match(running.url, /^http:\/\/127\.0\.0\.1:\d+$/)
  } finally {
    await shutdown(running)
  }
})

test("CTRL_HOST decides the listen address and an explicit host still wins", async () => {
  const root = await scratchDir("ctrl-cfg-envhost-root-")
  const work = await scratchDir("ctrl-cfg-envhost-work-")
  const fromEnv = await boot({ root, work, env: { CTRL_HOST: "0.0.0.0" } })
  try {
    assert.equal(listenAddress(fromEnv), "0.0.0.0", "CTRL_HOST is the one place the host comes from")
  } finally {
    await shutdown(fromEnv)
  }
  const explicit = await boot({ root, work, host: "127.0.0.1", env: { CTRL_HOST: "0.0.0.0" } })
  try {
    assert.equal(listenAddress(explicit), "127.0.0.1", "--host beats CTRL_HOST")
  } finally {
    await shutdown(explicit)
  }
})

test("verify-boot derives its default base url from CTRL_HOST and CTRL_PORT", async () => {
  const server = await probe()
  try {
    const run = await runVerify(["--skip-experience", "--timeout", String(VERIFY_TIMEOUT_MS)], cleanEnv({
      CTRL_HOST: "127.0.0.1",
      CTRL_PORT: String(server.port),
    }))
    assert.equal(run.code, 0, run.stdout)
    assert.ok(server.hits.includes("/api/health"), `verify-boot never reached the derived base: ${server.hits.join(", ")}`)
  } finally {
    await server.stop()
  }
})

test("--base beats the base url derived from CTRL_HOST and CTRL_PORT", async () => {
  const derived = await probe()
  const explicit = await probe()
  try {
    const run = await runVerify(
      ["--base", explicit.base, "--skip-experience", "--timeout", String(VERIFY_TIMEOUT_MS)],
      cleanEnv({ CTRL_HOST: "127.0.0.1", CTRL_PORT: String(derived.port) }),
    )
    assert.equal(run.code, 0, run.stdout)
    assert.ok(explicit.hits.includes("/api/health"), `--base was ignored: ${explicit.hits.join(", ")}`)
    assert.deepEqual(derived.hits, [], "the derived base must not be probed when --base is given")
  } finally {
    await derived.stop()
    await explicit.stop()
  }
})

test("a heartbeat flag lands in the settings when nothing overrides it", async () => {
  const running = await boot({
    root: await scratchDir("ctrl-cfg-seed-root-"),
    work: await scratchDir("ctrl-cfg-seed-work-"),
    heartbeatMaxPerDay: 10,
    heartbeatIdleMinutes: 15,
    heartbeatBudget: 9_000,
  })
  try {
    assert.equal(getIntSetting("heartbeatMaxPerDay"), 10)
    assert.equal(getIntSetting("heartbeatIdleMinutes"), 15)
    assert.equal(getIntSetting("heartbeatTokenBudget"), 9_000)
    assert.equal(isOverridden("heartbeatMaxPerDay"), true)
    assert.equal(storedSettings(running)["setting.heartbeatMaxPerDay"], "10")
    assert.equal(running.ctx.heartbeat.maxPerDay, 10, "the banner and the setting agree")
  } finally {
    await shutdown(running)
  }
})

test("a setting the user changed beats the heartbeat flag on the next start", async () => {
  const root = await scratchDir("ctrl-cfg-user-root-")
  const work = await scratchDir("ctrl-cfg-user-work-")
  const first = await boot({ root, work })
  setSettings(first.ctx.memory.handle(), { heartbeatMaxPerDay: 7 })
  await shutdown(first)

  const second = await boot({ root, work, heartbeatMaxPerDay: 10 })
  try {
    assert.equal(getIntSetting("heartbeatMaxPerDay"), 7)
    assert.equal(storedSettings(second)["setting.heartbeatMaxPerDay"], "7", "the flag does not overwrite the user")
    assert.equal(second.ctx.heartbeat.maxPerDay, 7, "the running limit follows the setting, not the flag")
  } finally {
    await shutdown(second)
  }
})

test("without a heartbeat flag no heartbeat row is written", async () => {
  const running = await boot({ root: await scratchDir("ctrl-cfg-empty-root-"), work: await scratchDir("ctrl-cfg-empty-work-") })
  try {
    const rows = Object.keys(storedSettings(running))
    assert.deepEqual(
      rows.filter((key) => key.includes("heartbeat")),
      [],
      `a flag nobody passed must not be stored: ${rows.join(", ")}`,
    )
    assert.equal(isOverridden("heartbeatMaxPerDay"), false)
  } finally {
    await shutdown(running)
  }
})

test("without a heartbeat flag /api/settings reports the registry fallback as the value", async () => {
  const running = await boot({ root: await scratchDir("ctrl-cfg-fallback-root-"), work: await scratchDir("ctrl-cfg-fallback-work-") })
  try {
    const entries = await apiSettings(running)
    const max = entryOf(entries, "heartbeatMaxPerDay")
    assert.equal(max.value, DEFAULT_HEARTBEAT_MAX_PER_DAY)
    assert.deepEqual(max.value, max.fallback)
    assert.equal(max.overridden, false)
    const idle = entryOf(entries, "heartbeatIdleMinutes")
    assert.equal(idle.value, DEFAULT_HEARTBEAT_IDLE_MINUTES)
    assert.equal(entryOf(entries, "heartbeatTokenBudget").value, DEFAULT_HEARTBEAT_TOKEN_BUDGET)
    assert.equal(running.ctx.heartbeat.maxPerDay, DEFAULT_HEARTBEAT_MAX_PER_DAY, "what the page shows is what runs")
  } finally {
    await shutdown(running)
  }
})

test("parseArgs reports a heartbeat flag only when it was passed", () => {
  assert.equal(parseArgs(["--heartbeat-max", "10"]).heartbeatMax, 10)
  assert.equal(parseArgs(["--heartbeat", "0"]).heartbeatMinutes, 0)
  assert.equal(parseArgs(["--heartbeat-budget", "1234"]).heartbeatBudget, 1234)
  assert.equal(parseArgs([]).heartbeatMax, undefined)
  assert.equal(parseArgs([]).heartbeatMinutes, undefined)
  assert.equal(parseArgs([]).heartbeatBudget, undefined)
  assert.equal(parseArgs([]).host, undefined, "--host must not smuggle a default over CTRL_HOST")
})

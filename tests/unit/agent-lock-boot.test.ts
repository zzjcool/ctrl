import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, beforeEach, test } from "node:test"
import { fileURLToPath } from "node:url"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { AgentBusyError, readAgentLock } from "../../src/server/agent-lock.ts"
import { agentHome } from "../../src/server/agents.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { resetSettings } from "./settings-harness.ts"
import { rmTree } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const CLI_SCRIPT = path.join(repoRoot, "src/cli/index.ts")
const CLI_DEADLINE_MS = 60_000

const scratch: string[] = []
const booted: RunningServer[] = []

beforeEach(() => {
  resetSettings()
})

after(async () => {
  for (const running of booted.splice(0)) await shutdown(running)
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

async function shutdown(running: RunningServer): Promise<void> {
  try {
    await running.close()
  } catch {}
}

function forget(running: RunningServer): void {
  const at = booted.indexOf(running)
  if (at >= 0) booted.splice(at, 1)
}

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

function idleLlm(): LlmClient {
  return {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      return {
        text: "ok",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "stop",
      }
    },
  }
}

interface Home {
  root: string
  workspace: string
  home: string
}

async function makeHome(): Promise<Home> {
  const root = await scratchDir("ctrl-agent-lock-boot-root-")
  const workspace = await scratchDir("ctrl-agent-lock-boot-work-")
  return { root, workspace, home: agentHome(root, "locked") }
}

async function boot(where: Home): Promise<RunningServer> {
  const running = await startServer({
    root: where.root,
    agent: "locked",
    workspace: where.workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    heartbeatIdleMinutes: 0,
    scheduler: { enabled: false },
    createLlm: () => idleLlm(),
  })
  booted.push(running)
  return running
}

interface CliRun {
  code: number | null
  signal: NodeJS.Signals | null
  stderr: string
}

function runCli(args: string[], env: NodeJS.ProcessEnv = {}): Promise<CliRun> {
  return new Promise<CliRun>((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", CLI_SCRIPT, ...args], {
      cwd: repoRoot,
      env: { ...process.env, CTRL_TOKEN: "", ...env },
    })
    let stderr = ""
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      reject(new Error(`ctrl serve hung for ${CLI_DEADLINE_MS}ms on ${args.join(" ")}`))
    }, CLI_DEADLINE_MS)
    child.stdout.resume()
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })
    child.on("error", (error: Error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on("close", (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stderr })
    })
  })
}

test("the server takes the agent home when it starts and gives it back when it closes", async () => {
  const where = await makeHome()
  const first = await boot(where)
  const held = readAgentLock(where.home)
  assert.equal(held?.pid, process.pid)
  assert.equal(held?.owner, "server")
  assert.match(String(held?.startedAt), /^\d{4}-\d\d-\d\dT/u)
  await assert.rejects(
    boot(where),
    (error: unknown) => {
      assert.ok(error instanceof AgentBusyError, "the second server must be refused, not half-started")
      assert.equal(error.owner, "server")
      assert.match(error.message, new RegExp(`pid ${process.pid}`, "u"))
      return true
    },
  )
  await first.close()
  forget(first)
  assert.equal(readAgentLock(where.home), undefined, "closing frees the home for the next writer")
  const second = await boot(where)
  assert.equal(readAgentLock(where.home)?.pid, process.pid)
  await second.close()
  forget(second)
})

test("ctrl serve on a home another server holds exits 1 and names the holder", async () => {
  const where = await makeHome()
  const running = await boot(where)
  try {
    const result = await runCli(["--root", where.root, "--agent", "locked", "--port", "0"], {
      CTRL_LOCK_WAIT_MS: "0",
    })
    assert.equal(result.signal, null, result.stderr)
    assert.equal(result.code, 1, result.stderr)
    assert.match(result.stderr, /ctrl: another writer holds /u)
    assert.match(result.stderr, new RegExp(`${where.home}: server \\(pid ${process.pid}, started `, "u"))
  } finally {
    await running.close()
    forget(running)
  }
  assert.equal(readAgentLock(where.home), undefined)
})

test("a home with no lock still starts, so an older agent directory keeps working", async () => {
  const where = await makeHome()
  const running = await boot(where)
  assert.equal(readAgentLock(where.home)?.owner, "server")
  await running.close()
  forget(running)
  assert.equal(readAgentLock(where.home), undefined)
})

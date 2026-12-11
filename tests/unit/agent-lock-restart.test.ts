import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  AgentBusyError,
  acquireAgentLock,
  agentLockPath,
  currentBootId,
  isProcessAlive,
  readAgentLock,
  releaseAgentLock,
} from "../../src/server/agent-lock.ts"
import { AgentError, agentHome, newAgent, removeAgent } from "../../src/server/agents.ts"
import { rmTree } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const CLI_SCRIPT = path.join(repoRoot, "src/cli/index.ts")
const WAIT_DEADLINE_MS = 60_000
const OTHER_BOOT = "11111111-1111-4111-8111-111111111111"

const scratch: string[] = []
const children: ChildProcess[] = []

after(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
  }
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""])
  assert.equal(child.status, 0)
  assert.equal(typeof child.pid, "number")
  return child.pid as number
}

function lockText(fields: Record<string, unknown>): string {
  return `${JSON.stringify({ startedAt: "2026-01-01T00:00:00.000Z", owner: "server", ...fields })}\n`
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface Serve {
  stdout: () => string
  stderr: () => string
  pid: () => number | undefined
  waitForStdout: (pattern: RegExp) => Promise<void>
  waitForStderr: (pattern: RegExp) => Promise<void>
  signal: (signal: NodeJS.Signals) => void
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  exitCode: () => number | null
}

function startServe(root: string, workspace: string, waitMs: number): Serve {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", CLI_SCRIPT, "--root", root, "--agent", "locked", "--port", "0", "--workspace", workspace],
    {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CTRL_TOKEN: "", CTRL_HOST: "127.0.0.1", CTRL_LOCK_WAIT_MS: String(waitMs) },
    },
  )
  children.push(child)
  let stdout = ""
  let stderr = ""
  child.stdout?.setEncoding("utf8")
  child.stderr?.setEncoding("utf8")
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk
  })
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk
  })
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("close", (code, signal) => resolve({ code, signal }))
  })
  const waitFor = (read: () => string, pattern: RegExp, what: string): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const started = Date.now()
      const tick = () => {
        if (pattern.test(read())) {
          resolve()
          return
        }
        if (Date.now() - started > WAIT_DEADLINE_MS) {
          reject(new Error(`ctrl serve never showed ${what}; saw:\n${read()}`))
          return
        }
        setTimeout(tick, 20)
      }
      tick()
    })
  return {
    stdout: () => stdout,
    stderr: () => stderr,
    pid: () => child.pid,
    waitForStdout: (pattern) => waitFor(() => stdout, pattern, `${pattern}`),
    waitForStderr: (pattern) => waitFor(() => stderr, pattern, `${pattern}`),
    signal: (signal) => {
      child.kill(signal)
    },
    closed,
    exitCode: () => child.exitCode,
  }
}

async function stopServe(serve: Serve): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (serve.exitCode() === null) serve.signal("SIGTERM")
  return await serve.closed
}

test("a lock naming a live pid from an earlier boot is stale, not busy", async () => {
  const dir = await scratchDir("ctrl-lock-reuse-")
  await writeFile(agentLockPath(dir), lockText({ pid: process.pid, bootId: OTHER_BOOT }))
  const stale = readAgentLock(dir)
  assert.equal(stale?.pid, process.pid)
  assert.equal(stale?.bootId, OTHER_BOOT)
  assert.notEqual(OTHER_BOOT, currentBootId(), "the fixture must not name this boot")
  assert.equal(isProcessAlive(process.pid), true, "the pid itself is alive")
  assert.equal(isProcessAlive(process.pid, stale?.bootId), false, "but a recycled pid from another boot is not the writer")
  const taken = acquireAgentLock(dir, "server")
  assert.equal(taken.pid, process.pid)
  assert.equal(taken.bootId, currentBootId())
  assert.deepEqual(readAgentLock(dir), taken)
  assert.equal(releaseAgentLock(dir), true)
})

test("an inherited lock without a bootId is still judged by the pid alone", async () => {
  const dir = await scratchDir("ctrl-lock-legacy-")
  await writeFile(agentLockPath(dir), lockText({ pid: process.pid }))
  const record = readAgentLock(dir)
  assert.equal(record?.bootId, "", "an old lock carries no boot id")
  assert.equal(isProcessAlive(process.pid, record?.bootId), true)
  assert.throws(
    () => acquireAgentLock(dir, "compaction"),
    (error: unknown) => error instanceof AgentBusyError && error.pid === process.pid,
  )
  assert.equal(readAgentLock(dir)?.pid, process.pid, "the refused writer leaves the old lock alone")
  await rm(agentLockPath(dir), { force: true })
})

test("a lock written by a release that had no boot id is released by its own pid", async () => {
  const dir = await scratchDir("ctrl-lock-release-")
  await writeFile(agentLockPath(dir), lockText({ pid: process.pid }))
  assert.equal(releaseAgentLock(dir), true)
  assert.equal(readAgentLock(dir), undefined)
})

test("ctrl serve waits for an exiting writer instead of failing at once", async () => {
  const root = await scratchDir("ctrl-lock-wait-root-")
  const workspace = await scratchDir("ctrl-lock-wait-work-")
  const home = agentHome(root, "locked")
  await mkdir(home, { recursive: true })
  await writeFile(agentLockPath(home), lockText({ pid: process.pid, bootId: currentBootId() }))

  const serve = startServe(root, workspace, 20_000)
  try {
    await serve.waitForStderr(/another writer holds /)
    assert.equal(serve.exitCode(), null, "the refusing pid is alive, so serve must not exit")
    assert.match(serve.stderr(), new RegExp(`another writer holds ${home}: server \\(pid ${process.pid}, started `))
    assert.match(serve.stderr(), /waiting up to \d+s for it to exit/)
    await sleep(700)
    assert.match(serve.stderr(), new RegExp(`still waiting for ${home} — server \\(pid ${process.pid}, started `))
    assert.doesNotMatch(serve.stdout(), /listening on/, "the waiting process has not taken the home")

    await rm(agentLockPath(home), { force: true })
    await serve.waitForStdout(/listening on /)
    const held = readAgentLock(home)
    assert.equal(held?.owner, "server")
    assert.equal(held?.pid, serve.pid(), "the waiting process took the lock once it was free")
    assert.notEqual(held?.pid, process.pid)
  } finally {
    await stopServe(serve)
  }
  assert.equal(serve.exitCode(), 0, serve.stderr())
  assert.equal(readAgentLock(home), undefined, "closing the waited-for server frees the home")
})

test("ctrl serve gives up after the lock budget and exits 1 naming the holder", async () => {
  const root = await scratchDir("ctrl-lock-budget-root-")
  const workspace = await scratchDir("ctrl-lock-budget-work-")
  const home = agentHome(root, "locked")
  await mkdir(home, { recursive: true })
  await writeFile(agentLockPath(home), lockText({ pid: process.pid, bootId: currentBootId() }))

  const serve = startServe(root, workspace, 400)
  try {
    const { code, signal } = await serve.closed
    assert.equal(signal, null, serve.stderr())
    assert.equal(code, 1, serve.stderr())
    assert.match(serve.stderr(), /another writer holds /)
    assert.match(serve.stderr(), new RegExp(`${home}: server \\(pid ${process.pid}, started `))
    assert.doesNotMatch(serve.stdout(), /listening on/)
    assert.equal(readAgentLock(home)?.pid, process.pid, "the lock is left to its owner")
  } finally {
    await stopServe(serve)
  }
})

test("ctrl serve stops waiting cleanly when a signal arrives", async () => {
  const root = await scratchDir("ctrl-lock-signal-root-")
  const workspace = await scratchDir("ctrl-lock-signal-work-")
  const home = agentHome(root, "locked")
  await mkdir(home, { recursive: true })
  await writeFile(agentLockPath(home), lockText({ pid: process.pid, bootId: currentBootId() }))

  const serve = startServe(root, workspace, 30_000)
  try {
    await serve.waitForStderr(/another writer holds /)
    serve.signal("SIGINT")
    const { code, signal } = await serve.closed
    assert.equal(signal, null, "SIGINT is handled, not fatal")
    assert.equal(code, 0, serve.stderr())
    assert.match(serve.stderr(), new RegExp(`ctrl: SIGINT — stopped waiting for ${home}`))
    assert.doesNotMatch(serve.stdout(), /listening on/)
    assert.equal(readAgentLock(home)?.pid, process.pid, "the interrupted waiter never touched the lock it did not own")
  } finally {
    await stopServe(serve)
  }
})

test("agent rm --purge refuses while a live writer holds the home", async () => {
  const root = await scratchDir("ctrl-lock-purge-root-")
  const created = newAgent({ root, name: "builder", cwd: "/w", model: "m" })
  acquireAgentLock(created.home, "server")
  try {
    assert.throws(
      () => removeAgent({ root, name: "builder", purge: true }),
      (error: unknown) => {
        assert.ok(error instanceof AgentError)
        assert.equal(error.kind, "busy")
        assert.match(error.message, /agent "builder" is held by server \(pid \d+, started /)
        assert.match(error.message, /stop that server before --purge/)
        return true
      },
    )
    assert.equal(existsSync(created.home), true, "a refused purge deletes nothing")
    assert.equal(readAgentLock(created.home)?.pid, process.pid)
  } finally {
    releaseAgentLock(created.home)
  }
  const removed = removeAgent({ root, name: "builder", purge: true })
  assert.equal(removed.purged, true)
  assert.equal(existsSync(created.home), false, "the purge goes through once the lock is gone")
})

test("agent rm --purge ignores a stale lock and deletes the home", async () => {
  const root = await scratchDir("ctrl-lock-purge-stale-")
  const created = newAgent({ root, name: "builder", cwd: "/w", model: "m" })
  await writeFile(agentLockPath(created.home), lockText({ pid: deadPid(), bootId: currentBootId() }))
  assert.equal(removeAgent({ root, name: "builder", purge: true }).purged, true)
  assert.equal(existsSync(created.home), false)
})

test("agent rm --purge ignores a lock whose pid survives only in another boot", async () => {
  const root = await scratchDir("ctrl-lock-purge-reused-")
  const created = newAgent({ root, name: "builder", cwd: "/w", model: "m" })
  await writeFile(agentLockPath(created.home), lockText({ pid: process.pid, bootId: OTHER_BOOT }))
  assert.equal(removeAgent({ root, name: "builder", purge: true }).purged, true)
  assert.equal(existsSync(created.home), false)
})

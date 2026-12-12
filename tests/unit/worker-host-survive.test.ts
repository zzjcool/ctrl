import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, statSync } from "node:fs"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { after, afterEach, before, test } from "node:test"
import { JobRunner } from "../../src/jobs/runner.ts"
import { reconcileOrphanedJobs } from "../../src/jobs/reconcile.ts"
import {
  hasSettledFrame,
  isProcessAlive,
  jobOutputBytes,
  jobPaths,
  newJobId,
  readJob,
  readJobLog,
  readJobMeta,
  writeJobMeta,
} from "../../src/jobs/store.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { clearSettingsCache } from "../../src/settings/settings.ts"
import { hostEntryArgv, hostEntryPath } from "../../src/workers/host-client.ts"
import {
  HOST_SOCKET_BUDGET_BYTES,
  HOST_SOCKET_DIR,
  encodeHostLine,
  parseHostLine,
  resolveHostSocketPath,
} from "../../src/workers/host-protocol.ts"
import type { SettledFrame } from "../../src/ports/worker.ts"
import type { HostLine } from "../../src/workers/host-protocol.ts"
import { rmTree } from "../support/scratch.ts"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "..", "..")
const fakeWorkerSource = path.join(repoRoot, "src", "ports", "fake-worker.ts")

const FAKE_KEYS = [
  "FAKE_WORKER_RPC",
  "FAKE_WORKER_ECHO_STEER",
  "FAKE_WORKER_PROMPT_TEXT",
  "FAKE_WORKER_FIRST_SETTLE_MS",
  "FAKE_WORKER_RUN_SETTLE_MS",
  "FAKE_WORKER_STEER_DELAY_MS",
  "FAKE_WORKER_SETTLE",
  "FAKE_WORKER_NO_RESPONSE",
]

const scratch: string[] = []
const hosts = new Set<number>()

let fakePi = ""

before(async () => {
  const dir = await scratchDir("ctrl-host-bin-")
  fakePi = path.join(dir, "fake-pi")
  const script = ["#!/bin/sh", `exec "${process.execPath}" --experimental-strip-types "${fakeWorkerSource}" "$@"`, ""].join("\n")
  await writeFile(fakePi, script, { mode: 0o755 })
})

afterEach(() => {
  clearSettingsCache()
  for (const key of FAKE_KEYS) delete process.env[key]
})

after(async () => {
  for (const pid of hosts) stopGroup(pid)
  hosts.clear()
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

test("the host protocol round-trips its requests and push lines", () => {
  const steer = { id: "job-1", op: "steer" as const, input: { text: "go", mode: "steer" as const } }
  assert.deepEqual(parseHostLine(encodeHostLine(steer)), steer)
  assert.deepEqual(parseHostLine(encodeHostLine({ id: "job-1", op: "ping" })), { id: "job-1", op: "ping" })
  assert.deepEqual(parseHostLine(encodeHostLine({ id: "job-1", op: "abort", clearQueue: true })), {
    id: "job-1",
    op: "abort",
    clearQueue: true,
  })
  assert.deepEqual(parseHostLine(encodeHostLine({ id: "job-1", op: "cancel", reason: "stop" })), {
    id: "job-1",
    op: "cancel",
    reason: "stop",
  })
  const ready = { type: "ready" as const, jobId: "job-1", hostPid: 4000, workerPid: 4001, steerable: true }
  assert.deepEqual(parseHostLine(encodeHostLine(ready)), ready)
  const reply: HostLine = {
    id: "job-1",
    type: "reply",
    ack: { ok: true, disposition: "queued" },
    state: { jobId: "job-1", hostPid: 4000, steerable: true },
  }
  assert.deepEqual(parseHostLine(encodeHostLine(reply)), reply)
  const frame: SettledFrame = {
    v: 2,
    type: "settled",
    jobId: "job-1",
    outcome: "exited",
    code: 0,
    at: new Date(0).toISOString(),
  }
  const settled = { type: "settled" as const, frame, usage: { calls: 1, promptTokens: 2, completionTokens: 3, cachedTokens: 4 } }
  assert.deepEqual(parseHostLine(encodeHostLine(settled)), settled)
  assert.equal(parseHostLine('{"id":"job-1","op":"explode"}'), undefined)
  assert.equal(parseHostLine('{"type":"reply","id":"job-1","ack":{"ok":true}}'), undefined)
  assert.equal(parseHostLine("not json at all"), undefined)
})

test("a socket path that would not fit moves under the short socket directory", () => {
  const shortDir = path.join(tmpdir(), "ctrl-host-short-abc123")
  assert.equal(resolveHostSocketPath(shortDir), path.join(shortDir, "r.sock"))
  const deepDir = path.join(tmpdir(), "d".repeat(60), "e".repeat(60))
  const socketPath = resolveHostSocketPath(deepDir)
  assert.equal(socketPath.startsWith(HOST_SOCKET_DIR), true, socketPath)
  assert.equal(Buffer.byteLength(socketPath, "utf8") <= HOST_SOCKET_BUDGET_BYTES, true, socketPath)
  assert.equal(Buffer.byteLength(path.join(deepDir, "r.sock"), "utf8") > HOST_SOCKET_BUDGET_BYTES, true)
})

test("a restarted ctrl reattaches the live worker host and steers it in real time", async () => {
  useFakeEnv({ FAKE_WORKER_FIRST_SETTLE_MS: "5000", FAKE_WORKER_RUN_SETTLE_MS: "200", FAKE_WORKER_ECHO_STEER: "1" })
  process.env.FAKE_WORKER_PROMPT_TEXT = "before-restart"
  const home = await scratchDir("ctrl-host-survive-")
  const cwd = await scratchDir("ctrl-host-survive-work-")

  const runner1 = makeRunner(home)
  const runner2 = makeRunner(home)
  try {
    const id = delegate(runner1, cwd)
    const started = await waitForJob(home, id, (job) => job.state === "running" && job.hostPid !== undefined, "job never started")
    const hostPid = started.hostPid as number
    hosts.add(hostPid)
    assert.equal(runner1.isSteerable(id), true)
    assert.equal(readJobMeta(home, id)?.hostPid, hostPid)
    await waitUntil(() => jobOutputBytes(home, id) > 0, "the worker never wrote its log")
    const logBefore = jobOutputBytes(home, id)

    runner1.detachAll()
    await sleep(300)
    assert.equal(isProcessAlive(hostPid), true, "the worker host must outlive the ctrl restart")
    assert.equal(typeof readJobMeta(home, id)?.exitedAt, "undefined", "detaching must not settle the job")
    assert.equal(jobOutputBytes(home, id) >= logBefore, true)

    const exits: JobView[] = []
    runner2.onExit = (job) => {
      exits.push(job)
    }
    const reattached = await runner2.reattachLiveHosts()
    assert.deepEqual(reattached.attached, [id])
    assert.deepEqual(reattached.settled, [])
    assert.equal(runner2.isSteerable(id), true, "the restarted ctrl must recover real-time control")

    const ack = await runner2.steer(id, { text: "after-restart" })
    assert.equal(ack.ok, true, JSON.stringify(ack))
    const finished = await waitForExit(exits, id)
    assert.equal(finished.state, "exited")
    assert.equal(finished.code, 0)
    assert.match(readJobLog(home, id, { full: true }).text, /after-restart/u)
    assert.equal(hasSettledFrame(home, id), true)
    assert.equal(runner2.liveJobIds().size, 0)
  } finally {
    runner1.detachAll()
    runner2.detachAll()
  }
})

test("a worker that settles while ctrl is offline is never marked orphaned", async () => {
  useFakeEnv({ FAKE_WORKER_FIRST_SETTLE_MS: "1200", FAKE_WORKER_ECHO_STEER: "0" })
  const home = await scratchDir("ctrl-host-window-")
  const cwd = await scratchDir("ctrl-host-window-work-")

  const runner1 = makeRunner(home)
  const id = delegate(runner1, cwd)
  const started = await waitForJob(home, id, (job) => job.state === "running" && job.hostPid !== undefined, "job never started")
  const hostPid = started.hostPid as number
  hosts.add(hostPid)

  runner1.detachAll()
  await waitUntil(
    () => hasSettledFrame(home, id) && !isProcessAlive(hostPid),
    "the worker host never settled on disk while ctrl was offline",
  )

  const seededAlive = await seedHostedMeta(home, { hostPid: process.pid })
  const seededSettled = await seedHostedMeta(home, {})
  await writeFile(jobPaths(home, seededSettled).settledPath, "stale", "utf8")
  const seededDead = await seedHostedMeta(home, {})

  const exits: JobView[] = []
  const runner2 = makeRunner(home)
  runner2.onExit = (job) => {
    exits.push(job)
  }
  const marked = reconcileOrphanedJobs({ agentHome: home, warn: () => undefined })
  assert.deepEqual(marked, [seededDead])
  assert.equal(readJobMeta(home, id)?.orphaned, undefined)
  assert.equal(readJobMeta(home, seededAlive)?.orphaned, undefined)
  assert.equal(readJobMeta(home, seededSettled)?.orphaned, undefined)
  for (const seeded of [seededAlive, seededSettled, seededDead]) await rmTree(jobPaths(home, seeded).dir)

  const reattached = await runner2.reattachLiveHosts()
  assert.deepEqual(reattached.attached, [])
  assert.deepEqual(reattached.settled, [id])
  const settledMeta = readJobMeta(home, id)
  assert.equal(settledMeta?.code, 0)
  assert.equal(typeof settledMeta?.exitedAt, "string")
  assert.equal(settledMeta?.orphaned, undefined)
  const finished = exits.find((job) => job.id === id)
  assert.equal(finished?.state, "exited")
  assert.equal(finished?.code, 0)
})

test("a job directory past the socket path limit still hosts a worker", async () => {
  useFakeEnv({ FAKE_WORKER_SETTLE: "1" })
  const root = await scratchDir("ctrl-host-deep-")
  const deep = path.join(root, "d".repeat(60), "e".repeat(60), "f".repeat(20))
  scratch.push(deep)
  await mkdir(deep, { recursive: true })
  const home = path.join(deep, "agent")
  await mkdir(home, { recursive: true })
  const cwd = await scratchDir("ctrl-host-deep-work-")

  const directLength = Buffer.byteLength(path.join(jobPaths(home, newJobId()).dir, "r.sock"), "utf8")
  assert.equal(directLength > HOST_SOCKET_BUDGET_BYTES, true, `the test needs a long job directory (${directLength})`)

  const runner = makeRunner(home)
  const id = delegate(runner, cwd)
  const job = await waitForJob(home, id, (item) => item.exitedAt !== undefined, "the deep-path job never finished")
  assert.equal(job.state, "exited")
  assert.equal(job.code, 0)
  const socketPath = readJobMeta(home, id)?.socketPath ?? ""
  assert.equal(socketPath.startsWith(HOST_SOCKET_DIR), true, socketPath)
  assert.equal(Buffer.byteLength(socketPath, "utf8") <= HOST_SOCKET_BUDGET_BYTES, true)
  assert.equal(hasSettledFrame(home, id), true)
})

test("the compiled dist resolves the host entry next to itself", async () => {
  const distClient = path.join(repoRoot, "dist", "workers", "host-client.js")
  const distHost = path.join(repoRoot, "dist", "workers", "host.js")
  if (distNeedsBuild(distClient, distHost)) {
    const tsc = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc")
    const build = spawnSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], { cwd: repoRoot, encoding: "utf8" })
    assert.equal(build.status, 0, `the build failed: ${build.stdout ?? ""}${build.stderr ?? ""}`)
  }
  assert.equal(existsSync(distHost), true, distHost)
  const sourceEntry = path.join(repoRoot, "src", "workers", "host.ts")
  assert.equal(hostEntryPath(), sourceEntry)
  assert.deepEqual(hostEntryArgv(sourceEntry, "cfg.json"), ["--experimental-strip-types", sourceEntry, "cfg.json"])
  const dist = (await import(pathToFileURL(distClient).href)) as {
    hostEntryPath: (url?: string) => string
    hostEntryArgv: (entry: string, config: string) => string[]
  }
  assert.equal(dist.hostEntryPath(), distHost)
  assert.deepEqual(dist.hostEntryArgv(distHost, "cfg.json"), [distHost, "cfg.json"])
})

function makeRunner(home: string): JobRunner {
  return new JobRunner({
    agentHome: home,
    piBin: fakePi,
    piProvider: "any-endpoint",
    model: "test-model",
    thinking: "max",
    useHost: true,
  })
}

function useFakeEnv(values: Record<string, string>): void {
  for (const key of FAKE_KEYS) delete process.env[key]
  process.env.FAKE_WORKER_RPC = "1"
  for (const [key, value] of Object.entries(values)) process.env[key] = value
}

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

function delegate(runner: JobRunner, cwd: string): string {
  const reply = runner.delegate({ task: "keep working until steered", cwd }, cwd)
  assert.equal(reply.ok, true, reply.output)
  assert.equal(typeof reply.id, "string")
  return reply.id as string
}

async function seedHostedMeta(home: string, patch: { hostPid?: number }): Promise<string> {
  const id = newJobId()
  await mkdir(jobPaths(home, id).dir, { recursive: true })
  writeJobMeta(home, {
    id,
    task: `seeded ${id}`,
    cwd: home,
    model: "test-model",
    thinking: "max",
    startedAt: new Date().toISOString(),
    pid: 0,
    ...patch,
  })
  return id
}

async function waitForJob(
  home: string,
  id: string,
  done: (job: JobView) => boolean,
  label: string,
  timeoutMs = 20_000,
): Promise<JobView> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const job = readJob(home, id)
    if (job !== undefined && done(job)) return job
    if (Date.now() > deadline) throw new Error(`${label} (last: ${JSON.stringify(job)})`)
    await sleep(20)
  }
}

async function waitForExit(exits: JobView[], id: string, timeoutMs = 20_000): Promise<JobView> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = exits.find((job) => job.id === id)
    if (found !== undefined) return found
    if (Date.now() > deadline) throw new Error(`the job exit listener never saw ${id}`)
    await sleep(20)
  }
}

async function waitUntil(done: () => boolean, label: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (done()) return
    if (Date.now() > deadline) throw new Error(label)
    await sleep(20)
  }
}

function distNeedsBuild(distClient: string, distHost: string): boolean {
  if (!existsSync(distClient) || !existsSync(distHost)) return true
  const built = statSync(distClient).mtimeMs
  for (const name of ["host.ts", "host-client.ts", "host-protocol.ts"]) {
    const source = path.join(repoRoot, "src", "workers", name)
    if (!existsSync(source)) return true
    if (statSync(source).mtimeMs > built) return true
  }
  return false
}

function stopGroup(pid: number): void {
  if (!isProcessAlive(pid)) return
  try {
    process.kill(-pid, "SIGKILL")
    return
  } catch {

  }
  try {
    process.kill(pid, "SIGKILL")
  } catch {

  }
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

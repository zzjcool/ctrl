import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { USAGE, UsageError, parseArgs } from "../../src/cli/index.ts"
import { runCompactionCommand } from "../../src/cli/compaction.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { agentLockPath } from "../../src/server/agent-lock.ts"
import { ensureAgent, agentHome } from "../../src/server/agents.ts"
import { COMPACTION_PATH } from "../../src/server/compaction-routes.ts"
import { startStub } from "../support/cli-stub.ts"
import type { StubHandler, StubServer } from "../support/cli-stub.ts"
import { startFakeLlm } from "../support/fake-llm.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []
const stubs: StubServer[] = []

after(async () => {
  for (const stub of stubs.splice(0)) await stub.close()
  for (const dir of dirs) await rmTree(dir)
})

async function stubServer(handler: StubHandler): Promise<StubServer> {
  const started = await startStub(handler)
  stubs.push(started)
  return started
}

async function fixture(): Promise<{ root: string; home: string; url: string; push: (content: string) => void; close: () => Promise<void> }> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-cli-compaction-"))
  dirs.push(root)
  const home = agentHome(root, "cli")
  ensureAgent({ root, name: "cli", cwd: root, model: "fake-model" })
  const fake = await startFakeLlm()
  const db = openMemoryDb(memoryDbPath(home))
  try {
    addMemory(db, { text: "deploy runs npm run deploy from /srv/app on port 8080" })
    addMemory(db, { text: "the cache TTL is 300 seconds in src/cache/ttl.ts" })
  } finally {
    db.close()
  }
  return { root, home, url: fake.url, push: (content) => fake.push({ content }), close: () => fake.close() }
}

function cliEnv(url: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PI_DURABLE_API_KEY: "test-key",
    PI_DURABLE_BASE_URL: url,
    PI_DURABLE_MODEL: "fake-model",
  }
}

async function rejectingLlm(status: number, message: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((_request, response) => {
    response.writeHead(status, { "content-type": "application/json" })
    response.end(JSON.stringify({ error: { message } }))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const address = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

function recorder(): { out: string[]; err: string[]; outFn: (line: string) => void; errFn: (line: string) => void } {
  const out: string[] = []
  const err: string[] = []
  return { out, err, outFn: (line) => out.push(line), errFn: (line) => err.push(line) }
}

test("ctrl compaction parses as its own command with --force and --json", () => {
  assert.equal(parseArgs(["compaction"]).mode, "compaction")
  assert.equal(parseArgs(["compaction"]).force, false)
  assert.equal(parseArgs(["compaction", "--force"]).force, true)
  assert.equal(parseArgs(["compaction", "--json"]).json, true)
  assert.equal(parseArgs([]).mode, "serve")
})

test("--force belongs to ctrl compaction and the help lists the command", () => {
  assert.throws(
    () => parseArgs(["serve", "--force"]),
    (error: unknown) => error instanceof UsageError && /--force is only for ctrl compaction/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["compaction", "extra"]),
    (error: unknown) => error instanceof UsageError && /unexpected argument/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["compact"]),
    (error: unknown) => error instanceof UsageError && /unknown command: compact/u.test(error.message),
  )
  assert.match(USAGE, /ctrl compaction \[--force\] \[--json\]/u)
  assert.match(USAGE, /Compaction command:/u)
})

test("ctrl compaction runs the pass in this process and prints its summary", async () => {
  const fixtureUnderTest = await fixture()
  try {
    fixtureUnderTest.push("nothing worth changing")
    const lines = recorder()
    const exit = await runCompactionCommand({
      root: fixtureUnderTest.root,
      agent: "cli",
      force: true,
      json: false,
      env: cliEnv(fixtureUnderTest.url),
      out: lines.outFn,
      err: lines.errFn,
    })
    assert.equal(exit, 0, lines.err.join("\n"))
    assert.match(lines.out.join("\n"), /compaction run-\S+ stopped: no-progress/u)
    assert.match(lines.out.join("\n"), /batch 2 raw, 2 left unprocessed, 1 round\(s\)/u)

    const db = openMemoryDb(memoryDbPath(fixtureUnderTest.home))
    try {
      const runs = db.prepare("SELECT id, stopped FROM compaction_runs").all() as Array<Record<string, unknown>>
      assert.equal(runs.length, 1)
      assert.equal(runs[0]?.stopped, "no-progress")
      const usage = db.prepare("SELECT kind, prompt_tokens FROM usage WHERE kind = 'compaction'").all() as Array<Record<string, unknown>>
      assert.equal(usage.length, 1, "the pass records its own usage row")
      assert.equal(Number(usage[0]?.prompt_tokens), 1)
      assert.equal(db.prepare("SELECT count(*) AS n FROM meta WHERE key = 'compaction_claim'").get()?.n, 0)
    } finally {
      db.close()
    }
  } finally {
    await fixtureUnderTest.close()
  }
})

test("ctrl compaction --json prints the run summary as JSON", async () => {
  const fixtureUnderTest = await fixture()
  try {
    fixtureUnderTest.push("nothing worth changing")
    const lines = recorder()
    const exit = await runCompactionCommand({
      root: fixtureUnderTest.root,
      agent: "cli",
      force: true,
      json: true,
      env: cliEnv(fixtureUnderTest.url),
      out: lines.outFn,
      err: lines.errFn,
    })
    assert.equal(exit, 0, lines.err.join("\n"))
    const summary = JSON.parse(lines.out.join("\n")) as { runId: string; stopped: string; batch: string[]; pending: string[] }
    assert.match(summary.runId, /^run-/u)
    assert.equal(summary.stopped, "no-progress")
    assert.equal(summary.batch.length, 2)
    assert.equal(summary.pending.length, 2)
  } finally {
    await fixtureUnderTest.close()
  }
})

test("without --force an active agent is left alone, and the reason names force", async () => {
  const fixtureUnderTest = await fixture()
  try {
    const lines = recorder()
    const exit = await runCompactionCommand({
      root: fixtureUnderTest.root,
      agent: "cli",
      force: false,
      json: false,
      env: cliEnv(fixtureUnderTest.url),
      out: lines.outFn,
      err: lines.errFn,
    })
    assert.equal(exit, 1)
    assert.match(lines.err.join("\n"), /compaction did not run: .*force runs it now/u)
    assert.equal(lines.out.length, 0)
    const db = openMemoryDb(memoryDbPath(fixtureUnderTest.home))
    try {
      assert.equal(Number(db.prepare("SELECT count(*) AS n FROM compaction_runs").get()?.n), 0)
    } finally {
      db.close()
    }
  } finally {
    await fixtureUnderTest.close()
  }
})

test("an unknown agent is refused before anything is opened", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-cli-compaction-"))
  dirs.push(root)
  const lines = recorder()
  const exit = await runCompactionCommand({
    root,
    agent: "ghost",
    force: true,
    json: false,
    env: cliEnv("http://127.0.0.1:1/v1"),
    out: lines.outFn,
    err: lines.errFn,
  })
  assert.equal(exit, 1)
  assert.match(lines.err.join("\n"), /no agent ghost in /u)
})

test("a claim another process holds refuses the CLI run with a readable reason", async () => {
  const fixtureUnderTest = await fixture()
  try {
    const held = openMemoryDb(memoryDbPath(fixtureUnderTest.home))
    try {
      held
        .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('compaction_claim', ?)")
        .run(JSON.stringify({ token: "claim-elsewhere", pid: 777, startedAt: new Date().toISOString() }))
    } finally {
      held.close()
    }
    const lines = recorder()
    const exit = await runCompactionCommand({
      root: fixtureUnderTest.root,
      agent: "cli",
      force: true,
      json: false,
      env: cliEnv(fixtureUnderTest.url),
      out: lines.outFn,
      err: lines.errFn,
    })
    assert.equal(exit, 1)
    assert.match(lines.err.join("\n"), /compaction did not run: another compaction is running: pid 777/u)
    assert.equal(lines.out.length, 0)
  } finally {
    await fixtureUnderTest.close()
  }
})

test("a run that the model breaks ends non-zero with a readable reason and no retry storm", async () => {
  const fixtureUnderTest = await fixture()
  const rejecting = await rejectingLlm(400, "the model went away")
  try {
    const lines = recorder()
    const startedAt = Date.now()
    const exit = await runCompactionCommand({
      root: fixtureUnderTest.root,
      agent: "cli",
      force: true,
      json: false,
      env: { ...cliEnv(fixtureUnderTest.url), PI_DURABLE_BASE_URL: rejecting.url },
      out: lines.outFn,
      err: lines.errFn,
    })
    assert.equal(exit, 1)
    assert.match(lines.err.join("\n"), /the model went away/u)
    assert.match(lines.out.join("\n"), /stopped: failed/u)
    assert.ok(Date.now() - startedAt < 3_000, "a status the client will not retry ends the run at once")
  } finally {
    await rejecting.close()
    await fixtureUnderTest.close()
  }
})

test("ctrl compaction --json still prints the failed summary as JSON", async () => {
  const fixtureUnderTest = await fixture()
  const rejecting = await rejectingLlm(400, "the model went away")
  try {
    const lines = recorder()
    const exit = await runCompactionCommand({
      root: fixtureUnderTest.root,
      agent: "cli",
      force: true,
      json: true,
      env: { ...cliEnv(fixtureUnderTest.url), PI_DURABLE_BASE_URL: rejecting.url },
      out: lines.outFn,
      err: lines.errFn,
    })
    assert.equal(exit, 1)
    const summary = JSON.parse(lines.out.join("\n")) as { runId: string; stopped: string; error?: string }
    assert.match(summary.runId, /^run-/u)
    assert.equal(summary.stopped, "failed")
    assert.match(String(summary.error), /the model went away/u)
  } finally {
    await rejecting.close()
    await fixtureUnderTest.close()
  }
})

test("a compaction model that cannot be built fails before any run row is written", async () => {
  const fixtureUnderTest = await fixture()
  const savedHome = process.env.HOME
  const savedKey = process.env.PI_DURABLE_API_KEY
  try {
    process.env.HOME = fixtureUnderTest.root
    delete process.env.PI_DURABLE_API_KEY
    const lines = recorder()
    const exit = await runCompactionCommand({
      root: fixtureUnderTest.root,
      agent: "cli",
      force: true,
      json: false,
      env: { ...cliEnv(fixtureUnderTest.url), PI_DURABLE_API_KEY: "" },
      out: lines.outFn,
      err: lines.errFn,
    })
    assert.equal(exit, 1)
    assert.match(lines.err.join("\n"), /Missing API key/u)
    assert.equal(lines.out.length, 0)
    const db = openMemoryDb(memoryDbPath(fixtureUnderTest.home))
    try {
      assert.equal(Number(db.prepare("SELECT count(*) AS n FROM compaction_runs").get()?.n), 0)
      assert.equal(Number(db.prepare("SELECT count(*) AS n FROM meta WHERE key = 'compaction_claim'").get()?.n), 0)
    } finally {
      db.close()
    }
  } finally {
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    if (savedKey === undefined) delete process.env.PI_DURABLE_API_KEY
    else process.env.PI_DURABLE_API_KEY = savedKey
    await fixtureUnderTest.close()
  }
})

const SERVER_SUMMARY = {
  runId: "run-server",
  stopped: "no-progress",
  pendingAtStart: 2,
  pending: [],
  rounds: 1,
  opsAccepted: 0,
  opsRejected: 0,
  hallucinated: 0,
  digested: 0,
  charsIn: 10,
  charsOut: 4,
  tokensIn: 1,
  tokensOut: 0,
  rejected: [],
  status: { running: false },
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""])
  assert.equal(child.status, 0)
  return child.pid as number
}

function lockFile(pid: number, owner: string): string {
  return `${JSON.stringify({ pid, startedAt: "2026-01-01T00:00:00.000Z", owner })}\n`
}

async function servedHome(): Promise<{ root: string; home: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-cli-compaction-served-"))
  dirs.push(root)
  const home = agentHome(root, "cli")
  ensureAgent({ root, name: "cli", cwd: root, model: "fake-model" })
  await writeFile(agentLockPath(home), lockFile(process.pid, "server"))
  return { root, home }
}

function servedEnv(stub: StubServer): NodeJS.ProcessEnv {
  return { CTRL_HOST: stub.host, CTRL_PORT: String(stub.port), CTRL_TOKEN: "" }
}

test("with a live server on the home, ctrl compaction asks the server instead of writing the directory", async () => {
  const served = await servedHome()
  const stub = await stubServer((request) =>
    request.path === COMPACTION_PATH ? { status: 200, body: SERVER_SUMMARY } : undefined,
  )
  const lines = recorder()
  const exit = await runCompactionCommand({
    root: served.root,
    agent: "cli",
    force: true,
    json: false,
    env: servedEnv(stub),
    token: null,
    out: lines.outFn,
    err: lines.errFn,
  })
  assert.equal(exit, 0, lines.err.join("\n"))
  assert.equal(stub.requests.length, 1, "one request, no second opinion")
  const [recorded] = stub.requests
  assert.equal(recorded?.method, "POST")
  assert.equal(recorded?.path, COMPACTION_PATH)
  assert.deepEqual(JSON.parse(recorded?.body ?? ""), { force: true })
  assert.match(lines.out.join("\n"), /compaction run-server stopped: no-progress/u)
  assert.match(lines.out.join("\n"), /batch 2 raw, 0 left unprocessed, 1 round\(s\)/u)
  assert.equal(existsSync(memoryDbPath(served.home)), false, "the pass ran on the server, not in this process")
})

test("the server path prints its summary as JSON too and passes --force off when it is absent", async () => {
  const served = await servedHome()
  const stub = await stubServer(() => ({ status: 200, body: SERVER_SUMMARY }))
  const lines = recorder()
  const exit = await runCompactionCommand({
    root: served.root,
    agent: "cli",
    force: false,
    json: true,
    env: servedEnv(stub),
    token: null,
    out: lines.outFn,
    err: lines.errFn,
  })
  assert.equal(exit, 0, lines.err.join("\n"))
  assert.deepEqual(JSON.parse(stub.requests[0]?.body ?? ""), { force: false })
  const summary = JSON.parse(lines.out.join("\n")) as { runId: string; stopped: string; status: unknown }
  assert.equal(summary.runId, "run-server")
  assert.equal(summary.stopped, "no-progress")
  assert.deepEqual(summary.status, { running: false })
})

test("a server that refuses the pass prints its error body and says what forcing it here would cost", async () => {
  const served = await servedHome()
  const stub = await stubServer(() => ({ status: 409, body: { error: "a compaction run is already in flight" } }))
  const lines = recorder()
  const exit = await runCompactionCommand({
    root: served.root,
    agent: "cli",
    force: true,
    json: false,
    env: servedEnv(stub),
    token: null,
    out: lines.outFn,
    err: lines.errFn,
  })
  assert.equal(exit, 1)
  assert.equal(lines.out.length, 0)
  const stderr = lines.err.join("\n")
  assert.match(stderr, /compaction on the server failed: POST \/api\/compaction failed with 409: a compaction run is already in flight/u)
  assert.match(stderr, /the server answered \{"error":"a compaction run is already in flight"\}/u)
  assert.match(stderr, /belongs to the running server — a pass forced outside it would write the same directory/u)
  assert.equal(existsSync(memoryDbPath(served.home)), false)
})

test("a failed pass on the server still prints its summary under --json before it explains itself", async () => {
  const served = await servedHome()
  const failed = { ...SERVER_SUMMARY, stopped: "failed", error: "the model went away" }
  const stub = await stubServer(() => ({
    status: 502,
    body: { error: "compaction failed: the model went away", summary: failed, status: { running: false } },
  }))
  const lines = recorder()
  const exit = await runCompactionCommand({
    root: served.root,
    agent: "cli",
    force: true,
    json: true,
    env: servedEnv(stub),
    token: null,
    out: lines.outFn,
    err: lines.errFn,
  })
  assert.equal(exit, 1)
  const summary = JSON.parse(lines.out.join("\n")) as { stopped: string; error: string }
  assert.equal(summary.stopped, "failed")
  assert.equal(summary.error, "the model went away")
  assert.match(lines.err.join("\n"), /compaction on the server failed: POST \/api\/compaction failed with 502/u)
})

test("a server that is gone no longer blocks the home: a stale lock lets the pass run here", async () => {
  const fixtureUnderTest = await fixture()
  try {
    await writeFile(agentLockPath(fixtureUnderTest.home), lockFile(deadPid(), "server"))
    fixtureUnderTest.push("nothing worth changing")
    const lines = recorder()
    const exit = await runCompactionCommand({
      root: fixtureUnderTest.root,
      agent: "cli",
      force: true,
      json: false,
      env: cliEnv(fixtureUnderTest.url),
      out: lines.outFn,
      err: lines.errFn,
    })
    assert.equal(exit, 0, lines.err.join("\n"))
    assert.match(lines.out.join("\n"), /compaction run-\S+ stopped: no-progress/u)
    const db = openMemoryDb(memoryDbPath(fixtureUnderTest.home))
    try {
      assert.equal(Number(db.prepare("SELECT count(*) AS n FROM compaction_runs").get()?.n), 1)
    } finally {
      db.close()
    }
    assert.equal(existsSync(agentLockPath(fixtureUnderTest.home)), false, "the compaction lock is gone once the pass ends")
  } finally {
    await fixtureUnderTest.close()
  }
})

test("a compaction already running elsewhere makes the next one wait its turn with an error, not a hole", async () => {
  const served = await servedHome()
  await writeFile(agentLockPath(served.home), lockFile(process.ppid, "compaction"))
  const lines = recorder()
  const exit = await runCompactionCommand({
    root: served.root,
    agent: "cli",
    force: true,
    json: false,
    env: cliEnv("http://127.0.0.1:1/v1"),
    out: lines.outFn,
    err: lines.errFn,
  })
  assert.equal(exit, 1)
  assert.equal(lines.out.length, 0)
  assert.match(lines.err.join("\n"), /compaction did not run: another writer holds .*compaction \(pid \d+, started/u)
  assert.equal(existsSync(memoryDbPath(served.home)), false, "the refused run never opened the database")
})

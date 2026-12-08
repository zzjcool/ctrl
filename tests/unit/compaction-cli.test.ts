import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { USAGE, UsageError, parseArgs } from "../../src/cli/index.ts"
import { runCompactionCommand } from "../../src/cli/compaction.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { ensureAgent, agentHome } from "../../src/server/agents.ts"
import { startFakeLlm } from "../support/fake-llm.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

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

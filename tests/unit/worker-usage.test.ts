import assert from "node:assert/strict"
import { appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { jobPaths } from "../../src/jobs/store.ts"
import {
  WORKER_USAGE_KIND,
  collectJobUsage,
  parseWorkerUsage,
  readUsageSegment,
  recordWorkerUsage,
  usageEventOf,
} from "../../src/jobs/usage.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { recordUsage, usageSummary, usageSummaryByKind } from "../../src/memory/usage.ts"
import { rmTree } from "../support/scratch.ts"

const scratch: string[] = []
const dbs: DatabaseSync[] = []

after(async () => {
  for (const db of dbs.splice(0)) {
    try {
      db.close()
    } catch {

    }
  }
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

async function makeHome(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-worker-usage-"))
  scratch.push(dir)
  return dir
}

async function makeDb(home: string): Promise<DatabaseSync> {
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

function message(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    role: "assistant",
    model: "deepseek-v4.1-flash",
    usage: { input: 100, output: 20, cacheRead: 40, cacheWrite: 0, totalTokens: 160 },
    ...overrides,
  }
}

function line(event: Record<string, unknown>): string {
  return JSON.stringify(event)
}

test("one assistant response is counted once even though turn_end repeats its usage", () => {
  const body = message()
  const text = [
    line({ type: "session", id: "s" }),
    line({ type: "message_start", message: body }),
    line({ type: "message_end", message: body }),
    line({ type: "turn_end", message: body, toolResults: [] }),
    "not json at all",
    '{"type":"message_end","message":',
    line({ type: "message_end", message: message({ usage: { input: 0, output: 0, cacheRead: 0 } }) }),
    line({ type: "message_end", message: { role: "toolResult", usage: { input: 5, output: 1 } } }),
    line({ type: "agent_end", messages: [] }),
  ].join("\n")
  assert.deepEqual(parseWorkerUsage(text), {
    calls: 1,
    promptTokens: 140,
    completionTokens: 20,
    cachedTokens: 40,
    model: "deepseek-v4.1-flash",
  })
  assert.equal(usageEventOf(line({ type: "turn_end", message: body })), undefined)
  assert.deepEqual(usageEventOf(line({ type: "message_end", message: body })), {
    calls: 1,
    promptTokens: 140,
    completionTokens: 20,
    cachedTokens: 40,
    model: "deepseek-v4.1-flash",
  })
})

test("two turns add up, and a turn_end without a message_end still counts once", () => {
  const first = message({ usage: { input: 10, output: 2, cacheRead: 1 } })
  const second = message({ usage: { input: 30, output: 4, cacheRead: 0 }, responseModel: "response-model" })
  const both = [
    line({ type: "turn_start" }),
    line({ type: "message_end", message: first }),
    line({ type: "turn_end", message: first }),
    line({ type: "turn_start" }),
    line({ type: "message_end", message: second }),
    line({ type: "turn_end", message: second }),
  ].join("\n")
  assert.deepEqual(parseWorkerUsage(both), {
    calls: 2,
    promptTokens: 41,
    completionTokens: 6,
    cachedTokens: 1,
    model: "response-model",
  })

  const onlyTurnEnd = [
    line({ type: "turn_start" }),
    line({ type: "turn_end", message: message({ usage: { input: 7, output: 1, cacheRead: 0 } }) }),
  ].join("\n")
  assert.deepEqual(parseWorkerUsage(onlyTurnEnd), {
    calls: 1,
    promptTokens: 7,
    completionTokens: 1,
    cachedTokens: 0,
    model: "deepseek-v4.1-flash",
  })
})

test("a cached prefix is part of the prompt, never an extra on top of it", () => {
  const one = line({
    type: "message_end",
    message: message({ usage: { input: 100, output: 20, cacheRead: 40, cacheWrite: 0 } }),
  })
  assert.deepEqual(parseWorkerUsage(one), {
    calls: 1,
    promptTokens: 140,
    completionTokens: 20,
    cachedTokens: 40,
    model: "deepseek-v4.1-flash",
  })
})

test("many message_end events in one job never report more cached tokens than prompt tokens", () => {
  const text = [
    message({ usage: { input: 14442, output: 167, cacheRead: 6144, cacheWrite: 0 } }),
    message({ usage: { input: 1027, output: 181, cacheRead: 20480, cacheWrite: 0 } }),
    message({ usage: { input: 652, output: 69, cacheRead: 21632, cacheWrite: 0 } }),
  ]
    .map((each) => line({ type: "message_end", message: each }))
    .join("\n")
  const usage = parseWorkerUsage(text)
  assert.equal(usage?.calls, 3)
  assert.equal(usage?.cachedTokens, 48256)
  assert.equal(usage?.promptTokens, 48256 + 16121, "the cached prefix and the uncached remainder are both prompt tokens")
  assert.ok((usage?.cachedTokens ?? 0) <= (usage?.promptTokens ?? 0), "a cached token is a prompt token that was cached")
  const hitRate = (usage?.cachedTokens ?? 0) / (usage?.promptTokens ?? 1)
  assert.ok(hitRate <= 1, `the cache hit rate is a share of the prompt, not a multiple of it: ${hitRate}`)
})

test("tokens written to the cache are prompt tokens too", () => {
  const one = line({
    type: "message_end",
    message: message({ usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 5 } }),
  })
  assert.deepEqual(parseWorkerUsage(one), {
    calls: 1,
    promptTokens: 15,
    completionTokens: 1,
    cachedTokens: 0,
    model: "deepseek-v4.1-flash",
  })
})

test("a fully cached response without output still counts as prompt tokens", () => {
  const one = line({
    type: "message_end",
    message: message({ usage: { input: 0, output: 0, cacheRead: 1234, cacheWrite: 0 } }),
  })
  assert.deepEqual(parseWorkerUsage(one), {
    calls: 1,
    promptTokens: 1234,
    completionTokens: 0,
    cachedTokens: 1234,
    model: "deepseek-v4.1-flash",
  })
})

test("a continuation only parses the new byte range of its own log", async () => {
  const home = await makeHome()
  const id = "20260303T000000Z-offset"
  const paths = jobPaths(home, id)
  await mkdir(paths.dir, { recursive: true })
  const first = `${line({ type: "message_end", message: message({ usage: { input: 10, output: 1, cacheRead: 0 } }) })}\n`
  await writeFile(paths.logPath, first)

  const head = readUsageSegment(paths.logPath, 0)
  assert.deepEqual(head.usage, { calls: 1, promptTokens: 10, completionTokens: 1, cachedTokens: 0, model: "deepseek-v4.1-flash" })
  assert.equal(head.from, Buffer.byteLength(first, "utf8"))

  await appendFile(paths.logPath, line({ type: "message_end", message: message({ usage: { input: 4, output: 2, cacheRead: 1 } }) }))
  const partial = readUsageSegment(paths.logPath, head.from)
  assert.equal(partial.usage, undefined, "an unfinished line is never counted")
  assert.equal(partial.from, head.from)

  await appendFile(paths.logPath, "\n")
  const tail = collectJobUsage(home, id, head.from)
  assert.deepEqual(tail.usage, { calls: 1, promptTokens: 5, completionTokens: 2, cachedTokens: 1, model: "deepseek-v4.1-flash" })
  assert.ok(tail.from > head.from)
})

test("worker usage lands in the usage table once per job and kind", async () => {
  const home = await makeHome()
  const db = await makeDb(home)
  const usage = { calls: 1, promptTokens: 100, completionTokens: 20, cachedTokens: 40, model: "m" }
  recordWorkerUsage(db, "20260303T000000Z-usage1", usage)
  recordWorkerUsage(db, "20260303T000000Z-usage1", usage)
  recordUsage(db, { kind: "turn", promptTokens: 5, completionTokens: 1 })
  recordUsage(db, { kind: "turn", jobId: "20260303T000000Z-usage1", promptTokens: 5, completionTokens: 1 })

  const rows = db
    .prepare("SELECT kind, job_id, prompt_tokens, completion_tokens, cached_tokens, model FROM usage ORDER BY kind")
    .all() as Array<Record<string, unknown>>
  assert.equal(rows.length, 3)
  const worker = rows.filter((row) => row.kind === WORKER_USAGE_KIND)
  assert.equal(worker.length, 1, "the same job is never billed twice")
  assert.equal(worker[0]?.job_id, "20260303T000000Z-usage1")
  assert.equal(worker[0]?.prompt_tokens, 100)
  assert.equal(worker[0]?.completion_tokens, 20)
  assert.equal(worker[0]?.cached_tokens, 40)
  assert.equal(worker[0]?.model, "m")
  assert.equal(WORKER_USAGE_KIND, "worker")
})

test("an older usage table gains job_id without losing its rows", async () => {
  const home = await makeHome()
  const file = memoryDbPath(home)
  mkdirSync(path.dirname(file), { recursive: true })
  const legacy = new DatabaseSync(file)
  legacy.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
  legacy.exec(
    "CREATE TABLE usage (id TEXT PRIMARY KEY, ts TEXT NOT NULL, kind TEXT NOT NULL, model TEXT, " +
      "prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0, " +
      "ms INTEGER NOT NULL DEFAULT 0, ok INTEGER NOT NULL DEFAULT 1)",
  )
  legacy
    .prepare("INSERT INTO usage(id, ts, kind, model, prompt_tokens, completion_tokens, ms, ok) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run("old-1", new Date().toISOString(), "turn", "m", 7, 1, 3, 1)
  legacy.close()

  const db = openMemoryDb(file)
  dbs.push(db)
  const columns = (db.prepare("PRAGMA table_info(usage)").all() as Array<Record<string, unknown>>).map((row) => row.name)
  assert.ok(columns.includes("job_id"))
  assert.ok(columns.includes("cached_tokens"))
  assert.ok(columns.includes("trigger_id"))
  const kept = db.prepare("SELECT prompt_tokens FROM usage WHERE id = 'old-1'").get() as Record<string, unknown>
  assert.equal(kept.prompt_tokens, 7)

  recordWorkerUsage(db, "20260303T000000Z-legacy", { calls: 1, promptTokens: 4, completionTokens: 2, cachedTokens: 0 })
  const worker = db.prepare("SELECT job_id FROM usage WHERE kind = 'worker'").get() as Record<string, unknown>
  assert.equal(worker.job_id, "20260303T000000Z-legacy")
})

test("worker usage carries a duration when one is given and defaults to zero", async () => {
  const home = await makeHome()
  const db = await makeDb(home)
  recordWorkerUsage(
    db,
    "20260303T000000Z-ms1",
    { calls: 1, promptTokens: 60, completionTokens: 9, cachedTokens: 12, model: "m" },
    4321,
  )
  recordWorkerUsage(db, "20260303T000000Z-ms2", { calls: 1, promptTokens: 8, completionTokens: 2, cachedTokens: 0 })
  const rows = db
    .prepare("SELECT job_id, prompt_tokens, completion_tokens, cached_tokens, ms FROM usage WHERE kind = 'worker' ORDER BY job_id")
    .all()
    .map((row) => ({ ...(row as Record<string, unknown>) }))
  assert.deepEqual(rows, [
    { job_id: "20260303T000000Z-ms1", prompt_tokens: 60, completion_tokens: 9, cached_tokens: 12, ms: 4321 },
    { job_id: "20260303T000000Z-ms2", prompt_tokens: 8, completion_tokens: 2, cached_tokens: 0, ms: 0 },
  ])
})

test("byKind splits the usage without changing the default summary shape", async () => {
  const home = await makeHome()
  const db = await makeDb(home)
  recordUsage(db, { kind: "turn", promptTokens: 10, completionTokens: 2 })
  recordUsage(db, { kind: "worker", jobId: "20260303T000000Z-bykind", promptTokens: 50, completionTokens: 5 })
  recordWorkerUsage(db, "20260303T000000Z-bykind2", { calls: 1, promptTokens: 20, completionTokens: 1, cachedTokens: 0 })

  const plain = usageSummary(db, { days: 3 })
  assert.deepEqual(Object.keys(plain).sort(), ["days", "today", "total"])
  assert.equal(plain.total.calls, 3)

  const split = usageSummaryByKind(db, { days: 3 })
  assert.deepEqual(Object.keys(split).sort(), ["byKind", "days", "today", "total"])
  assert.deepEqual(Object.keys(split.byKind).sort(), ["turn", "worker"])
  assert.equal(split.byKind.turn?.promptTokens, 10)
  assert.equal(split.byKind.worker?.promptTokens, 70)
  assert.equal(split.byKind.worker?.calls, 2)
})

test("worker usage resolves the focus trigger id through jobs and tolerates old tables", async () => {
  const home = await makeHome()
  const db = await makeDb(home)
  const focusId = "foc-trigger-worker"
  db.prepare(
    "INSERT INTO focus(id, title, text, state, updated_at, source, trigger_id, trigger_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(focusId, "triggered", "goal", "open", new Date().toISOString(), "focus_actor", "trg-worker", "worker trigger")
  db.prepare("INSERT INTO jobs(id, state, task, focus_id, updated_at) VALUES (?, ?, ?, ?, ?)").run(
    "20260303T000000Z-trigger1",
    "exited",
    "task",
    focusId,
    new Date().toISOString(),
  )
  recordWorkerUsage(db, "20260303T000000Z-trigger1", { calls: 1, promptTokens: 10, completionTokens: 2, cachedTokens: 0 })
  const row = db
    .prepare("SELECT trigger_id FROM usage WHERE job_id = ? AND kind = 'worker'")
    .get("20260303T000000Z-trigger1") as Record<string, unknown>
  assert.equal(row.trigger_id, "trg-worker")

  recordWorkerUsage(db, "20260303T000000Z-override", { calls: 1, promptTokens: 3, completionTokens: 1, cachedTokens: 0 }, 0, "trg-explicit")
  const explicitRow = db
    .prepare("SELECT trigger_id FROM usage WHERE job_id = ? AND kind = 'worker'")
    .get("20260303T000000Z-override") as Record<string, unknown>
  assert.equal(explicitRow.trigger_id, "trg-explicit")

  const legacyHome = await makeHome()
  const file = memoryDbPath(legacyHome)
  mkdirSync(path.dirname(file), { recursive: true })
  const legacy = new DatabaseSync(file)
  legacy.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY, state TEXT NOT NULL, task TEXT NOT NULL DEFAULT '', focus_id TEXT, updated_at TEXT NOT NULL)")
  legacy.exec("CREATE TABLE focus (id TEXT PRIMARY KEY, text TEXT, state TEXT, updated_at TEXT, source TEXT, trigger_id TEXT)")
  legacy.exec(
    "CREATE TABLE usage (id TEXT PRIMARY KEY, ts TEXT NOT NULL, kind TEXT NOT NULL, model TEXT, " +
      "prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0, " +
      "ms INTEGER NOT NULL DEFAULT 0, ok INTEGER NOT NULL DEFAULT 1)",
  )
  legacy.prepare("INSERT INTO focus(id, text, state, updated_at, source, trigger_id) VALUES (?, ?, ?, ?, ?, ?)").run(
    "foc-legacy",
    "legacy",
    "open",
    new Date().toISOString(),
    "focus_actor",
    "trg-legacy",
  )
  legacy.prepare("INSERT INTO jobs(id, state, task, focus_id, updated_at) VALUES (?, ?, ?, ?, ?)").run(
    "legacy-job",
    "exited",
    "task",
    "foc-legacy",
    new Date().toISOString(),
  )
  legacy.close()
  const legacyDb = new DatabaseSync(file)
  dbs.push(legacyDb)
  recordWorkerUsage(legacyDb, "legacy-job", { calls: 1, promptTokens: 2, completionTokens: 1, cachedTokens: 0 })
  const legacyRow = legacyDb.prepare("SELECT kind, prompt_tokens FROM usage WHERE kind = 'worker'").get() as Record<string, unknown>
  assert.equal(legacyRow.prompt_tokens, 2)
})

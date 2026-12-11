import assert from "node:assert/strict"
import { mkdir, mkdtemp, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import {
  INDEX_BODY_LIMIT,
  chunkRowid,
  createMemoryIndex,
  eventChunks,
  ftsTerms,
  quoteFtsTerm,
  rowidSeq,
} from "../../src/memory/index.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

async function agent(): Promise<{ home: string; eventsFile: string }> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-fts-"))
  dirs.push(home)
  return { home, eventsFile: path.join(home, "sessions", "main", "events.jsonl") }
}

function record(seq: number, type: string, data: Record<string, unknown>): string {
  return JSON.stringify({ id: `evt-${seq}`, seq, ts: `2026-11-20T08:00:${String(seq % 60).padStart(2, "0")}.000Z`, type, data })
}

async function writeLog(file: string, lines: string[]): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, lines.map((line) => `${line}\n`).join(""), "utf8")
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test("a multi-word query is AND first and only falls back to OR when the page is short", async () => {
  const { home, eventsFile } = await agent()
  await writeLog(eventsFile, [
    record(0, "user_message", { text: "alpha beta both" }),
    record(1, "user_message", { text: "alpha only" }),
    record(2, "user_message", { text: "beta only" }),
  ])
  const index = createMemoryIndex({ agentHome: home, eventsFile, warn: () => {} })
  try {
    index.importEvents()
    const conjunctive = index.search("alpha beta", { limit: 1 })
    assert.deepEqual(conjunctive.map((hit) => hit.seq), [0], "a one-row page is answered by the AND pass alone")
    const broad = index.search("alpha beta", { limit: 10 })
    assert.equal(broad.length, 3, "a short AND page falls back to the OR pass")
    assert.equal(broad[0]?.seq, 0, "the row that covers both terms still ranks first")
    assert.ok((broad[0]?.score ?? 0) < (broad[1]?.score ?? 0), "bm25 orders the fallback page")
  } finally {
    index.close()
  }
})

test("FTS5 syntax inside a term is quoted, never executed", async () => {
  const { home, eventsFile } = await agent()
  await writeLog(eventsFile, [record(0, "user_message", { text: "alpha beta gamma" }), record(1, "user_message", { text: "delta" })])
  const index = createMemoryIndex({ agentHome: home, eventsFile, warn: () => {} })
  try {
    index.importEvents()
    for (const query of ['alpha" OR "beta', "alpha NEAR beta", '"""', "alpha*", "^alpha"]) {
      const hits = index.search(query)
      assert.ok(Array.isArray(hits), `${query} is answered, not thrown`)
    }
    assert.deepEqual(ftsTerms('alpha" OR "beta'), ["alpha", "OR", "beta"], "quotes split terms instead of passing through")
    assert.equal(quoteFtsTerm('a"b'), '"a""b"', "a double quote inside a term is escaped")
  } finally {
    index.close()
  }
})

test("a body over INDEX_BODY_LIMIT is split into windows and a tail hit still finds the event", async () => {
  const { home, eventsFile } = await agent()
  const body = `${"x".repeat(1_995)} tickle ${"y".repeat(1_000)}`
  assert.ok(Array.from(body).length > INDEX_BODY_LIMIT)
  await writeLog(eventsFile, [record(0, "tool_result", { output: body }), record(1, "user_message", { text: "short" })])
  const index = createMemoryIndex({ agentHome: home, eventsFile, warn: () => {} })
  try {
    index.importEvents()
    const chunks = eventChunks(body)
    assert.ok(chunks.length > 1, "a 3000-character body is more than one window")
    assert.ok(chunks.length > 1, "the body is cut into windows")
    assert.ok(chunks.slice(1).some((chunk) => chunk.includes("tickle")), "the overlap keeps a term that straddles the seam searchable")
    assert.ok(!chunks[0]?.includes("tickle"), "the first window ends inside the term")

    const hits = index.search("tickle")
    assert.deepEqual(hits.map((hit) => hit.seq), [0], "a hit in a later chunk is merged back to the event")
    assert.match(hits[0]?.body ?? "", /tickle/, "the snippet is cut from the chunk that matched")
    assert.ok(Array.from(hits[0]?.body ?? "").length <= 400)

    const db = openMemoryDb(memoryDbPath(home))
    try {
      const rows = db.prepare("SELECT count(*) AS n FROM event_chunks WHERE seq = 0").get()
      assert.ok(Number(rows?.n ?? 0) > 1, "the chunk table records every window")
      const fts = db.prepare("SELECT count(*) AS n FROM events_fts").get()
      assert.ok(Number(fts?.n ?? 0) > 1, "every window has its own fts row")
    } finally {
      db.close()
    }
  } finally {
    index.close()
  }
})

test("chunk rowids round-trip and stay below the next event's first window", () => {
  assert.deepEqual(rowidSeq(chunkRowid(0, 0)), { seq: 0, chunk: 0 })
  assert.deepEqual(rowidSeq(chunkRowid(7, 3)), { seq: 7, chunk: 3 })
  assert.ok(chunkRowid(7, 5) < chunkRowid(8, 0), "a paging filter on rowid keeps every window in order")
})

test("events that outlived their fts table are reindexed before the search reads them", async () => {
  const { home, eventsFile } = await agent()
  await writeLog(eventsFile, [record(0, "user_message", { text: "reindex me please" })])
  const first = createMemoryIndex({ agentHome: home, eventsFile, warn: () => {} })
  try {
    first.importEvents()
  } finally {
    first.close()
  }
  const db = openMemoryDb(memoryDbPath(home))
  try {
    db.exec("INSERT INTO events_fts(events_fts) VALUES ('delete-all')")
    db.exec("DELETE FROM event_chunks")
  } finally {
    db.close()
  }
  const second = createMemoryIndex({ agentHome: home, eventsFile, warn: () => {} })
  try {
    second.importEvents()
    assert.deepEqual(second.search("reindex").map((hit) => hit.seq), [0], "the empty index is rebuilt from the events table")
  } finally {
    second.close()
  }
})

test("a torn tail is retried on every import instead of short-circuiting on the file size", async () => {
  const { home, eventsFile } = await agent()
  await mkdir(path.dirname(eventsFile), { recursive: true })
  await writeFile(eventsFile, `${record(0, "user_message", { text: "whole line" })}\n{"id":"evt-1","seq":1,"ty`, "utf8")
  const index = createMemoryIndex({ agentHome: home, eventsFile, warn: () => {} })
  try {
    const first = index.importEvents()
    assert.equal(first?.skipped, 1, "the torn tail is counted as skipped")
    const second = index.importEvents()
    assert.notEqual(second, undefined, "a torn tail never makes the import look finished")
    assert.equal(second?.added, 0, "nothing new is written while the line is still torn")
    await writeFile(
      eventsFile,
      `${record(0, "user_message", { text: "whole line" })}\n${record(1, "user_message", { text: "completed tail" })}\n`,
      "utf8",
    )
    const third = index.importEvents()
    assert.equal(third?.added, 1, "the completed line is picked up")
    assert.deepEqual(index.search("completed").map((hit) => hit.seq), [1])
  } finally {
    index.close()
  }
})

test("a degraded index retries after the cooldown and recovers on its own", async () => {
  const { home, eventsFile } = await agent()
  await writeLog(eventsFile, [record(0, "user_message", { text: "recovery works" })])
  const blocker = path.join(home, "blocked")
  await writeFile(blocker, "x", "utf8")
  const warnings: string[] = []
  const index = createMemoryIndex({
    agentHome: home,
    eventsFile,
    dbPath: path.join(blocker, "memory.db"),
    warn: (message) => warnings.push(message),
  })
  try {
    assert.equal(index.available, false)
    await unlink(blocker)
    await sleep(350)
    assert.equal(index.available, true, "the cooldown expired and the database opened")
    const imported = index.importEvents()
    assert.equal(imported?.added, 1)
    assert.deepEqual(index.search("recovery").map((hit) => hit.seq), [0])
    assert.equal(warnings.length, 1, "the retry never repeats the warning")
  } finally {
    index.close()
  }
})

test("a multi-word query of short terms falls back to substring instead of returning empty", async () => {
  const { home, eventsFile } = await agent()
  await writeLog(eventsFile, [
    record(0, "user_message", { text: "缓存 已经 生效" }),
    record(1, "user_message", { text: "只有 缓存" }),
  ])
  const index = createMemoryIndex({ agentHome: home, eventsFile, warn: () => {} })
  try {
    index.importEvents()
    const hits = index.search("缓存 生效")
    assert.deepEqual(hits.map((hit) => hit.seq), [0])
  } finally {
    index.close()
  }
})

test("a closed degraded index stays closed instead of reopening after cooldown", async () => {
  const { home, eventsFile } = await agent()
  const blocker = path.join(home, "blocked-close")
  await writeFile(blocker, "x", "utf8")
  const index = createMemoryIndex({
    agentHome: home,
    eventsFile,
    dbPath: path.join(blocker, "memory.db"),
    warn: () => {},
  })
  assert.equal(index.available, false)
  index.close()
  await unlink(blocker)
  await sleep(350)
  assert.equal(index.available, false)
  assert.equal(index.handle(), undefined)
})

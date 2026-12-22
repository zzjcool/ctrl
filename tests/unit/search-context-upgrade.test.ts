import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { closeStore, createSession, resolvePaths, storeFile } from "../../src/engine/log.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { applyEventsArchive, searchWithArchives } from "../../src/memory/events-archive-store.ts"
import { createMemoryIndex, eventBody } from "../../src/memory/index.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

process.on("exit", () => {
  closeStore()
})

after(async () => {
  closeStore()
  for (const dir of dirs) await rmTree(dir)
})

async function agent(): Promise<{ home: string; eventsFile: string }> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-search-upgrade-"))
  dirs.push(home)
  return { home, eventsFile: path.join(home, "sessions", "main", "events.jsonl") }
}

function record(
  seq: number,
  ts: string,
  type: string,
  data: Record<string, unknown>,
): string {
  return JSON.stringify({ id: `evt-${seq}`, seq, ts, type, data })
}

async function writeLog(file: string, lines: string[]): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, lines.map((line) => `${line}\n`).join(""), "utf8")
}

const TIMES = [
  "2026-01-01T00:00:00.000Z",
  "2026-01-01T03:00:00.000Z",
  "2026-01-01T02:00:00.000Z",
  "2026-01-01T04:00:00.000Z",
  "2026-01-01T01:00:00.000Z",
]

function mixedLines(): string[] {
  return [
    record(0, TIMES[0]!, "user_message", { text: "shared token early" }),
    record(1, TIMES[1]!, "assistant_message", { text: "shared token reply", thinking: "ponder exclusively" }),
    record(2, TIMES[2]!, "tool_result", { callId: "c1", name: "bash", ok: true, output: "shared token tool" }),
    record(3, TIMES[3]!, "user_message", { text: "shared token latest" }),
    record(4, TIMES[4]!, "error", { message: "shared token error", fatal: false }),
  ]
}

test("index.search filters types, time, offset and sorts recent before truncating", async () => {
  const { home, eventsFile } = await agent()
  await writeLog(eventsFile, mixedLines())
  const index = createMemoryIndex({ agentHome: home, eventsFile, warn: () => {} })
  try {
    index.importEvents()
    assert.deepEqual(index.search("shared", { types: ["user"], sort: "recent" }).map((hit) => hit.seq), [3, 0])
    assert.deepEqual(index.search("shared", { types: ["assistant"] }).map((hit) => hit.seq), [1])
    assert.deepEqual(index.search("shared", { types: ["tool"] }).map((hit) => hit.seq), [2])
    assert.deepEqual(index.search("shared", { types: ["user_message"], sort: "recent" }).map((hit) => hit.seq), [3, 0])

    const since = Date.parse("2026-01-01T02:00:00.000Z")
    const until = Date.parse("2026-01-01T03:00:00.000Z")
    assert.deepEqual(
      index.search("shared", { since, until, sort: "recent" }).map((hit) => hit.seq),
      [1, 2],
      "since and until keep both boundary rows",
    )

    assert.deepEqual(
      index.search("shared", { sort: "recent", limit: 2, offset: 1 }).map((hit) => hit.seq),
      [1, 2],
      "offset skips after the recent ordering is known",
    )
    assert.deepEqual(
      index.search("shared", { types: ["user"], limit: 1, offset: 1, sort: "recent" }).map((hit) => hit.seq),
      [0],
    )

    const short = index.search("sh", { types: ["user"], sort: "recent", limit: 1, offset: 1 })
    assert.deepEqual(short.map((hit) => hit.seq), [0], "substring path applies the same filters and offset")

    const clipped = index.search("shared", { sort: "recent", limit: 1, snippetChars: 12 })
    assert.equal(clipped.length, 1)
    assert.ok(Array.from(clipped[0]?.body ?? "").length <= 12)
    assert.match(clipped[0]?.body ?? "", /shared/)

    const defaultHits = index.search("sh")
    assert.deepEqual(defaultHits.map((hit) => hit.seq), [4, 3, 2, 1, 0], "without new options substring stays newest first")
    const defaultFts = index.search("shared")
    assert.equal(defaultFts.length, 5)
    assert.equal(new Set(defaultFts.map((hit) => hit.seq)).size, 5)
  } finally {
    index.close()
  }
})

test("filtered FTS expands past the first scan window to find a rare matching kind", async () => {
  const { home, eventsFile } = await agent()
  const lines = [record(0, TIMES[0]!, "assistant_message", { text: "expandterm rare assistant" })]
  for (let seq = 1; seq <= 70; seq += 1) {
    lines.push(record(seq, TIMES[0]!, "user_message", { text: `expandterm filler ${seq}` }))
  }
  await writeLog(eventsFile, lines)
  const index = createMemoryIndex({ agentHome: home, eventsFile, warn: () => {} })
  try {
    index.importEvents()
    assert.deepEqual(index.search("expandterm", { types: ["assistant"], limit: 1 }).map((hit) => hit.seq), [0])
  } finally {
    index.close()
  }
})

test("assistant thinking is indexed and searchable while text-only bodies stay unchanged", async () => {
  assert.equal(eventBody("assistant_message", { text: "answer" }), "answer")
  assert.equal(eventBody("assistant_message", { text: "answer", thinking: "" }), "answer")
  assert.equal(eventBody("assistant_message", { text: "answer", thinking: "ponder" }), "answer\nponder")

  const { home, eventsFile } = await agent()
  await writeLog(eventsFile, mixedLines())
  const index = createMemoryIndex({ agentHome: home, eventsFile, warn: () => {} })
  try {
    index.importEvents()
    const hits = index.search("ponder")
    assert.deepEqual(hits.map((hit) => hit.seq), [1])
    assert.match(hits[0]?.body ?? "", /shared token reply/)
    assert.match(hits[0]?.body ?? "", /ponder/)
  } finally {
    index.close()
  }
})

async function seedSession(home: string, rows: Array<{ kind: "user" | "assistant" | "tool"; text: string; thinking?: string }>): Promise<void> {
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  for (const row of rows) {
    if (row.kind === "user") session.appendUserMessage(row.text)
    else if (row.kind === "assistant") session.appendAssistantMessage({ text: row.text, ...(row.thinking !== undefined ? { thinking: row.thinking } : {}) })
    else session.appendToolResult({ callId: "c1", name: "bash", ok: true, output: row.text })
  }
}

async function retimestamp(home: string, times: string[]): Promise<void> {
  const eventsFile = path.join(home, "sessions", "main", "events.jsonl")
  const text = await readFile(eventsFile, "utf8")
  const lines = text.split("\n").filter((line) => line.trim() !== "")
  const rewritten = lines.map((line, index) => {
    const parsed = JSON.parse(line) as { ts?: string }
    parsed.ts = times[index] ?? parsed.ts
    return JSON.stringify(parsed)
  })
  await writeFile(eventsFile, `${rewritten.join("\n")}\n`, "utf8")
  const db = new DatabaseSync(storeFile(resolvePaths(home)))
  try {
    const update = db.prepare("UPDATE events SET ts = ? WHERE seq = ?")
    for (let seq = 0; seq < times.length; seq += 1) update.run(times[seq], seq)
  } finally {
    db.close()
  }
}

test("eventAt falls back to the JSONL log after archival removes the row from memory.db", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-eventat-archive-"))
  dirs.push(home)
  await seedSession(home, [
    { kind: "user", text: "archived user row" },
    { kind: "assistant", text: "archived answer", thinking: "archived thought" },
    { kind: "tool", text: "ARCHIVED-TOOL-OUTPUT" },
    { kind: "user", text: "kept user row" },
  ])
  const eventsFile = path.join(home, "sessions", "main", "events.jsonl")
  const index = createMemoryIndex({ agentHome: home, eventsFile, warn: () => {} })
  try {
    index.importEvents()
    index.close()
    const applied = applyEventsArchive({ agentHome: home, policy: { keepRows: 1 } })
    assert.equal(applied.ok, true, applied.error)
    assert.equal(applied.cut.seqTo, 3)
    const db = openMemoryDb(memoryDbPath(home))
    try {
      assert.equal(db.prepare("SELECT seq FROM events WHERE seq = 3").get(), undefined)
    } finally {
      db.close()
    }
    const reopened = createMemoryIndex({ agentHome: home, eventsFile, warn: () => {} })
    try {
      reopened.importEvents()
      const assistant = reopened.eventAt(2)
      assert.equal(assistant?.seq, 2)
      assert.equal(assistant?.type, "assistant_message")
      assert.match(assistant?.body ?? "", /archived answer/)
      assert.match(assistant?.body ?? "", /archived thought/)
      const tool = reopened.eventAt(3)
      assert.equal(tool?.body, "ARCHIVED-TOOL-OUTPUT")
      assert.equal(reopened.eventAt(4)?.body, "kept user row")
    } finally {
      reopened.close()
    }
  } finally {
    index.close()
  }
})

test("searchWithArchives carries filters, recent sort, offset and snippet budget into the archive tier", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-archive-filter-"))
  dirs.push(home)
  await seedSession(home, [
    { kind: "user", text: "archive needle zero" },
    { kind: "assistant", text: "archive needle one", thinking: "archive secret" },
    { kind: "tool", text: "archive needle two" },
    { kind: "user", text: "archive needle three" },
    { kind: "user", text: "archive needle four" },
  ])
  const times = [
    "2026-01-31T23:00:00.000Z",
    "2026-02-01T00:00:00.000Z",
    "2026-02-01T01:00:00.000Z",
    "2026-02-01T02:00:00.000Z",
    "2026-02-01T03:00:00.000Z",
    "2026-02-01T04:00:00.000Z",
  ]
  await retimestamp(home, times)
  const eventsFile = path.join(home, "sessions", "main", "events.jsonl")
  const seedIndex = createMemoryIndex({ agentHome: home, eventsFile, warn: () => {} })
  seedIndex.importEvents()
  seedIndex.close()
  const applied = applyEventsArchive({ agentHome: home, policy: { keepRows: 1, keepDays: 36_500 } })
  assert.equal(applied.ok, true, applied.error)
  const index = createMemoryIndex({ agentHome: home, eventsFile, warn: () => {} })
  try {
    index.importEvents()
    assert.deepEqual(index.search("archive needle").map((hit) => hit.seq), [5], "archived rows left the hot tier")

    const typed = searchWithArchives(index, "archive needle", {
      types: ["user"],
      since: Date.parse(times[2]!),
      until: Date.parse(times[4]!),
      sort: "recent",
      limit: 10,
    })
    assert.deepEqual(typed.map((hit) => hit.seq), [4], "archive search honors type and inclusive time bounds")

    const assistant = searchWithArchives(index, "archive secret", { types: ["assistant"], limit: 10 })
    assert.deepEqual(assistant.map((hit) => hit.seq), [2])
    assert.match(assistant[0]?.body ?? "", /archive secret/)

    const paged = searchWithArchives(index, "archive needle", { sort: "recent", limit: 2, offset: 1 })
    assert.deepEqual(paged.map((hit) => hit.seq), [4, 3], "recent sort and offset apply across hot and archived tiers")

    const clipped = searchWithArchives(index, "archive needle", { types: ["user"], limit: 10, snippetChars: 15 })
    assert.ok(clipped.length >= 2)
    assert.ok(clipped.every((hit) => Array.from(hit.body).length <= 15))

    const defaultMerged = searchWithArchives(index, "archive needle", { limit: 8 })
    assert.equal(defaultMerged[0]?.seq, 5)
    assert.ok(defaultMerged.some((hit) => hit.seq === 1))
  } finally {
    index.close()
  }
})

test("search_context tool exposes type/time/offset/sort filters with actionable errors", async () => {
  const { home, eventsFile } = await agent()
  await writeLog(eventsFile, mixedLines())
  const index = createMemoryIndex({ agentHome: home, eventsFile, warn: () => {} })
  const { createSearchContextTool } = await import("../../src/memory/tools.ts")
  const tool = createSearchContextTool({ index })
  const ctx = { cwd: home, allowBash: false, timeoutMs: 1000, maxOutputChars: 8000 }
  try {
    index.importEvents()
    const users = await tool.execute({ query: "shared", role: "user", sort: "recent", limit: 5 }, ctx)
    assert.equal(users.ok, true)
    assert.match(users.output, /seq 3 user/)
    assert.match(users.output, /seq 0 user/)
    assert.doesNotMatch(users.output, /seq 1 assistant/)
    const typed = await tool.execute({ query: "shared", type: "tool_result", limit: 5 }, ctx)
    assert.equal(typed.ok, true)
    assert.match(typed.output, /seq 2 tool_result/)
    assert.doesNotMatch(typed.output, /seq 3/)
    const window = await tool.execute({ query: "shared", since: "2026-01-01T02:00:00Z", until: "2026-01-01T03:00:00Z", sort: "recent", limit: 5 }, ctx)
    assert.equal(window.ok, true)
    assert.match(window.output, /seq 1 assistant/)
    assert.match(window.output, /seq 2 tool_result/)
    assert.doesNotMatch(window.output, /seq 0/)
    const paged = await tool.execute({ query: "shared", sort: "recent", limit: 1, offset: 1 }, ctx)
    assert.equal(paged.ok, true)
    assert.match(paged.output, /seq 1 assistant/)
    assert.doesNotMatch(paged.output, /seq 3/)
    const badType = await tool.execute({ query: "shared", type: "banana" }, ctx)
    assert.equal(badType.ok, false)
    assert.match(badType.output, /unknown type\/role/)
    assert.match(badType.output, /有效值/)
    const badSort = await tool.execute({ query: "shared", sort: "sideways" }, ctx)
    assert.equal(badSort.ok, false)
    assert.match(badSort.output, /sort must be relevant or recent/)
    const badSince = await tool.execute({ query: "shared", since: "not-a-date" }, ctx)
    assert.equal(badSince.ok, false)
    assert.match(badSince.output, /could not parse/)
    const badSnippet = await tool.execute({ query: "shared", snippetChars: 10 }, ctx)
    assert.equal(badSnippet.ok, false)
    assert.match(badSnippet.output, /between 50 and 2000/)
  } finally {
    index.close()
  }
})

test("focus and worker memory tools expose the same search_context over the main event log", async () => {
  const { home, eventsFile } = await agent()
  await writeLog(eventsFile, mixedLines())
  const { createFocusMemoryTools } = await import("../../src/focus/memory-tools.ts")
  const focusTools = createFocusMemoryTools({ focusId: "foc-test", agentHome: home })
  assert.deepEqual(focusTools.map((tool) => tool.name), ["search_context", "recall", "remember"])
  const ctx = { cwd: home, allowBash: false, timeoutMs: 1000, maxOutputChars: 8000 }
  const focusResult = await focusTools[0]!.execute({ query: "shared", role: "user", sort: "recent" }, ctx)
  assert.equal(focusResult.ok, true)
  assert.match(focusResult.output, /seq 3 user/)
  const { workerMemoryToolDefinitions } = await import("../../src/runtime/worker-memory-tools.ts")
  const workerTools = workerMemoryToolDefinitions(path.join(home, "memory.db"), "worker:test")
  assert.deepEqual(workerTools.map((tool) => tool.name), ["search_context", "recall", "remember"])
  const workerResult = await workerTools[0]!.execute("call-1", { query: "shared", role: "user", sort: "recent" })
  assert.equal(workerResult.details.ok, true)
  assert.match(workerResult.content[0]?.text ?? "", /seq 3 user/)
})

import assert from "node:assert/strict"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import type { ToolContext, ToolSpec } from "../../src/engine/durable.ts"
import { buildTools } from "../../src/engine/durable.ts"
import { createSqliteAgentMemory } from "../../src/memory/agent-memory.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  MAX_MEMORY_TAGS,
  MAX_MEMORY_TEXT,
  addMemory,
  countMemories,
  deleteMemory,
  getMemory,
  isActiveMemory,
  listMemories,
  setMemoryState,
  updateMemory,
  type MemoryPatch,
} from "../../src/memory/memories.ts"
import { purgeMemory } from "../../src/memory/memory-tombstone.ts"
import { memoryBody, memoryHash } from "../../src/memory/memory-text.ts"

function fresh(): DatabaseSync {
  return openMemoryDb(":memory:")
}

function ftsHits(db: DatabaseSync, query: string): number[] {
  const rows = db.prepare("SELECT rowid AS rid FROM memories_fts WHERE memories_fts MATCH ?").all(query) as Array<
    Record<string, unknown>
  >
  return rows.map((row) => Number(row.rid))
}

function rowid(db: DatabaseSync, id: string): number {
  return Number(db.prepare("SELECT rowid AS rid FROM memories WHERE id = ?").get(id)?.rid)
}

test("addMemory defaults to a raw fact at importance 0.5 and stores the hash", () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "the build box runs linux" })
    assert.equal(written.created, true)
    const row = written.memory
    assert.equal(row.state, "raw")
    assert.equal(row.kind, "fact")
    assert.equal(row.importance, 0.5)
    assert.deepEqual(row.tags, [])
    assert.equal(row.pinned, false)
    assert.equal(row.accessCount, 0)
    assert.equal(row.intoId, undefined)
    assert.equal(row.reason, undefined)

    const stored = db.prepare("SELECT normalized_hash AS h FROM memories WHERE id = ?").get(row.id)?.h
    assert.equal(String(stored), memoryHash("the build box runs linux"))
    assert.equal(memoryHash("The build box runs linux."), String(stored), "the hash ignores case and punctuation")
  } finally {
    db.close()
  }
})

test("a text longer than MAX_MEMORY_TEXT is clipped instead of refused", () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "x".repeat(MAX_MEMORY_TEXT + 500) })
    assert.equal(MAX_MEMORY_TEXT, 2_000)
    assert.equal(written.memory.text.length, MAX_MEMORY_TEXT)
    assert.equal(written.memory.text, "x".repeat(MAX_MEMORY_TEXT))
  } finally {
    db.close()
  }
})

test("an empty or whitespace-only text is refused", () => {
  const db = fresh()
  try {
    assert.throws(() => addMemory(db, { text: "" }), /memory text must be a non-empty string/u)
    assert.throws(() => addMemory(db, { text: "   \n\t " }), /memory text must be a non-empty string/u)
    assert.equal(countMemories(db, []), 0)
  } finally {
    db.close()
  }
})

test("at most twelve unique tags are stored", () => {
  const db = fresh()
  try {
    const tags = Array.from({ length: 15 }, (_, index) => `tag-${index}`)
    const row = addMemory(db, { text: "a memory with many tags", tags: [...tags, "  ", "tag-0"] }).memory
    assert.equal(row.tags.length, 12)
    assert.equal(new Set(row.tags).size, 12, "the tags are unique")
    assert.deepEqual(row.tags, tags.slice(0, 12), "the first twelve win, in order")
  } finally {
    db.close()
  }
})

test("the fts body is the text followed by the tags", () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "the sidecar caches the cwd", tags: ["runnerside", "workspacelock"] })
    const id = rowid(db, written.memory.id)
    assert.equal(memoryBody(written.memory.text, written.memory.tags), "the sidecar caches the cwd runnerside workspacelock")
    assert.deepEqual(ftsHits(db, "caches"), [id], "a word from the text is searchable")
    assert.deepEqual(ftsHits(db, "runnerside"), [id], "a word from a tag is searchable")
    assert.deepEqual(ftsHits(db, '"workspacelock"'), [id], "a tag that needs quoting is searchable too")
    assert.deepEqual(ftsHits(db, "nothingmatchesthis"), [])
    assert.equal(
      Number(db.prepare("SELECT count(*) AS n FROM memories_fts").get()?.n),
      1,
      "one memory, one index row",
    )
  } finally {
    db.close()
  }
})

test("a new row is found by the default active filter and by an explicit raw filter", () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "a raw memory to list", now: new Date("2026-11-20T08:00:00.000Z") })
    assert.deepEqual(listMemories(db, { states: ["raw"] }).map((row) => row.id), [written.memory.id])
    assert.deepEqual(listMemories(db).map((row) => row.id), [written.memory.id], "raw is an active state")
    assert.deepEqual(listMemories(db, { states: [] }).map((row) => row.id), [written.memory.id])
    assert.deepEqual(
      listMemories(db, { query: "raw memory" }).map((row) => row.id),
      [written.memory.id],
      "the plain substring query still finds it",
    )
  } finally {
    db.close()
  }
})

test("deleteMemory tombstones the row, drops its index entry and keeps the trail in the op history", () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "delete me later" })
    const keeper = addMemory(db, { text: "the row that stays" })
    db.prepare("INSERT INTO memory_edges(from_id, to_id, kind) VALUES (?, ?, ?)").run(written.memory.id, keeper.memory.id, "related")
    db.prepare("INSERT INTO memory_edges(from_id, to_id, kind) VALUES (?, ?, ?)").run(keeper.memory.id, written.memory.id, "refines")
    assert.deepEqual(ftsHits(db, "later"), [rowid(db, written.memory.id)])

    const deleted = deleteMemory(db, written.memory.id)
    assert.equal(deleted?.id, written.memory.id)
    assert.equal(deleted?.state, "raw", "the caller sees the row as it was")
    assert.equal(getMemory(db, written.memory.id)?.state, "deleted", "the row is a tombstone, not gone")
    assert.deepEqual(ftsHits(db, "later"), [], "the index entry went with the tombstone")
    assert.equal(Number(db.prepare("SELECT count(*) AS n FROM memories_fts").get()?.n), 1, "only the keeper row stays indexed")
    assert.equal(
      Number(db.prepare("SELECT count(*) AS n FROM memory_edges WHERE from_id = ? OR to_id = ?").get(written.memory.id, written.memory.id)?.n),
      2,
      "the edges stay so a rollback can bring the row back with them",
    )
    assert.equal(getMemory(db, keeper.memory.id)?.id, keeper.memory.id, "the other end of the edge survives")
    assert.equal(countMemories(db, ["deleted"]), 1, "the tombstone is countable")
    assert.deepEqual(listMemories(db, { query: "delete me" }), [], "a tombstone is not searchable")

    const ops = db.prepare("SELECT op, actor, targets, before, after FROM memory_ops").all() as Array<Record<string, unknown>>
    assert.equal(ops.length, 1, "the delete itself leaves one audit row")
    assert.equal(ops[0]?.op, "delete")
    assert.equal(ops[0]?.actor, "human")
    assert.deepEqual(JSON.parse(String(ops[0]?.targets)), [written.memory.id])
    const before = JSON.parse(String(ops[0]?.before)) as Array<Record<string, unknown>>
    assert.equal(before[0]?.text, "delete me later", "the audit row keeps what was deleted")
    assert.equal(before[0]?.state, "raw")
    const after = JSON.parse(String(ops[0]?.after)) as Array<Record<string, unknown>>
    assert.equal(after[0]?.state, "deleted", "the audit row records the tombstone")
    assert.equal(after[0]?.text, "delete me later")

    assert.equal(deleteMemory(db, "mem-unknown"), undefined, "an unknown id is not an error")
    assert.equal(getMemory(db, written.memory.id)?.state, "deleted")
  } finally {
    db.close()
  }
})

test("purgeMemory is the only physical delete and it refuses a row that is not a tombstone", () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "purge me later" })
    const refused = purgeMemory(db, written.memory.id)
    assert.equal(refused.ok, false)
    assert.match(String(refused.reason), /not deleted/u)
    assert.equal(getMemory(db, written.memory.id)?.state, "raw")
    assert.equal(purgeMemory(db, "mem-unknown").missing, true)

    deleteMemory(db, written.memory.id)
    const purged = purgeMemory(db, written.memory.id)
    assert.equal(purged.ok, true)
    assert.equal(getMemory(db, written.memory.id), undefined, "the tombstone is gone for good")
    const ops = db.prepare("SELECT op FROM memory_ops ORDER BY rowid").all() as Array<Record<string, unknown>>
    assert.deepEqual(ops.map((row) => row.op), ["delete", "purge"])
  } finally {
    db.close()
  }
})

test("deleting a merged row keeps its merge trail in the op history and on the tombstone", () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "a memory that was merged away" })
    setMemoryState(db, written.memory.id, "merged", {
      intoId: "mem-keeper",
      reason: { op: "merge", evidence: ["mem-a", "mem-b"], note: "folded into the keeper", runId: "run-7" },
    })
    const deleted = deleteMemory(db, written.memory.id)
    assert.equal(deleted?.state, "merged", "the caller sees the row as it was")
    assert.equal(deleted?.intoId, "mem-keeper")
    const tombstone = getMemory(db, written.memory.id)
    assert.equal(tombstone?.state, "deleted")
    assert.equal(tombstone?.intoId, "mem-keeper", "the keeper link survives on the tombstone")
    const before = JSON.parse(String(db.prepare("SELECT before FROM memory_ops WHERE op = 'delete'").get()?.before)) as Array<
      Record<string, unknown>
    >
    const trail = before[0] ?? {}
    assert.equal(trail.state, "merged", "the history remembers the state the row held")
    assert.equal(trail.into_id, "mem-keeper")
    assert.equal(trail.text, "a memory that was merged away")
  } finally {
    db.close()
  }
})

test("a duplicate lookup that fails aborts the write instead of inserting a second row", () => {
  const db = fresh()
  try {
    const broken = {
      prepare(sql: string) {
        if (sql.includes("normalized_hash = ?")) throw new Error("duplicate lookup blew up")
        return db.prepare(sql)
      },
    } as unknown as DatabaseSync
    assert.throws(() => addMemory(broken, { text: "a memory with no working lookup" }), /duplicate lookup blew up/u)
    assert.equal(countMemories(db, []), 0, "the failure happens before anything is written")
  } finally {
    db.close()
  }
})

test("setMemoryState moves a raw row to live and both counts agree", () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "promote me to live" })
    assert.equal(isActiveMemory(db, written.memory.id), true)
    assert.equal(countMemories(db, ["live"]), 0)
    assert.equal(countMemories(db, ["raw"]), 1)

    const live = setMemoryState(db, written.memory.id, "live")
    assert.equal(live?.state, "live")
    assert.equal(countMemories(db, ["live"]), 1)
    assert.equal(countMemories(db, ["raw"]), 0)
    assert.equal(countMemories(db), 1, "raw and live are both active")
    assert.equal(isActiveMemory(db, written.memory.id), true, "live is still an active state")

    const retired = setMemoryState(db, written.memory.id, "retired")
    assert.equal(retired?.state, "retired")
    assert.equal(isActiveMemory(db, written.memory.id), false)
    assert.equal(countMemories(db), 0)
    assert.equal(setMemoryState(db, "mem-missing", "live"), undefined, "an unknown id changes nothing")
  } finally {
    db.close()
  }
})

test("an unknown kind falls back to fact instead of being stored verbatim", () => {
  const db = fresh()
  try {
    const row = addMemory(db, { text: "a memory with a bogus kind", kind: "banana" }).memory
    assert.equal(row.kind, "fact")
    const precious = addMemory(db, { text: "a decision", kind: "decision", importance: 4 }).memory
    assert.equal(precious.kind, "decision")
    assert.equal(precious.importance, 1, "importance is clamped into 0..1")
  } finally {
    db.close()
  }
})

function rememberTool(): ToolSpec {
  const tool = buildTools().find((entry) => entry.name === "remember")
  assert.ok(tool !== undefined, "the engine ships a remember tool")
  return tool
}

function toolContext(remember: ToolContext["remember"]): ToolContext {
  return { cwd: "/w", allowBash: false, timeoutMs: 1_000, maxOutputChars: 8_000, ...(remember ? { remember } : {}) }
}

function wire(db: DatabaseSync): { tool: ToolSpec; ctx: ToolContext; calls: () => number } {
  const memory = createSqliteAgentMemory({ db })
  let calls = 0
  const ctx = toolContext((input) => {
    calls += 1
    return memory.remember(input)
  })
  return { tool: rememberTool(), ctx, calls: () => calls }
}

test("a text past the ceiling is refused with its length, limit and fix hint", async () => {
  const db = fresh()
  try {
    const wired = wire(db)
    const long = "长".repeat(MAX_MEMORY_TEXT + 40)
    const result = await wired.tool.execute({ kind: "fact", text: long }, wired.ctx)
    assert.equal(result.ok, false, result.output)
    assert.match(result.output, /remember: text 当前 2040 字，超过上限 2000 字/u)
    assert.match(result.output, /has 2040 characters, max 2000/u)
    assert.match(result.output, /≤2000 字/u)
    assert.equal(wired.calls(), 0, "the store was never called")
    assert.equal(countMemories(db, []), 0, "nothing was written")
  } finally {
    db.close()
  }
})

test("an empty or whitespace-only text is refused by the tool before the store is reached", async () => {
  const db = fresh()
  try {
    const wired = wire(db)
    for (const text of ["", "   ", "\n\t "]) {
      const result = await wired.tool.execute({ kind: "fact", text }, wired.ctx)
      assert.equal(result.ok, false, `"${text}" is not a memory`)
      assert.match(result.output, /an empty memory is not stored/u)
    }
    assert.equal(wired.calls(), 0, "the store was never called")
    assert.equal(countMemories(db, []), 0, "nothing was written")
  } finally {
    db.close()
  }
})

test("a text that is not a string is refused at the tool", async () => {
  const db = fresh()
  try {
    const wired = wire(db)
    const result = await wired.tool.execute({ kind: "fact", text: 42 }, wired.ctx)
    assert.equal(result.ok, false)
    assert.match(result.output, /valid kind and text/u)
    assert.equal(wired.calls(), 0)
  } finally {
    db.close()
  }
})

test("malformed tags are refused and valid tags are trimmed, deduped and ordered", async () => {
  const db = fresh()
  try {
    const wired = wire(db)
    const asCsv = await wired.tool.execute({ kind: "fact", text: "tags sent as a csv", tags: "a,b" }, wired.ctx)
    assert.equal(asCsv.ok, false, asCsv.output)
    assert.match(asCsv.output, /tags must be an array of strings/u)
    assert.match(asCsv.output, /最多 12 个不重复标签/u)
    const mixed = await wired.tool.execute({ kind: "fact", text: "tags sent with a number", tags: ["a", 3] }, wired.ctx)
    assert.equal(mixed.ok, false, mixed.output)
    assert.match(mixed.output, /tags\[1\]（第 2 个）必须是字符串/u)
    const blank = await wired.tool.execute({ kind: "fact", text: "tags sent with blanks", tags: ["  ", "b"] }, wired.ctx)
    assert.equal(blank.ok, false, blank.output)
    assert.match(blank.output, /tags\[0\]（第 1 个）为空/u)
    assert.equal(wired.calls(), 0, "no malformed batch reached the store")
    assert.equal(countMemories(db, []), 0)

    const dirty = await wired.tool.execute(
      { kind: "fact", text: "tags sent with repeats", tags: ["b", "b", " a "] },
      wired.ctx,
    )
    assert.equal(dirty.ok, true, dirty.output)
    assert.deepEqual(listMemories(db, { query: "tags sent with repeats" })[0]?.tags, ["b", "a"], "trimmed, deduped, in order")
  } finally {
    db.close()
  }
})

test("more than twelve tags are refused with count, limit and fix hint", async () => {
  const db = fresh()
  try {
    const wired = wire(db)
    const tags = Array.from({ length: 20 }, (_, index) => `t${index}`)
    const result = await wired.tool.execute({ kind: "fact", text: "a very tagged memory", tags }, wired.ctx)
    assert.equal(result.ok, false, result.output)
    assert.equal(MAX_MEMORY_TAGS, 12)
    assert.match(result.output, /tags 收到 20 个不重复标签，超过上限 12 个/u)
    assert.match(result.output, /has 20 unique tags, max 12/u)
    assert.match(result.output, /≤12 个标签/u)
    assert.equal(countMemories(db, []), 0)
  } finally {
    db.close()
  }
})

test("an illegal kind is refused at the tool, while the store falls back to fact", async () => {
  const db = fresh()
  try {
    const wired = wire(db)
    const refused = await wired.tool.execute({ kind: "banana", text: "not a kind" }, wired.ctx)
    assert.equal(refused.ok, false)
    assert.match(refused.output, /valid kind and text/u)
    assert.equal(wired.calls(), 0, "the tool refuses before the store decides")
    assert.equal(countMemories(db, []), 0)
    assert.equal(addMemory(db, { text: "the store is lenient on purpose", kind: "banana" }).memory.kind, "fact")
  } finally {
    db.close()
  }
})

test("salience accepts only numbers in 0..1, rejects the rest, and defaults when absent", async () => {
  const db = fresh()
  try {
    const wired = wire(db)
    const cases: Array<[Record<string, unknown>, number]> = [
      [{ salience: 0 }, 0],
      [{ salience: 0.4 }, 0.4],
      [{ salience: 1 }, 1],
      [{}, 0.5],
    ]
    for (const [index, [extra, expected]] of cases.entries()) {
      const text = `salience case ${index}`
      const result = await wired.tool.execute({ kind: "fact", text, ...extra }, wired.ctx)
      assert.equal(result.ok, true, result.output)
      assert.equal(listMemories(db, { query: text })[0]?.importance, expected, text)
    }
    for (const bad of [2, -3, "0.9"]) {
      const result = await wired.tool.execute({ kind: "fact", text: `bad salience ${String(bad)}`, salience: bad }, wired.ctx)
      assert.equal(result.ok, false, `salience=${String(bad)} must be refused`)
      assert.match(result.output, /salience 当前/u)
      assert.match(result.output, /0–1/u)
      assert.match(result.output, /默认 0\.5/u)
    }
  } finally {
    db.close()
  }
})

test("near-identical texts become two rows: the write path has no approximate dedupe", async () => {
  const db = fresh()
  try {
    const memory = createSqliteAgentMemory({ db })
    const left = memory.remember({ kind: "lesson", text: "灰发部署只在夜间窗口，白天不切流量" })
    const right = memory.remember({ kind: "lesson", text: "灰发部署只在夜间窗口，白天也别切流量" })
    assert.notEqual(right.id, left.id, "one changed character is a different memory")
    assert.equal(countMemories(db), 2, "both rows are active")
    assert.equal(getMemory(db, left.id)?.text, "灰发部署只在夜间窗口，白天不切流量")
    assert.equal(getMemory(db, right.id)?.text, "灰发部署只在夜间窗口，白天也别切流量")
  } finally {
    db.close()
  }
})

test("a repeated write refreshes the updated stamp and keeps the created one", () => {
  const db = fresh()
  try {
    const first = addMemory(db, { text: "the same sentence twice", now: new Date("2026-01-01T00:00:00.000Z") })
    const second = addMemory(db, { text: "the same sentence twice", tags: ["b"], now: new Date("2026-02-02T00:00:00.000Z") })
    assert.equal(second.created, false)
    const row = getMemory(db, first.memory.id)
    assert.equal(row?.createdAt, "2026-01-01T00:00:00.000Z")
    assert.equal(row?.updatedAt, "2026-02-02T00:00:00.000Z")
    assert.deepEqual(row?.tags, ["b"])
  } finally {
    db.close()
  }
})

test("the count-claim gate still refuses an unsupported count before the store sees it", async () => {
  const db = fresh()
  try {
    const wired = wire(db)
    const refused = await wired.tool.execute({ kind: "fact", text: "这里有 5 条规则钉住端口分配" }, wired.ctx)
    assert.equal(refused.ok, false)
    assert.match(refused.output, /quote the assertion as/u)
    assert.equal(wired.calls(), 0, "a bare count never becomes a memory")
  } finally {
    db.close()
  }
})

test("the store refuses a text that is not a string instead of stringifying it", () => {
  const db = fresh()
  try {
    for (const text of [42, null, undefined, { text: "x" }, ["a"]]) {
      assert.throws(
        () => addMemory(db, { text: text as unknown as string }),
        /memory text must be a non-empty string/u,
        `${String(text)} is not a memory text`,
      )
    }
    assert.equal(countMemories(db, []), 0, "nothing was written")
  } finally {
    db.close()
  }
})

test("updateMemory only moves pinned: text, tags, importance, kind and the index stay put", () => {
  const db = fresh()
  try {
    const written = addMemory(db, {
      text: "the text that must not move",
      tags: ["keep"],
      importance: 0.4,
      kind: "fact",
    })
    const id = written.memory.id
    const hashBefore = String(db.prepare("SELECT normalized_hash AS h FROM memories WHERE id = ?").get(id)?.h)
    const bodyBefore = String(db.prepare("SELECT count(*) AS n FROM memories_fts").get()?.n)
    const mixed = { text: "replaced text", tags: ["gone"], importance: 1, kind: "decision", pinned: true } as MemoryPatch

    const row = updateMemory(db, id, mixed)
    assert.equal(row?.pinned, true, "the one field the patch owns is applied")
    assert.equal(row?.text, "the text that must not move")
    assert.deepEqual(row?.tags, ["keep"])
    assert.equal(row?.importance, 0.4)
    assert.equal(row?.kind, "fact")
    assert.equal(
      String(db.prepare("SELECT normalized_hash AS h FROM memories WHERE id = ?").get(id)?.h),
      hashBefore,
      "the dedupe key is untouched",
    )
    assert.equal(String(db.prepare("SELECT count(*) AS n FROM memories_fts").get()?.n), bodyBefore)
    assert.deepEqual(ftsHits(db, "keep"), [rowid(db, id)], "the old body is still searchable")
    assert.deepEqual(ftsHits(db, "replaced"), [], "the refused text never entered the index")
  } finally {
    db.close()
  }
})

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import type { ToolContext, ToolSpec } from "../../src/engine/durable.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  PROTECTED_IMPORTANCE,
  addMemory,
  deleteMemory,
  getMemory,
  isProtectedMemory,
  listMemories,
  setMemoryState,
  updateMemory,
} from "../../src/memory/memories.ts"
import { purgeMemory } from "../../src/memory/memory-tombstone.ts"
import { createMemoryPinTool } from "../../src/memory/tools.ts"

const CTX: ToolContext = { cwd: "/w", allowBash: false, timeoutMs: 1_000, maxOutputChars: 8_000 }

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const PROMISES_COMPACTION =
  /(?:一定|保证|确保|永远|绝不?)(?:被)?(?:保留|保住|保护|合并|删除)|(?:压缩|合并)[^。\n]{0,12}(?:一定|保证|确保|会)|will (?:be )?(?:preserve|keep|honou?r)|guarantee|never (?:be )?(?:deleted|dropped|merged)/iu

function fresh(): DatabaseSync {
  return openMemoryDb(":memory:")
}

function pinTool(db: DatabaseSync | undefined): ToolSpec {
  return createMemoryPinTool(db === undefined ? {} : { db })
}

function ftsCount(db: DatabaseSync, query: string): number {
  return Number(db.prepare("SELECT count(*) AS n FROM memories_fts WHERE memories_fts MATCH ?").get(query)?.n ?? -1)
}

test("updateMemory pins a row and the pin survives a fresh read", () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "the user wants terse replies", tags: ["style"] })
    assert.equal(getMemory(db, written.memory.id)?.pinned, false)
    const row = updateMemory(db, written.memory.id, { pinned: true })
    assert.equal(row?.pinned, true)
    assert.equal(getMemory(db, written.memory.id)?.pinned, true)
    assert.equal(listMemories(db)[0]?.pinned, true)
    assert.equal(listMemories(db)[0]?.id, written.memory.id)
    assert.equal(updateMemory(db, written.memory.id, { pinned: false })?.pinned, false)
  } finally {
    db.close()
  }
})

test("isProtectedMemory covers the pin, the 0.9 importance floor and every decision", () => {
  const db = fresh()
  try {
    assert.equal(PROTECTED_IMPORTANCE, 0.9)
    const pinned = addMemory(db, { text: "a pinned fact", importance: 0.2 }).memory
    updateMemory(db, pinned.id, { pinned: true })
    const precious = addMemory(db, { text: "a near perfect fact", importance: PROTECTED_IMPORTANCE }).memory
    const decision = addMemory(db, { text: "we ship on friday", kind: "decision", importance: 0.3 }).memory
    const ordinary = addMemory(db, { text: "an ordinary fact", importance: 0.6 }).memory
    const almost = addMemory(db, { text: "an almost precious fact", importance: 0.89 }).memory

    const pinnedRow = getMemory(db, pinned.id)
    assert.ok(pinnedRow !== undefined)
    assert.equal(isProtectedMemory(pinnedRow), true)
    assert.equal(updateMemory(db, pinned.id, { pinned: false })?.pinned, false)
    const unpinnedRow = getMemory(db, pinned.id)
    assert.ok(unpinnedRow !== undefined)
    assert.equal(isProtectedMemory(unpinnedRow), false, "unpinned and unimportant is not protected")
    assert.equal(isProtectedMemory(precious), true)
    assert.equal(isProtectedMemory(decision), true)
    assert.equal(isProtectedMemory(ordinary), false)
    assert.equal(isProtectedMemory(almost), false, "0.89 is below the floor")
  } finally {
    db.close()
  }
})

test("the pin tool pins by default and unpins on request", async () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "a standing constraint the user never wants lost" })
    const tool = pinTool(db)
    assert.equal(tool.name, "memory_pin")

    const pinned = await tool.execute({ id: written.memory.id }, CTX)
    assert.equal(pinned.ok, true, pinned.output)
    const pinnedPayload = JSON.parse(pinned.output) as { id: string; pinned: boolean; state: string }
    assert.deepEqual(pinnedPayload, { id: written.memory.id, pinned: true, state: "raw" })
    assert.equal(getMemory(db, written.memory.id)?.pinned, true)

    const unpinned = await tool.execute({ id: written.memory.id, pinned: false }, CTX)
    assert.equal(unpinned.ok, true, unpinned.output)
    const unpinnedPayload = JSON.parse(unpinned.output) as { id: string; pinned: boolean; state: string }
    assert.deepEqual(unpinnedPayload, { id: written.memory.id, pinned: false, state: "raw" })
    assert.equal(getMemory(db, written.memory.id)?.pinned, false)
  } finally {
    db.close()
  }
})

test("a pinned value that is not a boolean is refused, not coerced", async () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "a fact whose pin flag must not be guessed" })
    const tool = pinTool(db)
    for (const value of ["false", "true", 0, 1, null]) {
      const result = await tool.execute({ id: written.memory.id, pinned: value }, CTX)
      assert.equal(result.ok, false, `pinned=${JSON.stringify(value)} is refused`)
      assert.equal(result.output, "memory_pin requires pinned to be true or false")
      assert.equal(getMemory(db, written.memory.id)?.pinned, false, "a refused argument leaves the row alone")
    }
    const pinned = await tool.execute({ id: written.memory.id, pinned: true }, CTX)
    assert.equal(pinned.ok, true, pinned.output)
  } finally {
    db.close()
  }
})

test("the pin tool reports the state of a live row without changing it", async () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "a lesson that was promoted to live" })
    setMemoryState(db, written.memory.id, "live")
    const result = await pinTool(db).execute({ id: written.memory.id }, CTX)
    assert.equal(result.ok, true, result.output)
    const payload = JSON.parse(result.output) as { id: string; pinned: boolean; state: string }
    assert.equal(payload.state, "live")
    assert.equal(payload.pinned, true)
    assert.equal(getMemory(db, written.memory.id)?.state, "live", "pinning never rewrites the state")
  } finally {
    db.close()
  }
})

test("the pin tool refuses an unknown id, a deleted memory, a blank id and a missing db", async () => {
  const db = fresh()
  try {
    const tool = pinTool(db)
    const unknown = await tool.execute({ id: "mem-nope" }, CTX)
    assert.equal(unknown.ok, false)
    assert.equal(unknown.output, "no memory mem-nope")

    const gone = addMemory(db, { text: "a memory that is already deleted" }).memory
    setMemoryState(db, gone.id, "deleted")
    const dead = await tool.execute({ id: gone.id }, CTX)
    assert.equal(dead.ok, false)
    assert.equal(dead.output, `memory ${gone.id} is deleted`)
    assert.equal(getMemory(db, gone.id)?.pinned, false, "the refused pin changed nothing")

    const dropped = addMemory(db, { text: "a memory that was dropped for good" }).memory
    deleteMemory(db, dropped.id)
    purgeMemory(db, dropped.id)
    const absent = await tool.execute({ id: dropped.id }, CTX)
    assert.equal(absent.ok, false)
    assert.equal(absent.output, `no memory ${dropped.id}`, "a purged id is simply gone")

    const blank = await tool.execute({ id: "   " }, CTX)
    assert.equal(blank.ok, false)
    assert.equal(blank.output, "memory_pin requires an id or ids")
    const missing = await tool.execute({}, CTX)
    assert.equal(missing.ok, false)
    assert.equal(missing.output, "memory_pin requires an id or ids")

    const offline = await pinTool(undefined).execute({ id: gone.id }, CTX)
    assert.equal(offline.ok, false)
    assert.equal(offline.output, "memory unavailable")
  } finally {
    db.close()
  }
})

test("pinning and unpinning leave the fts body intact", async () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "the sidecar caches the cwd", tags: ["runnerstate"] })
    const rid = Number(db.prepare("SELECT rowid AS rid FROM memories WHERE id = ?").get(written.memory.id)?.rid)
    assert.equal(ftsCount(db, "caches"), 1)

    const tool = pinTool(db)
    assert.equal((await tool.execute({ id: written.memory.id }, CTX)).ok, true)
    assert.equal(ftsCount(db, "caches"), 1, "the pin did not drop the index row")
    assert.equal(ftsCount(db, "runnerstate"), 1, "the tag is still indexed")

    assert.equal((await tool.execute({ id: written.memory.id, pinned: false }, CTX)).ok, true)
    assert.equal(ftsCount(db, "caches"), 1, "the unpin did not drop the index row")
    const hit = db.prepare("SELECT rowid AS rid FROM memories_fts WHERE memories_fts MATCH ?").get("runnerstate")
    assert.equal(Number(hit?.rid), rid, "the index row still points at the same memory")
    assert.equal(Number(db.prepare("SELECT count(*) AS n FROM memories_fts").get()?.n), 1)
  } finally {
    db.close()
  }
})

test("the pin copy says what the mark does, never that a compaction pass will act on it", () => {
  const source = readFileSync(path.join(repoRoot, "src", "web", "public", "memory-drawer.js"), "utf8")
  const ui = source.split("\n").find((line) => line.includes("pin.title ="))
  assert.ok(ui !== undefined, "memory-drawer.js must title the pin button somewhere")
  const tool = createMemoryPinTool({}).description
  for (const [where, copy] of [
    ["memory-drawer.js", ui],
    ["memory_pin", tool],
  ] as const) {
    assert.equal(PROMISES_COMPACTION.test(copy), false, `${where} promises what nothing implements yet: ${copy}`)
  }
  assert.ok(ui.includes("memory.mark-as-important") && ui.includes("memory.unpin-no-longer-mark-as-important"), ui)
  assert.match(tool, /important/)
})

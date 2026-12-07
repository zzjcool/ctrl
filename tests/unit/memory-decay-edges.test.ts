import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { DatabaseSync } from "node:sqlite"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createSqliteAgentMemory } from "../../src/memory/agent-memory.ts"
import { decayFactor } from "../../src/memory/decay.ts"
import {
  DREAM_INSTRUCTIONS,
  DREAM_PAYLOAD_KEYS,
  listDreamRuns,
  parseDreamPayload,
  runDream,
  type DreamLlm,
} from "../../src/memory/dream.ts"
import { addMemoryEdge, edgesFor, getRelatedMemories } from "../../src/memory/edges.ts"
import type { LogEvent } from "../../src/memory/events.ts"
import {
  addMemory,
  getMemory,
  listMemories,
  searchMemories,
  searchMemoriesScored,
  supersedeMemory,
  updateMemory,
} from "../../src/memory/memories.ts"

const NOW = new Date("2026-11-20T09:00:00.000Z")

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

function accessOf(db: DatabaseSync, id: string): { count: number; at?: string } {
  const row = db.prepare("SELECT access_count, last_recalled_at FROM memories WHERE id = ?").get(id)
  const count = Number(row?.access_count ?? 0)
  const at = typeof row?.last_recalled_at === "string" ? row.last_recalled_at : undefined
  return { count, ...(at !== undefined ? { at } : {}) }
}

function ids(rows: Array<{ id: string }>): string[] {
  return rows.map((row) => row.id)
}

test("a pinned memory never decays, and the kind decides the half-life", () => {
  const db = openMemoryDb(":memory:")
  try {
    const old = new Date(NOW.getTime() - 400 * 86_400_000)
    const pinned = addMemory(db, { text: "pinned preference for terse answers", kind: "fact", importance: 0.5, now: old }).memory
    updateMemory(db, pinned.id, { pinned: true }, old)
    const plain = addMemory(db, { text: "unpinned note about the build box", kind: "fact", importance: 0.5, now: old }).memory
    const pinnedRow = getMemory(db, pinned.id)!
    const plainRow = getMemory(db, plain.id)!
    assert.equal(decayFactor(pinnedRow, NOW), 1, "a pinned memory stays at full weight after 400 days")
    assert.ok(decayFactor(plainRow, NOW) < 0.05, "an unpinned fact decays sharply after 400 days")
    const ordered = listMemories(db, { now: NOW })
    assert.ok(
      ids(ordered).indexOf(pinned.id) < ids(ordered).indexOf(plain.id),
      "the pinned row outranks an identical unpinned row after 400 days",
    )

    const preference = addMemory(db, { text: "prefers short answers always", kind: "preference", importance: 0.5, now: old }).memory
    const fact = addMemory(db, { text: "the box runs linux somewhere", kind: "fact", importance: 0.5, now: old }).memory
    const again = ids(listMemories(db, { now: NOW }))
    assert.ok(again.indexOf(preference.id) < again.indexOf(fact.id), "a preference keeps its weight longer than a fact")
  } finally {
    db.close()
  }
})

test("only what reaches the rendered block reinforces access_count and last_recalled_at", () => {
  const db = openMemoryDb(":memory:")
  try {
    const row = addMemory(db, { text: "缓存要查实例生命周期", importance: 0.5, now: NOW }).memory
    listMemories(db, { now: NOW })
    searchMemories(db, "缓存", { now: NOW })
    assert.deepEqual(accessOf(db, row.id), { count: 0 }, "a read-only listing or search never counts as a recall")

    const memory = createSqliteAgentMemory({ db, now: () => NOW })
    memory.recall({ text: "缓存", limit: 3 })
    assert.deepEqual(accessOf(db, row.id), { count: 0 }, "ranking a row is not a recall; only the caller that renders it reinforces")

    memory.reinforce?.([row.id])
    const first = accessOf(db, row.id)
    assert.equal(first.count, 1)
    assert.equal(first.at, NOW.toISOString())

    memory.reinforce?.([row.id])
    assert.equal(accessOf(db, row.id).count, 2, "every rendered recall adds one")

    searchMemoriesScored(db, "缓存", { now: NOW, reinforce: true })
    assert.equal(accessOf(db, row.id).count, 3, "the explicit opt-in reinforces too")
  } finally {
    db.close()
  }
})

test("activation from repeated recall lifts the score of the same row", () => {
  const db = openMemoryDb(":memory:")
  try {
    const row = addMemory(db, { text: "缓存要查实例生命周期", importance: 0.5, now: NOW }).memory
    const before = searchMemoriesScored(db, "缓存", { now: NOW })[0]?.score ?? 0
    for (let index = 0; index < 3; index += 1) searchMemoriesScored(db, "缓存", { now: NOW, reinforce: true })
    const after = searchMemoriesScored(db, "缓存", { now: NOW })[0]?.score ?? 0
    assert.ok(after > before, `log1p(access_count) must multiply the weight: ${before} -> ${after}`)
    assert.equal(accessOf(db, row.id).count, 3)
  } finally {
    db.close()
  }
})

test("memory_edges stores one edge per triple and expands one hop in both directions", () => {
  const db = openMemoryDb(":memory:")
  try {
    const a = addMemory(db, { text: "部署走 herdr", importance: 0.9, now: NOW }).memory
    const b = addMemory(db, { text: "herdr 负责 pane 调度", importance: 0.5, now: NOW }).memory
    const c = addMemory(db, { text: "worker 有硬超时", importance: 0.4, now: NOW }).memory
    assert.equal(addMemoryEdge(db, a.id, b.id, "supports", NOW), true)
    assert.equal(addMemoryEdge(db, a.id, b.id, "supports", NOW), false, "a duplicate triple is ignored")
    assert.equal(addMemoryEdge(db, a.id, a.id, "related", NOW), false, "a self edge is refused")
    assert.equal(addMemoryEdge(db, a.id, "mem-missing", "related", NOW), false, "both ends must exist")
    assert.equal(addMemoryEdge(db, c.id, a.id, "contradicts", NOW), true)

    const related = getRelatedMemories(db, [a.id], { limit: 10 })
    assert.deepEqual(ids(related).sort(), [b.id, c.id].sort(), "out and in edges are both one hop")
    assert.deepEqual(getRelatedMemories(db, [b.id], { limit: 10 }).map((row) => row.id), [a.id], "the expansion is bidirectional")
    assert.deepEqual(edgesFor(db, a.id).length, 2)

    assert.equal(supersedeMemory(db, c.id, b.id, NOW), true)
    assert.deepEqual(getRelatedMemories(db, [a.id], { limit: 10 }).map((row) => row.id), [b.id], "a superseded neighbour is filtered")
    assert.equal(getMemory(db, c.id)?.supersededBy, b.id)
  } finally {
    db.close()
  }
})

test("a recall expands the hit by one hop inside the same limit", () => {
  const db = openMemoryDb(":memory:")
  try {
    const primary = addMemory(db, { text: "部署走 herdr", importance: 0.9, now: NOW }).memory
    const neighbour = addMemory(db, { text: "herdr 负责 pane 调度", importance: 0.5, now: NOW }).memory
    addMemory(db, { text: "unrelated note about css", importance: 0.9, now: NOW })
    addMemoryEdge(db, primary.id, neighbour.id, "supports", NOW)
    const memory = createSqliteAgentMemory({ db, now: () => NOW })
    const hits = memory.recall({ text: "部署", limit: 3 })
    assert.deepEqual(hits.map((hit) => hit.entry.id), [primary.id, neighbour.id], "the neighbour rides along after the hit")
    assert.ok((hits[0]?.score ?? 0) > (hits[1]?.score ?? 0), "it is ranked below the memory that matched")
    const capped = memory.recall({ text: "部署", limit: 1 })
    assert.equal(capped.length, 1, "the limit still wins")
  } finally {
    db.close()
  }
})

test("the dream payload accepts edges and the instructions ask for them", () => {
  assert.ok(DREAM_PAYLOAD_KEYS.includes("edges"))
  assert.match(DREAM_INSTRUCTIONS, /"edges":\[/)
  assert.match(DREAM_INSTRUCTIONS, /refines/)
  assert.match(DREAM_INSTRUCTIONS, /contradicts/)
  const payload = parseDreamPayload(
    JSON.stringify({
      memories: [],
      edges: [
        { from: "mem-a", to: "mem-b", kind: "refines" },
        { from: "mem-a", to: "mem-a", kind: "related" },
        { from: "", to: "mem-b" },
        { from: "mem-c", to: "mem-d" },
      ],
    }),
  )
  assert.deepEqual(payload?.edges, [
    { from: "mem-a", to: "mem-b", kind: "refines" },
    { from: "mem-c", to: "mem-d" },
  ])
})

test("runDream writes edges in the same transaction and a supersede leaves a refines edge", async () => {
  const agentHome = await mkdtemp(path.join(tmpdir(), "ctrl-dream-edges-"))
  dirs.push(agentHome)
  const db = openMemoryDb(":memory:")
  try {
    const old = addMemory(db, { text: "窗口压缩放在每轮开始前做", importance: 0.6, now: NOW }).memory
    const other = addMemory(db, { text: "窗口压缩会丢上下文所以要留摘要", importance: 0.5, now: NOW }).memory
    const events: LogEvent[] = [
      { seq: 0, ts: "2026-11-20T07:59:00.000Z", type: "user_message", data: { text: "继续做窗口压缩" } },
      { seq: 1, ts: "2026-11-20T07:59:10.000Z", type: "assistant_message", data: { text: "窗口压缩在每轮开始前做，摘要要留" } },
    ]
    const reply = JSON.stringify({
      memories: [{ kind: "decision", text: "窗口压缩在每轮开始前做，并且保留摘要", supersedes: [old.id] }],
      edges: [{ from: old.id, to: other.id, kind: "contradicts" }],
    })
    const llm: DreamLlm = {
      async complete() {
        return { text: reply }
      },
    }
    let at = Date.parse("2026-11-20T08:00:00.000Z")
    const result = await runDream({
      db,
      agentHome,
      events,
      llm,
      now: () => new Date((at += 1_000)),
      warn: () => {},
    })
    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(result.superseded, 1)

    const fresh = listMemories(db, { now: NOW }).find((row) => row.text.includes("保留摘要"))
    assert.ok(fresh !== undefined, `the new memory was written: ${JSON.stringify(listMemories(db).map((row) => row.text))}`)
    const edges = edgesFor(db, old.id)
    assert.ok(
      edges.some((edge) => edge.fromId === fresh.id && edge.toId === old.id && edge.kind === "refines"),
      `the supersede leaves a refines edge: ${JSON.stringify(edges)}`,
    )
    assert.ok(
      edges.some((edge) => edge.fromId === old.id && edge.toId === other.id && edge.kind === "contradicts"),
      `the payload edge was written: ${JSON.stringify(edges)}`,
    )

    const runs = listDreamRuns(db)
    assert.deepEqual(
      Object.keys(runs[0] ?? {}).sort(),
      [
        "added",
        "candidates",
        "endedAt",
        "filtered",
        "fromSeq",
        "id",
        "lessons",
        "merged",
        "skippedBudget",
        "skippedDuplicate",
        "skippedSemantic",
        "startedAt",
        "superseded",
        "supersededDuplicate",
        "toSeq",
        "truncated",
        "written",
      ],
      "DreamRunRow keeps its exact key set",
    )
  } finally {
    db.close()
  }
})

test("a recall ranks related hits below primary hits and reinforces nothing by itself", () => {
  const db = openMemoryDb(":memory:")
  try {
    const primary = addMemory(db, {
      text: "alpha beta gamma delta epsilon note",
      kind: "fact",
      importance: 0.2,
      now: NOW,
    }).memory
    const neighbor = addMemory(db, {
      text: "unrelated neighbor with higher importance",
      kind: "preference",
      importance: 1.0,
      now: NOW,
    }).memory
    addMemoryEdge(db, primary.id, neighbor.id, "refines", NOW)

    const memory = createSqliteAgentMemory({ db, now: () => NOW })
    assert.deepEqual(memory.recall({ text: "alpha beta", kinds: ["skill"], limit: 5 }), [])
    assert.equal(accessOf(db, primary.id).count, 0, "filtered-out rows must not be reinforced")

    const hits = memory.recall({ text: "alpha beta gamma zeta omega", limit: 5 })
    assert.equal(hits.length, 2)
    assert.equal(hits[0]?.entry.id, primary.id)
    assert.equal(hits[1]?.entry.id, neighbor.id)
    assert.ok((hits[0]?.score ?? 0) > (hits[1]?.score ?? 0), "a 1-hop neighbor must score below its primary hit")
    assert.equal(accessOf(db, primary.id).count, 0, "ranking is not recalling")

    memory.reinforce?.(hits.map((hit) => hit.entry.id))
    assert.equal(accessOf(db, primary.id).count, 1, "the rendered pair reinforces both rows")
    assert.equal(accessOf(db, neighbor.id).count, 1)
  } finally {
    db.close()
  }
})

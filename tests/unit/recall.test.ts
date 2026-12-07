import assert from "node:assert/strict"
import { test } from "node:test"
import type { ToolContext, ToolResult, ToolSpec } from "../../src/engine/types.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { addMemoryEdge } from "../../src/memory/edges.ts"
import { addMemory, deleteMemory, setMemoryState, type MemoryRow } from "../../src/memory/memories.ts"
import { RECALL_MAX_CHARS, createRecallTool } from "../../src/memory/recall.ts"

const NOW = new Date("2026-03-10T00:00:00.000Z")

function context(): ToolContext {
  return { cwd: "/w", allowBash: false, timeoutMs: 5_000, maxOutputChars: RECALL_MAX_CHARS }
}

function toolOf(db: ReturnType<typeof openMemoryDb>): ToolSpec {
  return createRecallTool({ db, now: () => NOW })
}

async function run(tool: ToolSpec, args: Record<string, unknown>): Promise<ToolResult> {
  return tool.execute(args, context())
}

interface Seeded {
  legacy: MemoryRow
  decision: MemoryRow
}

function seed(db: ReturnType<typeof openMemoryDb>): Seeded {
  const legacy = addMemory(db, {
    text: "禁用态描边对比度的最终口径：dark 3.974 / 3.196，light 3.928 / 3.377。",
    kind: "lesson",
    importance: 0.8,
    tags: ["ui", "contrast"],
    now: new Date("2026-03-01T00:00:00.000Z"),
  })
  const decision = addMemory(db, {
    text: "self_edit 只允许改 README.md，绝对不碰 src/ 与 package.json，不重启服务。",
    kind: "decision",
    sourceSeqs: [120, 135],
    now: new Date("2026-03-02T00:00:00.000Z"),
  })
  return { legacy: legacy.memory, decision: decision.memory }
}

function lineOf(output: string, needle: string): string {
  const line = output.split("\n").find((row) => row.includes(needle))
  assert.ok(line !== undefined, `no line carries ${needle}:\n${output}`)
  return line
}

test("ls counts every state and lists raw+live newest first", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const { legacy, decision } = seed(db)
    const merged = addMemory(db, { text: "被合并掉的那一条", kind: "lesson", now: new Date("2026-03-03T00:00:00.000Z") })
    setMemoryState(db, merged.memory.id, "merged", { intoId: legacy.id, reason: { op: "merge", evidence: [legacy.id] } })
    const gone = addMemory(db, { text: "被删掉的那一条", kind: "fact", now: new Date("2026-03-04T00:00:00.000Z") })
    deleteMemory(db, gone.memory.id)

    const result = await run(toolOf(db), { mode: "ls" })
    assert.equal(result.ok, true)
    const lines = result.output.split("\n")
    assert.match(lines[0] ?? "", /^counts: all 4 · raw 2 · live 0 · merged 1 · superseded 0 · retired 0 · deleted 1 \| /)
    assert.match(lines[0] ?? "", /kinds decision 1 · lesson 1 · 未整理 2$/)
    assert.match(lines[0] ?? "", /未整理 2$/)
    assert.equal(lines.length, 3, result.output)

    const first = lineOf(result.output, decision.id)
    const second = lineOf(result.output, legacy.id)
    assert.ok(result.output.indexOf(first) < result.output.indexOf(second), "newest memory comes first")
    assert.match(first, new RegExp(`^\\[${decision.id} decision raw imp 0\\.50 8d\\] self_edit 只允许改 README\\.md`))
    assert.match(second, /^\[mem-[^ ]+ lesson raw imp 0\.80 9d\] 禁用态描边对比度/)
    assert.equal(result.output.includes("被合并掉的那一条"), false, "merged rows stay out unless asked for")
    assert.equal(result.output.includes("被删掉的那一条"), false, "deleted rows stay out unless asked for")
  } finally {
    db.close()
  }
})

test("ls returns a non-active state only when the call asks for it", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const { legacy } = seed(db)
    const merged = addMemory(db, { text: "合并产物", kind: "fact", now: new Date("2026-03-03T00:00:00.000Z") })
    setMemoryState(db, merged.memory.id, "merged", { intoId: legacy.id })

    const mergedOnly = await run(toolOf(db), { mode: "ls", state: "merged" })
    assert.equal(mergedOnly.ok, true)
    assert.match(mergedOnly.output.split("\n")[0] ?? "", /kinds fact 1/)
    assert.ok(mergedOnly.output.includes(merged.memory.id), mergedOnly.output)
    assert.equal(mergedOnly.output.includes(legacy.id), false, mergedOnly.output)

    const everyState = await run(toolOf(db), { mode: "ls", state: "all", kind: "fact" })
    assert.equal(everyState.ok, true)
    assert.ok(everyState.output.includes("合并产物"), everyState.output)
    assert.equal(everyState.output.includes(legacy.id), false, "the kind filter still applies")

    const bogus = await run(toolOf(db), { mode: "ls", state: "gone" })
    assert.equal(bogus.ok, false)
    assert.match(bogus.output, /unknown state "gone"/)
  } finally {
    db.close()
  }
})

test("an empty library still answers all three modes", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = toolOf(db)
    const listed = await run(tool, { mode: "ls" })
    assert.equal(listed.ok, true)
    assert.match(listed.output, /^counts: all 0 · raw 0 · live 0 · merged 0 · superseded 0 · retired 0 · deleted 0 \| kinds none · 未整理 0$/)

    const grepped = await run(tool, { mode: "grep", pattern: "anything" })
    assert.equal(grepped.ok, true)
    assert.match(grepped.output, /^no memories match "anything" · mode fts · states raw\+live · hits 0$/)

    const read = await run(tool, { mode: "read", ids: ["mem-missing"] })
    assert.equal(read.ok, true)
    assert.equal(read.output, "no memories for mem-missing")
  } finally {
    db.close()
  }
})

test("grep of three or more characters ranks through the full-text index", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const { legacy } = seed(db)
    const result = await run(toolOf(db), { mode: "grep", pattern: "禁用态描边 3.974" })
    assert.equal(result.ok, true)
    const header = result.output.split("\n")[0] ?? ""
    assert.match(header, /^mode fts · states raw\+live · hits 1 for "禁用态描边 3\.974"$/)
    const row = lineOf(result.output, legacy.id)
    assert.match(row, new RegExp(`^\\[${legacy.id} lesson raw\\] `))
    assert.ok(row.includes("禁用态描边"), row)
    assert.ok(row.includes("3.974"), row)
    assert.ok(row.endsWith("…"), `a fragment cut from a longer text is marked: ${row}`)
  } finally {
    db.close()
  }
})

test("grep falls back to a substring scan below three characters", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const { legacy } = seed(db)
    const result = await run(toolOf(db), { mode: "grep", pattern: "描边" })
    assert.equal(result.ok, true)
    assert.match(result.output.split("\n")[0] ?? "", /^mode like · states raw\+live · hits 1 for "描边"$/)
    assert.ok(result.output.includes(legacy.id), result.output)
  } finally {
    db.close()
  }
})

test("grep keeps two short words together instead of scanning for the phrase", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const { legacy } = seed(db)
    const result = await run(toolOf(db), { mode: "grep", pattern: "描边 3.974" })
    assert.match(result.output.split("\n")[0] ?? "", /^mode like .* hits 1 /)
    assert.ok(result.output.includes(legacy.id), result.output)

    const missing = await run(toolOf(db), { mode: "grep", pattern: "描边 9.999" })
    assert.match(missing.output, /^no memories match "描边 9\.999" · mode like · states raw\+live · hits 0$/)
  } finally {
    db.close()
  }
})

test("a pattern full of quotes, operators and wildcards is read as text", async () => {
  const db = openMemoryDb(":memory:")
  try {
    addMemory(db, { text: 'the row says "quote" and nothing else', kind: "fact", now: new Date("2026-03-01T00:00:00.000Z") })
    addMemory(db, { text: "room_101 的灯坏了", kind: "event", now: new Date("2026-03-02T00:00:00.000Z") })
    const tool = toolOf(db)
    for (const pattern of ['"quote"', "NEAR* OR NOT {}", "-(bad)", '"', "{a} AND b", "AND OR"]) {
      const result = await run(tool, { mode: "grep", pattern })
      assert.equal(result.ok, true, `${pattern}: ${result.output}`)
      assert.equal(result.output.includes("fts5"), false, `${pattern} must not reach fts5 as syntax: ${result.output}`)
    }
    const quoted = await run(tool, { mode: "grep", pattern: '"quote"' })
    assert.ok(quoted.output.includes('"quote"'), quoted.output)
    const underscored = await run(tool, { mode: "grep", pattern: "_" })
    assert.equal(underscored.ok, true)
    assert.ok(underscored.output.includes("room_101"), underscored.output)
    assert.equal(underscored.output.includes("the row says"), false, "a bare _ is a literal, not a wildcard")
  } finally {
    db.close()
  }
})

test("grep hides a merged row until its state is named", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const { legacy } = seed(db)
    const merged = addMemory(db, { text: "合并产物 abcdef", kind: "fact", now: new Date("2026-03-03T00:00:00.000Z") })
    setMemoryState(db, merged.memory.id, "merged", { intoId: legacy.id })
    const tool = toolOf(db)
    const hidden = await run(tool, { mode: "grep", pattern: "abcdef 合并产物" })
    assert.equal(hidden.output.startsWith("no memories match"), true, hidden.output)
    const shown = await run(tool, { mode: "grep", pattern: "abcdef 合并产物", state: "merged" })
    assert.match(shown.output.split("\n")[0] ?? "", /^mode fts · states merged · hits 1 /)
    assert.ok(shown.output.includes(merged.memory.id), shown.output)
  } finally {
    db.close()
  }
})

test("every mode bumps access_count and last_recalled_at for the rows it returns", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const { legacy, decision } = seed(db)
    const tool = toolOf(db)
    await run(tool, { mode: "ls" })
    await run(tool, { mode: "grep", pattern: "禁用态描边 3.974" })
    await run(tool, { mode: "read", ids: [legacy.id] })

    const counted = (id: string): { access_count: number; last_recalled_at: string | null } => {
      const row = db.prepare("SELECT access_count, last_recalled_at FROM memories WHERE id = ?").get(id)
      const stamp = row?.last_recalled_at
      return { access_count: Number(row?.access_count), last_recalled_at: typeof stamp === "string" ? stamp : null }
    }
    assert.deepEqual(counted(legacy.id), { access_count: 3, last_recalled_at: NOW.toISOString() })
    assert.deepEqual(counted(decision.id), { access_count: 1, last_recalled_at: NOW.toISOString() })

    const never = addMemory(db, { text: "从来没有被回忆过的一行", kind: "fact", now: new Date("2026-03-04T00:00:00.000Z") })
    assert.deepEqual(counted(never.memory.id), { access_count: 0, last_recalled_at: null })
    await run(tool, { mode: "grep", pattern: "禁用态描边 3.974" })
    assert.deepEqual(counted(never.memory.id), { access_count: 0, last_recalled_at: null }, "a row outside the hits stays cold")
  } finally {
    db.close()
  }
})

test("read returns the whole row: text, tags, state, provenance, edges and ops", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const { legacy, decision } = seed(db)
    addMemoryEdge(db, decision.id, legacy.id, "supports")
    const insert = db.prepare(
      "INSERT INTO memory_ops(id, run_id, at, op, actor, targets, created_id, before, after, accepted, reject_reason) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)",
    )
    for (let index = 0; index < 7; index += 1) {
      insert.run(
        `op-${index}`,
        "run-1",
        `2026-03-0${index + 1}T00:00:00.000Z`,
        index === 6 ? "merge" : "keep",
        "compactor",
        JSON.stringify([legacy.id]),
        null,
        index === 6 ? 0 : 1,
        index === 6 ? "anchor lost" : null,
      )
    }
    const result = await run(toolOf(db), { mode: "read", ids: [legacy.id, decision.id] })
    assert.equal(result.ok, true)
    assert.ok(result.output.includes(legacy.text), result.output)
    assert.ok(result.output.includes("tags: ui, contrast"), result.output)
    assert.ok(result.output.includes("imp 0.80 9d"), result.output)
    assert.ok(result.output.includes("edges: supports:" + decision.id + "(raw)"), result.output)
    assert.ok(result.output.includes("source seq 120..135"), result.output)
    assert.ok(result.output.includes("ops: (none)"), "a row with no history says so")
    const ops = lineOf(result.output, "ops: merge compactor")
    assert.ok(ops.includes("2026-03-07"), ops)
    assert.ok(ops.includes("rejected"), ops)
    assert.equal((ops.match(/keep compactor/g) ?? []).length, 4, "five ops, newest first, the oldest is dropped")
    const decisionBlock = lineOf(result.output, `[${decision.id} decision raw`)
    assert.ok(decisionBlock.startsWith(`[${decision.id} decision raw imp 0.50`), decisionBlock)
  } finally {
    db.close()
  }
})

test("read names the ids it could not find and rejects an unusable ids list", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const { legacy } = seed(db)
    const tool = toolOf(db)
    const partial = await run(tool, { mode: "read", ids: [legacy.id, "mem-ghost"] })
    assert.equal(partial.ok, true)
    assert.match(partial.output, /^missing: mem-ghost\n/)
    assert.ok(partial.output.includes(legacy.id), partial.output)

    const empty = await run(tool, { mode: "read", ids: [] })
    assert.equal(empty.ok, false)
    assert.equal(empty.output, "recall read needs ids (up to 20 memory ids)")

    const tooMany = await run(tool, { mode: "read", ids: Array.from({ length: 21 }, (_, index) => `mem-${index}`) })
    assert.equal(tooMany.ok, false)
    assert.match(tooMany.output, /^recall read takes at most 20 ids \(got 21\)$/)
  } finally {
    db.close()
  }
})

test("ls clips a row to 80 characters while read hands back the whole text", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const long = "长".repeat(120) + "收尾"
    const added = addMemory(db, { text: long, kind: "fact", now: new Date("2026-03-01T00:00:00.000Z") })
    const tool = toolOf(db)
    const listed = await run(tool, { mode: "ls" })
    const row = lineOf(listed.output, added.memory.id)
    const text = row.slice(row.indexOf("] ") + 2)
    assert.equal(Array.from(text).length, 81, "eighty characters plus the ellipsis")
    assert.equal(text.endsWith("…"), true)
    assert.equal((text.match(/长/g) ?? []).length, 80)

    const read = await run(tool, { mode: "read", ids: [added.memory.id] })
    assert.ok(read.output.includes(long), "read carries the full text")
  } finally {
    db.close()
  }
})

test("a long read stops at the 8000 character budget and says so", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const ids: string[] = []
    for (let index = 0; index < 8; index += 1) {
      const added = addMemory(db, {
        text: `${index} ${"文".repeat(1_990)}`,
        kind: "fact",
        now: new Date(Date.parse("2026-03-01T00:00:00.000Z") + index * 1000),
      })
      ids.push(added.memory.id)
    }
    const result = await run(toolOf(db), { mode: "read", ids })
    assert.equal(result.ok, true)
    assert.ok(result.output.length <= RECALL_MAX_CHARS, `output is ${result.output.length} chars`)
    assert.match(result.output, /…\(recall output capped at 8000 chars: \d+ more entries withheld/)
    assert.ok(result.output.includes(ids[0] as string), "what fits is the newest rows in the order asked")
    assert.equal(result.output.includes(ids[7] as string), false)
  } finally {
    db.close()
  }
})

test("recall rejects an unknown mode, kind or an open-ended ids list", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = toolOf(db)
    const mode = await run(tool, { mode: "score" })
    assert.equal(mode.ok, false)
    assert.match(mode.output, /^recall needs mode: ls, grep, read \(got "score"\)$/)
    const missing = await run(tool, {})
    assert.equal(missing.ok, false)
    const kind = await run(tool, { mode: "ls", kind: "gossip" })
    assert.equal(kind.ok, false)
    assert.match(kind.output, /unknown kind "gossip"/)
    const pattern = await run(tool, { mode: "grep" })
    assert.equal(pattern.ok, false)
    assert.equal(pattern.output, "recall grep needs a pattern")
    const nothing = await createRecallTool({ db: undefined }).execute({ mode: "ls" }, context())
    assert.equal(nothing.ok, true)
    assert.equal(nothing.output, "recall is unavailable: the memory database is not open")
  } finally {
    db.close()
  }
})

test("limit keeps a floor of one and a ceiling of one hundred", async () => {
  const db = openMemoryDb(":memory:")
  try {
    for (let index = 0; index < 3; index += 1) {
      addMemory(db, { text: `第 ${index} 条`, kind: "fact", now: new Date(Date.parse("2026-03-01T00:00:00.000Z") + index * 1000) })
    }
    const tool = toolOf(db)
    const two = await run(tool, { mode: "ls", limit: 2 })
    assert.equal(two.output.split("\n").filter((line) => line.startsWith("[")).length, 2)
    const zero = await run(tool, { mode: "ls", limit: 0 })
    assert.equal(zero.output.split("\n").filter((line) => line.startsWith("[")).length, 1)
    const huge = await run(tool, { mode: "ls", limit: 5_000 })
    assert.equal(huge.ok, true)
    assert.equal(huge.output.split("\n").filter((line) => line.startsWith("[")).length, 3)
    const quoted = await run(tool, { mode: "ls", limit: "2" })
    assert.equal(quoted.output.split("\n").filter((line) => line.startsWith("[")).length, 2)
  } finally {
    db.close()
  }
})

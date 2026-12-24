import assert from "node:assert/strict"
import { test } from "node:test"
import type { ToolContext, ToolResult, ToolSpec } from "../../src/engine/types.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { addMemoryEdge } from "../../src/memory/edges.ts"
import {
  MEMORY_KINDS,
  addMemory,
  setMemoryState,
  type MemoryRow,
} from "../../src/memory/memories.ts"
import { META_MEMORIES_FTS_DIRTY, unindexMemory } from "../../src/memory/memory-fts.ts"
import {
  MEMORY_CATALOGUE_MAX_CHARS,
  RECALL_GREP_MAX_PATTERNS,
  RECALL_MAX_CHARS,
  RECALL_MAX_CONTEXT,
  RECALL_MAX_CONTEXT_HARD,
  RECALL_MAX_LIMIT,
  RECALL_MAX_LIMIT_HARD,
  RECALL_READ_MAX_IDS,
  RECALL_READ_MAX_IDS_HARD,
  RECALL_UNAVAILABLE,
  createRecallTool,
  memoryCatalogueLine,
} from "../../src/memory/recall.ts"

const NOW = new Date("2026-03-10T00:00:00.000Z")

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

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

function fill(db: ReturnType<typeof openMemoryDb>, count: number, text: (index: number) => string): MemoryRow[] {
  const rows: MemoryRow[] = []
  for (let index = 0; index < count; index += 1) {
    rows.push(
      addMemory(db, {
        text: text(index),
        kind: "fact",
        now: new Date(Date.parse("2026-03-02T00:00:00.000Z") + index * 1000),
      }).memory,
    )
  }
  return rows
}

function lineOf(output: string, needle: string): string {
  const line = output.split("\n").find((row) => row.includes(needle))
  assert.ok(line !== undefined, `no line carries ${needle}:\n${output}`)
  return line
}

function rowLines(output: string): string[] {
  return output.split("\n").filter((line) => line.startsWith("["))
}

function idOf(line: string): string {
  return line.slice(1, line.indexOf(" "))
}

function recalledIds(db: ReturnType<typeof openMemoryDb>): string[] {
  const counts = accessCounts(db)
  return [...counts.entries()]
    .filter(([, count]) => count > 0)
    .map(([id]) => id)
    .sort()
}

function accessCounts(db: ReturnType<typeof openMemoryDb>): Map<string, number> {
  const counts = new Map<string, number>()
  for (const row of db.prepare("SELECT id, access_count FROM memories").all() as Array<Record<string, unknown>>) {
    counts.set(String(row.id), Number(row.access_count))
  }
  return counts
}

test("ls counts every state and lists raw+live newest first", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const { legacy, decision } = seed(db)
    const merged = addMemory(db, { text: "被合并掉的那一条", kind: "lesson", now: new Date("2026-03-03T00:00:00.000Z") })
    setMemoryState(db, merged.memory.id, "merged", { intoId: legacy.id, reason: { op: "merge", evidence: [legacy.id] } })
    const gone = addMemory(db, { text: "被删掉的那一条", kind: "fact", now: new Date("2026-03-04T00:00:00.000Z") })
    setMemoryState(db, gone.memory.id, "deleted")
    unindexMemory(db, gone.memory.id)

    const result = await run(toolOf(db), { mode: "ls" })
    assert.equal(result.ok, true)
    const lines = result.output.split("\n")
    assert.match(lines[0] ?? "", /^counts: all 4 · raw 2 · live 0 · merged 1 · superseded 0 · retired 0 · deleted 1 \| /)
    assert.match(lines[0] ?? "", /kinds decision 1 · lesson 1 · 未整理 2$/)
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

test("ls counts answer both directions of a filter instead of the whole library", async () => {
  const db = openMemoryDb(":memory:")
  try {
    addMemory(db, { text: "一条经验", kind: "lesson", now: new Date("2026-03-01T00:00:00.000Z") })
    const promoted = addMemory(db, { text: "一条已经整理的经验", kind: "lesson", now: new Date("2026-03-02T00:00:00.000Z") })
    setMemoryState(db, promoted.memory.id, "live", {})
    addMemory(db, { text: "一条事实", kind: "fact", now: new Date("2026-03-03T00:00:00.000Z") })
    const tool = toolOf(db)

    const byKind = await run(tool, { mode: "ls", kind: "lesson" })
    assert.match(
      byKind.output.split("\n")[0] ?? "",
      /^counts: all 2 · raw 1 · live 1 · merged 0 · superseded 0 · retired 0 · deleted 0 \| kinds lesson 2 · 未整理 1$/,
    )

    const byState = await run(tool, { mode: "ls", state: "live" })
    assert.match(byState.output.split("\n")[0] ?? "", /\| kinds lesson 1 · 未整理 2$/)
    assert.equal(rowLines(byState.output).length, 1, byState.output)
    assert.ok(byState.output.includes(promoted.memory.id), byState.output)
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
    assert.match(
      listed.output,
      /^counts: all 0 · raw 0 · live 0 · merged 0 · superseded 0 · retired 0 · deleted 0 \| kinds none · 未整理 0$/,
    )

    const grepped = await run(tool, { mode: "grep", pattern: "anything" })
    assert.equal(grepped.ok, true)
    assert.match(grepped.output, /^no memories match "anything" · mode fts · states raw\+live · rows 0$/)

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
    assert.match(header, /^mode fts · states raw\+live · rows 1 for "禁用态描边 3\.974"$/)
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
    assert.match(result.output.split("\n")[0] ?? "", /^mode like · states raw\+live · rows 1 for "描边"$/)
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
    assert.match(result.output.split("\n")[0] ?? "", /^mode like .* rows 1 /)
    assert.ok(result.output.includes(legacy.id), result.output)

    const missing = await run(toolOf(db), { mode: "grep", pattern: "描边 9.999" })
    assert.match(missing.output, /^no memories match "描边 9\.999" · mode like · states raw\+live · rows 0$/)
  } finally {
    db.close()
  }
})

test("a short-word pattern matches a row that is older than a hundred newer rows", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const old = addMemory(db, {
      text: "灰发部署的第一步是先给 worker 打标签，再切 5% 流量",
      kind: "lesson",
      now: new Date("2026-03-01T00:00:00.000Z"),
    })
    fill(db, 120, (index) => `第 ${index} 条更新的干扰：灰发的样式 token 与日志轮转`)
    const result = await run(toolOf(db), { mode: "grep", pattern: "灰发 部署" })
    assert.match(result.output.split("\n")[0] ?? "", /^mode like · states raw\+live · rows 1 /)
    assert.ok(result.output.includes(old.memory.id), result.output)
  } finally {
    db.close()
  }
})

test("a short-word pattern finds nothing when the words live in different rows", async () => {
  const db = openMemoryDb(":memory:")
  try {
    addMemory(db, { text: "灰发的窗口在夜里", kind: "fact", now: new Date("2026-03-01T00:00:00.000Z") })
    addMemory(db, { text: "部署清单写在别处", kind: "fact", now: new Date("2026-03-02T00:00:00.000Z") })
    const result = await run(toolOf(db), { mode: "grep", pattern: "灰发 部署" })
    assert.match(result.output, /^no memories match "灰发 部署" · mode like · states raw\+live · rows 0$/)
  } finally {
    db.close()
  }
})

test("percent, underscore and backslash are literals in the substring scan", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const windows = addMemory(db, {
      text: "工单 room_101 的折扣 20%，日志在 C:\\temp\\a.txt",
      kind: "fact",
      now: new Date("2026-03-01T00:00:00.000Z"),
    })
    addMemory(db, { text: "另一条的折扣 30%，日志在 /var/temp/a.txt", kind: "fact", now: new Date("2026-03-02T00:00:00.000Z") })
    const tool = toolOf(db)

    const percent = await run(tool, { mode: "grep", pattern: "折 20%" })
    assert.match(percent.output.split("\n")[0] ?? "", /rows 1 /)
    assert.ok(percent.output.includes(windows.memory.id), percent.output)

    const backslash = await run(tool, { mode: "grep", pattern: "折 \\temp\\" })
    assert.match(backslash.output.split("\n")[0] ?? "", /rows 1 /)
    assert.ok(backslash.output.includes(windows.memory.id), backslash.output)

    const underscore = await run(tool, { mode: "grep", pattern: "room_101" })
    assert.match(underscore.output.split("\n")[0] ?? "", /rows 1 /)
    assert.ok(underscore.output.includes(windows.memory.id), underscore.output)
  } finally {
    db.close()
  }
})

test("a NUL byte in the pattern is dropped instead of matching every row", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const row = addMemory(db, { text: "灰发部署在夜间窗口", kind: "lesson", now: new Date("2026-03-01T00:00:00.000Z") })
    const tool = toolOf(db)
    const only = await run(tool, { mode: "grep", pattern: "\0" })
    assert.match(only.output, /rows 0$/)
    assert.equal(only.output.includes(row.memory.id), false, only.output)

    const embedded = await run(tool, { mode: "grep", pattern: "灰发\0部署" })
    assert.match(embedded.output.split("\n")[0] ?? "", /rows 1 /)
    assert.ok(embedded.output.includes(row.memory.id), embedded.output)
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
    assert.match(shown.output.split("\n")[0] ?? "", /^mode fts · states merged · rows 1 /)
    assert.ok(shown.output.includes(merged.memory.id), shown.output)
  } finally {
    db.close()
  }
})

test("a row left in the deleted state is only greppable when its state is named, and then without the index", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const gone = addMemory(db, { text: "软删行 long enough to sit in the full-text index", kind: "fact", now: new Date("2026-03-01T00:00:00.000Z") })
    setMemoryState(db, gone.memory.id, "deleted")
    unindexMemory(db, gone.memory.id)
    const tool = toolOf(db)

    const hidden = await run(tool, { mode: "grep", pattern: "full-text index" })
    assert.equal(hidden.output.startsWith("no memories match"), true, hidden.output)

    const shown = await run(tool, { mode: "grep", pattern: "full-text index", state: "deleted" })
    assert.match(shown.output.split("\n")[0] ?? "", /^mode like · states deleted · rows 1 /)
    assert.ok(shown.output.includes(gone.memory.id), shown.output)

    const every = await run(tool, { mode: "grep", pattern: "full-text index", state: "all" })
    assert.match(every.output.split("\n")[0] ?? "", /^mode like · states all · rows 1 /)
    assert.ok(every.output.includes(gone.memory.id), every.output)
  } finally {
    db.close()
  }
})

test("a dirty full-text index sends grep down the substring scan", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const { legacy } = seed(db)
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(META_MEMORIES_FTS_DIRTY, "1")
    const result = await run(toolOf(db), { mode: "grep", pattern: "禁用态描边 3.974" })
    assert.match(result.output.split("\n")[0] ?? "", /^mode like · states raw\+live · rows 1 /)
    assert.ok(result.output.includes(legacy.id), result.output)
  } finally {
    db.close()
  }
})

test("read honours the same state scope as ls and grep", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const { decision } = seed(db)
    const gone = addMemory(db, { text: "软删的正文不该被带回来", kind: "fact", now: new Date("2026-03-03T00:00:00.000Z") })
    setMemoryState(db, gone.memory.id, "deleted")
    unindexMemory(db, gone.memory.id)
    const tool = toolOf(db)

    const scoped = await run(tool, { mode: "read", ids: [decision.id, gone.memory.id] })
    assert.equal(scoped.ok, true)
    assert.match(scoped.output, new RegExp(`^hidden: ${gone.memory.id} \\(deleted\\) — ask for that state to read it\\n`))
    assert.ok(scoped.output.includes(decision.id), scoped.output)
    assert.equal(scoped.output.includes("软删的正文不该被带回来"), false, scoped.output)

    const asked = await run(tool, { mode: "read", ids: [gone.memory.id], state: "deleted" })
    assert.ok(asked.output.includes("软删的正文不该被带回来"), asked.output)

    const every = await run(tool, { mode: "read", ids: [gone.memory.id], state: "all" })
    assert.ok(every.output.includes("软删的正文不该被带回来"), every.output)
  } finally {
    db.close()
  }
})

test("ls leaves the library cold while grep and read touch exactly what they hand back", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const { legacy, decision } = seed(db)
    const tool = toolOf(db)
    const counted = (id: string): { access_count: number; last_recalled_at: string | null } => {
      const row = db.prepare("SELECT access_count, last_recalled_at FROM memories WHERE id = ?").get(id)
      const stamp = row?.last_recalled_at
      return { access_count: Number(row?.access_count), last_recalled_at: typeof stamp === "string" ? stamp : null }
    }

    await run(tool, { mode: "ls" })
    assert.deepEqual(counted(legacy.id), { access_count: 0, last_recalled_at: null }, "listing is not a use")
    assert.deepEqual(counted(decision.id), { access_count: 0, last_recalled_at: null }, "listing is not a use")

    await run(tool, { mode: "grep", pattern: "禁用态描边 3.974" })
    assert.deepEqual(counted(legacy.id), { access_count: 1, last_recalled_at: NOW.toISOString() }, "the grep hit counts")
    assert.deepEqual(counted(decision.id), { access_count: 0, last_recalled_at: null }, "a row grep did not hit stays cold")

    await run(tool, { mode: "read", ids: [legacy.id, decision.id] })
    assert.deepEqual(counted(legacy.id), { access_count: 2, last_recalled_at: NOW.toISOString() })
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

test("read renders the empty and the merged branches instead of leaving blanks", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const bare = addMemory(db, { text: "没有边、没有出处的一行", kind: "fact", now: new Date("2026-03-01T00:00:00.000Z") })
    const merged = addMemory(db, { text: "被并进上面那行的重复内容", kind: "fact", now: new Date("2026-03-02T00:00:00.000Z") })
    setMemoryState(db, merged.memory.id, "merged", {
      intoId: bare.memory.id,
      reason: { op: "merge", evidence: [bare.memory.id], note: "两条重复" },
    })
    const result = await run(toolOf(db), { mode: "read", ids: [bare.memory.id, merged.memory.id], state: "all" })
    assert.equal(result.ok, true)
    const bareLines = result.output.split(`[${bare.memory.id}`)[1] ?? ""
    assert.ok(bareLines.includes("  tags: -"), bareLines)
    assert.ok(bareLines.includes(`  state raw · into - · reason -`), bareLines)
    assert.ok(bareLines.includes("  source seq -"), bareLines)
    assert.ok(bareLines.includes("  edges: (none)"), bareLines)
    assert.ok(bareLines.includes("  ops: (none)"), bareLines)
    const mergedLines = result.output.split(`[${merged.memory.id}`)[1] ?? ""
    assert.ok(
      mergedLines.includes(`  state merged · into ${bare.memory.id} · reason merge evidence ${bare.memory.id} note 两条重复`),
      mergedLines,
    )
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
    assert.match(empty.output, /recall read needs ids/u)
    assert.ok(empty.output.includes("示例"), empty.output)

    for (let count = RECALL_READ_MAX_IDS + 1; count <= RECALL_READ_MAX_IDS_HARD; count += 1) {
      const ids = Array.from({ length: count }, (_, index) => `mem-${index}`)
      const accepted = await run(tool, { mode: "read", ids })
      assert.equal(accepted.ok, true, `ids=${count} must be accepted: ${accepted.output}`)
      assert.ok(accepted.output.includes(`mem-${count - 1}`), accepted.output)
    }
    const overflowCount = RECALL_READ_MAX_IDS_HARD + 1
    const tooMany = await run(tool, {
      mode: "read",
      ids: Array.from({ length: overflowCount }, (_, index) => `mem-${index}`),
    })
    assert.equal(tooMany.ok, false)
    assert.match(
      tooMany.output,
      new RegExp(
        `recall read: ids 当前 ${overflowCount} 项，超过上限（提示上限 ${RECALL_READ_MAX_IDS} 项，实际可接受至 ${RECALL_READ_MAX_IDS_HARD} 项；超出 1 项）`,
      ),
    )
    assert.match(
      tooMany.output,
      new RegExp(`has ${overflowCount} entries, hint max ${RECALL_READ_MAX_IDS}, hard max ${RECALL_READ_MAX_IDS_HARD}`),
    )
    assert.match(
      tooMany.output,
      new RegExp(`请保留最关键的前 ${RECALL_READ_MAX_IDS} 个 id（容错上限 ${RECALL_READ_MAX_IDS_HARD} 个`),
    )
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

test("ls and grep stop at the budget, mark the cut and leave the withheld rows cold", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const rows = fill(db, 150, (index) => `${"长".repeat(200)} ${index} 长词标记 ${"长".repeat(200)}`)
    const tool = toolOf(db)

    const listed = await run(tool, { mode: "ls", limit: 100 })
    assert.ok(listed.output.length <= RECALL_MAX_CHARS, `ls output is ${listed.output.length} chars`)
    assert.match(listed.output, /…\(recall output capped at 8000 chars: \d+ more entries withheld, narrow with kind\/state\/limit\)/)
    const listedRows = rowLines(listed.output)
    assert.ok(listedRows.length > 0 && listedRows.length < 100, `${listedRows.length} rows fit`)
    assert.deepEqual(recalledIds(db), [], "ls is a listing, not a use: every row stays cold")

    const grepped = await run(tool, { mode: "grep", pattern: "长词标记", limit: 100 })
    assert.match(grepped.output.split("\n")[0] ?? "", /^mode fts · states raw\+live · rows \d+ for "长词标记"$/)
    assert.ok(grepped.output.length <= RECALL_MAX_CHARS, `grep output is ${grepped.output.length} chars`)
    assert.match(grepped.output, /…\(recall output capped at 8000 chars: \d+ more entries withheld/)

    const greppedIds = rowLines(grepped.output).map(idOf)
    assert.deepEqual(recalledIds(db), [...new Set(greppedIds)].sort(), "only the grep hits that reached the model count as recalled")
    assert.ok(rows.length > greppedIds.length, "the rest of the library stayed untouched")
  } finally {
    db.close()
  }
})

test("limit accepts the buffer above nominal and rejects past hard with actionable refusals", async () => {
  const db = openMemoryDb(":memory:")
  try {
    fill(db, RECALL_MAX_LIMIT_HARD + 5, (index) => `第 ${index} 条`)
    const tool = toolOf(db)
    const two = await run(tool, { mode: "ls", limit: 2 })
    assert.equal(rowLines(two.output).length, 2)
    const zero = await run(tool, { mode: "ls", limit: 0 })
    assert.equal(zero.ok, false)
    assert.match(zero.output, /recall: limit 当前 0，低于下限 1/u)
    assert.match(zero.output, /got 0, min 1/u)
    assert.match(
      zero.output,
      new RegExp(`请改成 ≥1 且 ≤${RECALL_MAX_LIMIT} 的整数（默认 20）`),
    )
    const hundred = await run(tool, { mode: "ls", limit: RECALL_MAX_LIMIT })
    assert.equal(rowLines(hundred.output).length, RECALL_MAX_LIMIT)
    for (let limit = RECALL_MAX_LIMIT + 1; limit <= RECALL_MAX_LIMIT_HARD; limit += 1) {
      const accepted = await run(tool, { mode: "ls", limit })
      assert.equal(accepted.ok, true, `limit=${limit}: ${accepted.output}`)
      assert.equal(rowLines(accepted.output).length, limit, `limit=${limit} must not be clamped to nominal`)
    }
    const overflowLimit = RECALL_MAX_LIMIT_HARD + 1
    const overLimit = await run(tool, { mode: "ls", limit: overflowLimit })
    assert.equal(overLimit.ok, false)
    assert.match(
      overLimit.output,
      new RegExp(
        `recall: limit 当前 ${overflowLimit} 项，超过上限（提示上限 ${RECALL_MAX_LIMIT} 项，实际可接受至 ${RECALL_MAX_LIMIT_HARD} 项；超出 1 项）`,
      ),
    )
    assert.match(
      overLimit.output,
      new RegExp(`has ${overflowLimit} entries, hint max ${RECALL_MAX_LIMIT}, hard max ${RECALL_MAX_LIMIT_HARD}`),
    )
    assert.match(
      overLimit.output,
      new RegExp(`请改成 ≤${RECALL_MAX_LIMIT} 的整数（容错上限 ${RECALL_MAX_LIMIT_HARD}`),
    )
    const huge = await run(tool, { mode: "ls", limit: 5_000 })
    assert.equal(huge.ok, false)
    assert.match(huge.output, /recall: limit 当前 5000 项，超过上限/u)
    assert.match(
      huge.output,
      new RegExp(
        `提示上限 ${RECALL_MAX_LIMIT} 项，实际可接受至 ${RECALL_MAX_LIMIT_HARD} 项；超出 ${5_000 - RECALL_MAX_LIMIT_HARD} 项`,
      ),
    )
    assert.match(
      huge.output,
      new RegExp(`has 5000 entries, hint max ${RECALL_MAX_LIMIT}, hard max ${RECALL_MAX_LIMIT_HARD}`),
    )
    const fractional = await run(tool, { mode: "ls", limit: 1.5 })
    assert.equal(fractional.ok, false)
    assert.match(fractional.output, /limit 当前 1\.5/u)
    const quoted = await run(tool, { mode: "ls", limit: "2" })
    assert.equal(rowLines(quoted.output).length, 2)
  } finally {
    db.close()
  }
})

test("context accepts the buffer above nominal and rejects past hard with actionable refusals", async () => {
  const db = openMemoryDb(":memory:")
  try {
    fill(db, RECALL_MAX_LIMIT_HARD + 5, (index) => `第 ${index} 条`)
    const tool = toolOf(db)
    for (const context of [RECALL_MAX_CONTEXT + 1, RECALL_MAX_CONTEXT_HARD]) {
      const accepted = await run(tool, { mode: "grep", pattern: "第", context })
      assert.equal(accepted.ok, true, `context=${context}: ${accepted.output}`)
    }
    const overflowContext = RECALL_MAX_CONTEXT_HARD + 1
    const contextTooLarge = await run(tool, { mode: "grep", pattern: "第", context: overflowContext })
    assert.equal(contextTooLarge.ok, false)
    assert.match(
      contextTooLarge.output,
      new RegExp(
        `recall: context 当前 ${overflowContext} 字，超过上限（提示上限 ${RECALL_MAX_CONTEXT} 字，实际可接受至 ${RECALL_MAX_CONTEXT_HARD} 字；超出 1 字）`,
      ),
    )
    assert.match(
      contextTooLarge.output,
      new RegExp(`has ${overflowContext} characters, hint max ${RECALL_MAX_CONTEXT}, hard max ${RECALL_MAX_CONTEXT_HARD}`),
    )
    assert.match(
      contextTooLarge.output,
      new RegExp(`请把 context 降到 ≤${RECALL_MAX_CONTEXT} 字（容错上限 ${RECALL_MAX_CONTEXT_HARD} 字`),
    )
  } finally {
    db.close()
  }
})

test("a fragment is cut on character boundaries, never between surrogate halves", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const text = `${"😀".repeat(30)} 灰发部署 ${"😀".repeat(30)} 收尾`
    const added = addMemory(db, { text, kind: "lesson", now: new Date("2026-03-01T00:00:00.000Z") })
    const result = await run(toolOf(db), { mode: "grep", pattern: "灰发 部署" })
    assert.match(result.output.split("\n")[0] ?? "", /rows 1 /)
    const row = lineOf(result.output, added.memory.id)
    assert.ok(row.includes("灰发部署"), row)
    assert.equal(LONE_SURROGATE.test(row), false, `a lone surrogate was produced: ${JSON.stringify(row)}`)
  } finally {
    db.close()
  }
})

test("the tool advertises a schema the model can read for the price of one turn", () => {
  const tool = createRecallTool({})
  const properties = tool.parameters.properties as Record<string, Record<string, unknown>>
  assert.equal(tool.name, "recall")
  assert.ok(tool.description.length <= 600, `the description is ${tool.description.length} chars of standing context`)
  assert.ok(
    tool.description.includes("ls") && tool.description.includes("grep") && tool.description.includes("read"),
    tool.description,
  )
  assert.deepEqual(Object.keys(properties).sort(), ["context", "ids", "kind", "limit", "mode", "pattern", "patterns", "state"])
  assert.deepEqual(tool.parameters.required, [])
  assert.equal(tool.parameters.additionalProperties, false)
  assert.equal(properties.mode?.type, "string")
  assert.deepEqual(properties.mode?.enum, ["ls", "grep", "read"])
  assert.deepEqual(properties.kind?.enum, [...MEMORY_KINDS])
  assert.equal(properties.state?.type, "string")
  assert.match(String(properties.state?.description), /raw\+live by default/)
  assert.equal(properties.limit?.type, "integer")
  assert.equal(properties.limit?.minimum, 1)
  assert.equal(properties.limit?.maximum, RECALL_MAX_LIMIT)
  assert.equal(properties.pattern?.type, "string")
  assert.equal(properties.patterns?.type, "array")
  assert.equal(properties.patterns?.maxItems, RECALL_GREP_MAX_PATTERNS)
  assert.deepEqual(properties.patterns?.items, { type: "string" })
  assert.equal(properties.context?.type, "integer")
  assert.equal(properties.context?.minimum, 0)
  assert.equal(properties.context?.maximum, RECALL_MAX_CONTEXT)
  assert.equal(properties.ids?.type, "array")
  assert.equal(properties.ids?.maxItems, RECALL_READ_MAX_IDS)
  assert.deepEqual(properties.ids?.items, { type: "string" })
  const schemaChars = JSON.stringify(tool.parameters).length
  assert.ok(schemaChars <= 1000, `the schema is ${schemaChars} chars of standing context`)
})

test("recall rejects an unknown mode, kind or an open-ended ids list", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = toolOf(db)
    const mode = await run(tool, { mode: "score" })
    assert.equal(mode.ok, false)
    assert.match(mode.output, /recall: mode 必须是 ls、grep、read 之一/u)
    assert.match(mode.output, /got "score"/u)
    assert.match(mode.output, /自动推断/u)
    assert.match(mode.output, /mode:"grep"/u)
    const blank = await run(tool, { mode: "" })
    assert.equal(blank.ok, false)
    assert.match(blank.output, /mode 必须是非空字符串/u)
    const listed = await run(tool, {})
    assert.equal(listed.ok, true, listed.output)
    assert.match(listed.output, /^counts: all \d+/u)
    const kind = await run(tool, { mode: "ls", kind: "gossip" })
    assert.equal(kind.ok, false)
    assert.match(kind.output, /unknown kind "gossip"/)
    const pattern = await run(tool, { mode: "grep" })
    assert.equal(pattern.ok, false)
    assert.match(pattern.output, /recall grep needs pattern or patterns/u)
    assert.ok(pattern.output.includes("示例") || pattern.output.includes("如 recall"), pattern.output)
    const nothing = await createRecallTool({ db: undefined }).execute({ mode: "ls" }, context())
    assert.equal(nothing.ok, true)
    assert.equal(nothing.output, RECALL_UNAVAILABLE)
  } finally {
    db.close()
  }
})

test("a closed database is reported as unavailable instead of an empty library", async () => {
  const db = openMemoryDb(":memory:")
  const tool = toolOf(db)
  db.close()
  const listed = await run(tool, { mode: "ls" })
  assert.equal(listed.ok, true)
  assert.equal(listed.output, RECALL_UNAVAILABLE)
  const grepped = await run(tool, { mode: "grep", pattern: "灰发部署" })
  assert.equal(grepped.output, RECALL_UNAVAILABLE)
  const read = await run(tool, { mode: "read", ids: ["mem-1"] })
  assert.equal(read.output, RECALL_UNAVAILABLE)
  assert.equal(memoryCatalogueLine(db), "", "an unreadable library says nothing instead of claiming to be empty")
})

test("the catalogue line stays inside its budget and names the backlog", () => {
  const db = openMemoryDb(":memory:")
  try {
    addMemory(db, { text: "一条经验", kind: "lesson", now: new Date("2026-03-01T00:00:00.000Z") })
    addMemory(db, { text: "一条事实", kind: "fact", now: new Date("2026-03-02T00:00:00.000Z") })
    const line = memoryCatalogueLine(db)
    assert.equal(line, "记忆库：fact 1 · lesson 1（未整理 2）—— 需要过去的经验时先 search_context")
    assert.ok(line.length <= MEMORY_CATALOGUE_MAX_CHARS, `the line is ${line.length} chars`)
  } finally {
    db.close()
  }
})

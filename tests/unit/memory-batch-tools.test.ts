import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { buildTools } from "../../src/engine/tools.ts"
import type { MemoryEntry, RememberInput, ToolContext } from "../../src/engine/types.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { VIEW_IMAGE_BATCH_MAX, VIEW_IMAGE_BATCH_MAX_HARD, createViewImageTool } from "../../src/media/tool.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import { addMemory, getMemory, setMemoryState } from "../../src/memory/memories.ts"
import {
  RECALL_GREP_MAX_PATTERNS,
  RECALL_GREP_MAX_PATTERNS_HARD,
  createRecallTool,
} from "../../src/memory/recall.ts"
import { REMEMBER_BATCH_MAX_HARD } from "../../src/memory/remember-tool.ts"
import {
  REMEMBER_BATCH_MAX,
  createSharedRememberTool,
  parseRememberBatchArgs,
  rememberManySharedMemory,
} from "../../src/memory/shared-memory.ts"
import {
  MEMORY_PIN_BATCH_MAX,
  MEMORY_PIN_BATCH_MAX_HARD,
  MAX_SEARCH_QUERIES,
  MAX_SEARCH_QUERIES_HARD,
  createMemoryPinTool,
  createSearchContextTool,
} from "../../src/memory/tools.ts"
import { rmTreeSync } from "../support/scratch.ts"

const dirs: string[] = []

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 30_000, maxOutputChars: 0 }

after(() => {
  for (const dir of dirs) rmTreeSync(dir)
})

function tempHome(prefix: string): string {
  const home = mkdtempSync(path.join(tmpdir(), prefix))
  dirs.push(home)
  return home
}

function writePng(home: string, name: string): string {
  const file = path.join(home, name)
  writeFileSync(file, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  return file
}

interface LogDraft {
  seq: number
  type: string
  text: string
}

function writeEvents(home: string, events: LogDraft[]): string {
  const file = path.join(home, "sessions", "main", "events.jsonl")
  const body = events
    .map((event, index) =>
      JSON.stringify({
        id: `evt-${event.seq}`,
        seq: event.seq,
        ts: `2026-11-20T07:5${index}:00.000Z`,
        type: event.type,
        data: event.text === "" ? {} : { text: event.text },
      }),
    )
    .join("\n")
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `${body}\n`, "utf8")
  return file
}

function openSearchIndex(events: LogDraft[]) {
  const home = tempHome("ctrl-batch-search-")
  const eventsFile = writeEvents(home, events)
  const index = createMemoryIndex({ agentHome: home, eventsFile, warn: () => {} })
  index.importEvents()
  return { index, tool: createSearchContextTool({ index }) }
}

function recallFixture() {
  const db = openMemoryDb(":memory:")
  const first = addMemory(db, {
    text: "灰发部署在夜间窗口",
    kind: "fact",
    now: new Date("2026-03-02T00:00:00.000Z"),
  }).memory
  const second = addMemory(db, {
    text: "夜间发布清单在这里",
    kind: "fact",
    now: new Date("2026-03-01T00:00:00.000Z"),
  }).memory
  return { db, first, second }
}

function entryOf(input: RememberInput, index: number): MemoryEntry {
  return {
    id: `mem-${index}`,
    seq: index,
    ts: "2026-03-01T00:00:00.000Z",
    kind: input.kind,
    text: input.text,
    tags: input.tags ?? [],
    salience: input.salience ?? 0.5,
    state: "raw",
  }
}

function rememberContext(seen: RememberInput[]): ToolContext {
  return {
    ...CTX,
    remember(input) {
      seen.push(input)
      return entryOf(input, seen.length)
    },
  }
}

test("recall advertises parallel grep batching and keeps single pattern output", async () => {
  const { db, first } = recallFixture()
  try {
    const tool = createRecallTool({ db })
    assert.equal(tool.parallel, true)
    const properties = tool.parameters.properties as Record<string, Record<string, unknown>>
    assert.equal(properties.patterns?.type, "array")
    assert.equal(properties.patterns?.maxItems, RECALL_GREP_MAX_PATTERNS)
    assert.match(String(properties.patterns?.description), /merged and de-duplicated/)
    assert.ok(tool.description.includes("20"))
    const single = await tool.execute({ mode: "grep", pattern: "灰发" }, CTX)
    assert.equal(single.ok, true)
    assert.match(single.output.split("\n")[0] ?? "", /^mode like · states raw\+live · rows 1 for "灰发"$/)
    assert.ok(single.output.includes(first.id), single.output)
  } finally {
    db.close()
  }
})

test("recall grep merges patterns, de-duplicates rows and reports zero-match patterns", async () => {
  const { db, first, second } = recallFixture()
  try {
    const hits: string[][] = []
    const tool = createRecallTool({ db, onHits: (ids) => hits.push(ids) })
    const merged = await tool.execute({ mode: "grep", patterns: ["灰发", "夜间"] }, CTX)
    assert.equal(merged.ok, true, merged.output)
    const header = merged.output.split("\n")[0] ?? ""
    assert.match(header, /^mode like · states raw\+live · rows 2 for 2 patterns$/)
    assert.equal(merged.output.split(first.id).length - 1, 1, merged.output)
    assert.ok(merged.output.indexOf(first.id) < merged.output.indexOf(second.id), merged.output)
    assert.deepEqual(hits, [[first.id, second.id]])
    const count = Number(db.prepare("SELECT access_count FROM memories WHERE id = ?").get(first.id)?.access_count)
    assert.equal(count, 1, "a deduplicated row is touched once")

    const partial = await tool.execute({ mode: "grep", patterns: ["灰发", "不存在"] }, CTX)
    assert.equal(partial.ok, true, partial.output)
    assert.match(partial.output.split("\n")[0] ?? "", /^mode mixed · states raw\+live · rows 1 for 2 patterns$/)
    assert.ok(partial.output.includes('no memories match "不存在"'), partial.output)

    const none = await tool.execute({ mode: "grep", patterns: ["不存在甲", "不存在乙"] }, CTX)
    assert.equal(none.ok, true, none.output)
    assert.match(none.output, /^no memories match "不存在甲", "不存在乙" · mode fts · states raw\+live · rows 0$/)
  } finally {
    db.close()
  }
})

test("recall grep rejects overflow, empty calls and malformed patterns", async () => {
  const { db } = recallFixture()
  try {
    const tool = createRecallTool({ db })
    const empty = await tool.execute({ mode: "grep" }, CTX)
    assert.equal(empty.ok, false)
    assert.match(empty.output, /^recall grep needs pattern or patterns/u)
    assert.ok(empty.output.includes("如 recall({pattern:"), empty.output)
    const emptyList = await tool.execute({ mode: "grep", patterns: [] }, CTX)
    assert.equal(emptyList.ok, false)
    assert.match(emptyList.output, /^recall grep needs pattern or patterns/u)
    for (let count = RECALL_GREP_MAX_PATTERNS + 1; count <= RECALL_GREP_MAX_PATTERNS_HARD; count += 1) {
      const accepted = await tool.execute(
        { mode: "grep", patterns: Array.from({ length: count }, (_, index) => `pattern-${index}`) },
        CTX,
      )
      assert.equal(accepted.ok, true, `patterns=${count} must be accepted: ${accepted.output}`)
    }
    const overflowCount = RECALL_GREP_MAX_PATTERNS_HARD + 1
    const overflow = await tool.execute(
      {
        mode: "grep",
        patterns: Array.from({ length: overflowCount }, (_, index) => `pattern-${index}`),
      },
      CTX,
    )
    assert.equal(overflow.ok, false)
    assert.match(
      overflow.output,
      new RegExp(
        `recall: patterns 当前 ${overflowCount} 项，超过上限（提示上限 ${RECALL_GREP_MAX_PATTERNS} 项，实际可接受至 ${RECALL_GREP_MAX_PATTERNS_HARD} 项；超出 1 项）`,
      ),
    )
    assert.match(
      overflow.output,
      new RegExp(
        `has ${overflowCount} entries, hint max ${RECALL_GREP_MAX_PATTERNS}, hard max ${RECALL_GREP_MAX_PATTERNS_HARD}`,
      ),
    )
    assert.match(
      overflow.output,
      new RegExp(`请保留最重要的 ≤${RECALL_GREP_MAX_PATTERNS} 项（容错上限 ${RECALL_GREP_MAX_PATTERNS_HARD} 项`),
    )
    const notArray = await tool.execute({ mode: "grep", patterns: "灰发" }, CTX)
    assert.equal(notArray.ok, false)
    assert.match(notArray.output, /^patterns must be an array of strings/u)
    assert.ok(notArray.output.includes("如 recall({pattern:"), notArray.output)
    const badItem = await tool.execute({ mode: "grep", patterns: ["灰发", 3] }, CTX)
    assert.equal(badItem.ok, false)
    assert.match(badItem.output, /^patterns\[1\] must be a string/u)
    const badPattern = await tool.execute({ mode: "grep", pattern: 3 }, CTX)
    assert.equal(badPattern.ok, false)
    assert.match(badPattern.output, /^pattern must be a string/u)
  } finally {
    db.close()
  }
})

test("engine remember batches entries and keeps single output identical", async () => {
  const tool = buildTools().find((candidate) => candidate.name === "remember")
  assert.ok(tool)
  const seen: RememberInput[] = []
  const ctx = rememberContext(seen)
  const single = await tool.execute({ kind: "fact", text: "单条事实" }, ctx)
  assert.equal(single.ok, true, single.output)
  const singlePayload = JSON.parse(single.output) as MemoryEntry
  assert.equal(singlePayload.id, "mem-1")
  assert.equal(singlePayload.text, "单条事实")
  assert.equal(Object.hasOwn(singlePayload, "count"), false)

  const batch = await tool.execute(
    {
      entries: [
        { kind: "fact", text: "批量一" },
        { kind: "lesson", text: "批量二", tags: ["batch"], salience: 0.8 },
      ],
    },
    ctx,
  )
  assert.equal(batch.ok, true, batch.output)
  const payload = JSON.parse(batch.output) as { count: number; entries: MemoryEntry[] }
  assert.equal(payload.count, 2)
  assert.deepEqual(
    payload.entries.map((entry) => entry.text),
    ["批量一", "批量二"],
  )
  assert.equal(seen.length, 3)
})

test("shared remember stores batches, rejects mixed forms, overflow and invalid entries", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createSharedRememberTool({ db, origin: "focus:foc-batch" })
    const both = await tool.execute(
      { kind: "fact", text: "单条", entries: [{ kind: "fact", text: "批量" }] },
      CTX,
    )
    assert.equal(both.ok, false)
    assert.equal(both.output, "remember takes either kind+text or entries, not both")
    for (let count = REMEMBER_BATCH_MAX + 1; count <= REMEMBER_BATCH_MAX_HARD; count += 1) {
      const parsed = parseRememberBatchArgs({
        entries: Array.from({ length: count }, (_, index) => ({ kind: "fact", text: `批量边界 ${count}-${index}` })),
      })
      assert.equal(parsed.ok, true, `entries=${count} must be accepted`)
    }
    const atHard = await tool.execute(
      {
        entries: Array.from({ length: REMEMBER_BATCH_MAX_HARD }, (_, index) => ({
          kind: "fact",
          text: `批量上限 ${index}`,
        })),
      },
      CTX,
    )
    assert.equal(atHard.ok, true, atHard.output)
    assert.equal((JSON.parse(atHard.output) as { count: number }).count, REMEMBER_BATCH_MAX_HARD)
    const overflowCount = REMEMBER_BATCH_MAX_HARD + 1
    const overflow = await tool.execute(
      {
        entries: Array.from({ length: overflowCount }, (_, index) => ({
          kind: "fact",
          text: `批量条目 ${index}`,
        })),
      },
      CTX,
    )
    assert.equal(overflow.ok, false)
    assert.match(
      overflow.output,
      new RegExp(
        `remember: entries 当前 ${overflowCount} 项，超过上限（提示上限 ${REMEMBER_BATCH_MAX} 项，实际可接受至 ${REMEMBER_BATCH_MAX_HARD} 项；超出 1 项）`,
      ),
    )
    assert.match(
      overflow.output,
      new RegExp(`has ${overflowCount} entries, hint max ${REMEMBER_BATCH_MAX}, hard max ${REMEMBER_BATCH_MAX_HARD}`),
    )
    assert.match(
      overflow.output,
      new RegExp(`请拆成多次 remember 调用（每批 ≤${REMEMBER_BATCH_MAX} 条，容错上限 ${REMEMBER_BATCH_MAX_HARD} 条`),
    )
    const empty = await tool.execute({ entries: [] }, CTX)
    assert.equal(empty.ok, false)
    const notArray = await tool.execute({ entries: "nope" }, CTX)
    assert.equal(notArray.ok, false)
    assert.equal(notArray.output, "remember entries must be an array")
    const badIndex = await tool.execute(
      {
        entries: [
          { kind: "fact", text: "好的条目" },
          { kind: "fact", text: "   " },
        ],
      },
      CTX,
    )
    assert.equal(badIndex.ok, false)
    assert.match(badIndex.output, /^entries\[1\]: remember requires text/)
    const claim = await tool.execute(
      { entries: [{ kind: "fact", text: "这里只有 2 条规则钉住端口分配" }] },
      CTX,
    )
    assert.equal(claim.ok, false)
    assert.match(claim.output, /^entries\[0\]: a count is a claim/)
  } finally {
    db.close()
  }
})

test("shared remember writes valid batches, exposes count and re-exports batch helpers", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createSharedRememberTool({ db, origin: "focus:foc-batch" })
    const parsed = parseRememberBatchArgs({ entries: [{ kind: "fact", text: "解析批量" }] })
    assert.equal(parsed.ok, true)
    if (parsed.ok) {
      assert.equal(parsed.single, false)
      assert.equal(parsed.inputs.length, 1)
    }
    const singleParsed = parseRememberBatchArgs({ kind: "fact", text: "解析单条" })
    assert.equal(singleParsed.ok, true)
    if (singleParsed.ok) {
      assert.equal(singleParsed.single, true)
      assert.equal(singleParsed.inputs.length, 1)
    }

    const single = await tool.execute({ kind: "fact", text: "单条共享记忆" }, CTX)
    assert.equal(single.ok, true, single.output)
    assert.equal(Object.hasOwn(JSON.parse(single.output), "count"), false)
    const batch = await tool.execute(
      {
        entries: [
          { kind: "fact", text: "批量共享一", tags: ["batch"] },
          { kind: "lesson", text: "批量共享二", salience: 0.9 },
        ],
      },
      CTX,
    )
    assert.equal(batch.ok, true, batch.output)
    const payload = JSON.parse(batch.output) as {
      count: number
      entries: Array<{ id: string; origin?: string; tags: string[] }>
    }
    assert.equal(payload.count, 2)
    assert.equal(payload.entries.length, 2)
    assert.equal(payload.entries.every((entry) => entry.origin === "focus:foc-batch"), true)
    const many = rememberManySharedMemory(db, [
      { kind: "skill", text: "many one" },
      { kind: "event", text: "many two" },
    ])
    assert.equal(many.length, 2)
    const listed = await createRecallTool({ db }).execute({ mode: "ls", limit: 50 }, CTX)
    for (const text of ["单条共享记忆", "批量共享一", "批量共享二", "many one", "many two"]) {
      assert.ok(listed.output.includes(text), listed.output)
    }
  } finally {
    db.close()
  }
})

test("search_context accepts queries only and seq only without a query property", async () => {
  const { index, tool } = openSearchIndex([
    { seq: 0, type: "user_message", text: "alpha 第一条记录" },
    { seq: 1, type: "user_message", text: "beta 第二条记录" },
    { seq: 2, type: "user_message", text: "gamma 第三条记录" },
  ])
  try {
    assert.deepEqual(tool.parameters.required, [])
    const queries = await tool.execute({ queries: ["alpha", "beta"] }, CTX)
    assert.equal(queries.ok, true, queries.output)
    assert.ok(queries.output.includes("alpha 第一条记录"), queries.output)
    assert.ok(queries.output.includes("beta 第二条记录"), queries.output)
    assert.equal(queries.output.includes("gamma 第三条记录"), false)
    const seq = await tool.execute({ seq: 0 }, CTX)
    assert.equal(seq.ok, true, seq.output)
    assert.ok(seq.output.includes("alpha 第一条记录"), seq.output)
  } finally {
    index.close()
  }
})

test("search_context rejects queries overflow with current count, limit and fix hint", async () => {
  const { index, tool } = openSearchIndex([
    { seq: 0, type: "user_message", text: "alpha 第一条记录" },
    { seq: 1, type: "user_message", text: "beta 第二条记录" },
  ])
  try {
    const accepted = await tool.execute(
      {
        queries: [
          "alpha",
          ...Array.from({ length: MAX_SEARCH_QUERIES_HARD - 1 }, (_, index) => `only extra ${index}`),
        ],
      },
      CTX,
    )
    assert.equal(accepted.ok, true, accepted.output)
    assert.ok(accepted.output.includes("alpha 第一条记录"), accepted.output)
    const overflowCount = MAX_SEARCH_QUERIES_HARD + 1
    const plural = await tool.execute(
      {
        queries: ["alpha", ...Array.from({ length: overflowCount - 1 }, (_, index) => `extra query ${index}`)],
      },
      CTX,
    )
    assert.equal(plural.ok, false, plural.output)
    assert.match(
      plural.output,
      new RegExp(
        `search_context: queries 当前 ${overflowCount} 项，超过上限（提示上限 ${MAX_SEARCH_QUERIES} 项，实际可接受至 ${MAX_SEARCH_QUERIES_HARD} 项；超出 1 项）`,
      ),
    )
    assert.match(
      plural.output,
      new RegExp(`has ${overflowCount} entries, hint max ${MAX_SEARCH_QUERIES}, hard max ${MAX_SEARCH_QUERIES_HARD}`),
    )
    assert.match(plural.output, new RegExp(`请保留最重要的 ≤${MAX_SEARCH_QUERIES} 项（容错上限 ${MAX_SEARCH_QUERIES_HARD} 项`))
    const singular = await tool.execute(
      {
        queries: ["alpha", ...Array.from({ length: MAX_SEARCH_QUERIES }, (_, index) => `only extra ${index}`)],
      },
      CTX,
    )
    assert.equal(singular.ok, true, singular.output)
  } finally {
    index.close()
  }
})

test("search_context rejects malformed query batches", async () => {
  const { index, tool } = openSearchIndex([{ seq: 0, type: "user_message", text: "alpha 第一条记录" }])
  try {
    const notArray = await tool.execute({ queries: "alpha" }, CTX)
    assert.equal(notArray.ok, false)
    assert.equal(notArray.output, "queries must be an array of strings")
    const badItem = await tool.execute({ queries: ["alpha", 42] }, CTX)
    assert.equal(badItem.ok, false)
    assert.equal(badItem.output, "queries[1] must be a string")
    const blankItem = await tool.execute({ queries: ["alpha", "   "] }, CTX)
    assert.equal(blankItem.ok, false)
    assert.equal(blankItem.output, "queries[1] must be a non-empty string")
    const badQuery = await tool.execute({ query: 42 }, CTX)
    assert.equal(badQuery.ok, false)
    assert.equal(badQuery.output, "query must be a string")
  } finally {
    index.close()
  }
})

test("memory_pin batches ids with partial failure isolation", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const first = addMemory(db, { text: "第一条可以钉住" }).memory
    const second = addMemory(db, { text: "第二条可以钉住" }).memory
    const dead = addMemory(db, { text: "第三条已删除" }).memory
    setMemoryState(db, dead.id, "deleted")
    const tool = createMemoryPinTool({ db })
    const result = await tool.execute({ ids: [first.id, "mem-ghost", dead.id, second.id] }, CTX)
    assert.equal(result.ok, true, result.output)
    const lines = result.output.split("\n")
    assert.equal(lines[0], "batch 4 memory_pin: 2 ok, 2 failed")
    assert.ok(lines.includes(`${first.id}: pinned=true state=raw`), result.output)
    assert.ok(lines.includes(`${second.id}: pinned=true state=raw`), result.output)
    assert.ok(lines.some((line) => line.includes(`no memory mem-ghost`)), result.output)
    assert.ok(lines.some((line) => line.includes(`memory ${dead.id} is deleted`)), result.output)
    assert.equal(getMemory(db, first.id)?.pinned, true)
    assert.equal(getMemory(db, second.id)?.pinned, true)
    const allFail = await tool.execute({ ids: ["mem-a", "mem-b"] }, CTX)
    assert.equal(allFail.ok, false)
    assert.match(allFail.output, /^batch 2 memory_pin: 0 ok, 2 failed/)
  } finally {
    db.close()
  }
})

test("memory_pin keeps single id output and validates batches", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const row = addMemory(db, { text: "单条钉住测试" }).memory
    const tool = createMemoryPinTool({ db })
    const single = await tool.execute({ id: row.id }, CTX)
    assert.equal(single.ok, true, single.output)
    assert.deepEqual(JSON.parse(single.output), { id: row.id, pinned: true, state: "raw" })
    const missing = await tool.execute({ id: "mem-nope" }, CTX)
    assert.equal(missing.ok, false)
    assert.equal(missing.output, "no memory mem-nope")
    const dead = addMemory(db, { text: "删除状态测试" }).memory
    setMemoryState(db, dead.id, "deleted")
    const deleted = await tool.execute({ id: dead.id }, CTX)
    assert.equal(deleted.output, `memory ${dead.id} is deleted`)
    const empty = await tool.execute({}, CTX)
    assert.equal(empty.ok, false)
    assert.equal(empty.output, "memory_pin requires an id or ids")
    const blank = await tool.execute({ id: "   " }, CTX)
    assert.equal(blank.ok, false)
    assert.equal(blank.output, "memory_pin requires an id or ids")
    const atHard = await tool.execute(
      { ids: Array.from({ length: MEMORY_PIN_BATCH_MAX_HARD }, (_, index) => `mem-${index}`) },
      CTX,
    )
    assert.match(
      atHard.output,
      new RegExp(`^batch ${MEMORY_PIN_BATCH_MAX_HARD} memory_pin: 0 ok, ${MEMORY_PIN_BATCH_MAX_HARD} failed`),
    )
    const overflowCount = MEMORY_PIN_BATCH_MAX_HARD + 1
    const overflow = await tool.execute(
      { ids: Array.from({ length: overflowCount }, (_, index) => `mem-${index}`) },
      CTX,
    )
    assert.equal(overflow.ok, false)
    assert.match(
      overflow.output,
      new RegExp(
        `memory_pin: ids 当前 ${overflowCount} 项，超过上限（提示上限 ${MEMORY_PIN_BATCH_MAX} 项，实际可接受至 ${MEMORY_PIN_BATCH_MAX_HARD} 项；超出 1 项）`,
      ),
    )
    assert.match(
      overflow.output,
      new RegExp(`has ${overflowCount} entries, hint max ${MEMORY_PIN_BATCH_MAX}, hard max ${MEMORY_PIN_BATCH_MAX_HARD}`),
    )
    assert.match(overflow.output, new RegExp(`请保留最重要的 ≤${MEMORY_PIN_BATCH_MAX} 项（容错上限 ${MEMORY_PIN_BATCH_MAX_HARD} 项`))
    const badPinned = await tool.execute({ ids: [row.id], pinned: "yes" }, CTX)
    assert.equal(badPinned.ok, false)
    assert.equal(badPinned.output, "memory_pin requires pinned to be true or false")
  } finally {
    db.close()
  }
})

test("view_image queues batches with partial failure isolation and keeps single output", async () => {
  const home = tempHome("ctrl-view-batch-")
  const first = writePng(home, "one.png")
  const second = writePng(home, "two.png")
  const attachments = new ImageAttachments()
  const tool = createViewImageTool({ agentHome: home, sessionId: "main", attachments })
  const single = await tool.execute({ path: first }, CTX)
  assert.equal(single.ok, true, single.output)
  assert.equal(single.output, `attached ${first} — you will see it on the next step`)
  assert.equal(attachments.queued("main"), 1)

  const missing = path.join(home, "ghost.png")
  const batch = await tool.execute({ paths: [second, missing, first] }, CTX)
  assert.equal(batch.ok, true, batch.output)
  const lines = batch.output.split("\n")
  assert.equal(lines[0], "batch 3 view_image: 2 ok, 1 failed")
  assert.ok(lines.includes(`attached ${second} — you will see it on the next step`), batch.output)
  assert.ok(lines.includes(`attached ${first} — you will see it on the next step`), batch.output)
  assert.ok(lines.some((line) => line.includes("no such file")), batch.output)
  assert.equal(attachments.queued("main"), 3)
})

test("view_image rejects overflow and empty calls while isolating invalid paths", async () => {
  const home = tempHome("ctrl-view-batch-bad-")
  const tool = createViewImageTool({
    agentHome: home,
    sessionId: "main",
    attachments: new ImageAttachments(),
  })
  const empty = await tool.execute({}, CTX)
  assert.equal(empty.ok, false)
  assert.equal(empty.output, "view_image requires path or paths")
  const hardPaths = Array.from({ length: VIEW_IMAGE_BATCH_MAX_HARD }, (_, index) =>
    writePng(home, `edge-${index}.png`),
  )
  const atHard = await tool.execute({ paths: hardPaths }, CTX)
  assert.equal(atHard.ok, true, atHard.output)
  assert.match(
    atHard.output,
    new RegExp(`^batch ${VIEW_IMAGE_BATCH_MAX_HARD} view_image: ${VIEW_IMAGE_BATCH_MAX_HARD} ok, 0 failed`),
  )
  const overflowCount = VIEW_IMAGE_BATCH_MAX_HARD + 1
  const overflow = await tool.execute(
    {
      paths: Array.from({ length: overflowCount }, (_, index) => path.join(home, `${index}.png`)),
    },
    CTX,
  )
  assert.equal(overflow.ok, false)
  assert.match(
    overflow.output,
    new RegExp(
      `view_image: paths 收到 当前 ${overflowCount} 项，超过上限（提示上限 ${VIEW_IMAGE_BATCH_MAX} 项，实际可接受至 ${VIEW_IMAGE_BATCH_MAX_HARD} 项；超出 1 项）`,
    ),
  )
  assert.match(
    overflow.output,
    new RegExp(`has ${overflowCount} entries, hint max ${VIEW_IMAGE_BATCH_MAX}, hard max ${VIEW_IMAGE_BATCH_MAX_HARD}`),
  )
  assert.match(
    overflow.output,
    new RegExp(`请减少到 ≤${VIEW_IMAGE_BATCH_MAX} 项（容错上限 ${VIEW_IMAGE_BATCH_MAX_HARD} 项`),
  )
  const result = await tool.execute({ paths: ["relative.png", path.join(home, "missing.png")] }, CTX)
  assert.equal(result.ok, false)
  assert.match(result.output, /^batch 2 view_image: 0 ok, 2 failed/)
  assert.match(result.output, /absolute path/)
  assert.match(result.output, /no such file/)
})

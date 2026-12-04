import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { LIVE_KEEP_RECENT_TOKENS } from "../../src/engine/sdk-agent.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import { createSearchContextTool } from "../../src/memory/tools.ts"
import type { ToolContext } from "../../src/engine/durable.ts"
import { COMPACTION_RESERVE_TOKENS, MAX_SEARCH_CHARS } from "../../src/settings/defaults.ts"
import { compactionBudgetFor } from "../../src/settings/models.ts"
import { SETTING_SPECS } from "../../src/settings/registry.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

const BODY = Array.from({ length: 400 }, (_, index) => `line ${index} the assertion text`).join("\n")

interface Bag {
  index: ReturnType<typeof createMemoryIndex>
  seq: number
}

async function open(body: string): Promise<Bag> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-search-offset-"))
  dirs.push(home)
  const eventsFile = path.join(home, "sessions", "main", "events.jsonl")
  await mkdir(path.dirname(eventsFile), { recursive: true })
  const records = [
    { id: "evt-0", seq: 0, ts: "2026-11-20T07:50:00.000Z", type: "user_message", data: { text: "the big one" } },
    { id: "evt-1", seq: 1, ts: "2026-11-20T07:51:00.000Z", type: "tool_result", data: { callId: "c1", name: "bash", ok: true, output: body } },
  ]
  await writeFile(eventsFile, records.map((record) => `${JSON.stringify(record)}\n`).join(""), "utf8")
  const index = createMemoryIndex({ agentHome: home, eventsFile, warn: () => undefined })
  index.importEvents()
  return { index, seq: 1 }
}

function context(): ToolContext {
  return { cwd: "/w", allowBash: false, timeoutMs: 1_000, maxOutputChars: 8_000 }
}

function nextOffset(text: string): number | undefined {
  const match = /read on with offset=(\d+)/u.exec(text)
  return match === null ? undefined : Number(match[1])
}

test("one cut event can be read in pieces with the offset the tail names", async () => {
  const bag = await open(BODY)
  try {
    const tool = createSearchContextTool({ index: bag.index })
    const pages: string[] = []
    let offset = 0
    for (let pass = 0; pass < 20; pass += 1) {
      const result = await tool.execute({ query: "", seq: bag.seq, offset }, context())
      assert.equal(result.ok, true)
      assert.ok(result.output.length <= MAX_SEARCH_CHARS, `page ${pass} is ${result.output.length} chars`)
      pages.push(result.output)
      const next = nextOffset(result.output)
      if (next === undefined) break
      assert.match(result.output, /\d+ chars left from offset \d+/u, "the tail says how much is left")
      offset = next
    }
    const joined = pages.map((page) => page.replace(/\n…\(\d+ chars left from offset \d+; read on with offset=\d+\)$/u, "")).join("")
    assert.ok(pages.length >= 3, `the read needed ${pages.length} pages`)
    assert.equal(joined, `[2026-11-20 07:51:00 seq 1 tool_result] ${BODY}`, "the pages add up to the whole event, byte for byte")
  } finally {
    bag.index.close()
  }
})

test("the first page of a small event is the untouched line, with no offset tail", async () => {
  const bag = await open("a short tool result")
  try {
    const tool = createSearchContextTool({ index: bag.index })
    const result = await tool.execute({ query: "", seq: bag.seq }, context())
    assert.equal(result.output, "[2026-11-20 07:51:00 seq 1 tool_result] a short tool result")
  } finally {
    bag.index.close()
  }
})

test("an offset past the end says so instead of returning an empty page", async () => {
  const bag = await open(BODY)
  try {
    const tool = createSearchContextTool({ index: bag.index })
    const result = await tool.execute({ query: "", seq: bag.seq, offset: 99_999 }, context())
    assert.match(result.output, /^offset 99999 is past the end: seq 1 has \d+ chars$/u)
  } finally {
    bag.index.close()
  }
})

test("a non-integer or negative offset is refused instead of silently reading page zero", async () => {
  const bag = await open(BODY)
  try {
    const tool = createSearchContextTool({ index: bag.index })
    for (const offset of [1.5, -1, "abc", null]) {
      const result = await tool.execute({ query: "", seq: bag.seq, offset }, context())
      assert.equal(result.ok, false, `offset=${String(offset)} must fail`)
      assert.match(result.output, /offset must be a non-negative integer/u)
    }
    const zero = await tool.execute({ query: "", seq: bag.seq, offset: 0 }, context())
    assert.equal(zero.ok, true, zero.output)
    assert.match(zero.output, /^\[2026-11-20 07:51:00 seq 1 tool_result\] line 0 the assertion text/u)
  } finally {
    bag.index.close()
  }
})

test("the offset parameter says in its own words that it finishes a cut output", async () => {
  const bag = await open("x")
  try {
    const tool = createSearchContextTool({ index: bag.index })
    const properties = tool.parameters.properties as Record<string, { type?: string; minimum?: number; description?: string }>
    assert.equal(properties.offset?.type, "integer")
    assert.equal(properties.offset?.minimum, 0)
    assert.match(properties.offset?.description ?? "", /offset/u)
    assert.match(properties.offset?.description ?? "", /pieces|finish reading an output that was cut/u)
  } finally {
    bag.index.close()
  }
})

test("the reserve default stays at 600k so compaction triggers at 400k of a 1M window", () => {
  assert.equal(COMPACTION_RESERVE_TOKENS, 600_000)
  const spec = SETTING_SPECS.find((entry) => entry.key === "compactionReserveTokens")
  assert.ok(spec, "the setting still exists")
  assert.equal(spec?.fallback(), 600_000)
  const budget = compactionBudgetFor("workbuddy/deepseek-v4.1-flash", COMPACTION_RESERVE_TOKENS)
  assert.equal(budget.contextWindow, 1_000_000)
  assert.equal(budget.reserveTokens, 600_000)
  assert.equal(budget.triggerTokens, 400_000)
})

test("a live turn keeps sixty thousand recent tokens, still clamped by the model's own 15%", () => {
  assert.equal(LIVE_KEEP_RECENT_TOKENS, 60_000)
  const wide = compactionBudgetFor("workbuddy/deepseek-v4.1-flash", COMPACTION_RESERVE_TOKENS)
  assert.equal(Math.min(wide.keepRecentTokens, LIVE_KEEP_RECENT_TOKENS), 60_000)
  const narrow = compactionBudgetFor("gpt-4o", COMPACTION_RESERVE_TOKENS)
  assert.equal(narrow.keepRecentTokens, 19_200)
  assert.equal(Math.min(narrow.keepRecentTokens, LIVE_KEEP_RECENT_TOKENS), 19_200, "a smaller window keeps its own clamp")
})

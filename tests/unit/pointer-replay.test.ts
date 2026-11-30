import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { buildHistoryWithStats, replayToolResult, toolResultPointer } from "../../src/engine/sdk-agent.ts"
import type { SessionEvent } from "../../src/engine/types.ts"
import { createSearchContextTool } from "../../src/memory/tools.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import { clearSettingsCache, getIntSetting } from "../../src/settings/settings.ts"

const dirs: string[] = []

function context() {
  return { cwd: "/w", allowBash: false, timeoutMs: 1_000, maxOutputChars: 8_000 }
}

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

function event(seq: number, type: string, data: unknown): SessionEvent {
  return { seq, ts: "2026-11-30T00:00:00.000Z", type, data } as SessionEvent
}

function textOf(message: { content: unknown } | undefined): string {
  if (message === undefined) return ""
  if (typeof message.content === "string") return message.content
  const parts = Array.isArray(message.content) ? message.content : []
  return parts.map((part) => (part as { text?: string }).text ?? "").join("")
}

const BIG = `${"HEAD-LINE\n".repeat(80)}${"TAIL-LINE\n".repeat(80)}`

function turns(count: number, startSeq: number, output: string): SessionEvent[] {
  const events: SessionEvent[] = []
  let seq = startSeq
  for (let index = 0; index < count; index += 1) {
    events.push(event(seq, "user_message", { text: `question ${index}` }))
    events.push(
      event(seq + 1, "assistant_message", { text: "working", toolCalls: [{ callId: `c${index}`, name: "read", args: {} }] }),
    )
    events.push(event(seq + 2, "tool_result", { callId: `c${index}`, name: "read", ok: true, output }))
    seq += 3
  }
  return events
}

test("the newest three turns keep the real tool output", () => {
  const history = buildHistoryWithStats(turns(4, 1, BIG)).history
  const results = history.filter((item) => item.message.role === "toolResult").map((item) => textOf(item.message))
  assert.equal(results.length, 4)
  for (const kept of results.slice(1)) {
    assert.match(kept, /HEAD-LINE/u, "the live turns still carry the output")
    assert.doesNotMatch(kept, /tool_result seq=/u)
  }
  assert.match(results[0] ?? "", /tool_result seq=3 read ok=true/u, "only the turn older than three is pointered")
  assert.doesNotMatch(results[0] ?? "", /TAIL-LINE/u, "the raw body is gone from the replay")
})

test("the pointer names the seq, the tool and the exact byte count", () => {
  const history = buildHistoryWithStats(turns(4, 1, BIG)).history
  const first = textOf(history.find((item) => item.message.role === "toolResult")?.message)
  const bytes = Buffer.byteLength(BIG, "utf8")
  assert.equal(first, `[tool_result seq=3 read ok=true ${bytes} bytes — use search_context(query="", seq=3) to retrieve the full output]`)
  assert.equal(first, toolResultPointer({ seq: 3, name: "read", ok: true, bytes }))
  const again = buildHistoryWithStats(turns(4, 1, BIG)).history
  assert.equal(textOf(again.find((item) => item.message.role === "toolResult")?.message), first, "byte stable")
})

test("a short old result stays readable, a failed one is marked", () => {
  const events: SessionEvent[] = [
    ...turns(3, 1, "ok"),
    event(10, "user_message", { text: "fourth" }),
    event(11, "assistant_message", { text: "calling", toolCalls: [{ callId: "c9", name: "read", args: {} }] }),
    event(12, "tool_result", { callId: "c9", name: "read", ok: true, output: "tiny" }),
  ]
  const results = buildHistoryWithStats(events)
    .history.filter((item) => item.message.role === "toolResult")
    .map((item) => textOf(item.message))
  assert.deepEqual(results, ["ok", "ok", "ok", "tiny"], "a short old result is not worth a pointer")
  const failed = replayToolResult(BIG, 7, 9, "bash", false)
  assert.match(failed, /seq=7 bash ok=false/u)
})

test("the pointer only fires past the configured replay cap or the floor", () => {
  const cap = getIntSetting("replayToolChars")
  clearSettingsCache()
  const small = "x".repeat(300)
  assert.equal(replayToolResult(small, 5, 9, "read", true), small, "below the floor nothing is folded")
  const justOver = "x".repeat(cap + 1)
  assert.match(replayToolResult(justOver, 5, 9, "read", true), /tool_result seq=5/u)
  assert.equal(replayToolResult(justOver, 5, 0, "read", true), replayToolResult(justOver, 5, 0, "read", true))
  assert.doesNotMatch(replayToolResult(justOver, 5, 0, "read", true), /tool_result seq=/u, "a live turn still truncates instead")
})

test("search_context reads a pointered tool result back verbatim", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-pointer-replay-"))
  dirs.push(home)
  const eventsFile = path.join(home, "events.jsonl")
  const lines = [
    { id: "a", seq: 1, ts: "2026-11-30T00:00:00.000Z", type: "user_message", data: { text: "run it" } },
    {
      id: "b",
      seq: 2,
      ts: "2026-11-30T00:00:01.000Z",
      type: "tool_result",
      data: { callId: "c1", name: "bash", ok: true, output: "FULL-BODY line one\nFULL-BODY line two" },
    },
  ]
  await writeFile(eventsFile, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8")
  const index = createMemoryIndex({ agentHome: home, eventsFile })
  try {
    const tool = createSearchContextTool({ index })
    const properties = tool.parameters.properties as Record<string, { type?: string } | undefined>
    assert.equal(properties.seq?.type, "integer", "seq is an extra argument on the existing tool")
    assert.deepEqual(tool.parameters.required, ["query"], "the locked required list does not move")
    const fetched = await tool.execute({ query: "", seq: 2 }, context())
    assert.equal(fetched.ok, true)
    assert.match(fetched.output, /^\[2026-11-30 00:00:01 seq 2 tool_result\] /u)
    assert.match(fetched.output, /FULL-BODY line one\nFULL-BODY line two/u, "the original output comes back unflattened")
    const missing = await tool.execute({ query: "", seq: 99 }, context())
    assert.deepEqual(missing, { ok: true, output: "no event at seq 99" })
    const nothing = await tool.execute({ query: "" }, context())
    assert.deepEqual(nothing, { ok: true, output: "search_context needs a non-empty query or a seq" })
    const stillSearches = await tool.execute({ query: "run" }, context())
    assert.match(stillSearches.output, /seq 1 user/u, "plain queries are untouched")
  } finally {
    index.close()
  }
})

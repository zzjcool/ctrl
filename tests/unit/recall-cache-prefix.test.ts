import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  RECALL_BLOCK_MAX_CHARS,
  REPLAY_TOOL_CHARS,
  buildHistory,
  renderMemories,
  replayToolOutput,
} from "../../src/engine/sdk-agent.ts"
import type { SessionEvent } from "../../src/engine/types.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const source = readFileSync(path.join(repoRoot, "src/engine/sdk-agent.ts"), "utf8")

function textOf(message: { content: unknown } | undefined): string {
  if (message === undefined) return ""
  if (typeof message.content === "string") return message.content
  const parts = Array.isArray(message.content) ? message.content : []
  return parts.map((part) => (part as { text?: string }).text ?? "").join("")
}

function event(seq: number, type: string, data: unknown): SessionEvent {
  return { seq, ts: "2026-11-23T00:00:00.000Z", type, data } as SessionEvent
}

test("recalled memory rides on the user message, not on the system prompt", () => {
  const history = buildHistory([
    event(1, "user_message", { text: "今天天气如何" }),
    event(2, "memory_recall", { memoryIds: ["m1"], query: "今天天气如何", text: "Recalled memory:\n- [fact; m1] 用户住在杭州" }),
  ])
  assert.equal(history.length, 1, "the recall must not become its own message")
  const message = history[0]?.message
  assert.equal(message?.role, "user")
  const content = textOf(message)
  assert.match(content, /今天天气如何/, "the user text must survive")
  assert.match(content, /用户住在杭州/, "the recall must be carried with it")
})

test("a recall without text leaves the user message untouched", () => {
  const history = buildHistory([
    event(1, "user_message", { text: "老日志" }),
    event(2, "memory_recall", { memoryIds: [], query: "老日志" }),
  ])
  assert.equal(textOf(history[0]?.message), "老日志")
})

test("the system prompt never carries recalled memory again", () => {
  assert.doesNotMatch(source, /appendSystemPrompt/, "the recall block must not be appended to the system prompt")
  const recall = source.slice(source.indexOf("function recallInto"), source.indexOf("function buildToolContext"))
  assert.match(recall, /text: block/, "the rendered block must be stored on the event so history can replay it")
})

test("two turns with different recollections share the same message prefix", () => {
  const first = buildHistory([
    event(1, "user_message", { text: "问题一" }),
    event(2, "memory_recall", { memoryIds: ["a"], query: "问题一", text: "Recalled memory:\n- [fact; a] 记忆 A" }),
  ])
  const second = buildHistory([
    event(1, "user_message", { text: "问题一" }),
    event(2, "memory_recall", { memoryIds: ["a"], query: "问题一", text: "Recalled memory:\n- [fact; a] 记忆 A" }),
    event(3, "assistant_message", { text: "回答一", toolCalls: [] }),
    event(4, "user_message", { text: "问题二" }),
    event(5, "memory_recall", { memoryIds: ["b"], query: "问题二", text: "Recalled memory:\n- [fact; b] 记忆 B" }),
  ])
  assert.equal(second.length, 3)
  assert.equal(textOf(second[0]?.message), textOf(first[0]?.message), "the cached prefix must be identical for the replayed turns")
  assert.equal(second[0]?.message.role, first[0]?.message.role)
  const secondContent = textOf(second[2]?.message)
  assert.match(secondContent, /记忆 B/, "the new turn gets its own recall")
})

test("a long tool result is truncated when replayed, and keeps its tail", () => {
  const body = `${"HEAD-LINE\n".repeat(600)}${"TAIL-LINE\n".repeat(200)}`
  const replayed = replayToolOutput(body)
  assert.ok(replayed.length <= REPLAY_TOOL_CHARS + 200, "the replay must stay near the cap")
  assert.match(replayed, /HEAD-LINE/, "the beginning is kept")
  assert.match(replayed, /TAIL-LINE/, "the end is kept, that is where the result usually lands")
  assert.match(replayed, /truncated [\d,]+ chars/, "the model must be told what it lost")
})

test("a short tool result is replayed untouched", () => {
  assert.equal(replayToolOutput("job 20261123T000000Z-abc exited 0"), "job 20261123T000000Z-abc exited 0")
})

test("history replays truncated tool output so the cached prefix stays small", () => {
  const big = "x".repeat(9000)
  const history = buildHistory([
    event(1, "user_message", { text: "poll the job" }),
    event(2, "assistant_message", { text: "", toolCalls: [{ id: "c1", name: "job_status", arguments: {} }] }),
    event(3, "tool_result", { callId: "c1", name: "job_status", ok: true, output: big }),
  ])
  const replayed = textOf(history[2]?.message)
  assert.ok(replayed.length < big.length / 3, "the replayed history must not carry the whole job log")
  assert.match(replayed, /truncated/)
})

test("the recalled memory block never exceeds the cap, and names what it withheld", () => {
  const hits = Array.from({ length: 8 }, (_, index) => ({
    entry: { id: `mem-${index}`, kind: "lesson", text: "很长的记忆内容".repeat(60) },
    score: 10 - index,
  })) as never[]
  const block = renderMemories(hits)
  assert.ok(block.length <= RECALL_BLOCK_MAX_CHARS + 120, `block too long: ${block.length}`)
  assert.match(block, /^Recalled memory:/, "the heading stays")
  assert.match(block, /more withheld; use search_context/, "the model must be told to search when it needs more")
})

test("a single short memory passes through untouched", () => {
  const block = renderMemories([{ entry: { id: "m1", kind: "fact", text: "端口是 7333" }, score: 9 }] as never[])
  assert.equal(block, "Recalled memory:\n- [fact; m1] 端口是 7333")
})

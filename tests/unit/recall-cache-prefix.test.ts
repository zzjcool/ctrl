import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { buildHistory } from "../../src/engine/sdk-agent.ts"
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
  assert.deepEqual(second[0], first[0], "the cached prefix must be byte identical for the replayed turns")
  const secondContent = textOf(second[2]?.message)
  assert.match(secondContent, /记忆 B/, "the new turn gets its own recall")
})

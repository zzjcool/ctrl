import assert from "node:assert/strict"
import { mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  FOCUS_ACTIVITY_DEFAULT_LIMIT,
  FOCUS_ACTIVITY_MAX_LIMIT,
  readFocusSessionActivity,
  readFocusSessionLog,
} from "../../src/runtime/focus-session-log.ts"
import { rmTree } from "../support/scratch.ts"

function jsonl(lines: unknown[]): string {
  return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`
}

function assistant(id: string, timestamp: string, content: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp,
    message: {
      role: "assistant",
      content,
      api: "openai-responses",
      provider: "any-endpoint",
      model: "any-endpoint/model-a",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      stopReason: "toolUse",
      timestamp: 1,
      ...extra,
    },
  }
}

function toolResult(id: string, timestamp: string, toolName: string, text: string, isError = false): Record<string, unknown> {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp,
    message: {
      role: "toolResult",
      toolCallId: "call-1",
      toolName,
      content: [{ type: "text", text }],
      isError,
      timestamp: 1,
    },
  }
}

const REAL_LOG = [
  { type: "session", version: 3, id: "s1", timestamp: "2026-12-14T16:21:21.347Z", cwd: "/work" },
  { type: "model_change", id: "e1", parentId: null, timestamp: "2026-12-14T16:21:21.349Z", provider: "any-endpoint", modelId: "workbuddy/deepseek-v4.1-flash" },
  { type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-14T16:21:43.857Z", message: { role: "system", content: "", sections: { tools: "big" }, timestamp: 1 } },
  { type: "message", id: "e3", parentId: "e2", timestamp: "2026-12-14T16:21:44.000Z", message: { role: "user", content: [{ type: "text", text: "开始执行目标：把页面做好" }], timestamp: 1 } },
  assistant("e4", "2026-12-14T16:21:50.481Z", [
    { type: "thinking", thinking: "先看现状" },
    { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls -la" } },
  ], { usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 0 }, model: "any-endpoint/model-a" }),
  toolResult("e5", "2026-12-14T16:21:50.519Z", "bash", "ok"),
  assistant("e6", "2026-12-14T16:22:00.000Z", [{ type: "text", text: "做完了" }], {
    usage: { input: 200, output: 40, cacheRead: 0, cacheWrite: 0 },
    model: "any-endpoint/model-a",
    responseModel: "any-endpoint/model-b",
    stopReason: "stop",
  }),
  toolResult("e7", "2026-12-14T16:22:01.000Z", "read", "文件不存在", true),
  assistant("e8", "2026-12-14T16:22:02.000Z", [], { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, stopReason: "aborted" }),
]

test("remote tool result details backfill machine location onto the tool call and result", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-log-location-"))
  try {
    const file = path.join(root, "s.jsonl")
    const result = toolResult("e2", "2026-12-14T16:21:50.519Z", "bash", "ok")
    const message = result.message as Record<string, unknown>
    message.details = { ctrlLocation: { machineId: "mach-1", machineName: "dev-box", cwd: "/srv/app" } }
    await writeFile(file, jsonl([
      assistant("e1", "2026-12-14T16:21:50.481Z", [
        { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } },
      ]),
      result,
    ]))
    const log = readFocusSessionLog(root)
    assert.equal(log.activity.length, 2)
    for (const entry of log.activity) {
      assert.equal(entry.machineId, "mach-1")
      assert.equal(entry.machineName, "dev-box")
      assert.equal(entry.cwd, "/srv/app")
    }
    assert.equal(readFocusSessionLog(root, 1).activity[0]?.machineId, "mach-1")
  } finally {
    await rmTree(root)
  }
})

test("a missing directory or an empty one reads as no activity and zero usage", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-log-empty-"))
  try {
    const missing = readFocusSessionLog(path.join(root, "nope"))
    assert.deepEqual(missing.activity, [])
    assert.deepEqual(missing.usage, { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, steps: 0 })
    assert.equal(missing.model, undefined)
    await mkdir(path.join(root, "empty"), { recursive: true })
    await writeFile(path.join(root, "empty", "notes.txt"), "not a session")
    const empty = readFocusSessionLog(path.join(root, "empty"))
    assert.deepEqual(empty.activity, [])
    assert.equal(readFocusSessionLog("").activity.length, 0)
    assert.equal(readFocusSessionLog(undefined).activity.length, 0)
  } finally {
    await rmTree(root)
  }
})

test("a real pi session jsonl yields the structured activity timeline, model and usage", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-log-real-"))
  try {
    await writeFile(path.join(root, "2026-12-14T16-21-21-347Z_s1.jsonl"), jsonl(REAL_LOG))
    const log = readFocusSessionLog(root)
    assert.deepEqual(
      log.activity.map((entry) => entry.kind),
      ["user", "thinking", "tool_call", "tool_result", "text", "tool_result"],
    )
    assert.equal(log.activity[0]?.text, "开始执行目标：把页面做好")
    assert.equal(log.activity[1]?.text, "先看现状")
    assert.equal(log.activity[1]?.ts, "2026-12-14T16:21:50.481Z")
    assert.equal(log.activity[2]?.toolName, "bash")
    assert.equal(log.activity[2]?.args, '{"command":"ls -la"}')
    assert.equal(log.activity[3]?.toolName, "bash")
    assert.equal(log.activity[3]?.text, "ok")
    assert.equal(log.activity[3]?.isError, undefined)
    assert.equal(log.activity[4]?.text, "做完了")
    assert.equal(log.activity[5]?.isError, true)
    assert.equal(log.model, "any-endpoint/model-b")
    assert.deepEqual(log.usage, { calls: 2, promptTokens: 300, completionTokens: 60, cachedTokens: 30, steps: 2 })
    assert.equal(readFocusSessionActivity(root).length, 6)
  } finally {
    await rmTree(root)
  }
})

test("long text and arguments are clipped so a phone never receives a raw log dump", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-log-clip-"))
  try {
    const thinking = "想".repeat(700)
    const args = `${"x".repeat(300)}\n${"y".repeat(300)}`
    const lines = [
      assistant("c1", "2026-12-14T16:21:50.481Z", [
        { type: "thinking", thinking },
        { type: "toolCall", id: "call-1", name: "bash", arguments: { command: args } },
      ], { usage: { input: 5, output: 7, cacheRead: 0, cacheWrite: 0 } }),
      toolResult("c2", "2026-12-14T16:21:51.000Z", "bash", "结".repeat(900)),
    ]
    await writeFile(path.join(root, "s.jsonl"), jsonl(lines))
    const log = readFocusSessionLog(root)
    const thinkingEntry = log.activity.find((entry) => entry.kind === "thinking")
    const callEntry = log.activity.find((entry) => entry.kind === "tool_call")
    const resultEntry = log.activity.find((entry) => entry.kind === "tool_result")
    assert.ok(thinkingEntry?.text !== undefined)
    assert.ok(thinkingEntry.text.length <= 400, `thinking stays bounded: ${thinkingEntry.text.length}`)
    assert.ok(thinkingEntry.text.endsWith("…"))
    assert.ok(callEntry?.args !== undefined)
    assert.ok(callEntry.args.length <= 160, `args stay bounded: ${callEntry.args.length}`)
    assert.equal(/[\n\r]/u.test(callEntry.args), false, "args are compressed to one line")
    assert.ok(resultEntry?.text !== undefined)
    assert.ok(resultEntry.text.length <= 400)
  } finally {
    await rmTree(root)
  }
})

test("the newest jsonl wins and the limit keeps the tail of the timeline", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-log-limit-"))
  try {
    const oldFile = path.join(root, "old.jsonl")
    const newFile = path.join(root, "new.jsonl")
    await writeFile(oldFile, jsonl([{ type: "message", timestamp: "2026-12-14T16:00:00.000Z", message: { role: "user", content: "旧文件" } }]))
    const lines: unknown[] = []
    for (let index = 1; index <= 120; index += 1) {
      lines.push({ type: "message", timestamp: "2026-12-14T16:00:00.000Z", message: { role: "user", content: `第 ${index} 条` } })
    }
    await writeFile(newFile, jsonl(lines))
    await utimes(oldFile, new Date("2026-12-14T16:00:00.000Z"), new Date("2026-12-14T16:00:00.000Z"))
    await utimes(newFile, new Date("2026-12-14T17:00:00.000Z"), new Date("2026-12-14T17:00:00.000Z"))
    const fallback = readFocusSessionLog(root)
    assert.equal(fallback.activity.length, FOCUS_ACTIVITY_DEFAULT_LIMIT)
    assert.equal(fallback.activity.at(-1)?.text, "第 120 条")
    assert.equal(fallback.activity.at(0)?.text, "第 81 条")
    const five = readFocusSessionLog(root, 5)
    assert.deepEqual(five.activity.map((entry) => entry.text), ["第 116 条", "第 117 条", "第 118 条", "第 119 条", "第 120 条"])
    assert.equal(readFocusSessionLog(root, 999).activity.length, FOCUS_ACTIVITY_MAX_LIMIT)
    assert.equal(readFocusSessionLog(root, 0).activity.length, FOCUS_ACTIVITY_DEFAULT_LIMIT)
  } finally {
    await rmTree(root)
  }
})

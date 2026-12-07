import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { createSession, runAgent } from "../../src/engine/durable.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { MEMORY_CATALOGUE_MAX_CHARS, memoryCatalogueLine } from "../../src/memory/recall.ts"
import { composePromptTail, stripPromptTail } from "../../src/memory/prompt-tail.ts"
import { agentSystemPrompt, toolNamesForPrompt } from "../../src/server/routes.ts"

const homes: string[] = []

after(async () => {
  for (const home of homes) await rm(home, { recursive: true, force: true })
})

function zero() {
  return { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
}

function reply(text: string): LlmResponse {
  return { text, toolCalls: [], usage: zero(), finishReason: "stop" }
}

function textOf(message: { content: unknown } | undefined): string {
  if (message === undefined) return ""
  if (typeof message.content === "string") return message.content
  const parts = Array.isArray(message.content) ? message.content : []
  return parts.map((part) => (part as { text?: string }).text ?? "").join("")
}

function library(rows: Array<{ kind: string; text: string }>): ReturnType<typeof openMemoryDb> {
  const db = openMemoryDb(":memory:")
  for (const [index, row] of rows.entries()) {
    addMemory(db, { kind: row.kind, text: row.text, now: new Date(Date.parse("2026-03-01T00:00:00.000Z") + index * 1000) })
  }
  return db
}

test("the catalogue line counts the library per kind and names the raw backlog", () => {
  const db = library([
    { kind: "lesson", text: "第一条经验" },
    { kind: "lesson", text: "第二条经验" },
    { kind: "fact", text: "一条事实" },
  ])
  try {
    const line = memoryCatalogueLine(db)
    assert.ok(line.startsWith("记忆库："), line)
    assert.match(line, /lesson 2 · fact 1/)
    assert.match(line, /（未整理 3）/)
    assert.match(line, /—— 需要过去的经验时先 recall$/)
    assert.ok(line.length <= MEMORY_CATALOGUE_MAX_CHARS, `the line is ${line.length} chars: ${line}`)
    assert.ok(MEMORY_CATALOGUE_MAX_CHARS <= 200, "the budget stays near one hundred characters")
  } finally {
    db.close()
  }
})

test("an empty library says so instead of printing a blank catalogue", () => {
  const db = openMemoryDb(":memory:")
  try {
    const line = memoryCatalogueLine(db)
    assert.equal(line, "记忆库：还是空的（未整理 0）—— 需要过去的经验时先 recall")
  } finally {
    db.close()
  }
})

test("a library with every kind stays inside the character budget", () => {
  const db = library([
    { kind: "fact", text: "一条事实" },
    { kind: "preference", text: "一条偏好" },
    { kind: "decision", text: "一条决定" },
    { kind: "event", text: "一条事件" },
    { kind: "skill", text: "一条技能" },
    { kind: "lesson", text: "一条经验" },
  ])
  try {
    const line = memoryCatalogueLine(db)
    assert.ok(line.length <= MEMORY_CATALOGUE_MAX_CHARS, `the line is ${line.length} chars: ${line}`)
    assert.match(line, / · …/, "kinds past the fourth fold into an ellipsis")
    assert.ok(line.endsWith("需要过去的经验时先 recall"), line)
  } finally {
    db.close()
  }
})

test("the tail carries the catalogue line and stripping it leaves the question", () => {
  const db = library([{ kind: "lesson", text: "一条经验" }])
  try {
    const line = memoryCatalogueLine(db)
    const tail = composePromptTail([line])
    assert.equal(tail, line)
    assert.equal(stripPromptTail(`问题\n\n${tail}`), "问题")
    assert.equal(stripPromptTail("问题"), "问题")
    const quoted = `这是我自己贴的：\n\n${line}\n\n后面还有话`
    assert.equal(stripPromptTail(quoted), quoted, "a catalogue line that is not the tail stays untouched")
  } finally {
    db.close()
  }
})

test("a turn shows the catalogue to the model and never a recall block", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-catalogue-"))
  homes.push(home)
  const db = library([
    { kind: "lesson", text: "一条经验" },
    { kind: "fact", text: "一条事实" },
  ])
  try {
    const line = memoryCatalogueLine(db)
    const tail = composePromptTail([line])
    const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
    const requests: LlmCompleteRequest[] = []
    const llm = {
      model: "fake-model",
      async complete(req: LlmCompleteRequest): Promise<LlmResponse> {
        requests.push(req)
        return reply("好的")
      },
    }
    await runAgent({
      sessionId: "main",
      input: "上次那个决定是怎么定的",
      session,
      llm,
      tools: [],
      cwd: "/w",
      agentDir: home,
      systemPrompt: agentSystemPrompt({ name: "scout", cwd: "/w" }),
      promptTail: tail,
    })
    const request = requests[0]
    assert.ok(request !== undefined, "the turn must reach the model")
    const users = request.messages.filter((message) => message.role === "user")
    const last = textOf(users.at(-1))
    assert.ok(last.endsWith(line), `the catalogue closes the current turn:\n${last}`)
    const system = textOf(request.messages.find((message) => message.role === "system"))
    assert.equal(system.includes("记忆库："), false, "the catalogue stays out of the cached prefix")
    assert.match(system, /\brecall\b/, "the persona names the tool that brings memories back")
    const whole = request.messages.map((message) => textOf(message)).join("\n")
    assert.equal(whole.includes("Recalled memory:"), false, "no recall block rides into the turn")
    assert.ok(toolNamesForPrompt().includes("recall"), "the prompt inventory advertises recall")
  } finally {
    db.close()
  }
})

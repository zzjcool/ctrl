import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { createSession } from "../../src/engine/durable.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import { agentsMdPath } from "../../src/memory/agents-md.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { writeProfile } from "../../src/memory/profile.ts"
import { focusPromptBlockWithIds, upsertFocus } from "../../src/memory/focus.ts"
import { MEMORY_CATALOGUE_MAX_CHARS, memoryCatalogueLine } from "../../src/memory/recall.ts"
import {
  DEFAULT_PROMPT_TAIL_MAX_CHARS,
  PROMPT_TAIL_AGENTS_MD_TRUNCATION_MARK,
  PROMPT_TAIL_PROFILE_TRUNCATION_MARK,
  composePromptTail,
  stripPromptTail,
} from "../../src/memory/prompt-tail.ts"
import { turnPromptTail } from "../../src/server/agent-routes.ts"
import { agentSystemPrompt, toolNamesForPrompt } from "../../src/server/routes.ts"
import { rmTree } from "../support/scratch.ts"

const homes: string[] = []

after(async () => {
  for (const home of homes) await rmTree(home)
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
    assert.equal(line, "记忆库：lesson 2 · fact 1（未整理 3）—— 需要过去的经验时先 search_context")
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
    assert.equal(line, "记忆库：还是空的（未整理 0）—— 需要过去的经验时先 search_context")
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
    assert.ok(line.endsWith("需要过去的经验时先 search_context"), line)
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
    const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
    const tail = turnPromptTail(home, db, "", session, session.lastSeq())
    const line = memoryCatalogueLine(db)
    const requests: LlmCompleteRequest[] = []
    const llm = {
      model: "fake-model",
      async complete(req: LlmCompleteRequest): Promise<LlmResponse> {
        requests.push(req)
        return reply("好的")
      },
    }
    await runDurableAgent({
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
    assert.match(system, /\brecall\b/, "the persona names recall for shared annotations")
    assert.match(system, /\bsearch_context\b/, "the persona names search_context for raw events")
    const whole = request.messages.map((message) => textOf(message)).join("\n")
    assert.equal(whole.includes("Recalled memory:"), false, "no recall block rides into the turn")
    assert.ok(toolNamesForPrompt().includes("recall"), "the prompt inventory advertises recall")
  } finally {
    db.close()
  }
})

test("the catalogue line closes the tail even when the focus list runs into its cap", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-catalogue-cap-"))
  homes.push(home)
  writeProfile(home, `# 档案\n${"档".repeat(4_000)}\n`)
  await writeFile(agentsMdPath(home), `${"能".repeat(6_500)}\n`, "utf8")
  const db = library([{ kind: "lesson", text: "一条经验" }])
  try {
    for (let index = 0; index < 20; index += 1) {
      upsertFocus(db, { text: `第 ${index} 件事要把尾块撑满，好让裁切真的发生${"长".repeat(220)}`, state: "open" })
    }
    const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
    const tail = turnPromptTail(home, db, focusPromptBlockWithIds(db).block, session, session.lastSeq())
    const line = memoryCatalogueLine(db)
    assert.equal(tail.includes(PROMPT_TAIL_PROFILE_TRUNCATION_MARK), false, "the profile is not injected")
    assert.equal(tail.includes(PROMPT_TAIL_AGENTS_MD_TRUNCATION_MARK), false, "AGENTS.md is not injected")
    assert.equal(tail.includes("档档档"), false)
    assert.equal(tail.includes("能能能"), false)
    assert.match(tail, /more focus items omitted/, "the focus list was clipped")
    assert.equal(tail.split("\n").at(-1), line, "the catalogue line still closes the tail")
    assert.ok(tail.length <= DEFAULT_PROMPT_TAIL_MAX_CHARS, `the tail is ${tail.length} chars`)
  } finally {
    db.close()
  }
})

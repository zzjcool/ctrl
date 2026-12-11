import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import type { LlmCompleteRequest, LlmResponse, SessionEvent } from "../../src/engine/durable.ts"
import { createSession, type Session } from "../../src/engine/durable.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import { buildHistory } from "../../src/engine/sdk-agent.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { readProfile, writeProfile } from "../../src/memory/profile.ts"
import { focusPromptBlock, upsertFocus } from "../../src/memory/focus.ts"
import { FOCUS_PROMPT_HEADING, stripFocusPromptBlock } from "../../src/memory/focus-prompt.ts"
import {
  PROFILE_PROMPT_HEADING,
  composePromptTail,
  renderProfilePromptBlock,
  stripProfilePromptBlock,
  stripPromptTail,
} from "../../src/memory/prompt-tail.ts"
import { buildSystemPrompt } from "../../src/server/routes.ts"

const FIRST = "# 用户\n- 只说中文\n- 在做一个叫 ctrl 的 agent\n"
const SECOND = "# 用户\n- 只写英文\n- 现在在做别的事\n- 多了第三条\n"

const homes: string[] = []

after(async () => {
  for (const home of homes) await rm(home, { recursive: true, force: true })
})

async function newHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-profile-tail-"))
  homes.push(home)
  return home
}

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

function systemOf(request: LlmCompleteRequest): string {
  return textOf(request.messages.find((message) => message.role === "system"))
}

function lastUserOf(request: LlmCompleteRequest): string {
  return textOf(request.messages.filter((message) => message.role === "user").at(-1))
}

function wholeOf(request: LlmCompleteRequest): string {
  return request.messages.map((message) => textOf(message)).join("\n")
}

function event(seq: number, type: string, data: unknown): SessionEvent {
  return { seq, ts: "2026-11-25T00:00:00.000Z", type, data } as SessionEvent
}

function systemPrompt(): string {
  return buildSystemPrompt({ name: "scout", cwd: "/w" })
}

function tailOf(home: string, db?: DatabaseSync): string {
  return composePromptTail([
    renderProfilePromptBlock(readProfile(home) ?? ""),
    db === undefined ? "" : focusPromptBlock(db),
  ])
}

async function turn(home: string, session: Session, input: string, db?: DatabaseSync): Promise<LlmCompleteRequest> {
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
    input,
    session,
    llm,
    tools: [],
    cwd: "/w",
    agentDir: home,
    systemPrompt: systemPrompt(),
    promptTail: tailOf(home, db),
  })
  const first = requests[0]
  assert.ok(first !== undefined, "the turn must reach the model")
  return first
}

test("a dream profile rewrite leaves the system prompt byte for byte identical", async () => {
  const home = await newHome()
  writeProfile(home, FIRST)
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  const before = systemPrompt()
  const firstTurn = await turn(home, session, "第一轮")

  writeProfile(home, SECOND)
  const after = systemPrompt()
  const secondTurn = await turn(home, session, "第二轮")

  assert.equal(
    Buffer.from(after).toString("hex"),
    Buffer.from(before).toString("hex"),
    `a rewritten profile must not move the system prompt:\n--- before ---\n${before}\n--- after ---\n${after}`,
  )
  assert.equal(
    Buffer.from(systemOf(secondTurn)).toString("hex"),
    Buffer.from(systemOf(firstTurn)).toString("hex"),
    "two turns around a dream must send one system prompt",
  )
  assert.doesNotMatch(systemOf(secondTurn), /只说中文|只写英文|ctrl 的 agent/)
  assert.doesNotMatch(systemOf(secondTurn), /长期档案/)

  writeProfile(home, FIRST)
  const thirdTurn = await turn(home, session, "第三轮")
  assert.equal(
    Buffer.from(systemOf(thirdTurn)).toString("hex"),
    Buffer.from(systemOf(firstTurn)).toString("hex"),
    "and so does a rewrite back to the older text",
  )
})

test("the profile still reaches the model on every turn", async () => {
  const home = await newHome()
  writeProfile(home, FIRST)
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  const firstTurn = await turn(home, session, "第一轮")
  writeProfile(home, SECOND)
  const secondTurn = await turn(home, session, "第二轮")

  assert.match(wholeOf(firstTurn), /只说中文/)
  assert.match(wholeOf(secondTurn), /只写英文/, "the rewritten profile must reach the next turn")
  for (const line of SECOND.trim().split("\n")) {
    assert.ok(lastUserOf(secondTurn).includes(line), `the tail must carry the whole profile, missing: ${line}`)
  }
  assert.ok(lastUserOf(secondTurn).includes(PROFILE_PROMPT_HEADING), "the block is labelled")
  assert.equal((wholeOf(secondTurn).match(/只说中文/g) ?? []).length, 0, "the older profile must not linger")
  assert.equal((wholeOf(secondTurn).match(/长期档案/g) ?? []).length, 1, "only the live turn carries a profile block")
})

test("replaying the log strips the profile tails old turns left behind", async () => {
  const home = await newHome()
  writeProfile(home, FIRST)
  const db = openMemoryDb(path.join(home, "memory.db"))
  try {
    upsertFocus(db, { text: "把 profile 搬出 system prompt", state: "doing", evidence: ["tsc"] })
    const tail = tailOf(home, db)
    assert.match(tail, /只说中文/, "the fixture must really carry a profile block")
    assert.match(tail, /以下是你当前的 focus 列表/, "and the focus block too")

    const history = buildHistory([
      event(1, "user_message", { text: `第一轮\n\n${tail}` }),
      event(2, "memory_recall", { memoryIds: ["m0"], query: "第一轮", text: "Recalled memory:\n- [fact; m0] 旧记忆" }),
      event(3, "assistant_message", { text: "回答", toolCalls: [] }),
      event(4, "user_message", { text: `第二轮\n\n${tail}` }),
      event(5, "assistant_message", { text: "回答二", toolCalls: [] }),
    ])
    assert.equal(textOf(history[0]?.message), "第一轮\n\nRecalled memory:\n- [fact; m0] 旧记忆")
    assert.equal(textOf(history[2]?.message), "第二轮")
    const replayed = history.map((item) => textOf(item.message)).join("\n")
    assert.doesNotMatch(replayed, /只说中文/, replayed)
    assert.doesNotMatch(replayed, /长期档案/, replayed)
    assert.doesNotMatch(replayed, /以下是你当前的 focus 列表/, replayed)
  } finally {
    db.close()
  }
})

test("stripping the two tail blocks never eats the other one", async () => {
  const home = await newHome()
  writeProfile(home, FIRST)
  const db = openMemoryDb(path.join(home, "memory.db"))
  try {
    const item = upsertFocus(db, { text: "剥除逻辑不能互相误伤", state: "doing", evidence: ["unit"] })
    const focus = focusPromptBlock(db)
    const profile = renderProfilePromptBlock(FIRST)
    const combined = composePromptTail([profile, focus])
    assert.notEqual(PROFILE_PROMPT_HEADING, FOCUS_PROMPT_HEADING, "the two blocks carry different markers")
    assert.ok(combined.startsWith(profile), "the profile comes first")
    assert.ok(combined.endsWith(focus), "the focus stays closest to the answer")

    assert.equal(stripPromptTail(`问题\n\n${combined}`), "问题")
    assert.equal(stripFocusPromptBlock(`问题\n\n${combined}`), `问题\n\n${profile}`, "focus stripping stops at the profile")
    assert.equal(stripProfilePromptBlock(`问题\n\n${profile}`), "问题")
    assert.equal(stripPromptTail(focus), "")
    assert.equal(stripPromptTail(profile), "")
    assert.equal(stripFocusPromptBlock(focus), "", "the plain focus tail still strips")
    assert.equal(stripPromptTail(`问题\n\n${focus}`), "问题")
    assert.equal(stripPromptTail("普通问题"), "普通问题")

    const quotedProfile = `这是我自己贴的：\n\n${profile}\n\n后面还有话`
    assert.equal(stripPromptTail(quotedProfile), quotedProfile, "a profile block that is not the tail stays untouched")
    const quotedFocus = `${focus}\n\n这句是用户自己写的，不能丢`
    assert.equal(stripPromptTail(quotedFocus), quotedFocus, "a focus block that is not the tail stays untouched")

    const request = await turn(home, createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" }), "现在呢", db)
    const user = lastUserOf(request)
    assert.ok(user.includes(item.id), "the focus rows still reach the model")
    assert.ok(user.includes("只说中文"), "and so does the profile")
    assert.ok(user.indexOf("现在呢") < user.indexOf(PROFILE_PROMPT_HEADING), "the question comes first")
    assert.ok(user.indexOf(PROFILE_PROMPT_HEADING) < user.indexOf(FOCUS_PROMPT_HEADING), "the profile sits before the focus")
  } finally {
    db.close()
  }
})

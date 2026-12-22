import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import type { LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { createSession, type Session } from "../../src/engine/durable.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { writeProfile } from "../../src/memory/profile.ts"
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
import { rmTree } from "../support/scratch.ts"

const FIRST = "# 用户\n- 只说中文\n- 在做一个叫 ctrl 的 agent\n"
const SECOND = "# 用户\n- 只写英文\n- 现在在做别的事\n- 多了第三条\n"

const homes: string[] = []

after(async () => {
  for (const home of homes) await rmTree(home)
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

function systemPrompt(): string {
  return buildSystemPrompt({ name: "scout", cwd: "/w" })
}

function tailOf(home: string, db?: DatabaseSync): string {
  return composePromptTail([db === undefined ? "" : focusPromptBlock(db)])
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
  assert.doesNotMatch(wholeOf(firstTurn), /只说中文/)
  assert.doesNotMatch(wholeOf(secondTurn), /只写英文/)

  writeProfile(home, FIRST)
  const thirdTurn = await turn(home, session, "第三轮")
  assert.equal(
    Buffer.from(systemOf(thirdTurn)).toString("hex"),
    Buffer.from(systemOf(firstTurn)).toString("hex"),
    "and so does a rewrite back to the older text",
  )
})

test("the profile stays out of the turn tail while the earlier turn prefix remains stable", async () => {
  const home = await newHome()
  writeProfile(home, FIRST)
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  const firstTurn = await turn(home, session, "第一轮")
  writeProfile(home, SECOND)
  const secondTurn = await turn(home, session, "第二轮")

  const block = renderProfilePromptBlock(SECOND)
  for (const line of SECOND.trim().split("\n")) {
    assert.ok(block.includes(line), `the module still renders the whole profile, missing: ${line}`)
  }
  assert.ok(block.includes(PROFILE_PROMPT_HEADING), "the module block is labelled")
  assert.doesNotMatch(wholeOf(firstTurn), /只说中文/, "the profile is not injected into the first turn")
  assert.doesNotMatch(wholeOf(secondTurn), /只写英文/, "the rewritten profile is not injected into the next turn")
  assert.equal(lastUserOf(secondTurn).includes(PROFILE_PROMPT_HEADING), false)
  assert.equal(
    JSON.stringify(secondTurn.messages.slice(0, firstTurn.messages.length)),
    JSON.stringify(firstTurn.messages),
    "the earlier turn prefix is byte for byte stable",
  )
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
    assert.equal(user.includes("只说中文"), false, "the profile stays out of the turn tail")
    assert.equal(user.includes(PROFILE_PROMPT_HEADING), false)
    assert.ok(user.indexOf("现在呢") < user.indexOf(FOCUS_PROMPT_HEADING), "the question comes first, the focus last")
  } finally {
    db.close()
  }
})

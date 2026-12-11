import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmCompleteRequest, LlmResponse, SessionEvent, ToolSpec } from "../../src/engine/durable.ts"
import { createSession, type Session } from "../../src/engine/durable.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import { buildHistory } from "../../src/engine/sdk-agent.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { completeFocus, focusPromptBlock, formatFocusLine, upsertFocus, type FocusItem } from "../../src/memory/focus.ts"
import { FOCUS_PROMPT_HEADING, renderFocusPromptBlock, stripFocusPromptBlock } from "../../src/memory/focus-prompt.ts"
import { buildSystemPrompt } from "../../src/server/routes.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

function zero() {
  return { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
}

function reply(text: string): LlmResponse {
  return { text, toolCalls: [], usage: zero(), finishReason: "stop" }
}

function scriptedLlm(responses: LlmResponse[]): {
  llm: { model: string; complete: (req: LlmCompleteRequest) => Promise<LlmResponse> }
  requests: LlmCompleteRequest[]
} {
  const requests: LlmCompleteRequest[] = []
  let index = 0
  return {
    requests,
    llm: {
      model: "fake-model",
      async complete(req) {
        requests.push(req)
        const next = responses[Math.min(index, responses.length - 1)] ?? reply("(no script)")
        index += 1
        return next
      },
    },
  }
}

async function newHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-focus-tail-"))
  dirs.push(home)
  return home
}

async function newSession(cwd = "/w"): Promise<{ home: string; session: Session }> {
  const home = await newHome()
  const session = createSession({ sessionId: "main", home, cwd, model: "fake-model" })
  return { home, session }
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
  const users = request.messages.filter((message) => message.role === "user")
  return textOf(users.at(-1))
}

function event(seq: number, type: string, data: unknown): SessionEvent {
  return { seq, ts: "2026-11-25T00:00:00.000Z", type, data } as SessionEvent
}

function focusItem(id: string, text: string, updatedAt: string): FocusItem {
  return { id, text, state: "doing", updatedAt, evidence: [] }
}

const DAY = 24 * 60 * 60 * 1000

test("two turns with different focus keep one system prompt, byte for byte", async () => {
  const { home, session } = await newSession()
  const db = openMemoryDb(path.join(home, "memory.db"))
  const systemPrompt = buildSystemPrompt({ name: "scout", cwd: "/w" })
  const { llm, requests } = scriptedLlm([reply("第一轮回答"), reply("第二轮回答")])
  const tools: ToolSpec[] = []
  try {
    upsertFocus(db, { text: "把 prompt 拆开", state: "doing", evidence: ["tsc"] })
    const firstTail = focusPromptBlock(db)
    await runDurableAgent({ sessionId: "main", input: "第一轮", session, llm, tools, cwd: "/w", agentDir: home, systemPrompt, promptTail: firstTail })

    upsertFocus(db, { text: "把 prompt 拆开", state: "open", evidence: ["tsc"] })
    upsertFocus(db, { text: "第二轮才出现的新任务", state: "doing", evidence: ["unit"] })
    const secondTail = focusPromptBlock(db)
    await runDurableAgent({ sessionId: "main", input: "第二轮", session, llm, tools, cwd: "/w", agentDir: home, systemPrompt, promptTail: secondTail })

    assert.equal(requests.length, 2)
    const first = requests[0] as LlmCompleteRequest
    const second = requests[1] as LlmCompleteRequest
    assert.notEqual(firstTail, secondTail, "the fixture must really change the focus between the turns")
    assert.equal(systemOf(second), systemOf(first), "the system prompt must not move when the focus does")
    assert.equal(Buffer.from(systemOf(second)).toString("hex"), Buffer.from(systemOf(first)).toString("hex"))
    assert.doesNotMatch(systemOf(second), /把 prompt 拆开|第二轮才出现的新任务/)
    assert.doesNotMatch(systemOf(second), /# Focus/)

    const current = lastUserOf(second)
    assert.ok(current.endsWith(secondTail), `the focus must close the current user message:\n${current}`)
    assert.match(current, /第二轮才出现的新任务/)
    assert.ok(lastUserOf(first).endsWith(firstTail), "the first turn ended with the older focus")
    const whole = second.messages.map((message) => textOf(message)).join("\n")
    assert.equal((whole.match(/以下是你当前的 focus 列表/g) ?? []).length, 1, "only the live turn carries a focus block")
  } finally {
    db.close()
  }
})

test("the focus tail rides at the very end of the user message, never in the system prompt", async () => {
  const { home, session } = await newSession()
  const db = openMemoryDb(path.join(home, "memory.db"))
  const systemPrompt = buildSystemPrompt({ name: "scout", cwd: "/w" })
  const { llm, requests } = scriptedLlm([reply("好的")])
  try {
    const item = upsertFocus(db, { text: "写报告", state: "doing", evidence: ["v-unit"] })
    const tail = focusPromptBlock(db)
    await runDurableAgent({ sessionId: "main", input: "现在呢", session, llm, tools: [], cwd: "/w", agentDir: home, systemPrompt, promptTail: tail })
    const request = requests[0] as LlmCompleteRequest
    assert.doesNotMatch(systemOf(request), new RegExp(item.id))
    const user = lastUserOf(request)
    assert.ok(user.includes(item.id), "the focus rows must still reach the model")
    assert.ok(user.includes("写报告"))
    assert.ok(user.includes(FOCUS_PROMPT_HEADING))
    assert.ok(user.indexOf("现在呢") < user.indexOf(FOCUS_PROMPT_HEADING), "the question comes first, the focus last")
    const logged = session
      .events()
      .filter((entry): entry is Extract<SessionEvent, { type: "user_message" }> => entry.type === "user_message")
      .map((entry) => entry.data.text)
    assert.deepEqual(logged, ["现在呢"], "the log keeps what the person said, not the repeated focus")
  } finally {
    db.close()
  }
})

test("a system prompt built twice around a moving focus is the same bytes", async () => {
  const home = await newHome()
  await writeFile(path.join(home, "profile.md"), "# 用户\n- 只说中文\n", "utf8")
  const db = openMemoryDb(path.join(home, "memory.db"))
  try {
    upsertFocus(db, { text: "先把 focus 搬走", state: "doing" })
    const before = buildSystemPrompt({ name: "scout", cwd: "/tmp/work" })
    const blockBefore = focusPromptBlock(db)
    upsertFocus(db, { text: "先把 focus 搬走", state: "done" })
    upsertFocus(db, { text: "新的重点", state: "open", evidence: ["x"] })
    const afterPrompt = buildSystemPrompt({ name: "scout", cwd: "/tmp/work" })
    const blockAfter = focusPromptBlock(db)
    assert.equal(afterPrompt, before)
    assert.equal(Buffer.from(afterPrompt).toString("hex"), Buffer.from(before).toString("hex"))
    assert.doesNotMatch(before, /只说中文/, "the profile rides on the tail, not on the system prompt")
    assert.doesNotMatch(before, /先把 focus 搬走|foc-[0-9a-z]/u, "no focus row rides in the prompt; the tail is what carries them")
    assert.notEqual(blockAfter, blockBefore, "the tail is what moves")
    assert.match(blockAfter, /新的重点/)
    assert.match(blockBefore, /先把 focus 搬走/)
  } finally {
    db.close()
  }
})

test("an empty focus adds no tail and no empty section", () => {
  const db = openMemoryDb(":memory:")
  try {
    assert.equal(focusPromptBlock(db), "")
    const done = upsertFocus(db, { text: "已经做完", state: "doing" })
    completeFocus(db, done.id)
    assert.equal(focusPromptBlock(db), "")
    assert.equal(renderFocusPromptBlock([]), "")
  } finally {
    db.close()
  }
})

test("replaying the log strips the focus blocks old turns left behind", () => {
  const stale = renderFocusPromptBlock(["- [doing] foc-old 上一轮的事（0-1d, no evidence）"])
  const fresh = renderFocusPromptBlock(["- [open] foc-new 这一轮的事（0-1d, no evidence）"])
  const withRecall = `${stale}`
  const history = buildHistory([
    event(1, "user_message", { text: `第一轮\n\n${stale}` }),
    event(2, "memory_recall", { memoryIds: ["m0"], query: "第一轮", text: "Recalled memory:\n- [fact; m0] 旧记忆" }),
    event(3, "assistant_message", { text: "回答", toolCalls: [] }),
    event(4, "user_message", { text: `第二轮\n\n${withRecall}` }),
    event(5, "memory_recall", { memoryIds: ["m1"], query: "第二轮", text: "Recalled memory:\n- [fact; m1] 端口是 7333" }),
    event(6, "assistant_message", { text: "回答二", toolCalls: [] }),
    event(7, "user_message", { text: `第三轮\n\n${fresh}` }),
  ])
  assert.equal(history.length, 5)
  assert.equal(textOf(history[0]?.message), "第一轮\n\nRecalled memory:\n- [fact; m0] 旧记忆")
  assert.equal(textOf(history[2]?.message), "第二轮\n\nRecalled memory:\n- [fact; m1] 端口是 7333")
  assert.equal(textOf(history[4]?.message), "第三轮")
  const replayed = history.map((item) => textOf(item.message)).join("\n")
  assert.equal((replayed.match(/以下是你当前的 focus 列表/g) ?? []).length, 0, replayed)
})

test("stripping leaves a message that only looks like a focus block alone", () => {
  const block = renderFocusPromptBlock(["- [doing] foc-abc 写 README（0-1d, no evidence）"])
  assert.equal(stripFocusPromptBlock("普通问题"), "普通问题")
  assert.equal(stripFocusPromptBlock(`问题\n\n${block}`), "问题")
  assert.equal(stripFocusPromptBlock(block), "")
  const quoted = `${block}\n\n这句是用户自己写的，不能丢`
  assert.equal(stripFocusPromptBlock(quoted), quoted, "a block that is not the tail stays untouched")
})

test("formatFocusLine buckets the age so the bytes stop drifting every day", () => {
  const now = new Date("2026-03-10T00:00:00.000Z")
  const at = (days: number): string => new Date(now.getTime() - days * DAY).toISOString()
  const line = (days: number): string => formatFocusLine(focusItem("foc-age", "任务", at(days)), now)
  assert.match(line(0), /（0-1d, no evidence）$/u)
  assert.match(line(1), /（0-1d, no evidence）$/u)
  assert.match(line(2), /（2-3d, no evidence）$/u)
  assert.match(line(3), /（2-3d, no evidence）$/u)
  assert.match(line(4), /（4-7d, no evidence）$/u)
  assert.match(line(7), /（4-7d, no evidence）$/u)
  assert.match(line(8), /（>7d, no evidence）$/u)
  assert.match(line(41), /（>7d, no evidence）$/u)
  assert.equal(line(2).split("（")[0], line(3).split("（")[0], "same bucket, same head")
  assert.equal(line(0), line(1), "0d and 1d are the same bytes")
  assert.equal(line(4), line(7), "4d and 7d are the same bytes")
  assert.notEqual(line(3), line(4), "crossing a bucket does change the bytes")
})

import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmCompleteRequest, LlmResponse, SessionEvent } from "../../src/engine/durable.ts"
import { createSession } from "../../src/engine/durable.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import { buildHistory } from "../../src/engine/sdk-agent.ts"
import { ASK_USER_TOOL_NAME } from "../../src/memory/ask.ts"
import {
  PROSE_QUESTION_GATE_ENABLED,
  lastTurnProseQuestions,
  proseQuestions,
} from "../../src/kernel/ask/prose.ts"
import {
  PROSE_QUESTION_PROMPT_HEADING,
  PROSE_QUESTION_PROMPT_MAX_CHARS,
  composePromptTail,
  renderAgentsMdPromptBlock,
  renderProfilePromptBlock,
  renderProseQuestionPromptBlock,
  stripPromptTail,
} from "../../src/memory/prompt-tail.ts"
import { renderFocusPromptBlock } from "../../src/memory/focus-prompt.ts"
import { askGateBlock } from "../../src/server/agent-routes.ts"

let stamp = 0

const homes: string[] = []

after(async () => {
  for (const home of homes) await rm(home, { recursive: true, force: true })
})

function reply(text: string): LlmResponse {
  return { text, toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, finishReason: "stop" }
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

function lastUserOf(request: LlmCompleteRequest): string {
  const users = request.messages.filter((message) => message.role === "user")
  const last = users.at(-1)
  if (last === undefined) return ""
  if (typeof last.content === "string") return last.content
  return last.content.map((part) => (part.type === "text" ? part.text : "")).join("")
}

function event(type: string, data: unknown): SessionEvent {
  stamp += 1
  return { id: `ev-${stamp}`, seq: stamp, ts: "2026-12-05T00:00:00.000Z", type, data } as SessionEvent
}

function user(text: string): SessionEvent {
  return event("user_message", { text })
}

function assistant(text: string, calls: { callId: string; name: string; args: Record<string, unknown> }[] = []): SessionEvent {
  return event("assistant_message", calls.length === 0 ? { text } : { text, toolCalls: calls })
}

function askCall(): { callId: string; name: string; args: Record<string, unknown> } {
  return { callId: "call-ask", name: ASK_USER_TOOL_NAME, args: { question: "要不要顺手把 B 也改掉？" } }
}

function textOf(message: { content: unknown } | undefined): string {
  if (message === undefined) return ""
  if (typeof message.content === "string") return message.content
  const parts: unknown[] = Array.isArray(message.content) ? message.content : []
  return parts
    .map((part) => {
      const piece = part as { type?: unknown; text?: unknown }
      return piece.type === "text" && typeof piece.text === "string" ? piece.text : ""
    })
    .join("")
}

function assistantTexts(events: readonly SessionEvent[]): string[] {
  return events.flatMap((entry) => (entry.type === "assistant_message" ? [entry.data.text] : []))
}

test("a question left in the prose comes back as a note that names it", () => {
  const turn = [user("把 B 也一起改掉"), assistant("A 改完了，测试全绿。要不要顺手把 B 也改掉？")]
  const block = askGateBlock(turn)
  assert.ok(block !== "", "the prose question has to surface")
  assert.ok(block.includes(PROSE_QUESTION_PROMPT_HEADING), block)
  assert.match(block, /- 要不要顺手把 B 也改掉？/u)
  assert.match(block, /ask_user/u, "the note says where the question belongs")
  assert.match(block, /别在正文里问完就继续猜/u)
  assert.ok(block.startsWith("---\n"), block.slice(0, 20))
})

test("a turn that put the question on the focus list gets no note", () => {
  const askedInAnswer = [user("把 B 也一起改掉"), assistant("A 改完了。要不要顺手把 B 也改掉？", [askCall()])]
  assert.equal(askGateBlock(askedInAnswer), "", "the tool call is the answer this gate exists to ask for")
  const askedAsTool = [user("把 B 也一起改掉"), event("tool_call", askCall()), assistant("要不要顺手把 B 也改掉？")]
  assert.equal(askGateBlock(askedAsTool), "", "a tool_call event counts just as much")
})

test("prose with no question in it gets no note", () => {
  const turn = [user("把 B 留到下一轮"), assistant("A 改完了，测试全绿，B 留到下一轮。")]
  assert.equal(askGateBlock(turn), "")
  assert.equal(renderProseQuestionPromptBlock([]), "", "an empty note is no block at all")
})

test("the gate reads the turn that just ended, never an older one", () => {
  const events = [user("第一轮"), assistant("要不要先把 A 做完？"), user("第二轮"), assistant("A 做完了，测试全绿。")]
  assert.equal(askGateBlock(events), "", "the older question was already delivered")
  const cut = events[1]?.seq ?? 0
  assert.match(askGateBlock(events, cut), /要不要先把 A 做完？/u, "the seq cut-off pins the same turn")
  assert.equal(askGateBlock(events.slice(0, 2)), askGateBlock(events, cut))
})

test("the note never rewrites the turn it describes", () => {
  const spoken = "A 改完了，测试全绿。要不要顺手把 B 也改掉？"
  const turn = [user("把 B 也一起改掉"), assistant(spoken)]
  const before = JSON.stringify(turn)
  assert.ok(askGateBlock(turn) !== "")
  assert.equal(JSON.stringify(turn), before, "the log keeps what the turn wrote")
  assert.deepEqual(assistantTexts(turn), [spoken])
})

test("the note rides the next tail and leaves nothing behind on replay", () => {
  const block = renderProseQuestionPromptBlock(["要不要顺手把 B 也改掉？"])
  const tail = composePromptTail([block])
  assert.ok(tail.length > 0)
  assert.equal(stripPromptTail(`下一轮的原话\n\n${tail}`), "下一轮的原话", "one turn later the note is gone")
  const history = buildHistory([event("user_message", { text: `下一轮的原话\n\n${tail}` }), event("assistant_message", { text: "好" })])
  assert.equal(textOf(history[0]?.message), "下一轮的原话")
  assert.equal(textOf(history[0]?.message).includes(PROSE_QUESTION_PROMPT_HEADING), false)
})

test("the note strips out of a full tail the same way the profile and the focus rows do", () => {
  const full = composePromptTail([
    renderProfilePromptBlock("# 用户\n- 只说中文"),
    renderFocusPromptBlock(["- [open] foc-a 写报告（0-1d, no evidence）"]),
    renderAgentsMdPromptBlock("## 规矩\n- 跑测试"),
    renderProseQuestionPromptBlock(["要不要顺手把 B 也改掉？"]),
  ])
  assert.match(full, /要不要顺手把 B 也改掉？/u)
  assert.match(full, /只说中文/u)
  assert.equal(stripPromptTail(`下一轮的原话\n\n${full}`), "下一轮的原话")
})

test("a note that runs long is clipped, never dropped", () => {
  const long = "要不要".padEnd(160, "很长的问句")
  const block = renderProseQuestionPromptBlock([long, `${long}呀`])
  assert.ok(block.length > PROSE_QUESTION_PROMPT_MAX_CHARS)
  const tail = composePromptTail([block])
  assert.ok(tail.length <= PROSE_QUESTION_PROMPT_MAX_CHARS + 10, `tail is ${tail.length} chars`)
  assert.match(tail, /…\(omitted\)/u)
  assert.match(tail, /要不要/u)
  assert.equal(stripPromptTail(`原话\n\n${tail}`), "原话")
})

test("the detector takes a decision question and leaves the rest alone", () => {
  assert.deepEqual(proseQuestions("有两个方案：A 还是 B。你选哪个？"), ["你选哪个？"])
  assert.deepEqual(proseQuestions("这一步要不要拆成两步。"), ["这一步要不要拆成两步。"])
  assert.deepEqual(proseQuestions("这一步你来定。"), ["这一步你来定。"])
  assert.deepEqual(proseQuestions("这个为什么会出现？"), [], "a question nobody has to answer is not a decision")
  assert.deepEqual(proseQuestions("我先读了 `要不要改？` 这段代码。"), [], "code is not prose")
  assert.deepEqual(proseQuestions("查一下 https://x.dev/a?b=1 这个链接。"), [], "a url is not a question")
  assert.equal(proseQuestions("要不要 A？要不要 B？要不要 C？", 2).length, 2, "two lines is the ceiling")
})

test("the next turn's request carries the note, and the turn it describes is untouched", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-ask-gate-"))
  homes.push(home)
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  const { llm, requests } = scriptedLlm([reply("A 改完了，测试全绿。要不要顺手把 B 也改掉？"), reply("好，我把它挂起来。")])
  await runDurableAgent({ sessionId: "main", input: "先把 A 改完", session, llm, tools: [], cwd: "/w", agentDir: home })
  const spoken = assistantTexts(session.events())
  assert.deepEqual(spoken, ["A 改完了，测试全绿。要不要顺手把 B 也改掉？"])
  const tail = composePromptTail([askGateBlock(session.events())])
  await runDurableAgent({ sessionId: "main", input: "继续", session, llm, tools: [], cwd: "/w", agentDir: home, promptTail: tail })
  const second = lastUserOf(requests[1] as LlmCompleteRequest)
  assert.ok(second.startsWith("继续"), second.slice(0, 40))
  assert.match(second, /要不要顺手把 B 也改掉？/u, "the question the turn asked in prose comes back as a note")
  assert.match(second, /ask_user/u)
  assert.deepEqual(assistantTexts(session.events()).slice(0, 1), spoken, "the turn that asked it is not rewritten")
})

test("the gate is one switch away from off", () => {
  const turn = [user("把 B 也一起改掉"), assistant("要不要顺手把 B 也改掉？")]
  assert.equal(PROSE_QUESTION_GATE_ENABLED, true)
  assert.deepEqual(lastTurnProseQuestions(turn), ["要不要顺手把 B 也改掉？"])
  assert.deepEqual(lastTurnProseQuestions(turn, undefined, { enabled: false }), [])
})

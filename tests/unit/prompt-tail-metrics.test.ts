import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmCompleteRequest, LlmResponse, SessionEvent } from "../../src/engine/durable.ts"
import { createSession, runAgent, type Session } from "../../src/engine/durable.ts"
import { buildHistoryWithStats } from "../../src/engine/sdk-agent.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { writeProfile } from "../../src/memory/profile.ts"
import { focusPromptBlock, upsertFocus } from "../../src/memory/focus.ts"
import {
  PROMPT_TAIL_LOG_ENV,
  PROMPT_TAIL_LOG_EVERY,
  PROMPT_TAIL_LOG_PREFIX,
  __resetPromptTailTurnForTests,
  composePromptTail,
  emitPromptTailLog,
  promptTailMetrics,
  renderProfilePromptBlock,
} from "../../src/memory/prompt-tail.ts"

const PROFILE = "# 用户\n- 只说中文\n- 在做一个叫 ctrl 的 agent\n"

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

function event(seq: number, type: string, data: unknown): SessionEvent {
  return { seq, ts: "2026-11-25T00:00:00.000Z", type, data } as SessionEvent
}

function textOf(message: { content: unknown } | undefined): string {
  if (message === undefined) return ""
  if (typeof message.content === "string") return message.content
  const parts = Array.isArray(message.content) ? message.content : []
  return parts.map((part) => (part as { text?: string }).text ?? "").join("")
}

async function newHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-tail-metrics-"))
  homes.push(home)
  return home
}

interface Captured {
  lines: string[]
  restore: () => void
}

function captureStderr(): Captured {
  const lines: string[] = []
  const original = process.stderr.write
  process.stderr.write = ((chunk: unknown) => {
    lines.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  return {
    lines,
    restore: () => {
      process.stderr.write = original
    },
  }
}

function tailLines(captured: Captured): string[] {
  return captured.lines.filter((line) => line.startsWith(PROMPT_TAIL_LOG_PREFIX))
}

function fieldOf(line: string, key: string): number {
  const match = new RegExp(`(?:^|[\\s:])${key}=(-?\\d+)`).exec(line)
  assert.ok(match !== null, `missing ${key} in <${line}>`)
  return Number(match[1])
}

interface TurnResult {
  request: LlmCompleteRequest
  line: string
}

async function turn(home: string, session: Session, input: string, tail: string): Promise<TurnResult> {
  const requests: LlmCompleteRequest[] = []
  const llm = {
    model: "fake-model",
    async complete(req: LlmCompleteRequest): Promise<LlmResponse> {
      requests.push(req)
      return reply("好的")
    },
  }
  const previous = process.env[PROMPT_TAIL_LOG_ENV]
  process.env[PROMPT_TAIL_LOG_ENV] = "1"
  const captured = captureStderr()
  try {
    await runAgent({
      sessionId: "main",
      input,
      session,
      llm,
      tools: [],
      cwd: "/w",
      agentDir: home,
      ...(tail !== "" ? { promptTail: tail } : {}),
    })
  } finally {
    captured.restore()
    if (previous === undefined) delete process.env[PROMPT_TAIL_LOG_ENV]
    else process.env[PROMPT_TAIL_LOG_ENV] = previous
  }
  const request = requests[0]
  assert.ok(request !== undefined, "the turn must reach the model")
  const logged = tailLines(captured)
  assert.equal(logged.length, 1, `expected one tail line, got ${JSON.stringify(captured.lines)}`)
  return { request, line: (logged[0] as string).trimEnd() }
}

function newTail(home: string, dbPath?: string): { tail: string; profileBlock: string; focusBlock: string } {
  writeProfile(home, PROFILE)
  const profileBlock = renderProfilePromptBlock(PROFILE)
  if (dbPath === undefined) {
    return { tail: profileBlock, profileBlock, focusBlock: "" }
  }
  const db = openMemoryDb(dbPath)
  try {
    upsertFocus(db, { text: "把尾块字节数打进日志", state: "doing", evidence: ["v-unit"] })
    const focusBlock = focusPromptBlock(db)
    return { tail: composePromptTail([profileBlock, focusBlock]), profileBlock, focusBlock }
  } finally {
    db.close()
  }
}

test("a turn with a tail logs the exact byte count it sends", async () => {
  const home = await newHome()
  const { tail, profileBlock, focusBlock } = newTail(home, path.join(home, "memory.db"))
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  __resetPromptTailTurnForTests()
  const { request, line } = await turn(home, session, "现在呢", tail)

  const user = textOf(request.messages.filter((message) => message.role === "user").at(-1))
  assert.ok(user.endsWith(tail), `the tail must close the user message:\n${user}`)
  assert.equal(fieldOf(line, "bytes"), Buffer.byteLength(tail), `bytes must be the joined tail in bytes:\n${line}`)
  assert.equal(
    fieldOf(line, "bytes"),
    Buffer.byteLength(profileBlock) + 2 + Buffer.byteLength(focusBlock),
    "the number must be the two blocks plus the two newlines that join them",
  )
  assert.equal(fieldOf(line, "lines"), tail.split("\n").length, `lines must count the tail rows:\n${line}`)
  assert.equal(fieldOf(line, "stripped"), 0, `a fresh session strips nothing:\n${line}`)
  assert.equal(fieldOf(line, "bytes_removed"), 0, line)
})

test("stripping the tails of three old user messages is counted exactly", async () => {
  const home = await newHome()
  const { tail } = newTail(home, path.join(home, "memory.db"))
  assert.match(tail, /只说中文/, "the fixture must really carry a profile block")
  assert.match(tail, /以下是你当前的 focus 列表/, "and the focus block too")

  const inputs = ["第一轮", "第二轮", "第三轮"]
  const events = inputs.map((input, index) => event(index + 1, "user_message", { text: `${input}\n\n${tail}` }))
  const { history, tail: tally } = buildHistoryWithStats(events)

  assert.equal(tally.stripped, 3)
  assert.equal(
    tally.bytesRemoved,
    inputs.reduce((sum, input) => sum + Buffer.byteLength(`${input}\n\n${tail}`) - Buffer.byteLength(input), 0),
    "bytes_removed must be the sum of the three stripped suffixes",
  )
  assert.deepEqual(history.map((item) => textOf(item.message)), inputs, "the tails are gone, the words stay")
})

test("stripping reaches the log line of a live turn over an old history", async () => {
  const home = await newHome()
  const { tail } = newTail(home, path.join(home, "memory.db"))
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  const inputs = ["第一轮", "第二轮", "第三轮"]
  for (const input of inputs) session.appendUserMessage(`${input}\n\n${tail}`)
  __resetPromptTailTurnForTests()
  const { request, line } = await turn(home, session, "第四轮", tail)

  assert.equal(fieldOf(line, "stripped"), 3, `three old tails must be counted:\n${line}`)
  assert.equal(
    fieldOf(line, "bytes_removed"),
    inputs.reduce((sum, input) => sum + Buffer.byteLength(`${input}\n\n${tail}`) - Buffer.byteLength(input), 0),
    line,
  )
  assert.equal(fieldOf(line, "bytes"), Buffer.byteLength(tail), line)
  const whole = request.messages.map((message) => textOf(message)).join("\n")
  assert.equal((whole.match(/只说中文/g) ?? []).length, 1, "only the live turn keeps a profile block")
  assert.equal((whole.match(/以下是你当前的 focus 列表/g) ?? []).length, 1, "only the live turn keeps a focus block")
})

test("a turn without any tail logs zero bytes and zero stripping", async () => {
  const home = await newHome()
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  __resetPromptTailTurnForTests()
  const { request, line } = await turn(home, session, "没有尾块的一轮", "")

  assert.equal(fieldOf(line, "bytes"), 0, line)
  assert.equal(fieldOf(line, "lines"), 0, line)
  assert.equal(fieldOf(line, "stripped"), 0, line)
  assert.equal(fieldOf(line, "bytes_removed"), 0, line)
  assert.equal(textOf(request.messages.filter((message) => message.role === "user").at(-1)), "没有尾块的一轮")

  const { history, tail: tally } = buildHistoryWithStats([event(1, "user_message", { text: "普通问题" })])
  assert.equal(tally.stripped, 0)
  assert.equal(tally.bytesRemoved, 0)
  assert.equal(textOf(history[0]?.message), "普通问题")
})

test("the tail line is sampled, and every turn that strips is kept", () => {
  const previous = process.env[PROMPT_TAIL_LOG_ENV]
  process.env[PROMPT_TAIL_LOG_ENV] = "1"
  const captured = captureStderr()
  const healthy = promptTailMetrics("---\nfocus\n---", { stripped: 0, bytesRemoved: 0 })
  const broken = promptTailMetrics("---\nfocus\n---", { stripped: 1, bytesRemoved: 461 })
  try {
    __resetPromptTailTurnForTests()
    const turns: number[] = []
    for (let turn = 1; turn <= PROMPT_TAIL_LOG_EVERY * 2; turn += 1) {
      const line = emitPromptTailLog(healthy)
      if (line !== undefined) turns.push(turn)
    }
    assert.deepEqual(turns, [1, PROMPT_TAIL_LOG_EVERY, PROMPT_TAIL_LOG_EVERY * 2], "healthy turns are sampled")
    assert.equal(tailLines(captured).length, 3, JSON.stringify(captured.lines))

    captured.lines.length = 0
    const kept: number[] = []
    for (let turn = 1; turn <= 3; turn += 1) {
      const line = emitPromptTailLog(broken)
      if (line !== undefined) kept.push(turn)
    }
    assert.deepEqual(kept, [1, 2, 3], "a turn that strips is never sampled away")
    assert.equal(tailLines(captured).length, 3, JSON.stringify(captured.lines))
    assert.equal(fieldOf(tailLines(captured)[2] as string, "bytes_removed"), 461)

    delete process.env[PROMPT_TAIL_LOG_ENV]
    captured.lines.length = 0
    assert.equal(emitPromptTailLog(broken), undefined, "the env flag is the first gate")
    assert.equal(tailLines(captured).length, 0)
  } finally {
    captured.restore()
    if (previous === undefined) delete process.env[PROMPT_TAIL_LOG_ENV]
    else process.env[PROMPT_TAIL_LOG_ENV] = previous
  }
})

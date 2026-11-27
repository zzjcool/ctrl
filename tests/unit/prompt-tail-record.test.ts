import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import type {
  LlmClient,
  LlmCompleteRequest,
  LlmResponse,
  MemoryHit,
  SessionEvent,
  ToolSpec,
} from "../../src/engine/durable.ts"
import {
  createSession,
  isSessionEvent,
  makeUserMessage,
  openSession,
  resolvePaths,
  type Session,
} from "../../src/engine/durable.ts"
import { buildHistoryWithStats } from "../../src/engine/sdk-agent.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { readProfile, writeProfile } from "../../src/memory/dream.ts"
import { charLength, eventChars, eventText } from "../../src/memory/events.ts"
import { focusPromptBlockWithIds, upsertFocus } from "../../src/memory/focus.ts"
import { FOCUS_PROMPT_HEADING } from "../../src/memory/focus-prompt.ts"
import {
  PROFILE_PROMPT_HEADING,
  composePromptTail,
  promptTailNote,
  renderProfilePromptBlock,
} from "../../src/memory/prompt-tail.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { JOB_MESSAGE_KIND } from "../../src/server/routes.ts"
import { runTurn } from "../../src/server/agent-routes.ts"
import { TurnRegistry } from "../../src/server/turns.ts"

const PROFILE = "# 用户\n- 只说中文\n- 在做一个叫 ctrl 的 agent\n"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function newHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-tail-record-"))
  dirs.push(home)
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

function capture(): { llm: LlmClient; requests: LlmCompleteRequest[] } {
  const requests: LlmCompleteRequest[] = []
  return {
    requests,
    llm: {
      model: "fake-model",
      async complete(req: LlmCompleteRequest): Promise<LlmResponse> {
        requests.push(req)
        return reply("好的")
      },
    },
  }
}

function lastUserOf(req: LlmCompleteRequest | undefined): string {
  assert.ok(req !== undefined, "the turn must reach the model")
  return textOf(req.messages.filter((message) => message.role === "user").at(-1))
}

function fakeContext(home: string, llm: LlmClient, db?: DatabaseSync, hits: MemoryHit[] = []): AppContext {
  return {
    root: home,
    agent: "scout",
    agentHome: home,
    workspace: "/w",
    maxSteps: 4,
    defaultModel: "fake-model",
    tools: [] as ToolSpec[],
    turns: new TurnRegistry(),
    agentMemory: {
      remember: (input: { kind: string; text: string }) => ({ id: "m1", seq: 0, ts: "", ...input, tags: [], salience: 1 }),
      recall: () => hits,
    },
    attachments: new ImageAttachments(),
    memory: { handle: () => db, importEvents: () => undefined },
    createLlm: () => llm,
  } as unknown as AppContext
}

function userEvents(session: Session): Extract<SessionEvent, { type: "user_message" }>[] {
  return session
    .events()
    .filter((event): event is Extract<SessionEvent, { type: "user_message" }> => event.type === "user_message")
}

function lastUserEvent(session: Session): Extract<SessionEvent, { type: "user_message" }> {
  const event = userEvents(session).at(-1)
  assert.ok(event !== undefined, "the turn must record a user message")
  return event
}

function tailOf(home: string, db?: DatabaseSync): string {
  return composePromptTail([
    renderProfilePromptBlock(readProfile(home) ?? ""),
    db === undefined ? "" : focusPromptBlockWithIds(db).block,
  ])
}

test("a turn with focus records the injected tail beside the words, with the byte count it really sent", async () => {
  const home = await newHome()
  writeProfile(home, PROFILE)
  const db = openMemoryDb(path.join(home, "memory.db"))
  try {
    const first = upsertFocus(db, { text: "把尾块落库", state: "doing", evidence: ["unit"] })
    const second = upsertFocus(db, { text: "写五种场景的测试", state: "open", accept: "全绿" })
    const focus = focusPromptBlockWithIds(db)
    assert.deepEqual(focus.ids, [first.id, second.id], "the fixture must inject both focus rows, in block order")

    const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
    const captured = capture()
    await runTurn(fakeContext(home, captured.llm, db), session, "现在呢", new AbortController().signal)

    const injected = lastUserOf(captured.requests[0])
    const tail = tailOf(home, db)
    assert.equal(injected, `现在呢\n\n${tail}`, "the injected tail is unchanged, byte for byte")
    assert.ok(tail !== "")

    const note = lastUserEvent(session).data.promptTail
    assert.ok(note !== undefined, "the user message event must carry a promptTail note")
    assert.ok(note.bytes > 0, "a turn that injects a tail records a positive byte count")
    assert.ok(note.lines > 0)
    assert.equal(note.bytes, Buffer.byteLength(tail), "bytes must be the byte length of the injected tail")
    assert.equal(note.lines, tail.split("\n").length, "lines must count the injected rows")
    assert.equal(note.focus, 2, "focus must count the injected focus rows")
    assert.deepEqual(note.ids, focus.ids, "ids must name the injected focus rows, in block order")
  } finally {
    db.close()
  }
})

test("a turn that injects no tail records zeros, never a missing note", async () => {
  const home = await newHome()
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  const captured = capture()
  await runTurn(fakeContext(home, captured.llm), session, "没有尾块的一轮", new AbortController().signal)

  assert.equal(lastUserOf(captured.requests[0]), "没有尾块的一轮")
  const note = lastUserEvent(session).data.promptTail
  assert.deepEqual(note, { bytes: 0, lines: 0, focus: 0, ids: [] }, "an absent tail is zero bytes and an empty id list")
})

test("a profile without focus keeps its bytes and records zero focus ids", async () => {
  const home = await newHome()
  writeProfile(home, PROFILE)
  const db = openMemoryDb(path.join(home, "memory.db"))
  try {
    const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
    const captured = capture()
    await runTurn(fakeContext(home, captured.llm, db), session, "现在呢", new AbortController().signal)

    const tail = tailOf(home, db)
    assert.ok(tail !== "", "the fixture must inject a profile block")
    const note = lastUserEvent(session).data.promptTail
    assert.ok(note !== undefined)
    assert.equal(note.bytes, Buffer.byteLength(tail))
    assert.ok(note.bytes > 0)
    assert.equal(note.focus, 0)
    assert.deepEqual(note.ids, [])
  } finally {
    db.close()
  }
})

test("the recorded text is the words the person typed and never the generated tail", async () => {
  const home = await newHome()
  writeProfile(home, PROFILE)
  const db = openMemoryDb(path.join(home, "memory.db"))
  try {
    upsertFocus(db, { text: "只出现在尾块里的那一行", state: "doing", evidence: ["unit"] })
    const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
    const captured = capture()
    await runTurn(fakeContext(home, captured.llm, db), session, " 原样保留的问题 ", new AbortController().signal)

    const injected = lastUserOf(captured.requests[0])
    const asked = " 原样保留的问题 "
    assert.equal(injected, `${asked}\n\n${tailOf(home, db)}`, "the words come first, the tail closes the message")
    const tail = injected.slice(asked.length + 2)
    assert.ok(tail.includes(PROFILE_PROMPT_HEADING), "the tail really carried the profile heading")
    assert.ok(tail.includes(FOCUS_PROMPT_HEADING), "the tail really carried the focus heading")

    const text = lastUserEvent(session).data.text
    assert.equal(text, asked, "the log keeps the raw input, spacing and all")
    assert.equal(text.includes(FOCUS_PROMPT_HEADING), false, "no focus heading may leak into the recorded text")
    assert.equal(text.includes(PROFILE_PROMPT_HEADING), false, "no profile heading may leak into the recorded text")
    assert.equal(text.includes("只出现在尾块里的那一行"), false, "no focus row may leak into the recorded text")
    assert.equal(text.includes("只说中文"), false, "no profile line may leak into the recorded text")
    assert.equal(text.includes("---"), false, "not even the tail delimiter may leak into the recorded text")
    const note = lastUserEvent(session).data.promptTail
    assert.ok(note !== undefined)
    assert.equal(note.bytes, Buffer.byteLength(tail), "the bytes describe the tail that the text does not carry")
  } finally {
    db.close()
  }
})

test("an event persisted before the note existed still reads back: the field is optional, the text is not", async () => {
  const home = await newHome()
  const tail = renderProfilePromptBlock(PROFILE)
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  const record = {
    id: "legacy-1",
    seq: session.events().length,
    ts: "2026-11-25T00:00:00.000Z",
    type: "user_message",
    data: { text: `旧问题\n\n${tail}` },
  }
  await writeFile(resolvePaths(home).eventsFile("main"), `${JSON.stringify(record)}\n`, { flag: "a" })

  const readBack = userEvents(openSession("main", { home })).at(-1)
  assert.ok(readBack !== undefined, "the old record still parses out of the log")
  assert.equal(isSessionEvent(record), true, "an old record without the note is still a valid event")
  assert.equal(readBack.data.promptTail, undefined, "nothing invents a note for the old record")
  assert.equal(readBack.data.text, `旧问题\n\n${tail}`)

  const built = buildHistoryWithStats([readBack])
  assert.equal(textOf(built.history[0]?.message), "旧问题", "the old tail is still stripped from the model history")
  assert.equal(built.tail.stripped, 1)

  assert.equal(eventText(readBack), `旧问题\n\n${tail}`)
  assert.equal(eventChars(readBack), charLength(`旧问题\n\n${tail}`))

  session.appendUserMessage("新问题")
  assert.deepEqual(lastUserEvent(session).data.promptTail, { bytes: 0, lines: 0, focus: 0, ids: [] })
  assert.deepEqual(makeUserMessage("新问题").data.promptTail, { bytes: 0, lines: 0, focus: 0, ids: [] })
})

test("the byte count is measured in bytes, not characters, on a tail of known length", () => {
  const tail = `---\n${FOCUS_PROMPT_HEADING}\n- [doing] foc-1 写 README（0-1d, no evidence）`
  const note = promptTailNote(tail, ["foc-1"])
  assert.deepEqual(note, { bytes: 133, lines: 3, focus: 1, ids: ["foc-1"] })
  assert.equal(note.bytes, Buffer.byteLength(tail))
  assert.notEqual(note.bytes, tail.length, "multibyte focus text must not be counted as characters")
  assert.deepEqual(promptTailNote("", ["foc-1"]), { bytes: 0, lines: 0, focus: 0, ids: [] }, "an empty tail injects nothing")
})

test("a recalled memory rides before the tail and the note counts only the tail", async () => {
  const home = await newHome()
  writeProfile(home, PROFILE)
  const db = openMemoryDb(path.join(home, "memory.db"))
  try {
    upsertFocus(db, { text: "记住尾块只算自己", state: "doing", evidence: ["unit"] })
    const hits: MemoryHit[] = [
      { entry: { id: "m1", seq: 1, ts: "", kind: "fact", text: "端口是 7333", tags: [], salience: 1 }, score: 1 },
    ]
    const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
    const captured = capture()
    await runTurn(fakeContext(home, captured.llm, db, hits), session, "现在呢", new AbortController().signal)

    const injected = lastUserOf(captured.requests[0])
    const tail = tailOf(home, db)
    assert.ok(injected.includes("端口是 7333"), "the recall block really rode along")
    assert.ok(injected.endsWith(tail), `the tail still closes the message:\n${injected}`)
    const note = lastUserEvent(session).data.promptTail
    assert.ok(note !== undefined)
    assert.equal(note.bytes, Buffer.byteLength(tail), "bytes covers the tail, not the recalled memory before it")
    assert.ok(note.bytes < Buffer.byteLength(injected), "the words and the recall block are not counted")
    assert.equal(note.focus, 1)
  } finally {
    db.close()
  }
})

test("the focus limit that bounds the tail also bounds the recorded ids", async () => {
  const home = await newHome()
  const db = openMemoryDb(path.join(home, "memory.db"))
  try {
    for (let index = 0; index < 22; index += 1) {
      upsertFocus(db, { text: `第 ${index} 条 focus`, state: "open", accept: "done" })
    }
    const focus = focusPromptBlockWithIds(db)
    assert.equal(focus.ids.length, 20, "the prompt limit caps the fixture")

    const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
    const captured = capture()
    await runTurn(fakeContext(home, captured.llm, db), session, "现在呢", new AbortController().signal)

    const tail = tailOf(home, db)
    const note = lastUserEvent(session).data.promptTail
    assert.ok(note !== undefined)
    assert.equal(note.focus, 20, "focus counts the rows that survived the limit")
    assert.deepEqual(note.ids, focus.ids)
    assert.deepEqual(note.ids.filter((id) => !tail.includes(id)), [], "every recorded id is really in the injected tail")
    assert.equal(note.bytes, Buffer.byteLength(tail))
  } finally {
    db.close()
  }
})

test("a wake turn forwards the note through the job lifecycle sink", async () => {
  const home = await newHome()
  const db = openMemoryDb(path.join(home, "memory.db"))
  try {
    const item = upsertFocus(db, { text: "唤醒也要落库", state: "doing", evidence: ["unit"] })
    const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
    const captured = capture()
    await runTurn(fakeContext(home, captured.llm, db), session, "唤醒一轮", new AbortController().signal, "wake")

    const event = lastUserEvent(session)
    const note = event.data.promptTail
    assert.ok(note !== undefined, "the wake path must keep the note")
    assert.equal(note.focus, 1)
    assert.deepEqual(note.ids, [item.id])
    assert.equal(note.bytes, Buffer.byteLength(tailOf(home, db)))
    assert.equal((event.data as { kind?: string }).kind, JOB_MESSAGE_KIND)
    assert.equal(event.data.text, "唤醒一轮")
  } finally {
    db.close()
  }
})

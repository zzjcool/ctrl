import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { runLogCommand } from "../../src/cli/commands/log.ts"
import { createSession, makeUserMessage } from "../../src/engine/durable.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse, Session, SessionEvent } from "../../src/engine/durable.ts"
import { memoryDbPath, openMemoryDb, writeMeta } from "../../src/memory/db.ts"
import { __resetAgentSessionCacheForTests, agentEvents } from "../../src/server/agent-routes.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import { projectCards } from "../../src/server/cards.ts"
import { INBOX_CONSUMED_KEY } from "../../src/server/inbox.ts"
import type { Card, CompactionCard, ErrorCard, ThinkingCard, ToolCard } from "../../src/server/cards.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import { viewImageNote } from "../../src/shared/media-markers.ts"
import { startStub } from "../support/cli-stub.ts"
import { apiRequest } from "../support/http-gateway.ts"
import { rmTree } from "../support/scratch.ts"

const scratch: string[] = []
const sessions: Session[] = []

function track(session: Session): Session {
  sessions.push(session)
  return session
}

after(async () => {
  for (const session of sessions.splice(0)) session.close()
  __resetAgentSessionCacheForTests()
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

function stamp(seconds: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString()
}

function ev(seq: number, type: string, data: Record<string, unknown>): SessionEvent {
  return { id: `ev-${seq}`, seq, ts: stamp(seq), v: 1, type, data } as unknown as SessionEvent
}

function eventsUrl(query: string): URL {
  return new URL(`http://127.0.0.1/api/agent/events${query}`)
}

function markInboxConsumed(home: string, seq: number): void {
  const db = openMemoryDb(memoryDbPath(home))
  try {
    writeMeta(db, INBOX_CONSUMED_KEY, String(seq))
  } finally {
    db.close()
  }
}

function seedSession(home: string): void {
  const session = track(createSession({ sessionId: LOG_ID, home, cwd: "/w", model: "m/one" }))
  session.appendUserMessage("hello")
  session.appendAssistantMessage({
    text: "let me look",
    thinking: "the tree first",
    toolCalls: [{ callId: "c1", name: "bash", args: { cmd: "ls" } }],
  })
  session.appendToolCall({ callId: "c1", name: "bash", args: { cmd: "ls" } })
  session.appendToolResult({ callId: "c1", name: "bash", ok: true, output: "a.txt" })
  session.appendToolCall({ callId: "c2", name: "read", args: { file: "a.txt" } })
  session.appendToolResult({ callId: "c2", name: "read", ok: false, output: "denied" })
  session.appendError({ message: "soft failure", fatal: false })
  session.appendCompaction({ summary: "the first steps", firstKeptSeq: 3 })
  session.appendMemoryWrite({ memoryId: "m-1", kind: "fact", text: "ctrl talks http" })
  session.appendAssistantPending({ model: "m/one", step: 2 })
  __resetAgentSessionCacheForTests()
}

async function seededHome(): Promise<string> {
  const home = await scratchDir("ctrl-cards-home-")
  seedSession(home)
  return home
}

function silentLlm(): LlmClient {
  return {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      return {
        text: "ok",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "stop",
      }
    },
  }
}

async function boot(): Promise<RunningServer> {
  return await startServer({
    root: await scratchDir("ctrl-cards-root-"),
    agent: "cards",
    workspace: await scratchDir("ctrl-cards-work-"),
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    closeTimeoutMs: 2_000,
    createLlm: () => silentLlm(),
  })
}

function kinds(cards: readonly Card[]): string[] {
  return cards.map((card) => card.kind)
}

test("a tool call and its result on the same page leave one card, not two", () => {
  const events = [
    ev(3, "tool_call", { callId: "c1", name: "bash", args: { cmd: "ls" } }),
    ev(4, "tool_result", { callId: "c1", name: "bash", ok: true, output: "a.txt" }),
  ]
  const cards = projectCards(events)
  assert.equal(cards.length, 1, "the pair is one card")
  const card = cards[0] as ToolCard
  assert.equal(card.kind, "tool")
  assert.equal(card.callId, "c1")
  assert.equal(card.name, "bash")
  assert.equal(card.status, "ok")
  assert.deepEqual(card.args, { cmd: "ls" })
  assert.equal(card.output, "a.txt")
  assert.equal(card.seq, 3, "the card is keyed by the call that opened it")
  assert.deepEqual(card.seqs, [3, 4], "the card owns both events")
  assert.equal(card.durationMs, 1000, "the elapsed time comes off the two stamps")
})

test("a failed tool call keeps its error status on the same one card", () => {
  const cards = projectCards([
    ev(7, "tool_call", { callId: "c7", name: "read", args: { file: "a.txt" } }),
    ev(8, "tool_result", { callId: "c7", name: "read", ok: false, output: "denied" }),
  ])
  assert.equal(cards.length, 1)
  assert.equal((cards[0] as ToolCard).status, "error")
  assert.equal((cards[0] as ToolCard).output, "denied")
})

test("a call and its result split across two pages come back as two half cards, and the neighbour page never leaks in", () => {
  const events = [
    ev(9, "tool_call", { callId: "c9", name: "bash", args: { cmd: "ls" } }),
    ev(10, "tool_result", { callId: "c9", name: "bash", ok: false, output: "enoent" }),
  ]

  const callPage = projectCards(events, { from: 9, to: 9 })
  assert.equal(callPage.length, 1, "the call page holds the call it owns and nothing else")
  const call = callPage[0] as ToolCard
  assert.equal(call.kind, "tool")
  assert.equal(call.status, "running", "a call whose result is on the next page is still running here")
  assert.equal(call.callId, "c9")
  assert.deepEqual(call.args, { cmd: "ls" })
  assert.deepEqual(call.seqs, [9], "an event outside the window is never folded into a card")
  assert.equal("output" in call, false, "the result belongs to the next page")

  const resultPage = projectCards(events, { from: 10, to: 10 })
  assert.equal(resultPage.length, 1)
  const result = resultPage[0] as ToolCard
  assert.equal(result.kind, "tool")
  assert.equal(result.callId, "c9", "the callId is what lets the client merge the two halves")
  assert.equal(result.status, "error")
  assert.equal(result.output, "enoent")
  assert.deepEqual(result.seqs, [10])
  assert.equal("args" in result, false, "the result page carries only the result half")

  const counted = [...call.seqs, ...result.seqs].sort((a, b) => a - b)
  assert.deepEqual(counted, [9, 10], "each event is counted on exactly one page")

  const whole = projectCards(events)
  assert.equal(whole.length, 1, "handed the whole page, the same pair merges")
  assert.equal((whole[0] as ToolCard).status, "error")
})

test("a reused callId pairs one call with one result, and the second call stays running instead of sharing it", () => {
  const cards = projectCards([
    ev(1, "tool_call", { callId: "dup", name: "bash", args: { n: 1 } }),
    ev(2, "tool_call", { callId: "dup", name: "bash", args: { n: 2 } }),
    ev(3, "tool_result", { callId: "dup", name: "bash", ok: true, output: "one" }),
  ])
  assert.deepEqual(kinds(cards), ["tool", "tool"])
  assert.deepEqual((cards[0] as ToolCard).seqs, [1, 3])
  assert.equal((cards[0] as ToolCard).status, "ok")
  assert.deepEqual((cards[1] as ToolCard).seqs, [2])
  assert.equal((cards[1] as ToolCard).status, "running")
  const counted = cards.flatMap((card) => card.seqs).sort((a, b) => a - b)
  assert.deepEqual(counted, [1, 2, 3], "no event is folded into two cards")
})

test("thinking, error and compaction each land on their own card", () => {
  const cards = projectCards([
    ev(1, "assistant_message", { text: "", thinking: "先想一下" }),
    ev(2, "assistant_message", { text: "答案", thinking: "再想一下" }),
    ev(3, "error", { message: "tool crashed", fatal: true }),
    ev(4, "compaction", { summary: "the first three steps", firstKeptSeq: 2 }),
  ])
  assert.deepEqual(kinds(cards), ["thinking", "thinking", "assistant", "error", "compaction"])
  assert.equal((cards[0] as ThinkingCard).text, "先想一下")
  assert.equal((cards[1] as ThinkingCard).seq, 2)
  assert.equal((cards[2] as Card & { text: string }).text, "答案", "the thought stays on its own card, ahead of the words")
  assert.equal((cards[3] as ErrorCard).message, "tool crashed")
  assert.equal((cards[3] as ErrorCard).fatal, true)
  assert.equal((cards[4] as CompactionCard).firstKeptSeq, 2)
  assert.equal((cards[4] as CompactionCard).summary, "the first three steps")
})

test("the cards view accounts for exactly the events the raw page carries and invents none", async () => {
  const home = await seededHome()
  const raw = agentEvents(home, eventsUrl("?since=0"))
  const conversation = agentEvents(home, eventsUrl("?since=0&view=conversation"))
  const cardsView = agentEvents(home, eventsUrl("?since=0&view=cards"))
  assert.deepEqual(cardsView.page, raw.page, "the cards view pages over the same log")
  assert.deepEqual(
    conversation.events.map((event) => event.id),
    raw.events.map((event) => event.id),
    "this log carries no job lifecycle message, so the raw page is the conversation page",
  )
  assert.deepEqual(
    cardsView.events.map((event) => event.id),
    conversation.events.map((event) => event.id),
    "the cards view narrows like the conversation view and still hands back the events it projected from",
  )

  const cards = cardsView.cards ?? []
  const rawSeqs = conversation.events.map((event) => event.seq).sort((a, b) => a - b)
  const covered = new Set(cards.flatMap((card) => card.seqs))
  assert.deepEqual([...covered].sort((a, b) => a - b), rawSeqs, "every raw event is on a card and no card names a seq the page never read")
  assert.equal(cards.length, raw.events.length - 2 + 1, "two tool pairs fold into two cards, one message splits into a thought and its words")
  assert.equal(cards.filter((card) => card.kind === "tool").length, 2)
  assert.equal(cards.some((card) => card.kind === "session"), true)
  assert.equal(cards.some((card) => card.kind === "user"), true)
  assert.equal(cards.some((card) => card.kind === "memory"), true)
  assert.equal(cards.some((card) => card.kind === "pending"), true)

  const rawOnly = agentEvents(home, eventsUrl("?since=0"))
  assert.equal(rawOnly.cards, undefined, "a caller that never asked for cards pays nothing")
})

test("GET /api/agent/events?view=cards serves the cards beside the same raw page", async () => {
  const running = await boot()
  try {
    seedSession(running.ctx.agentHome)
    const tagged = makeUserMessage("[ctrl] worker job-9 finished") as ReturnType<typeof makeUserMessage> & {
      data: { kind?: string }
    }
    tagged.data.kind = "job"
    const appended = track(createSession({ sessionId: LOG_ID, home: running.ctx.agentHome })).append(tagged)
    markInboxConsumed(running.ctx.agentHome, appended.seq)
    __resetAgentSessionCacheForTests()

    const cardsReply = await apiRequest(running.port, "GET", "/api/agent/events?view=cards&tail=20")
    assert.equal(cardsReply.status, 200, cardsReply.text)
    const rawReply = await apiRequest(running.port, "GET", "/api/agent/events?tail=20")
    assert.equal(rawReply.status, 200, rawReply.text)

    assert.equal(Array.isArray(cardsReply.json.cards), true, "the cards view answers with a cards array")
    assert.equal(cardsReply.json.cards.length > 0, true)
    assert.equal(rawReply.json.cards, undefined, "the plain page carries no cards")
    assert.equal(cardsReply.json.total, rawReply.json.total, "the cards view does not move the log total")
    assert.equal(cardsReply.json.since, rawReply.json.since, "both views start at the same seq")

    const rawIds = rawReply.json.events.map((event: SessionEvent) => event.id)
    const cardIds = cardsReply.json.events.map((event: SessionEvent) => event.id)
    assert.equal(rawIds.includes(appended.id), true, "the raw page still carries the job lifecycle message")
    assert.equal(cardIds.includes(appended.id), false, "the cards view narrows like the conversation view, so no job noise reaches the snapshot")
    assert.equal(cardIds.length, rawIds.length - 1)
    const covered = new Set((cardsReply.json.cards as Card[]).flatMap((card) => card.seqs))
    assert.equal(covered.has(appended.seq), false, "the job message gets neither an event nor a card")

    const tool = (cardsReply.json.cards as Card[]).filter((card) => card.kind === "tool") as ToolCard[]
    assert.equal(tool.length, 2)
    assert.deepEqual(
      tool.map((card) => card.status),
      ["ok", "error"],
    )
  } finally {
    await running.close()
  }
})

test("ctrl log --json reads the cards view and prints the payload unchanged, while the text path keeps the conversation view", async () => {
  const home = await seededHome()
  const stub = await startStub((request) => {
    const result = agentEvents(home, new URL(`http://127.0.0.1${request.url}`))
    return {
      status: 200,
      body: { ...result.page, events: result.events, cards: result.cards, turn: { running: false }, read: result.read },
    }
  })
  try {
    const lines: string[] = []
    const json = await runLogCommand({
      host: stub.host,
      port: stub.port,
      json: true,
      tail: 20,
      out: (line) => lines.push(line),
      env: {},
    })
    assert.equal(json, 0)
    assert.match(stub.requests.at(-1)?.url ?? "", /view=cards/, "the json path asks for the cards view")

    const payload = JSON.parse(lines.join("\n"))
    assert.deepEqual(Object.keys(payload).sort(), ["cards", "events", "read", "since", "total", "turn"])
    assert.equal(Array.isArray(payload.cards), true)
    assert.deepEqual(
      payload.cards.map((card: Card) => card.kind),
      ["session", "user", "thinking", "assistant", "tool", "tool", "error", "compaction", "memory", "pending"],
    )
    const tool = payload.cards.find((card: Card) => card.kind === "tool") as ToolCard
    assert.deepEqual(Object.keys(tool).sort(), ["args", "callId", "durationMs", "endedAt", "kind", "name", "output", "seq", "seqs", "startedAt", "status", "ts"])
    assert.equal(tool.status, "ok")
    assert.deepEqual(tool.args, { cmd: "ls" })
    assert.equal(tool.output, "a.txt")

    const textLines: string[] = []
    const text = await runLogCommand({
      host: stub.host,
      port: stub.port,
      json: false,
      tail: 20,
      out: (line) => textLines.push(line),
      env: {},
    })
    assert.equal(text, 0)
    assert.match(stub.requests.at(-1)?.url ?? "", /view=conversation/, "the text renderer still reads the conversation view")
    assert.match(textLines.join("\n"), /tool bash ok: a\.txt/)
  } finally {
    await stub.close()
  }
})

test("a legacy view_image marker message is served as the agent's own picture, and a human image stays the user's", async () => {
  const home = await scratchDir("ctrl-cards-view-image-home-")
  const session = track(createSession({ sessionId: LOG_ID, home, cwd: "/w", model: "m/one" }))
  const human = "看这个 [image:/root/.ctrl/agents/main/media/20240101T000000Z-abcdef.png]"
  session.appendUserMessage(human)
  session.appendToolCall({ callId: "c1", name: "view_image", args: { path: "/tmp/after-1280.png" } })
  session.appendToolResult({
    callId: "c1",
    name: "view_image",
    ok: true,
    output: "attached /tmp/after-1280.png — you will see it on the next step",
  })
  session.appendUserMessage("[image:/tmp/after-1280.png]")
  __resetAgentSessionCacheForTests()

  const projected = agentEvents(home, eventsUrl("?since=0&view=cards"))
  const events = projected.events
  const echo = events.at(-1)
  assert.equal(echo?.type, "user_message")
  assert.equal((echo?.data as { kind?: unknown }).kind, "view_image", "the legacy echo is renamed on the way out")
  assert.equal((echo?.data as { text?: unknown }).text, viewImageNote("/tmp/after-1280.png"))
  const spoken = events.find((event) => (event.data as { text?: string }).text === human)
  assert.ok(spoken, "the human's image message is served untouched")
  assert.equal((spoken.data as { kind?: unknown }).kind, undefined, "the human's picture keeps its own kind")

  const cards = projected.cards ?? []
  const own = cards.find((card) => card.kind === "view_image")
  assert.ok(own, "the echo lands on its own card kind, never on a user card")
  assert.deepEqual((own as { paths?: unknown }).paths, ["/tmp/after-1280.png"])
  const theirs = cards.find((card) => card.kind === "user")
  assert.ok(theirs, "the human's image message still lands on a user card")
  assert.equal(cards.filter((card) => card.kind === "user").length, 1)
})

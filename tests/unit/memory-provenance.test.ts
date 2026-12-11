import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmResponse, ToolContext } from "../../src/engine/durable.ts"
import { buildTools, createSession, type Session } from "../../src/engine/durable.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import { createSqliteAgentMemory } from "../../src/memory/agent-memory.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { addMemory, getMemory, setMemorySources } from "../../src/memory/memories.ts"
import { RECALL_MAX_CHARS, createRecallTool } from "../../src/memory/recall.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

function toolContext(): ToolContext {
  return { cwd: "/w", allowBash: false, timeoutMs: 5_000, maxOutputChars: RECALL_MAX_CHARS }
}

function rememberOnce(text: string): { model: string; complete(): Promise<LlmResponse> } {
  let step = 0
  return {
    model: "fake-model",
    async complete(): Promise<LlmResponse> {
      step += 1
      const toolCalls = step === 1 ? [{ callId: "c1", name: "remember", args: { kind: "fact", text } }] : []
      return {
        text: step === 1 ? "" : "记住了",
        toolCalls,
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: step === 1 ? "tool_calls" : "stop",
      }
    },
  }
}

interface Turned {
  askSeq: number
  writeSeq: number
  id: string
}

async function turn(session: Session, db: ReturnType<typeof openMemoryDb>, text: string, home: string): Promise<Turned> {
  const before = session.events().length
  await runDurableAgent({
    sessionId: session.sessionId,
    input: "把这件事记下来",
    session,
    llm: rememberOnce(text),
    tools: [...buildTools(), createRecallTool({ db })],
    cwd: "/w",
    agentDir: home,
    memory: createSqliteAgentMemory({ db }),
  })
  const fresh = session.events().slice(before)
  const ask = fresh.find((event) => event.type === "user_message")
  const write = fresh.find((event) => event.type === "memory_write")
  assert.ok(ask !== undefined, "the turn appended its user message")
  assert.ok(write !== undefined, "the remember tool appended a memory_write event")
  return { askSeq: ask.seq, writeSeq: write.seq, id: write.data.memoryId }
}

function spanOf(session: Session, from: number | undefined, to: number | undefined): string {
  const events = session.events()
  const head = events.find((event) => event.seq === from)
  const tail = events.find((event) => event.seq === to)
  return `${head?.type ?? "missing"}..${tail?.type ?? "missing"}`
}

async function newHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-provenance-"))
  dirs.push(home)
  return home
}

test("a remembered row carries the real event range of the turn that wrote it", async () => {
  const home = await newHome()
  const db = openMemoryDb(":memory:")
  try {
    const session = createSession({ sessionId: "main-range", home, cwd: "/w", model: "fake-model" })
    const turned = await turn(session, db, "控制台端口是 7333", home)
    assert.ok(turned.askSeq < turned.writeSeq, "the write happens after the ask it answers")
    const row = getMemory(db, turned.id)
    assert.equal(row?.sourceFrom, turned.askSeq, "source_from is the turn's first event")
    assert.equal(row?.sourceTo, turned.writeSeq, "source_to is the memory_write event itself")

    const read = await createRecallTool({ db }).execute({ mode: "read", ids: [turned.id] }, toolContext())
    assert.equal(read.ok, true, read.output)
    assert.ok(
      read.output.includes(`source seq ${turned.askSeq}..${turned.writeSeq}`),
      `recall read must show the true range, not a dash:\n${read.output}`,
    )
  } finally {
    db.close()
  }
})

test("the row a turn writes points at the write event", async () => {
  const home = await newHome()
  const db = openMemoryDb(":memory:")
  try {
    const session = createSession({ sessionId: "main-entry", home, cwd: "/w", model: "fake-model" })
    const seen: Array<{ seq: number }> = []
    const tools = buildTools().map((tool) =>
      tool.name !== "remember"
        ? tool
        : {
            ...tool,
            async execute(args: Record<string, unknown>, ctx: ToolContext) {
              const entry = ctx.remember?.({ kind: "fact", text: String(args.text) })
              if (entry !== undefined) seen.push(entry)
              return { ok: true, output: "stored" }
            },
          },
    )
    await runDurableAgent({
      sessionId: "main-entry",
      input: "记一下",
      session,
      llm: rememberOnce("灰发窗口只在夜间"),
      tools,
      cwd: "/w",
      agentDir: home,
      memory: createSqliteAgentMemory({ db }),
    })
    const write = session.events().find((event) => event.type === "memory_write")
    assert.ok(write !== undefined)
    assert.equal(seen.length, 1, "the tool wrote one memory")
    assert.equal(getMemory(db, write.data.memoryId)?.sourceTo, write.seq, "the row's source_to is the write event")
  } finally {
    db.close()
  }
})

test("a repeated write replaces the range with the newer turn's own range", async () => {
  const home = await newHome()
  const db = openMemoryDb(":memory:")
  try {
    const session = createSession({ sessionId: "main-repeat", home, cwd: "/w", model: "fake-model" })
    const first = await turn(session, db, "部署只在夜间窗口", home)
    const second = await turn(session, db, "部署只在夜间窗口", home)
    assert.ok(second.askSeq > first.writeSeq, "the second turn is later in the same log")
    assert.equal(second.id, first.id, "the same text lands in the same row")
    const row = getMemory(db, first.id)
    assert.equal(row?.sourceFrom, second.askSeq, "the newest write owns the start")
    assert.equal(row?.sourceTo, second.writeSeq, "the newest write owns the end")
    assert.notEqual(row?.sourceFrom, first.askSeq, "the older start is not kept")
    assert.notEqual(row?.sourceTo, first.writeSeq, "the two writes are never spliced together")
  } finally {
    db.close()
  }
})

test("the same text written from two sessions keeps a range that resolves in exactly one log", async () => {
  const home = await newHome()
  const db = openMemoryDb(":memory:")
  try {
    const sessionA = createSession({ sessionId: "main-session-a", home, cwd: "/w", model: "fake-model" })
    const sessionB = createSession({ sessionId: "main-session-b", home, cwd: "/w", model: "fake-model" })
    const first = await turn(sessionA, db, "两条会话写过同一句话", home)
    for (let index = 0; index < 6; index += 1) sessionB.appendUserMessage(`warm up ${index}`)
    const second = await turn(sessionB, db, "两条会话写过同一句话", home)
    assert.equal(second.id, first.id, "the hash dedupe folded both sessions into one row")
    assert.ok(second.askSeq > first.writeSeq, "session B's numbering is its own log")

    const row = getMemory(db, first.id)
    assert.equal(row?.sourceFrom, second.askSeq, "source_from is session B's ask")
    assert.equal(row?.sourceTo, second.writeSeq, "source_to is session B's memory_write")
    assert.equal(spanOf(sessionB, row?.sourceFrom, row?.sourceTo), "user_message..memory_write", "the range resolves in B")
    assert.notEqual(
      spanOf(sessionA, row?.sourceFrom, row?.sourceTo),
      "user_message..memory_write",
      "and it does not pretend to resolve in A",
    )
  } finally {
    db.close()
  }
})

test("setMemorySources replaces the range and refuses an inverted one", () => {
  const db = openMemoryDb(":memory:")
  try {
    const written = addMemory(db, { text: "a memory with a source", sourceSeqs: [10, 12] })
    assert.equal(written.memory.sourceFrom, 10)
    assert.equal(written.memory.sourceTo, 12)
    const replaced = setMemorySources(db, written.memory.id, 7, 9)
    assert.equal(replaced?.sourceFrom, 7, "a backfill overwrites the start instead of taking the min")
    assert.equal(replaced?.sourceTo, 9, "a backfill overwrites the end instead of taking the max")
    assert.throws(() => setMemorySources(db, written.memory.id, 20, 7), /from <= to/u)
    assert.equal(getMemory(db, written.memory.id)?.sourceFrom, 7, "the refused range changed nothing")
    assert.equal(setMemorySources(db, "mem-missing", 1, 2), undefined, "an unknown id changes nothing")
  } finally {
    db.close()
  }
})

test("a row written without any seq keeps a null source instead of inventing one", () => {
  const db = openMemoryDb(":memory:")
  try {
    const written = addMemory(db, { text: "no sources at all" })
    assert.equal(written.memory.sourceFrom, undefined)
    assert.equal(written.memory.sourceTo, undefined)
    const stored = db.prepare("SELECT source_from AS f, source_to AS t FROM memories WHERE id = ?").get(written.memory.id)
    assert.equal(stored?.f, null)
    assert.equal(stored?.t, null)
  } finally {
    db.close()
  }
})

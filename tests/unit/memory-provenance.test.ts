import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmResponse, ToolContext } from "../../src/engine/durable.ts"
import { buildTools, createSession, runAgent, type Session } from "../../src/engine/durable.ts"
import { createSqliteAgentMemory } from "../../src/memory/agent-memory.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { addMemory, getMemory, setMemorySources } from "../../src/memory/memories.ts"
import { RECALL_MAX_CHARS, createRecallTool } from "../../src/memory/recall.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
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

async function turn(session: Session, db: ReturnType<typeof openMemoryDb>, text: string): Promise<Turned> {
  const before = session.events().length
  await runAgent({
    sessionId: session.sessionId,
    input: "把这件事记下来",
    session,
    llm: rememberOnce(text),
    tools: [...buildTools(), createRecallTool({ db })],
    cwd: "/w",
    memory: createSqliteAgentMemory({ db }),
  })
  const fresh = session.events().slice(before)
  const ask = fresh.find((event) => event.type === "user_message")
  const write = fresh.find((event) => event.type === "memory_write")
  assert.ok(ask !== undefined, "the turn appended its user message")
  assert.ok(write !== undefined, "the remember tool appended a memory_write event")
  return { askSeq: ask.seq, writeSeq: write.seq, id: write.data.memoryId }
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
    const turned = await turn(session, db, "控制台端口是 7333")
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

test("the entry the tool hands back points at the write event", async () => {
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
    await runAgent({
      sessionId: "main-entry",
      input: "记一下",
      session,
      llm: rememberOnce("灰发窗口只在夜间"),
      tools,
      cwd: "/w",
      memory: createSqliteAgentMemory({ db }),
    })
    const write = session.events().find((event) => event.type === "memory_write")
    assert.ok(write !== undefined)
    assert.equal(seen.length, 1, "the tool wrote one memory")
    assert.equal(seen[0]?.seq, write.seq, "toEntry().seq is the source_to of the row")
    assert.equal(getMemory(db, write.data.memoryId)?.sourceTo, seen[0]?.seq)
  } finally {
    db.close()
  }
})

test("a repeated write widens the range with min and max instead of overwriting it", async () => {
  const home = await newHome()
  const db = openMemoryDb(":memory:")
  try {
    const session = createSession({ sessionId: "main-repeat", home, cwd: "/w", model: "fake-model" })
    const first = await turn(session, db, "部署只在夜间窗口")
    const second = await turn(session, db, "部署只在夜间窗口")
    assert.ok(second.askSeq > first.writeSeq, "the second turn is later in the same log")
    assert.equal(second.id, first.id, "the same text lands in the same row")
    const row = getMemory(db, first.id)
    assert.equal(row?.sourceFrom, first.askSeq, "the older start wins")
    assert.equal(row?.sourceTo, second.writeSeq, "the newer write wins")
  } finally {
    db.close()
  }
})

test("setMemorySources widens an existing range and never narrows it", () => {
  const db = openMemoryDb(":memory:")
  try {
    const written = addMemory(db, { text: "a memory with a source", sourceSeqs: [10, 12] })
    assert.equal(written.memory.sourceFrom, 10)
    assert.equal(written.memory.sourceTo, 12)
    const widened = setMemorySources(db, written.memory.id, 7, 20)
    assert.equal(widened?.sourceFrom, 7)
    assert.equal(widened?.sourceTo, 20)
    const narrowed = setMemorySources(db, written.memory.id, 11, 13)
    assert.equal(narrowed?.sourceFrom, 7, "a later, smaller start does not shrink the range")
    assert.equal(narrowed?.sourceTo, 20, "a later, smaller end does not shrink the range")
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

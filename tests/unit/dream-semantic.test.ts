import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { DatabaseSync } from "node:sqlite"
import { openMemoryDb } from "../../src/memory/db.ts"
import { DREAM_SEMANTIC_SIMILARITY, openDreamSemantic } from "../../src/memory/dream-semantic.ts"
import { openDreamSink } from "../../src/memory/dream-sink.ts"
import { listDreamRuns, runDream, type DreamLlm } from "../../src/memory/dream.ts"
import type { Embedder } from "../../src/memory/embeddings.ts"
import type { LogEvent } from "../../src/memory/events.ts"
import { addMemory, getMemory, listMemories } from "../../src/memory/memories.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function tempHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-dream-semantic-"))
  dirs.push(home)
  return home
}

function clock(): () => Date {
  let at = Date.parse("2026-12-07T08:00:00.000Z")
  return () => new Date((at += 1_000))
}

const CONVERSATION: LogEvent[] = [
  { seq: 0, ts: "2026-12-07T07:50:00.000Z", type: "user_message", data: { text: "继续做语义去重" } },
  { seq: 1, ts: "2026-12-07T07:51:00.000Z", type: "assistant_message", data: { text: "好，拿现成的 embedding 管线" } },
]

function replying(text: string): DreamLlm {
  return {
    async complete() {
      return { text }
    },
  }
}

function memoryReply(text: string): string {
  return JSON.stringify({ memories: [{ text, kind: "lesson" }] })
}

function keywordEmbedder(word: string): Embedder {
  return async (texts) => texts.map((text) => (text.includes(word) ? [1, 0, 0] : [0, 1, 0]))
}

const sameVector: Embedder = async (texts) => texts.map(() => [1, 0, 0])

interface Harness {
  db: DatabaseSync
  agentHome: string
  now: () => Date
}

async function harness(): Promise<Harness> {
  return { db: openMemoryDb(":memory:"), agentHome: await tempHome(), now: clock() }
}

test("a semantic restatement is skipped and counted apart from the token duplicates", async () => {
  const opened = await harness()
  try {
    const seeded = addMemory(opened.db, {
      text: "wheat rotation keeps the field nitrogen balanced",
      kind: "lesson",
      now: opened.now(),
    })
    const draft = "crop sequencing protects soil chemistry over the season"
    const result = await runDream({
      db: opened.db,
      agentHome: opened.agentHome,
      events: CONVERSATION,
      llm: replying(memoryReply(draft)),
      embedder: sameVector,
      now: opened.now,
    })
    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(result.added, 0, "the restatement never lands")
    assert.equal(result.skippedSemantic, 1, "the skip is counted as semantic")
    assert.equal(result.skippedDuplicate, 0, "the token gate did not claim it")
    assert.deepEqual(listMemories(opened.db).map((memory) => memory.text), [seeded.memory.text])
    const runs = listDreamRuns(opened.db, { limit: 1 })
    assert.equal(runs[0]?.skippedSemantic, 1, "the run row carries the semantic skip")
  } finally {
    opened.db.close()
  }
})

test("a semantically similar draft that says more replaces the thin row", async () => {
  const opened = await harness()
  try {
    const old = "polishing the flywheel housing"
    const next = "polishing the flywheel housing by hand after every teardown, then torquing the bolts to spec"
    const seeded = addMemory(opened.db, { text: old, kind: "lesson", now: opened.now() })
    const result = await runDream({
      db: opened.db,
      agentHome: opened.agentHome,
      events: CONVERSATION,
      llm: replying(memoryReply(next)),
      embedder: keywordEmbedder("flywheel"),
      now: opened.now,
    })
    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(result.added, 1, "the fuller draft still lands")
    assert.equal(result.skippedSemantic, 0, "a fuller draft is never swallowed")
    assert.equal(result.supersededDuplicate, 1, "the thin row is replaced")
    assert.notEqual(getMemory(opened.db, seeded.memory.id)?.supersededBy, undefined, "the old row points forward")
    assert.deepEqual(listMemories(opened.db).map((memory) => memory.text), [next])
  } finally {
    opened.db.close()
  }
})

test("an embedding failure degrades to the token gate instead of failing the write", async () => {
  const opened = await harness()
  try {
    const warnings: string[] = []
    const result = await runDream({
      db: opened.db,
      agentHome: opened.agentHome,
      events: CONVERSATION,
      llm: replying(memoryReply("quarry blasting licenses renew every spring")),
      embedder: async () => {
        throw new Error("gateway timeout")
      },
      warn: (message) => warnings.push(message),
      now: opened.now,
    })
    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(result.added, 1, "the draft lands without the semantic check")
    assert.equal(result.skippedSemantic, 0, "nothing was judged semantically")
    assert.equal(
      warnings.some((message) => message.includes("semantic duplicate check was skipped")),
      true,
      "the degradation is reported",
    )
  } finally {
    opened.db.close()
  }
})

test("the token gate still catches a duplicate after the embedding request failed", async () => {
  const opened = await harness()
  try {
    const kept = addMemory(opened.db, {
      text: "core amber basil cedar daisy elm fern ginger",
      kind: "lesson",
      now: opened.now(),
    })
    const result = await runDream({
      db: opened.db,
      agentHome: opened.agentHome,
      events: CONVERSATION,
      llm: replying(memoryReply("core amber basil cedar daisy elm fern ginger hazel")),
      embedder: async () => {
        throw new Error("no route to host")
      },
      now: opened.now,
    })
    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(result.added, 0, "the token gate holds without embeddings")
    assert.equal(result.skippedDuplicate, 1, "the token skip is counted")
    assert.deepEqual(listMemories(opened.db).map((memory) => memory.text), [kept.memory.text])
  } finally {
    opened.db.close()
  }
})

test("the semantic layer reports its own per-run embedding cost", async () => {
  const opened = await harness()
  try {
    addMemory(opened.db, { text: "kiln temperature drift bends the glaze", kind: "lesson", now: opened.now() })
    const sink = await openDreamSink(
      opened.db,
      [{ text: "glaze chemistry shifts with the kiln curve", kind: "lesson" }],
      [{ text: "kiln logs belong in the batch folder", scope: "memory", confidence: 0.6 }],
      { now: opened.now(), embedder: keywordEmbedder("kiln") },
    )
    const stats = sink.semantic()
    assert.equal(stats.enabled, true, "the semantic layer ran")
    assert.equal(stats.degraded, false, "the embedder answered")
    assert.equal(stats.texts, 3, "two drafts and one candidate were embedded")
    assert.equal(stats.calls, 1, "one batch call covers three texts")
    assert.equal(stats.chars > 0, true, "the char estimate is reported")
    assert.equal(stats.calls, Math.ceil(stats.texts / 32), "the call count follows the batch size")
  } finally {
    opened.db.close()
  }
})

test("a vector below the threshold does not judge a draft a duplicate", async () => {
  const opened = await harness()
  try {
    addMemory(opened.db, { text: "sourdough starter needs daily feeding", kind: "lesson", now: opened.now() })
    const judge = await openDreamSemantic(
      opened.db,
      [{ text: "hydraulic press maintenance checklist", kind: "lesson" }],
      { now: opened.now(), embedder: keywordEmbedder("starter") },
    )
    assert.equal(DREAM_SEMANTIC_SIMILARITY, 0.85, "the threshold starts where the plan says")
    assert.equal(judge.judge({ text: "hydraulic press maintenance checklist", kind: "lesson" }), undefined)
    assert.equal(judge.stats().enabled, true, "the layer was available")
  } finally {
    opened.db.close()
  }
})

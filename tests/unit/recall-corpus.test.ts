import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import {
  MIN_COPIED_QUERIES,
  detectCopiedQueries,
  querySentencesFromMessages,
  scanRecallCorpus,
} from "../../src/memory/recall-corpus.ts"

const REPEATED_QUERY = "为什么部署后仍然没有生效"

const SINGLE_QUERY = "怎么确认任务真的已经跑完"

const SECOND_SINGLE_QUERY = "缓存为什么一直不命中"

const PARAPHRASE = "部署以后没看到改动起作用，任务跑完了没有需要核实"

const MESSAGES = [
  `我先问两个问题：${REPEATED_QUERY}？${SINGLE_QUERY}？`,
  `再确认一次：${REPEATED_QUERY}？${SECOND_SINGLE_QUERY}？`,
  "今天是个好天气，我们出去吃饭吧。",
]

function fixture(rows: Array<{ id: string; kind: string; text: string; supersededBy?: string }>): DatabaseSync {
  const db = new DatabaseSync(":memory:")
  db.exec(`
CREATE TABLE events (seq INTEGER PRIMARY KEY, ts TEXT, type TEXT, data TEXT NOT NULL);
CREATE TABLE memories (
  id TEXT PRIMARY KEY, kind TEXT, text TEXT NOT NULL, tags TEXT, importance REAL, confidence REAL,
  created_at TEXT, updated_at TEXT, superseded_by TEXT, source_from INTEGER, source_to INTEGER
);
`)
  const insertEvent = db.prepare("INSERT INTO events(seq, ts, type, data) VALUES (?, ?, ?, ?)")
  MESSAGES.forEach((text, index) => {
    insertEvent.run(index + 1, "2026-11-23T00:00:00.000Z", "user_message", JSON.stringify({ text }))
  })
  insertEvent.run(99, "2026-11-23T00:00:00.000Z", "assistant_message", JSON.stringify({ text: REPEATED_QUERY }))
  const insertMemory = db.prepare(
    "INSERT INTO memories(id, kind, text, tags, importance, confidence, created_at, updated_at, superseded_by) VALUES (?, ?, ?, '[]', 0.5, 0.8, '2026-11-23T00:00:00.000Z', '2026-11-23T00:00:00.000Z', ?)",
  )
  for (const row of rows) insertMemory.run(row.id, row.kind, row.text, row.supersededBy ?? null)
  return db
}

test("a memory quoting two known query sentences is flagged with both matches", () => {
  const db = fixture([{ id: "mem-quoted", kind: "fact", text: `验收记录：${REPEATED_QUERY} 和 ${SINGLE_QUERY} 都要重测` }])
  const result = scanRecallCorpus(db)
  assert.equal(result.findings.length, 1)
  assert.equal(result.findings[0].id, "mem-quoted")
  assert.deepEqual(result.findings[0].matchedQueries, [REPEATED_QUERY, SINGLE_QUERY])
  assert.ok(result.findings[0].snippet.includes(REPEATED_QUERY))
  db.close()
})

test("a memory quoting only one known query sentence stays unflagged because the threshold is two", () => {
  const db = fixture([{ id: "mem-single", kind: "fact", text: `排查记录：${SINGLE_QUERY}` }])
  assert.deepEqual(scanRecallCorpus(db).findings, [])
  db.close()
})

test("a memory that only paraphrases a query sentence is not flagged", () => {
  const db = fixture([{ id: "mem-paraphrase", kind: "lesson", text: PARAPHRASE }])
  assert.deepEqual(scanRecallCorpus(db).findings, [])
  db.close()
})

test("a corpus that never quotes user sentences yields no findings", () => {
  const db = fixture([{ id: "mem-clean", kind: "lesson", text: "写记忆只写可复用的规则，不抄用户原句。" }])
  const result = scanRecallCorpus(db)
  assert.deepEqual(result.findings, [])
  assert.equal(result.messages, MESSAGES.length)
  db.close()
})

test("two quoted sentences that never repeat across messages stay unflagged because neither proves corpus pollution", () => {
  const db = fixture([{ id: "mem-once", kind: "fact", text: `${SINGLE_QUERY}，以及 ${SECOND_SINGLE_QUERY}` }])
  assert.deepEqual(scanRecallCorpus(db).findings, [])
  db.close()
})

test("a superseded memory quoting queries is skipped unless superseded rows are requested", () => {
  const text = `${REPEATED_QUERY}，以及 ${SINGLE_QUERY}`
  const db = fixture([{ id: "mem-old", kind: "fact", text, supersededBy: "mem-new" }])
  assert.deepEqual(scanRecallCorpus(db).findings, [])
  assert.deepEqual(
    scanRecallCorpus(db, { includeSuperseded: true }).findings.map((finding) => finding.id),
    ["mem-old"],
  )
  db.close()
})

test("the shared detector accepts an explicit query list and the default match threshold is two", () => {
  const sentences = querySentencesFromMessages(MESSAGES)
  assert.ok(sentences.some((sentence) => sentence.text === REPEATED_QUERY && sentence.messages === 2))
  assert.ok(sentences.every((sentence) => sentence.text !== "今天是个好天气"))
  const findings = detectCopiedQueries(
    [{ id: "mem-direct", kind: "fact", text: `${REPEATED_QUERY} / ${SINGLE_QUERY}` }],
    sentences,
  )
  assert.equal(findings.length, 1)
  assert.equal(MIN_COPIED_QUERIES, 2)
})

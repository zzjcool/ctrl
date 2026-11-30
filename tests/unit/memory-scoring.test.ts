import assert from "node:assert/strict"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  addMemory,
  listMemories,
  memoryScore,
  searchMemories,
  searchMemoriesScored,
} from "../../src/memory/memories.ts"

const NOW = new Date("2026-11-20T09:00:00.000Z")

function scoredIds(db: DatabaseSync, query: string): string[] {
  return searchMemoriesScored(db, query, { limit: 20, now: NOW }).map((entry) => entry.row.id)
}

test("confidence is part of the weight, so a shakier row loses at equal coverage", () => {
  const db = openMemoryDb(":memory:")
  try {
    const shaky = addMemory(db, { text: "缓存要查实例生命周期", importance: 0.5, confidence: 0.5, now: NOW }).memory
    const sure = addMemory(db, { text: "缓存要查实例生命周期配置", importance: 0.5, confidence: 1, now: NOW }).memory
    const scored = searchMemoriesScored(db, "缓存要查实例生命周期", { limit: 5, now: NOW })
    const a = scored.find((entry) => entry.row.id === shaky.id)
    const b = scored.find((entry) => entry.row.id === sure.id)
    assert.ok(a !== undefined && b !== undefined)
    assert.ok(b.score > a.score, `higher confidence must score higher: ${a.score} vs ${b.score}`)
  } finally {
    db.close()
  }
})

test("length normalisation prefers the shorter row when both cover the query", () => {
  const db = openMemoryDb(":memory:")
  try {
    const short = addMemory(db, { text: "缓存生效", importance: 0.5, now: NOW }).memory
    const long = addMemory(db, {
      text: "缓存生效这件事其实还要看实例生命周期和配置到底有没有真的刷新过一遍",
      importance: 0.5,
      now: NOW,
    }).memory
    const scored = searchMemoriesScored(db, "缓存生效", { limit: 5, now: NOW })
    assert.deepEqual(
      scored.map((entry) => entry.row.id),
      [short.id, long.id],
      "the denser row wins before importance or recency get a say",
    )
    assert.ok((scored[0]?.score ?? 0) > (scored[1]?.score ?? 0))
  } finally {
    db.close()
  }
})

test("the relevance gate drops a row that covers only a sliver of a multi-term query", () => {
  const db = openMemoryDb(":memory:")
  try {
    const answer = addMemory(db, { text: "缓存 生效 问题 根因", importance: 0.5, now: NOW }).memory
    addMemory(db, { text: "缓存 顺带一提", importance: 1, now: NOW })
    assert.deepEqual(scoredIds(db, "缓存 生效 问题"), [answer.id], "one of three terms is below half the best coverage")
  } finally {
    db.close()
  }
})

test("an empty query and a punctuation-only query behave the same way", () => {
  const db = openMemoryDb(":memory:")
  try {
    addMemory(db, { text: "窗口压缩在每轮开始前做", importance: 0.9, now: NOW })
    addMemory(db, { text: "部署走 herdr", importance: 0.4, now: NOW })
    const blank = scoredIds(db, "   ")
    const punctuation = scoredIds(db, "！？——…，，")
    assert.equal(blank.length, 2)
    assert.deepEqual(punctuation, blank, "punctuation carries no term, so it is the same query as blank")
    assert.deepEqual(
      listMemories(db, { query: "！？——…", now: NOW }).map((row) => row.id),
      listMemories(db, { now: NOW }).map((row) => row.id),
      "the listing path agrees with the scored path",
    )
  } finally {
    db.close()
  }
})

test("a four-character query never scores by its overlapping n-gram count", () => {
  const db = openMemoryDb(":memory:")
  try {
    const row = addMemory(db, { text: "管道退出状态记错就会误报通过", importance: 0.5, now: NOW }).memory
    const scored = searchMemoriesScored(db, "退出状态", { limit: 5, now: NOW })
    assert.equal(scored[0]?.row.id, row.id)
    const score = scored[0]?.score ?? 0
    const weight = memoryScore(row, NOW)
    assert.ok(score > 0)
    assert.ok(score <= weight * 1.2, `the score is a coverage share of the weight, not a character count: ${score} vs ${weight}`)
  } finally {
    db.close()
  }
})

test("the candidate query really consults bm25 and the relevance column feeds the rank", () => {
  const db = openMemoryDb(":memory:")
  try {
    addMemory(db, { text: "the sidecar caches the working tree cwd", importance: 0.5, now: NOW })
    addMemory(db, { text: "the build box runs linux and the sidecar", importance: 0.5, now: NOW })
    const seen: string[] = []
    const probe = new Proxy(db, {
      get(target, key) {
        const value = Reflect.get(target, key, target)
        if (key !== "prepare") return typeof value === "function" ? value.bind(target) : value
        return (sql: string) => {
          if (sql.includes("memories_fts MATCH")) seen.push(sql)
          return target.prepare(sql)
        }
      },
    })
    searchMemories(probe, "sidecar", { limit: 5 })
    assert.equal(seen.length, 1, "one MATCH statement is prepared")
    assert.match(seen[0] ?? "", /bm25\(memories_fts\)/, "bm25 is selected, not just ordered by")
    assert.match(seen[0] ?? "", /NOT INDEXED/)
  } finally {
    db.close()
  }
})

test("a keyword that only appears in the tags still scores through the haystack", () => {
  const db = openMemoryDb(":memory:")
  try {
    const tagged = addMemory(db, { text: "部署前先跑四套测试", tags: ["deployment"], importance: 0.5, now: NOW }).memory
    assert.deepEqual(
      searchMemories(db, "deployment", { limit: 5, now: NOW }).map((row) => row.id),
      [tagged.id],
    )
  } finally {
    db.close()
  }
})

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { migrate, openMemoryDb } from "../../src/memory/db.ts"
import { buildTools, type MemoryEntry } from "../../src/engine/durable.ts"
import {
  EVENT_RECALL_CHARS,
  createSqliteAgentMemory,
  engineKind,
  LESSON_RECALL_BOOST,
  toEntry,
} from "../../src/memory/agent-memory.ts"
import { runDream, type DreamLlm } from "../../src/memory/dream.ts"
import type { LogEvent } from "../../src/memory/events.ts"
import {
  addMemory,
  ensureMemoryIndex,
  getMemory,
  searchMemories,
  searchMemoriesScored,
  searchTerms,
  supersedeMemory,
  updateMemory,
} from "../../src/memory/memories.ts"
import { createSearchContextTool } from "../../src/memory/tools.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import type { DatabaseSync } from "node:sqlite"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function home(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-agent-memory-"))
  dirs.push(dir)
  return dir
}

function dreamLlm(reply: string): DreamLlm {
  return { async complete() { return { text: reply } } }
}

const EVENTS: LogEvent[] = [
  { seq: 0, ts: "2026-11-20T07:50:00.000Z", type: "user_message", data: { text: "以后中文回答就行" } },
  { seq: 1, ts: "2026-11-20T07:51:00.000Z", type: "assistant_message", data: { text: "好，记住了" } },
]

const context = { cwd: "/w", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }

test("a memory written by a dream is recalled by the agent loop when the question covers its words", async () => {
  const dir = await home()
  const db = openMemoryDb(":memory:")
  try {
    const dreamed = await runDream({
      db,
      agentHome: dir,
      events: EVENTS,
      llm: dreamLlm(
        JSON.stringify({
          memories: [{ kind: "preference", text: "用户喜欢用中文交流", tags: ["style"], importance: 0.9 }],
        }),
      ),
    })
    assert.equal(dreamed.error, undefined, `dream failed: ${dreamed.error}`)

    const memory = createSqliteAgentMemory({ db })

    const hits = memory.recall({ text: "中文交流", limit: 8 })
    assert.equal(hits.length, 1, "the dream-written memory must come back")
    assert.equal(hits[0]?.entry.text, "用户喜欢用中文交流")
    assert.equal(hits[0]?.entry.kind, "preference")
    assert.deepEqual(hits[0]?.entry.tags, ["style"])
    assert.equal(hits[0]?.entry.salience, 0.9, "importance and salience are the same knob")
    assert.equal(hits[0]?.entry.seq, 1, "the entry points back at the log it came from")
    assert.ok((hits[0]?.score ?? 0) > 0, "a hit carries a positive score")

    assert.deepEqual(Object.keys(hits[0]?.entry ?? {}).sort(), ["id", "kind", "salience", "seq", "tags", "text", "ts"])
  } finally {
    db.close()
  }
})

test("remember writes the table and recall reads it back", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const memory = createSqliteAgentMemory({ db })

    const remember = buildTools().find((tool) => tool.name === "remember")
    assert.ok(remember, "the engine ships a remember tool")
    const written = await remember.execute(
      { kind: "fact", text: "the build box runs Go 1.23", tags: ["build"], salience: 0.4 },
      { ...context, remember: (input) => memory.remember(input) },
    )
    assert.equal(written.ok, true, written.output)
    const entry = JSON.parse(written.output) as MemoryEntry
    assert.equal(entry.kind, "fact")
    assert.equal(entry.salience, 0.4, "salience is importance")
    assert.ok(entry.id.startsWith("mem-"))

    const hits = memory.recall({ text: "which Go version is on the build box?", limit: 5 })
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.entry.id, entry.id)
    assert.equal(hits[0]?.entry.text, "the build box runs Go 1.23")

    const again = memory.remember({ kind: "fact", text: "the  build box runs Go 1.23." })
    assert.equal(again.id, entry.id)
    assert.equal(memory.recall({ text: "build box", limit: 5 }).length, 1)
  } finally {
    db.close()
  }
})

test("a lesson's boost does not outrank a memory that actually matches the question", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const memory = createSqliteAgentMemory({ db })
    const fact = addMemory(db, { kind: "fact", text: "the memory database is a SQLite FTS5 index over events" }).memory
    addMemory(db, { kind: "lesson", text: "always run the full test suite before proposing a change" })
    const hits = memory.recall({ text: "sqlite fts5 index", limit: 5 })
    assert.equal(hits[0]?.entry.id, fact.id, "relevance comes first; the boost only breaks ties")
  } finally {
    db.close()
  }
})

test("a decision keeps its own kind instead of being coerced to fact", () => {
  const db = openMemoryDb(":memory:")
  try {
    addMemory(db, { text: "窗口压缩在每轮开始前做", kind: "decision", importance: 0.9 })
    const memory = createSqliteAgentMemory({ db })
    assert.equal(engineKind("decision"), "decision")
    assert.equal(engineKind("unknown"), "fact")
    const hits = memory.recall({ text: "窗口压缩", limit: 5 })
    assert.equal(hits.length, 1, "a decision is still recallable")
    assert.equal(hits[0]?.entry.kind, "decision", "the wire type carries decision now")
    assert.equal(memory.recall({ text: "窗口压缩", kinds: ["decision"], limit: 5 }).length, 1)
    assert.equal(memory.recall({ text: "窗口压缩", kinds: ["fact"], limit: 5 }).length, 0)
    assert.equal(memory.recall({ text: "窗口压缩", kinds: ["skill"], limit: 5 }).length, 0)
  } finally {
    db.close()
  }
})

test("a two-character Chinese query finds the memory through the LIKE fallback", async () => {
  const db = openMemoryDb(":memory:")
  try {
    addMemory(db, { text: "编译很慢，要加缓存", kind: "fact" })
    addMemory(db, { text: "部署走 herdr", kind: "fact" })
    const memory = createSqliteAgentMemory({ db })

    const hits = memory.recall({ text: "编译", limit: 5 })
    assert.equal(hits.length, 1, "「编译」 is two characters: trigram cannot answer, LIKE must")
    assert.match(hits[0]?.entry.text ?? "", /编译很慢/)

    assert.equal(memory.recall({ text: "缓", limit: 5 }).length, 1)
    assert.equal(memory.recall({ text: "缓存", limit: 5 }).length, 1)
    assert.equal(memory.recall({ text: "机器人", limit: 5 }).length, 0)
  } finally {
    db.close()
  }
})

test("a skill recall fills its whole budget when the skills rank past the three-times candidate window", () => {
  const db = openMemoryDb(":memory:")
  try {
    for (let index = 0; index < 30; index += 1) {
      addMemory(db, { text: `缓存失效要查实例生命周期，事实第 ${index} 条`, kind: "fact", importance: 0.9 })
    }
    const skills: string[] = []
    for (let index = 0; index < 8; index += 1) {
      const written = addMemory(db, { text: `缓存失效要查实例生命周期，技能第 ${index} 条`, kind: "skill", importance: 0.5 })
      skills.push(written.memory.id)
    }
    const memory = createSqliteAgentMemory({ db })

    const hits = memory.recall({ text: "缓存失效", limit: 8, kinds: ["skill"] })

    assert.deepEqual(
      hits.map((hit) => hit.entry.id).sort(),
      [...skills].sort(),
      "the kind filter must see every ranked candidate, not only the first three-times window",
    )
  } finally {
    db.close()
  }
})

test("a memory that quotes the question never crowds the row that answers it out of the recall", () => {
  const db = openMemoryDb(":memory:")
  try {
    const question = "召回候选太窄要怎么放宽"
    const quoted = addMemory(db, { text: question, kind: "fact", importance: 0.9 }).memory
    const clean = addMemory(db, {
      text: "召回候选太窄时先量 3x/5x/8x 各档的填满率，再决定放宽哪一档",
      kind: "lesson",
      importance: 0.5,
    }).memory
    const memory = createSqliteAgentMemory({ db })

    const ids = memory.recall({ text: question, limit: 8 }).map((hit) => hit.entry.id)

    assert.ok(ids.includes(quoted.id), "the row quoting the question is still a candidate")
    assert.ok(ids.includes(clean.id), "the row that answers the question must ride along instead of being squeezed out")
  } finally {
    db.close()
  }
})

test("a Chinese phrase is fanned out into terms that find the memory it covers", () => {
  const terms = searchTerms("我们上次说的那个编译很慢的问题，你还记得吗")
  assert.ok(terms.length > 3, `expected several terms, got ${JSON.stringify(terms)}`)
  assert.ok(terms.includes("编译很"), "three-character CJK n-grams feed the trigram index")
  assert.ok(terms.includes("编译"), "two-character CJK n-grams feed the LIKE fallback")

  const db = openMemoryDb(":memory:")
  try {
    addMemory(db, { text: "编译很慢，要加缓存", kind: "fact" })
    addMemory(db, { text: "部署走 herdr", kind: "fact" })
    const memory = createSqliteAgentMemory({ db })
    const hits = memory.recall({ text: "编译很慢的问题", limit: 5 })
    assert.equal(hits.length, 1, "a sentence, not a keyword, must still recall")
    assert.match(hits[0]?.entry.text ?? "", /编译很慢/)
  } finally {
    db.close()
  }
})

test("a superseded memory is not recalled, and its replacement is", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const old = addMemory(db, { text: "Go 活在构建机上", kind: "fact" })
    const replacement = addMemory(db, { text: "Go 换到笔记本上了", kind: "fact" })
    assert.equal(supersedeMemory(db, old.memory.id, replacement.memory.id), true)

    const memory = createSqliteAgentMemory({ db })
    assert.equal(
      memory.recall({ text: "构建机", limit: 5 }).length,
      0,
      "only the superseded row answers this, so the chain must hide it",
    )
    const hits = memory.recall({ text: "笔记本", limit: 5 })
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.entry.id, replacement.memory.id)
    assert.equal(hits[0]?.entry.supersededBy, undefined)

    const gone = addMemory(db, { text: "部署走 herdr", kind: "fact" })
    db.prepare("UPDATE memories SET superseded_by = ? WHERE id = ?").run(`deleted:${gone.memory.id}`, gone.memory.id)
    assert.ok(!memory.recall({ text: "部署走 herdr", limit: 5 }).some((hit) => hit.entry.id === gone.memory.id))

    const all = memory.recall({ text: "Go", includeSuperseded: true, limit: 5 })
    assert.ok(all.some((hit) => hit.entry.id === old.memory.id), "includeSuperseded shows the chain")
  } finally {
    db.close()
  }
})

test("editing a memory re-indexes it: the old text stops matching", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const row = addMemory(db, { text: "the build box runs Go", kind: "fact" })
    updateMemory(db, row.memory.id, { text: "the laptop runs Go" })
    const memory = createSqliteAgentMemory({ db })
    assert.equal(memory.recall({ text: "build box", limit: 5 }).length, 0, "the old text is gone from the index")
    assert.equal(memory.recall({ text: "laptop runs", limit: 5 }).length, 1)
  } finally {
    db.close()
  }
})

test("a broken database answers recall with nothing and refuses to pretend to remember", () => {
  const memory = createSqliteAgentMemory({ db: undefined, warn: () => undefined })
  assert.deepEqual(memory.recall({ text: "anything" }), [], "a degraded database must not break a turn")
  assert.throws(() => memory.remember({ kind: "fact", text: "x" }), /unavailable/)
})

test("toEntry carries the log position a memory came from", () => {
  const db = openMemoryDb(":memory:")
  try {
    const row = addMemory(db, { text: "a fact", sourceSeqs: [3, 7], now: new Date("2026-11-20T08:00:00.000Z") })
    const entry = toEntry(row.memory)
    assert.equal(entry.seq, 7)
    assert.equal(entry.ts, "2026-11-20T08:00:00.000Z")
    assert.equal(entry.kind, "fact")
  } finally {
    db.close()
  }
})

test("search_context lists memories as memories, ahead of the event hits", async () => {
  const dir = await home()
  const eventsFile = path.join(dir, "sessions", "main", "events.jsonl")
  const db = openMemoryDb(":memory:")
  try {
    addMemory(db, { text: "编译很慢，要加缓存", kind: "decision", importance: 0.9 })

    const index = createMemoryIndex({ agentHome: dir, eventsFile })
    try {
      const tool = createSearchContextTool({ index, db })
      const result = await tool.execute({ query: "编译" }, context)
      assert.equal(result.ok, true)
      assert.match(result.output, /\[[\d-]+ [\d:]+ memory mem-[\w-]+\] 编译很慢，要加缓存/)
      assert.doesNotMatch(result.output, /no matches/)

      const nothing = await tool.execute({ query: "量子纠缠" }, context)
      assert.match(nothing.output, /no matches/)

      const paged = await tool.execute({ query: "编译", before: 5 }, context)
      assert.match(paged.output, /no matches/)
    } finally {
      index.close()
    }
  } finally {
    db.close()
  }
})

test("a query for lesson fans out to the Chinese words for it", () => {
  const terms = searchTerms("lesson")
  assert.ok(terms.includes("经验"), `expected 经验 in ${JSON.stringify(terms)}`)
  assert.ok(terms.includes("教训"), `expected 教训 in ${JSON.stringify(terms)}`)
  assert.ok(searchTerms("经验").includes("lesson"), "a Chinese query must reach the English kind")
  assert.ok(searchTerms("教训").includes("lesson"), "the other Chinese word must reach it too")

  const db = openMemoryDb(":memory:")
  try {
    const lesson = addMemory(db, {
      kind: "lesson",
      text: "应用前跑齐 typecheck 与四套测试",
      tags: ["lesson", "code"],
    }).memory
    addMemory(db, { kind: "skill", text: "部署走 herdr", tags: ["deploy"] })
    const hits = searchMemories(db, "经验")
    assert.ok(hits.some((row) => row.id === lesson.id), "经验 must find a lesson through its tag, not just its text")
    assert.ok(hits.every((row) => row.id === lesson.id), "nothing unrelated may ride along")
  } finally {
    db.close()
  }
})

test("recall treats a lesson as skill-shaped knowledge, in one direction only", () => {
  const db = openMemoryDb(":memory:")
  try {
    const memory = createSqliteAgentMemory({ db })
    const lesson = addMemory(db, {
      kind: "lesson",
      text: "always run the full test suite before proposing a change",
    }).memory
    const skill = addMemory(db, { kind: "skill", text: "propose a change only after the full test suite runs" }).memory
    const fact = addMemory(db, { kind: "fact", text: "the full test suite lives under tests" }).memory

    const skills = memory.recall({ text: "full test suite", kinds: ["skill"], limit: 10 })
    const skillIds = skills.map((hit) => hit.entry.id)
    assert.ok(skillIds.includes(lesson.id), "kinds=[skill] must include lessons")
    assert.ok(skillIds.includes(skill.id), "kinds=[skill] must still include skills")
    assert.ok(!skillIds.includes(fact.id), "kinds=[skill] must not drag facts in")

    const lessons = memory.recall({ text: "full test suite", kinds: ["lesson"], limit: 10 })
    assert.deepEqual(lessons.map((hit) => hit.entry.id), [lesson.id], "kinds=[lesson] is lessons only")
    assert.ok(!lessons.some((hit) => hit.entry.kind === "skill"), "a skill is not a lesson")
  } finally {
    db.close()
  }
})

test("the remember tool offers lesson and files it as a lesson", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const memory = createSqliteAgentMemory({ db })
    const remember = buildTools().find((tool) => tool.name === "remember")
    assert.ok(remember, "the engine ships a remember tool")
    const properties = remember.parameters.properties as Record<string, { enum?: unknown[]; description?: string }>
    const kind = properties.kind
    assert.ok(kind?.enum?.includes("lesson"), "lesson must be an offerable kind")
    assert.match(kind?.description ?? "", /lesson/i, "the kind parameter must explain when to pick lesson")
    assert.match(remember.description, /lesson/i, "the tool description must name lesson")

    const written = await remember.execute(
      { kind: "lesson", text: "when the build fails, read the first error before the last" },
      { ...context, remember: (input) => memory.remember(input) },
    )
    assert.equal(written.ok, true, written.output)
    const entry = JSON.parse(written.output) as MemoryEntry
    assert.equal(getMemory(db, entry.id)?.kind, "lesson", "the row on disk is a lesson")
  } finally {
    db.close()
  }
})

const FTS_PLAN_QUERY = "工作树 sidecar memory recall 保护路径 自动合并"

const FTS_PLAN_CORPUS = [
  "工作树切换后重新读取 sidecar 的 cwd，否则工具会在错误的目录里跑",
  "memory recall 把整段输入拆成 search terms，proposal 与 dream 共用一张表",
  "自动合并前要跑齐 typecheck 与四套测试，保护路径之外的分支只允许 reconcile",
  "delegate the long suite to a worker pi and wait with herdr agent wait",
]

interface FtsQuery {
  sql: string
  args: Array<string | number>
}

function seedFtsPlanCorpus(db: DatabaseSync, total: number): void {
  const insert = db.prepare(
    "INSERT INTO memories(id, kind, text, tags, importance, confidence, created_at, updated_at, superseded_by) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
  const at = "2026-11-20T08:00:00.000Z"
  for (let index = 0; index < total; index += 1) {
    const text = `${FTS_PLAN_CORPUS[index % FTS_PLAN_CORPUS.length] ?? ""} #${index}`
    const superseded = index % 20 === 0 ? "mem-gone" : null
    insert.run(`mem-${index}`, "fact", text, JSON.stringify(["plan"]), 0.5, 0.8, at, at, superseded)
  }
  ensureMemoryIndex(db)
}

function capturedFtsQuery(db: DatabaseSync, query: string): FtsQuery {
  const seen: FtsQuery[] = []
  const probe = new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key, target)
      if (key !== "prepare") return typeof value === "function" ? value.bind(target) : value
      return (sql: string) => {
        const statement = target.prepare(sql)
        if (!sql.includes("memories_fts MATCH")) return statement
        return new Proxy(statement, {
          get(inner, property) {
            const member = Reflect.get(inner, property, inner)
            if (property !== "all") return typeof member === "function" ? member.bind(inner) : member
            return (...args: Array<string | number>) => {
              seen.push({ sql, args })
              return member.apply(inner, args)
            }
          },
        })
      }
    },
  })
  searchMemories(probe, query, { limit: 20 })
  const first = seen[0]
  assert.ok(first !== undefined, "searchMemories must prepare an FTS MATCH statement for a query with three-character terms")
  return first
}

function explainQueryPlan(db: DatabaseSync, query: FtsQuery): string[] {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.args) as Array<Record<string, unknown>>
  return rows.map((row) => String(row.detail ?? ""))
}

test("the FTS branch forbids the superseded_by index so SQLite drives the join from memories_fts instead of scanning memories_superseded once per match", () => {
  const db = openMemoryDb(":memory:")
  try {
    seedFtsPlanCorpus(db, 240)
    const query = capturedFtsQuery(db, FTS_PLAN_QUERY)
    assert.ok(query.sql.includes("m.superseded_by IS NULL"), `the live filter must stay: ${query.sql}`)
    assert.ok(query.sql.includes("NOT INDEXED"), `the join must forbid the superseded_by index: ${query.sql}`)
    assert.ok(!query.sql.includes("+m.superseded_by"), `the unary + hack is gone: ${query.sql}`)

    const plan = explainQueryPlan(db, query)
    const report = plan.join(" | ")
    assert.ok(!report.includes("memories_superseded"), `the superseded_by index must not drive this join: ${report}`)
    const ftsAt = plan.findIndex((detail) => detail.includes("memories_fts"))
    const byRowidAt = plan.findIndex((detail) => detail.includes("SEARCH m USING INTEGER PRIMARY KEY"))
    assert.ok(ftsAt >= 0, `memories_fts must be scanned: ${report}`)
    assert.ok(byRowidAt > ftsAt, `memories must be looked up by rowid after the FTS scan: ${report}`)
  } finally {
    db.close()
  }
})

test("the fixture is dense enough to attract the wrong plan, so dropping the NOT INDEXED hint would move the superseded_by index back in front of memories_fts", () => {
  const db = openMemoryDb(":memory:")
  try {
    seedFtsPlanCorpus(db, 240)
    const query = capturedFtsQuery(db, FTS_PLAN_QUERY)
    const withoutHint = { sql: query.sql.replace("NOT INDEXED", ""), args: query.args }
    const plan = explainQueryPlan(db, withoutHint)
    const report = plan.join(" | ")
    assert.ok(plan.some((detail) => detail.includes("memories_superseded")), `without the hint the planner prefers the index: ${report}`)
    assert.ok(
      plan.findIndex((detail) => detail.includes("memories_superseded")) < plan.findIndex((detail) => detail.includes("memories_fts")),
      `the index scan comes first without the hint: ${report}`,
    )
  } finally {
    db.close()
  }
})

test("the literal word keeps its hits and recall reports the scored order with the lesson boost", () => {
  const db = openMemoryDb(":memory:")
  try {
    const memory = createSqliteAgentMemory({ db })
    const lesson = addMemory(db, {
      kind: "lesson",
      text: "always run the full test suite before proposing a change",
      tags: ["lesson", "code"],
      importance: 0.9,
    }).memory
    const skill = addMemory(db, {
      kind: "skill",
      text: "check the lesson list before writing a plan",
      tags: ["lesson"],
    }).memory
    addMemory(db, { kind: "fact", text: "the build box runs linux" })

    const literal = searchMemories(db, "lesson", { limit: 10 })
    assert.deepEqual(
      literal.map((row) => row.id).sort(),
      [lesson.id, skill.id].sort(),
      "the literal word still finds both rows",
    )

    const before = new Map(searchMemoriesScored(db, "lesson", { limit: 30 }).map((entry) => [entry.row.id, entry.score]))
    const unfiltered = memory.recall({ text: "lesson", limit: 10 })
    assert.deepEqual(unfiltered.map((hit) => hit.entry.id).sort(), [lesson.id, skill.id].sort())
    for (const hit of unfiltered) {
      const base = before.get(hit.entry.id) ?? 0
      const expected = base * (hit.entry.kind === "lesson" ? LESSON_RECALL_BOOST : 1)
      assert.ok(
        Math.abs(hit.score - expected) < 1e-9 * Math.max(1, expected),
        `score for ${hit.entry.id} is the pre-recall score times the kind boost`,
      )
    }
  } finally {
    db.close()
  }
})

interface LightQuery {
  sql: string
  args: Array<string | number>
}

function capturedLightQuery(db: DatabaseSync, query: string): LightQuery {
  const seen: LightQuery[] = []
  const probe = new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key, target)
      if (key !== "prepare") return typeof value === "function" ? value.bind(target) : value
      return (sql: string) => {
        const statement = target.prepare(sql)
        if (!sql.includes("LIKE ?")) return statement
        return new Proxy(statement, {
          get(inner, property) {
            const member = Reflect.get(inner, property, inner)
            if (property !== "all") return typeof member === "function" ? member.bind(inner) : member
            return (...args: Array<string | number>) => {
              seen.push({ sql, args })
              return member.apply(inner, args)
            }
          },
        })
      }
    },
  })
  searchMemories(probe, query, { limit: 8 })
  const first = seen[0]
  assert.ok(first !== undefined, "the two-character LIKE branch must prepare a query")
  return first
}

test("the LIKE branch orders candidates by matched terms, so a crowded pool keeps the row that actually answers", () => {
  const db = openMemoryDb(":memory:")
  try {
    const capture = capturedLightQuery(db, "缓存为什么不生效")
    assert.match(capture.sql, /ORDER BY \(\(text LIKE \? ESCAPE /, capture.sql)
    assert.match(capture.sql, /\) DESC, importance DESC, updated_at DESC LIMIT \?/, capture.sql)
    assert.ok(capture.args.length > 4, `every term feeds both the filter and the ranking: ${capture.args.length} args`)
  } finally {
    db.close()
  }
})

test("relevance outranks a blind importance cap, so the low-importance answer is recalled", () => {
  const db = openMemoryDb(":memory:")
  try {
    const at = "2026-11-20T08:00:00.000Z"
    const insert = db.prepare(
      "INSERT INTO memories(id, kind, text, tags, importance, confidence, created_at, updated_at, superseded_by) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    for (let index = 0; index < 40; index += 1) {
      insert.run(`mem-noise-${index}`, "fact", `缓存 ${index} 只是顺带一提`, JSON.stringify([]), 0.9, 0.8, at, at, null)
    }
    insert.run("mem-answer", "lesson", "缓存 生效 问题 根因是每请求都新建 Session", JSON.stringify([]), 0.1, 0.8, at, at, null)
    const memory = createSqliteAgentMemory({ db, now: () => new Date("2026-11-20T09:00:00.000Z") })
    const hits = memory.recall({ text: "缓存 生效 问题", limit: 3 })
    assert.deepEqual(
      hits.map((hit) => hit.entry.id),
      ["mem-answer"],
      "the row that covers all three terms wins, and the one-term noise falls under the relative gate",
    )
    assert.ok((hits[0]?.score ?? 0) > 0)
  } finally {
    db.close()
  }
})

test("two rows that match the question are both returned, strongest first, with no floor", () => {
  const db = openMemoryDb(":memory:")
  try {
    const now = new Date("2026-11-20T09:00:00.000Z")
    const strong = addMemory(db, { text: "alpha beta gamma", importance: 0.9, now }).memory
    const close = addMemory(db, { text: "alpha beta", importance: 0.8, now }).memory
    const memory = createSqliteAgentMemory({ db, now: () => now })
    const ids = memory.recall({ text: "alpha beta gamma", limit: 5 }).map((hit) => hit.entry.id)
    assert.deepEqual(ids, [strong.id, close.id])
  } finally {
    db.close()
  }
})

test("a one-term row no longer rides along: the relative relevance gate drops it", () => {
  const db = openMemoryDb(":memory:")
  try {
    const now = new Date("2026-11-20T09:00:00.000Z")
    const strong = addMemory(db, { text: "alpha beta gamma", importance: 0.9, now }).memory
    addMemory(db, { text: "alpha only", importance: 0.5, now: new Date("2025-11-20T09:00:00.000Z") }).memory
    const memory = createSqliteAgentMemory({ db, now: () => now })
    const hits = memory.recall({ text: "alpha beta gamma", limit: 8 })
    assert.deepEqual(
      hits.map((hit) => hit.entry.id),
      [strong.id],
      "one of three terms is half the best row's coverage, so the stale row is gated out",
    )
  } finally {
    db.close()
  }
})

test("a sliver match survives the relative gate when it is the best match available", () => {
  const db = openMemoryDb(":memory:")
  try {
    const now = new Date("2026-11-20T09:00:00.000Z")
    const one = addMemory(db, { text: "环节拆开再核对一遍", importance: 1, now }).memory
    const two = addMemory(db, { text: "环节要留证据", importance: 1, now }).memory
    const memory = createSqliteAgentMemory({ db, now: () => now })
    const query = "哪个环节让整个季度报表的生成速度变得如此之慢呢到底是哪里出了问题"
    const hits = memory.recall({ text: query, limit: 8 })
    assert.deepEqual(hits.map((hit) => hit.entry.id).sort(), [one.id, two.id].sort(), "both two-character slivers are admitted")
    for (const hit of hits) {
      assert.ok((hit.score ?? 0) > 0, "a sliver scores what it covers, never zero")
      assert.ok((hit.score ?? 0) < 3, "the score is a coverage share, not a raw character count")
    }
  } finally {
    db.close()
  }
})

interface EventCallLog {
  search: number
  importEvents: number
}

function stubEvents(bodies: string[], callLog: EventCallLog) {
  return {
    search(query: string, opts?: { limit?: number }) {
      callLog.search += 1
      void query
      const room = opts?.limit ?? bodies.length
      return bodies.slice(0, room).map((body, index) => ({
        seq: 900 + index,
        ts: "2026-11-20T08:00:00.000Z",
        type: "assistant_message",
        body,
        score: -1,
      }))
    },
    importEvents() {
      callLog.importEvents += 1
      return undefined
    },
  }
}

test("recall appends event hits labelled as events when memories cannot fill three slots", () => {
  const db = openMemoryDb(":memory:")
  try {
    const now = new Date("2026-11-20T09:00:00.000Z")
    const only = addMemory(db, { text: "alpha beta", importance: 0.9, now }).memory
    const calls: EventCallLog = { search: 0, importEvents: 0 }
    const memory = createSqliteAgentMemory({ db, now: () => now, events: stubEvents(["alpha beta 的来龙去脉"], calls) })
    const hits = memory.recall({ text: "alpha beta", limit: 8 })
    assert.equal(hits[0]?.entry.id, only.id)
    const appended = hits.filter((hit) => hit.source === "event")
    assert.equal(appended.length, 1, `the fallback must add the event: ${JSON.stringify(hits.map((hit) => hit.source))}`)
    assert.equal(appended[0]?.entry.kind, "event")
    assert.equal(appended[0]?.entry.id, "event:900")
    assert.deepEqual(appended[0]?.entry.tags, ["assistant_message"])
    assert.equal(calls.search, 1)
  } finally {
    db.close()
  }
})

test("recall never asks the event index when memories already fill three slots", () => {
  const db = openMemoryDb(":memory:")
  try {
    const now = new Date("2026-11-20T09:00:00.000Z")
    addMemory(db, { text: "alpha beta gamma", importance: 0.9, now })
    addMemory(db, { text: "alpha beta delta", importance: 0.9, now })
    addMemory(db, { text: "alpha beta epsilon", importance: 0.9, now })
    const calls: EventCallLog = { search: 0, importEvents: 0 }
    const memory = createSqliteAgentMemory({ db, now: () => now, events: stubEvents(["alpha beta 的来龙去脉"], calls) })
    const hits = memory.recall({ text: "alpha beta", limit: 8 })
    assert.ok(hits.length >= 3, `memories alone must fill the slots: ${hits.length}`)
    assert.deepEqual(hits.filter((hit) => hit.source === "event"), [])
    assert.equal(calls.search, 0, "the event index must not be queried")
    assert.equal(calls.importEvents, 0, "the event index must not be refreshed")
  } finally {
    db.close()
  }
})

test("recall keeps a kind-filtered answer pure and never mixes events into it", () => {
  const db = openMemoryDb(":memory:")
  try {
    const now = new Date("2026-11-20T09:00:00.000Z")
    addMemory(db, { text: "alpha beta", kind: "lesson", importance: 0.9, now })
    addMemory(db, { text: "alpha beta gamma", kind: "fact", importance: 0.9, now })
    const calls: EventCallLog = { search: 0, importEvents: 0 }
    const memory = createSqliteAgentMemory({ db, now: () => now, events: stubEvents(["alpha beta 的来龙去脉"], calls) })
    const hits = memory.recall({ text: "alpha beta", kinds: ["lesson"], limit: 8 })
    assert.deepEqual(hits.map((hit) => hit.entry.kind), ["lesson"], "an explicit kind filter must stay exclusive")
    assert.equal(calls.search, 0, "a kind-filtered recall must not widen itself with events")
  } finally {
    db.close()
  }
})

test("recall refreshes the event index at most once inside the refresh interval", () => {
  const db = openMemoryDb(":memory:")
  try {
    const at = new Date("2026-11-20T09:00:00.000Z")
    addMemory(db, { text: "alpha beta", importance: 0.9, now: at })
    const calls: EventCallLog = { search: 0, importEvents: 0 }
    const memory = createSqliteAgentMemory({ db, now: () => at, events: stubEvents(["alpha beta 的来龙去脉"], calls) })
    memory.recall({ text: "alpha beta", limit: 8 })
    memory.recall({ text: "alpha beta", limit: 8 })
    assert.equal(calls.importEvents, 1, "a second recall inside the interval must reuse the freshly imported index")
    assert.equal(calls.search, 2)
  } finally {
    db.close()
  }
})

test("recall truncates a long event body so the injected appendix stays inside the prompt budget", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const now = new Date("2026-11-20T09:00:00.000Z")
    addMemory(db, { text: "alpha beta", importance: 0.9, now })
    const calls: EventCallLog = { search: 0, importEvents: 0 }
    const long = "alpha beta ".repeat(600)
    const memory = createSqliteAgentMemory({ db, now: () => now, events: stubEvents([long], calls) })
    const hits = memory.recall({ text: "alpha beta", limit: 8 })
    const event = hits.find((hit) => hit.source === "event")
    assert.ok(event !== undefined, "the event must be there")
    assert.equal(event.entry.text.length, EVENT_RECALL_CHARS, "the body must be clipped, not passed through")

    const { RECALL_BLOCK_MAX_CHARS, capMemories, renderMemories } = await import("../../src/engine/sdk-agent.ts")
    const padded = [
      ...hits.filter((hit) => hit.source !== "event"),
      { ...event, entry: { ...event.entry, text: "x".repeat(1_500) } },
      { ...event, entry: { ...event.entry, text: "y".repeat(900) }, },
    ]
    const kept = capMemories(padded, 8)
    assert.equal(kept.length, Math.min(padded.length, 8), "the count cap is the only thing capMemories enforces now")
    const block = renderMemories(kept)
    assert.ok(block.length <= RECALL_BLOCK_MAX_CHARS, `the rendered block must stay inside the prompt budget: ${block.length}`)
    assert.match(block, /…\(entry truncated\)/, "an oversized entry is clipped instead of dropped or overflowing")
  } finally {
    db.close()
  }
})

test("no floor trims the tail: the unfiltered ranking is returned whole", () => {
  const db = openMemoryDb(":memory:")
  try {
    const now = new Date("2026-11-20T09:00:00.000Z")
    const a = addMemory(db, { text: "alpha beta gamma", importance: 0.9, now }).memory
    const b = addMemory(db, { text: "alpha beta", importance: 0.8, now }).memory
    const ranked = searchMemories(db, "alpha beta gamma", { limit: 8, now })
    const gated = searchMemoriesScored(db, "alpha beta gamma", { limit: 8, now })
    const prefix = ranked.slice(0, gated.length).map((row) => row.id)
    assert.deepEqual(gated.map((entry) => entry.row.id), prefix, "the ranking is returned without a gate")
    assert.deepEqual(prefix, [a.id, b.id])
  } finally {
    db.close()
  }
})

const NOISE_FACT_ID = "mem-mwqkj0me-3kc1"
const NOISE_FACT_TEXT =
  "self_edit 的 worker 有硬超时，被 SIGTERM 杀掉时提案 error 记为 worker exited with code 143；判定提案为什么红要先读 error 里的 exit code 和 tests 字段，而不是看 worker 的完成报告。"

const SCAFFOLD_ONLY_QUESTIONS = [
  "为什么界面在手机上错位",
  "缓存为什么不生效",
  "为什么搜索结果不准",
  "任务为什么被杀了没输出",
]

test("importance multiplies into the score, so equal coverage no longer ties", () => {
  const db = openMemoryDb(":memory:")
  try {
    const now = new Date("2026-11-20T09:00:00.000Z")
    const low = addMemory(db, { text: "缓存命中率低，改动没有生效", importance: 0.05, now }).memory
    const high = addMemory(db, { text: "缓存要查实例生命周期，配置才生效", importance: 1, now }).memory
    const scored = searchMemoriesScored(db, "缓存为什么不生效", { limit: 8, now })
    const picked = (id: string) => scored.find((entry) => entry.row.id === id)
    const a = picked(low.id)
    const b = picked(high.id)
    assert.ok(a !== undefined && b !== undefined, `both rows cover 缓存 and 生效: ${JSON.stringify(scored.map((e) => e.row.id))}`)
    assert.ok(b.score > a.score * 2, `importance is a multiplier again: ${a.score} vs ${b.score}`)
    const order = scored.map((entry) => entry.row.id)
    assert.ok(order.indexOf(high.id) < order.indexOf(low.id), `the heavier row is first: ${JSON.stringify(order)}`)
  } finally {
    db.close()
  }
})

test("the score is a coverage share, so a longer question dilutes instead of inflating", () => {
  const db = openMemoryDb(":memory:")
  try {
    const now = new Date("2026-11-20T09:00:00.000Z")
    addMemory(db, { text: "缓存要查实例生命周期，配置才生效", importance: 0.5, now }).memory
    const short = searchMemoriesScored(db, "缓存生效", { limit: 8, now })
    const long = searchMemoriesScored(db, "缓存为什么不生效", { limit: 8, now })
    const shortScore = short[0]?.score ?? 0
    const longScore = long[0]?.score ?? 0
    assert.ok(shortScore > 0 && longScore > 0)
    assert.ok(shortScore > longScore, "four of four characters beats four of eight")
    assert.ok(Math.abs(longScore - shortScore / 2) < 1e-9, `the longer question halves the same coverage: ${shortScore} vs ${longScore}`)
  } finally {
    db.close()
  }
})

test("a row that covers two of eleven characters is admitted without a character-count score", () => {
  const db = openMemoryDb(":memory:")
  try {
    const now = new Date("2026-11-20T09:00:00.000Z")
    const row = addMemory(db, { text: "窄屏错位要查 flex 与 viewport", importance: 1, now }).memory
    const memory = createSqliteAgentMemory({ db, now: () => now })
    const hits = memory.recall({ text: "为什么界面在手机上错位", limit: 8 })
    assert.equal(hits.length, 1, `the two-character row is admitted: ${JSON.stringify(hits.map((hit) => hit.entry.id))}`)
    assert.equal(hits[0]?.entry.id, row.id)
    assert.ok((hits[0]?.score ?? 0) > 0)
    assert.ok((hits[0]?.score ?? 0) < 3, "two matched characters no longer score three")
    const scored = searchMemoriesScored(db, "为什么界面在手机上错位", { limit: 8, now })
    assert.equal(scored.length, 1)
  } finally {
    db.close()
  }
})

test("the score is coverage times bm25, a length normalisation and decay, not hits times weight", () => {
  const source = readFileSync(new URL("../../src/memory/memories.ts", import.meta.url), "utf8")
  assert.match(source, /export const MIN_RELEVANCE = /, "a relative relevance gate exists")
  assert.match(source, /const floor = Math\.max\(Math\.min\(MIN_MATCHED_UNITS/, "the gate has an absolute floor")
  assert.match(
    source,
    /Math\.min\(1, LENGTH_REFERENCE_CHARS \/ Math\.max\(1, charLength\(row\.text\)\)\)/,
    "a row past the reference length is discounted by its length, so a wall of text cannot buy coverage",
  )
  assert.match(source, /bm25\(memories_fts\)/, "bm25 feeds the candidate query")
  assert.equal(source.includes("score: hits * weight(row, now)"), false, "the character-count score is gone")
})

test("a short row that answers the question outranks a long row that merely contains the words", () => {
  const db = openMemoryDb(":memory:")
  try {
    const now = new Date("2026-11-20T09:00:00.000Z")
    const question = "缓存失效排查要先看实例生命周期再看连接池配置是否正确"
    const filler = "这一段是无关的填充只有闲聊与别的结论".repeat(32)
    const short = addMemory(db, { text: "缓存失效先看实例生命周期连接池配置", importance: 0.5, now }).memory
    const long = addMemory(db, { text: `${filler}${question}`, importance: 0.5, now }).memory
    assert.ok(long.text.length > 500, `the long row has to be production-sized, got ${long.text.length}`)
    const scored = searchMemoriesScored(db, question, { limit: 8, now })
    const order = scored.map((entry) => entry.row.id)
    assert.ok(order.includes(short.id) && order.includes(long.id), `both rows cover the question: ${JSON.stringify(order)}`)
    assert.ok(
      order.indexOf(short.id) < order.indexOf(long.id),
      `a 600-character row cannot win on character count alone: ${JSON.stringify(order)}`,
    )
  } finally {
    db.close()
  }
})

test("the block delivers the memories that were ranked, not only the longest two", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const now = new Date("2026-11-20T09:00:00.000Z")
    const question = "缓存失效排查要先看实例生命周期再看连接池配置是否正确"
    const filler = "这一段是无关的填充只有闲聊与别的结论".repeat(32)
    for (let index = 0; index < 4; index += 1) {
      addMemory(db, { text: `${filler}${question}${index}`, importance: 0.5, now })
    }
    for (let index = 0; index < 4; index += 1) {
      addMemory(db, { text: `缓存失效先看实例生命周期连接池配置${index}`, importance: 0.5, now })
    }
    const memory = createSqliteAgentMemory({ db, now: () => now })
    const hits = memory.recall({ text: question, limit: 8 })
    const { RECALL_BLOCK_MAX_CHARS, renderMemories } = await import("../../src/engine/sdk-agent.ts")
    const block = renderMemories(hits)
    const rendered = block.split("\n").filter((line) => line.startsWith("- [")).length
    assert.ok(block.length <= RECALL_BLOCK_MAX_CHARS, `the block must stay inside the budget: ${block.length}`)
    assert.ok(rendered >= 4, `four short rows must reach the prompt, not two walls of text: ${rendered}`)
  } finally {
    db.close()
  }
})

test("overlapping n-grams no longer double count, so 退出状态 does not score by n-gram length", () => {
  const db = openMemoryDb(":memory:")
  try {
    const now = new Date("2026-11-20T09:00:00.000Z")
    const row = addMemory(db, { text: "管道退出状态记错就会误报通过", importance: 0.5, now }).memory
    const scored = searchMemoriesScored(db, "退出状态", { limit: 8, now })
    assert.equal(scored[0]?.row.id, row.id)
    const score = scored[0]?.score ?? 0
    assert.ok(score > 0, `the row still scores: ${score}`)
    assert.ok(score < 4, `four matched characters cannot become sixteen: ${score}`)
  } finally {
    db.close()
  }
})

function longPrompt(): { query: string; phrases: string[] } {
  const phrases = [
    "每请求都新建 Session 实例导致 events 增量缓存恒 miss",
    "importEvents 在每个请求里跑一次把空闲也拖慢",
    "管道命令取退出码不能写 cmd 竖线 tail",
    "apply_proposal 合入后必须立刻在线上验证",
  ]
  const filler = "这一段的其余内容与检索无关，只是把输入撑到一千字以上，用来确认长输入不会因为覆盖率被稀释而全军覆没。"
  const body = Array.from({ length: 24 }, (_, index) => `${filler}${index}`).join("。")
  return { query: `${phrases.join("。")}。${body}`, phrases }
}

test("a thousand-character input still returns what it covers through the relative gate", () => {
  const db = openMemoryDb(":memory:")
  try {
    const { query } = longPrompt()
    assert.ok(query.length > 1_000, `the regression needs a production-sized input, got ${query.length}`)
    const kept = addMemory(db, { text: "每请求都新建 Session 实例导致 events 增量缓存恒 miss", kind: "fact", importance: 0.5 }).memory
    const memory = createSqliteAgentMemory({ db })
    const hits = memory.recall({ text: query, limit: 8 })
    assert.ok(hits.length >= 1, "a long brief must keep recalling, not return nothing")
    assert.equal(hits[0]?.entry.id, kept.id, `the row the brief covers must survive: ${JSON.stringify(hits.map((h) => h.entry.id))}`)
    const score = hits[0]?.score ?? 0
    assert.ok(score > 0, "the covered row keeps a positive score")
    assert.ok(score <= 1, `the score is a coverage share times the decayed weight, never a raw character count: ${score}`)
  } finally {
    db.close()
  }
})

test("the production prompt replay still recalls the four memories the agent was handed", () => {
  const db = openMemoryDb(":memory:")
  try {
    const production = ["mem-mwrphe6w-99zc", "mem-mwrmqjgj-a1e2", "mem-mwrgffs2-xfoi", "mem-mwrprqpu-i9cq"]
    const { query, phrases } = longPrompt()
    for (let index = 0; index < production.length; index += 1) {
      addMemory(db, { id: production[index] as string, text: phrases[index] as string, kind: index === 1 ? "lesson" : "fact", importance: 0.85 })
    }
    const memory = createSqliteAgentMemory({ db })
    const hits = memory.recall({ text: query, limit: 8 })
    const ids = hits.map((hit) => hit.entry.id)
    for (const id of production) {
      assert.ok(ids.includes(id), `the replayed brief must still surface ${id}: ${JSON.stringify(ids)}`)
    }
  } finally {
    db.close()
  }
})

test("the reverted ranking still lets a row that only matches 为什么/什么 top these four questions, as 062030a did", () => {
  const db = openMemoryDb(":memory:")
  try {
    const noise = addMemory(db, {
      id: NOISE_FACT_ID,
      kind: "fact",
      text: NOISE_FACT_TEXT,
      tags: ["self_edit", "worker", "timeout", "proposal"],
      importance: 0.74,
    }).memory
    const narrow = addMemory(db, { text: "窄屏错位要查 flex 与 viewport", kind: "fact", importance: 1 }).memory
    const memory = createSqliteAgentMemory({ db })
    for (const question of SCAFFOLD_ONLY_QUESTIONS) {
      const hits = memory.recall({ text: question, limit: 8 })
      assert.equal(hits[0]?.entry.id, noise.id, `${question} is topped by the scaffold-only row again: ${JSON.stringify(hits.map((hit) => hit.entry.id))}`)
    }
    const narrowHits = memory.recall({ text: "为什么界面在手机上错位", limit: 8 })
    assert.deepEqual(narrowHits.map((hit) => hit.entry.id), [noise.id, narrow.id])
    const cached = memory.recall({ text: "缓存为什么不生效", limit: 8 })
    assert.deepEqual(cached.map((hit) => hit.entry.id), [noise.id])
  } finally {
    db.close()
  }
})

test("a row with no matching term is never admitted, even when it shares a synonym", () => {
  const db = openMemoryDb(":memory:")
  try {
    addMemory(db, { text: "经验教训要写进 lesson 表", kind: "lesson", importance: 1 })
    const memory = createSqliteAgentMemory({ db })
    assert.ok(memory.recall({ text: "lesson", limit: 5 }).length >= 1, "the literal word still resolves")
    const hits = memory.recall({ text: "哪些提案被拒绝过、为什么", limit: 8 })
    assert.deepEqual(hits, [], "zero covered characters means zero hits")
  } finally {
    db.close()
  }
})

function memoryIndexCount(db: DatabaseSync): number {
  return Number((db.prepare("SELECT count(*) AS n FROM memories_fts").get() as { n: number }).n)
}

function memoryIndexColumns(db: DatabaseSync): string[] {
  const rows = db.prepare("PRAGMA table_info(memories_fts)").all() as Array<Record<string, unknown>>
  return rows.map((row) => String(row.name ?? ""))
}

function blockedReindexDb(db: DatabaseSync): DatabaseSync {
  return new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key, target)
      if (key !== "prepare") return typeof value === "function" ? value.bind(target) : value
      return (sql: string) => {
        if (sql.includes("INSERT INTO memories_fts")) throw new Error("fts write is blocked for this test")
        return target.prepare(sql)
      }
    },
  })
}

function capturedSql(db: DatabaseSync, query: string): string[] {
  const seen: string[] = []
  const probe = new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key, target)
      if (key !== "prepare") return typeof value === "function" ? value.bind(target) : value
      return (sql: string) => {
        seen.push(sql)
        return target.prepare(sql)
      }
    },
  })
  searchMemories(probe, query, { limit: 10 })
  return seen
}

test("a fresh in-memory database indexes its first memory immediately, before any search heals it", () => {
  const db = openMemoryDb(":memory:")
  try {
    const written = addMemory(db, { text: "the sidecar caches the working tree cwd", kind: "fact" })
    assert.equal(memoryIndexCount(db), 1, "the first write must land in memories_fts without waiting for a rebuild")
    assert.deepEqual(memoryIndexColumns(db), ["body"], "the DDL column and the insert column must agree")
    assert.deepEqual(
      searchMemories(db, "sidecar", { limit: 5 }).map((row) => row.id),
      [written.memory.id],
      "the freshly indexed memory is searchable right away",
    )
  } finally {
    db.close()
  }
})

test("a memories_fts built with the old text column is rebuilt as body with every memory backfilled", () => {
  const db = openMemoryDb(":memory:")
  try {
    db.exec("DROP TABLE IF EXISTS memories_fts")
    db.exec("CREATE VIRTUAL TABLE memories_fts USING fts5(text, tokenize='trigram', content='')")
    const insert = db.prepare(
      "INSERT INTO memories(id, kind, text, tags, importance, confidence, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    const at = "2026-11-20T08:00:00.000Z"
    const ids = ["legacy-sidecar", "legacy-herdr", "legacy-worker"]
    for (const id of ids) {
      insert.run(id, "fact", `the ${id.split("-")[1]} entry was written before the column rename`, JSON.stringify(["legacy"]), 0.5, 0.8, at, at)
    }
    db.exec("INSERT INTO memories_fts(rowid, text) SELECT rowid, text FROM memories")
    assert.deepEqual(memoryIndexColumns(db), ["text"], "the fixture starts on the old column name")
    migrate(db)
    assert.deepEqual(memoryIndexColumns(db), ["body"], "migrate must repair the column name")
    assert.equal(memoryIndexCount(db), ids.length, "every memory is backfilled, not just the newest one")
    assert.deepEqual(
      searchMemories(db, "legacy", { limit: 10 }).map((row) => row.id).sort(),
      [...ids].sort(),
      "a record written before the rename is searchable after the repair",
    )
  } finally {
    db.close()
  }
})

test("a failed reindex keeps the index and a dirty marker heals it on the next search", () => {
  const db = openMemoryDb(":memory:")
  try {
    addMemory(db, { text: "the sidecar caches the working tree cwd", kind: "fact" })
    assert.equal(memoryIndexCount(db), 1)
    const added = addMemory(blockedReindexDb(db), { text: "herdr agent wait settles a worker pane", kind: "fact" })
    assert.equal(memoryIndexCount(db), 1, "a failed reindex must not drop the index")
    assert.equal(
      String(db.prepare("SELECT value FROM meta WHERE key = 'memories_fts_dirty'").get()?.value ?? ""),
      "1",
      "the failure leaves a dirty marker for the next search",
    )
    const hits = searchMemories(db, "herdr agent wait", { limit: 5 })
    assert.ok(hits.some((row) => row.id === added.memory.id), "the rebuild backfills the memory whose write failed")
    assert.equal(
      String(db.prepare("SELECT value FROM meta WHERE key = 'memories_fts_dirty'").get()?.value ?? ""),
      "",
      "a successful rebuild consumes the dirty marker",
    )
  } finally {
    db.close()
  }
})

test("an unusable FTS index degrades heavy terms to LIKE instead of returning nothing", () => {
  const db = openMemoryDb(":memory:")
  try {
    const written = addMemory(db, { text: "the sidecar caches the working tree cwd", kind: "fact" })
    db.exec("DROP TABLE memories_fts")
    db.exec("CREATE TABLE memories_fts(body TEXT)")
    const stub = db.prepare("INSERT INTO memories_fts(rowid, body) VALUES (?, ?)")
    const rows = db.prepare("SELECT rowid AS rid FROM memories").all() as Array<Record<string, unknown>>
    for (const row of rows) stub.run(Number(row.rid), "stub")
    assert.deepEqual(memoryIndexColumns(db), ["body"], "the stub keeps the column check happy, so only MATCH fails")
    assert.deepEqual(
      searchMemories(db, "sidecar", { limit: 5 }).map((row) => row.id),
      [written.memory.id],
      "a broken MATCH must not swallow a three-character term",
    )
  } finally {
    db.close()
  }
})

test("superseded memories stay out of both the FTS and the LIKE candidate queries", () => {
  const db = openMemoryDb(":memory:")
  try {
    const old = addMemory(db, { text: "sidecar 工作树 缓存 cwd", kind: "fact", tags: ["sidecar"] })
    const fresh = addMemory(db, { text: "sidecar 构建机 缓存 path", kind: "fact", tags: ["sidecar"] })
    assert.equal(supersedeMemory(db, old.memory.id, fresh.memory.id), true)

    const heavySql = capturedSql(db, "sidecar")
    const heavyFiltered = heavySql.filter((sql) => sql.includes("memories_fts MATCH"))
    assert.ok(heavyFiltered.length > 0, "the heavy branch still queries the FTS index")
    assert.ok(
      heavyFiltered.every((sql) => sql.includes("m.superseded_by IS NULL")),
      `the heavy branch must keep the superseded filter: ${heavyFiltered.join(" | ")}`,
    )
    const heavy = searchMemories(db, "sidecar", { limit: 10 })
    assert.ok(!heavy.some((row) => row.id === old.memory.id), "the heavy branch must not recall a superseded row")
    assert.ok(heavy.some((row) => row.id === fresh.memory.id), "the replacement is still recalled")

    const lightSql = capturedSql(db, "工作")
    const lightFiltered = lightSql.filter((sql) => sql.includes("LIKE"))
    assert.ok(lightFiltered.length > 0, "a two-character query still takes the LIKE branch")
    assert.ok(
      lightFiltered.every((sql) => sql.includes("superseded_by IS NULL")),
      `the LIKE branch must keep the superseded filter: ${lightFiltered.join(" | ")}`,
    )
    const light = searchMemories(db, "工作", { limit: 10 })
    assert.ok(!light.some((row) => row.id === old.memory.id), "the LIKE branch must not recall a superseded row")

    const all = searchMemories(db, "sidecar", { limit: 10, includeSuperseded: true })
    assert.ok(all.some((row) => row.id === old.memory.id), "includeSuperseded still reaches the superseded chain")
  } finally {
    db.close()
  }
})

test("ensureMemoryIndex rebuilds when the index row count drifts from memories", () => {
  const db = openMemoryDb(":memory:")
  try {
    const written = addMemory(db, { text: "the sidecar caches the working tree cwd", kind: "fact" })
    db.exec("DROP TABLE memories_fts")
    db.exec("CREATE VIRTUAL TABLE memories_fts USING fts5(body, tokenize='trigram', content='')")
    assert.equal(memoryIndexCount(db), 0, "the fixture starts with an empty index on the right column")
    assert.equal(ensureMemoryIndex(db), true)
    assert.equal(memoryIndexCount(db), 1)
    assert.deepEqual(
      searchMemories(db, "sidecar", { limit: 5 }).map((row) => row.id),
      [written.memory.id],
    )
  } finally {
    db.close()
  }
})

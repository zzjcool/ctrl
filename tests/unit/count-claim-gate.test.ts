import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import type { ToolContext } from "../../src/engine/durable.ts"
import { buildTools } from "../../src/engine/tools.ts"
import { createSqliteAgentMemory } from "../../src/memory/agent-memory.ts"
import { claimSubject, hasAssertionEvidence, isConstraintClaim, isCountClaim, subjectsOverlap } from "../../src/memory/claims.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { runDream, type DreamLlm } from "../../src/memory/dream.ts"
import { edgesFor } from "../../src/memory/edges.ts"
import type { LogEvent } from "../../src/memory/events.ts"
import { addMemory, getMemory, listMemories, supersedeMemory, updateMemory } from "../../src/memory/memories.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

const EVENTS: LogEvent[] = [
  { seq: 0, ts: "2026-11-20T07:50:00.000Z", type: "user_message", data: { text: "端口分配到底有几条规则钉着" } },
  { seq: 1, ts: "2026-11-20T07:51:00.000Z", type: "assistant_message", data: { text: "我数一下" } },
]

const STALE = "src/web/app.js 与 src/web/styles.css 各 3 条契约钉住宽度"

const FRESH = 'src/web/app.js 与 src/web/styles.css 各 2 条契约钉住宽度: src/web/app.js:12 "width: 320px"'

async function tempHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-claim-gate-"))
  dirs.push(home)
  return home
}

function clock(): () => Date {
  let at = Date.parse("2026-11-20T08:00:00.000Z")
  return () => new Date((at += 1_000))
}

function replying(text: string): DreamLlm {
  return {
    async complete() {
      return { text }
    },
  }
}

function dreaming(text: string) {
  return JSON.stringify({ memories: [{ kind: "fact", text }] })
}


function fakeContext(db: DatabaseSync): AppContext {
  return { memory: { handle: () => db } } as unknown as AppContext
}

function fakeRequest(body: unknown): IncomingMessage {
  const payload = Buffer.from(JSON.stringify(body))
  async function* stream() {
    yield payload
  }
  return stream() as unknown as IncomingMessage
}

function fakeResponse(): { response: ServerResponse; replied: () => { status: number; body: Record<string, unknown> } } {
  let status = 0
  let body = ""
  const response = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return this
    },
    end(text?: string) {
      body = typeof text === "string" ? text : ""
      this.writableEnded = true
    },
  }
  return { response: response as unknown as ServerResponse, replied: () => ({ status, body: JSON.parse(body) as Record<string, unknown> }) }
}

function toolContext(remember: ToolContext["remember"]): ToolContext {
  return { cwd: "/w", allowBash: false, timeoutMs: 1_000, maxOutputChars: 8_000, ...(remember ? { remember } : {}) }
}

test("a number is only a count claim when it counts contracts, assertions, pins or guards", () => {
  const claims = [
    "五条契约是 main 上刻意钉死的",
    "这五条是 main 上刻意钉死的设计决策",
    "3 条断言钉住了宽度",
    "这里只有 2 条规则钉住端口分配",
    "两处钉子",
  ]
  for (const text of claims) assert.equal(isCountClaim(text), true, text)
  const prose = [
    "这个规则文件有三个约束",
    "把两个进程都停掉，禁止重启",
    "一处 typo，改了契约",
    "跑 2 个用例就够，断言不用动",
    "只剩下一个守卫了",
    "there are three rules here",
    "3 rules pin the port",
    "这里有几条规则",
    "",
  ]
  for (const text of prose) assert.equal(isCountClaim(text), false, text)
})

test("the missing proof of the accident sentence is that it carries no number: pinning words alone are not a claim", () => {
  assert.equal(isCountClaim("这五条是 main 上刻意钉死的设计决策"), true)
  assert.equal(isCountClaim("main 上刻意钉死的设计决策"), false, "no quantity, no count")
})

test("a constraint claim is a different, wider gate: it only downgrades, it never refuses", () => {
  assert.equal(isConstraintClaim("面板宽度不得是自定义属性"), true)
  assert.equal(isConstraintClaim("桌面分栏规则逐字冻结"), true)
  assert.equal(isConstraintClaim("把两个进程都停掉，禁止重启"), true)
  assert.equal(isConstraintClaim("the console listens on port 7333"), false)
  assert.equal(isConstraintClaim(""), false)
})

test("evidence is a real file next to a quote in the same sentence, not any colon:number", () => {
  assert.equal(hasAssertionEvidence('tests/unit/foo.test.ts:79 "only two rules pin the port"'), true)
  assert.equal(hasAssertionEvidence("src/memory/claims.ts:41 「这里只有两条」"), true)
  assert.equal(hasAssertionEvidence("src/memory/claims.ts:41 `isCountClaim`"), true)
  assert.equal(hasAssertionEvidence('src/web/public/styles.css:9 "--rail: 320px"'), true)
  assert.equal(hasAssertionEvidence("tests/unit/foo.test.ts:79 只有两条"), false, "a location without the text is a pointer")
  assert.equal(hasAssertionEvidence("「只有两条」"), false, "a quote without a location cannot be checked")
  assert.equal(hasAssertionEvidence('http://x.io:80 "只有两条"'), false, "a url port is not a file")
  assert.equal(hasAssertionEvidence('1.2:3 "只有两条"'), false, "a version number is not a file")
  assert.equal(hasAssertionEvidence('tests/unit/foo.test.ts:79 我读了这里。原文是 "只有两条"'), false, "the quote is in the next sentence")
  assert.equal(hasAssertionEvidence(""), false)
})

test("the subject of a claim is the full path, and one shared path is not enough", () => {
  const subject = claimSubject("./tests/unit/Foo.test.ts、tests/unit/foo.test.ts、src/web/app.css 和 DESIGN.md")
  assert.deepEqual([...subject].sort(), ["design.md", "src/web/app.css", "tests/unit/foo.test.ts"])
  assert.equal(subjectsOverlap(claimSubject("tests/unit/foo.test.ts"), claimSubject("tests/unit/foo.test.ts")), false)
  assert.equal(
    subjectsOverlap(claimSubject("tests/unit/a.test.ts 与 tests/unit/b.test.ts"), claimSubject("tests/unit/a.test.ts 与 src/x/b.test.ts")),
    false,
    "one shared full path is a coincidence",
  )
  assert.equal(
    subjectsOverlap(
      claimSubject("tests/unit/a.test.ts 与 tests/unit/b.test.ts"),
      claimSubject("tests/unit/a.test.ts 与 tests/unit/b.test.ts 与 src/x.ts"),
    ),
    true,
  )
  assert.equal(subjectsOverlap(claimSubject("没有任何文件"), claimSubject("foo.test.ts")), false)
})

test("remember refuses a count that carries no quoted assertion and asks for the shape in one sentence", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const memory = createSqliteAgentMemory({ db })
    const remember = buildTools().find((tool) => tool.name === "remember")
    assert.ok(remember, "the engine ships a remember tool")
    const refused = await remember.execute(
      { kind: "fact", text: "这个仓库有 5 条规则钉住端口分配" },
      toolContext((input) => memory.remember(input)),
    )
    assert.equal(refused.ok, false, "a bare count must not become a memory")
    assert.match(refused.output, /quote the assertion as/u)
    assert.match(refused.output, /tests\/unit\/foo\.test\.ts:79 "断言原文"/u, "the refusal names the shape it wants")
    assert.match(refused.output, /未核实/u, "and the honest fallback")
    assert.equal(refused.output.includes("—"), false, "one sentence, no dash and no parenthesis")
    assert.equal(refused.output.includes("("), false)
    assert.equal(listMemories(db).length, 0, "nothing was written")
  } finally {
    db.close()
  }
})

test("remember lets a constraint claim through untouched, because it only downgrades in dream", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const memory = createSqliteAgentMemory({ db })
    const remember = buildTools().find((tool) => tool.name === "remember")
    assert.ok(remember)
    const text = "面板宽度不得是自定义属性"
    const written = await remember.execute({ kind: "fact", text }, toolContext((input) => memory.remember(input)))
    assert.equal(written.ok, true, written.output)
    assert.deepEqual(listMemories(db).map((row) => row.text), [text])
    assert.equal(listMemories(db)[0]?.confidence, 0.8, "remember has no evidence and no downgrade to apply")
  } finally {
    db.close()
  }
})

test("remember accepts the same count once the assertion text rides along", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const memory = createSqliteAgentMemory({ db })
    const remember = buildTools().find((tool) => tool.name === "remember")
    assert.ok(remember)
    const text = '端口分配只有 2 条规则钉住: tests/unit/claims.test.ts:12 "只有两条"'
    const written = await remember.execute({ kind: "fact", text }, toolContext((input) => memory.remember(input)))
    assert.equal(written.ok, true, written.output)
    assert.deepEqual(listMemories(db).map((row) => row.text), [text])
  } finally {
    db.close()
  }
})

test("a plain fact without any count is never gated", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const memory = createSqliteAgentMemory({ db })
    const remember = buildTools().find((tool) => tool.name === "remember")
    assert.ok(remember)
    const written = await remember.execute({ kind: "fact", text: "the console listens on port 7333" }, toolContext((input) => memory.remember(input)))
    assert.equal(written.ok, true, written.output)
  } finally {
    db.close()
  }
})

test("a dreamed count with no evidence lands at 0.3 and wears the unverified tag", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const result = await runDream({
      db,
      agentHome: await tempHome(),
      events: EVENTS,
      llm: replying(dreaming("这个仓库有 5 条规则钉住端口分配")),
      now: clock(),
    })
    assert.equal(result.added, 1)
    const row = listMemories(db)[0]
    assert.equal(row?.confidence, 0.3)
    assert.ok(row?.tags.includes("unverified"), `tags: ${JSON.stringify(row?.tags)}`)
  } finally {
    db.close()
  }
})

test("a dreamed constraint with no evidence lands at 0.45 and wears the unverified tag", async () => {
  const db = openMemoryDb(":memory:")
  try {
    await runDream({
      db,
      agentHome: await tempHome(),
      events: EVENTS,
      llm: replying(dreaming("面板宽度不得是自定义属性")),
      now: clock(),
    })
    const row = listMemories(db)[0]
    assert.equal(row?.confidence, 0.45)
    assert.ok(row?.tags.includes("unverified"), `tags: ${JSON.stringify(row?.tags)}`)
  } finally {
    db.close()
  }
})

test("the accident sentence is a count claim, so it lands at the lower 0.3 instead of 0.45", async () => {
  const db = openMemoryDb(":memory:")
  try {
    await runDream({
      db,
      agentHome: await tempHome(),
      events: EVENTS,
      llm: replying(dreaming("这五条是 main 上刻意钉死的设计决策")),
      now: clock(),
    })
    const row = listMemories(db)[0]
    assert.equal(row?.confidence, 0.3, "a count plus a pinning word is the stricter lane")
    assert.ok(row?.tags.includes("unverified"))
  } finally {
    db.close()
  }
})

test("a dreamed count that quotes its assertions keeps the ordinary confidence", async () => {
  const db = openMemoryDb(":memory:")
  try {
    await runDream({
      db,
      agentHome: await tempHome(),
      events: EVENTS,
      llm: replying(dreaming('只有 2 条规则钉住端口分配: tests/unit/claims.test.ts:12 "只有两条"')),
      now: clock(),
    })
    const row = listMemories(db)[0]
    assert.equal(row?.confidence, 0.8)
    assert.equal(row?.tags.includes("unverified"), false)
  } finally {
    db.close()
  }
})

test("a dreamed constraint that quotes its assertion keeps the ordinary confidence", async () => {
  const db = openMemoryDb(":memory:")
  try {
    await runDream({
      db,
      agentHome: await tempHome(),
      events: EVENTS,
      llm: replying(dreaming('面板宽度不得是自定义属性: src/web/public/styles.css:9 "--rail: 320px"')),
      now: clock(),
    })
    const row = listMemories(db)[0]
    assert.equal(row?.confidence, 0.8)
    assert.equal(row?.tags.includes("unverified"), false)
  } finally {
    db.close()
  }
})

test("an evidenced count supersedes the older count about the same two files, with a contradicts edge", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const stale = addMemory(db, { text: STALE })
    const result = await runDream({
      db,
      agentHome: await tempHome(),
      events: EVENTS,
      llm: replying(dreaming(FRESH)),
      now: clock(),
    })
    const fresh = listMemories(db).find((row) => row.text === FRESH)
    assert.ok(fresh, "the new conclusion landed")
    assert.equal(result.superseded, 1, "the dream counts the supersede it caused")
    assert.equal(getMemory(db, stale.memory.id)?.supersededBy, fresh.id)
    assert.ok(edgesFor(db, stale.memory.id).some((edge) => edge.fromId === fresh.id && edge.kind === "contradicts"))
  } finally {
    db.close()
  }
})

test("a basename that happens to appear in both texts supersedes nothing", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const memory = createSqliteAgentMemory({ db })
    const remember = buildTools().find((tool) => tool.name === "remember")
    assert.ok(remember)
    const stale = addMemory(db, { text: "app.js 与 styles.css 各 3 条契约钉住宽度" })
    const other = addMemory(db, { text: "app.js 里有 3 条契约钉住宽度" })
    const written = await remember.execute({ kind: "fact", text: FRESH }, toolContext((input) => memory.remember(input)))
    assert.equal(written.ok, true, written.output)
    assert.equal(getMemory(db, stale.memory.id)?.supersededBy, undefined, "a bare basename is not a subject")
    assert.equal(getMemory(db, other.memory.id)?.supersededBy, undefined)
    assert.equal(JSON.parse(written.output).supersededIds, undefined, "nothing came down")
  } finally {
    db.close()
  }
})

test("remember reports the ids it took down, so the caller can see what it overwrote", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const memory = createSqliteAgentMemory({ db })
    const remember = buildTools().find((tool) => tool.name === "remember")
    assert.ok(remember)
    const stale = addMemory(db, { text: STALE })
    const written = await remember.execute({ kind: "fact", text: FRESH }, toolContext((input) => memory.remember(input)))
    assert.equal(written.ok, true, written.output)
    assert.deepEqual(JSON.parse(written.output).supersededIds, [stale.memory.id])
    assert.equal(getMemory(db, stale.memory.id)?.supersededBy, listMemories(db).find((row) => row.text === FRESH)?.id)
  } finally {
    db.close()
  }
})

test("one write supersedes at most three memories", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const stale = Array.from({ length: 4 }, (_, index) => addMemory(db, { text: `${STALE}（第 ${index} 版）` }))
    const written = addMemory(db, { text: FRESH })
    assert.equal(written.supersededIds?.length, 3)
    const live = stale.filter((row) => getMemory(db, row.memory.id)?.supersededBy === undefined)
    assert.equal(live.length, 1, "the fourth memory is left alone")
  } finally {
    db.close()
  }
})

test("a pinned or near-perfect memory is never taken down automatically", () => {
  const db = openMemoryDb(":memory:")
  try {
    const pinned = addMemory(db, { text: STALE })
    updateMemory(db, pinned.memory.id, { pinned: true })
    const precious = addMemory(db, { text: STALE, importance: 0.96 })
    const written = addMemory(db, { text: FRESH })
    assert.equal(written.supersededIds, undefined)
    assert.equal(getMemory(db, pinned.memory.id)?.supersededBy, undefined, "pinned is a human decision")
    assert.equal(getMemory(db, precious.memory.id)?.supersededBy, undefined, "importance 0.95 and up is guarded too")
  } finally {
    db.close()
  }
})

test("a guarded memory does not eat one of the three supersede slots", () => {
  const db = openMemoryDb(":memory:")
  try {
    const pinned = addMemory(db, { text: STALE, importance: 0.99 })
    const ordinary = Array.from({ length: 4 }, (_, index) => addMemory(db, { text: `${STALE}（第 ${index} 版）` }))
    const written = addMemory(db, { text: FRESH })
    assert.equal(written.supersededIds?.length, 3, "three ordinary memories come down")
    assert.equal(getMemory(db, pinned.memory.id)?.supersededBy, undefined)
    assert.equal(ordinary.filter((row) => getMemory(db, row.memory.id)?.supersededBy === undefined).length, 1)
  } finally {
    db.close()
  }
})

test("a count claim survives the round trip with its confidence in the render path", () => {
  const db = openMemoryDb(":memory:")
  try {
    const row = addMemory(db, { text: "这个仓库有 5 条规则钉住端口分配", confidence: 0.3 })
    assert.equal(row.memory.confidence, 0.3)
    assert.equal(isCountClaim(row.memory.text), true)
    assert.equal(hasAssertionEvidence(row.memory.text), false)
  } finally {
    db.close()
  }
})

test("the memories route answers with the ids it took down, like the remember tool does", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const stale = addMemory(db, { text: STALE })
    const { response, replied } = fakeResponse()
    const url = new URL("http://ctrl.local/api/memories")
    await handleMemoryRoutes(fakeRequest({ kind: "fact", text: FRESH }), response, fakeContext(db), url, "POST", ["api", "memories"])
    const { status, body } = replied()
    assert.equal(status, 201)
    assert.deepEqual(body.supersededIds, [stale.memory.id])
    assert.equal((body.memory as { text?: string }).text, FRESH)
  } finally {
    db.close()
  }
})

test("an explicit correction still retires a memory the auto path refuses to touch", () => {
  const db = openMemoryDb(":memory:")
  try {
    const precious = addMemory(db, { text: STALE, importance: 0.99 })
    updateMemory(db, precious.memory.id, { pinned: true })
    const correction = addMemory(db, { text: FRESH })
    assert.equal(supersedeMemory(db, precious.memory.id, correction.memory.id, new Date()), true)
    assert.equal(getMemory(db, precious.memory.id)?.supersededBy, correction.memory.id)
  } finally {
    db.close()
  }
})

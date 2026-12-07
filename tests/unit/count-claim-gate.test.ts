import assert from "node:assert/strict"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import type { ToolContext } from "../../src/engine/durable.ts"
import { buildTools } from "../../src/engine/tools.ts"
import type { ToolSpec } from "../../src/engine/durable.ts"
import { createSqliteAgentMemory } from "../../src/memory/agent-memory.ts"
import { hasAssertionEvidence, isConstraintClaim, isCountClaim } from "../../src/memory/claims.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { listMemories } from "../../src/memory/memories.ts"

function toolContext(remember: ToolContext["remember"]): ToolContext {
  return { cwd: "/w", allowBash: false, timeoutMs: 1_000, maxOutputChars: 8_000, ...(remember ? { remember } : {}) }
}

function rememberTool(): ToolSpec {
  const tool = buildTools().find((entry) => entry.name === "remember")
  assert.ok(tool !== undefined, "the engine ships a remember tool")
  return tool
}

function fresh(): DatabaseSync {
  return openMemoryDb(":memory:")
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
  assert.equal(
    hasAssertionEvidence('tests/unit/foo.test.ts:79 我读了这里。原文是 "只有两条"'),
    false,
    "the quote is in the next sentence",
  )
  assert.equal(hasAssertionEvidence(""), false)
})

test("remember refuses a count that carries no quoted assertion and asks for the shape in one sentence", async () => {
  const db = fresh()
  try {
    const memory = createSqliteAgentMemory({ db })
    const refused = await rememberTool().execute(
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

test("remember accepts the same count once the assertion text rides along", async () => {
  const db = fresh()
  try {
    const memory = createSqliteAgentMemory({ db })
    const text = '端口分配只有 2 条规则钉住: tests/unit/claims.test.ts:12 "只有两条"'
    const written = await rememberTool().execute({ kind: "fact", text }, toolContext((input) => memory.remember(input)))
    assert.equal(written.ok, true, written.output)
    assert.deepEqual(listMemories(db).map((row) => row.text), [text])
    assert.equal(listMemories(db)[0]?.state, "raw")
  } finally {
    db.close()
  }
})

test("a plain fact without any count is never gated", async () => {
  const db = fresh()
  try {
    const memory = createSqliteAgentMemory({ db })
    const written = await rememberTool().execute(
      { kind: "fact", text: "the console listens on port 7333" },
      toolContext((input) => memory.remember(input)),
    )
    assert.equal(written.ok, true, written.output)
    assert.deepEqual(listMemories(db).map((row) => row.text), ["the console listens on port 7333"])
    assert.equal(listMemories(db)[0]?.importance, 0.5, "a fact keeps the default importance")
  } finally {
    db.close()
  }
})

test("a constraint claim passes the gate untouched, with no tag and no downgrade", async () => {
  const db = fresh()
  try {
    const memory = createSqliteAgentMemory({ db })
    const text = "面板宽度不得是自定义属性"
    const written = await rememberTool().execute({ kind: "fact", text }, toolContext((input) => memory.remember(input)))
    assert.equal(written.ok, true, written.output)
    assert.deepEqual(listMemories(db).map((row) => row.text), [text])
    const row = listMemories(db)[0]
    assert.deepEqual(row?.tags, [], "the unverified tag went away with the dreaming subsystem")
    assert.equal(row?.importance, 0.5)
    assert.equal(row?.state, "raw")
  } finally {
    db.close()
  }
})

test("remember refuses when no memory sink is wired in", async () => {
  const refused = await rememberTool().execute({ kind: "fact", text: "nothing to write to" }, toolContext(undefined))
  assert.equal(refused.ok, false)
  assert.equal(refused.output, "memory unavailable")
})

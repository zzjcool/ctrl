import assert from "node:assert/strict"
import { test } from "node:test"
import {
  DEFAULT_MAX_SOP_CHARS,
  DEFAULT_MAX_SOPS,
  GLOBAL_SCOPE,
  MAX_SOP_BODY_CHARS,
  MAX_SOP_LESSONS,
  MAX_SOP_LESSON_CHARS,
  SOP_HEADER,
  appendSopsToTask,
  composeSop,
  lessonLines,
  selectSopsForTask,
  sopBody,
  sopExportBody,
  sopExportName,
  sopGlobs,
  sopId,
  sopMatchLimits,
  sopMatchWanted,
  sopScopeForText,
  sopsFromLessons,
  sopTitle,
  sopUpsertStatus,
  staleSopIds,
  type LessonLike,
  type SopRow,
} from "../../src/memory/domain-sop.ts"

function lesson(id: string, text: string, extra: Partial<LessonLike> = {}): LessonLike {
  return { id, text, tags: [], importance: 0.9, ...extra }
}

function sop(id: string, over: Partial<SopRow> = {}): SopRow {
  return {
    id,
    scope: GLOBAL_SCOPE,
    pathGlobs: ["**"],
    title: "通用经验",
    body: "- 一条经验",
    sourceLessonIds: [],
    importance: 0.9,
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  }
}

test("a scope names an id, a title and its globs", () => {
  assert.equal(sopId("src/memory"), "sop-src-memory")
  assert.equal(sopId("src/web/public"), "sop-src-web-public")
  assert.equal(sopId(GLOBAL_SCOPE), "sop-global")
  assert.equal(sopId("///"), "sop-global")
  assert.equal(sopTitle("src/memory"), "src/memory 经验")
  assert.equal(sopTitle("没有这一节"), "通用经验")
  assert.deepEqual(sopGlobs("tests"), ["tests/**"])
  assert.deepEqual(sopGlobs("没有这一节"), ["**"])
})

test("the scope of a lesson is the one it mentions most, ties falling to the global scope", () => {
  assert.equal(sopScopeForText("src/memory 的 FTS"), "src/memory")
  assert.equal(sopScopeForText("look at src/web/public/app.js"), "src/web/public")
  assert.equal(sopScopeForText("tests/unit/x.test.ts keeps breaking"), "tests")
  assert.equal(sopScopeForText("src/memory 与 src/memory 都坏了，顺带 tests"), "src/memory")
  assert.equal(sopScopeForText("nothing here"), GLOBAL_SCOPE)
  assert.equal(sopScopeForText("无", ["tests"]), "tests", "tags count towards the scope")
})

test("lesson lines are flattened, de-duplicated and clipped", () => {
  const lines = lessonLines([
    lesson("l1", "src/memory\n  的 FTS 坏了"),
    lesson("l2", "SRC/MEMORY 的 FTS 坏了"),
    lesson("l3", "   "),
    lesson("l4", "x".repeat(MAX_SOP_LESSON_CHARS + 10)),
  ])
  assert.equal(lines.length, 2)
  assert.equal(lines[0], "- src/memory 的 FTS 坏了")
  assert.equal(lines[1], `- ${"x".repeat(MAX_SOP_LESSON_CHARS - 1)}…`)
})

test("the lesson list stops at its cap", () => {
  const many = Array.from({ length: MAX_SOP_LESSONS + 5 }, (_, at) => lesson(`l${at}`, `lesson ${at}`))
  assert.equal(lessonLines(many).length, MAX_SOP_LESSONS)
})

test("the sop body joins the lesson lines and stays under its own cap", () => {
  assert.equal(sopBody([lesson("l1", "a"), lesson("l2", "b")]), "- a\n- b")
  const wide = Array.from({ length: MAX_SOP_LESSONS }, (_, at) => lesson(`l${at}`, `${at}`.padEnd(200, "啊")))
  const body = sopBody(wide)
  assert.equal(body.length, MAX_SOP_BODY_CHARS)
  assert.ok(body.endsWith("…"))
})

test("a distilled sop carries the scope labels, every lesson id and the highest importance", () => {
  const distilled = composeSop("src/memory", [lesson("l1", "a", { importance: 0.86 }), lesson("l2", "b", { importance: 0.95 })], "now")
  assert.equal(distilled.id, "sop-src-memory")
  assert.equal(distilled.title, "src/memory 经验")
  assert.deepEqual(distilled.pathGlobs, ["src/memory/**"])
  assert.deepEqual(distilled.sourceLessonIds, ["l1", "l2"])
  assert.equal(distilled.importance, 0.95)
  assert.equal(distilled.updatedAt, "now")
})

test("an upsert is created, unchanged or updated by what it would write", () => {
  const next = composeSop("src/memory", [lesson("l1", "a")], "2026-01-02T00:00:00.000Z")
  assert.equal(sopUpsertStatus(undefined, next), "created")
  assert.equal(sopUpsertStatus({ ...next, updatedAt: "2025-01-01T00:00:00.000Z" }, next), "unchanged")
  assert.equal(sopUpsertStatus({ ...next, body: "- 别的" }, next), "updated")
  assert.equal(sopUpsertStatus({ ...next, importance: 0.5 }, next), "updated")
  assert.equal(sopUpsertStatus({ ...next, sourceLessonIds: ["l2"] }, next), "updated")
})

test("lessons are grouped by scope, in scope order, and blank lessons are dropped", () => {
  const { groups, scopeOfLesson } = sopsFromLessons([
    lesson("l1", "src/memory 坏了"),
    lesson("l2", "tests 里也坏了"),
    lesson("l3", "src/memory 又坏了"),
    lesson("l4", "   "),
  ])
  assert.deepEqual(
    groups.map((group) => [group.scope, group.lessons.map((entry) => entry.id)]),
    [
      ["src/memory", ["l1", "l3"]],
      ["tests", ["l2"]],
    ],
  )
  assert.equal(scopeOfLesson.get("l1"), "src/memory")
  assert.equal(scopeOfLesson.has("l4"), false)
})

test("a sop whose lessons all moved to another scope is stale", () => {
  const live = new Map([
    ["l1", "tests"],
    ["l2", "tests"],
    ["l3", "src/memory"],
  ])
  const stale = staleSopIds(
    [
      sop("sop-src-memory", { scope: "src/memory", sourceLessonIds: ["l1"] }),
      sop("sop-tests", { scope: "tests", sourceLessonIds: ["l2"] }),
      sop("sop-global", { scope: GLOBAL_SCOPE, sourceLessonIds: ["l3"] }),
      sop("sop-hand-written", { sourceLessonIds: [] }),
    ],
    live,
  )
  assert.deepEqual(stale, ["sop-src-memory", "sop-global"], "a hand written sop without lessons is never stale")
})

test("sops are picked by score: a path hit beats a text hit, and the global sop always scores one", () => {
  const sops = [
    sop("sop-global", { importance: 0.99 }),
    sop("sop-src-memory", { scope: "src/memory", importance: 0.9 }),
    sop("sop-src-server", { scope: "src/server", importance: 0.95 }),
  ]
  const picked = selectSopsForTask(sops, { task: "src/memory 的经验", paths: ["src/server/routes.ts"] })
  assert.deepEqual(
    picked.map((entry) => entry.id),
    ["sop-src-server", "sop-src-memory", "sop-global"],
  )
})

test("an equal score falls to importance, then to the id", () => {
  const byImportance = selectSopsForTask(
    [sop("sop-tests", { scope: "tests", importance: 0.8 }), sop("sop-src-memory", { scope: "src/memory", importance: 0.95 })],
    { task: "tests src/memory" },
  )
  assert.deepEqual(
    byImportance.map((entry) => entry.id),
    ["sop-src-memory", "sop-tests"],
  )
  const byId = selectSopsForTask(
    [sop("sop-z", { scope: "tests", importance: 0.9 }), sop("sop-a", { scope: "tests", importance: 0.9 })],
    { task: "tests" },
  )
  assert.deepEqual(
    byId.map((entry) => entry.id),
    ["sop-a", "sop-z"],
  )
})

test("an empty task with no paths wants no sops at all", () => {
  assert.equal(sopMatchWanted("", []), false)
  assert.equal(sopMatchWanted("  ", []), false)
  assert.equal(sopMatchWanted("", ["src/memory/a.ts"]), true)
  assert.equal(sopMatchWanted("整理记忆", []), true)
  assert.deepEqual(selectSopsForTask([sop("sop-global")], { task: "" }), [])
})

test("the match limits fall back to the defaults on junk and floor what they accept", () => {
  assert.deepEqual(sopMatchLimits({ task: "" }), { maxSops: DEFAULT_MAX_SOPS, maxChars: DEFAULT_MAX_SOP_CHARS })
  assert.deepEqual(sopMatchLimits({ task: "", maxSops: 0, maxChars: Number.NaN }), {
    maxSops: DEFAULT_MAX_SOPS,
    maxChars: DEFAULT_MAX_SOP_CHARS,
  })
  assert.deepEqual(sopMatchLimits({ task: "", maxSops: 2.7, maxChars: -1 }), {
    maxSops: 2,
    maxChars: DEFAULT_MAX_SOP_CHARS,
  })
})

test("the picked sops stay inside the character budget and the count cap", () => {
  const wide = sop("sop-src-memory", { scope: "src/memory", body: "y".repeat(2_000) })
  const picked = selectSopsForTask([wide], { task: "src/memory", maxChars: 600 })
  assert.equal(picked.length, 1)
  assert.ok(picked[0]?.body.length !== undefined)
  assert.ok((picked[0]?.body.length ?? 0) < 600)

  const capped = selectSopsForTask(
    [sop("sop-tests", { scope: "tests" }), sop("sop-src-memory", { scope: "src/memory" })],
    { task: "src/memory tests", maxSops: 1 },
  )
  assert.equal(capped.length, 1)
})

test("a sop whose header alone would blow the budget is skipped, not truncated to nothing", () => {
  const picked = selectSopsForTask([sop("sop-src-memory", { scope: "src/memory", body: "- 一条经验" })], {
    task: "src/memory",
    maxChars: 10,
  })
  assert.deepEqual(picked, [])
})

test("the task block lists the sops in id order under one header", () => {
  const block = appendSopsToTask("干活", [sop("sop-tests", { title: "tests 经验" }), sop("sop-global")])
  assert.equal(block, `干活\n\n${SOP_HEADER}\n## 通用经验 [sop-global]\n- 一条经验\n\n## tests 经验 [sop-tests]\n- 一条经验`)
  assert.equal(appendSopsToTask("干活", []), "干活")
})

test("an exported sop is named after its scope and carries its lessons", () => {
  assert.equal(sopExportName("src/memory"), "src-memory.md")
  assert.equal(sopExportName(GLOBAL_SCOPE), "global.md")
  assert.equal(
    sopExportBody(sop("sop-tests", { scope: "tests", title: "tests 经验", sourceLessonIds: ["l1", "l2"] })),
    "# tests 经验\n\nscope: tests\nlessons: l1, l2\n\n- 一条经验\n",
  )
})

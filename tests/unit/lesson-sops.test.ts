import assert from "node:assert/strict"
import { mkdtemp, readFile, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { JobRunner } from "../../src/jobs/runner.ts"
import { createJobTools } from "../../src/jobs/tools.ts"
import { checkDelegateDeclaration } from "../../src/jobs/write-guard.ts"
import { workerTask } from "../../src/selfedit/gate.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { upsertFocus } from "../../src/memory/focus.ts"
import { addMemory, listMemories, setMemoryState } from "../../src/memory/memories.ts"
import {
  DEFAULT_MAX_SOPS,
  SOP_HEADER,
  appendSopsToTask,
  distillSopsFromLessons,
  listSops,
  matchSopsForTask,
  sopScopeForText,
} from "../../src/memory/sops.ts"
import { runTool, toolHarness } from "./compaction-fixture.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []
const dbs: DatabaseSync[] = []

after(async () => {
  for (const db of dbs) {
    try {
      db.close()
    } catch {}
  }
  for (const dir of dirs) await rmTree(dir)
})

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

async function seedDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-sops-db-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

function liveLesson(db: DatabaseSync, input: { text: string; tags?: string[]; importance: number; now: Date }): string {
  const written = addMemory(db, { text: input.text, kind: "lesson", tags: input.tags, importance: input.importance, now: input.now })
  setMemoryState(db, written.memory.id, "live", {}, input.now)
  return written.memory.id
}

function seedLessons(db: DatabaseSync): void {
  liveLesson(db, {
    text: "src/memory 的 FTS 索引在每次更新后都要重建，否则检索会漏",
    tags: ["fts"],
    importance: 0.92,
    now: new Date("2026-11-20T08:00:00Z"),
  })
  liveLesson(db, {
    text: "src/memory 的 recall 不能对同一条记忆重复加分",
    tags: [],
    importance: 0.88,
    now: new Date("2026-11-20T08:01:00Z"),
  })
  liveLesson(db, {
    text: "src/web/public 的移动端按钮至少 44px 高，否则点不中",
    tags: ["design"],
    importance: 0.9,
    now: new Date("2026-11-20T08:02:00Z"),
  })
  liveLesson(db, {
    text: "交付前先跑完四道门禁再提交，不要靠重跑抹红",
    tags: ["process"],
    importance: 0.86,
    now: new Date("2026-11-20T08:03:00Z"),
  })
  liveLesson(db, {
    text: "这条经验不重要，不该沉淀成 SOP",
    tags: ["lesson"],
    importance: 0.4,
    now: new Date("2026-11-20T08:04:00Z"),
  })
  addMemory(db, {
    text: "src/memory 的事实不是经验",
    kind: "fact",
    tags: ["lesson"],
    importance: 0.99,
    now: new Date("2026-11-20T08:05:00Z"),
  })
}

test("lessons are distilled by kind, state and importance, not by the lesson tag", async () => {
  const db = await seedDb()
  seedLessons(db)
  const lessons = listMemories(db, { kind: "lesson", states: ["live"] }).filter((row) => row.importance >= 0.85)
  assert.equal(lessons.length, 4, "the low-importance lesson stays out")
  assert.equal(listMemories(db, { kind: "lesson" }).length, 5, "only raw and live lessons are listed by default")
  assert.equal(listMemories(db, { kind: "lesson", states: ["raw"] }).length, 0, "the seeds are live")

  const result = distillSopsFromLessons(db)
  assert.equal(result.created, 3)
  assert.equal(result.updated, 0)
  assert.equal(result.unchanged, 0)
  assert.deepEqual(
    result.sops.map((sop) => sop.id),
    ["sop-global", "sop-src-memory", "sop-src-web-public"],
  )
  const memorySop = result.sops.find((sop) => sop.id === "sop-src-memory")
  assert.ok(memorySop !== undefined)
  assert.equal(memorySop.scope, "src/memory")
  assert.equal(memorySop.sourceLessonIds.length, 2)
  assert.match(memorySop.body, /FTS 索引/u)
  assert.match(memorySop.body, /重复加分/u)
  assert.deepEqual(memorySop.pathGlobs, ["src/memory/**"])
  assert.equal(memorySop.importance, 0.92)

  const stored = listSops(db)
  assert.equal(stored.length, 3)
  assert.deepEqual(
    stored.map((sop) => sop.scope),
    ["src/memory", "src/web/public", "global"],
  )
  assert.ok(!stored.some((sop) => sop.body.includes("事实不是经验")), "a fact is never distilled")
  assert.ok(!stored.some((sop) => sop.body.includes("不该沉淀")))
})

test("only a live lesson above the importance floor feeds a sop", async () => {
  const db = await seedDb()
  const raw = addMemory(db, {
    text: "src/memory 的经验要先复核成 live 才能沉淀",
    kind: "lesson",
    tags: [],
    importance: 0.99,
    now: new Date("2026-11-20T08:00:00Z"),
  })
  liveLesson(db, {
    text: "src/memory 的这条经验虽然 live 但不够重要",
    tags: [],
    importance: 0.84,
    now: new Date("2026-11-20T08:01:00Z"),
  })
  const retired = addMemory(db, {
    text: "src/server 的经验已经 retired，不该再沉淀",
    kind: "lesson",
    tags: [],
    importance: 0.95,
    now: new Date("2026-11-20T08:02:00Z"),
  })
  setMemoryState(db, retired.memory.id, "retired")

  const first = distillSopsFromLessons(db)
  assert.deepEqual([first.created, first.updated, first.unchanged], [0, 0, 0], "a raw lesson is unprocessed: it feeds nothing yet")
  assert.deepEqual(first.sops, [])

  setMemoryState(db, raw.memory.id, "live")
  const distilled = distillSopsFromLessons(db, { now: new Date("2026-11-21T08:00:00Z") })
  assert.deepEqual([distilled.created, distilled.updated, distilled.unchanged], [1, 0, 0], "a kept lesson derives a sop")
  assert.deepEqual(distilled.sops.map((sop) => sop.id), ["sop-src-memory"])
  assert.deepEqual(distilled.sops[0]?.sourceLessonIds, [raw.memory.id])
  assert.match(distilled.sops[0]?.body ?? "", /复核成 live/u)
  assert.ok(!distilled.sops.some((sop) => sop.id === "sop-src-server"), "the retired lesson never gets a scope")
})

test("the sop floor is exact and memory_keep is what lifts a raw lesson over it", async () => {
  const home = await scratch("ctrl-sops-keep-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  const at = new Date("2026-11-20T09:00:00Z")
  const exact = liveLesson(db, { text: "src/memory 刚好到 0.85 的经验", importance: 0.85, now: at })
  liveLesson(db, { text: "src/memory 差一点的经验", importance: 0.84, now: at })
  const notLesson = addMemory(db, { text: "src/memory 的事实不是经验", kind: "fact", importance: 0.99, now: at })
  setMemoryState(db, notLesson.memory.id, "live", {}, at)
  const kept = addMemory(db, { text: "src/memory 经过 keep 才成为经验", kind: "lesson", importance: 0.9, now: at })

  const before = distillSopsFromLessons(db)
  assert.equal(before.created, 1)
  assert.deepEqual(before.sops[0]?.sourceLessonIds, [exact], "only the live lesson at the floor derives")
  assert.deepEqual(
    listMemories(db, { kind: "lesson", states: ["raw"] }).map((row) => row.id),
    [kept.memory.id],
    "the kept lesson is still raw before memory_keep runs",
  )

  const harness = toolHarness({ home, db }, [kept.memory.id])
  try {
    const result = await runTool(harness, "memory_keep", { ids: [kept.memory.id] })
    assert.equal(result.ok, true, result.output)
  } finally {
    harness.close()
  }
  const after = distillSopsFromLessons(db, { now: new Date("2026-11-23T08:00:00Z") })
  assert.deepEqual([after.created, after.updated, after.unchanged], [0, 1, 0], "the kept lesson joins the same scope")
  assert.deepEqual(after.sops[0]?.sourceLessonIds.sort(), [exact, kept.memory.id].sort())
  assert.match(after.sops[0]?.body ?? "", /经过 keep 才成为经验/u)
})

test("a second distill is idempotent and a new lesson updates only its own scope", async () => {
  const db = await seedDb()
  seedLessons(db)
  distillSopsFromLessons(db)
  const again = distillSopsFromLessons(db, { now: new Date("2026-11-21T09:00:00Z") })
  assert.deepEqual([again.created, again.updated, again.unchanged], [0, 0, 3])

  const globalBefore = listSops(db).find((sop) => sop.scope === "global")?.updatedAt
  liveLesson(db, {
    text: "src/memory 的 sop 注入必须追加在任务尾部",
    tags: [],
    importance: 0.95,
    now: new Date("2026-11-21T10:00:00Z"),
  })
  const changed = distillSopsFromLessons(db, { now: new Date("2026-11-22T09:00:00Z") })
  assert.deepEqual([changed.created, changed.updated, changed.unchanged], [0, 1, 2])
  const updated = listSops(db).find((sop) => sop.scope === "src/memory")
  assert.ok(updated !== undefined)
  assert.match(updated.body, /追加在任务尾部/u)
  assert.equal(updated.updatedAt, "2026-11-22T09:00:00.000Z")
  const global = listSops(db).find((sop) => sop.scope === "global")
  assert.equal(global?.updatedAt, globalBefore, "the untouched scope keeps its stamp")
})

test("retiring the only source lesson deletes the sop it derived, and the injection stops", async () => {
  const db = await seedDb()
  const lesson = liveLesson(db, {
    text: "src/memory 的 lesson 被 retire 之后不能继续当经验注入",
    importance: 0.9,
    now: new Date("2026-11-20T10:00:00Z"),
  })
  const first = distillSopsFromLessons(db, { now: new Date("2026-11-21T10:00:00Z") })
  assert.equal(first.created, 1)
  assert.equal(first.removed, 0)
  assert.deepEqual(listSops(db).map((sop) => sop.scope), ["src/memory"])
  const matched = matchSopsForTask(db, { task: "src/memory 的经验", paths: ["src/memory/index.ts"] })
  assert.equal(matched[0]?.scope, "src/memory")

  setMemoryState(db, lesson, "retired")
  const second = distillSopsFromLessons(db, { now: new Date("2026-11-22T10:00:00Z") })
  assert.deepEqual([second.created, second.updated, second.unchanged, second.removed], [0, 0, 0, 1])
  assert.deepEqual(listSops(db), [], "the sop of a retired lesson does not survive the next distill")
  assert.deepEqual(matchSopsForTask(db, { task: "src/memory 的经验", paths: ["src/memory/index.ts"] }), [])

  const third = distillSopsFromLessons(db, { now: new Date("2026-11-23T10:00:00Z") })
  assert.equal(third.removed, 0, "there is nothing left to remove")
  assert.deepEqual(third.sops, [])
})

test("a sop keeps living while one of its source lessons is still live", async () => {
  const db = await seedDb()
  const first = liveLesson(db, { text: "src/memory 的第一条经验", importance: 0.9, now: new Date("2026-11-20T11:00:00Z") })
  const second = liveLesson(db, { text: "src/memory 的第二条经验", importance: 0.9, now: new Date("2026-11-20T11:01:00Z") })
  distillSopsFromLessons(db)
  setMemoryState(db, first, "superseded")
  const pruned = distillSopsFromLessons(db, { now: new Date("2026-11-22T11:00:00Z") })
  assert.equal(pruned.removed, 0, "one live source is enough")
  assert.deepEqual(listSops(db)[0]?.sourceLessonIds, [second])
  assert.doesNotMatch(listSops(db)[0]?.body ?? "", /第一条经验/u, "the retired lesson's line left the body")
})

test("scope detection reads the module paths out of text and tags", () => {
  assert.equal(sopScopeForText("src/memory 的 FTS"), "src/memory")
  assert.equal(sopScopeForText("look at src/web/public/app.js"), "src/web/public")
  assert.equal(sopScopeForText("tests/unit/x.test.ts keeps breaking"), "tests")
  assert.equal(sopScopeForText("nothing about a module", ["src/server"]), "src/server")
  assert.equal(sopScopeForText("src/server 和 src/server 的路由，附 src/jobs"), "src/server")
  assert.equal(sopScopeForText("a general rule"), "global")
})

test("matching picks the sop of the target paths within the default budget", async () => {
  const db = await seedDb()
  seedLessons(db)
  distillSopsFromLessons(db)

  const front = matchSopsForTask(db, { task: "调整移动端按钮的 padding，看看 src/web/public" })
  assert.equal(front[0]?.scope, "src/web/public")
  assert.ok(front.length <= DEFAULT_MAX_SOPS)

  const memory = matchSopsForTask(db, { task: "只读检查记忆召回", paths: ["src/memory/index.ts"] })
  assert.equal(memory[0]?.scope, "src/memory")

  const server = matchSopsForTask(db, { task: "改一下路由", paths: ["src/server/routes.ts"] })
  assert.deepEqual(server.map((sop) => sop.scope), ["global"], "no sop exists for that module yet")

  assert.deepEqual(matchSopsForTask(db, { task: "   " }), [])
  const one = matchSopsForTask(db, { task: "src/web/public 和 src/memory 都要看", maxSops: 1 })
  assert.equal(one.length, 1)
})

test("the character budget clips the injected sop bodies", async () => {
  const db = await seedDb()
  seedLessons(db)
  distillSopsFromLessons(db)
  const budget = 120
  const matched = matchSopsForTask(db, { task: "src/memory src/web/public", maxChars: budget })
  assert.ok(matched.length >= 1)
  const block = appendSopsToTask("", matched)
  assert.ok(
    block.length <= budget + SOP_HEADER.length + 20,
    `the block stays inside the budget: ${block.length} > ${budget + SOP_HEADER.length + 20}`,
  )
  const full = listSops(db).find((sop) => sop.id === matched[0]?.id)
  assert.ok(full !== undefined)
  assert.ok((matched[0]?.body.length ?? 0) <= full.body.length)
})

test("the sop block is appended at the tail and keeps the opening declaration intact", async () => {
  const db = await seedDb()
  seedLessons(db)
  distillSopsFromLessons(db)
  const sops = matchSopsForTask(db, { task: "src/memory 的 FTS" })
  const task =
    "只读调查：先看 memory 的检索链路，再报告。".repeat(24) +
    " 把结论按 file:line 列出来。"
  assert.ok(task.length > 400)
  const injected = appendSopsToTask(task, [...sops].reverse())
  assert.ok(injected.startsWith(task))
  assert.equal(injected.slice(0, 400), task.slice(0, 400))
  assert.equal(injected.includes(SOP_HEADER), true)
  assert.ok(injected.indexOf(SOP_HEADER) > task.length)
  assert.equal(checkDelegateDeclaration(injected).ok, true)
  const first = injected.indexOf("sop-src-memory")
  const last = injected.indexOf("[sop-global]")
  assert.ok(first >= 0 && last >= 0 && last < first, "entries are ordered by id")
  assert.equal(appendSopsToTask(task, []), task)
})

test("self_edit and delegate both inject the matched sop at the task tail", async () => {
  const db = await seedDb()
  seedLessons(db)
  distillSopsFromLessons(db)
  const home = await scratch("ctrl-sops-home-")

  const brief = workerTask("补 src/memory 的检索测试", "/repo", "self/20261130-120000", matchSopsForTask(db, { task: "src/memory" }))
  assert.ok(brief.startsWith("补 src/memory 的检索测试"))
  assert.ok(brief.includes(SOP_HEADER))
  assert.ok(brief.includes("sop-src-memory"))

  let captured = ""
  const runner = {
    maxWorkers: 3,
    queueSize: () => 0,
    queuePosition: () => undefined,
    delegate: (input: { task: string }) => {
      captured = input.task
      return { ok: true, output: "started job 20261130T120000Z-sop001", id: "20261130T120000Z-sop001" }
    },
    stop: async () => ({ ok: false, output: "not running" }),
  } as unknown as JobRunner
  const tools = createJobTools({ runner, agentHome: home, db })
  const delegate = tools.find((tool) => tool.name === "delegate")
  assert.ok(delegate !== undefined)
  upsertFocus(db, { id: "foc-sop", text: "补 src/memory 的检索测试", title: "补 src/memory 的检索测试", state: "doing" })
  const result = await delegate.execute(
    { task: "read src/memory and report the recall path", role: "scout", worktree: "off" },
    { cwd: home, allowBash: false, timeoutMs: 1_000, maxOutputChars: 1_000 },
  )
  assert.equal(result.ok, true, result.output)
  assert.ok(captured.startsWith("read src/memory and report the recall path"))
  assert.ok(captured.includes(SOP_HEADER))
  assert.ok(captured.includes("sop-src-memory"))
  assert.equal(checkDelegateDeclaration(captured, "scout").ok, true)
})

test("the optional export writes markdown next to the agent home, never into the repo", async () => {
  const db = await seedDb()
  seedLessons(db)
  const exportDir = await scratch("ctrl-sops-export-")
  distillSopsFromLessons(db, { exportDir })
  const file = path.join(exportDir, "src-memory.md")
  await stat(file)
  const text = await readFile(file, "utf8")
  assert.match(text, /# src\/memory 经验/u)
  assert.match(text, /FTS 索引/u)
  assert.ok((await readFile(path.join(exportDir, "global.md"), "utf8")).includes("四道门禁"))
})

import assert from "node:assert/strict"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { DatabaseSync } from "node:sqlite"
import { openMemoryDb, readMeta, writeMeta } from "../../src/memory/db.ts"
import { listDreamRuns } from "../../src/memory/dream.ts"
import { edgesFor } from "../../src/memory/edges.ts"
import {
  DREAM_RUN_KEEP,
  GC_CURSOR,
  GC_CANDIDATE_LIMIT,
  GC_LAST_AT,
  GC_MAX_INTERVAL_MS,
  GC_MEMORIES_SINCE,
  GC_NEW_MEMORIES_THRESHOLD,
  MAX_PROFILE_HISTORY,
  clusterKeeper,
  gcGate,
  gcWatermarks,
  liveMemories,
  memoryClusters,
  maybeRunGc,
  memoryTokens,
  pruneDreamRuns,
  runGc,
  tokenSimilarity,
  trimProfileHistory,
  type GcLlm,
} from "../../src/memory/gc.ts"
import { addMemory, getMemory, liveMemoryCount, listMemories, searchMemories } from "../../src/memory/memories.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function tempHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-gc-"))
  dirs.push(home)
  return home
}

const NOW = new Date("2026-11-30T09:00:00.000Z")
const DAY = 24 * 60 * 60_000

function dreamRun(db: DatabaseSync, id: string, startedAt: string): void {
  db.prepare(
    "INSERT INTO dream_runs(id, started_at, ended_at, from_seq, to_seq, added, merged, superseded, lessons) " +
      "VALUES (?, ?, ?, 0, 1, 1, 0, 0, 0)",
  ).run(id, startedAt, startedAt)
}

test("addMemory counts new rows toward the next collection and nothing else does", () => {
  const db = openMemoryDb(":memory:")
  try {
    addMemory(db, { text: "The build box runs Go", kind: "fact" })
    addMemory(db, { text: "Deploys go through CI", kind: "fact" })
    assert.equal(gcWatermarks(db).since, 2, "two new memories")

    addMemory(db, { text: "the  BUILD box runs go.", kind: "fact" })
    assert.equal(gcWatermarks(db).since, 2, "a merged duplicate is not a new memory")

    for (let index = 0; index < GC_NEW_MEMORIES_THRESHOLD; index += 1) {
      addMemory(db, { text: `filler memory number ${index}`, kind: "fact" })
    }
    assert.equal(gcGate(db, NOW).reason, "memories", "the counter is the trigger")
  } finally {
    db.close()
  }
})

test("the collection is due after a week or a hundred new memories, not before", () => {
  const db = openMemoryDb(":memory:")
  try {
    assert.deepEqual(gcGate(db, NOW), { reason: "first", since: 0 }, "a fresh database seeds its clock instead of running")
    writeMeta(db, GC_LAST_AT, new Date(NOW.getTime() - 60_000).toISOString())
    assert.equal(gcGate(db, NOW).reason, "none")
    writeMeta(db, GC_LAST_AT, new Date(NOW.getTime() - GC_MAX_INTERVAL_MS - 1).toISOString())
    assert.equal(gcGate(db, NOW).reason, "interval")

    writeMeta(db, GC_LAST_AT, NOW.toISOString())
    writeMeta(db, GC_MEMORIES_SINCE, String(GC_NEW_MEMORIES_THRESHOLD))
    assert.equal(gcGate(db, NOW).reason, "memories")
    writeMeta(db, GC_MEMORIES_SINCE, String(GC_NEW_MEMORIES_THRESHOLD - 1))
    assert.equal(gcGate(db, NOW).reason, "none")

    writeMeta(db, GC_LAST_AT, "not a date")
    assert.equal(gcGate(db, NOW).reason, "interval", "an unreadable watermark is a reason to collect, not to stall")
  } finally {
    db.close()
  }
})

test("maybeRunGc seeds on the first call and then keeps quiet inside the window", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const first = await maybeRunGc(db, { now: NOW })
    assert.equal(first.ran, false)
    assert.equal(first.reason, "seeded")
    assert.equal(readMeta(db, GC_LAST_AT), NOW.toISOString())
    assert.equal(await maybeRunGc(db, { now: new Date(NOW.getTime() + 60_000) }).then((it) => it.ran), false)

    const later = new Date(NOW.getTime() + GC_MAX_INTERVAL_MS + 1)
    const due = await maybeRunGc(db, { now: later })
    assert.equal(due.ran, true)
    assert.equal(due.reason, "interval")
    assert.equal(readMeta(db, GC_LAST_AT), later.toISOString())
    assert.equal(gcWatermarks(db).since, 0, "a collection resets the new-memory counter")
  } finally {
    db.close()
  }
})

test("near-duplicate memories of one kind are clustered by tokens, not by chance", () => {
  const tokens = memoryTokens("窗口压缩在每轮开始前做并保留摘要")
  assert.ok(tokens.has("窗口"), "cjk text is cut into bigrams")
  assert.ok(tokens.size >= 3)
  assert.equal(tokenSimilarity(tokens, memoryTokens("窗口压缩在每轮开始前做并保留摘要")), 1)
  assert.equal(tokenSimilarity(tokens, memoryTokens("the build box runs go")), 0)

  const db = openMemoryDb(":memory:")
  try {
    const same = addMemory(db, { text: "窗口压缩在每轮开始前做并保留摘要", kind: "fact", importance: 0.96 }).memory
    const clone = addMemory(db, { text: "窗口压缩在每轮开始前做并保留摘要本", kind: "fact" }).memory
    const other = addMemory(db, { text: "部署走 CI 流水线", kind: "fact" }).memory
    const otherKind = addMemory(db, { text: "窗口压缩在每轮开始前做并保留摘要本子", kind: "decision" }).memory

    assert.equal(liveMemoryCount(db), 4, "four distinct rows — the near-perfect one is left for gc")
    const clusters = memoryClusters([same, clone, other, otherKind])
    assert.equal(clusters.length, 1, "only the similar pair of one kind clusters")
    assert.deepEqual(clusters[0]?.map((row) => row.id).sort(), [same.id, clone.id].sort())

    const strict = memoryClusters([same, other], { threshold: 0.5 })
    assert.deepEqual(strict, [], "a different memory is never pulled in")
  } finally {
    db.close()
  }
})

test("a collection supersedes the near-duplicates, writes a refines edge and deletes nothing", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const older = addMemory(db, {
      text: "窗口压缩在每轮开始前做并保留摘要",
      kind: "fact",
      importance: 0.96,
      tags: ["memory"],
      now: new Date(NOW.getTime() - 2 * DAY),
    }).memory
    const newer = addMemory(db, {
      text: "窗口压缩在每轮开始前做并保留摘要本",
      kind: "fact",
      importance: 0.97,
      tags: ["memory"],
      now: new Date(NOW.getTime() - DAY),
    }).memory
    const untouched = addMemory(db, { text: "部署走 CI 流水线", kind: "fact" }).memory
    assert.notEqual(older.id, newer.id)

    assert.equal(clusterKeeper([older, newer])?.id, newer.id, "the more important row is the keeper")

    const before = searchMemories(db, "窗口压缩保留摘要", { limit: 5 }).map((row) => row.id)
    assert.equal(before.includes(older.id) && before.includes(newer.id), true, "both are searchable before the merge")

    const result = await runGc(db, { now: NOW })
    assert.equal(result.ran, true)
    assert.equal(result.merged, 1)
    assert.equal(result.clusters, 1)

    const superseded = getMemory(db, older.id)
    assert.ok(superseded, "the row still exists, nothing was deleted")
    assert.equal(superseded?.supersededBy, newer.id)
    assert.equal(getMemory(db, newer.id)?.supersededBy, undefined)
    assert.equal(getMemory(db, untouched.id)?.supersededBy, undefined, "an unrelated memory is left alone")
    assert.ok(
      edgesFor(db, newer.id).some((edge) => edge.toId === older.id && edge.kind === "refines"),
      "the merge leaves a refines edge",
    )
    assert.equal(liveMemoryCount(db), 2)
    assert.deepEqual(
      searchMemories(db, "窗口压缩保留摘要", { limit: 5 }).map((row) => row.id),
      [newer.id],
      "the superseded row left the index",
    )
  } finally {
    db.close()
  }
})

test("an optional model call can sharpen the merged sentence, and a bad answer is ignored", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const first = addMemory(db, { text: "the build box runs go and keeps a warm cache", kind: "fact", importance: 0.96 }).memory
    const second = addMemory(db, { text: "the build box runs go and keeps a warm cache directory", kind: "fact", importance: 0.97 }).memory
    assert.notEqual(first.id, second.id)
    assert.equal(getMemory(db, first.id)?.supersededBy, undefined, "the write path leaves a near-perfect row for gc")

    const prompts: string[] = []
    const llm: GcLlm = {
      async complete(request) {
        prompts.push(request.messages.map((message) => message.content).join("\n\n"))
        return { text: "the build box runs go, and keeps a warm cache" }
      },
    }
    const result = await runGc(db, { now: NOW, llm })
    assert.equal(result.merged, 1)
    assert.equal(prompts.length, 1, "one call per cluster")
    assert.match(prompts[0] ?? "", /Merge them into ONE durable statement/)
    assert.equal(getMemory(db, second.id)?.text, "the build box runs go, and keeps a warm cache")

    const third = addMemory(db, { text: "the build box runs go and keeps a warm cache dir", kind: "fact", importance: 0.1 }).memory
    let jsonCalls = 0
    const jsonLlm: GcLlm = {
      complete: async () => {
        jsonCalls += 1
        return { text: '{"text":"not prose"}' }
      },
    }
    const secondRun = await runGc(db, { now: NOW, llm: jsonLlm })
    assert.equal(jsonCalls, 1, "the bad-json refine path is genuinely exercised")
    assert.equal(secondRun.merged, 1)
    assert.equal(getMemory(db, third.id)?.supersededBy, second.id)
    assert.equal(getMemory(db, second.id)?.text, "the build box runs go, and keeps a warm cache")
    assert.doesNotMatch(getMemory(db, second.id)?.text ?? "", /\{/, "a JSON reply is not written into a memory")
  } finally {
    db.close()
  }
})

test("gc never merges opposite polarity, differing numbers, or tag-inflated unrelated facts", () => {
  const db = openMemoryDb(":memory:")
  try {
    const a = addMemory(db, { text: "不 用 pnpm build 跑 tests", kind: "lesson" }).memory
    const b = addMemory(db, { text: "只 用 pnpm build 跑 tests", kind: "lesson" }).memory
    const p1 = addMemory(db, { text: "服务默认监听端口 3001 并开启严格校验模式", kind: "fact", tags: ["配置", "端口", "生产", "网络"] }).memory
    const p2 = addMemory(db, { text: "服务默认监听端口 3002 并开启严格校验模式", kind: "fact", tags: ["配置", "端口", "生产", "网络"] }).memory
    const clusters = memoryClusters([a, b, p1, p2], { threshold: 0.85 })
    assert.deepEqual(clusters, [], "negation and distinct numbers must never be clustered together")
  } finally {
    db.close()
  }
})

test("dream_runs keeps the newest two hundred and anything from the last thirty days", () => {
  const db = openMemoryDb(":memory:")
  try {
    for (let index = 0; index < 5; index += 1) {
      dreamRun(db, `ancient-${index}`, new Date(NOW.getTime() - 400 * DAY + index * 60_000).toISOString())
    }
    for (let index = 0; index < DREAM_RUN_KEEP + 5; index += 1) {
      dreamRun(db, `recent-${index}`, new Date(NOW.getTime() - 20 * DAY + index * 60_000).toISOString())
    }
    const newest = `recent-${DREAM_RUN_KEEP + 4}`
    assert.equal(listDreamRuns(db, { limit: 200 }).length, 200)

    const pruned = pruneDreamRuns(db, NOW)
    const left = db.prepare("SELECT id FROM dream_runs").all() as Array<{ id: string }>
    const ids = left.map((row) => row.id)
    assert.equal(pruned, 5, "only the rows outside the thirty-day window are dropped")
    assert.ok(ids.includes(newest), "the newest row is never deleted")
    assert.ok(ids.includes("recent-0"), "a thirty-day old row survives even when the cap overflows")
    assert.equal(ids.includes("ancient-0"), false)
    assert.equal(ids.length, DREAM_RUN_KEEP + 5)
  } finally {
    db.close()
  }
})

test("a single dream_runs row is never trimmed", () => {
  const db = openMemoryDb(":memory:")
  try {
    dreamRun(db, "only-one", new Date(NOW.getTime() - 400 * DAY).toISOString())
    assert.equal(pruneDreamRuns(db, NOW), 0)
    assert.equal(listDreamRuns(db).length, 1)
  } finally {
    db.close()
  }
})

test("the profile history is trimmed to the retention window and the newest file stays", async () => {
  const agentHome = await tempHome()
  const dir = path.join(agentHome, "profile.history")
  await writeFile(path.join(agentHome, "profile.md"), "## 用户偏好\n- 只说中文\n", "utf8")
  const dirsCreated: string[] = []
  for (let index = 0; index < MAX_PROFILE_HISTORY + 3; index += 1) {
    const name = `2026-11-${String(20 + (index % 10)).padStart(2, "0")}T0800${String(index).padStart(2, "0")}000Z.md`
    dirsCreated.push(name)
  }
  await rm(dir, { recursive: true, force: true })
  const { mkdir } = await import("node:fs/promises")
  await mkdir(dir, { recursive: true })
  for (const name of [...dirsCreated].sort()) await writeFile(path.join(dir, name), `# ${name}\n`, "utf8")

  const removed = trimProfileHistory(agentHome)
  const left = (await readdir(dir)).sort()
  assert.equal(left.length, MAX_PROFILE_HISTORY)
  assert.equal(removed.length, 3)
  assert.equal(left[left.length - 1], [...dirsCreated].sort()[dirsCreated.length - 1], "the newest backup survives")
  assert.equal((await readFile(path.join(dir, left[left.length - 1] ?? ""), "utf8")).length > 0, true)
})

test("a collection triggered by a dream prunes the run history and the profile history", async () => {
  const db = openMemoryDb(":memory:")
  const agentHome = await tempHome()
  const dir = path.join(agentHome, "profile.history")
  try {
    const { mkdir } = await import("node:fs/promises")
    await writeFile(path.join(agentHome, "profile.md"), "## 用户偏好\n- 只说中文\n", "utf8")
    await mkdir(dir, { recursive: true })
    for (let index = 0; index < MAX_PROFILE_HISTORY + 2; index += 1) {
      await writeFile(path.join(dir, `2026-11-01T0800${String(index).padStart(2, "0")}000Z.md`), `# ${index}\n`, "utf8")
    }
    for (let index = 0; index < DREAM_RUN_KEEP + 3; index += 1) {
      dreamRun(db, `bulk-${index}`, new Date(NOW.getTime() - 400 * DAY + index * 60_000).toISOString())
    }
    writeMeta(db, GC_MEMORIES_SINCE, String(GC_NEW_MEMORIES_THRESHOLD))

    const result = await maybeRunGc(db, { now: NOW, agentHome })
    assert.equal(result.ran, true)
    assert.equal(result.reason, "memories")
    assert.equal(result.prunedRuns, 3)
    assert.equal(result.prunedHistory, 2)
    assert.equal((await readdir(dir)).length, MAX_PROFILE_HISTORY)
    assert.equal(listDreamRuns(db, { limit: 200 }).length, DREAM_RUN_KEEP)
    assert.equal(gcWatermarks(db).since, 0)
  } finally {
    db.close()
  }
})

test("a collection never changes the keys a dream run reports", async () => {
  const db = openMemoryDb(":memory:")
  try {
    dreamRun(db, "run-a", NOW.toISOString())
    assert.deepEqual(Object.keys(listDreamRuns(db)[0] ?? {}).sort(), [
      "added",
      "candidates",
      "endedAt",
      "filtered",
      "fromSeq",
      "id",
      "lessons",
      "merged",
      "skippedBudget",
      "skippedDuplicate",
      "skippedSemantic",
      "startedAt",
      "superseded",
      "supersededDuplicate",
      "toSeq",
      "truncated",
      "written",
    ])
    await runGc(db, { now: NOW })
    const rows = listDreamRuns(db)
    assert.equal(rows.length, 1)
    assert.deepEqual(Object.keys(rows[0] ?? {}).sort(), [
      "added",
      "candidates",
      "endedAt",
      "filtered",
      "fromSeq",
      "id",
      "lessons",
      "merged",
      "skippedBudget",
      "skippedDuplicate",
      "skippedSemantic",
      "startedAt",
      "superseded",
      "supersededDuplicate",
      "toSeq",
      "truncated",
      "written",
    ])
    assert.equal(listMemories(db).length, 0)
  } finally {
    db.close()
  }
})

function seedMemories(db: DatabaseSync, count: number): string[] {
  const ids: string[] = []
  for (let index = 0; index < count; index += 1) {
    const id = `mem-${String(index).padStart(5, "0")}`
    addMemory(db, { id, text: `游标轮转采集第 ${index} 条记忆，只此一份`, kind: "fact" })
    ids.push(id)
  }
  return ids
}

test("the collection cursor walks the whole table instead of the newest page", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ids = seedMemories(db, 1500)
    const pages: string[][] = []
    let after: string | undefined
    for (let round = 0; round < 3; round += 1) {
      const page = liveMemories(db, { ...(after !== undefined ? { after } : {}), limit: 500 })
      assert.equal(page.length, 500, `round ${round + 1} returns a full page`)
      pages.push(page.map((row) => row.id))
      after = page.at(-1)?.id
    }
    assert.deepEqual(pages[0], ids.slice(0, 500), "the first page starts at the oldest row, not the newest")
    assert.deepEqual(pages[1], ids.slice(500, 1000), "the second page continues after the cursor")
    assert.deepEqual(pages[2], ids.slice(1000, 1500), "the third page reaches the last row")
    const seen = new Set(pages.flat())
    assert.equal(seen.size, 1500, "three rounds cover the whole table without overlap")
    assert.deepEqual([...seen].sort(), ids, "every live memory is reachable through the cursor")
  } finally {
    db.close()
  }
})

test("a page that runs past the last row wraps to the front and never idles", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ids = seedMemories(db, 600)
    const first = liveMemories(db, { limit: 500 })
    assert.deepEqual(first.map((row) => row.id), ids.slice(0, 500))
    const second = liveMemories(db, { after: first.at(-1)?.id, limit: 500 })
    assert.equal(second.length, 500, "the wrapped page is still full")
    assert.deepEqual(second.map((row) => row.id), [...ids.slice(500, 600), ...ids.slice(0, 400)])
    const third = liveMemories(db, { after: second.at(-1)?.id, limit: 500 })
    assert.deepEqual(
      third.map((row) => row.id),
      [...ids.slice(400, 600), ...ids.slice(0, 300)],
      "the cursor keeps moving after the wrap",
    )
  } finally {
    db.close()
  }
})

test("an aborted collection leaves the cursor where the last finished round left it", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const ids = seedMemories(db, GC_CANDIDATE_LIMIT + 500)
    writeMeta(db, GC_CURSOR, ids[499] as string)
    const controller = new AbortController()
    controller.abort()
    const aborted = await runGc(db, { now: NOW, signal: controller.signal })
    assert.equal(aborted.clusters, 0)
    assert.equal(aborted.merged, 0)
    assert.equal(readMeta(db, GC_CURSOR), ids[499], "an aborted round never advances the cursor")
    const fullPage = liveMemories(db, { after: ids[499] as string })
    assert.equal(fullPage.length, GC_CANDIDATE_LIMIT, "a full page needs no wrap")
    const finished = await runGc(db, { now: NOW })
    assert.equal(finished.merged, 0)
    assert.equal(readMeta(db, GC_CURSOR), fullPage.at(-1)?.id, "a finished round advances the cursor to its last row")
  } finally {
    db.close()
  }
})

test("the default similarity threshold catches a 0.82 near-duplicate but not a 0.78 one", () => {
  const word = (index: number): string =>
    `wk${String.fromCharCode(97 + (index % 26))}${String.fromCharCode(97 + Math.floor(index / 26))}`
  const words = (from: number, to: number): string[] =>
    Array.from({ length: to - from }, (_, offset) => word(from + offset))
  const nearOne = words(0, 50).join(" ")
  const nearTwo = [...words(0, 45), ...words(50, 55)].join(" ")
  const farOne = [...words(0, 44), ...words(100, 106)].join(" ")
  const farTwo = [...words(0, 44), ...words(200, 206)].join(" ")
  const similar = tokenSimilarity(memoryTokens(nearOne), memoryTokens(nearTwo))
  const apart = tokenSimilarity(memoryTokens(farOne), memoryTokens(farTwo))
  assert.ok(similar > 0.8 && similar < 0.9, "the pair sits between the new threshold and the old one")
  assert.ok(apart < 0.8, "the control pair stays below the new threshold")
  const db = openMemoryDb(":memory:")
  try {
    const one = addMemory(db, { text: nearOne, kind: "fact" }).memory
    const two = addMemory(db, { text: nearTwo, kind: "fact" }).memory
    const three = addMemory(db, { text: farOne, kind: "fact" }).memory
    const four = addMemory(db, { text: farTwo, kind: "fact" }).memory
    assert.equal(liveMemoryCount(db), 4)
    assert.deepEqual(
      memoryClusters([one, two])[0]?.map((row) => row.id).sort(),
      [one.id, two.id].sort(),
      "a 0.82 pair merges at the default threshold",
    )
    assert.deepEqual(memoryClusters([three, four]), [], "a 0.78 pair stays apart at the default threshold")
  } finally {
    db.close()
  }
})

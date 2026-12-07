import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { DatabaseSync } from "node:sqlite"
import { openMemoryDb, readMeta, writeMeta } from "../../src/memory/db.ts"
import {
  CONSOLIDATE_INSTRUCTIONS,
  CONSOLIDATE_TAG,
  CONSOLIDATE_WRITES,
  META_CONSOLIDATE_LAST_AT,
  META_CONSOLIDATE_WRITES,
  consolidateGate,
  eligibleConsolidateCount,
  listConsolidateRuns,
  maybeRunConsolidate,
  noteConsolidateWrite,
  runConsolidate,
  selectConsolidateBatch,
  validateConsolidateClusters,
  type ConsolidateLlm,
} from "../../src/memory/dream-consolidate.ts"
import { META_DREAM_FAIL_COUNT, listDreamRuns, runDream } from "../../src/memory/dream.ts"
import type { LogEvent } from "../../src/memory/events.ts"
import { addMemory, getMemory, liveMemoryCount, type MemoryRow } from "../../src/memory/memories.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

const NOW = new Date("2026-12-07T09:00:00.000Z")

const TAIL_A = "prompt 尾部指标只算尾块字节，字段名 bytes 将来建议改名 bytes_tail"
const TAIL_B = "prompt 尾部指标只统计尾块字节，字段名 bytes 建议改名 bytes_tail"
const TAIL_C = "prompt 尾部指标只统计尾块字节数，字段名 bytes 建议改名叫 bytes_tail"
const DEPLOY_A = "部署走 CI 流水线，合入前必须跑四道闸门"
const DEPLOY_B = "部署走 CI 流水线，合入之前必须跑完四道闸门"
const UNRELATED = [
  DEPLOY_A,
  "窗口压缩在每轮开始前做并保留摘要",
  "工作树清理只在没有活跃任务时进行",
  "深色主题的对比度按 4.5 的标准校验",
  "契约测试固定住 job 对象的键集合",
  "定时派发按心跳窗口决定下一次唤醒",
  "日志切片按 200 条分页读取",
  "记忆衰减按天数折算权重",
  "浏览器验收用脚本采样三个宽度",
  "提醒通道把任务完成写回焦点表",
]

function seed(db: DatabaseSync, text: string, patch: { kind?: string; importance?: number; pinned?: boolean; tags?: string[] } = {}): MemoryRow {
  const memory = addMemory(db, {
    text,
    now: NOW,
    ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
    ...(patch.importance !== undefined ? { importance: patch.importance } : {}),
    ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
  }).memory
  if (patch.pinned === true) db.prepare("UPDATE memories SET pinned = 1 WHERE id = ?").run(memory.id)
  return memory
}

interface Recorder {
  llm: ConsolidateLlm
  prompts: string[]
}

function replies(payload: unknown): Recorder {
  const prompts: string[] = []
  return {
    prompts,
    llm: {
      async complete(request) {
        prompts.push(request.messages.map((message) => message.content).join("\n"))
        return { text: JSON.stringify(payload) }
      },
    },
  }
}

function cluster(keep: string, merge: string[], text: string): { keep: string; merge: string[]; text: string; reason: string } {
  return { keep, merge, text, reason: "same statement" }
}

test("ten unrelated memories never reach the model — no neighbour, no batch", async () => {
  const db = openMemoryDb(":memory:")
  try {
    for (const text of UNRELATED) seed(db, text)
    assert.equal(liveMemoryCount(db), 10)
    assert.equal(selectConsolidateBatch(db), undefined, "nothing has a neighbour, so nothing is worth a prompt")
    const recorder = replies({ clusters: [] })
    const result = await runConsolidate(db, { llm: recorder.llm, now: NOW })
    assert.equal(result.ran, false)
    assert.equal(recorder.prompts.length, 0, "the model is never called for a batch with no candidate")
  } finally {
    db.close()
  }
})

test("a cluster naming an id that was never sent is dropped whole", () => {
  const db = openMemoryDb(":memory:")
  try {
    const a = seed(db, TAIL_A)
    const b = seed(db, TAIL_B)
    const batch = selectConsolidateBatch(db)
    assert.equal(batch?.candidates.length, 2)
    const verdict = validateConsolidateClusters([cluster(a.id, ["mem-not-in-this-batch"], "合并文本")], batch?.candidates ?? [])
    assert.equal(verdict.accepted.length, 0, "an id from outside the batch is not an invitation")
    assert.equal(verdict.rejected, 1)
    assert.equal(getMemory(db, a.id)?.supersededBy, undefined)
    assert.equal(getMemory(db, b.id)?.supersededBy, undefined)
  } finally {
    db.close()
  }
})

test("a cluster joining memories below the floor is dropped whole", () => {
  const db = openMemoryDb(":memory:")
  try {
    const tail = seed(db, TAIL_A)
    const tailNear = seed(db, TAIL_C)
    const deploy = seed(db, DEPLOY_A)
    const deployNear = seed(db, DEPLOY_B)
    const batch = selectConsolidateBatch(db)
    assert.equal(batch?.candidates.length, 4, "both pairs are similar enough to be sent")
    const verdict = validateConsolidateClusters(
      [cluster(tail.id, [tailNear.id, deploy.id], "把所有东西合成一条")],
      batch?.candidates ?? [],
    )
    assert.equal(verdict.rejected, 1, "one member far from the keeper sinks the cluster")
    assert.equal(verdict.accepted.length, 0)
    const good = validateConsolidateClusters([cluster(tail.id, [tailNear.id], "合并文本")], batch?.candidates ?? [])
    assert.equal(good.accepted.length, 1, "the similar pair on its own is fine")
  } finally {
    db.close()
  }
})

test("a pinned or near-certain memory is never merged away", () => {
  const db = openMemoryDb(":memory:")
  try {
    const pinned = seed(db, TAIL_A, { pinned: true })
    const certain = seed(db, TAIL_C, { importance: 0.96 })
    const plain = seed(db, TAIL_B)
    assert.equal(selectConsolidateBatch(db), undefined, "one eligible row is no batch at all")
    const candidates = [
      { row: getMemory(db, pinned.id) as MemoryRow, tokens: new Set(["tail", "bytes"]) },
      { row: getMemory(db, plain.id) as MemoryRow, tokens: new Set(["tail", "bytes"]) },
    ]
    const verdict = validateConsolidateClusters([cluster(pinned.id, [plain.id], "合并文本")], candidates)
    assert.equal(verdict.rejected, 1, "a pinned keeper is rejected even if a batch ever carried it")
    assert.equal(verdict.accepted.length, 0)
    assert.equal(getMemory(db, pinned.id)?.supersededBy, undefined)
    assert.equal(getMemory(db, certain.id)?.supersededBy, undefined)
  } finally {
    db.close()
  }
})

test("three restatements become one memory and every member is superseded", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const a = seed(db, TAIL_A, { kind: "fact", tags: ["prompt"] })
    const b = seed(db, TAIL_B, { kind: "fact", tags: ["metrics"] })
    const c = seed(db, TAIL_C, { kind: "fact" })
    assert.equal(liveMemoryCount(db), 3)
    const merged = "prompt 尾部指标只算尾块字节（不是 prompt 总量），字段名 bytes 建议改名为 bytes_tail"
    const recorder = replies({ clusters: [cluster(a.id, [b.id, c.id], merged)] })
    const result = await runConsolidate(db, { llm: recorder.llm, now: NOW })

    assert.equal(result.consolidated, 1)
    assert.equal(result.rejected, 0)
    assert.equal(result.superseded, 3)
    assert.equal(result.added, 1)
    assert.equal(liveMemoryCount(db), 1, "three restatements collapse into one")
    for (const member of [a, b, c]) assert.equal(getMemory(db, member.id)?.supersededBy !== undefined, true)
    const replacement = db.prepare("SELECT id FROM memories WHERE superseded_by IS NULL").get() as { id: string }
    assert.equal(getMemory(db, replacement.id)?.text, merged)
    assert.equal(getMemory(db, replacement.id)?.kind, "fact")
    assert.equal(getMemory(db, replacement.id)?.importance, 0.5, "importance is the strongest member")
    assert.equal(getMemory(db, replacement.id)?.tags.includes("prompt"), true, "member tags carry over")
    assert.equal(getMemory(db, replacement.id)?.tags.includes("metrics"), true)
    assert.equal(getMemory(db, replacement.id)?.tags.includes(CONSOLIDATE_TAG), true, "a merged row says so")
    assert.equal(eligibleConsolidateCount(db, "fact"), 0, "a merged row is never offered to the next round")
    const runs = listConsolidateRuns(db)
    assert.equal(runs.length, 1)
    assert.equal(runs[0]?.clusters, 1)
    assert.equal(runs[0]?.consolidated, 1)
    assert.equal(runs[0]?.rejected, 0)
  } finally {
    db.close()
  }
})

test("a cluster without a merged statement writes nothing and deletes nothing", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const a = seed(db, TAIL_A)
    const b = seed(db, TAIL_B)
    for (const text of ["", "   "]) {
      const recorder = replies({ clusters: [cluster(a.id, [b.id], text)] })
      const result = await runConsolidate(db, { llm: recorder.llm, now: NOW })
      assert.equal(result.consolidated, 0, `no statement, no merge: ${JSON.stringify(text)}`)
      assert.equal(result.rejected, 1)
      assert.equal(liveMemoryCount(db), 2, "nothing was deleted on the promise of a text")
    }
    const fenced = replies({ clusters: [cluster(a.id, [b.id], "```json\n{}\n```")] })
    const unusable = await runConsolidate(db, { llm: fenced.llm, now: NOW })
    assert.equal(unusable.reason, "unusable-json", "a fence in the reply poisons the parse, not the table")
    assert.equal(unusable.consolidated, 0)
    assert.equal(liveMemoryCount(db), 2)
  } finally {
    db.close()
  }
})

test("a broken consolidation round leaves the dream's write and failure count alone", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-consolidate-dream-"))
  dirs.push(home)
  const db = openMemoryDb(":memory:")
  try {
    seed(db, TAIL_A)
    seed(db, TAIL_B)
    for (let index = 0; index < CONSOLIDATE_WRITES; index += 1) noteConsolidateWrite(db)
    assert.equal(consolidateGate(db, NOW).reason, "writes", "five writes make the round due")

    const events: LogEvent[] = [
      { seq: 0, ts: "2026-12-07T08:50:00.000Z", type: "user_message", data: { text: "记录一条新事实" } },
      { seq: 1, ts: "2026-12-07T08:51:00.000Z", type: "assistant_message", data: { text: "好，写进记忆" } },
    ]
    const calls: string[] = []
    const terse: string[] = []
    const result = await runDream({
      db,
      agentHome: home,
      events,
      now: () => NOW,
      warn: (message) => terse.push(message),
      llm: {
        async complete(request) {
          const system = request.messages[0]?.content ?? ""
          calls.push(system === CONSOLIDATE_INSTRUCTIONS ? "consolidate" : "dream")
          if (system === CONSOLIDATE_INSTRUCTIONS) throw new Error("consolidate is down")
          return { text: JSON.stringify({ memories: [{ text: "整理轮失败时写入轮照常落盘", kind: "fact" }] }) }
        },
      },
    })

    assert.equal(result.error, undefined, `the write round must survive: ${result.error}`)
    assert.equal(result.added, 1, "the memory of the write round still lands")
    assert.deepEqual(calls, ["dream", "consolidate"], "the consolidation round did run after the write")
    assert.equal(readMeta(db, META_DREAM_FAIL_COUNT), undefined, "a consolidation failure is not a dream failure")
    assert.equal(terse.some((message) => message.includes("consolidate is down")), true)
    assert.equal(readMeta(db, META_CONSOLIDATE_WRITES), String(CONSOLIDATE_WRITES + 1), "the round that failed did not reset the counter")
  } finally {
    db.close()
  }
})

test("clearing every superseded_by brings the merged memories back untouched", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const a = seed(db, TAIL_A)
    const b = seed(db, TAIL_B)
    const c = seed(db, TAIL_C)
    const recorder = replies({ clusters: [cluster(a.id, [b.id, c.id], "prompt 尾部指标只算尾块字节，字段名 bytes 建议改名 bytes_tail")] })
    await runConsolidate(db, { llm: recorder.llm, now: NOW })
    assert.equal(liveMemoryCount(db), 1)

    db.exec("UPDATE memories SET superseded_by = NULL")
    assert.equal(liveMemoryCount(db), 4, "the three originals plus the row that replaced them")
    for (const member of [a, b, c]) assert.equal(getMemory(db, member.id)?.text, member.text, "the text never changed")
  } finally {
    db.close()
  }
})

test("the gate opens after a handful of writes or a long wait, not before", async () => {
  const db = openMemoryDb(":memory:")
  try {
    assert.equal(consolidateGate(db, NOW).reason, "first", "a fresh database seeds its clock")
    writeMeta(db, META_CONSOLIDATE_LAST_AT, new Date(NOW.getTime() - 60_000).toISOString())
    noteConsolidateWrite(db)
    assert.equal(consolidateGate(db, NOW).reason, "none")
    const quiet = replies({ clusters: [] })
    const idle = await maybeRunConsolidate(db, { llm: quiet.llm, now: NOW })
    assert.equal(idle.ran, false)
    assert.equal(quiet.prompts.length, 0)

    for (let index = 1; index < CONSOLIDATE_WRITES; index += 1) noteConsolidateWrite(db)
    seed(db, TAIL_A)
    seed(db, TAIL_B)
    const due = await maybeRunConsolidate(db, { llm: quiet.llm, now: NOW })
    assert.equal(due.reason, "writes")
    assert.equal(readMeta(db, META_CONSOLIDATE_WRITES), "0", "a round that ran resets the write counter")
    assert.equal(readMeta(db, META_CONSOLIDATE_LAST_AT), NOW.toISOString())
  } finally {
    db.close()
  }
})

const CONSOLIDATE_ERROR_META = "consolidate_error"

function withoutConsolidateColumns(db: DatabaseSync): void {
  db.exec("DROP TABLE dream_runs")
  db.exec(
    "CREATE TABLE dream_runs (id TEXT PRIMARY KEY, started_at TEXT, ended_at TEXT, from_seq INTEGER, to_seq INTEGER, " +
      "added INTEGER, merged INTEGER, superseded INTEGER, lessons INTEGER, summary_id TEXT, candidates INTEGER, " +
      "written INTEGER, truncated INTEGER, filtered INTEGER, skipped_duplicate INTEGER, " +
      "superseded_duplicate INTEGER, skipped_budget INTEGER, skipped_semantic INTEGER, error TEXT)",
  )
}

test("a consolidation round whose run row cannot be written says why it vanished", async () => {
  const db = openMemoryDb(":memory:")
  try {
    withoutConsolidateColumns(db)
    const a = seed(db, TAIL_A)
    const b = seed(db, TAIL_B)
    const terse: string[] = []
    const recorder = replies({ clusters: [cluster(a.id, [b.id], "prompt 尾部指标只算尾块字节，字段名 bytes 建议改名 bytes_tail")] })
    const result = await runConsolidate(db, { llm: recorder.llm, now: NOW, warn: (message) => terse.push(message) })

    assert.equal(result.consolidated, 1, "the merge itself still lands")
    assert.equal(result.ran, true)
    assert.match(String(result.error), /no column named clusters|no such column: clusters/, "the round reports why its row is missing")
    assert.equal(listConsolidateRuns(db).length, 0, "the row is missing, which is why the failure has to land elsewhere")
    assert.match(String(readMeta(db, CONSOLIDATE_ERROR_META)), /no column named clusters|no such column: clusters/, "the meta key keeps the reason")
    assert.equal(
      terse.some((message) => /no column named clusters|no such column: clusters/.test(message)),
      true,
      `the warn channel says it too: ${JSON.stringify(terse)}`,
    )
  } finally {
    db.close()
  }
})

test("a consolidation row that cannot be written never fails the dream round", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-consolidate-broken-"))
  dirs.push(home)
  const db = openMemoryDb(":memory:")
  try {
    withoutConsolidateColumns(db)
    seed(db, TAIL_A)
    seed(db, TAIL_B)
    for (let index = 0; index < CONSOLIDATE_WRITES; index += 1) noteConsolidateWrite(db)
    const terse: string[] = []
    const result = await runDream({
      db,
      agentHome: home,
      events: [
        { seq: 0, ts: "2026-12-07T08:50:00.000Z", type: "user_message", data: { text: "记录一条新事实" } },
        { seq: 1, ts: "2026-12-07T08:51:00.000Z", type: "assistant_message", data: { text: "好，写进记忆" } },
      ],
      now: () => NOW,
      warn: (message) => terse.push(message),
      llm: {
        async complete(request) {
          const system = request.messages[0]?.content ?? ""
          if (system === CONSOLIDATE_INSTRUCTIONS) return { text: JSON.stringify({ clusters: [] }) }
          return { text: JSON.stringify({ memories: [{ text: "整理轮记不上账时写入轮照常落盘", kind: "fact" }] }) }
        },
      },
    })

    assert.equal(result.error, undefined, `the write round must survive: ${result.error}`)
    assert.equal(result.added, 1, "the memory of the write round still lands")
    assert.equal(readMeta(db, META_DREAM_FAIL_COUNT), undefined, "a consolidation failure is not a dream failure")
    const runs = listDreamRuns(db)
    assert.equal(runs.length, 1, "the write lane still records its own run")
    assert.equal(runs[0]?.added, 1)
    assert.equal(listConsolidateRuns(db).length, 0)
    assert.match(String(readMeta(db, CONSOLIDATE_ERROR_META)), /no column named clusters|no such column: clusters/)
    assert.equal(terse.some((message) => /no column named clusters|no such column: clusters/.test(message)), true)
  } finally {
    db.close()
  }
})

import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import {
  COMPACTION_SUMMARY_HEADER,
  COMPACTION_SUMMARY_SECTIONS,
  buildHistory,
  compactionSummaryTemplate,
  structureCompactionSummary,
} from "../../src/engine/sdk-agent.ts"
import type { SessionEvent } from "../../src/engine/types.ts"
import { migrate, openMemoryDb, schemaVersion } from "../../src/memory/db.ts"
import {
  SUMMARY_EPOCH_THRESHOLD,
  SUMMARY_LEVEL_EPOCH,
  SUMMARY_LEVEL_WINDOW,
  activeSummaryHead,
  latestSummary,
  listSummaries,
  recordCompactionSummary,
} from "../../src/memory/window.ts"

function at(minute: number): Date {
  return new Date(Date.UTC(2026, 10, 30, 12, minute, 0))
}

function windowAt(db: DatabaseSync, index: number): void {
  recordCompactionSummary(db, {
    summary: `WINDOW-${index} the story so far`,
    firstKeptSeq: index * 10 + 10,
    fromSeq: index * 10,
    toSeq: index * 10 + 9,
    at: at(index),
  })
}

function fill(db: DatabaseSync, from: number, count: number): void {
  for (let step = 0; step < count; step += 1) windowAt(db, from + step)
}

function textOf(message: { content: unknown } | undefined): string {
  if (message === undefined) return ""
  if (typeof message.content === "string") return message.content
  const parts = Array.isArray(message.content) ? message.content : []
  return parts.map((part) => (part as { text?: string }).text ?? "").join("")
}

test("a legacy summaries table gains first_kept_seq without losing a row", () => {
  const db = openMemoryDb(":memory:")
  try {
    db.exec(`CREATE TABLE summaries_legacy (
      id TEXT PRIMARY KEY, level TEXT, from_seq INTEGER, to_seq INTEGER, text TEXT,
      created_at TEXT, supersedes TEXT
    )`)
    db.exec("DROP TABLE summaries")
    db.exec("ALTER TABLE summaries_legacy RENAME TO summaries")
    db.prepare("INSERT INTO summaries(id, level, from_seq, to_seq, text, created_at, supersedes) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("legacy-1", "window", 0, 6, "the old summary", at(0).toISOString(), null)
    const columns = db.prepare("PRAGMA table_info(summaries)").all() as Array<Record<string, unknown>>
    assert.equal(columns.some((row) => String(row.name) === "first_kept_seq"), false, "the fixture is really old")

    migrate(db)

    const upgraded = db.prepare("PRAGMA table_info(summaries)").all() as Array<Record<string, unknown>>
    assert.equal(upgraded.some((row) => String(row.name) === "first_kept_seq"), true)
    const kept = db.prepare("SELECT * FROM summaries WHERE id = 'legacy-1'").get() as Record<string, unknown> | undefined
    assert.equal(kept?.text, "the old summary", "the row survives the migration")
    assert.equal(kept?.to_seq, 6)
    assert.equal(kept?.first_kept_seq, null, "an old row honestly has no kept seq")
    assert.equal(schemaVersion(db), 11)
    migrate(db)
    assert.equal((db.prepare("SELECT count(*) AS n FROM summaries").get() as { n: number }).n, 1, "a second migrate is a no-op")
  } finally {
    db.close()
  }
})

test("a new window summary supersedes the active one and carries its kept seq", () => {
  const db = openMemoryDb(":memory:")
  try {
    const first = recordCompactionSummary(db, { summary: "FIRST", firstKeptSeq: 8, fromSeq: 0, toSeq: 7, at: at(0) })
    assert.ok(first !== undefined)
    assert.equal(first.supersedes, undefined, "the first summary has nothing to supersede")
    assert.equal(first.firstKeptSeq, 8)
    const second = recordCompactionSummary(db, { summary: "SECOND", firstKeptSeq: 20, fromSeq: 8, toSeq: 19, at: at(1) })
    assert.equal(second?.supersedes, first?.id, "the window -> epoch chain is written, never NULL")
    const third = recordCompactionSummary(db, { summary: "THIRD", firstKeptSeq: 30, fromSeq: 20, toSeq: 29, at: at(2) })
    assert.equal(third?.supersedes, second?.id)

    const rows = listSummaries(db)
    assert.deepEqual(rows.map((row) => row.text), ["THIRD", "SECOND", "FIRST"], "newest first")
    assert.deepEqual(rows.map((row) => row.firstKeptSeq), [30, 20, 8])
    assert.deepEqual(rows.map((row) => row.supersedes), [second?.id, first?.id, undefined])
    assert.equal(rows[0]?.level, SUMMARY_LEVEL_WINDOW)
    assert.equal(latestSummary(db)?.text, "THIRD")
    assert.equal(listSummaries(db, { limit: 1 }).length, 1)
    assert.equal(listSummaries(db, { level: SUMMARY_LEVEL_EPOCH }).length, 0)
    assert.deepEqual(activeSummaryHead(db), { id: third?.id, level: SUMMARY_LEVEL_WINDOW })
  } finally {
    db.close()
  }
})

test("enough window summaries merge into one epoch summary that keeps the chain", () => {
  const db = openMemoryDb(":memory:")
  try {
    fill(db, 0, SUMMARY_EPOCH_THRESHOLD - 1)
    assert.equal(latestSummary(db, SUMMARY_LEVEL_EPOCH), undefined, "under the threshold nothing merges")
    const sixth = recordCompactionSummary(db, {
      summary: `WINDOW-${SUMMARY_EPOCH_THRESHOLD - 1} the story so far`,
      firstKeptSeq: (SUMMARY_EPOCH_THRESHOLD - 1) * 10 + 10,
      fromSeq: (SUMMARY_EPOCH_THRESHOLD - 1) * 10,
      toSeq: (SUMMARY_EPOCH_THRESHOLD - 1) * 10 + 9,
      at: at(SUMMARY_EPOCH_THRESHOLD - 1),
    })
    const epoch = latestSummary(db, SUMMARY_LEVEL_EPOCH)
    assert.ok(epoch !== undefined, "the threshold produces an epoch summary")
    assert.equal(epoch.level, SUMMARY_LEVEL_EPOCH)
    assert.equal(epoch.supersedes, sixth?.id, "the epoch closes the sixth window instead of forking the chain")
    const tips = db
      .prepare("SELECT id FROM summaries s WHERE NOT EXISTS (SELECT 1 FROM summaries n WHERE n.supersedes = s.id)")
      .all() as Array<{ id: string }>
    assert.deepEqual(
      tips.map((row) => row.id),
      [epoch.id],
      "only one unsuperseded tip exists after epoch rollup",
    )
    for (let index = 0; index < SUMMARY_EPOCH_THRESHOLD; index += 1) {
      assert.match(epoch.text, new RegExp(`WINDOW-${index}`, "u"))
    }
    assert.equal(activeSummaryHead(db)?.id, epoch.id, "the active head is the epoch")
    const after = recordCompactionSummary(db, { summary: "AFTER", firstKeptSeq: 90, fromSeq: 80, toSeq: 89, at: at(50) })
    assert.equal(after?.supersedes, epoch.id, "a later window chains onto the epoch")
  } finally {
    db.close()
  }
})

test("epoch rollup keeps newest unmerged summaries under the size budget", () => {
  const db = openMemoryDb(":memory:")
  try {
    for (let index = 0; index < SUMMARY_EPOCH_THRESHOLD; index += 1) {
      recordCompactionSummary(db, {
        summary: `BIG-${index} ${"z".repeat(8_000)}`,
        firstKeptSeq: index * 10 + 10,
        fromSeq: index * 10,
        toSeq: index * 10 + 9,
        at: at(index),
      })
    }
    const epoch = latestSummary(db, SUMMARY_LEVEL_EPOCH)
    assert.ok(epoch !== undefined)
    assert.ok(epoch.text.length <= 24_000, `epoch text stays within 24000 chars, got ${epoch.text.length}`)
    assert.match(epoch.text, new RegExp(`BIG-${SUMMARY_EPOCH_THRESHOLD - 1}`, "u"), "newest window is kept")
    assert.match(epoch.text, /earlier window summaries omitted/u)
  } finally {
    db.close()
  }
})

test("the four section template frames a free-form summary without losing it", () => {
  assert.deepEqual([...COMPACTION_SUMMARY_SECTIONS], ["已完成", "决策与约束", "活跃分支与文件", "待办"])
  assert.equal(
    compactionSummaryTemplate(),
    "## 已完成\n## 决策与约束\n## 活跃分支与文件\n## 待办",
  )
  const framed = structureCompactionSummary("THE FREE TEXT about ports and files")
  assert.ok(framed.startsWith("## 已完成\n"), framed)
  assert.match(framed, /THE FREE TEXT about ports and files/)
  for (const section of COMPACTION_SUMMARY_SECTIONS) assert.match(framed, new RegExp(`## ${section}`, "u"))
  assert.equal(structureCompactionSummary(framed), framed, "an already sectioned summary is left byte identical")
  const sectioned = "## 决策与约束\n- keep the sdk window"
  assert.equal(structureCompactionSummary(sectioned), sectioned)
  assert.equal(structureCompactionSummary("   "), "")
  assert.equal(structureCompactionSummary(""), "")
})

test("the templated summary is what the model replays after a compaction", () => {
  const summary = structureCompactionSummary("PORT-7333 was agreed")
  const events: SessionEvent[] = [
    { seq: 1, ts: "2026-11-30T00:00:00.000Z", type: "compaction", data: { summary, firstKeptSeq: 2 } },
    { seq: 2, ts: "2026-11-30T00:00:01.000Z", type: "user_message", data: { text: "next" } },
  ] as unknown as SessionEvent[]
  const head = textOf(buildHistory(events)[0]?.message)
  assert.ok(head.startsWith(COMPACTION_SUMMARY_HEADER))
  assert.match(head, /## 已完成/u)
  assert.match(head, /PORT-7333 was agreed/u)
  assert.match(head, /## 待办/u)
  assert.equal(textOf(buildHistory(events)[0]?.message), head, "the replay is byte stable")
})

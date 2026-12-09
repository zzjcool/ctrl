import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { SCHEMA_VERSION, migrate, openMemoryDb, schemaVersion } from "../../src/memory/db.ts"
import {
  FOCUS_TRANSITIONS,
  FocusError,
  STALE_MS,
  SYNC_FOCUS_EDGES,
  completeFocus,
  formatFocusLine,
  getFocus,
  isStale,
  listFocusForPrompt,
  openFocusCount,
  upsertFocus,
  writeFocus,
  upsertFocusStrict,
  type FocusItem,
  type FocusSyncOrigin,
  type UpsertFocusInput,
} from "../../src/memory/focus.ts"
import {
  appendFocusResumeEvent,
  countFocusResumes,
  ensureFocusEventsTable,
  lastFocusResumeAt,
  listFocusResumeEvents,
  listFocusStageEvents,
} from "../../src/memory/focus-progress.ts"
import { createFocusSetTool, focusSetReply } from "../../src/memory/tools.ts"
import { STALE_FOCUS_INSTRUCTION, heartbeatText } from "../../src/server/heartbeat.ts"

function fresh(): DatabaseSync {
  return openMemoryDb(":memory:")
}

function refusal(db: DatabaseSync, input: UpsertFocusInput, sync?: FocusSyncOrigin): FocusError {
  try {
    upsertFocusStrict(db, input, sync)
  } catch (error) {
    assert.ok(error instanceof FocusError, `expected FocusError, got ${String(error)}`)
    return error
  }
  assert.fail(`expected a FocusError for ${JSON.stringify(input)}`)
}

function create(db: DatabaseSync, input: UpsertFocusInput): FocusItem {
  const item = upsertFocusStrict(db, input)
  return getFocus(db, item.id) as FocusItem
}

function item(state: FocusItem["state"], updatedAt: string): FocusItem {
  return { id: `foc-${state}`, text: state, state, updatedAt, evidence: [] }
}

test("the requirement matrix refuses every guarded state without its field", () => {
  const db = fresh()
  try {
    const open = refusal(db, { text: "无验收" })
    assert.equal(open.code, "missing-field")
    assert.match(open.message, /accept/)

    const accepting = create(db, { text: "有验收", accept: "测试全绿" })
    const doing = refusal(db, { id: accepting.id, state: "doing" })
    assert.equal(doing.code, "missing-field")
    assert.match(doing.message, /evidence/)

    const blocked = refusal(db, { id: accepting.id, state: "blocked" })
    assert.equal(blocked.code, "missing-field")
    assert.match(blocked.message, /why/)

    const reviewing = create(db, { text: "等评审", state: "review" })
    const done = refusal(db, { id: reviewing.id, state: "done" })
    assert.equal(done.code, "missing-field")
    assert.match(done.message, /evidence/)

    const dropped = refusal(db, { id: accepting.id, state: "dropped" })
    assert.equal(dropped.code, "missing-field")
    assert.match(dropped.message, /reason/)
  } finally {
    db.close()
  }
})

test("every one of the six states can be written", () => {
  const db = fresh()
  try {
    const open = create(db, { text: "开放项", accept: "跑通" })
    assert.equal(open.state, "open")
    assert.equal(open.accept, "跑通")

    const doing = create(db, { text: "进行项", state: "doing", evidence: ["npm test"] })
    assert.equal(doing.state, "doing")
    assert.deepEqual(doing.evidence, ["npm test"])

    const blocked = create(db, { text: "阻塞项", state: "blocked", why: "等上游", blockedBy: [{ kind: "focus", id: "foc-upstream" }] })
    assert.equal(blocked.state, "blocked")
    assert.equal(blocked.why, "等上游")

    const review = create(db, { text: "评审项", state: "review" })
    assert.equal(review.state, "review")

    const done = create(db, { text: "完成项", state: "done", evidence: ["tsc 0"] })
    assert.equal(done.state, "done")
    assert.deepEqual(done.evidence, ["tsc 0"])

    const dropped = create(db, { text: "放弃项", state: "dropped", reason: "方向变了" })
    assert.equal(dropped.state, "dropped")
    assert.equal(dropped.reason, "方向变了")

    assert.equal(openFocusCount(db), 4)
  } finally {
    db.close()
  }
})

test("illegal transitions are refused with the allowed moves in the message", () => {
  const db = fresh()
  try {
    const done = create(db, { text: "已完成", state: "done", evidence: ["green"] })
    const fromDone = refusal(db, { id: done.id, state: "doing", evidence: ["again"] })
    assert.equal(fromDone.code, "illegal-transition")
    assert.match(fromDone.message, /allowed:/)
    assert.match(fromDone.message, /from done to doing/)

    const dropped = create(db, { text: "已放弃", state: "dropped", reason: "算了" })
    const fromDropped = refusal(db, { id: dropped.id, state: "doing", evidence: ["again"] })
    assert.equal(fromDropped.code, "illegal-transition")
    assert.match(fromDropped.message, /allowed:/)

    const open = create(db, { text: "开放", accept: "够" })
    const fromOpen = refusal(db, { id: open.id, state: "done", evidence: ["green"] })
    assert.equal(fromOpen.code, "illegal-transition")
    assert.match(fromOpen.message, /allowed:/)
    assert.match(fromOpen.message, /from open to done/)

    const review = create(db, { text: "评审中", state: "review" })
    const fromReview = refusal(db, { id: review.id, state: "doing", evidence: ["again"] })
    assert.equal(fromReview.code, "illegal-transition")
    assert.match(fromReview.message, /allowed:/)
  } finally {
    db.close()
  }
})

test("the applied and closed syncs declare exactly the edges they need", () => {
  const db = fresh()
  try {
    assert.deepEqual(FOCUS_TRANSITIONS.open, ["doing", "review", "blocked", "dropped"], "open keeps the applied edge")
    assert.deepEqual(
      FOCUS_TRANSITIONS.blocked,
      ["doing", "done", "dropped"],
      "a park is released by a retry, settled by the answer it waited on, or dropped",
    )
    assert.deepEqual(
      FOCUS_TRANSITIONS.done,
      ["open"],
      "nothing but a reopen leaves done for a caller that is not the sync",
    )
    assert.deepEqual(
      SYNC_FOCUS_EDGES,
      { applied: { blocked: ["review"], done: ["review"] }, closed: { done: ["blocked"] } },
      "the sync declares the only edges it adds, and adds nothing else",
    )

    const open = create(db, { text: "被提案带进评审", accept: "够" })
    assert.equal(upsertFocusStrict(db, { id: open.id, state: "review" }).state, "review")

    const dropped = create(db, { text: "放弃", reason: "算了", state: "dropped" })
    const fromDropped = refusal(db, { id: dropped.id, state: "review" }, "applied")
    assert.equal(fromDropped.code, "illegal-transition", "the applied ticket never resurrects an abandoned focus")
    assert.match(fromDropped.message, /from dropped to review/)

    const parkedDropped = create(db, { text: "放弃就别再停", reason: "算了", state: "dropped" })
    const parkedFromDropped = refusal(
      db,
      {
        id: parkedDropped.id,
        state: "blocked",
        why: "提案失败: 太晚",
        blockedBy: [{ kind: "proposal", id: "20261121-101010" }],
      },
      "closed",
    )
    assert.equal(parkedFromDropped.code, "illegal-transition", "the closed ticket never parks an abandoned focus")
    assert.match(parkedFromDropped.message, /from dropped to blocked/)

    const finished = create(db, { text: "完成就别再丢", state: "done", evidence: ["green"] })
    const toDropped = refusal(db, { id: finished.id, state: "dropped", reason: "算了" })
    assert.equal(toDropped.code, "illegal-transition", "a finished focus still refuses dropping")
    assert.match(toDropped.message, /from done to dropped/)

    const blocked = create(db, {
      text: "停着等回答",
      state: "blocked",
      why: "等上游",
      blockedBy: [{ kind: "focus", id: "foc-upstream" }],
    })
    const bareDone = refusal(db, { id: blocked.id, state: "done" })
    assert.equal(bareDone.code, "missing-field", "a parked focus still has to show what settled it")
    assert.equal(getFocus(db, blocked.id)?.state, "blocked", "the refused move leaves the park alone")
    const settledFromBlocked = upsertFocusStrict(db, { id: blocked.id, state: "done", evidence: ["答过了"] })
    assert.equal(settledFromBlocked.state, "done", "the answer settles the park, so a caller never has to drop it")
  } finally {
    db.close()
  }
})

test("a generic caller cannot walk the two sync edges, and the sync ticket can", () => {
  const db = fresh()
  try {
    const parked = create(db, {
      text: "停着等合并",
      state: "blocked",
      why: "worker 20261121T101010Z-abc123 失败：exit=143",
      blockedBy: [{ kind: "job", id: "20261121T101010Z-abc123" }],
    })
    const release = {
      id: parked.id,
      state: "review",
      evidence: ["applied:0123456789ab"],
      clearWhy: true,
      clearBlockedBy: true,
    }
    const releasedByHand = refusal(db, release)
    assert.equal(releasedByHand.code, "illegal-transition", "only the applied sync releases a park into review")
    assert.match(releasedByHand.message, /from blocked to review/)
    assert.equal(getFocus(db, parked.id)?.state, "blocked", "the refused move leaves the park alone")

    const released = upsertFocusStrict(db, release, "applied")
    assert.equal(released.state, "review")
    assert.equal(released.why, undefined, "the review row no longer repeats the park reason")
    assert.equal(released.blockedBy, undefined, "the review row waits on nothing")

    const settled = create(db, { text: "先说完成又被提案打回", state: "done", evidence: ["green"] })
    const park: UpsertFocusInput = {
      id: settled.id,
      state: "blocked",
      why: "提案失败: gate 红了",
      blockedBy: [{ kind: "proposal", id: "20261121-101010" }],
    }
    const parkedByHand = refusal(db, park)
    assert.equal(parkedByHand.code, "illegal-transition", "a done claim is only falsified by the closed sync")
    assert.match(parkedByHand.message, /from done to blocked/)
    assert.equal(getFocus(db, settled.id)?.state, "done", "done stays put for the generic caller")

    const reopened = upsertFocusStrict(db, park, "closed")
    assert.equal(reopened.state, "blocked")
    assert.equal(reopened.why, "提案失败: gate 红了")
    assert.deepEqual(reopened.blockedBy, [{ kind: "proposal", id: "20261121-101010" }])

    const finished = create(db, { text: "已收尾再评审", state: "done", evidence: ["green"] })
    const reviewedByHand = refusal(db, { id: finished.id, state: "review" })
    assert.equal(reviewedByHand.code, "illegal-transition", "a generic caller cannot re-review a done focus")
    assert.match(reviewedByHand.message, /from done to review/)
    assert.equal(upsertFocusStrict(db, { id: finished.id, state: "review" }, "applied").state, "review")
  } finally {
    db.close()
  }
})

test("a row that lands done drops the park it came from", () => {
  const db = fresh()
  try {
    const review = create(db, {
      text: "评审中带着旧阻塞",
      state: "review",
      why: "等上游",
      blockedBy: [{ kind: "job", id: "20261121T101010Z-abc123" }],
    })
    const done = upsertFocusStrict(db, { id: review.id, state: "done", evidence: ["green", "merged"] })
    assert.equal(done.state, "done")
    assert.equal(done.why, undefined, "a finished row carries no blocking reason")
    assert.equal(done.blockedBy, undefined, "a finished row waits on nothing")

    const finished = create(db, {
      text: "直接建成就",
      state: "done",
      evidence: ["green"],
      why: "等上游",
      blockedBy: [{ kind: "focus", id: "foc-upstream" }],
    })
    assert.equal(finished.why, undefined)
    assert.equal(finished.blockedBy, undefined)
  } finally {
    db.close()
  }
})

test("finishing a parked row from the panel drops its why and its refs", () => {
  const db = fresh()
  try {
    const parked = create(db, {
      text: "面板上点完成",
      state: "blocked",
      why: "自动调度 3 次未完成，转人工",
      blockedBy: [{ kind: "user", note: "等用户拍板" }],
    })
    const done = completeFocus(db, parked.id)
    assert.equal(done?.state, "done")
    assert.equal(done?.why, undefined, "the panel completion is not still blocked on anything")
    assert.equal(done?.blockedBy, undefined)
  } finally {
    db.close()
  }
})

test("a focus under review is parked as blocked without opening up the rest of the machine", () => {
  const db = fresh()
  try {
    assert.deepEqual(FOCUS_TRANSITIONS.review, ["done", "open", "blocked"], "review gains exactly one edge")

    const review = create(db, { text: "评审中", state: "review" })
    const parked = upsertFocusStrict(db, {
      id: review.id,
      state: "blocked",
      why: "提案失败: post-boot 回滚",
      blockedBy: [{ kind: "proposal", id: "20261121-101010" }],
    })
    assert.equal(parked.state, "blocked")
    assert.equal(parked.why, "提案失败: post-boot 回滚")
    assert.deepEqual(parked.blockedBy, [{ kind: "proposal", id: "20261121-101010" }])

    const retried = upsertFocusStrict(db, { id: parked.id, state: "doing", evidence: ["manual retry"] })
    assert.equal(retried.state, "doing")

    const again = create(db, { text: "再评审", state: "review" })
    const dropped = refusal(db, { id: again.id, state: "dropped", reason: "算了" })
    assert.equal(dropped.code, "illegal-transition", "review still refuses every other edge")
    assert.match(dropped.message, /from review to dropped/)
  } finally {
    db.close()
  }
})

test("legal transitions all go through", () => {
  const db = fresh()
  try {
    const first = create(db, { text: "主路径", accept: "收尾" })
    assert.equal(upsertFocusStrict(db, { id: first.id, state: "doing", evidence: ["tsc"] }).state, "doing")
    assert.equal(upsertFocusStrict(db, { id: first.id, state: "review" }).state, "review")
    assert.equal(upsertFocusStrict(db, { id: first.id, state: "done", evidence: ["green"] }).state, "done")

    const second = create(db, { text: "阻塞路径", accept: "收尾" })
    upsertFocusStrict(db, { id: second.id, state: "doing", evidence: ["tsc"] })
    assert.equal(
      upsertFocusStrict(db, {
        id: second.id,
        state: "blocked",
        why: "等上游",
        blockedBy: [{ kind: "focus", id: "foc-upstream" }],
      }).state,
      "blocked",
    )
    assert.equal(upsertFocusStrict(db, { id: second.id, state: "doing" }).state, "doing")

    const third = create(db, { text: "回评审", state: "review" })
    assert.equal(upsertFocusStrict(db, { id: third.id, state: "open", accept: "再确认" }).state, "open")

    const fourth = create(db, { text: "已完成再开", state: "done", evidence: ["green"] })
    assert.equal(upsertFocusStrict(db, { id: fourth.id, state: "open", accept: "重开" }).state, "open")

    const fifth = create(db, { text: "已放弃再开", state: "dropped", reason: "算了" })
    assert.equal(upsertFocusStrict(db, { id: fifth.id, state: "open", accept: "重开" }).state, "open")
  } finally {
    db.close()
  }
})

test("fields already stored are backfilled instead of demanded again", () => {
  const db = fresh()
  try {
    const seeded = create(db, { text: "带回填", state: "doing", evidence: ["npm test"] })
    upsertFocusStrict(db, { id: seeded.id, state: "review" })
    const reopened = upsertFocusStrict(db, { id: seeded.id, state: "open", accept: "再看一次" })
    assert.equal(reopened.state, "open")
    assert.deepEqual(reopened.evidence, ["npm test"])

    const again = upsertFocusStrict(db, { id: seeded.id, state: "doing" })
    assert.equal(again.state, "doing")
    assert.deepEqual(again.evidence, ["npm test"])

    const renamed = upsertFocusStrict(db, { id: seeded.id, text: "改名也要过" })
    assert.equal(renamed.text, "改名也要过")
    assert.equal(renamed.state, "doing")
  } finally {
    db.close()
  }
})

test("the plain upsert stays unguarded for the dreamer", () => {
  const db = fresh()
  try {
    const bare = upsertFocus(db, { text: "没有验收" })
    assert.equal(bare.state, "open")
    assert.equal(bare.accept, undefined)
    assert.deepEqual(bare.evidence, [])

    const forced = upsertFocus(db, { text: "直接完成", state: "done" })
    assert.equal(forced.state, "done")
    assert.deepEqual(forced.evidence, [])
  } finally {
    db.close()
  }
})

test("staleness is computed from updatedAt and never persisted", () => {
  const now = new Date("2026-05-10T00:00:00.000Z")
  assert.equal(STALE_MS, 3 * 24 * 60 * 60 * 1000)
  assert.equal(isStale(item("open", "2026-05-08T00:00:00.000Z"), now), false)
  assert.equal(isStale(item("open", "2026-05-05T00:00:00.000Z"), now), true)
  assert.equal(isStale(item("doing", "2026-05-09T00:00:00.000Z"), now), false)
  assert.equal(isStale(item("doing", "2026-05-01T00:00:00.000Z"), now), true)
  assert.equal(isStale(item("blocked", "2026-05-01T00:00:00.000Z"), now), true)
  assert.equal(isStale(item("review", "2026-01-01T00:00:00.000Z"), now), false)
  assert.equal(isStale(item("done", "2026-01-01T00:00:00.000Z"), now), false)
  assert.equal(isStale(item("dropped", "2026-01-01T00:00:00.000Z"), now), false)
})

test("an old focus table gains the four columns without touching the rows", () => {
  const db = new DatabaseSync(":memory:")
  try {
    db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE dream_runs (id TEXT PRIMARY KEY, started_at TEXT, ended_at TEXT, from_seq INTEGER, to_seq INTEGER);
CREATE TABLE focus (id TEXT PRIMARY KEY, text TEXT, state TEXT, updated_at TEXT, source TEXT, seq INTEGER);
INSERT INTO focus(id, text, state, updated_at, source, seq) VALUES ('foc-old', '老焦点', 'doing', '2026-01-01T00:00:00.000Z', 'agent', 7);`)
    migrate(db)

    const columns = (db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>).map((row) =>
      String(row.name ?? ""),
    )
    for (const column of ["evidence", "accept", "why", "reason"]) assert.ok(columns.includes(column), column)

    const row = db
      .prepare("SELECT id, text, state, evidence, accept, why, reason FROM focus WHERE id = 'foc-old'")
      .get() as Record<string, unknown>
    assert.equal(row.state, "doing")
    assert.equal(row.text, "老焦点")
    for (const column of ["evidence", "accept", "why", "reason"]) assert.equal(row[column], null, column)

    assert.equal(schemaVersion(db), SCHEMA_VERSION)

    const legacy = getFocus(db, "foc-old") as FocusItem
    assert.equal(legacy.state, "doing")
    assert.deepEqual(legacy.evidence, [])
  } finally {
    db.close()
  }
})

test("evidence parsing survives garbage, non-strings and duplicates", () => {
  const db = fresh()
  try {
    const insert = db.prepare("INSERT INTO focus(id, text, state, updated_at, evidence) VALUES (?, ?, 'doing', ?, ?)")
    insert.run("foc-null", "空", "2026-01-01T00:00:00.000Z", null)
    insert.run("foc-empty", "空串", "2026-01-01T00:00:00.000Z", "")
    insert.run("foc-bad", "坏 JSON", "2026-01-01T00:00:00.000Z", "[not json")
    insert.run("foc-object", "不是数组", "2026-01-01T00:00:00.000Z", '{"a":1}')
    insert.run("foc-mixed", "混合", "2026-01-01T00:00:00.000Z", '["x", 1, "x", " y ", null]')
    insert.run("foc-dupes", "重复", "2026-01-01T00:00:00.000Z", '["a","a","a"]')

    assert.deepEqual((getFocus(db, "foc-null") as FocusItem).evidence, [])
    assert.deepEqual((getFocus(db, "foc-empty") as FocusItem).evidence, [])
    assert.deepEqual((getFocus(db, "foc-bad") as FocusItem).evidence, [])
    assert.deepEqual((getFocus(db, "foc-object") as FocusItem).evidence, [])
    assert.deepEqual((getFocus(db, "foc-mixed") as FocusItem).evidence, ["x", "y"])
    assert.deepEqual((getFocus(db, "foc-dupes") as FocusItem).evidence, ["a"])
  } finally {
    db.close()
  }
})

function focusRowCount(db: DatabaseSync): number {
  const row = db.prepare("SELECT count(*) AS n FROM focus").get() as { n: number | bigint }
  return typeof row.n === "bigint" ? Number(row.n) : row.n
}

test("the same text in another shape reuses the row instead of adding one", () => {
  const db = fresh()
  try {
    const created = writeFocus(db, { text: "Ship the Focus panel.", title: "Ship the Focus panel", state: "doing", evidence: ["tsc"] })
    assert.equal(created.outcome, "created", "the first shape has no twin to reuse")
    const first = created.item
    const reused = writeFocus(db, {
      text: "  ship   THE focus panel",
      state: "blocked",
      evidence: ["tsc", "npm test"],
      why: "等评审",
      system: true,
      systemReason: "lifecycle test reuses a twin",
    })
    assert.equal(reused.outcome, "reused-name", "the same words in another shape are the same row")
    assert.equal(reused.item.parent, undefined, "reusing a twin never invents a parent")
    const second = reused.item
    assert.equal(second.id, first.id)
    assert.equal(second.text, "ship   THE focus panel")
    assert.deepEqual(second.evidence, ["tsc", "npm test"])
    assert.equal(second.why, "等评审")

    const third = writeFocus(db, {
      text: "ＳＨＩＰ　ＴＨＥ　ＦＯＣＵＳ　ＰＡＮＥＬ。",
      state: "open",
      accept: "面板可见",
      system: true,
      systemReason: "lifecycle test reopens a twin",
    }).item
    assert.equal(third.id, first.id)
    assert.equal(third.state, "open")
    assert.equal(third.accept, "面板可见")
    assert.equal(third.why, "等评审")
    assert.deepEqual(third.evidence, ["tsc", "npm test"])
    assert.equal(focusRowCount(db), 1)
  } finally {
    db.close()
  }
})

test("a finished item is not reused when the same task is mentioned again", () => {
  const db = fresh()
  try {
    const done = upsertFocus(db, { text: "发布 0.1", state: "done", evidence: ["tag"] })
    const again = writeFocus(db, { text: "发布 0.1", title: "发布 0.1", state: "open", accept: "上线" })
    assert.equal(again.outcome, "created", "a settled row is never a twin, so the same words open a new one")
    assert.notEqual(again.item.id, done.id)
    assert.equal((getFocus(db, done.id) as FocusItem).state, "done")
    assert.equal(focusRowCount(db), 2)
  } finally {
    db.close()
  }
})

test("the prompt list leads with stale rows, oldest first, and never with finished ones", () => {
  const db = fresh()
  try {
    const now = new Date("2026-03-01T00:00:00.000Z")
    const insert = db.prepare(
      "INSERT INTO focus(id, text, state, updated_at, source) VALUES (?, ?, ?, ?, 'agent')",
    )
    insert.run("foc-finished", "已完成", "done", "2026-01-01T00:00:00.000Z")
    insert.run("foc-dropped", "已丢弃", "dropped", "2026-01-01T00:00:00.000Z")
    insert.run("foc-fresh-doing", "新 doing", "doing", "2026-02-28T00:00:00.000Z")
    insert.run("foc-fresh-open", "新 open", "open", "2026-02-27T00:00:00.000Z")
    insert.run("foc-stale-blocked", "陈旧 blocked", "blocked", "2026-02-20T00:00:00.000Z")
    insert.run("foc-stale-open-a", "陈旧 open a", "open", "2026-02-10T00:00:00.000Z")
    insert.run("foc-stale-open-b", "陈旧 open b", "open", "2026-02-15T00:00:00.000Z")

    const ids = listFocusForPrompt(db, { now }).map((item) => item.id)
    assert.deepEqual(ids, [
      "foc-stale-open-a",
      "foc-stale-open-b",
      "foc-stale-blocked",
      "foc-fresh-doing",
      "foc-fresh-open",
    ])
  } finally {
    db.close()
  }
})

test("the prompt list stops at twenty rows and keeps the oldest", () => {
  const db = fresh()
  try {
    for (let index = 0; index < 25; index += 1) {
      upsertFocus(db, {
        text: `任务 ${String(index).padStart(2, "0")}`,
        state: "doing",
        evidence: ["x"],
        now: new Date(Date.UTC(2026, 0, 1, 0, index)),
      })
    }
    const items = listFocusForPrompt(db)
    assert.equal(items.length, 20)
    assert.equal(items[0]?.text, "任务 00")
    assert.equal(items[19]?.text, "任务 19")
  } finally {
    db.close()
  }
})

test("formatFocusLine spells a row out for the prompt", () => {
  const now = new Date("2026-03-10T00:00:00.000Z")
  const plain: FocusItem = {
    id: "foc-abc",
    text: "写  README",
    state: "doing",
    updatedAt: "2026-03-07T00:00:00.000Z",
    evidence: ["a", "b"],
  }
  assert.equal(formatFocusLine(plain, now), "- [doing] foc-abc 写 README（2-3d, evidence: a, b）")

  const stale: FocusItem = {
    id: "foc-abc",
    text: "收尾",
    state: "open",
    updatedAt: "2026-03-05T00:00:00.000Z",
    evidence: [],
  }
  assert.equal(formatFocusLine(stale, now), "- [stale 4-7d] open foc-abc 收尾（4-7d, no evidence）")

  const clipped: FocusItem = {
    id: "foc-long",
    text: "长证据",
    state: "blocked",
    updatedAt: "2026-03-10T00:00:00.000Z",
    evidence: ["z".repeat(41)],
  }
  assert.equal(formatFocusLine(clipped, now), `- [blocked] foc-long 长证据（0-1d, evidence: ${"z".repeat(40)}…）`)
})

test("the heartbeat names every stale focus row and drops the section when nothing is stale", () => {
  const now = new Date("2026-03-10T00:00:00.000Z")
  const stale: FocusItem = {
    id: "foc-abc",
    text: "陈旧任务",
    state: "open",
    updatedAt: "2026-03-05T00:00:00.000Z",
    evidence: [],
  }
  const focus = ["- [open] foc-new 新任务（0-1d, no evidence）"]
  const quiet = heartbeatText({ idleMs: 90 * 60_000, openFocus: 1, focus, openProposals: [] })
  assert.equal(quiet.includes(STALE_FOCUS_INSTRUCTION), false, quiet)
  assert.equal(quiet.includes("stale"), false, quiet)

  const loud = heartbeatText({
    idleMs: 90 * 60_000,
    openFocus: 1,
    focus,
    staleFocus: [formatFocusLine(stale, now)],
    openProposals: [],
  })
  const lines = loud.split("\n")
  assert.ok(lines.includes(STALE_FOCUS_INSTRUCTION), loud)
  const at = lines.findIndex((line) => line.startsWith("- [stale 4-7d] open foc-abc"))
  assert.ok(at > 0, loud)
  assert.equal(lines[at], "- [stale 4-7d] open foc-abc 陈旧任务（4-7d, no evidence）")
  assert.equal(lines[at + 1], "  继续（说明下一步）/ 合并到哪一条 / dropped（必须给 reason）")
})

const STAGED = [
  { id: "read", title: "读现状" },
  { id: "collect", title: "收集证据" },
  { id: "fix", title: "改代码" },
]

function staged(db: DatabaseSync): FocusItem {
  return create(db, { text: "分阶段推进", accept: "测试全绿", plan: STAGED, stage: "read" })
}

test("a stage has to name a stage the plan carries, and a focus without a plan has no stages", () => {
  const db = fresh()
  try {
    const plain = create(db, { text: "没有计划", accept: "测试全绿" })
    const noPlan = refusal(db, { id: plain.id, stage: "collect" })
    assert.equal(noPlan.code, "missing-field")
    assert.match(noPlan.message, /stage "collect" needs a plan: this focus has no plan stages/)
    const item = staged(db)
    const missing = refusal(db, { id: item.id, stage: "deploy" })
    assert.equal(missing.code, "missing-field")
    assert.match(missing.message, /stage "deploy" is not one of the plan stages \(read, collect, fix\)/)
    const moved = create(db, { id: item.id, stage: "collect" })
    assert.equal(moved.stage, "collect", "a stage the plan carries is accepted")
    assert.deepEqual(moved.plan?.map((entry) => entry.id), ["read", "collect", "fix"])
  } finally {
    db.close()
  }
})

test("a replaced plan lands the work on its first stage when the old stage is gone", () => {
  const db = fresh()
  try {
    const item = staged(db)
    const moved = writeFocus(db, {
      id: item.id,
      plan: [
        { id: "collect", title: "收集证据" },
        { id: "fix", title: "改代码" },
      ],
    }).item
    assert.deepEqual(moved.plan?.map((entry) => entry.id), ["collect", "fix"], "the new plan replaces the old one")
    assert.equal(moved.stage, "collect", "the stage the work continues in is the new plan's first one, without a second call")
    const named = writeFocus(db, { id: item.id, stage: "fix" }).item
    assert.equal(named.stage, "fix", "the call may still name the stage the work continues in")
  } finally {
    db.close()
  }
})

test("clear_plan drops the plan, its stage and the checkpoint in one move", () => {
  const db = fresh()
  try {
    const item = create(db, { text: "分阶段推进", accept: "测试全绿", plan: STAGED, stage: "collect", checkpoint: "下一步跑测试" })
    assert.equal(item.checkpoint, "下一步跑测试")
    const cleared = writeFocus(db, { id: item.id, clearPlan: true }).item
    assert.equal(cleared.plan, undefined, "the plan is gone")
    assert.equal(cleared.stage, undefined, "the stage goes with the plan")
    assert.equal(cleared.checkpoint, undefined, "the checkpoint goes with the plan")
  } finally {
    db.close()
  }
})

test("the plan, its ids, its titles and the checkpoint are bounded, and a bound is never a silent cut", () => {
  const db = fresh()
  try {
    const nine = Array.from({ length: 9 }, (_, index) => ({ id: `s${index}`, title: `第 ${index} 步` }))
    assert.match(refusal(db, { text: "九步", accept: "全绿", plan: nine }).message, /plan has 9 stages: at most 8/)
    assert.match(
      refusal(db, { text: "大写 id", accept: "全绿", plan: [{ id: "Step_1", title: "读" }] }).message,
      /plan stage id "Step_1" must match \[a-z0-9-\]\{1,24\}/,
    )
    assert.match(
      refusal(db, { text: "标题超长", accept: "全绿", plan: [{ id: "read", title: "读".repeat(41) }] }).message,
      /plan stage "read" has a 41-character title: at most 40/,
    )
    assert.match(
      refusal(db, { text: "同名阶段", accept: "全绿", plan: [{ id: "read", title: "读现状" }, { id: "read", title: "再读" }] })
        .message,
      /plan repeats the stage id "read"/,
    )
    const item = staged(db)
    assert.match(
      refusal(db, { id: item.id, checkpoint: "断".repeat(201) }).message,
      /checkpoint is 201 characters: at most 200/,
    )
  } finally {
    db.close()
  }
})

test("a done focus keeps the plan it finished with", () => {
  const db = fresh()
  try {
    const item = staged(db)
    const done = completeFocus(db, item.id)
    assert.equal(done?.state, "done")
    const locked = refusal(db, { id: item.id, stage: "collect" })
    assert.equal(locked.code, "illegal-transition")
    assert.match(locked.message, /is done: its plan and stage no longer change/)
    assert.match(refusal(db, { id: item.id, plan: [{ id: "again", title: "重来" }] }).message, /is done/)
    assert.equal(getFocus(db, item.id)?.stage, "read", "the refused calls left the row alone")
  } finally {
    db.close()
  }
})

test("a stage that moves appends one focus_stage event, and a stage that repeats appends none", () => {
  const db = fresh()
  try {
    const item = staged(db)
    assert.deepEqual(listFocusStageEvents(db, item.id), [], "opening the row is not a stage move")
    writeFocus(db, { id: item.id, stage: "collect", checkpoint: "下一步跑测试" })
    const events = listFocusStageEvents(db, item.id)
    assert.equal(events.length, 1)
    assert.equal(events[0]?.focusId, item.id)
    assert.equal(events[0]?.from, "read")
    assert.equal(events[0]?.to, "collect")
    assert.equal(events[0]?.index, 2)
    assert.equal(events[0]?.total, 3)
    writeFocus(db, { id: item.id, stage: "collect", checkpoint: "还是下一步跑测试" })
    assert.equal(listFocusStageEvents(db, item.id).length, 1, "a stage that did not move writes nothing")
    writeFocus(db, { id: item.id, stage: "fix" })
    assert.deepEqual(
      listFocusStageEvents(db, item.id).map((event) => [event.from, event.to, event.index]),
      [
        ["collect", "fix", 3],
        ["read", "collect", 2],
      ],
      "the journal is append only, newest first",
    )
  } finally {
    db.close()
  }
})

test("two stage moves in the same millisecond come back newest first, whatever their ids sort like", () => {
  const db = fresh()
  try {
    const item = staged(db)
    const now = new Date("2026-12-10T01:30:43.000Z")
    writeFocus(db, { id: item.id, stage: "collect", now })
    writeFocus(db, { id: item.id, stage: "fix", now })
    const rows = db
      .prepare("SELECT rowid AS rid, to_stage FROM focus_events WHERE focus_id = ? ORDER BY rowid ASC")
      .all(item.id) as Array<Record<string, unknown>>
    assert.deepEqual(
      rows.map((row) => row.to_stage),
      ["collect", "fix"],
      "both moves share one millisecond, so insertion order is the only truth",
    )
    db.prepare("UPDATE focus_events SET id = ? WHERE rowid = ?").run("fev-tie-z", Number(rows[0]?.rid))
    db.prepare("UPDATE focus_events SET id = ? WHERE rowid = ?").run("fev-tie-a", Number(rows[1]?.rid))
    assert.deepEqual(
      listFocusStageEvents(db, item.id).map((event) => [event.to, event.at]),
      [
        ["fix", "2026-12-10T01:30:43.000Z"],
        ["collect", "2026-12-10T01:30:43.000Z"],
      ],
      "the newer write stays first even though its id sorts lower",
    )
  } finally {
    db.close()
  }
})

test("a resume event lives in the journal without ever looking like a stage move", () => {
  const db = fresh()
  try {
    const item = staged(db)
    assert.equal(appendFocusResumeEvent(db, { focusId: item.id, now: new Date("2026-11-23T10:00:00.000Z") }), true)
    assert.deepEqual(listFocusStageEvents(db, item.id), [], "a resume is not a stage move")
    assert.deepEqual(
      listFocusResumeEvents(db, item.id).map((event) => [event.focusId, event.at]),
      [[item.id, "2026-11-23T10:00:00.000Z"]],
    )
    assert.equal(countFocusResumes(db, item.id), 1)
    assert.equal(lastFocusResumeAt(db, item.id), Date.parse("2026-11-23T10:00:00.000Z"))
    assert.equal(countFocusResumes(db, item.id, Date.parse("2026-11-23T10:00:00.001Z")), 0, "the window is a floor")
    writeFocus(db, { id: item.id, stage: "collect" })
    assert.equal(listFocusStageEvents(db, item.id).length, 1, "the two journals do not crowd each other out")
  } finally {
    db.close()
  }
})

test("an older focus_events table picks up the type column instead of losing resume rows", () => {
  const db = fresh()
  try {
    db.exec(
      "CREATE TABLE focus_events (id TEXT PRIMARY KEY, at TEXT NOT NULL, focus_id TEXT NOT NULL, " +
        "from_stage TEXT, to_stage TEXT, stage_index INTEGER, stage_total INTEGER)",
    )
    db.prepare("INSERT INTO focus_events(id, at, focus_id, from_stage, to_stage, stage_index, stage_total) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "fev-old",
      "2026-11-22T10:00:00.000Z",
      "foc-old",
      "read",
      "collect",
      2,
      3,
    )
    ensureFocusEventsTable(db)
    const columns = (db.prepare("PRAGMA table_info(focus_events)").all() as unknown[]).map(
      (raw) => (raw as Record<string, unknown>).name,
    )
    assert.ok(columns.includes("type"), JSON.stringify(columns))
    assert.equal(appendFocusResumeEvent(db, { focusId: "foc-old", now: new Date("2026-11-23T10:00:00.000Z") }), true)
    assert.equal(countFocusResumes(db, "foc-old"), 1)
    assert.deepEqual(
      listFocusStageEvents(db, "foc-old").map((event) => [event.from, event.to, event.index]),
      [["read", "collect", 2]],
      "the stage written before the upgrade is still a stage",
    )
  } finally {
    db.close()
  }
})

const TOOL_CONTEXT = { cwd: "/w", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }

const DOING_HANDOFFS: { state: string; extra: Record<string, unknown> }[] = [
  { state: "blocked", extra: { blocked_by: [{ kind: "user", note: "等拍板" }] } },
  { state: "review", extra: {} },
  { state: "open", extra: {} },
]

function doingFocus(db: DatabaseSync, label: string): string {
  return create(db, { text: `分阶段推进 ${label}`, accept: "测试全绿", state: "doing", evidence: ["开工"] }).id
}

test("a plan with no stage opens the work on its first stage and the prompt line says so", () => {
  const db = fresh()
  try {
    const item = create(db, { text: "分阶段推进", accept: "测试全绿", plan: STAGED })
    assert.equal(item.stage, "read", "the first stage is where the work opens")
    assert.match(formatFocusLine(item, new Date(item.updatedAt)), / stage=1\/3 读现状/u)
    assert.match(focusSetReply(item, "created"), / stage=1\/3 读现状/u, "the write reply names the stage it opened on")
    const moved = writeFocus(db, { id: item.id, stage: "fix" }).item
    assert.equal(moved.stage, "fix", "a stage the plan carries still moves by name")
    const rewritten = writeFocus(db, {
      id: item.id,
      plan: [
        { id: "ship", title: "发版" },
        { id: "fix", title: "改代码" },
      ],
    }).item
    assert.equal(rewritten.stage, "fix", "a stage the new plan still carries stays where it was")
  } finally {
    db.close()
  }
})

test("focus_set refuses a doing item handed off without a checkpoint", async () => {
  const db = fresh()
  try {
    const tool = createFocusSetTool({ db })
    for (const handoff of DOING_HANDOFFS) {
      const id = doingFocus(db, `hand off to ${handoff.state}`)
      const refused = await tool.execute({ id, state: handoff.state, ...handoff.extra }, TOOL_CONTEXT)
      assert.match(
        String(refused.output),
        /leaving doing needs a checkpoint: say what is done and what comes next/u,
        `doing to ${handoff.state} without a checkpoint`,
      )
      assert.equal(getFocus(db, id)?.state, "doing", `the refused ${handoff.state} left the row in doing`)
      const landed = await tool.execute(
        { id, state: handoff.state, checkpoint: "改完校验，下一步补测试", ...handoff.extra },
        TOOL_CONTEXT,
      )
      assert.doesNotMatch(String(landed.output), /leaving doing needs a checkpoint/u)
      assert.equal(getFocus(db, id)?.state, handoff.state, `doing to ${handoff.state} with a checkpoint lands`)
      assert.equal(getFocus(db, id)?.checkpoint, "改完校验，下一步补测试")
    }
  } finally {
    db.close()
  }
})

test("leaving doing for done or dropped never asks for a checkpoint", async () => {
  const db = fresh()
  try {
    const tool = createFocusSetTool({ db })
    const finished = doingFocus(db, "收尾")
    assert.equal(completeFocus(db, finished)?.state, "done", "a done row keeps its short exit")
    assert.equal(getFocus(db, finished)?.checkpoint, undefined, "nothing was asked for and nothing was written")
    const droppedId = doingFocus(db, "放弃")
    const dropped = await tool.execute({ id: droppedId, state: "dropped", reason: "不做了" }, TOOL_CONTEXT)
    assert.doesNotMatch(String(dropped.output), /leaving doing needs a checkpoint/u)
    assert.equal(getFocus(db, droppedId)?.state, "dropped")
  } finally {
    db.close()
  }
})

test("the checkpoint rule starts at doing: an open item still reaches blocked without one", async () => {
  const db = fresh()
  try {
    const opened = create(db, { text: "等人拍板", accept: "拍板了就改" })
    const landed = await createFocusSetTool({ db }).execute(
      { id: opened.id, state: "blocked", blocked_by: [{ kind: "user", note: "等确认" }] },
      TOOL_CONTEXT,
    )
    assert.doesNotMatch(String(landed.output), /leaving doing needs a checkpoint/u)
    assert.equal(getFocus(db, opened.id)?.state, "blocked")
  } finally {
    db.close()
  }
})

test("the panel and HTTP write stays unguarded: a doing row reaches blocked without a checkpoint", () => {
  const db = fresh()
  try {
    const id = doingFocus(db, "人拖卡片")
    const written = writeFocus(db, { id, state: "blocked", blockedBy: [{ kind: "user", note: "等拍板" }] })
    assert.equal(written.item.state, "blocked", "a human dragging the card is not a hand-off that loses context")
    assert.equal(written.item.checkpoint, undefined)
  } finally {
    db.close()
  }
})

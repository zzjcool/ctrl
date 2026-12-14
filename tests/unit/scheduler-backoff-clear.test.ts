import assert from "node:assert/strict"
import { test } from "node:test"
import { schedulerFailureKey } from "../../src/kernel/schedule/keys.ts"
import { openMemoryDb, readMeta, writeMeta } from "../../src/memory/db.ts"
import { listSchedulableFocus, writeFocus } from "../../src/memory/focus.ts"
import { FOCUS_NOTICE_META_PREFIX } from "../../src/server/focus-notice.ts"
import type { AppContext } from "../../src/server/route-shared.ts"
import { createScheduler } from "../../src/server/scheduler.ts"
import { clearSchedulerBackoff, notifyFocusMutation } from "../../src/server/scheduler-hook.ts"

test("clearing scheduler backoff removes schedfail and notice dedupe keys so the focus dispatches again", () => {
  const db = openMemoryDb(":memory:")
  try {
    const created = writeFocus(db, {
      title: "清理云巢环境",
      text: "清理云巢环境并验证",
      dispatchKind: "delegate",
      accept: "验证完成",
    })
    const focusId = created.item.id
    const day = "2026-12-14"
    const failKey = schedulerFailureKey(focusId, day)
    const noticeKey = `${FOCUS_NOTICE_META_PREFIX}${focusId}`
    const keyedNotice = `${FOCUS_NOTICE_META_PREFIX}${focusId}\u0000blocked_user\u0000${day}`
    writeMeta(db, failKey, "2")
    writeMeta(db, noticeKey, "2026-12-14T09:36:49.310Z")
    writeMeta(db, keyedNotice, "2026-12-14T09:36:49.310Z")

    const dispatched: string[] = []
    let notified = 0
    const scheduler = createScheduler(
      {
        now: () => Date.parse("2026-12-14T09:40:00Z"),
        listFocus: () => listSchedulableFocus(db),
        resolveRef: (ref) => ({ kind: ref.kind, id: ref.kind === "signal" ? ref.name : (ref.id ?? ""), met: false, detail: "pending" }),
        budget: () => ({ paused: false, reason: null, todayTokens: 0, todayBillableTokens: 0, budget: 0 }),
        log: () => undefined,
        readAttempts: () => 0,
        writeAttempts: () => undefined,
        markExhausted: () => undefined,
        slots: () => ({ running: 0, max: 4 }),
        readFailures: (id, today) => Number.parseInt(readMeta(db, schedulerFailureKey(id, today)) ?? "0", 10) || 0,
        writeFailures: (id, today, n) => writeMeta(db, schedulerFailureKey(id, today), String(n)),
        dispatch: (id) => {
          dispatched.push(id)
          return `job-${dispatched.length}`
        },
      },
      { debounceMs: 0, cooldownMs: 0, pumpBackoff: 2, tickMs: 0 },
    )

    assert.equal(scheduler.tick(), false)
    assert.equal(scheduler.activity().pump.lastReason, "backed-off")
    assert.deepEqual(dispatched, [])

    const ctx = {
      memory: { handle: () => db },
      scheduler: {
        notify: () => {
          notified += 1
        },
      },
    } as unknown as AppContext

    notifyFocusMutation(ctx, focusId)

    assert.equal(notified, 1)
    assert.equal(readMeta(db, failKey), undefined)
    assert.equal(readMeta(db, noticeKey), undefined)
    assert.equal(readMeta(db, keyedNotice), undefined)

    assert.equal(scheduler.tick(), true)
    assert.deepEqual(dispatched, [focusId])
  } finally {
    db.close()
  }
})

test("clearSchedulerBackoff leaves unrelated focus failures untouched", () => {
  const db = openMemoryDb(":memory:")
  try {
    const keepKey = schedulerFailureKey("foc-other", "2026-12-14")
    const dropKey = schedulerFailureKey("foc-fixed", "2026-12-14")
    writeMeta(db, keepKey, "2")
    writeMeta(db, dropKey, "2")
    const ctx = { memory: { handle: () => db } } as unknown as AppContext

    clearSchedulerBackoff(ctx, "foc-fixed")
    clearSchedulerBackoff(ctx, undefined)
    clearSchedulerBackoff(ctx, "")

    assert.equal(readMeta(db, dropKey), undefined)
    assert.equal(readMeta(db, keepKey), "2")
  } finally {
    db.close()
  }
})

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { NO_DEPLOY_CHECK, type FocusCheck } from "../../src/kernel/focus/checks.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getFocus, listFocus, upsertFocusStrict } from "../../src/memory/focus.ts"
import { verifyFocusReview, verifyReviewFocuses } from "../../src/server/focus-verify.ts"
import { createScheduler, type SchedulerDeps } from "../../src/server/scheduler.ts"
import type { CommandResult } from "../../src/selfedit/git.ts"
import type { FocusItem } from "../../src/kernel/focus/types.ts"
import { rmTreeSync } from "../support/scratch.ts"

function result(ok: boolean, code: number, stdout = "", stderr = ""): CommandResult {
  return { ok, code, signal: null, stdout, stderr, timedOut: false }
}

function deploying(extra: Partial<FocusCheck> = {}): FocusCheck {
  return { kind: "deploy", url: "http://127.0.0.1:7333/app.js", expect: "timeline", ...extra }
}

function answering(body: string, status = 200): typeof fetch {
  return (async () => new Response(body, { status })) as unknown as typeof fetch
}

function reviewWith(db: ReturnType<typeof openMemoryDb>, checks: FocusCheck[], extra: Record<string, unknown> = {}): FocusItem {
  return upsertFocusStrict(db, {
    text: "等校验的一条",
    title: "等校验的一条",
    state: "review",
    checks,
    blockedBy: [{ kind: "user", note: "等人工复核" }],
    ...extra,
  })
}

test("a review focus whose checks all pass lands done and proves the deploy", async () => {
  const db = openMemoryDb(":memory:")
  const home = mkdtempSync(join(tmpdir(), "focus-verify-"))
  try {
    const item = reviewWith(db, [
      { kind: "command", run: "npm test" },
      deploying({ sha: "abc1234", path: "dist" }),
    ])
    mkdirSync(join(home, "dist"), { recursive: true })
    writeFileSync(join(home, "dist", "build-stamp.json"), JSON.stringify({ sha: "abc1234def" }), "utf8")
    const logs: string[] = []
    const outcome = await verifyFocusReview(db, getFocus(db, item.id) as FocusItem, {
      cwd: home,
      run: async () => result(true, 0, "all tests pass"),
      fetchImpl: answering("timeline ok"),
      log: (line) => logs.push(line),
    })
    assert.equal(outcome.state, "done", `the checks decide, not a human: ${outcome.detail}`)
    const settled = getFocus(db, item.id) as FocusItem
    assert.equal(settled.state, "done", "all checks passing lands done")
    assert.deepEqual(settled.blockedBy, undefined, "the human note the ticket carried is dropped")
    assert.ok(
      (settled.evidence ?? []).some((entry) => typeof entry === "string" && entry.startsWith("deploy:")),
      "the deploy proof is recorded as deploy: evidence",
    )
    assert.ok(
      (settled.evidence ?? []).some((entry) => typeof entry === "string" && entry.startsWith("check:command:ok")),
      "every check leaves a line",
    )
  } finally {
    db.close()
    rmTreeSync(home)
  }
})

test("a failing check parks the review and names the check that failed", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const item = reviewWith(db, [{ kind: "command", run: "npm test" }, deploying()])
    const outcome = await verifyFocusReview(db, getFocus(db, item.id) as FocusItem, {
      cwd: "/w",
      run: async () => result(false, 1, "", "2 failing"),
      fetchImpl: answering("timeline ok"),
    })
    assert.equal(outcome.state, "blocked", "one red check is not a done")
    assert.deepEqual(outcome.failed, ["command: npm test"], "the failing check is named")
    const settled = getFocus(db, item.id) as FocusItem
    assert.equal(settled.state, "blocked", "it parks on the human instead of waiting untouched")
    assert.match(String(settled.why), /^验收未通过：command: npm test → exit=1/u, String(settled.why))
    assert.equal(settled.accept, undefined)
    assert.equal(settled.checks?.length, 2, "the checks are kept so the next pass can rerun them")
  } finally {
    db.close()
  }
})

test("checks that pass without a deploy proof never land done", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const item = reviewWith(db, [{ kind: "command", run: "npm test" }])
    const outcome = await verifyFocusReview(db, getFocus(db, item.id) as FocusItem, {
      cwd: "/w",
      run: async () => result(true, 0),
    })
    assert.equal(outcome.state, "blocked", "a green command alone is not a landing")
    assert.equal(getFocus(db, item.id)?.why, NO_DEPLOY_CHECK)
    assert.equal(getFocus(db, item.id)?.state, "blocked")
  } finally {
    db.close()
  }
})

test("a deploy check whose live URL does not answer fails the landing", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const item = reviewWith(db, [deploying()])
    const outcome = await verifyFocusReview(db, getFocus(db, item.id) as FocusItem, {
      cwd: "/w",
      fetchImpl: answering("something else", 200),
    })
    assert.equal(outcome.state, "blocked", "a 200 without the new content is not a proof")
    assert.match(String(getFocus(db, item.id)?.why), /HTTP 200 没命中/u)
  } finally {
    db.close()
  }
})

test("the sweep only verifies reviews that declare checks, and leaves a prose review alone", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const checked = reviewWith(db, [deploying()])
    const prose = upsertFocusStrict(db, { text: "散文验收", title: "散文验收", state: "review", accept: "人工看一眼" })
    const doing = upsertFocusStrict(db, {
      text: "在做的",
      title: "在做的",
      state: "doing",
      evidence: ["开工"],
      checks: [deploying()],
    })
    const results = await verifyReviewFocuses(db, { cwd: "/w", fetchImpl: answering("timeline") })
    assert.deepEqual(results.map((entry) => entry.id), [checked.id], "only the checked review is swept")
    assert.equal(getFocus(db, prose.id)?.state, "review", "a prose review still waits for its worker")
    assert.equal(getFocus(db, doing.id)?.state, "doing", "a doing item is never verified")
    assert.equal(listFocus(db, { limit: "all", states: ["review"] }).length, 1, "the prose review stays in review")
  } finally {
    db.close()
  }
})

function bench(items: FocusItem[]): { deps: SchedulerDeps; dispatches: string[]; verified: () => number } {
  const dispatches: string[] = []
  let verifies = 0
  const attempts = new Map<string, number>()
  const deps: SchedulerDeps = {
    now: () => Date.parse("2026-12-13T02:00:00.000Z"),
    listFocus: () => items,
    resolveRef: (ref) => ({ kind: ref.kind, id: String("id" in ref ? ref.id ?? "" : "note" in ref ? ref.note : "name" in ref ? ref.name : ""), met: true, detail: "met" }),
    budget: () => ({ paused: false, reason: null, todayTokens: 0, todayBillableTokens: 0, budget: 0 }),
    dispatch: (focusId) => {
      dispatches.push(focusId)
      return `job-${dispatches.length}`
    },
    slots: () => ({ running: 0, max: 2 }),
    jobAlive: () => false,
    noteAttention: () => {},
    clearAttention: () => {},
    verifyReviews: () => {
      verifies += 1
    },
    log: () => {},
    readAttempts: (id, day) => attempts.get(`${id}:${day}`) ?? 0,
    writeAttempts: (id, day, n) => {
      attempts.set(`${id}:${day}`, n)
    },
    markExhausted: () => {},
  }
  return { deps, dispatches, verified: () => verifies }
}

function item(id: string, extra: Partial<FocusItem> = {}): FocusItem {
  return {
    id,
    text: `${id} 的正文`,
    title: `${id} 的标题`,
    state: "review",
    updatedAt: "2026-12-13T00:00:00.000Z",
    ...extra,
  }
}

test("a review that declares checks is not handed to a worker before the verifier runs", () => {
  const checked = item("foc-checked", { checks: [deploying()] })
  const prose = item("foc-prose", { accept: "人工看" })
  const h = bench([checked, prose])
  const scheduler = createScheduler(h.deps, { debounceMs: 0, tickMs: 0 })
  assert.equal(scheduler.tick(), true)
  assert.deepEqual(h.dispatches, ["foc-prose"], "only the prose review goes out to a worker")
  assert.equal(h.verified(), 1, "the verifier ran on the tick before the pump")
  assert.equal(scheduler.activity().pump.lastReason, null, "a worker did start")
})

test("checks are verified on every tick, and a pending verification keeps the pump quiet", () => {
  const h = bench([item("foc-checked", { checks: [deploying()] })])
  const scheduler = createScheduler(h.deps, { debounceMs: 0, tickMs: 0 })
  assert.equal(scheduler.tick(), false)
  assert.deepEqual(h.dispatches, [], "the checked review never reaches the pump")
  assert.equal(h.verified(), 1)
  assert.equal(scheduler.activity().pump.lastReason, "no-ready")
})

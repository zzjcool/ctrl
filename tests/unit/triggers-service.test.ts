import assert from "node:assert/strict"
import { test } from "node:test"
import type { FocusOpenInput } from "../../src/focus/service-helpers.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createActorFocus, updateActorFocusState } from "../../src/memory/focus-actor-ledger.ts"
import type { ActorFocusRecord } from "../../src/memory/focus-actor-ledger.ts"
import {
  insertTriggerRunRow,
  readTriggerRow,
  readTriggerRunRow,
  updateTriggerRow,
} from "../../src/memory/store-triggers.ts"
import { insertUsageRow } from "../../src/memory/store-usage.ts"
import { TriggerError } from "../../src/triggers/model.ts"
import {
  TRIGGER_GRACE_DEFAULT_MS,
  TRIGGER_MISSED_TOLERANCE_MS,
  createTriggerService,
} from "../../src/triggers/service.ts"
import type { TriggerNotice, TriggerServiceDeps } from "../../src/triggers/service-types.ts"

const BASE = Date.parse("2026-03-02T09:00:00.000Z")

const HOUR = 3_600_000

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

function template(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "Daily check",
    goal: "Check open items and report",
    stages: ["check", "report"],
    checks: [],
    deployRequired: false,
    ...overrides,
  }
}

function triggerInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "daily",
    kind: "every",
    expr: "every 1h",
    timezone: "UTC",
    template: template(),
    ...overrides,
  }
}

function triggerError(status: number, pattern?: RegExp): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof TriggerError)
    assert.equal(error.status, status)
    if (pattern !== undefined) assert.match(error.message, pattern)
    return true
  }
}

type OpenFocusFn = (
  db: ReturnType<typeof openMemoryDb>,
  input: FocusOpenInput,
  nowMs: number,
) => Promise<ActorFocusRecord>

interface HarnessOptions {
  now?: number
  paused?: boolean
  globalTimeZone?: string
  openFocus?: OpenFocusFn
}

function makeHarness(options: HarnessOptions = {}) {
  const db = openMemoryDb(":memory:")
  let nowMs = options.now ?? BASE
  let paused = options.paused ?? false
  let focusCount = 0
  const notices: TriggerNotice[] = []
  const opened: FocusOpenInput[] = []
  const customOpenFocus = options.openFocus
  const openFocus = async (input: FocusOpenInput): Promise<ActorFocusRecord> => {
    opened.push(input)
    if (customOpenFocus !== undefined) return await customOpenFocus(db, input, nowMs)
    focusCount += 1
    return createActorFocus(db, {
      id: `foc-${focusCount}`,
      title: input.title,
      goal: input.goal,
      stages: input.stages,
      checks: input.checks,
      deployRequired: input.deployRequired,
      cwd: input.cwd ?? "/workspace",
      sessionDir: `/tmp/focus/${focusCount}`,
      ...(input.repo === undefined ? {} : { repo: input.repo }),
      ...(input.tokenBudget === undefined ? {} : { tokenBudget: input.tokenBudget }),
      ...(input.maxSteps === undefined ? {} : { maxSteps: input.maxSteps }),
      ...(input.triggerId === undefined ? {} : { triggerId: input.triggerId }),
      ...(input.triggerName === undefined ? {} : { triggerName: input.triggerName }),
      ...(input.key === undefined ? {} : { key: input.key }),
      now: iso(nowMs),
    })
  }
  const deps: TriggerServiceDeps = {
    db,
    ctrlRoot: "/tmp",
    openFocus,
    notify: (notice) => {
      notices.push(notice)
    },
    getGlobalTimeZone: () => options.globalTimeZone ?? "UTC",
    isPaused: () => paused,
    onChange: () => {},
    now: () => new Date(nowMs),
    log: () => {},
  }
  const service = createTriggerService(deps)
  return {
    db,
    service,
    notices,
    opened,
    setPaused(value: boolean): void {
      paused = value
    },
    clock: {
      now: () => nowMs,
      set(ms: number): void {
        nowMs = ms
      },
      advance(ms: number): void {
        nowMs += ms
      },
    },
    close(): void {
      db.close()
    },
  }
}

test("createTrigger and preview reject invalid input with 400", async () => {
  const h = makeHarness()
  try {
    for (const body of [null, [], "bad"]) {
      await assert.rejects(h.service.createTrigger(body, "human"), triggerError(400))
    }
    const base = triggerInput()
    const cases: Array<Record<string, unknown>> = [
      { ...base, name: "" },
      { ...base, name: "x".repeat(121) },
      { ...base, kind: "weird" },
      { ...base, expr: "" },
      { ...base, kind: "cron", expr: "* * *" },
      { ...base, timezone: "Mars/Phobos" },
      { ...base, timezone: 42 },
      { ...base, overlap: "queue" },
      { ...base, catch_up: "always" },
      { ...base, catch_up: "once_within", grace_ms: 500 },
      { ...base, catch_up: "once_within", grace_ms: 8 * 86_400_000 },
      { ...base, max_runs_per_day: 0 },
      { ...base, max_runs_per_day: 10_001 },
      { ...base, notify_failures: "yes" },
      { ...base, enabled: "maybe" },
      { ...base, template: null },
      { ...base, template: template({ title: "" }) },
      { ...base, template: template({ stages: ["only"] }) },
      { ...base, template: template({ role: "missing-role" }) },
      { ...base, template: template({ token_budget: -1 }) },
    ]
    for (const body of cases) {
      await assert.rejects(h.service.createTrigger(body, "human"), triggerError(400))
    }
    assert.equal(h.service.listTriggers().length, 0)
    assert.equal(h.opened.length, 0)
    assert.throws(() => h.service.preview(null), triggerError(400))
    assert.throws(() => h.service.preview({ kind: "every", expr: "every 0m" }), triggerError(400))
    assert.throws(
      () => h.service.preview({ kind: "cron", expr: "0 9 * * *", timezone: "Bad/Zone" }),
      triggerError(400),
    )
  } finally {
    h.close()
  }
})

test("trigger CRUD lists sorted views and reports missing ids with 404", async () => {
  const h = makeHarness()
  try {
    const later = await h.service.createTrigger(
      triggerInput({ name: "later", expr: "every 2h" }),
      "human",
    )
    assert.match(later.id, /^trg-/)
    assert.equal(later.createdBy, "human")
    assert.equal(later.enabled, true)
    assert.equal(later.timezone, "UTC")
    assert.equal(later.timezoneInherited, false)
    assert.equal(later.nextRunAt, iso(BASE + 2 * HOUR))
    assert.equal(later.updatedAt, iso(BASE))
    assert.equal(later.createdAt, iso(BASE))
    const sooner = await h.service.createTrigger(
      triggerInput({ name: "sooner", expr: "every 30m" }),
      "bot",
    )
    assert.deepEqual(
      h.service.listTriggers().map((item) => item.id),
      [sooner.id, later.id],
    )
    const got = h.service.getTrigger(later.id)
    assert.equal(got.item.id, later.id)
    assert.deepEqual(got.runs, [])
    assert.deepEqual(h.service.listRuns(later.id), [])
    const updated = await h.service.updateTrigger(later.id, {
      name: "renamed",
      template: template({ title: "Renamed" }),
    })
    assert.equal(updated.name, "renamed")
    assert.equal(updated.template.title, "Renamed")
    assert.equal(updated.nextRunAt, later.nextRunAt)
    await h.service.deleteTrigger(later.id)
    assert.deepEqual(
      h.service.listTriggers().map((item) => item.id),
      [sooner.id],
    )
    assert.throws(() => h.service.getTrigger(later.id), triggerError(404))
    assert.throws(() => h.service.listRuns(later.id), triggerError(404))
    await assert.rejects(h.service.updateTrigger(later.id, { name: "x" }), triggerError(404))
    await assert.rejects(h.service.pauseTrigger(later.id), triggerError(404))
    await assert.rejects(h.service.resumeTrigger(later.id), triggerError(404))
    await assert.rejects(h.service.runNow(later.id), triggerError(404))
    await assert.rejects(h.service.deleteTrigger(later.id), triggerError(404))
  } finally {
    h.close()
  }
})

test("createTrigger computes next runs for cron, every and once schedules", async () => {
  const h = makeHarness()
  try {
    const cron = await h.service.createTrigger(
      triggerInput({ name: "cron", kind: "cron", expr: "0 9 * * *" }),
      "human",
    )
    assert.equal(cron.kind, "cron")
    assert.equal(cron.expr, "0 9 * * *")
    assert.equal(cron.nextRunAt, "2026-03-03T09:00:00.000Z")
    const cronSoon = await h.service.createTrigger(
      triggerInput({ name: "cron2", kind: "cron", expr: " 30 9 * * * " }),
      "human",
    )
    assert.equal(cronSoon.expr, "30 9 * * *")
    assert.equal(cronSoon.nextRunAt, "2026-03-02T09:30:00.000Z")
    const every = await h.service.createTrigger(
      triggerInput({ name: "every", kind: "every", expr: "every 15m" }),
      "human",
    )
    assert.equal(every.expr, "every 15m")
    assert.equal(every.nextRunAt, "2026-03-02T09:15:00.000Z")
    const once = await h.service.createTrigger(
      triggerInput({
        name: "once",
        kind: "once",
        expr: "2026-03-02 20:00",
        timezone: "Asia/Shanghai",
      }),
      "human",
    )
    assert.equal(once.timezone, "Asia/Shanghai")
    assert.equal(once.timezoneInherited, false)
    assert.equal(once.nextRunAt, "2026-03-02T12:00:00.000Z")
    assert.equal(once.expr, "2026-03-02T12:00:00.000Z")
  } finally {
    h.close()
  }
  const inherited = makeHarness({ globalTimeZone: "Asia/Shanghai" })
  try {
    const item = await inherited.service.createTrigger(
      triggerInput({ name: "inherited", timezone: undefined }),
      "human",
    )
    assert.equal(item.timezone, "Asia/Shanghai")
    assert.equal(item.effectiveTimezone, "Asia/Shanghai")
    assert.equal(item.timezoneInherited, true)
    assert.equal(item.nextRunAt, iso(BASE + HOUR))
  } finally {
    inherited.close()
  }
})

test("catch_up skip runs within missed tolerance and misses beyond it", async () => {
  const within = makeHarness()
  try {
    const item = await within.service.createTrigger(
      triggerInput({ name: "skip", kind: "every", expr: "every 1h", catch_up: "skip" }),
      "human",
    )
    within.clock.set(BASE + HOUR + TRIGGER_MISSED_TOLERANCE_MS)
    const summary = await within.service.processDue()
    assert.deepEqual(summary, { processed: 1, created: 1, skipped: 0, failed: 0, missed: 0 })
    const run = within.service.listRuns(item.id)[0]
    assert.equal(run?.status, "created")
    assert.equal(run?.focusId, "foc-1")
    assert.equal(run?.scheduledFor, iso(BASE + HOUR))
    assert.equal(within.opened.length, 1)
  } finally {
    within.close()
  }
  const late = makeHarness()
  try {
    const item = await late.service.createTrigger(
      triggerInput({ name: "skip", kind: "every", expr: "every 1h", catch_up: "skip" }),
      "human",
    )
    late.clock.set(BASE + HOUR + TRIGGER_MISSED_TOLERANCE_MS + 1)
    const summary = await late.service.processDue()
    assert.deepEqual(summary, { processed: 1, created: 0, skipped: 0, failed: 0, missed: 1 })
    const run = late.service.listRuns(item.id)[0]
    assert.equal(run?.status, "missed")
    assert.match(run?.error ?? "", /missed schedule slot/)
    assert.equal(late.notices.at(-1)?.kind, "missed")
    assert.equal(late.opened.length, 0)
  } finally {
    late.close()
  }
})

test("catch_up once_within runs inside grace and misses outside custom grace", async () => {
  const within = makeHarness()
  try {
    const item = await within.service.createTrigger(
      triggerInput({
        name: "within",
        kind: "every",
        expr: "every 1h",
        catch_up: "once_within",
      }),
      "human",
    )
    assert.equal(item.graceMs, TRIGGER_GRACE_DEFAULT_MS)
    within.clock.set(BASE + HOUR + TRIGGER_GRACE_DEFAULT_MS)
    const summary = await within.service.processDue()
    assert.deepEqual(summary, { processed: 1, created: 1, skipped: 0, failed: 0, missed: 0 })
    assert.equal(within.service.listRuns(item.id)[0]?.status, "created")
  } finally {
    within.close()
  }
  const beyond = makeHarness()
  try {
    const item = await beyond.service.createTrigger(
      triggerInput({
        name: "beyond",
        kind: "every",
        expr: "every 1h",
        catch_up: "once_within",
        grace_ms: 120_000,
      }),
      "human",
    )
    assert.equal(item.graceMs, 120_000)
    beyond.clock.set(BASE + HOUR + 120_001)
    const summary = await beyond.service.processDue()
    assert.deepEqual(summary, { processed: 1, created: 0, skipped: 0, failed: 0, missed: 1 })
    const run = beyond.service.listRuns(item.id)[0]
    assert.equal(run?.status, "missed")
    assert.match(run?.error ?? "", /beyond grace window/)
    assert.equal(beyond.notices.at(-1)?.kind, "missed")
    assert.equal(beyond.opened.length, 0)
  } finally {
    beyond.close()
  }
})

test("once triggers disable and clear next run after firing or missing", async () => {
  const fired = makeHarness()
  try {
    const item = await fired.service.createTrigger(
      triggerInput({ name: "once-fire", kind: "once", expr: iso(BASE + 2 * HOUR) }),
      "human",
    )
    fired.clock.set(BASE + 2 * HOUR)
    const summary = await fired.service.processDue()
    assert.deepEqual(summary, { processed: 1, created: 1, skipped: 0, failed: 0, missed: 0 })
    const view = fired.service.getTrigger(item.id).item
    assert.equal(view.enabled, false)
    assert.equal(view.nextRunAt, null)
    assert.equal(view.lastStatus, "created")
    assert.equal(view.failureStreak, 0)
    const run = fired.service.listRuns(item.id)[0]
    assert.equal(run?.status, "created")
    assert.equal(run?.manual, false)
    assert.equal(fired.service.nextDueAt(), null)
    const again = await fired.service.processDue()
    assert.equal(again.processed, 0)
  } finally {
    fired.close()
  }
  const missed = makeHarness()
  try {
    const item = await missed.service.createTrigger(
      triggerInput({ name: "once-miss", kind: "once", expr: iso(BASE + 2 * HOUR) }),
      "human",
    )
    missed.clock.set(BASE + 2 * HOUR + TRIGGER_MISSED_TOLERANCE_MS + 1)
    const summary = await missed.service.processDue()
    assert.deepEqual(summary, { processed: 1, created: 0, skipped: 0, failed: 0, missed: 1 })
    const view = missed.service.getTrigger(item.id).item
    assert.equal(view.enabled, false)
    assert.equal(view.nextRunAt, null)
    assert.equal(view.lastStatus, "missed")
    assert.equal(view.failureStreak, 1)
    assert.match(view.lastError ?? "", /missed schedule slot/)
    assert.equal(missed.service.listRuns(item.id)[0]?.status, "missed")
    assert.equal(missed.notices.at(-1)?.kind, "missed")
  } finally {
    missed.close()
  }
})

test("overlap skip blocks while a live focus exists and overlap allow creates concurrently", async () => {
  const skip = makeHarness()
  try {
    const item = await skip.service.createTrigger(
      triggerInput({ name: "skip", kind: "every", expr: "every 1h", overlap: "skip" }),
      "human",
    )
    skip.clock.set(BASE + HOUR)
    const first = await skip.service.processDue()
    assert.equal(first.created, 1)
    const firstRun = skip.service.listRuns(item.id)[0]
    assert.ok(firstRun?.focusId)
    skip.clock.set(BASE + 2 * HOUR)
    const second = await skip.service.processDue()
    assert.deepEqual(second, { processed: 1, created: 0, skipped: 1, failed: 0, missed: 0 })
    const runs = skip.service.listRuns(item.id)
    assert.equal(runs.length, 2)
    assert.equal(runs[0]?.status, "skipped")
    assert.equal(runs[0]?.skipReason, "overlap")
    assert.equal(runs[0]?.focusId, null)
    assert.equal(skip.opened.length, 1)
    assert.equal(skip.notices.length, 0)
    updateActorFocusState(skip.db, firstRun.focusId ?? "", "done", { now: iso(BASE + 2 * HOUR) })
    skip.clock.set(BASE + 3 * HOUR)
    const third = await skip.service.processDue()
    assert.equal(third.created, 1)
    assert.equal(skip.opened.length, 2)
  } finally {
    skip.close()
  }
  const allow = makeHarness()
  try {
    const item = await allow.service.createTrigger(
      triggerInput({ name: "allow", kind: "every", expr: "every 1h", overlap: "allow" }),
      "human",
    )
    allow.clock.set(BASE + HOUR)
    await allow.service.processDue()
    allow.clock.set(BASE + 2 * HOUR)
    const summary = await allow.service.processDue()
    assert.deepEqual(summary, { processed: 1, created: 1, skipped: 0, failed: 0, missed: 0 })
    assert.equal(allow.opened.length, 2)
    const runs = allow.service.listRuns(item.id)
    assert.equal(runs.length, 2)
    assert.notEqual(runs[0]?.focusId, runs[1]?.focusId)
    assert.equal(runs.every((run) => run.status === "created"), true)
    assert.equal(allow.notices.length, 0)
  } finally {
    allow.close()
  }
})

test("daily max_runs_per_day counts manual created runs in the trigger timezone", async () => {
  const local = makeHarness({ now: Date.parse("2026-03-02T15:30:00.000Z") })
  try {
    const item = await local.service.createTrigger(
      triggerInput({
        name: "local-day",
        kind: "every",
        expr: "every 1h",
        timezone: "Asia/Shanghai",
        overlap: "allow",
        max_runs_per_day: 1,
      }),
      "human",
    )
    const manual = await local.service.runNow(item.id)
    assert.equal(manual.outcome, "created")
    assert.equal(manual.run.manual, true)
    assert.equal(manual.run.scheduledFor, "2026-03-02T15:30:00.000Z")
    local.clock.set(Date.parse("2026-03-02T16:30:00.000Z"))
    const nextDay = await local.service.processDue()
    assert.deepEqual(nextDay, { processed: 1, created: 1, skipped: 0, failed: 0, missed: 0 })
    local.clock.set(Date.parse("2026-03-02T17:30:00.000Z"))
    const limited = await local.service.processDue()
    assert.deepEqual(limited, { processed: 1, created: 0, skipped: 1, failed: 0, missed: 0 })
    const latest = local.service.listRuns(item.id)[0]
    assert.equal(latest?.status, "skipped")
    assert.equal(latest?.skipReason, "daily_limit:2026-03-03")
    assert.equal(local.notices.at(-1)?.kind, "daily_limit")
    assert.equal(local.opened.length, 2)
  } finally {
    local.close()
  }
  const manualCounts = makeHarness()
  try {
    const item = await manualCounts.service.createTrigger(
      triggerInput({
        name: "manual-count",
        kind: "every",
        expr: "every 1h",
        overlap: "allow",
        max_runs_per_day: 1,
      }),
      "human",
    )
    const manual = await manualCounts.service.runNow(item.id)
    assert.equal(manual.outcome, "created")
    manualCounts.clock.set(BASE + HOUR)
    const summary = await manualCounts.service.processDue()
    assert.deepEqual(summary, { processed: 1, created: 0, skipped: 1, failed: 0, missed: 0 })
    const skipped = manualCounts.service.listRuns(item.id)[0]
    assert.equal(skipped?.skipReason, "daily_limit:2026-03-02")
    assert.equal(manualCounts.opened.length, 1)
    assert.equal(manualCounts.notices.at(-1)?.kind, "daily_limit")
    assert.equal(manualCounts.notices.at(-1)?.dedupeKey.includes(":limit:2026-03-02"), true)
  } finally {
    manualCounts.close()
  }
})

test("runNow runs a disabled trigger but rejects while triggers are paused", async () => {
  const h = makeHarness()
  try {
    const item = await h.service.createTrigger(
      triggerInput({ name: "paused", kind: "every", expr: "every 1h", enabled: false }),
      "human",
    )
    assert.equal(item.enabled, false)
    const result = await h.service.runNow(item.id)
    assert.equal(result.outcome, "created")
    assert.equal(result.run.manual, true)
    assert.equal(result.run.status, "created")
    assert.equal(result.item.enabled, false)
    assert.equal(result.item.lastStatus, "created")
    assert.equal(result.item.nextRunAt, item.nextRunAt)
    assert.equal(h.opened.length, 1)
    assert.equal(h.opened[0]?.triggerId, item.id)
    assert.equal(h.opened[0]?.triggerName, "paused")
    assert.equal(h.opened[0]?.key, `trigger:${item.id}:${iso(BASE)}`)
    h.setPaused(true)
    await assert.rejects(h.service.runNow(item.id), triggerError(409, /paused/))
    const pausedSummary = await h.service.processDue()
    assert.deepEqual(pausedSummary, { processed: 0, created: 0, skipped: 0, failed: 0, missed: 0 })
    assert.equal(h.service.listRuns(item.id).length, 1)
    assert.equal(h.opened.length, 1)
  } finally {
    h.close()
  }
})

test("pause preserves next run and resume recomputes it from the current clock", async () => {
  const h = makeHarness()
  try {
    const item = await h.service.createTrigger(
      triggerInput({ name: "pause", kind: "every", expr: "every 1h" }),
      "human",
    )
    assert.equal(item.nextRunAt, iso(BASE + HOUR))
    h.clock.advance(10 * 60_000)
    const paused = await h.service.pauseTrigger(item.id)
    assert.equal(paused.enabled, false)
    assert.equal(paused.nextRunAt, item.nextRunAt)
    h.clock.set(BASE + 3 * HOUR)
    const blocked = await h.service.processDue()
    assert.deepEqual(blocked, { processed: 0, created: 0, skipped: 0, failed: 0, missed: 0 })
    assert.equal(h.service.listRuns(item.id).length, 0)
    const resumed = await h.service.resumeTrigger(item.id)
    assert.equal(resumed.enabled, true)
    assert.equal(resumed.nextRunAt, iso(BASE + 4 * HOUR))
    assert.equal(h.service.nextDueAt(), BASE + 4 * HOUR)
  } finally {
    h.close()
  }
})

test("updateTrigger recomputes next run only when the schedule changes", async () => {
  const h = makeHarness()
  try {
    const item = await h.service.createTrigger(
      triggerInput({ name: "edit", kind: "every", expr: "every 1h" }),
      "human",
    )
    h.clock.advance(5 * 60_000)
    const renamed = await h.service.updateTrigger(item.id, { name: "renamed" })
    assert.equal(renamed.nextRunAt, iso(BASE + HOUR))
    assert.equal(renamed.updatedAt, iso(BASE + 5 * 60_000))
    const every = await h.service.updateTrigger(item.id, { expr: "every 30m" })
    assert.equal(every.expr, "every 30m")
    assert.equal(every.nextRunAt, iso(BASE + 5 * 60_000 + 30 * 60_000))
    const cron = await h.service.updateTrigger(item.id, {
      kind: "cron",
      expr: "0 9 * * *",
      timezone: "UTC",
    })
    assert.equal(cron.nextRunAt, "2026-03-03T09:00:00.000Z")
    const shanghai = await h.service.updateTrigger(item.id, {
      kind: "cron",
      expr: "0 9 * * *",
      timezone: "Asia/Shanghai",
    })
    assert.equal(shanghai.timezone, "Asia/Shanghai")
    assert.equal(shanghai.nextRunAt, "2026-03-03T01:00:00.000Z")
    await assert.rejects(
      h.service.updateTrigger(item.id, { expr: "not a cron" }),
      triggerError(400),
    )
    const unchanged = h.service.getTrigger(item.id).item
    assert.equal(unchanged.expr, "0 9 * * *")
    assert.equal(unchanged.timezone, "Asia/Shanghai")
  } finally {
    h.close()
  }
})

test("updateTrigger merges a partial template patch and preserves the rest", async () => {
  const h = makeHarness()
  try {
    const created = await h.service.createTrigger(
      triggerInput({
        name: "merge",
        template: template({
          title: "Original",
          goal: "Original goal",
          checks: [{ kind: "command", run: "echo ok" }],
          repo: "/repo",
          cwd: "/repo/work",
          token_budget: 5000,
          max_steps: 8,
        }),
      }),
      "human",
    )
    const updated = await h.service.updateTrigger(created.id, {
      template: { title: "Patched", max_steps: 12, deploy_required: true },
    })
    assert.equal(updated.template.title, "Patched")
    assert.equal(updated.template.goal, "Original goal")
    assert.deepEqual(updated.template.stages, ["check", "report"])
    assert.deepEqual(updated.template.checks, [{ kind: "command", run: "echo ok" }])
    assert.equal(updated.template.deployRequired, true)
    assert.equal(updated.template.repo, "/repo")
    assert.equal(updated.template.cwd, "/repo/work")
    assert.equal(updated.template.tokenBudget, 5000)
    assert.equal(updated.template.maxSteps, 12)
    await assert.rejects(
      h.service.updateTrigger(created.id, { template: { stages: ["only"] } }),
      triggerError(400),
    )
    const after = h.service.getTrigger(created.id).item
    assert.equal(after.template.title, "Patched")
    assert.deepEqual(after.template.stages, ["check", "report"])
    await assert.rejects(h.service.updateTrigger(created.id, { template: null }), triggerError(400))
  } finally {
    h.close()
  }
})

test("deleteTrigger cascade removes its runs", async () => {
  const h = makeHarness()
  try {
    const item = await h.service.createTrigger(
      triggerInput({ name: "cascade", overlap: "allow" }),
      "human",
    )
    await h.service.runNow(item.id)
    h.clock.advance(1_000)
    await h.service.runNow(item.id)
    assert.equal(h.service.listRuns(item.id).length, 2)
    await h.service.deleteTrigger(item.id)
    const row = h.db
      .prepare("SELECT count(*) AS n FROM trigger_runs WHERE trigger_id = ?")
      .get(item.id) as { n: number }
    assert.equal(Number(row.n), 0)
    await assert.rejects(h.service.deleteTrigger(item.id), triggerError(404))
  } finally {
    h.close()
  }
})

test("five consecutive missed runs auto-pause the trigger and notify", async () => {
  const h = makeHarness()
  try {
    const item = await h.service.createTrigger(
      triggerInput({ name: "misses", kind: "every", expr: "every 1h", catch_up: "skip" }),
      "human",
    )
    for (let index = 1; index <= 5; index += 1) {
      const row = h.service.getTrigger(item.id).item
      assert.ok(row.nextRunAt)
      h.clock.set(Date.parse(row.nextRunAt) + TRIGGER_MISSED_TOLERANCE_MS + 1_000)
      const summary = await h.service.processDue()
      assert.deepEqual(summary, { processed: 1, created: 0, skipped: 0, failed: 0, missed: 1 })
      const after = h.service.getTrigger(item.id).item
      assert.equal(after.failureStreak, index)
      assert.equal(after.lastStatus, "missed")
      assert.equal(after.enabled, index < 5)
    }
    const final = h.service.getTrigger(item.id).item
    assert.equal(final.enabled, false)
    assert.equal(final.failureStreak, 5)
    assert.equal(h.service.nextDueAt(), null)
    assert.equal(h.notices.length, 5)
    assert.deepEqual(
      h.notices.slice(0, 4).map((notice) => notice.kind),
      ["missed", "missed", "missed", "missed"],
    )
    assert.equal(h.notices[4]?.kind, "auto_paused")
    assert.equal(h.notices[4]?.triggerId, item.id)
    assert.match(h.notices[4]?.summary ?? "", /连续 5 次/)
    const blocked = await h.service.processDue()
    assert.deepEqual(blocked, { processed: 0, created: 0, skipped: 0, failed: 0, missed: 0 })
    assert.equal(h.service.listRuns(item.id).length, 5)
  } finally {
    h.close()
  }
})

test("five consecutive focus open failures auto-pause and emit failure notices", async () => {
  const h = makeHarness({
    openFocus: async () => {
      throw new Error("boom")
    },
  })
  try {
    const item = await h.service.createTrigger(
      triggerInput({ name: "fails", kind: "every", expr: "every 1h" }),
      "human",
    )
    for (let index = 1; index <= 5; index += 1) {
      const row = h.service.getTrigger(item.id).item
      assert.ok(row.nextRunAt)
      h.clock.set(Date.parse(row.nextRunAt))
      const summary = await h.service.processDue()
      assert.deepEqual(summary, { processed: 1, created: 0, skipped: 0, failed: 1, missed: 0 })
      assert.equal(h.service.getTrigger(item.id).item.failureStreak, index)
    }
    const final = h.service.getTrigger(item.id).item
    assert.equal(final.enabled, false)
    assert.equal(final.lastStatus, "failed")
    assert.equal(final.lastError, "boom")
    assert.equal(h.service.listRuns(item.id).length, 5)
    assert.equal(h.notices.filter((notice) => notice.kind === "failed").length, 5)
    assert.equal(h.notices.filter((notice) => notice.kind === "auto_paused").length, 1)
    assert.equal(h.notices.at(-1)?.kind, "auto_paused")
    assert.equal(h.opened.length, 5)
  } finally {
    h.close()
  }
})

test("notifyFailures false suppresses missed and failure notices", async () => {
  const h = makeHarness()
  try {
    const item = await h.service.createTrigger(
      triggerInput({
        name: "quiet",
        kind: "every",
        expr: "every 1h",
        notify_failures: false,
      }),
      "human",
    )
    assert.equal(item.notifyFailures, false)
    const row = h.service.getTrigger(item.id).item
    assert.ok(row.nextRunAt)
    h.clock.set(Date.parse(row.nextRunAt) + TRIGGER_MISSED_TOLERANCE_MS + 1_000)
    const summary = await h.service.processDue()
    assert.equal(summary.missed, 1)
    assert.equal(h.notices.length, 0)
  } finally {
    h.close()
  }
  const failing = makeHarness({
    openFocus: async () => {
      throw new Error("nope")
    },
  })
  try {
    const item = await failing.service.createTrigger(
      triggerInput({
        name: "quiet-fail",
        kind: "every",
        expr: "every 1h",
        notifyFailures: false,
      }),
      "human",
    )
    assert.equal(item.notifyFailures, false)
    for (let index = 0; index < 5; index += 1) {
      const row = failing.service.getTrigger(item.id).item
      assert.ok(row.nextRunAt)
      failing.clock.set(Date.parse(row.nextRunAt))
      await failing.service.processDue()
    }
    const final = failing.service.getTrigger(item.id).item
    assert.equal(final.enabled, false)
    assert.equal(final.failureStreak, 5)
    assert.equal(failing.notices.length, 0)
  } finally {
    failing.close()
  }
})

test("recoverInterrupted fails created runs that never recorded a focus", async () => {
  const h = makeHarness()
  try {
    const item = await h.service.createTrigger(
      triggerInput({ name: "recover", kind: "every", expr: "every 1h" }),
      "human",
    )
    const stray = {
      id: "trn-stray",
      trigger_id: item.id,
      scheduled_for: iso(BASE),
      claimed_at: iso(BASE),
      finished_at: null,
      focus_id: null,
      status: "created",
      skip_reason: null,
      error: null,
      duration_ms: 0,
      manual: 0,
    }
    insertTriggerRunRow(h.db, stray)
    insertTriggerRunRow(h.db, {
      ...stray,
      id: "trn-done",
      scheduled_for: iso(BASE + 1_000),
      focus_id: "foc-ok",
      finished_at: iso(BASE + 2_000),
    })
    const row = readTriggerRow(h.db, item.id)
    assert.ok(row)
    updateTriggerRow(h.db, { ...row, last_status: "created", last_error: null })
    const recoveredAt = BASE + 5_000
    const count = await h.service.recoverInterrupted(recoveredAt)
    assert.equal(count, 1)
    const failedRun = readTriggerRunRow(h.db, "trn-stray")
    assert.equal(failedRun?.status, "failed")
    assert.equal(failedRun?.error, "interrupted before focus creation")
    assert.equal(failedRun?.finished_at, iso(recoveredAt))
    assert.equal(failedRun?.duration_ms, 5_000)
    const doneRun = readTriggerRunRow(h.db, "trn-done")
    assert.equal(doneRun?.status, "created")
    assert.equal(doneRun?.finished_at, iso(BASE + 2_000))
    const trigger = h.service.getTrigger(item.id).item
    assert.equal(trigger.lastStatus, "failed")
    assert.equal(trigger.lastError, "interrupted before focus creation")
    assert.equal(await h.service.recoverInterrupted(recoveredAt), 0)
  } finally {
    h.close()
  }
})

test("trigger usage summary aggregates usage rows by trigger_id", async () => {
  const h = makeHarness()
  try {
    const first = await h.service.createTrigger(triggerInput({ name: "first" }), "human")
    const second = await h.service.createTrigger(triggerInput({ name: "second" }), "human")
    const third = await h.service.createTrigger(triggerInput({ name: "third" }), "human")
    const baseRow = {
      stamp: iso(BASE),
      kind: "worker",
      model: "m",
      ms: 10,
      ok: 1,
      cachedTokens: 0,
      jobId: null,
    }
    insertUsageRow(h.db, {
      ...baseRow,
      id: "u1",
      promptTokens: 100,
      completionTokens: 50,
      triggerId: first.id,
    })
    insertUsageRow(h.db, {
      ...baseRow,
      id: "u2",
      promptTokens: 20,
      completionTokens: 5,
      triggerId: first.id,
    })
    insertUsageRow(h.db, {
      ...baseRow,
      id: "u3",
      promptTokens: 999,
      completionTokens: 1,
      triggerId: second.id,
    })
    insertUsageRow(h.db, {
      ...baseRow,
      id: "u4",
      promptTokens: 7,
      completionTokens: 3,
      triggerId: null,
    })
    assert.deepEqual(h.service.getTrigger(first.id).item.usage, {
      calls: 2,
      promptTokens: 120,
      completionTokens: 55,
      totalTokens: 175,
    })
    const secondView = h.service.listTriggers().find((item) => item.id === second.id)
    assert.deepEqual(secondView?.usage, {
      calls: 1,
      promptTokens: 999,
      completionTokens: 1,
      totalTokens: 1000,
    })
    assert.deepEqual(h.service.getTrigger(third.id).item.usage, {
      calls: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    })
  } finally {
    h.close()
  }
})

test("preview returns bounded next runs for cron, every and once", async () => {
  const h = makeHarness({ globalTimeZone: "Asia/Shanghai" })
  try {
    const cron = h.service.preview({
      kind: "cron",
      expr: "0 9 * * *",
      timezone: "UTC",
      count: 3,
    })
    assert.equal(cron.timezone, "UTC")
    assert.equal(cron.expr, "0 9 * * *")
    assert.deepEqual(cron.nextRuns, [
      "2026-03-03T09:00:00.000Z",
      "2026-03-04T09:00:00.000Z",
      "2026-03-05T09:00:00.000Z",
    ])
    const inherited = h.service.preview({ kind: "cron", expr: " 0 9 * * * " })
    assert.equal(inherited.timezone, "Asia/Shanghai")
    assert.equal(inherited.expr, "0 9 * * *")
    assert.deepEqual(inherited.nextRuns, [
      "2026-03-03T01:00:00.000Z",
      "2026-03-04T01:00:00.000Z",
      "2026-03-05T01:00:00.000Z",
    ])
    const every = h.service.preview({
      kind: "every",
      expr: "every 30m",
      timezone: "UTC",
      count: 2,
    })
    assert.deepEqual(every.nextRuns, ["2026-03-02T09:30:00.000Z", "2026-03-02T10:00:00.000Z"])
    const many = h.service.preview({
      kind: "every",
      expr: "every 1m",
      timezone: "UTC",
      count: 100,
    })
    assert.equal(many.nextRuns.length, 10)
    const onceFuture = h.service.preview({
      kind: "once",
      expr: "2026-03-02 20:00",
      timezone: "Asia/Shanghai",
      count: 5,
    })
    assert.equal(onceFuture.expr, "2026-03-02T12:00:00.000Z")
    assert.deepEqual(onceFuture.nextRuns, ["2026-03-02T12:00:00.000Z"])
    const oncePast = h.service.preview({
      kind: "once",
      expr: "2026-03-02 10:00",
      timezone: "Asia/Shanghai",
    })
    assert.deepEqual(oncePast.nextRuns, [])
  } finally {
    h.close()
  }
})

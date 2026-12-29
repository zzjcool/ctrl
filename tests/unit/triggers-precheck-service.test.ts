import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { FocusOpenInput } from "../../src/focus/service-helpers.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createActorFocus } from "../../src/memory/focus-actor-ledger.ts"
import type { ActorFocusRecord } from "../../src/memory/focus-actor-ledger.ts"
import { TriggerError } from "../../src/triggers/model.ts"
import { createTriggerService } from "../../src/triggers/service.ts"
import type { TriggerNotice, TriggerServiceDeps } from "../../src/triggers/service-types.ts"
import { rmTreeSync } from "../support/scratch.ts"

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

function precheckError(status: number, pattern?: RegExp): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof TriggerError)
    assert.equal(error.status, status)
    if (pattern !== undefined) assert.match(error.message, pattern)
    return true
  }
}

function makeHarness(options: { workspace?: string; now?: number } = {}) {
  const db = openMemoryDb(":memory:")
  let nowMs = options.now ?? BASE
  const notices: TriggerNotice[] = []
  const opened: FocusOpenInput[] = []
  const openFocus = async (input: FocusOpenInput): Promise<ActorFocusRecord> => {
    opened.push(input)
    return createActorFocus(db, {
      id: `foc-${opened.length}`,
      title: input.title,
      goal: input.goal,
      stages: input.stages,
      checks: input.checks,
      deployRequired: input.deployRequired,
      cwd: input.cwd ?? "/workspace",
      sessionDir: `/tmp/focus/${opened.length}`,
      ...(input.triggerId === undefined ? {} : { triggerId: input.triggerId }),
      ...(input.triggerName === undefined ? {} : { triggerName: input.triggerName }),
      ...(input.key === undefined ? {} : { key: input.key }),
      now: iso(nowMs),
    })
  }
  const deps: TriggerServiceDeps = {
    db,
    ctrlRoot: "/tmp",
    ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
    openFocus,
    notify: (notice) => {
      notices.push(notice)
    },
    getGlobalTimeZone: () => "UTC",
    isPaused: () => false,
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
    clock: {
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

test("automatic due precheck skip records history without Focus, notice or token usage", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-precheck-svc-"))
  const h = makeHarness({ now: BASE })
  const flag = path.join(root, "done")
  try {
    const item = await h.service.createTrigger(
      triggerInput({
        template: template({
          precheck: { command: `test -f ${JSON.stringify(flag)} && printf '{"run":false,"reason":"already-marked"}'; exit 0` },
        }),
      }),
      "human",
    )
    writeFileSync(flag, "done\n")
    h.clock.set(BASE + HOUR)
    const summary = await h.service.processDue()
    assert.deepEqual(summary, { processed: 1, created: 0, skipped: 1, failed: 0, missed: 0 })
    assert.equal(h.opened.length, 0)
    assert.equal(h.notices.length, 0)
    const view = h.service.getTrigger(item.id)
    assert.equal(view.item.lastStatus, "skipped")
    assert.match(view.item.lastError ?? "", /^precheck: already-marked$/u)
    assert.equal(view.item.failureStreak, 0)
    assert.equal(view.item.enabled, true)
    assert.equal(view.item.nextRunAt, iso(BASE + 2 * HOUR))
    assert.deepEqual(view.item.usage, { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 })
    assert.equal(view.runs.length, 1)
    assert.equal(view.runs[0]?.status, "skipped")
    assert.equal(view.runs[0]?.skipReason, "precheck: already-marked")
    assert.equal(view.runs[0]?.focusId, null)
    assert.ok((view.runs[0]?.durationMs ?? 0) >= 0)
    assert.equal(view.runs[0]?.manual, false)
    rmSync(flag)
    h.clock.set(BASE + 2 * HOUR)
    const second = await h.service.processDue()
    assert.deepEqual(second, { processed: 1, created: 1, skipped: 0, failed: 0, missed: 0 })
    assert.equal(h.opened.length, 1)
    const runs = h.service.listRuns(item.id)
    assert.equal(runs[0]?.status, "created")
    assert.equal(runs[0]?.error, null)
    assert.match(runs[0]?.focusId ?? "", /^foc-/u)
  } finally {
    h.close()
    rmTreeSync(root)
  }
})

test("manual runNow evaluates precheck skip and error-onError run warning", async () => {
  const h = makeHarness()
  try {
    const skipping = await h.service.createTrigger(
      triggerInput({
        name: "skip-manual",
        template: template({ precheck: { command: `printf '{"skip":true,"reason":"manual-done"}'` } }),
      }),
      "human",
    )
    const skipped = await h.service.runNow(skipping.id)
    assert.equal(skipped.outcome, "skipped")
    assert.equal(skipped.run.status, "skipped")
    assert.equal(skipped.run.skipReason, "precheck: manual-done")
    assert.equal(skipped.run.focusId, null)
    assert.equal(skipped.run.manual, true)
    assert.equal(h.opened.length, 0)
    assert.equal(h.notices.length, 0)
    const warning = await h.service.createTrigger(
      triggerInput({
        name: "warn-manual",
        template: template({ precheck: { command: "echo bad >&2; exit 7", onError: "run" } }),
      }),
      "human",
    )
    const ran = await h.service.runNow(warning.id)
    assert.equal(ran.outcome, "created")
    assert.equal(h.opened.length, 1)
    assert.equal(ran.run.status, "created")
    assert.match(ran.run.error ?? "", /^precheck_warning: precheck failed: exit 7: bad$/u)
    assert.equal(ran.item.lastError, null)
    assert.equal(ran.item.lastStatus, "created")
    assert.equal(h.notices.length, 0)
  } finally {
    h.close()
  }
})

test("precheck timeout and invalid output default to running the Focus with a warning", async () => {
  const h = makeHarness()
  try {
    const timed = await h.service.createTrigger(
      triggerInput({
        name: "timeout",
        template: template({ precheck: { command: "sleep 5", timeoutMs: 150 } }),
      }),
      "human",
    )
    const started = Date.now()
    const timeoutRun = await h.service.runNow(timed.id)
    assert.ok(Date.now() - started < 3000)
    assert.equal(timeoutRun.outcome, "created")
    assert.match(timeoutRun.run.error ?? "", /precheck_warning: precheck failed: timed out after 150ms/u)
    const invalid = await h.service.createTrigger(
      triggerInput({
        name: "invalid",
        template: template({ precheck: { command: "printf 'not-json'" } }),
      }),
      "human",
    )
    const invalidRun = await h.service.runNow(invalid.id)
    assert.equal(invalidRun.outcome, "created")
    assert.match(invalidRun.run.error ?? "", /precheck_warning: precheck failed: invalid precheck output/u)
    assert.equal(h.opened.length, 2)
  } finally {
    h.close()
  }
})

test("precheck onError fail records failed history, notifies and auto-pauses after five", async () => {
  const h = makeHarness()
  try {
    const item = await h.service.createTrigger(
      triggerInput({
        name: "fail-strict",
        template: template({ precheck: { command: "echo nope >&2; exit 2", onError: "fail" } }),
      }),
      "human",
    )
    for (let index = 1; index <= 5; index += 1) {
      const row = h.service.getTrigger(item.id).item
      assert.ok(row.nextRunAt)
      h.clock.set(Date.parse(row.nextRunAt))
      const summary = await h.service.processDue()
      assert.deepEqual(summary, { processed: 1, created: 0, skipped: 0, failed: 1, missed: 0 })
      assert.equal(h.opened.length, 0)
      assert.equal(h.service.getTrigger(item.id).item.failureStreak, index)
    }
    const final = h.service.getTrigger(item.id).item
    assert.equal(final.enabled, false)
    assert.equal(final.lastStatus, "failed")
    assert.match(final.lastError ?? "", /^precheck failed: exit 2: nope$/u)
    assert.equal(h.notices.filter((notice) => notice.kind === "failed").length, 5)
    assert.equal(h.notices.filter((notice) => notice.kind === "auto_paused").length, 1)
    const runs = h.service.listRuns(item.id)
    assert.equal(runs.length, 5)
    assert.equal(runs.every((run) => run.status === "failed" && run.focusId === null), true)
    assert.match(runs[0]?.error ?? "", /^precheck failed: exit 2: nope$/u)
    const manual = await h.service.createTrigger(
      triggerInput({
        name: "fail-manual",
        notify_failures: false,
        template: template({ precheck: { command: "exit 3", onError: "fail" } }),
      }),
      "human",
    )
    const failed = await h.service.runNow(manual.id)
    assert.equal(failed.outcome, "failed")
    assert.equal(failed.run.status, "failed")
    assert.equal(failed.run.manual, true)
    assert.equal(failed.item.failureStreak, 1)
    assert.equal(h.notices.length, 6)
  } finally {
    h.close()
  }
})

test("precheck is skipped when overlap, daily limit or missed-slot rules already skip", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-precheck-rules-"))
  const h = makeHarness()
  const marker = path.join(root, "runs.log")
  const count = (): number => (existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter(Boolean).length : 0)
  try {
    const overlap = await h.service.createTrigger(
      triggerInput({
        name: "overlap-precheck",
        overlap: "skip",
        template: template({ precheck: { command: `echo hit >> ${JSON.stringify(marker)}` } }),
      }),
      "human",
    )
    const first = await h.service.runNow(overlap.id)
    assert.equal(first.outcome, "created")
    assert.equal(count(), 1)
    const second = await h.service.runNow(overlap.id)
    assert.equal(second.outcome, "skipped")
    assert.equal(second.run.skipReason, "overlap")
    assert.equal(count(), 1)
    const limited = await h.service.createTrigger(
      triggerInput({
        name: "limited-precheck",
        overlap: "allow",
        max_runs_per_day: 1,
        template: template({ precheck: { command: `echo limit >> ${JSON.stringify(marker)}` } }),
      }),
      "human",
    )
    const created = await h.service.runNow(limited.id)
    assert.equal(created.outcome, "created")
    const before = count()
    const blocked = await h.service.runNow(limited.id)
    assert.equal(blocked.outcome, "skipped")
    assert.match(blocked.run.skipReason ?? "", /^daily_limit:/u)
    assert.equal(count(), before)
    const missed = await h.service.createTrigger(
      triggerInput({
        name: "missed-precheck",
        template: template({ precheck: { command: `echo missed >> ${JSON.stringify(marker)}` } }),
      }),
      "human",
    )
    h.clock.set(BASE + HOUR + 61_000)
    const summary = await h.service.processDue()
    assert.equal(summary.missed, 3)
    assert.equal(count(), before)
    assert.ok(missed.id.length > 0)
    assert.equal(h.service.listRuns(missed.id)[0]?.status, "missed")
  } finally {
    h.close()
    rmTreeSync(root)
  }
})

test("precheck skip disables a once trigger and advances repeating next runs", async () => {
  const h = makeHarness()
  try {
    const once = await h.service.createTrigger(
      {
        name: "once-skip",
        kind: "once",
        expr: "2026-03-02T10:00:00.000Z",
        timezone: "UTC",
        template: template({ precheck: { command: "exit 10" } }),
      },
      "human",
    )
    h.clock.set(Date.parse("2026-03-02T10:00:00.000Z"))
    const summary = await h.service.processDue()
    assert.equal(summary.skipped, 1)
    const view = h.service.getTrigger(once.id).item
    assert.equal(view.enabled, false)
    assert.equal(view.nextRunAt, null)
    assert.equal(view.lastStatus, "skipped")
    assert.equal(view.failureStreak, 0)
    assert.equal(view.usage.calls, 0)
    assert.equal(h.service.listRuns(once.id)[0]?.skipReason, "precheck: precheck_skip")
  } finally {
    h.close()
  }
})

test("template precheck merges, clears with null and rejects invalid configurations", async () => {
  const h = makeHarness()
  try {
    const created = await h.service.createTrigger(
      triggerInput({
        name: "merge-precheck",
        template: template({ precheck: { command: "true", timeoutMs: 2500, onError: "fail" } }),
      }),
      "human",
    )
    assert.deepEqual(created.template.precheck, { command: "true", timeoutMs: 2500, onError: "fail" })
    const patched = await h.service.updateTrigger(created.id, { template: { title: "Updated title" } })
    assert.equal(patched.template.title, "Updated title")
    assert.deepEqual(patched.template.precheck, { command: "true", timeoutMs: 2500, onError: "fail" })
    const cleared = await h.service.updateTrigger(created.id, { template: { precheck: null } })
    assert.equal(cleared.template.precheck, undefined)
    const added = await h.service.updateTrigger(created.id, { template: { precheck: { command: "exit 10", timeout_ms: 120000 } } })
    assert.deepEqual(added.template.precheck, { command: "exit 10", timeoutMs: 120000 })
    const invalid = [
      { command: 5 },
      { command: "true", timeoutMs: 99 },
      { command: "true", timeoutMs: 120001 },
      { command: "true", timeoutMs: 1.5 },
      { command: "true", onError: "skip" },
      { command: "true", extra: true },
      { command: "x".repeat(8001) },
    ]
    for (const precheck of invalid) {
      await assert.rejects(
        () => h.service.updateTrigger(created.id, { template: { precheck } }),
        precheckError(400, /precheck/u),
      )
    }
  } finally {
    h.close()
  }
})

test("precheck fail-safe run still respects allow overlap and records skip focus details", async () => {
  const h = makeHarness()
  try {
    const item = await h.service.createTrigger(
      triggerInput({
        name: "allow-fallback",
        overlap: "allow",
        template: template({ precheck: { command: "exit 9", onError: "run" } }),
      }),
      "human",
    )
    const first = await h.service.runNow(item.id)
    assert.equal(first.outcome, "created")
    assert.match(first.run.error ?? "", /precheck_warning/u)
    const second = await h.service.runNow(item.id)
    assert.equal(second.outcome, "created")
    assert.equal(h.opened.length, 2)
    assert.notEqual(first.run.focusId, second.run.focusId)
  } finally {
    h.close()
  }
})

test("precheck interacts with catch-up grace: runs within grace and is skipped when missed", async () => {
  const within = makeHarness()
  try {
    const item = await within.service.createTrigger(
      triggerInput({
        name: "grace-precheck",
        catch_up: "once_within",
        grace_ms: 120000,
        template: template({ precheck: { command: `printf '{"skip":true,"reason":"grace-skip"}'` } }),
      }),
      "human",
    )
    within.clock.set(BASE + HOUR + 120000)
    const summary = await within.service.processDue()
    assert.deepEqual(summary, { processed: 1, created: 0, skipped: 1, failed: 0, missed: 0 })
    const run = within.service.listRuns(item.id)[0]
    assert.equal(run?.status, "skipped")
    assert.equal(run?.skipReason, "precheck: grace-skip")
    assert.equal(within.opened.length, 0)
  } finally {
    within.close()
  }
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-precheck-grace-"))
  const beyond = makeHarness()
  const marker = path.join(root, "missed-precheck.log")
  try {
    const item = await beyond.service.createTrigger(
      triggerInput({
        name: "beyond-grace-precheck",
        catch_up: "once_within",
        grace_ms: 120000,
        template: template({ precheck: { command: `echo hit >> ${JSON.stringify(marker)}` } }),
      }),
      "human",
    )
    beyond.clock.set(BASE + HOUR + 120001)
    const summary = await beyond.service.processDue()
    assert.deepEqual(summary, { processed: 1, created: 0, skipped: 0, failed: 0, missed: 1 })
    assert.equal(existsSync(marker), false)
    assert.equal(beyond.opened.length, 0)
    assert.equal(beyond.service.listRuns(item.id)[0]?.status, "missed")
  } finally {
    beyond.close()
    rmTreeSync(root)
  }
})

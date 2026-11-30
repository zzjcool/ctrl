import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  conditionKey,
  evaluatePendingConditions,
  listConditionStates,
  markConditionSignal,
  probeFile,
} from "../../src/memory/conditions.ts"
import {
  getFocus,
  reconcileTickets,
  resolveRef,
  transitionFocus,
  upsertFocusStrict,
} from "../../src/memory/focus.ts"
import type { BlockedRef, FocusItem } from "../../src/memory/focus.ts"
import { isValidSchedule, nextScheduleAt, parseSchedule } from "../../src/memory/schedule.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { createScheduler, earliestSignalDue, schedulerBudgetState } from "../../src/server/scheduler.ts"
import type { SchedulerDeps } from "../../src/server/scheduler.ts"

const MINUTE = 60_000

const BASE = Date.UTC(2026, 10, 26, 9, 0, 0)

function home(): string {
  return mkdtempSync(path.join(tmpdir(), "focus-schedule-"))
}

function fakeRequest(body: unknown): IncomingMessage {
  const text = body === undefined ? "" : JSON.stringify(body)
  const chunks = text === "" ? [] : [Buffer.from(text, "utf8")]
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  } as unknown as IncomingMessage
}

interface Reply {
  status: number
  json: Record<string, any>
}

async function call(db: DatabaseSync, dir: string, method: string, segments: string[], body?: unknown): Promise<Reply> {
  let status = 0
  let payload = ""
  const raw = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return raw
    },
    end(chunk?: string) {
      payload = typeof chunk === "string" ? chunk : ""
      raw.writableEnded = true
      return raw
    },
  }
  const response = raw as unknown as ServerResponse
  const ctx = { agentHome: dir, memory: { handle: () => db } } as unknown as AppContext
  const url = new URL(`http://127.0.0.1/${segments.filter((part) => part !== "").join("/")}`)
  await handleMemoryRoutes(fakeRequest(body), response, ctx, url, method, segments)
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, any>) }
}

type ConditionBlockedRef = Extract<BlockedRef, { kind: "condition" }>

function conditionRef(input: {
  check: "signal" | "file" | "http" | "command"
  target: string
  expect?: string
}): ConditionBlockedRef {
  return {
    kind: "condition",
    id: input.target,
    check: input.check,
    target: input.target,
    ...(input.expect === undefined ? {} : { expect: input.expect }),
  }
}

async function blockedOnCondition(
  db: DatabaseSync,
  id: string,
  ref: ConditionBlockedRef,
  why: string,
): Promise<string> {
  const item = upsertFocusStrict(db, {
    id,
    text: `等 ${ref.kind} ${ref.id}`,
    accept: "条件达成后落地",
    state: "blocked",
    why,
    blockedBy: [ref],
  })
  return item.id
}

test("a standard cron expression parses into five field sets", () => {
  const spec = parseSchedule("0 9 * * 1")
  assert.ok(spec !== undefined)
  assert.equal(spec.kind, "cron")
  if (spec.kind !== "cron") return
  assert.deepEqual(spec.minutes, [0])
  assert.deepEqual(spec.hours, [9])
  assert.deepEqual(spec.days[0], 1)
  assert.equal(spec.days.length, 31)
  assert.deepEqual(spec.weekdays, [1])

  const stepped = parseSchedule("*/15 0-6,22 1,15 * 0-6")
  assert.ok(stepped !== undefined && stepped.kind === "cron")
  if (stepped === undefined || stepped.kind !== "cron") return
  assert.deepEqual(stepped.minutes, [0, 15, 30, 45])
  assert.deepEqual(stepped.hours, [0, 1, 2, 3, 4, 5, 6, 22])
  assert.deepEqual(stepped.days, [1, 15])
  assert.deepEqual(stepped.months[0], 1)
  assert.deepEqual(stepped.weekdays, [0, 1, 2, 3, 4, 5, 6])

  assert.deepEqual(parseSchedule("0 0 * * 7")?.kind, "cron")
  const sunday = parseSchedule("0 0 * * 7")
  assert.ok(sunday !== undefined && sunday.kind === "cron")
  if (sunday !== undefined && sunday.kind === "cron") assert.deepEqual(sunday.weekdays, [0], "7 folds onto Sunday")
})

test("the aliases and the fixed interval forms parse too", () => {
  assert.equal(parseSchedule("@hourly")?.kind, "cron")
  assert.equal(parseSchedule("@daily")?.kind, "cron")
  assert.equal(parseSchedule("@weekly")?.kind, "cron")
  assert.deepEqual(parseSchedule("@daily"), parseSchedule("0 0 * * *"))
  assert.deepEqual(parseSchedule("every 30m"), { kind: "interval", everyMs: 30 * MINUTE })
  assert.deepEqual(parseSchedule("every 2h"), { kind: "interval", everyMs: 120 * MINUTE })
  assert.deepEqual(parseSchedule("every 45s"), { kind: "interval", everyMs: 45_000 })
  assert.equal(isValidSchedule("every 1d"), true)
})

test("an expression the scheduler cannot honour is not a schedule", () => {
  for (const raw of ["", "   ", "nope", "* * *", "* * * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "* * * * 8", "*/0 * * * *", "5-1 * * * *", "every 0m", "every soon", "1.5 * * * *"]) {
    assert.equal(isValidSchedule(raw), false, JSON.stringify(raw))
    assert.equal(nextScheduleAt(raw, BASE), undefined, JSON.stringify(raw))
  }
  assert.equal(isValidSchedule(7), false)
  assert.equal(isValidSchedule(undefined), false)
})

test("the next run is strictly after the given instant and follows the fields", () => {
  assert.equal(nextScheduleAt("0 0 * * *", BASE), Date.UTC(2026, 10, 27, 0, 0, 0))
  assert.equal(nextScheduleAt("@hourly", BASE), Date.UTC(2026, 10, 26, 10, 0, 0))
  assert.equal(nextScheduleAt("*/15 * * * *", BASE), Date.UTC(2026, 10, 26, 9, 15, 0))
  assert.equal(nextScheduleAt("0 9 * * 1", BASE), Date.UTC(2026, 10, 30, 9, 0, 0))
  assert.equal(nextScheduleAt("0 9 * * *", BASE), Date.UTC(2026, 10, 27, 9, 0, 0))
  assert.equal(nextScheduleAt("0 6 * * *", BASE), Date.UTC(2026, 10, 27, 6, 0, 0))
  assert.equal(nextScheduleAt("every 30m", BASE), BASE + 30 * MINUTE)
  assert.ok((nextScheduleAt("0 0 29 2 *", BASE) ?? 0) > BASE, "a leap day eventually arrives")
})

test("a done focus with a schedule re-arms as a blocked signal and reopens when it is due", () => {
  const dir = home()
  const db = openMemoryDb(":memory:")
  try {
    upsertFocusStrict(db, {
      id: "foc-nightly",
      text: "每晚九点收拾一次",
      accept: "跑完一轮",
      schedule: "0 21 * * *",
    })
    transitionFocus(db, {
      id: "foc-nightly",
      state: "done",
      evidence: ["跑了第一轮"],
      system: true,
      systemReason: "worker reported",
    })
    const done = getFocus(db, "foc-nightly") as FocusItem
    assert.equal(done.state, "done")
    assert.equal(done.blockedBy, undefined, "a done row carries no park")

    const rearmed = reconcileTickets({ db, agentHome: dir, now: new Date(BASE) })
    assert.deepEqual(
      rearmed.changed.filter((entry) => entry.id === "foc-nightly"),
      [{ id: "foc-nightly", rule: "schedule-rearm", from: "done", to: "blocked" }],
    )
    const waiting = getFocus(db, "foc-nightly") as FocusItem
    assert.equal(waiting.state, "blocked")
    const until = Date.UTC(2026, 10, 26, 21, 0, 0)
    assert.deepEqual(waiting.blockedBy, [{ kind: "signal", name: "schedule", until: new Date(until).toISOString() }])
    assert.equal(resolveRef(db, (waiting.blockedBy ?? [])[0] as BlockedRef, BASE).met, false)
    assert.equal(resolveRef(db, (waiting.blockedBy ?? [])[0] as BlockedRef, until).met, true)

    const quiet = reconcileTickets({ db, agentHome: dir, now: new Date(BASE + MINUTE) })
    assert.deepEqual(quiet.changed, [], "the parked run is not re-armed twice")

    const reopened = reconcileTickets({ db, agentHome: dir, now: new Date(until + 1) })
    assert.deepEqual(
      reopened.changed.filter((entry) => entry.id === "foc-nightly"),
      [{ id: "foc-nightly", rule: "dependencies-met", from: "blocked", to: "open" }],
    )
    const due = getFocus(db, "foc-nightly") as FocusItem
    assert.equal(due.state, "open")
    assert.equal(
      resolveRef(db, (due.blockedBy ?? [])[0] as BlockedRef, until + 1).met,
      true,
      "the due schedule signal stays on the row as a settled record",
    )
    assert.equal(due.schedule, "0 21 * * *", "the schedule survives the round trip")

    transitionFocus(db, { id: "foc-nightly", state: "done", evidence: ["跑了第二轮"], system: true, systemReason: "worker reported" })
    const again = reconcileTickets({ db, agentHome: dir, now: new Date(until + 2 * MINUTE) })
    const next = (getFocus(db, "foc-nightly") as FocusItem).blockedBy ?? []
    assert.equal(next.length, 1, "a second completion re-arms for the next slot")
    assert.equal(next[0]?.kind, "signal")
    assert.equal(again.changed.some((entry) => entry.rule === "schedule-rearm"), true)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a done focus without a schedule, or with a broken one, keeps its rest", () => {
  const dir = home()
  const db = openMemoryDb(":memory:")
  try {
    upsertFocusStrict(db, { id: "foc-once", text: "一次性的活", accept: "做完" })
    transitionFocus(db, { id: "foc-once", state: "done", evidence: ["做完了"], system: true, systemReason: "worker reported" })
    const dropped = upsertFocusStrict(db, { id: "foc-dropped", text: "放弃的定时", accept: "不再跑", schedule: "every 1h" })
    assert.equal(dropped.state, "open")
    transitionFocus(db, { id: "foc-dropped", state: "dropped", reason: "方向没了", system: true, systemReason: "user" })

    const result = reconcileTickets({ db, agentHome: dir, now: new Date(BASE) })
    assert.deepEqual(result.changed, [], "neither the plain row nor the dropped row re-arms")
    assert.equal((getFocus(db, "foc-once") as FocusItem).state, "done")
    assert.equal((getFocus(db, "foc-dropped") as FocusItem).state, "dropped")
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a pushed signal is cached and unlocks the focus that waits on it", async () => {
  const dir = home()
  const db = openMemoryDb(":memory:")
  try {
    const created = await call(db, dir, "POST", ["", "focus"], {
      text: "等 CI 变绿",
      accept: "CI 绿了再合",
      state: "blocked",
      why: "等 CI 信号",
      blocked_by: [{ kind: "condition", check: "signal", target: "ci-green" }],
    })
    assert.equal(created.status, 200, JSON.stringify(created.json))
    const focusId = created.json.item.id as string
    assert.deepEqual(created.json.item.blockedBy, [
      { kind: "condition", id: "ci-green", met: false, detail: "unchecked" },
    ])
    assert.equal(created.json.item.ready, false)

    const pushed = await call(db, dir, "POST", ["", "focus-signals", "ci-green"])
    assert.equal(pushed.status, 200, JSON.stringify(pushed.json))
    assert.equal(pushed.json.signal, "ci-green")
    assert.equal(pushed.json.met, true)
    assert.deepEqual(pushed.json.changed, [{ id: focusId, from: "blocked", to: "open" }])

    const unlocked = getFocus(db, focusId) as FocusItem
    assert.equal(unlocked.state, "open")
    assert.equal(
      resolveRef(db, (unlocked.blockedBy ?? [])[0] as BlockedRef, Date.now()).met,
      true,
      "the condition stays on the row as a met record",
    )
    const cache = listConditionStates(db).find((state) => state.check === "signal" && state.target === "ci-green")
    assert.ok(cache !== undefined, "the push wrote the probe cache")
    assert.equal(cache.met, true)

    const listed = await call(db, dir, "GET", ["", "focus"], undefined)
    const row = (listed.json.items as Array<Record<string, any>>).find((entry) => entry.id === focusId)
    assert.ok(row !== undefined)

    assert.equal((await call(db, dir, "GET", ["", "focus-signals", "ci-green"])).status, 405)
    await assert.rejects(() => call(db, dir, "POST", ["", "focus-signals"]), /needs one signal name/u)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the file probe reads the cache synchronously and only unlocks once it met", async () => {
  const dir = home()
  const db = openMemoryDb(":memory:")
  try {
    const ready = path.join(dir, "deploy.ready")
    const ref = conditionRef({ check: "file", target: ready })
    const focusId = await blockedOnCondition(db, "foc-file", ref, "等部署标记")

    assert.deepEqual(resolveRef(db, ref, BASE), { kind: "condition", id: ready, met: false, detail: "unchecked" })
    const first = await evaluatePendingConditions(db, { now: new Date(BASE) })
    assert.equal(first.checked, 1)
    assert.equal(first.met, 0, "a missing file is not a met condition")
    assert.deepEqual(resolveRef(db, ref, BASE), { kind: "condition", id: ready, met: false, detail: "missing" })

    writeFileSync(ready, "deployed by hand\n")
    const second = await evaluatePendingConditions(db, { now: new Date(BASE) })
    assert.equal(second.met, 1)
    assert.deepEqual(resolveRef(db, ref, BASE), { kind: "condition", id: ready, met: true, detail: "found" })

    const reconciled = reconcileTickets({ db, agentHome: dir, now: new Date(BASE) })
    assert.deepEqual(
      reconciled.changed.filter((entry) => entry.id === focusId),
      [{ id: focusId, rule: "dependencies-met", from: "blocked", to: "open" }],
    )
    assert.equal((getFocus(db, focusId) as FocusItem).state, "open")

    const content = conditionRef({ check: "file", target: ready, expect: "^deployed" })
    await blockedOnCondition(db, "foc-content", content, "等标记内容")
    const third = await evaluatePendingConditions(db, { now: new Date(BASE) })
    assert.equal(third.met, 1, "an expect regex reads the file body")
    assert.equal(probeFile(content).detail, "matched")
    const wrong = conditionRef({ check: "file", target: ready, expect: "never" })
    assert.deepEqual(probeFile(wrong), { met: false, detail: "no match" })
    assert.equal(conditionKey(content), conditionKey({ check: "file", target: ready, expect: "^deployed" }))
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the http probe honours the expected status and a json field", async () => {
  const dir = home()
  const db = openMemoryDb(":memory:")
  try {
    const ok = conditionRef({ check: "http", target: "http://127.0.0.1:1/health" })
    await blockedOnCondition(db, "foc-http", ok, "等健康检查")
    const fetchOk = (async () => new Response(JSON.stringify({ ready: true }), { status: 200 })) as unknown as typeof fetch
    const first = await evaluatePendingConditions(db, { fetch: fetchOk, now: new Date(BASE) })
    assert.equal(first.met, 1)
    assert.deepEqual(resolveRef(db, ok, BASE), { kind: "condition", id: ok.target, met: true, detail: "HTTP 200" })

    const wrongStatus = conditionRef({ check: "http", target: "http://127.0.0.1:1/health", expect: "status:503" })
    await blockedOnCondition(db, "foc-http-status", wrongStatus, "等 503")
    const second = await evaluatePendingConditions(db, { fetch: fetchOk, now: new Date(BASE) })
    assert.equal(second.states.find((state) => state.key === conditionKey(wrongStatus))?.met, false)

    const field = conditionRef({ check: "http", target: "http://127.0.0.1:1/health", expect: "json:ready" })
    await blockedOnCondition(db, "foc-http-json", field, "等 json 字段")
    const third = await evaluatePendingConditions(db, { fetch: fetchOk, now: new Date(BASE) })
    assert.equal(third.states.find((state) => state.key === conditionKey(field))?.met, true)

    const down = (async () => {
      throw new Error("connect refused")
    }) as unknown as typeof fetch
    const offline = conditionRef({ check: "http", target: "http://127.0.0.1:1/down" })
    await blockedOnCondition(db, "foc-http-down", offline, "等一个不可能的服务")
    const fourth = await evaluatePendingConditions(db, { fetch: down, now: new Date(BASE) })
    assert.equal(fourth.states.find((state) => state.key === conditionKey(offline))?.met, false)
    assert.equal(reconcileTickets({ db, agentHome: dir, now: new Date(BASE) }).changed.some((entry) => entry.id === "foc-http-down"), false)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the command probe runs no shell, keeps an allowlist and watches the exit code", async () => {
  const dir = home()
  const db = openMemoryDb(":memory:")
  try {
    const green = conditionRef({ check: "command", target: "test -f nothing-but-stubbed" })
    await blockedOnCondition(db, "foc-cmd", green, "等命令退出 0")
    const calls: string[][] = []
    const met = await evaluatePendingConditions(db, {
      runCommand: async (argv) => {
        calls.push(argv)
        return 0
      },
      now: new Date(BASE),
    })
    assert.deepEqual(calls, [["test", "-f", "nothing-but-stubbed"]], "the target is split, never handed to a shell")
    assert.equal(met.met, 1)
    assert.deepEqual(resolveRef(db, green, BASE), { kind: "condition", id: green.target, met: true, detail: "exit=0" })

    const failing = conditionRef({ check: "command", target: "npm test" })
    await blockedOnCondition(db, "foc-cmd-fail", failing, "等测试通过")
    const failed = await evaluatePendingConditions(db, { runCommand: async () => 2, now: new Date(BASE) })
    assert.equal(failed.states.find((state) => state.key === conditionKey(failing))?.met, false)
    assert.equal(failed.states.find((state) => state.key === conditionKey(failing))?.detail, "exit=2")

    const refused = conditionRef({ check: "command", target: "rm -rf /tmp/somewhere" })
    await blockedOnCondition(db, "foc-cmd-refused", refused, "等一个不在白名单的命令")
    const refusedResult = await evaluatePendingConditions(db, { runCommand: async () => 0, now: new Date(BASE) })
    assert.equal(refusedResult.states.find((state) => state.key === conditionKey(refused))?.met, false)
    assert.match(refusedResult.states.find((state) => state.key === conditionKey(refused))?.detail ?? "", /not allowed/u)

    const injected = conditionRef({ check: "command", target: "git status; rm -rf /tmp" })
    await blockedOnCondition(db, "foc-cmd-inject", injected, "等一个注入尝试")
    const injectedResult = await evaluatePendingConditions(db, { runCommand: async () => 0, now: new Date(BASE) })
    assert.equal(injectedResult.states.find((state) => state.key === conditionKey(injected))?.detail, "refused-target")
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a pushed signal never rewrites a condition the cache has not seen", () => {
  const db = openMemoryDb(":memory:")
  try {
    const states = markConditionSignal(db, "deploy")
    assert.equal(states.length, 1)
    assert.equal(states[0]?.met, true)
    assert.deepEqual(markConditionSignal(db, ""), [])
    const ref = conditionRef({ check: "signal", target: "deploy" })
    assert.equal(resolveRef(db, ref, BASE).met, true)
    assert.equal(resolveRef(db, conditionRef({ check: "signal", target: "other" }), BASE).met, false)
  } finally {
    db.close()
  }
})

test("probing is async while the resolver stays a synchronous read", async () => {
  const dir = home()
  const db = openMemoryDb(":memory:")
  try {
    const ref = conditionRef({ check: "file", target: path.join(dir, "missing") })
    await blockedOnCondition(db, "foc-sync", ref, "等文件")
    const pending = evaluatePendingConditions(db, { now: new Date(BASE) })
    assert.equal(typeof (pending as Promise<unknown>).then, "function", "the probe writes back asynchronously")
    await pending
    const reading = resolveRef(db, ref, BASE)
    assert.equal(typeof (reading as unknown as Promise<unknown>).then, "undefined", "the resolver never returns a promise")
    assert.equal(reading.met, false)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

interface QuietScheduler {
  scheduler: ReturnType<typeof createScheduler>
  logs: string[]
}

function quietScheduler(items: FocusItem[], extra: Partial<SchedulerDeps> = {}): QuietScheduler {
  const logs: string[] = []
  const deps: SchedulerDeps = {
    now: () => Date.now(),
    listFocus: () => items,
    resolveRef: (ref) => ({
      kind: ref.kind,
      id: ref.kind === "user" ? ref.note : ref.kind === "signal" ? ref.name : ref.id,
      met: false,
      detail: "unmet",
    }),
    turnRunning: () => false,
    jobRunning: () => false,
    budget: () => schedulerBudgetState(0, 0, 0),
    start: () => false,
    log: (line) => {
      logs.push(line)
    },
    readAttempts: () => 0,
    writeAttempts: () => {},
    markExhausted: () => {},
    ...extra,
  }
  const built = createScheduler(deps, { tickMs: 60_000, cooldownMs: 0, debounceMs: 0 })
  return { scheduler: built, logs }
}

test("the earliest due signal is the one the scheduler watches", () => {
  const soon = new Date(BASE + 30_000).toISOString()
  const later = new Date(BASE + 90_000).toISOString()
  const items: FocusItem[] = [
    { id: "foc-late", text: "晚点", state: "blocked", updatedAt: "", blockedBy: [{ kind: "signal", name: "b", until: later }] },
    { id: "foc-soon", text: "早点", state: "blocked", updatedAt: "", blockedBy: [{ kind: "signal", name: "a", until: soon }] },
    { id: "foc-done", text: "完结", state: "done", updatedAt: "", blockedBy: [{ kind: "signal", name: "c", until: new Date(BASE + 1).toISOString() }] },
  ]
  assert.equal(earliestSignalDue(items, BASE), BASE + 30_000)
  assert.equal(earliestSignalDue(items, BASE + 40_000), BASE + 90_000)
  assert.equal(earliestSignalDue([], BASE), null)
  assert.equal(earliestSignalDue(items, BASE + 100_000), null, "an overdue signal is the reconciler's job, not a wake")
})

test("a due signal wakes the scheduler before the polling interval elapses", async () => {
  const due = new Date(Date.now() + 30).toISOString()
  const items: FocusItem[] = [
    { id: "foc-due", text: "定时到点", state: "blocked", updatedAt: "", blockedBy: [{ kind: "signal", name: "schedule", until: due }] },
  ]
  const quiet = quietScheduler(items)
  try {
    quiet.scheduler.tick()
    assert.equal(quiet.scheduler.activity().ticksBySource.ticker, 1)
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.ok(
      quiet.scheduler.activity().ticksBySource.ticker >= 2,
      "the exact wake timer ticks the scheduler without waiting a whole interval",
    )
  } finally {
    quiet.scheduler.stop()
  }
})

test("the scheduler probes the pending conditions on every tick when the host wires the probe", async () => {
  let probes = 0
  const quiet = quietScheduler([], {
    probeConditions: async () => {
      probes += 1
      throw new Error("probe went wrong")
    },
  })
  try {
    quiet.scheduler.tick()
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(probes, 1)
    assert.equal(quiet.logs.some((line) => line.includes("could not probe the focus conditions")), true)
  } finally {
    quiet.scheduler.stop()
  }
})

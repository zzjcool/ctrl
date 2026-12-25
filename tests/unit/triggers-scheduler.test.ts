import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  createTriggerLeader,
  createTriggerScheduler,
} from "../../src/triggers/scheduler.ts"
import type {
  TriggerSchedulerDeps,
  TriggerSchedulerLeader,
  TriggerSchedulerLock,
  TriggerSchedulerTimers,
} from "../../src/triggers/scheduler.ts"
import type {
  TriggerProcessSummary,
  TriggerService,
} from "../../src/triggers/service-types.ts"
import { rmTreeSync } from "../support/scratch.ts"

function emptySummary(): TriggerProcessSummary {
  return { processed: 0, created: 0, skipped: 0, failed: 0, missed: 0 }
}

function summary(overrides: Partial<TriggerProcessSummary>): TriggerProcessSummary {
  return { ...emptySummary(), ...overrides }
}

interface FakeTimer {
  id: number
  delay: number
  fn: () => void
  cancelled: boolean
  fired: boolean
}

function createFakeTimers() {
  let nextId = 0
  const all: FakeTimer[] = []
  const api: TriggerSchedulerTimers = {
    after(ms, fn) {
      nextId += 1
      const timer: FakeTimer = {
        id: nextId,
        delay: ms,
        fn,
        cancelled: false,
        fired: false,
      }
      all.push(timer)
      return () => {
        timer.cancelled = true
      }
    },
  }
  const active = (): FakeTimer[] => all.filter((timer) => !timer.cancelled && !timer.fired)
  const latest = (): FakeTimer | undefined => active().at(-1)
  const fire = (timer: FakeTimer): void => {
    assert.equal(timer.cancelled, false)
    assert.equal(timer.fired, false)
    timer.fired = true
    timer.fn()
  }
  return { api, all, active, latest, fire }
}

type ProcessBehavior = (now: number) => TriggerProcessSummary | Promise<TriggerProcessSummary>

type RecoverBehavior = (now: number) => number | Promise<number>

function createFakeService(initialDue: number | null = null) {
  let due = initialDue
  let processBehavior: ProcessBehavior = () => emptySummary()
  let recoverBehavior: RecoverBehavior = () => 0
  const events: string[] = []
  const recoverCalls: number[] = []
  const processCalls: number[] = []
  const service: Pick<TriggerService, "processDue" | "nextDueAt" | "recoverInterrupted"> = {
    nextDueAt: () => due,
    recoverInterrupted: async (now?: number) => {
      const at = now ?? 0
      events.push(`recover:${at}`)
      recoverCalls.push(at)
      return await recoverBehavior(at)
    },
    processDue: async (now?: number) => {
      const at = now ?? 0
      events.push(`process:${at}`)
      processCalls.push(at)
      return await processBehavior(at)
    },
  }
  return {
    service,
    events,
    recoverCalls,
    processCalls,
    setDue(value: number | null): void {
      due = value
    },
    onProcess(fn: ProcessBehavior): void {
      processBehavior = fn
    },
    onRecover(fn: RecoverBehavior): void {
      recoverBehavior = fn
    },
  }
}

function createFakeLeader(mode: "acquire" | "contended") {
  let attempts = 0
  let releases = 0
  const lock: TriggerSchedulerLock = {
    release(): void {
      releases += 1
    },
  }
  const leader: TriggerSchedulerLeader = {
    tryAcquire() {
      attempts += 1
      return mode === "acquire" ? lock : undefined
    },
  }
  return {
    leader,
    lock,
    get attempts(): number {
      return attempts
    },
    get releases(): number {
      return releases
    },
  }
}

interface HarnessOptions {
  now?: number
  tickMs?: number
  paused?: boolean
  due?: number | null
  leader?: TriggerSchedulerLeader
}

function createHarness(options: HarnessOptions = {}) {
  let now = options.now ?? 1_000_000
  let paused = options.paused ?? false
  const timers = createFakeTimers()
  const fake = createFakeService(options.due === undefined ? null : options.due)
  const logs: string[] = []
  const deps: TriggerSchedulerDeps = {
    service: fake.service,
    now: () => now,
    timers: timers.api,
    getTickMs: () => options.tickMs ?? 60_000,
    isPaused: () => paused,
    ...(options.leader === undefined ? {} : { leader: options.leader }),
    log: (line: string) => {
      logs.push(line)
    },
  }
  const scheduler = createTriggerScheduler(deps)
  return {
    scheduler,
    fake,
    timers,
    logs,
    clock: {
      now: () => now,
      set(value: number): void {
        now = value
      },
      advance(ms: number): void {
        now += ms
      },
    },
    setPaused(value: boolean): void {
      paused = value
    },
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve)
  })
}

test("start recovers interrupted runs before the first tick", async () => {
  const h = createHarness()
  let resolveRecover: (value: number) => void = () => {}
  const pending = new Promise<number>((resolve) => {
    resolveRecover = resolve
  })
  try {
    h.fake.onRecover(() => pending)
    h.fake.onProcess(() => summary({ processed: 1, created: 1 }))
    h.scheduler.start()
    assert.deepEqual(h.fake.events, [`recover:${h.clock.now()}`])
    assert.equal(h.fake.processCalls.length, 0)
    assert.equal(h.scheduler.stats().ticks, 0)
    resolveRecover(2)
    await flush()
    assert.deepEqual(h.fake.events, [
      `recover:${h.clock.now()}`,
      `process:${h.clock.now()}`,
    ])
    assert.equal(h.scheduler.stats().ticks, 1)
    assert.equal(h.scheduler.stats().created, 1)
    assert.equal(h.scheduler.stats().lastDispatchAt, h.clock.now())
  } finally {
    h.scheduler.stop()
  }
})

test("tick processes due triggers and arms timers at the nearer of due and tick interval", async () => {
  const start = 1_000_000
  const h = createHarness({ now: start, tickMs: 60_000, due: start + 5_000 })
  try {
    h.fake.onProcess(() => summary({ processed: 1, created: 1 }))
    h.scheduler.start()
    await flush()
    assert.equal(h.fake.processCalls.length, 1)
    const firstTimer = h.timers.latest()
    assert.ok(firstTimer)
    assert.equal(firstTimer.delay, 5_000)
    assert.equal(h.timers.all.length, 1)
    h.clock.set(start + 5_000)
    h.fake.setDue(start + 7_000)
    h.timers.fire(firstTimer)
    await flush()
    assert.deepEqual(h.fake.processCalls, [start, start + 5_000])
    const secondTimer = h.timers.latest()
    assert.ok(secondTimer)
    assert.notEqual(secondTimer.id, firstTimer.id)
    assert.equal(secondTimer.delay, 2_000)
    h.clock.set(start + 7_000)
    h.fake.setDue(start + 100_000)
    h.fake.onProcess(() => summary({ processed: 2, created: 1, skipped: 1 }))
    h.timers.fire(secondTimer)
    await flush()
    assert.deepEqual(h.fake.processCalls, [start, start + 5_000, start + 7_000])
    const thirdTimer = h.timers.latest()
    assert.ok(thirdTimer)
    assert.equal(thirdTimer.delay, 60_000)
    const stats = h.scheduler.stats()
    assert.equal(stats.ticks, 3)
    assert.equal(stats.processed, 4)
    assert.equal(stats.created, 3)
    assert.equal(stats.skipped, 1)
    assert.equal(stats.lastDispatchAt, start + 7_000)
    h.fake.setDue(null)
    h.timers.fire(thirdTimer)
    await flush()
    const fourthTimer = h.timers.latest()
    assert.ok(fourthTimer)
    assert.equal(fourthTimer.delay, 60_000)
  } finally {
    h.scheduler.stop()
  }
})

test("paused triggers skip processDue and still arm the regular tick timer", async () => {
  const start = 2_000_000
  const h = createHarness({
    now: start,
    tickMs: 60_000,
    paused: true,
    due: start + 1_000,
  })
  try {
    h.fake.onProcess(() => summary({ processed: 1, created: 1 }))
    h.scheduler.start()
    await flush()
    assert.deepEqual(h.fake.recoverCalls, [start])
    assert.equal(h.fake.processCalls.length, 0)
    assert.equal(h.scheduler.stats().ticks, 1)
    assert.equal(h.scheduler.stats().lastSkipReason, "paused")
    const timer = h.timers.latest()
    assert.ok(timer)
    assert.equal(timer.delay, 60_000)
    const result = await h.scheduler.tick()
    assert.equal(result, false)
    assert.equal(h.fake.processCalls.length, 0)
    assert.equal(h.scheduler.stats().ticks, 2)
    assert.equal(h.scheduler.stats().lastSkipReason, "paused")
    h.setPaused(false)
    h.fake.setDue(start)
    const resumed = await h.scheduler.tick()
    assert.equal(resumed, true)
    assert.deepEqual(h.fake.processCalls, [start])
    assert.equal(h.scheduler.stats().processed, 1)
  } finally {
    h.scheduler.stop()
  }
})

test("concurrent tick calls are single-flight and the second returns false", async () => {
  const h = createHarness({ now: 3_000_000 })
  let resolveProcess: (value: TriggerProcessSummary) => void = () => {}
  const pending = new Promise<TriggerProcessSummary>((resolve) => {
    resolveProcess = resolve
  })
  try {
    h.fake.onProcess(() => pending)
    const first = h.scheduler.tick()
    const second = h.scheduler.tick()
    assert.equal(await second, false)
    assert.equal(h.fake.processCalls.length, 1)
    assert.equal(h.scheduler.stats().ticks, 1)
    resolveProcess(summary({ processed: 1, created: 1 }))
    assert.equal(await first, true)
    assert.equal(h.scheduler.stats().processed, 1)
    assert.equal(h.scheduler.stats().lastDispatchAt, h.clock.now())
    assert.equal(h.timers.all.length, 0)
  } finally {
    h.scheduler.stop()
  }
})

test("notify wakes the scheduler with the minimum timer delay", async () => {
  const start = 4_000_000
  const h = createHarness({
    now: start,
    tickMs: 60_000,
    due: start + 600_000,
  })
  try {
    h.fake.onProcess(() => emptySummary())
    h.scheduler.start()
    await flush()
    const initial = h.timers.latest()
    assert.ok(initial)
    assert.equal(initial.delay, 60_000)
    h.scheduler.notify()
    assert.equal(initial.cancelled, true)
    const immediate = h.timers.latest()
    assert.ok(immediate)
    assert.notEqual(immediate.id, initial.id)
    assert.equal(immediate.delay, 50)
  } finally {
    h.scheduler.stop()
  }
})

test("stop cancels the armed timer and releases the leader lock once", async () => {
  const start = 5_000_000
  const leader = createFakeLeader("acquire")
  const h = createHarness({
    now: start,
    tickMs: 30_000,
    due: start + 5_000,
    leader: leader.leader,
  })
  try {
    h.fake.onProcess(() => summary({ processed: 1, created: 1 }))
    h.scheduler.start()
    await flush()
    assert.equal(leader.attempts, 1)
    assert.equal(leader.releases, 0)
    const timer = h.timers.latest()
    assert.ok(timer)
    assert.equal(timer.cancelled, false)
    h.scheduler.stop()
    assert.equal(timer.cancelled, true)
    assert.equal(leader.releases, 1)
    assert.equal(h.timers.active().length, 0)
    assert.equal(await h.scheduler.tick(), false)
    assert.equal(h.fake.processCalls.length, 1)
    h.scheduler.stop()
    assert.equal(leader.releases, 1)
    h.scheduler.start()
    await flush()
    assert.equal(leader.attempts, 1)
    assert.equal(h.timers.all.length, 1)
  } finally {
    h.scheduler.stop()
  }
})

test("leader contention leaves the scheduler idle until a lock is available", async () => {
  const start = 6_000_000
  const leader = createFakeLeader("contended")
  const h = createHarness({
    now: start,
    tickMs: 30_000,
    due: start,
    leader: leader.leader,
  })
  try {
    h.fake.onProcess(() => summary({ processed: 1, created: 1 }))
    h.scheduler.start()
    await flush()
    assert.equal(leader.attempts, 1)
    assert.equal(h.fake.recoverCalls.length, 0)
    assert.equal(h.fake.processCalls.length, 0)
    assert.equal(h.timers.all.length, 0)
    assert.equal(h.scheduler.stats().ticks, 0)
    assert.equal(h.logs.some((line) => line.includes("not the leader")), true)
    assert.equal(await h.scheduler.tick(), false)
    assert.equal(leader.attempts, 2)
    assert.equal(h.fake.processCalls.length, 0)
    assert.equal(h.timers.all.length, 0)
    assert.equal(h.scheduler.stats().lastSkipReason, "not-leader")
    assert.equal(h.scheduler.stats().ticks, 1)
  } finally {
    h.scheduler.stop()
  }
})

test("createTriggerLeader uses an exclusive file lock and recovers stale dead PIDs", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctrl-trigger-leader-"))
  const lockPath = join(dir, "triggers-scheduler.lock")
  try {
    const first = createTriggerLeader(dir)
    const second = createTriggerLeader(dir)
    const held = first.tryAcquire()
    assert.ok(held)
    assert.equal(existsSync(lockPath), true)
    assert.equal(readFileSync(lockPath, "utf8").trim(), String(process.pid))
    assert.equal(second.tryAcquire(), undefined)
    assert.equal(first.tryAcquire(), undefined)
    assert.equal(readFileSync(lockPath, "utf8").trim(), String(process.pid))
    held.release()
    assert.equal(existsSync(lockPath), false)
    held.release()
    assert.equal(existsSync(lockPath), false)
    const reacquired = second.tryAcquire()
    assert.ok(reacquired)
    assert.equal(readFileSync(lockPath, "utf8").trim(), String(process.pid))
    reacquired.release()
    assert.equal(existsSync(lockPath), false)
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
      encoding: "utf8",
    })
    assert.equal(dead.status, 0)
    const deadPid = Number(dead.stdout.trim())
    assert.ok(Number.isInteger(deadPid) && deadPid > 0 && deadPid !== process.pid)
    writeFileSync(lockPath, `${deadPid}\n`)
    const recovered = second.tryAcquire()
    assert.ok(recovered)
    assert.equal(readFileSync(lockPath, "utf8").trim(), String(process.pid))
    recovered.release()
    assert.equal(existsSync(lockPath), false)
    writeFileSync(lockPath, "not-a-pid\n")
    const malformed = second.tryAcquire()
    assert.ok(malformed)
    assert.equal(readFileSync(lockPath, "utf8").trim(), String(process.pid))
    malformed.release()
    assert.equal(existsSync(lockPath), false)
  } finally {
    rmSync(lockPath, { force: true })
    rmTreeSync(dir)
  }
})

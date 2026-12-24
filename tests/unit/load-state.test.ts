import assert from "node:assert/strict"
import { test } from "node:test"
import {
  MAX_AUTO_RETRIES,
  RETRY_DELAYS_MS,
  classifyLoadError,
  createRecoveryController,
  retryDelayFor,
} from "../../src/web/public/load-state.js"

interface Scheduled {
  id: number
  run: () => void
  ms: number
  cleared: boolean
}

function timers() {
  const list: Scheduled[] = []
  let next = 1
  return {
    list,
    setTimeout(run: () => void, ms: number) {
      const id = next
      next += 1
      list.push({ id, run, ms, cleared: false })
      return id
    },
    clearTimeout(id: number) {
      const found = list.find((entry) => entry.id === id)
      if (found) found.cleared = true
    },
    fire(ms?: number) {
      const ready = list.filter((entry) => !entry.cleared && (ms === undefined || entry.ms === ms))
      for (const entry of ready) {
        entry.cleared = true
        entry.run()
      }
    },
    active() {
      return list.filter((entry) => !entry.cleared)
    },
  }
}

function failure(message: string, status?: number, code?: string): Error {
  const error = new Error(message) as Error & { status?: number; code?: string }
  if (status !== undefined) error.status = status
  if (code !== undefined) error.code = code
  return error
}

test("retry delays grow 1s, 2s, 4s, 8s and then stop", () => {
  assert.deepEqual(RETRY_DELAYS_MS, [1000, 2000, 4000, 8000])
  assert.equal(MAX_AUTO_RETRIES, 4)
  assert.equal(retryDelayFor(1), 1000)
  assert.equal(retryDelayFor(2), 2000)
  assert.equal(retryDelayFor(3), 4000)
  assert.equal(retryDelayFor(4), 8000)
  assert.equal(retryDelayFor(5), null)
  assert.equal(retryDelayFor(0), null)
  assert.equal(retryDelayFor(2, [50, 75]), 75)
  assert.equal(retryDelayFor(3, [50, 75]), null)
})

test("errors classify auth, offline, missing, forbidden, transient and rejected separately", () => {
  assert.equal(classifyLoadError(failure("no", 401)).kind, "unauthorized")
  assert.equal(classifyLoadError(failure("no", 401)).retryable, false)
  assert.equal(classifyLoadError(failure("no", 503)).kind, "transient")
  assert.equal(classifyLoadError(failure("no", 503)).retryable, true)
  assert.equal(classifyLoadError(failure("no", 502)).retryable, true)
  assert.equal(classifyLoadError(failure("no", 408)).retryable, true)
  assert.equal(classifyLoadError(failure("no", 429)).retryable, true)
  assert.equal(classifyLoadError(failure("no", 404)).kind, "missing")
  assert.equal(classifyLoadError(failure("no", 404)).retryable, false)
  assert.equal(classifyLoadError(failure("no", 403)).kind, "forbidden")
  assert.equal(classifyLoadError(failure("no", 400)).kind, "rejected")
  assert.equal(classifyLoadError(failure("no", 400)).retryable, false)
  assert.equal(classifyLoadError(new TypeError("Failed to fetch")).kind, "transient")
  assert.equal(classifyLoadError(failure("请求超时：20 秒内未收到响应", undefined, "timeout")).code, "timeout")
  assert.equal(classifyLoadError(failure("请求超时：20 秒内未收到响应", undefined, "timeout")).retryable, true)
  assert.equal(classifyLoadError(failure("no", 503), false).kind, "offline")
  assert.equal(classifyLoadError(failure("no", 401), false).kind, "unauthorized")
})

test("retryable failures back off, call the retry callback and clear on success", () => {
  const fake = timers()
  const retries: boolean[] = []
  let now = 0
  const snapshots: Array<Record<string, unknown>> = []
  const controller = createRecoveryController({
    timers: fake,
    now: () => now,
    onChange: (snapshot: Record<string, unknown>) => snapshots.push(snapshot),
    onRetry: (meta: { manual: boolean }) => retries.push(meta.manual),
  })
  controller.begin()
  assert.equal(controller.snapshot().phase, "loading")
  const first = controller.fail(failure("HTTP 503", 503), { hasContent: false })
  assert.equal(first.phase, "retrying")
  assert.equal(first.attempts, 1)
  assert.equal(first.nextRetryAt, 1000)
  assert.equal(fake.active().length, 1)
  assert.equal(fake.active()[0]?.ms, 1000)
  now = 1000
  fake.fire(1000)
  assert.deepEqual(retries, [false], "the scheduled timer wakes the retry path")
  const second = controller.fail(failure("HTTP 503", 503), { hasContent: false })
  assert.equal(second.attempts, 2)
  assert.equal(second.nextRetryAt, 3000)
  assert.equal(fake.active()[0]?.ms, 2000)
  const succeeded = controller.succeed()
  assert.equal(succeeded.phase, "idle")
  assert.equal(succeeded.attempts, 0)
  assert.equal(fake.active().length, 0, "success cancels the pending backoff")
  assert.ok(snapshots.length >= 4)
})

test("automatic retries stop after the budget and manual retry restarts the cycle", () => {
  const fake = timers()
  const retries: boolean[] = []
  const controller = createRecoveryController({
    timers: fake,
    delays: [1000, 2000],
    onRetry: (meta: { manual: boolean }) => retries.push(meta.manual),
  })
  controller.begin()
  assert.equal(controller.fail(failure("HTTP 503", 503), { hasContent: false }).phase, "retrying")
  assert.equal(controller.fail(failure("HTTP 503", 503), { hasContent: false }).phase, "retrying")
  const exhausted = controller.fail(failure("HTTP 503", 503), { hasContent: false })
  assert.equal(exhausted.phase, "failed")
  assert.equal(exhausted.attempts, 3)
  assert.equal(fake.active().length, 0, "a failed state does not keep an automatic timer")
  fake.fire()
  assert.deepEqual(retries, [], "no retry callback runs after exhaustion")
  assert.equal(controller.retryNow(), true)
  assert.deepEqual(retries, [true], "manual retry runs immediately")
  assert.equal(controller.snapshot().phase, "retrying")
  assert.equal(controller.snapshot().attempts, 0, "a manual retry gives the auto budget back")
})

test("non-retryable failures go straight to failed with their code and detail", () => {
  const fake = timers()
  const retries: boolean[] = []
  const controller = createRecoveryController({ timers: fake, onRetry: (meta: { manual: boolean }) => retries.push(meta.manual) })
  controller.begin()
  const missing = controller.fail(failure("HTTP 404", 404), { hasContent: true })
  assert.equal(missing.phase, "failed")
  assert.equal(missing.kind, "missing")
  assert.equal(missing.hasContent, true)
  assert.equal(missing.status, 404)
  assert.equal(fake.active().length, 0)
  assert.deepEqual(retries, [])
})

test("unauthorized never retries and ignores manual retry", () => {
  const fake = timers()
  const retries: boolean[] = []
  const controller = createRecoveryController({ timers: fake, onRetry: (meta: { manual: boolean }) => retries.push(meta.manual) })
  controller.begin()
  const locked = controller.fail(failure("HTTP 401", 401), { hasContent: false })
  assert.equal(locked.phase, "unauthorized")
  assert.equal(fake.active().length, 0)
  assert.equal(controller.retryNow(), false)
  assert.deepEqual(retries, [])
})

test("offline waits for online and then retries immediately", () => {
  const fake = timers()
  const retries: Array<{ manual: boolean }> = []
  const controller = createRecoveryController({ timers: fake, onRetry: (meta: { manual: boolean }) => retries.push(meta) })
  controller.begin()
  const offline = controller.fail(failure("Failed to fetch"), { hasContent: true })
  assert.equal(offline.phase, "retrying", "online is not marked false")
  assert.equal(fake.active().length, 1, "a transient network failure backs off")
  controller.setOnline(false)
  assert.equal(controller.snapshot().phase, "offline")
  assert.equal(controller.snapshot().hasContent, true)
  assert.equal(fake.active().length, 0, "offline stops burning retries")
  controller.setOnline(false)
  assert.equal(retries.length, 0)
  controller.setOnline(true)
  assert.equal(controller.snapshot().phase, "retrying")
  assert.deepEqual(retries, [{ manual: false }], "online resumes the load immediately")
})

test("offline classification comes from the online flag and preserves content", () => {
  const fake = timers()
  const controller = createRecoveryController({ timers: fake, online: false })
  controller.begin()
  assert.equal(controller.snapshot().phase, "offline")
  assert.equal(controller.snapshot().kind, "offline")
  const failed = controller.fail(failure("HTTP 503", 503), { hasContent: true })
  assert.equal(failed.phase, "offline")
  assert.equal(failed.hasContent, true)
  assert.equal(fake.active().length, 0)
})

test("setDelays validates input and dispose clears a pending retry timer", () => {
  const fake = timers()
  const controller = createRecoveryController({ timers: fake })
  assert.equal(controller.setDelays([]), false)
  assert.equal(controller.setDelays([10, -1]), false)
  assert.equal(controller.setDelays(["x"] as unknown as number[]), false)
  assert.equal(controller.setDelays([40, 80]), true)
  controller.begin()
  controller.fail(failure("HTTP 503", 503), { hasContent: false })
  assert.equal(fake.active()[0]?.ms, 40)
  controller.dispose()
  assert.equal(fake.active().length, 0)
})

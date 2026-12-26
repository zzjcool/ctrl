const DEFAULT_TIME_PATH = "/api/v1/time"
const DEFAULT_SYNC_MS = 45_000
const DEFAULT_JITTER_MS = 15_000
const MIN_SYNC_MS = 30_000
const MAX_SYNC_MS = 60_000
const DEFAULT_RETRY_MS = 5_000
const DEFAULT_RETRY_MAX_MS = 60_000
const DEFAULT_TIMEOUT_MS = 5_000
const DEFAULT_MAX_RTT_MS = 5_000
const DEFAULT_CALIBRATION_MS = 1_000
const OUTLIER_OFFSET_MS = 3_000
const SAMPLE_WINDOW = 5
const FAST_TICK_MS = 100
const SECOND_TICK_MS = 1_000

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function parseServerMs(payload) {
  const direct = finiteNumber(payload)
  if (direct !== null) return direct
  if (!payload || typeof payload !== "object") return null
  for (const key of ["nowMs", "epochMs", "serverMs", "serverNow", "now"]) {
    const value = payload[key]
    const ms = finiteNumber(value)
    if (ms !== null) return ms
    if (typeof value === "string" && value !== "") {
      const parsed = Date.parse(value)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return null
}

function medianOf(values) {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[middle]
  return (sorted[middle - 1] + sorted[middle]) / 2
}

function viewOf(options) {
  if (options && options.window) return options.window
  if (typeof window !== "undefined") return window
  return null
}

function documentOf(options) {
  if (options && Object.prototype.hasOwnProperty.call(options, "document")) return options.document
  if (typeof document !== "undefined") return document
  return null
}

function defaultMono() {
  if (typeof performance !== "undefined" && performance && typeof performance.now === "function") return performance.now()
  return Date.now()
}

function reducedMotionOf(host, options) {
  if (options && typeof options.reducedMotion === "boolean") return options.reducedMotion
  if (!host || typeof host.matchMedia !== "function") return false
  try {
    const query = host.matchMedia("(prefers-reduced-motion: reduce)")
    return Boolean(query && query.matches === true)
  } catch {
    return false
  }
}

export function createTimeSync(options = {}) {
  const host = viewOf(options)
  const doc = documentOf(options)
  const nowSource = typeof options.now === "function" ? options.now : () => Date.now()
  const monoSource = typeof options.mono === "function" ? options.mono : defaultMono
  const fetchSource =
    typeof options.fetch === "function"
      ? options.fetch
      : typeof fetch === "function"
        ? (path, init) => fetch(path, init)
        : null
  const randomSource = typeof options.random === "function" ? options.random : Math.random
  const path = typeof options.path === "string" && options.path !== "" ? options.path : DEFAULT_TIME_PATH
  const syncMs = finiteNumber(options.intervalMs) ?? DEFAULT_SYNC_MS
  const jitterMs = finiteNumber(options.jitterMs) ?? DEFAULT_JITTER_MS
  const retryMs = finiteNumber(options.retryMs) ?? DEFAULT_RETRY_MS
  const retryMaxMs = finiteNumber(options.retryMaxMs) ?? DEFAULT_RETRY_MAX_MS
  const timeoutMs = finiteNumber(options.timeoutMs) ?? DEFAULT_TIMEOUT_MS
  const maxRttMs = finiteNumber(options.maxRttMs) ?? DEFAULT_MAX_RTT_MS
  const calibrationMs = finiteNumber(options.calibrationMs) ?? DEFAULT_CALIBRATION_MS
  const setTimer =
    (options.setTimeout && typeof options.setTimeout === "function"
      ? options.setTimeout
      : host && typeof host.setTimeout === "function"
        ? host.setTimeout.bind(host)
        : typeof setTimeout === "function"
          ? setTimeout
          : null)
  const clearTimer =
    (options.clearTimeout && typeof options.clearTimeout === "function"
      ? options.clearTimeout
      : host && typeof host.clearTimeout === "function"
        ? host.clearTimeout.bind(host)
        : typeof clearTimeout === "function"
          ? clearTimeout
          : null)

  let started = false
  let destroyed = false
  let monoLocked = false
  let monoBase = 0
  let wallBase = 0
  let offset = 0
  let ramp = null
  let samples = []
  let outlierStreak = 0
  let rttMs = null
  let uncertaintyMs = null
  let syncCount = 0
  let failures = 0
  let lastSyncAt = 0
  let lastError = ""
  let pendingSync = null
  let syncTimer = null
  let tickTimer = null
  let tickCount = 0
  let lastTickAt = 0
  let nextSubscriberId = 1
  const subscribers = new Map()

  function monoNow() {
    const value = Number(monoSource())
    return Number.isFinite(value) ? value : 0
  }

  function rawNow() {
    if (!monoLocked) return nowSource()
    return wallBase + (monoNow() - monoBase)
  }

  function effectiveOffset(monoMs) {
    if (ramp === null) return offset
    const span = ramp.end - ramp.start
    if (span <= 0 || monoMs >= ramp.end) {
      offset = ramp.to
      ramp = null
      return offset
    }
    if (monoMs <= ramp.start) return ramp.from
    const progress = (monoMs - ramp.start) / span
    return ramp.from + (ramp.to - ramp.from) * progress
  }

  function now() {
    if (!monoLocked) return nowSource()
    return rawNow() + effectiveOffset(monoNow())
  }

  function targetOffset() {
    if (ramp !== null) return ramp.to
    return offset
  }

  function hidden() {
    if (!doc) return false
    return doc.hidden === true || doc.visibilityState === "hidden"
  }

  function rescheduleTick() {
    if (tickTimer !== null && clearTimer) {
      clearTimer(tickTimer)
      tickTimer = null
    }
    if (!started || destroyed || hidden() || subscribers.size === 0 || !setTimer) return
    const value = now()
    const fast = hasFastSubscriber()
    const step = fast ? FAST_TICK_MS : SECOND_TICK_MS
    const remainder = ((value % step) + step) % step
    let delay = step - remainder
    if (delay < 1) delay = step
    tickTimer = setTimer(() => {
      tickTimer = null
      if (!started || destroyed || hidden()) return
      const current = now()
      emitTick(current)
      rescheduleTick()
    }, delay)
  }

  function hasFastSubscriber() {
    for (const entry of subscribers.values()) if (entry.fast) return true
    return false
  }

  function emitTick(at) {
    tickCount += 1
    lastTickAt = at
    for (const entry of [...subscribers.values()]) {
      try {
        entry.fn(at)
      } catch {}
    }
  }

  function clearSyncTimer() {
    if (syncTimer !== null && clearTimer) {
      clearTimer(syncTimer)
      syncTimer = null
    }
  }

  function scheduleSync(delay) {
    clearSyncTimer()
    if (!started || destroyed || hidden() || !setTimer) return
    const wait = Math.max(0, Math.round(delay))
    syncTimer = setTimer(() => {
      syncTimer = null
      void syncNow({ force: true, reschedule: false }).finally(() => {
        if (started && !destroyed) scheduleSync(nextDelay())
      })
    }, wait)
  }

  function nextDelay() {
    if (failures > 0) {
      const grown = Math.min(retryMaxMs, retryMs * 2 ** Math.min(failures - 1, 6))
      return grown + Math.max(0, jitterMs * 0.2) * randomSource()
    }
    const spread = (randomSource() * 2 - 1) * jitterMs
    const raw = syncMs + spread
    if (syncMs === DEFAULT_SYNC_MS && jitterMs === DEFAULT_JITTER_MS) {
      return Math.min(MAX_SYNC_MS, Math.max(MIN_SYNC_MS, raw))
    }
    return Math.max(0, raw)
  }

  function setOffsetTarget(next, rtt, immediate) {
    const mono = monoNow()
    const current = effectiveOffset(mono)
    const delta = next - current
    if (Math.abs(delta) < 0.5) {
      offset = next
      ramp = null
      rescheduleTick()
      return
    }
    const instant = immediate === true || reducedMotionOf(host, options)
    const duration = instant ? 0 : Math.abs(delta) <= calibrationMs ? calibrationMs : Math.abs(delta)
    if (duration <= 0) {
      offset = next
      ramp = null
      rescheduleTick()
      return
    }
    offset = current
    ramp = { from: current, to: next, start: mono, end: mono + duration }
    rescheduleTick()
  }

  function applySample(sample) {
    if (samples.length === 0) {
      samples = [sample]
      outlierStreak = 0
      rttMs = sample.rtt
      uncertaintyMs = sample.rtt / 2
      offset = 0
      const baseMono = sample.endedMono
      const baseWall = sample.t0 + sample.rtt
      monoLocked = true
      monoBase = baseMono
      wallBase = baseWall
      syncCount += 1
      lastSyncAt = now()
      setOffsetTarget(sample.offset, sample.rtt, false)
      return true
    }
    const previous = targetOffset()
    if (Math.abs(sample.offset - previous) > OUTLIER_OFFSET_MS) {
      outlierStreak += 1
      if (outlierStreak < 2) return false
      samples = []
      outlierStreak = 0
    } else {
      outlierStreak = 0
    }
    samples.push(sample)
    while (samples.length > SAMPLE_WINDOW) samples.shift()
    rttMs = sample.rtt
    uncertaintyMs = sample.rtt / 2
    syncCount += 1
    lastSyncAt = now()
    setOffsetTarget(sample.offset, sample.rtt, false)
    return true
  }

  async function fetchSample() {
    if (typeof fetchSource !== "function") throw new Error("time sync fetch unavailable")
    const t0Mono = monoNow()
    const t0 = rawNow()
    let controller = null
    if (typeof AbortController === "function") {
      try {
        controller = new AbortController()
      } catch {
        controller = null
      }
    }
    let timeoutId = null
    let timedOut = false
    const timeoutError = new Promise((_, reject) => {
      if (!setTimer) return
      timeoutId = setTimer(() => {
        timedOut = true
        if (controller) {
          try {
            controller.abort()
          } catch {}
        }
        reject(new Error("time sync timeout"))
      }, timeoutMs)
    })
    let response = null
    let payload = null
    try {
      const init = { cache: "no-store", headers: { accept: "application/json" } }
      if (controller) init.signal = controller.signal
      const request = Promise.resolve(fetchSource(path, init))
      response = await Promise.race([request, timeoutError])
      if (!response || response.ok === false || (typeof response.status === "number" && response.status >= 400)) {
        throw new Error(`time sync http ${response && response.status !== undefined ? response.status : "error"}`)
      }
      if (typeof response.json === "function") {
        payload = await Promise.race([response.json(), timeoutError])
      } else if (typeof response.text === "function") {
        const raw = await Promise.race([response.text(), timeoutError])
        payload = JSON.parse(raw)
      } else {
        payload = response
      }
    } finally {
      if (timeoutId !== null && clearTimer) clearTimer(timeoutId)
    }
    if (timedOut) throw new Error("time sync timeout")
    const serverMs = parseServerMs(payload)
    if (serverMs === null) throw new Error("time sync payload missing server time")
    const endedMono = monoNow()
    const rtt = Math.max(0, endedMono - t0Mono)
    if (rtt > maxRttMs) throw new Error(`time sync rtt ${Math.round(rtt)}ms rejected`)
    const t1 = monoLocked ? rawNow() : t0 + rtt
    const offsetSample = serverMs - (t0 + t1) / 2
    return { offset: offsetSample, rtt, t0, endedMono }
  }

  async function runSync() {
    try {
      const sample = await fetchSample()
      const applied = applySample(sample)
      if (applied) {
        failures = 0
        lastError = ""
      } else {
        lastError = "time sync outlier discarded"
      }
      return applied
    } catch (error) {
      failures += 1
      lastError = error instanceof Error ? error.message : String(error)
      return false
    }
  }

  function syncNow(syncOptions = {}) {
    if (destroyed) return Promise.resolve(false)
    if (hidden() && syncOptions.allowHidden !== true) return Promise.resolve(false)
    if (pendingSync !== null) return pendingSync
    const run = runSync().finally(() => {
      pendingSync = null
      if (started && !destroyed && syncOptions.reschedule !== false) scheduleSync(nextDelay())
    })
    pendingSync = run
    return run
  }

  function onVisibilityChange() {
    if (destroyed) return
    if (hidden()) {
      clearSyncTimer()
      if (tickTimer !== null && clearTimer) {
        clearTimer(tickTimer)
        tickTimer = null
      }
      return
    }
    clearSyncTimer()
    const settle = pendingSync !== null ? pendingSync : syncNow({ force: true, reschedule: false })
    Promise.resolve(settle).finally(() => {
      if (destroyed || hidden()) return
      const current = now()
      emitTick(current)
      rescheduleTick()
      scheduleSync(nextDelay())
    })
  }

  function onOnline() {
    if (destroyed) return
    void syncNow({ force: true })
  }

  function start() {
    if (started || destroyed) return api
    started = true
    if (doc && typeof doc.addEventListener === "function") doc.addEventListener("visibilitychange", onVisibilityChange)
    if (host && typeof host.addEventListener === "function") host.addEventListener("online", onOnline)
    if (!hidden()) {
      void syncNow({ force: true })
      rescheduleTick()
    }
    return api
  }

  function stop() {
    started = false
    clearSyncTimer()
    if (tickTimer !== null && clearTimer) {
      clearTimer(tickTimer)
      tickTimer = null
    }
    if (doc && typeof doc.removeEventListener === "function") doc.removeEventListener("visibilitychange", onVisibilityChange)
    if (host && typeof host.removeEventListener === "function") host.removeEventListener("online", onOnline)
    return api
  }

  function subscribe(fn, subscribeOptions = {}) {
    if (typeof fn !== "function") return () => {}
    const id = nextSubscriberId
    nextSubscriberId += 1
    subscribers.set(id, { fn, fast: subscribeOptions.fast === true })
    rescheduleTick()
    return () => {
      if (!subscribers.has(id)) return
      subscribers.delete(id)
      if (subscribers.size === 0 && tickTimer !== null && clearTimer) {
        clearTimer(tickTimer)
        tickTimer = null
      } else if (subscribers.size > 0) {
        rescheduleTick()
      }
    }
  }

  function state() {
    const mono = monoNow()
    return {
      started,
      synced: monoLocked && syncCount > 0,
      monoLocked,
      syncedNow: now(),
      offsetMs: effectiveOffset(mono),
      targetOffsetMs: targetOffset(),
      rttMs,
      uncertaintyMs,
      syncCount,
      failures,
      lastSyncAt,
      lastError,
      syncing: pendingSync !== null,
      ramp: ramp === null ? null : { fromMs: ramp.from, toMs: ramp.to, remainingMs: Math.max(0, ramp.end - mono) },
      sampleCount: samples.length,
      subscribers: subscribers.size,
      tickCount,
      lastTickAt,
    }
  }

  function destroy() {
    stop()
    destroyed = true
    subscribers.clear()
    pendingSync = null
    samples = []
    ramp = null
    monoLocked = false
    syncCount = 0
    failures = 0
    return api
  }

  const api = {
    now,
    rawNow,
    start,
    stop,
    destroy,
    syncNow,
    subscribe,
    state,
    get synced() {
      return monoLocked && syncCount > 0
    },
  }
  return api
}

let shared = null

function ensureShared(options) {
  if (shared !== null) return shared
  const host = typeof window !== "undefined" ? window : null
  const doc = typeof document !== "undefined" ? document : null
  shared = createTimeSync({ ...(options && typeof options === "object" ? options : {}), window: host, document: doc })
  return shared
}

export function startTimeSync(options) {
  const instance = ensureShared(options)
  instance.start()
  return instance
}

export function stopTimeSync() {
  if (shared !== null) shared.stop()
}

export function resetTimeSync() {
  if (shared !== null) shared.destroy()
  shared = null
}

export function syncedNow() {
  if (shared === null) return Date.now()
  return shared.now()
}

export function syncTimeNow(options) {
  return ensureShared().syncNow(options)
}

export function subscribeTime(fn, options) {
  return ensureShared().subscribe(fn, options)
}

export function timeState() {
  return ensureShared().state()
}

export const timeTicker = {
  subscribe(fn, options) {
    return subscribeTime(fn, options)
  },
}

export { DEFAULT_TIME_PATH, parseServerMs, medianOf }

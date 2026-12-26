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

function createConfig(options) {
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
  return {
    options,
    host,
    doc,
    nowSource,
    monoSource,
    fetchSource,
    randomSource,
    path,
    syncMs,
    jitterMs,
    retryMs,
    retryMaxMs,
    timeoutMs,
    maxRttMs,
    calibrationMs,
    setTimer,
    clearTimer,
  }
}

function createCore(config) {
  return {
    ...config,
    started: false,
    destroyed: false,
    monoLocked: false,
    monoBase: 0,
    wallBase: 0,
    offset: 0,
    ramp: null,
    samples: [],
    outlierStreak: 0,
    rttMs: null,
    uncertaintyMs: null,
    syncCount: 0,
    failures: 0,
    lastSyncAt: 0,
    lastError: "",
    pendingSync: null,
    syncTimer: null,
    tickTimer: null,
    tickCount: 0,
    lastTickAt: 0,
    nextSubscriberId: 1,
    subscribers: new Map(),
    onVisibility: null,
    onOnline: null,
  }
}

function monoNow(core) {
  const value = Number(core.monoSource())
  return Number.isFinite(value) ? value : 0
}

function rawNow(core) {
  if (!core.monoLocked) return core.nowSource()
  return core.wallBase + (monoNow(core) - core.monoBase)
}

function effectiveOffset(core, monoMs) {
  if (core.ramp === null) return core.offset
  const span = core.ramp.end - core.ramp.start
  if (span <= 0 || monoMs >= core.ramp.end) {
    core.offset = core.ramp.to
    core.ramp = null
    return core.offset
  }
  if (monoMs <= core.ramp.start) return core.ramp.from
  const progress = (monoMs - core.ramp.start) / span
  return core.ramp.from + (core.ramp.to - core.ramp.from) * progress
}

function nowOf(core) {
  if (!core.monoLocked) return core.nowSource()
  return rawNow(core) + effectiveOffset(core, monoNow(core))
}

function targetOffset(core) {
  if (core.ramp !== null) return core.ramp.to
  return core.offset
}

function hiddenOf(core) {
  if (!core.doc) return false
  return core.doc.hidden === true || core.doc.visibilityState === "hidden"
}

function clearTickTimer(core) {
  if (core.tickTimer === null || !core.clearTimer) return
  core.clearTimer(core.tickTimer)
  core.tickTimer = null
}

function hasFastSubscriber(core) {
  for (const entry of core.subscribers.values()) if (entry.fast) return true
  return false
}

function emitTick(core, at) {
  core.tickCount += 1
  core.lastTickAt = at
  for (const entry of [...core.subscribers.values()]) {
    try {
      entry.fn(at)
    } catch {}
  }
}

function rescheduleTick(core) {
  clearTickTimer(core)
  if (!core.started || core.destroyed || hiddenOf(core) || core.subscribers.size === 0 || !core.setTimer) return
  const value = nowOf(core)
  const step = hasFastSubscriber(core) ? FAST_TICK_MS : SECOND_TICK_MS
  const remainder = ((value % step) + step) % step
  let delay = step - remainder
  if (delay < 1) delay = step
  core.tickTimer = core.setTimer(() => {
    core.tickTimer = null
    if (!core.started || core.destroyed || hiddenOf(core)) return
    emitTick(core, nowOf(core))
    rescheduleTick(core)
  }, delay)
}

function clearSyncTimer(core) {
  if (core.syncTimer === null || !core.clearTimer) return
  core.clearTimer(core.syncTimer)
  core.syncTimer = null
}

function nextDelay(core) {
  if (core.failures > 0) {
    const grown = Math.min(core.retryMaxMs, core.retryMs * 2 ** Math.min(core.failures - 1, 6))
    return grown + Math.max(0, core.jitterMs * 0.2) * core.randomSource()
  }
  const spread = (core.randomSource() * 2 - 1) * core.jitterMs
  const raw = core.syncMs + spread
  if (core.syncMs === DEFAULT_SYNC_MS && core.jitterMs === DEFAULT_JITTER_MS) {
    return Math.min(MAX_SYNC_MS, Math.max(MIN_SYNC_MS, raw))
  }
  return Math.max(0, raw)
}

function scheduleSync(core, delay) {
  clearSyncTimer(core)
  if (!core.started || core.destroyed || hiddenOf(core) || !core.setTimer) return
  const wait = Math.max(0, Math.round(delay))
  core.syncTimer = core.setTimer(() => {
    core.syncTimer = null
    void syncNow(core, { force: true, reschedule: false }).finally(() => {
      if (core.started && !core.destroyed) scheduleSync(core, nextDelay(core))
    })
  }, wait)
}

function setOffsetTarget(core, next, rtt, immediate) {
  const mono = monoNow(core)
  const current = effectiveOffset(core, mono)
  const delta = next - current
  if (Math.abs(delta) < 0.5) {
    core.offset = next
    core.ramp = null
    rescheduleTick(core)
    return
  }
  const instant = immediate === true || reducedMotionOf(core.host, core.options)
  const duration = instant ? 0 : Math.abs(delta) <= core.calibrationMs ? core.calibrationMs : Math.abs(delta)
  if (duration <= 0) {
    core.offset = next
    core.ramp = null
    rescheduleTick(core)
    return
  }
  core.offset = current
  core.ramp = { from: current, to: next, start: mono, end: mono + duration }
  rescheduleTick(core)
}

function applySample(core, sample) {
  if (core.samples.length === 0) {
    core.samples = [sample]
    core.outlierStreak = 0
    core.rttMs = sample.rtt
    core.uncertaintyMs = sample.rtt / 2
    core.offset = 0
    core.monoBase = sample.endedMono
    core.wallBase = sample.t0 + sample.rtt
    core.monoLocked = true
    core.syncCount += 1
    core.lastSyncAt = nowOf(core)
    setOffsetTarget(core, sample.offset, sample.rtt, false)
    return true
  }
  const previous = targetOffset(core)
  if (Math.abs(sample.offset - previous) > OUTLIER_OFFSET_MS) {
    core.outlierStreak += 1
    if (core.outlierStreak < 2) return false
    core.samples = []
    core.outlierStreak = 0
  } else {
    core.outlierStreak = 0
  }
  core.samples.push(sample)
  while (core.samples.length > SAMPLE_WINDOW) core.samples.shift()
  core.rttMs = sample.rtt
  core.uncertaintyMs = sample.rtt / 2
  core.syncCount += 1
  core.lastSyncAt = nowOf(core)
  setOffsetTarget(core, sample.offset, sample.rtt, false)
  return true
}

function createTimeoutRace(core, controller) {
  let timeoutId = null
  let timedOut = false
  const timeoutError = new Promise((_, reject) => {
    if (!core.setTimer) return
    timeoutId = core.setTimer(() => {
      timedOut = true
      if (controller) {
        try {
          controller.abort()
        } catch {}
      }
      reject(new Error("time sync timeout"))
    }, core.timeoutMs)
  })
  return {
    timeoutError,
    timedOut: () => timedOut,
    clear: () => {
      if (timeoutId !== null && core.clearTimer) core.clearTimer(timeoutId)
    },
  }
}

async function readPayload(core, response, timeoutError) {
  if (typeof response.json === "function") return await Promise.race([response.json(), timeoutError])
  if (typeof response.text === "function") {
    const raw = await Promise.race([response.text(), timeoutError])
    return JSON.parse(raw)
  }
  return response
}

async function fetchSample(core) {
  if (typeof core.fetchSource !== "function") throw new Error("time sync fetch unavailable")
  const t0Mono = monoNow(core)
  const t0 = rawNow(core)
  let controller = null
  if (typeof AbortController === "function") {
    try {
      controller = new AbortController()
    } catch {
      controller = null
    }
  }
  const timeout = createTimeoutRace(core, controller)
  let payload = null
  try {
    const init = { cache: "no-store", headers: { accept: "application/json" } }
    if (controller) init.signal = controller.signal
    const request = Promise.resolve(core.fetchSource(core.path, init))
    const response = await Promise.race([request, timeout.timeoutError])
    if (!response || response.ok === false || (typeof response.status === "number" && response.status >= 400)) {
      throw new Error(`time sync http ${response && response.status !== undefined ? response.status : "error"}`)
    }
    payload = await readPayload(core, response, timeout.timeoutError)
  } finally {
    timeout.clear()
  }
  if (timeout.timedOut()) throw new Error("time sync timeout")
  const serverMs = parseServerMs(payload)
  if (serverMs === null) throw new Error("time sync payload missing server time")
  const endedMono = monoNow(core)
  const rtt = Math.max(0, endedMono - t0Mono)
  if (rtt > core.maxRttMs) throw new Error(`time sync rtt ${Math.round(rtt)}ms rejected`)
  const t1 = core.monoLocked ? rawNow(core) : t0 + rtt
  const offsetSample = serverMs - (t0 + t1) / 2
  return { offset: offsetSample, rtt, t0, endedMono }
}

async function runSync(core) {
  try {
    const sample = await fetchSample(core)
    const applied = applySample(core, sample)
    if (applied) {
      core.failures = 0
      core.lastError = ""
    } else {
      core.lastError = "time sync outlier discarded"
    }
    return applied
  } catch (error) {
    core.failures += 1
    core.lastError = error instanceof Error ? error.message : String(error)
    return false
  }
}

function syncNow(core, syncOptions = {}) {
  if (core.destroyed) return Promise.resolve(false)
  if (hiddenOf(core) && syncOptions.allowHidden !== true) return Promise.resolve(false)
  if (core.pendingSync !== null) return core.pendingSync
  const run = runSync(core).finally(() => {
    core.pendingSync = null
    if (core.started && !core.destroyed && syncOptions.reschedule !== false) scheduleSync(core, nextDelay(core))
  })
  core.pendingSync = run
  return run
}

function onVisibilityChange(core) {
  if (core.destroyed) return
  if (hiddenOf(core)) {
    clearSyncTimer(core)
    clearTickTimer(core)
    return
  }
  clearSyncTimer(core)
  const settle = core.pendingSync !== null ? core.pendingSync : syncNow(core, { force: true, reschedule: false })
  Promise.resolve(settle).finally(() => {
    if (core.destroyed || hiddenOf(core)) return
    emitTick(core, nowOf(core))
    rescheduleTick(core)
    scheduleSync(core, nextDelay(core))
  })
}

function onOnline(core) {
  if (core.destroyed) return
  void syncNow(core, { force: true })
}

function startSync(core, api) {
  if (core.started || core.destroyed) return api
  core.started = true
  core.onVisibility = () => onVisibilityChange(core)
  core.onOnline = () => onOnline(core)
  if (core.doc && typeof core.doc.addEventListener === "function") {
    core.doc.addEventListener("visibilitychange", core.onVisibility)
  }
  if (core.host && typeof core.host.addEventListener === "function") core.host.addEventListener("online", core.onOnline)
  if (!hiddenOf(core)) {
    void syncNow(core, { force: true })
    rescheduleTick(core)
  }
  return api
}

function stopSync(core, api) {
  core.started = false
  clearSyncTimer(core)
  clearTickTimer(core)
  if (core.doc && typeof core.doc.removeEventListener === "function" && core.onVisibility) {
    core.doc.removeEventListener("visibilitychange", core.onVisibility)
  }
  if (core.host && typeof core.host.removeEventListener === "function" && core.onOnline) {
    core.host.removeEventListener("online", core.onOnline)
  }
  return api
}

function subscribe(core, fn, subscribeOptions = {}) {
  if (typeof fn !== "function") return () => {}
  const id = core.nextSubscriberId
  core.nextSubscriberId += 1
  core.subscribers.set(id, { fn, fast: subscribeOptions.fast === true })
  rescheduleTick(core)
  return () => {
    if (!core.subscribers.has(id)) return
    core.subscribers.delete(id)
    if (core.subscribers.size === 0) clearTickTimer(core)
    else rescheduleTick(core)
  }
}

function stateOf(core) {
  const mono = monoNow(core)
  return {
    started: core.started,
    synced: core.monoLocked && core.syncCount > 0,
    monoLocked: core.monoLocked,
    syncedNow: nowOf(core),
    offsetMs: effectiveOffset(core, mono),
    targetOffsetMs: targetOffset(core),
    rttMs: core.rttMs,
    uncertaintyMs: core.uncertaintyMs,
    syncCount: core.syncCount,
    failures: core.failures,
    lastSyncAt: core.lastSyncAt,
    lastError: core.lastError,
    syncing: core.pendingSync !== null,
    ramp: core.ramp === null ? null : { fromMs: core.ramp.from, toMs: core.ramp.to, remainingMs: Math.max(0, core.ramp.end - mono) },
    sampleCount: core.samples.length,
    subscribers: core.subscribers.size,
    tickCount: core.tickCount,
    lastTickAt: core.lastTickAt,
  }
}

function destroy(core, api) {
  stopSync(core, api)
  core.destroyed = true
  core.subscribers.clear()
  core.pendingSync = null
  core.samples = []
  core.ramp = null
  core.monoLocked = false
  core.syncCount = 0
  core.failures = 0
  return api
}

export function createTimeSync(options = {}) {
  const core = createCore(createConfig(options))
  const api = {
    now: () => nowOf(core),
    rawNow: () => rawNow(core),
    start: () => startSync(core, api),
    stop: () => stopSync(core, api),
    destroy: () => destroy(core, api),
    syncNow: (syncOptions) => syncNow(core, syncOptions),
    subscribe: (fn, subscribeOptions) => subscribe(core, fn, subscribeOptions),
    state: () => stateOf(core),
    get synced() {
      return core.monoLocked && core.syncCount > 0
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

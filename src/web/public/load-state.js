export const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000]

export const MAX_AUTO_RETRIES = RETRY_DELAYS_MS.length

export function retryDelayFor(attempt, delays = RETRY_DELAYS_MS) {
  const list = Array.isArray(delays) ? delays : RETRY_DELAYS_MS
  const index = Number.isFinite(attempt) ? Math.floor(attempt) - 1 : -1
  if (index < 0 || index >= list.length) return null
  const delay = Number(list[index])
  return Number.isFinite(delay) && delay > 0 ? Math.floor(delay) : null
}

export function classifyLoadError(error, online = true) {
  const status = error && typeof error === "object" && Number.isFinite(error.status) ? error.status : 0
  const code = error && typeof error === "object" && typeof error.code === "string" ? error.code : ""
  const raw = error && typeof error === "object" && typeof error.message === "string" ? error.message : error === undefined || error === null ? "" : String(error)
  const detail = code && raw && !raw.includes(code) ? `${code}: ${raw}` : raw || code
  if (status === 401) return { kind: "unauthorized", retryable: false, status, code, detail }
  if (online === false) return { kind: "offline", retryable: false, status, code, detail }
  if (status === 404) return { kind: "missing", retryable: false, status, code, detail }
  if (status === 403) return { kind: "forbidden", retryable: false, status, code, detail }
  if (status >= 500 || status === 408 || status === 429) return { kind: "transient", retryable: true, status, code, detail }
  if (status >= 400) return { kind: "rejected", retryable: false, status, code, detail }
  return { kind: "transient", retryable: true, status, code, detail }
}

function emit(core) {
  core.onChange({ ...core.current, online: core.online })
}

function clearTimer(core) {
  if (core.timer !== null) {
    core.timers.clearTimeout(core.timer)
    core.timer = null
  }
  if (core.current.nextRetryAt !== 0) core.current = { ...core.current, nextRetryAt: 0 }
}

function update(core, patch) {
  core.current = { ...core.current, ...patch, online: core.online }
  emit(core)
}

function scheduleRetry(core) {
  const delay = retryDelayFor(core.current.attempts, core.delays)
  if (delay === null) {
    update(core, { phase: "failed", nextRetryAt: 0 })
    return false
  }
  const due = core.now() + delay
  core.timer = core.timers.setTimeout(() => {
    core.timer = null
    if (core.current.phase !== "retrying") return
    core.current = { ...core.current, nextRetryAt: 0 }
    emit(core)
    try {
      core.onRetry({ manual: false })
    } catch {}
  }, delay)
  update(core, { phase: "retrying", nextRetryAt: due })
  return true
}

function begin(core) {
  clearTimer(core)
  if (!core.online) {
    update(core, { phase: "offline", attempts: 0, hasContent: false, kind: "offline", status: 0, code: "", detail: "", nextRetryAt: 0 })
    return
  }
  update(core, { phase: "loading", attempts: 0, hasContent: false, kind: "", status: 0, code: "", detail: "", nextRetryAt: 0 })
}

function succeed(core) {
  const current = core.current
  if (current.phase === "idle" && current.attempts === 0 && current.kind === "" && current.detail === "") return
  clearTimer(core)
  update(core, { phase: "idle", attempts: 0, hasContent: core.contentFlag() === true, kind: "", status: 0, code: "", detail: "", nextRetryAt: 0 })
}

function requireAuth(core) {
  clearTimer(core)
  update(core, { phase: "unauthorized", attempts: 0, hasContent: core.contentFlag() === true, kind: "unauthorized", status: 401 })
}

function fail(core, error, opts) {
  const options = opts || {}
  const hasContent = options.hasContent === undefined ? core.contentFlag() === true : options.hasContent === true
  const info = classifyLoadError(error, core.online)
  clearTimer(core)
  if (info.kind === "unauthorized" || info.kind === "offline" || !info.retryable) {
    update(core, {
      phase: info.kind === "unauthorized" ? "unauthorized" : info.kind === "offline" ? "offline" : "failed",
      attempts: 0,
      hasContent,
      kind: info.kind,
      status: info.status,
      code: info.code,
      detail: info.detail,
      nextRetryAt: 0,
    })
    return
  }
  const attempts = core.current.attempts + 1
  core.current = { ...core.current, attempts, hasContent, kind: info.kind, status: info.status, code: info.code, detail: info.detail }
  if (attempts > core.delays.length) {
    clearTimer(core)
    update(core, { phase: "failed", attempts, nextRetryAt: 0 })
    return
  }
  scheduleRetry(core)
}

function retryNow(core) {
  if (core.current.phase === "unauthorized") return false
  clearTimer(core)
  core.current = { ...core.current, attempts: 0, nextRetryAt: 0 }
  update(core, { phase: "retrying" })
  try {
    core.onRetry({ manual: true })
  } catch {}
  return true
}

function setOnline(core, next) {
  const value = next !== false
  if (value === core.online) return
  core.online = value
  if (!value) {
    if (core.current.phase === "unauthorized") {
      emit(core)
      return
    }
    clearTimer(core)
    update(core, { phase: "offline", attempts: 0, hasContent: core.contentFlag() === true || core.current.hasContent, kind: "offline", status: core.current.status, code: "", detail: core.current.detail, nextRetryAt: 0 })
    return
  }
  if (core.current.phase === "offline") {
    clearTimer(core)
    core.current = { ...core.current, attempts: 0, kind: "", status: 0, code: "", detail: "", nextRetryAt: 0 }
    update(core, { phase: "retrying" })
    try {
      core.onRetry({ manual: false })
    } catch {}
    return
  }
  emit(core)
}

function setDelays(core, next) {
  if (!Array.isArray(next)) return false
  const list = next.map((value) => Number(value)).filter((value) => Number.isFinite(value) && value > 0)
  if (list.length !== next.length || list.length === 0) return false
  core.delays = list.map((value) => Math.floor(value))
  if (core.current.phase === "retrying" && core.current.attempts > core.delays.length) {
    clearTimer(core)
    update(core, { phase: "failed", nextRetryAt: 0 })
  }
  return true
}

export function createRecoveryController(options = {}) {
  const core = {
    timers: options.timers && typeof options.timers.setTimeout === "function" ? options.timers : {
      setTimeout: (run, ms) => setTimeout(run, ms),
      clearTimeout: (id) => clearTimeout(id),
    },
    now: typeof options.now === "function" ? options.now : () => Date.now(),
    onChange: typeof options.onChange === "function" ? options.onChange : () => {},
    onRetry: typeof options.onRetry === "function" ? options.onRetry : () => {},
    contentFlag: typeof options.hasContent === "function" ? options.hasContent : () => false,
    delays: Array.isArray(options.delays) ? [...options.delays] : [...RETRY_DELAYS_MS],
    online: options.online !== false,
    timer: null,
    current: { phase: "idle", attempts: 0, hasContent: false, kind: "", status: 0, code: "", detail: "", nextRetryAt: 0, online: options.online !== false },
  }
  return {
    begin: () => {
      begin(core)
      return { ...core.current }
    },
    succeed: () => {
      succeed(core)
      return { ...core.current }
    },
    requireAuth: () => {
      requireAuth(core)
      return { ...core.current }
    },
    fail: (error, opts) => {
      fail(core, error, opts)
      return { ...core.current }
    },
    retryNow: () => retryNow(core),
    setOnline: (next) => {
      setOnline(core, next)
      return { ...core.current }
    },
    setDelays: (next) => setDelays(core, next),
    dispose: () => clearTimer(core),
    snapshot: () => ({ ...core.current }),
  }
}

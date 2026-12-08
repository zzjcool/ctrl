export const STREAM_URL = "/api/stream"

export const STREAM_RETRY_BASE_MS = 900

export const STREAM_RETRY_MAX_MS = 30_000

export const STREAM_TOPICS = [
  "turn.delta",
  "turn.state",
  "job.update",
  "focus.update",
  "proposal.update",
  "events.append",
  "preview.show",
]

export function retryDelay(attempt, base = STREAM_RETRY_BASE_MS, max = STREAM_RETRY_MAX_MS) {
  const floor = Number.isFinite(base) && base > 0 ? Math.floor(base) : STREAM_RETRY_BASE_MS
  const ceiling = Number.isFinite(max) && max >= floor ? Math.floor(max) : STREAM_RETRY_MAX_MS
  const tries = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0
  const grown = floor * 2 ** Math.min(tries, 8)
  return Math.min(Math.max(grown, floor), ceiling)
}

export function parseFrameData(raw) {
  if (typeof raw !== "string" || raw === "") return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export class StreamClient {
  constructor(options = {}) {
    this.url = typeof options.url === "string" && options.url !== "" ? options.url : STREAM_URL
    this.create =
      typeof options.create === "function"
        ? options.create
        : (url) => new window.EventSource(url)
    this.onFrame = typeof options.onFrame === "function" ? options.onFrame : () => {}
    this.onState = typeof options.onState === "function" ? options.onState : () => {}
    this.timers =
      options.timers && typeof options.timers.setTimeout === "function"
        ? options.timers
        : { setTimeout: (run, ms) => window.setTimeout(run, ms), clearTimeout: (id) => window.clearTimeout(id) }
    this.topics = Array.isArray(options.topics) ? options.topics : STREAM_TOPICS
    this.source = null
    this.attempt = 0
    this.retryTimer = 0
    this.closed = false
    this.running = false
  }

  live() {
    return this.running
  }

  open() {
    if (this.closed) return this
    this.cancelRetry()
    this.dropSource()
    let source = null
    try {
      source = this.create(this.url)
    } catch {
      this.scheduleRetry()
      return this
    }
    if (!source) {
      this.scheduleRetry()
      return this
    }
    this.source = source
    source.onopen = () => {
      this.attempt = 0
      this.enter()
    }
    source.onerror = () => {
      this.leave()
      this.dropSource()
      this.scheduleRetry()
    }
    for (const topic of this.topics) {
      if (typeof source.addEventListener !== "function") continue
      source.addEventListener(topic, (event) => this.deliver(topic, event))
    }
    return this
  }

  close() {
    this.closed = true
    this.leave()
    this.cancelRetry()
    this.dropSource()
  }

  suspend() {
    if (this.closed) return
    this.leave()
    this.dropSource()
  }

  resume() {
    if (this.closed) return
    this.attempt = 0
    this.open()
  }

  deliver(topic, event) {
    const frame = { topic, data: parseFrameData(event && event.data), at: Date.now() }
    try {
      this.onFrame(frame)
    } catch {}
  }

  enter() {
    if (this.running) return
    this.running = true
    this.notify(true)
  }

  leave() {
    if (!this.running) return
    this.running = false
    this.notify(false)
  }

  notify(live) {
    try {
      this.onState(live)
    } catch {}
  }

  scheduleRetry() {
    if (this.closed || this.retryTimer) return
    const wait = retryDelay(this.attempt)
    this.attempt += 1
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = 0
      this.open()
    }, wait)
  }

  cancelRetry() {
    if (!this.retryTimer) return
    this.timers.clearTimeout(this.retryTimer)
    this.retryTimer = 0
  }

  dropSource() {
    const source = this.source
    this.source = null
    if (!source) return
    source.onopen = null
    source.onerror = null
    try {
      source.close()
    } catch {}
  }
}

import { FOCUS_API } from "./constants.js"
import { request } from "./api.js"
import { whenPageLoaded } from "./web-utils.js"

const FOCUS_DETAIL_POLL_MS = 2500
const FOCUS_DETAIL_SYNC_MS = 10000
const STREAM_FRAME_MIN_MS = 220

function focusDetailEventsPath(id) {
  return `${FOCUS_API}/${encodeURIComponent(id)}/events?limit=1`
}

function focusDetailStreamPath(id) {
  return `${FOCUS_API}/${encodeURIComponent(id)}/stream`
}

function eventSourceCtor() {
  if (typeof window !== "undefined" && typeof window.EventSource === "function") return window.EventSource
  if (typeof EventSource === "function") return EventSource
  return null
}

const DETAIL_ACTOR_SKIP_KINDS = new Set(["tool_delta", "text", "thinking", "usage", "progress"])

function actorEventKind(event) {
  try {
    const raw = JSON.parse(String(event && event.data ? event.data : ""))
    if (typeof raw !== "object" || raw === null) return ""
    if (typeof raw.kind === "string") return raw.kind
    if (raw.data && typeof raw.data === "object" && typeof raw.data.kind === "string") return raw.data.kind
    return ""
  } catch {
    return ""
  }
}

function frameFocusId(event) {
  try {
    const raw = JSON.parse(String(event && event.data ? event.data : ""))
    if (typeof raw !== "object" || raw === null) return null
    return typeof raw.focusId === "string" ? raw.focusId : typeof raw.id === "string" ? raw.id : ""
  } catch {
    return null
  }
}

function detailStreamHost() {
  if (typeof window !== "undefined" && window && typeof window.setTimeout === "function") return window
  return globalThis
}

function detailStreamSchedule(stream, run) {
  if (stream.disposed) return
  const host = detailStreamHost()
  stream.pollTimer = host.setTimeout(() => {
    stream.pollTimer = null
    void run()
  }, stream.sseLive ? FOCUS_DETAIL_SYNC_MS : FOCUS_DETAIL_POLL_MS)
}

function detailStreamLoad(stream, id, onView) {
  if (stream.disposed) return Promise.resolve()
  if (stream.inflight !== null) {
    stream.pending = true
    return stream.inflight
  }
  stream.seq += 1
  const token = stream.seq
  const run = async () => {
    let data = null
    let ok = true
    try {
      data = await request(focusDetailEventsPath(id), {})
    } catch {
      ok = false
    }
    if (!stream.disposed && ok && token === stream.seq && typeof onView === "function") {
      try {
        onView(data)
      } catch {
        ok = false
      }
    }
    stream.inflight = null
    if (stream.disposed) return
    if (stream.pending) {
      stream.pending = false
      await detailStreamLoad(stream, id, onView)
    }
  }
  const promise = run()
  stream.inflight = promise
  return promise
}

function scheduleFrameLoad(stream, id, onView) {
  const load = () => detailStreamLoad(stream, id, onView)
  if (stream.disposed) return
  if (stream.inflight !== null) {
    stream.pending = true
    return
  }
  if (stream.frameTimer !== null) return
  const wait = Math.max(0, STREAM_FRAME_MIN_MS - (Date.now() - stream.lastFrameLoadAt))
  if (wait === 0) {
    stream.lastFrameLoadAt = Date.now()
    void load()
    return
  }
  const host = detailStreamHost()
  stream.frameTimer = host.setTimeout(() => {
    stream.frameTimer = null
    if (stream.disposed) return
    stream.lastFrameLoadAt = Date.now()
    void load()
  }, wait)
}

export function createDetailViewStream(id, onView) {
  const stream = { id, seq: 0, disposed: false, pollTimer: null, source: null, sseLive: false, inflight: null, pending: false, frameTimer: null, lastFrameLoadAt: 0 }
  const clearTimers = () => {
    if (stream.pollTimer !== null) detailStreamHost().clearTimeout(stream.pollTimer)
    if (stream.frameTimer !== null) detailStreamHost().clearTimeout(stream.frameTimer)
    stream.pollTimer = null
    stream.frameTimer = null
  }
  const schedule = () => detailStreamSchedule(stream, () => sync())
  const load = () => detailStreamLoad(stream, id, onView)
  const loadSoon = () => scheduleFrameLoad(stream, id, onView)
  const sync = async () => {
    await load()
    schedule()
  }
  let cancelOpen = () => {}
  cancelOpen = whenPageLoaded(() => {
    if (stream.disposed) return
    const Source = eventSourceCtor()
    if (Source === null) return
    try {
      const source = new Source(focusDetailStreamPath(id))
      const onFrame = (topic) => (event) => {
        if (stream.disposed) return
        const focusId = frameFocusId(event)
        if (focusId === null || (focusId !== "" && focusId !== id)) return
        if (topic === "focus.actor.event" && DETAIL_ACTOR_SKIP_KINDS.has(actorEventKind(event))) return
        loadSoon()
      }
      source.addEventListener("focus.actor.event", onFrame("focus.actor.event"))
      source.addEventListener("focus.update", onFrame("focus.update"))
      source.onopen = () => {
        if (stream.disposed) return
        stream.sseLive = true
        if (stream.pollTimer !== null) {
          detailStreamHost().clearTimeout(stream.pollTimer)
          stream.pollTimer = null
          schedule()
        }
      }
      source.addEventListener("error", () => {
        if (stream.disposed) return
        stream.sseLive = false
        if (stream.pollTimer === null) schedule()
      })
      stream.source = source
    } catch {
      stream.source = null
    }
  })
  schedule()
  void load()
  return {
    reload: () => {
      if (!stream.disposed) void load()
    },
    dispose: () => {
      if (stream.disposed) return
      stream.disposed = true
      stream.seq += 1
      stream.pending = false
      cancelOpen()
      clearTimers()
      if (stream.source !== null) {
        try {
          stream.source.close()
        } catch {
          stream.source = null
        }
      }
      stream.source = null
    },
  }
}

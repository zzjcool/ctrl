const FALLBACK_MS = 0

export function createChartVisibility(hosts, flush) {
  let wired = false
  let observer = null
  let mode = null

  function hidden() {
    return typeof document !== "undefined" && document.visibilityState === "hidden"
  }
  function ensureObserver() {
    if (mode !== null) return mode ? observer : null
    const Ctor = typeof globalThis !== "undefined" ? globalThis.IntersectionObserver : undefined
    if (typeof Ctor !== "function") {
      mode = false
      return null
    }
    try {
      observer = new Ctor((entries) => {
        for (const item of Array.isArray(entries) ? entries : []) {
          const host = item == null ? null : item.target
          const entry = host == null ? null : hosts.get(host)
          if (!entry) continue
          if (item.isIntersecting === true || Number(item.intersectionRatio) > 0) {
            entry.visible = true
            if (!hidden()) flush()
          }
        }
      }, { root: null, rootMargin: "0px", threshold: 0 })
      mode = true
      return observer
    } catch {
      observer = null
      mode = false
      return null
    }
  }
  function wire() {
    if (wired || typeof document === "undefined" || typeof document.addEventListener !== "function") return
    wired = true
    document.addEventListener("visibilitychange", () => {
      if (hidden()) return
      if (mode === false) fallback()
      else flush()
    })
  }
  function watch(host, entry) {
    wire()
    const current = ensureObserver()
    if (current === null) return
    try {
      current.observe(host)
      entry.observed = true
    } catch {}
  }
  function unwatch(host, entry) {
    if (entry.observed !== true || observer === null) return
    try {
      observer.unobserve(host)
    } catch {}
    entry.observed = false
  }
  function fallback() {
    if (mode !== false || hidden()) return
    const win = typeof window === "undefined" ? null : window
    if (win === null) return
    const reveal = () => {
      if (hidden()) return
      for (const entry of hosts.values()) entry.visible = true
      flush()
    }
    if (typeof win.requestIdleCallback === "function") {
      win.requestIdleCallback(reveal, { timeout: 1_000 })
      return
    }
    if (typeof win.setTimeout === "function") win.setTimeout(reveal, FALLBACK_MS)
  }
  return { hidden, wire, watch, unwatch, fallback, mode: () => mode }
}

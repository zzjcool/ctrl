const VIEW_FILES = {
  focus: ["focus-deck.css", "focus-agent.css", "role-focuses.css", "agent-tree.css"],
  work: ["work.css", "memory.css", "settings.css", "model-providers.css", "triggers.css", "machine-metrics.css", "terminal.css"],
  observe: ["observe-cost.css", "observe-refresh.css"],
}

const pending = new Map()

function currentDocument() {
  return typeof document === "undefined" ? null : document
}

function fileOfHref(href) {
  const value = String(href ?? "")
  const clean = value.split("#")[0].split("?")[0]
  return clean.slice(clean.lastIndexOf("/") + 1)
}

function hasSourceLinks(doc, files) {
  if (!doc || typeof doc.querySelectorAll !== "function") return false
  let links = null
  try {
    links = doc.querySelectorAll('link[rel="stylesheet"]')
  } catch {
    return false
  }
  if (!links || typeof links.length !== "number") return false
  const found = new Set()
  for (const link of Array.from(links)) {
    if (!link) continue
    const href = typeof link.getAttribute === "function" ? link.getAttribute("href") : link.href
    if (typeof href === "string") found.add(fileOfHref(href))
  }
  return files.every((file) => found.has(file))
}

function versionQuery(doc) {
  if (!doc || typeof doc.querySelector !== "function") return ""
  let meta = null
  try {
    meta = doc.querySelector('meta[name="ctrl-build"]')
  } catch {
    meta = null
  }
  const content = meta && typeof meta.getAttribute === "function" ? meta.getAttribute("content") : meta ? meta.content : ""
  const tag = typeof content === "string" ? content.trim() : ""
  return /^[0-9a-zA-Z._-]{1,80}$/.test(tag) ? `?v=${tag}` : ""
}

export function ensureViewCss(name) {
  const files = Object.prototype.hasOwnProperty.call(VIEW_FILES, name) ? VIEW_FILES[name] : null
  if (!files) return Promise.reject(new Error(`unknown view stylesheet: ${String(name)}`))
  const cached = pending.get(name)
  if (cached) return cached
  const doc = currentDocument()
  if (!doc) return Promise.resolve()
  if (hasSourceLinks(doc, files)) {
    const ready = Promise.resolve()
    pending.set(name, ready)
    return ready
  }
  const head = doc.head || (typeof doc.getElementsByTagName === "function" ? doc.getElementsByTagName("head")[0] : null)
  if (!head || typeof doc.createElement !== "function" || typeof head.appendChild !== "function") return Promise.resolve()
  const href = `/view-${name}.css${versionQuery(doc)}`
  const link = doc.createElement("link")
  link.rel = "stylesheet"
  link.href = href
  if (typeof link.setAttribute === "function") {
    link.setAttribute("rel", "stylesheet")
    link.setAttribute("href", href)
    link.setAttribute("data-view-css", name)
  }
  let resolveReady = () => {}
  let rejectReady = () => {}
  const promise = new Promise((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  pending.set(name, promise)
  let done = false
  const removeLink = () => {
    if (typeof link.remove === "function") link.remove()
    else if (link.parentNode && typeof link.parentNode.removeChild === "function") link.parentNode.removeChild(link)
    else if (typeof head.removeChild === "function") {
      try {
        head.removeChild(link)
      } catch {}
    }
  }
  const finish = (ok) => {
    if (done) return
    done = true
    if (typeof link.removeEventListener === "function") {
      link.removeEventListener("load", onLoad)
      link.removeEventListener("error", onError)
    }
    if (ok) {
      resolveReady()
      return
    }
    pending.delete(name)
    removeLink()
    rejectReady(new Error(`view stylesheet failed: ${href}`))
  }
  const onLoad = () => finish(true)
  const onError = () => finish(false)
  link.onload = onLoad
  link.onerror = onError
  if (typeof link.addEventListener === "function") {
    link.addEventListener("load", onLoad)
    link.addEventListener("error", onError)
  }
  head.appendChild(link)
  return promise
}

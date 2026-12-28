function documentOf(options) {
  if (options && options.document) return options.document
  if (typeof document !== "undefined" && document) return document
  return null
}

function windowOf(doc, options) {
  if (options && options.window) return options.window
  if (doc && doc.defaultView) return doc.defaultView
  if (typeof window !== "undefined" && window) return window
  return null
}

function clipboardOf(options, view) {
  if (options && Object.prototype.hasOwnProperty.call(options, "clipboard")) return options.clipboard ?? null
  const globalNav = typeof navigator !== "undefined" ? navigator : null
  if (globalNav && globalNav.clipboard) return globalNav.clipboard
  const viewNav = view && view.navigator ? view.navigator : null
  if (viewNav && viewNav.clipboard) return viewNav.clipboard
  return null
}

function selectionOf(doc, view) {
  if (view && typeof view.getSelection === "function") return view.getSelection()
  if (doc && typeof doc.getSelection === "function") return doc.getSelection()
  return null
}

function captureRanges(selection) {
  const ranges = []
  if (!selection || typeof selection.rangeCount !== "number") return ranges
  for (let index = 0; index < selection.rangeCount; index += 1) {
    try {
      ranges.push(selection.getRangeAt(index).cloneRange())
    } catch {}
  }
  return ranges
}

function restoreRanges(selection, ranges) {
  if (!selection || typeof selection.removeAllRanges !== "function") return
  try {
    selection.removeAllRanges()
    if (typeof selection.addRange !== "function") return
    for (const range of ranges) selection.addRange(range)
  } catch {}
}

function captureScroll(doc, view, active) {
  const entries = []
  const seen = new Set()
  const add = (node) => {
    if (!node || seen.has(node)) return
    if (typeof node.scrollTop !== "number" && typeof node.scrollLeft !== "number") return
    seen.add(node)
    entries.push({ node, top: Number(node.scrollTop || 0), left: Number(node.scrollLeft || 0) })
  }
  add(doc.scrollingElement)
  add(doc.documentElement)
  add(doc.body)
  let node = active
  while (node) {
    add(node)
    node = node.parentElement ?? node.parentNode ?? null
    if (node === doc) break
  }
  const x = view && typeof view.scrollX === "number" ? view.scrollX : null
  const y = view && typeof view.scrollY === "number" ? view.scrollY : null
  return { entries, x, y }
}

function restoreScroll(scroll, view) {
  for (const entry of scroll.entries) {
    try {
      if (Number(entry.node.scrollTop || 0) !== entry.top) entry.node.scrollTop = entry.top
      if (Number(entry.node.scrollLeft || 0) !== entry.left) entry.node.scrollLeft = entry.left
    } catch {}
  }
  if (!view || scroll.x === null || scroll.y === null) return
  const currentX = Number(view.scrollX || 0)
  const currentY = Number(view.scrollY || 0)
  if (Math.abs(currentX - scroll.x) <= 0.5 && Math.abs(currentY - scroll.y) <= 0.5) return
  try {
    if (typeof view.scrollTo === "function") view.scrollTo(scroll.x, scroll.y)
    else {
      view.scrollX = scroll.x
      view.scrollY = scroll.y
    }
  } catch {}
}

function restoreFocus(active, doc) {
  if (!active || active === doc.body || active.isConnected === false) return
  if (typeof active.focus !== "function") return
  try {
    active.focus({ preventScroll: true })
  } catch {
    try {
      active.focus()
    } catch {}
  }
}

function focusProxy(area) {
  if (typeof area.focus !== "function") return
  try {
    area.focus({ preventScroll: true })
  } catch {
    try {
      area.focus()
    } catch {}
  }
}

function selectProxy(area, value) {
  if (typeof area.select === "function") area.select()
  if (typeof area.setSelectionRange === "function") area.setSelectionRange(0, value.length)
}

function detachProxy(area) {
  if (typeof area.remove === "function") {
    area.remove()
    return
  }
  const parent = area.parentNode
  if (parent && typeof parent.removeChild === "function") parent.removeChild(area)
}

function legacyCopyText(value, options) {
  const doc = documentOf(options)
  const view = windowOf(doc, options)
  if (!doc || !doc.body || typeof doc.createElement !== "function" || typeof doc.execCommand !== "function") return false
  let area = null
  try {
    area = doc.createElement("textarea")
  } catch {
    return false
  }
  if (!area) return false
  area.className = "copy-input"
  area.value = value
  area.readOnly = true
  if (typeof area.setAttribute === "function") {
    area.setAttribute("readonly", "")
    area.setAttribute("aria-hidden", "true")
    area.setAttribute("tabindex", "-1")
  }
  const active = doc.activeElement ?? null
  const selection = selectionOf(doc, view)
  const ranges = captureRanges(selection)
  const scroll = captureScroll(doc, view, active)
  let ok = false
  try {
    doc.body.appendChild(area)
    focusProxy(area)
    selectProxy(area, value)
    ok = Boolean(doc.execCommand("copy"))
  } catch {
    ok = false
  } finally {
    detachProxy(area)
    restoreFocus(active, doc)
    restoreRanges(selection, ranges)
    restoreScroll(scroll, view)
  }
  return ok
}

export async function copyText(text, options = {}) {
  const value = String(text ?? "")
  const doc = documentOf(options)
  const view = windowOf(doc, options)
  const clipboard = clipboardOf(options, view)
  const secure = !(view && view.isSecureContext === false)
  let error = null
  if (secure && clipboard && typeof clipboard.writeText === "function") {
    try {
      await clipboard.writeText(value)
      return { ok: true, method: "clipboard", error: null }
    } catch (caught) {
      error = caught
    }
  }
  const ok = legacyCopyText(value, { ...options, document: doc, window: view })
  if (ok) return { ok: true, method: "execCommand", error }
  return { ok: false, method: null, error }
}

export { legacyCopyText }

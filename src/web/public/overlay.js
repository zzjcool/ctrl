const ESCAPE = "Escape"

const stack = []
const handled = new WeakSet()

const fallbackWindow = () => (typeof window === "undefined" ? null : window)

function documentOf(options) {
  if (options && options.doc) return options.doc
  return typeof document === "undefined" ? null : document
}

function activeIn(doc) {
  return doc && doc.activeElement ? doc.activeElement : null
}

function resolve(value, doc) {
  if (typeof value === "function") return value(doc) ?? null
  return value ?? null
}

function timerHost(doc, options) {
  if (options && options.win) return options.win
  if (doc && doc.defaultView) return doc.defaultView
  return fallbackWindow()
}

function onKeydown(event, self) {
  if (!event || event.key !== ESCAPE) return
  if (handled.has(event)) return
  if (topOverlay() !== self) return
  handled.add(event)
  if (event.cancelable !== false && typeof event.preventDefault === "function") event.preventDefault()
  if (self.dismissible) self.close()
}

function listen(doc, listener) {
  if (!doc || typeof doc.addEventListener !== "function") return
  doc.addEventListener("keydown", listener, true)
}

function unlisten(doc, listener) {
  if (!doc || typeof doc.removeEventListener !== "function") return
  doc.removeEventListener("keydown", listener, true)
}

function clearTimer(memo, win) {
  if (memo.timer === 0) return
  const id = memo.timer
  memo.timer = 0
  if (win && typeof win.clearTimeout === "function") win.clearTimeout(id)
}

function hideSurface(options, doc, memo) {
  const surface = resolve(options.surface, doc)
  if (surface) surface.hidden = true
  const scrim = memo.scrim
  memo.scrim = null
  if (scrim) scrim.hidden = true
}

function showSurface(options, doc, memo) {
  const surface = resolve(options.surface, doc)
  if (!surface) return null
  surface.hidden = false
  memo.scrim = resolve(options.scrim, doc)
  if (memo.scrim) {
    memo.scrim.hidden = false
    if (typeof memo.scrim.addEventListener === "function") memo.scrim.addEventListener("click", memo.onScrimClick)
  }
  if (typeof surface.focus === "function") surface.focus()
  return surface
}

function restoreFocus(options, doc, memo) {
  const wanted = resolve(options.returnFocusTo, doc) ?? memo.savedFocus
  memo.savedFocus = null
  if (wanted && typeof wanted.focus === "function") wanted.focus()
}

function scheduleHide(options, doc, memo, win) {
  const delay = Number.isFinite(options.closeDelay) ? Math.max(0, Number(options.closeDelay)) : 0
  if (delay > 0 && win && typeof win.setTimeout === "function") {
    const scrim = memo.scrim
    memo.scrim = null
    memo.timer = win.setTimeout(() => {
      memo.timer = 0
      const surface = resolve(options.surface, doc)
      if (surface) surface.hidden = true
      if (scrim) scrim.hidden = true
    }, delay)
    return
  }
  hideSurface(options, doc, memo)
}

function dropScrim(memo) {
  if (!memo.scrim) return
  if (typeof memo.scrim.removeEventListener === "function") memo.scrim.removeEventListener("click", memo.onScrimClick)
}

function leaveStack(handle) {
  const at = stack.indexOf(handle)
  if (at >= 0) stack.splice(at, 1)
}

export function createOverlay(options = {}) {
  const doc = documentOf(options)
  const win = timerHost(doc, options)
  const notify = typeof options.onClose === "function" ? options.onClose : null
  const memo = { timer: 0, scrim: null, savedFocus: null }

  const handle = {
    dismissible: options.escape !== false,
    open,
    close,
    isOpen,
    destroy,
  }

  const listener = (event) => onKeydown(event, handle)

  function open() {
    if (handle.isOpen()) return handle
    if (!resolve(options.surface, doc)) return handle
    memo.savedFocus = activeIn(doc)
    showSurface(options, doc, memo)
    clearTimer(memo, win)
    leaveStack(handle)
    stack.push(handle)
    listen(doc, listener)
    return handle
  }

  function close() {
    if (!handle.isOpen()) return false
    leaveStack(handle)
    unlisten(doc, listener)
    dropScrim(memo)
    clearTimer(memo, win)
    scheduleHide(options, doc, memo, win)
    restoreFocus(options, doc, memo)
    if (notify) notify()
    return true
  }

  function isOpen() {
    return stack.indexOf(handle) >= 0
  }

  function destroy() {
    const wasOpen = handle.isOpen()
    leaveStack(handle)
    unlisten(doc, listener)
    clearTimer(memo, win)
    dropScrim(memo)
    memo.savedFocus = null
    hideSurface(options, doc, memo)
    return wasOpen
  }

  memo.onScrimClick = () => {
    handle.close()
  }

  return handle
}

export function overlayDepth() {
  return stack.length
}

export function topOverlay() {
  return stack.length === 0 ? null : stack[stack.length - 1]
}

export function escapeTaken(event) {
  return Boolean(event) && handled.has(event)
}

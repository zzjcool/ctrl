const PROBE_CHARS = 32
const COLOR_FN = "rgb"
const MIN_COLS = 10
const MAX_COLS = 400
const MIN_ROWS = 4
const MAX_ROWS = 200

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, Math.trunc(value)))
}

function cssColor(rgb) {
  const value = Array.isArray(rgb) && rgb.length >= 3 ? rgb : [255, 255, 255]
  const r = clamp(Number(value[0]) || 0, 0, 255)
  const g = clamp(Number(value[1]) || 0, 0, 255)
  const b = clamp(Number(value[2]) || 0, 0, 255)
  return COLOR_FN + "(" + r + ", " + g + ", " + b + ")"
}

function visualStyleOf(cell, context) {
  const baseFg = Array.isArray(cell.fg) ? cell.fg : context.defaultFg
  const baseBg = Array.isArray(cell.bg) ? cell.bg : context.defaultBg
  const fgRgb = cell.inverse ? baseBg : baseFg
  const bgRgb = cell.inverse ? baseFg : baseBg
  const fg = cssColor(fgRgb)
  const bg = cssColor(bgRgb)
  const classes = []
  if (cell.bold) classes.push("is-bold")
  if (cell.italic) classes.push("is-italic")
  if (cell.underline) classes.push("is-underline")
  if (cell.strikethrough) classes.push("is-strike")
  if (cell.faint) classes.push("is-faint")
  if (cell.invisible) classes.push("is-invisible")
  const key = classes.join(" ") + "|" + fg + "|" + bg
  return { key, fg, bg, classes }
}

function createRunNode(run, context) {
  const node = document.createElement("span")
  node.className = run.classes.length > 0 ? "terminal-run " + run.classes.join(" ") : "terminal-run"
  node.textContent = run.text
  node.style.width = run.columns + "ch"
  if (run.fg !== context.defaultFgCss) node.style.color = run.fg
  if (run.bg !== context.defaultBgCss) node.style.backgroundColor = run.bg
  return node
}

function buildRunNodes(cells, context) {
  const nodes = []
  let current = null
  const flush = () => {
    if (!current) return
    nodes.push(createRunNode(current, context))
    current = null
  }
  for (const cell of cells) {
    if (cell.spacer) continue
    const style = visualStyleOf(cell, context)
    const columns = cell.wide ? 2 : 1
    if (current && current.key === style.key) {
      current.text += cell.text
      current.columns += columns
      continue
    }
    flush()
    current = { key: style.key, text: cell.text, columns, fg: style.fg, bg: style.bg, classes: style.classes }
  }
  flush()
  return nodes
}

function buildLineRow(line, context) {
  const row = document.createElement("div")
  row.className = "terminal-row"
  row.style.height = context.cellHeight + "px"
  const cells = line && Array.isArray(line.cells) ? line.cells : []
  for (const node of buildRunNodes(cells, context)) row.appendChild(node)
  return row
}

export class TerminalRenderer {
  constructor(options) {
    const config = options && typeof options === "object" ? options : {}
    this.screen = config.screen
    this.linesHost = config.linesHost
    this.cursorEl = config.cursorEl
    this.jumpButton = config.jumpButton || null
    this.input = config.input || null
    this.onScroll = typeof config.onScroll === "function" ? config.onScroll : () => {}
    this.onScrollToBottom = typeof config.onScrollToBottom === "function" ? config.onScrollToBottom : () => {}
    this.onViewportChange = typeof config.onViewportChange === "function" ? config.onViewportChange : null
    this.metrics = { cellWidth: 8, cellHeight: 16, cols: 80, rows: 24 }
    this.snapshot = null
    this.focused = false
    this.active = true
    this.visible = true
    this.disposed = false
    this.touch = null
    this.probe = document.createElement("span")
    this.probe.className = "terminal-probe"
    this.probe.textContent = "M".repeat(PROBE_CHARS)
    this.screen.appendChild(this.probe)
    this.handleWheel = this.handleWheel.bind(this)
    this.handleTouchStart = this.handleTouchStart.bind(this)
    this.handleTouchMove = this.handleTouchMove.bind(this)
    this.handleTouchEnd = this.handleTouchEnd.bind(this)
    this.handleClick = this.handleClick.bind(this)
    this.handleJump = this.handleJump.bind(this)
    this.screen.addEventListener("wheel", this.handleWheel, { passive: false })
    this.screen.addEventListener("touchstart", this.handleTouchStart, { passive: true })
    this.screen.addEventListener("touchmove", this.handleTouchMove, { passive: false })
    this.screen.addEventListener("touchend", this.handleTouchEnd, { passive: true })
    this.screen.addEventListener("touchcancel", this.handleTouchEnd, { passive: true })
    this.screen.addEventListener("click", this.handleClick)
    if (this.jumpButton) this.jumpButton.addEventListener("click", this.handleJump)
  }

  measure() {
    const rect = this.probe.getBoundingClientRect()
    const width = rect.width / PROBE_CHARS
    const style = getComputedStyle(this.screen)
    const fontSize = parseFloat(style.fontSize) || 14
    let lineHeight = parseFloat(style.lineHeight)
    if (!Number.isFinite(lineHeight) || lineHeight <= 0) lineHeight = fontSize * 1.35
    const cellWidth = Number.isFinite(width) && width > 0 ? width : fontSize * 0.6
    const cellHeight = Math.max(8, lineHeight)
    const padLeft = parseFloat(style.paddingLeft) || 0
    const padRight = parseFloat(style.paddingRight) || 0
    const padTop = parseFloat(style.paddingTop) || 0
    const padBottom = parseFloat(style.paddingBottom) || 0
    const availableWidth = Math.max(0, this.screen.clientWidth - padLeft - padRight)
    const availableHeight = Math.max(0, this.screen.clientHeight - padTop - padBottom)
    const cols = clamp(availableWidth / cellWidth, MIN_COLS, MAX_COLS)
    const rows = clamp(availableHeight / cellHeight, MIN_ROWS, MAX_ROWS)
    this.metrics = { cellWidth, cellHeight, cols, rows }
    return this.metrics
  }

  render(snapshot) {
    if (this.disposed || !snapshot) return
    this.snapshot = snapshot
    const defaultBg = Array.isArray(snapshot.defaultBg) ? snapshot.defaultBg : [0, 0, 0]
    const defaultFg = Array.isArray(snapshot.defaultFg) ? snapshot.defaultFg : [255, 255, 255]
    const defaultBgCss = cssColor(defaultBg)
    const defaultFgCss = cssColor(defaultFg)
    this.screen.style.backgroundColor = defaultBgCss
    this.screen.style.color = defaultFgCss
    const context = { defaultBg, defaultFg, defaultBgCss, defaultFgCss, cellHeight: this.metrics.cellHeight }
    const fragment = document.createDocumentFragment()
    for (const line of snapshot.lines) fragment.appendChild(buildLineRow(line, context))
    this.linesHost.replaceChildren(fragment)
    this.linesHost.appendChild(this.cursorEl)
    if (this.jumpButton) this.jumpButton.hidden = snapshot.viewportActive === true
    if (this.onViewportChange) this.onViewportChange(snapshot.viewportActive === true)
    this.updateCursor(snapshot.cursor)
  }

  updateCursor(cursor) {
    const el = this.cursorEl
    if (!el) return
    const hidden = typeof document !== "undefined" && document.hidden
    const show = Boolean(cursor && cursor.hasValue && cursor.visible && this.active && this.focused && this.visible && !hidden)
    if (!show) {
      el.hidden = true
      return
    }
    const metrics = this.metrics
    const style = cursor.visualStyle || "block"
    let width = metrics.cellWidth
    let height = metrics.cellHeight
    if (style === "bar") width = Math.max(2, Math.round(metrics.cellWidth * 0.15))
    if (style === "underline") height = Math.max(2, Math.round(metrics.cellHeight * 0.15))
    el.hidden = false
    el.style.left = cursor.x * metrics.cellWidth + "px"
    el.style.top = cursor.y * metrics.cellHeight + "px"
    el.style.width = width + "px"
    el.style.height = height + "px"
    const colorRgb = this.snapshot && Array.isArray(this.snapshot.cursorColor) ? this.snapshot.cursorColor : [255, 255, 255]
    const colorCss = cssColor(colorRgb)
    if (style === "block-hollow") {
      el.style.backgroundColor = "transparent"
      el.style.borderColor = colorCss
      el.classList.add("is-hollow")
    } else {
      el.style.backgroundColor = colorCss
      el.classList.remove("is-hollow")
    }
    el.classList.toggle("is-bar", style === "bar")
    el.classList.toggle("is-underline", style === "underline")
    el.classList.toggle("is-blinking", Boolean(cursor.blinking))
  }

  setFocused(value) {
    this.focused = Boolean(value)
    this.updateCursor(this.snapshot && this.snapshot.cursor)
  }

  setActive(value) {
    this.active = Boolean(value)
    this.updateCursor(this.snapshot && this.snapshot.cursor)
  }

  setVisible(value) {
    this.visible = Boolean(value)
    this.updateCursor(this.snapshot && this.snapshot.cursor)
  }

  clear() {
    this.snapshot = null
    this.cursorEl.hidden = true
    this.linesHost.replaceChildren(this.cursorEl)
    if (this.jumpButton) this.jumpButton.hidden = true
    if (this.onViewportChange) this.onViewportChange(true)
  }

  selectedText() {
    if (typeof window === "undefined" || typeof window.getSelection !== "function") return ""
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return ""
    const anchor = selection.anchorNode
    const focus = selection.focusNode
    if (!anchor || !focus) return ""
    if (!this.screen.contains(anchor) || !this.screen.contains(focus)) return ""
    return selection.toString()
  }

  handleClick(event) {
    if (!this.input || this.disposed) return
    if (event && event.target && typeof event.target.closest === "function" && event.target.closest("button")) return
    if (this.selectedText() !== "") return
    try {
      this.input.focus({ preventScroll: true })
    } catch {}
  }

  handleWheel(event) {
    if (this.disposed) return
    if (event && typeof event.preventDefault === "function") event.preventDefault()
    const delta = Number(event && event.deltaY) || 0
    if (delta === 0) return
    const metrics = this.metrics
    let lines = 0
    if (event.deltaMode === 1) lines = Math.round(delta)
    else if (event.deltaMode === 2) lines = Math.round(delta * metrics.rows)
    else lines = Math.round(delta / Math.max(8, metrics.cellHeight))
    if (lines === 0) lines = delta > 0 ? 1 : -1
    this.onScroll(lines)
  }

  handleTouchStart(event) {
    if (this.disposed || !event || !event.touches || event.touches.length !== 1) return
    const touch = event.touches[0]
    this.touch = {
      id: touch.identifier,
      startX: touch.clientX,
      startY: touch.clientY,
      applied: 0,
      scrolling: false,
    }
  }

  handleTouchMove(event) {
    if (this.disposed || !this.touch || !event || !event.touches || event.touches.length !== 1) return
    const touch = event.touches[0]
    const dx = this.touch.startX - touch.clientX
    const dy = this.touch.startY - touch.clientY
    if (!this.touch.scrolling) {
      if (Math.abs(dy) < 12 || Math.abs(dy) <= Math.abs(dx)) return
      this.touch.scrolling = true
    }
    if (typeof event.preventDefault === "function") event.preventDefault()
    const rowsMoved = Math.trunc(dy / Math.max(8, this.metrics.cellHeight))
    if (rowsMoved === this.touch.applied) return
    this.onScroll(rowsMoved - this.touch.applied)
    this.touch.applied = rowsMoved
  }

  handleTouchEnd() {
    this.touch = null
  }

  handleJump() {
    this.onScrollToBottom()
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this.screen) {
      this.screen.removeEventListener("wheel", this.handleWheel)
      this.screen.removeEventListener("touchstart", this.handleTouchStart)
      this.screen.removeEventListener("touchmove", this.handleTouchMove)
      this.screen.removeEventListener("touchend", this.handleTouchEnd)
      this.screen.removeEventListener("touchcancel", this.handleTouchEnd)
      this.screen.removeEventListener("click", this.handleClick)
    }
    if (this.jumpButton) this.jumpButton.removeEventListener("click", this.handleJump)
    if (this.probe && this.probe.parentNode) this.probe.parentNode.removeChild(this.probe)
  }
}

export function createTerminalRenderer(options) {
  return new TerminalRenderer(options)
}

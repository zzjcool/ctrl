import { el } from "./web-utils.js"
import { state, els } from "./store.js"
import { iconMarkup } from "./icons.js"
import { timeLabel } from "./time-format.js"
import { proseArrive } from "./arrival.js"
import { createDisclosure } from "./disclosure.js"

let invalidatePillAnchor = () => {}
let scheduleStickToBottom = () => {}
let onRowToggle = () => {}

const THINKING_LABEL_LIVE = "正在思考"
const THINKING_LABEL_SETTLED = "思考"
const THINKING_FOLD_MS = 1000
const THINKING_FOLLOW_GAP_PX = 40
const THINKING_WINDOW_LINES = 3
const THINKING_ROLL_KEEP = 4
const THINKING_ROLL_MS = 110
const THINKING_ROLL_SETTLE_MS = 260
const THINKING_MODE_WINDOW = "window"

function setThinkingAttr(node, name, value) {
  if (!node || typeof node.setAttribute !== "function") return false
  node.setAttribute(name, value)
  return true
}

function dropThinkingAttr(node, name) {
  if (!node || typeof node.removeAttribute !== "function") return false
  node.removeAttribute(name)
  return true
}

function readThinkingAttr(node, name) {
  if (!node || typeof node.getAttribute !== "function") return ""
  const value = node.getAttribute(name)
  return value === null || value === undefined ? "" : String(value)
}

function thinkingReducedMotion() {
  if (typeof window === "undefined" || !window || typeof window.matchMedia !== "function") return false
  const query = window.matchMedia("(prefers-reduced-motion: reduce)")
  return Boolean(query && query.matches === true)
}

function fallbackThinkingLines(text, keep) {
  if (text === "") return []
  const pieces = text.split("\n")
  const lines = []
  let start = 0
  for (let index = 0; index < pieces.length; index += 1) {
    const piece = pieces[index]
    if (index === pieces.length - 1 && piece === "" && pieces.length > 1) break
    lines.push({ start, text: piece })
    start += piece.length + 1
  }
  return lines.slice(-keep)
}

function measureThinkingLines(measure, text, keep) {
  if (!measure || text === "") return []
  measure.textContent = text
  const doc = measure.ownerDocument || (typeof document === "undefined" ? null : document)
  const node = measure.firstChild
  if (!doc || !node || node.nodeType !== 3 || typeof doc.createRange !== "function") {
    return fallbackThinkingLines(text, keep)
  }
  const range = doc.createRange()
  range.selectNodeContents(node)
  const rects = typeof range.getClientRects === "function" ? range.getClientRects() : []
  const tops = []
  for (let index = 0; index < rects.length; index += 1) {
    const rect = rects[index]
    if (!rect || !(rect.height > 0)) continue
    const top = Math.round(rect.top * 100) / 100
    let seen = false
    for (const known of tops) {
      if (Math.abs(known - top) < 1) seen = true
    }
    if (!seen) tops.push(top)
  }
  if (tops.length === 0) return fallbackThinkingLines(text, keep)
  tops.sort((left, right) => left - right)
  const first = Math.max(0, tops.length - keep)
  const starts = []
  for (let index = first; index < tops.length; index += 1) {
    let low = index === first ? 0 : starts[starts.length - 1] + 1
    let high = text.length
    while (low < high) {
      const mid = (low + high) >> 1
      range.setStart(node, mid)
      range.setEnd(node, Math.min(mid + 1, text.length))
      const rect = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null
      if (!rect || !(rect.height > 0) || rect.top >= tops[index] - 1) high = mid
      else low = mid + 1
    }
    starts.push(low)
  }
  const lines = []
  for (let index = 0; index < starts.length; index += 1) {
    const begin = starts[index]
    const end = index + 1 < starts.length ? starts[index + 1] : text.length
    lines.push({ start: begin, text: text.slice(begin, end).replace(/\n$/, "") })
  }
  return lines
}

function thinkingLineHeight(node, lines) {
  if (!node) return 0
  if (typeof node.lineHeight === "number" && node.lineHeight > 0) return node.lineHeight
  const sample = lines && lines.length > 0 ? lines[0].el : node.measure
  if (sample && typeof sample.getBoundingClientRect === "function") {
    const rect = sample.getBoundingClientRect()
    if (rect && rect.height > 0) {
      node.lineHeight = rect.height
      return rect.height
    }
  }
  const win = typeof window === "undefined" ? null : window
  if (win && typeof win.getComputedStyle === "function" && node.measure) {
    const parsed = Number.parseFloat(win.getComputedStyle(node.measure).lineHeight)
    if (Number.isFinite(parsed) && parsed > 0) {
      node.lineHeight = parsed
      return parsed
    }
  }
  return 0
}

function setThinkingRollTransform(node, shift) {
  if (!node || !node.roll) return
  setThinkingAttr(node.roll, "data-roll-shift", String(shift))
  if (node.roll.style && typeof node.roll.style === "object") {
    node.roll.style.transform = `translateY(${-shift}px)`
  }
}

function revealThinkingLines(node) {
  if (!node || !Array.isArray(node.rollLines)) return
  for (const line of node.rollLines) {
    if (!line || !line.el) continue
    if (readThinkingAttr(line.el, "data-roll-state") === "entering") dropThinkingAttr(line.el, "data-roll-state")
  }
}

function scheduleThinkingReveal(node) {
  if (!node || node.revealFrame) return
  const win = typeof window === "undefined" ? null : window
  if (!win || typeof win.requestAnimationFrame !== "function") {
    revealThinkingLines(node)
    return
  }
  node.revealFrame = win.requestAnimationFrame(() => {
    node.revealFrame = 0
    revealThinkingLines(node)
  })
}

function thinkingLineText(text) {
  return text === "" ? " " : text
}

function createThinkingLine(node, entry, animate) {
  const line = el("div", "thinking-line")
  line.textContent = thinkingLineText(entry.text)
  if (animate) setThinkingAttr(line, "data-roll-state", "entering")
  node.roll.appendChild(line)
  return { start: entry.start, text: entry.text, el: line }
}

function pruneThinkingLines(node, keep) {
  const lines = Array.isArray(node.rollLines) ? node.rollLines : []
  const excess = lines.length - keep
  if (excess <= 0) return lines
  for (let index = 0; index < excess; index += 1) {
    const line = lines[index]
    if (line && line.el && typeof line.el.remove === "function") line.el.remove()
  }
  node.rollLines = lines.slice(excess)
  return node.rollLines
}

function cleanupThinkingRoll(node) {
  if (!node) return
  node.rollCleanup = 0
  if (!node.roll || !Array.isArray(node.rollLines)) return
  const lines = pruneThinkingLines(node, THINKING_ROLL_KEEP)
  const height = thinkingLineHeight(node, lines)
  const shift = Math.max(0, lines.length - THINKING_WINDOW_LINES) * height
  setThinkingAttr(node.roll, "data-roll-reset", "true")
  setThinkingRollTransform(node, shift)
  if (typeof node.roll.getBoundingClientRect === "function") node.roll.getBoundingClientRect()
  dropThinkingAttr(node.roll, "data-roll-reset")
}

function scheduleThinkingCleanup(node) {
  if (!node) return
  const win = typeof window === "undefined" ? null : window
  if (!win || typeof win.setTimeout !== "function") return
  if (node.rollCleanup) win.clearTimeout(node.rollCleanup)
  node.rollCleanup = win.setTimeout(() => cleanupThinkingRoll(node), THINKING_ROLL_SETTLE_MS)
}

function renderThinkingRoll(node) {
  if (!node || !node.roll || !node.measure || !node.text) return
  const text = typeof node.text.textContent === "string" ? node.text.textContent : ""
  const reduced = thinkingReducedMotion()
  const keep = reduced ? THINKING_WINDOW_LINES : THINKING_ROLL_KEEP
  const entries = measureThinkingLines(node.measure, text, keep)
  const previous = Array.isArray(node.rollLines) ? node.rollLines : []
  const mapped = []
  for (const entry of entries) {
    const found = previous.find((item) => item.start === entry.start)
    if (found) {
      if (found.text !== entry.text) {
        found.text = entry.text
        found.el.textContent = thinkingLineText(entry.text)
      }
      if (!mapped.includes(found)) mapped.push(found)
      continue
    }
    mapped.push(createThinkingLine(node, entry, !reduced && previous.length > 0))
  }
  const firstStart = entries.length > 0 ? entries[0].start : Infinity
  const older = reduced ? [] : previous.filter((item) => item.start < firstStart && !mapped.includes(item))
  for (const item of previous) {
    if (mapped.includes(item) || older.includes(item)) continue
    if (item && item.el && typeof item.el.remove === "function") item.el.remove()
  }
  const lines = [...older, ...mapped]
  node.rollLines = lines
  const total = lines.length
  const visibleFrom = Math.max(0, total - THINKING_WINDOW_LINES)
  for (let index = 0; index < total; index += 1) {
    const line = lines[index]
    if (!line || !line.el) continue
    if (reduced) dropThinkingAttr(line.el, "data-roll-state")
    else if (index < visibleFrom) setThinkingAttr(line.el, "data-roll-state", "leaving")
    else if (readThinkingAttr(line.el, "data-roll-state") === "leaving") dropThinkingAttr(line.el, "data-roll-state")
  }
  const height = thinkingLineHeight(node, lines)
  const shift = reduced ? 0 : Math.max(0, total - THINKING_WINDOW_LINES) * height
  setThinkingRollTransform(node, shift)
  setThinkingAttr(node.roll, "data-roll-hidden", String(Math.max(0, total - THINKING_WINDOW_LINES)))
  if (reduced) {
    dropThinkingAttr(node.roll, "data-roll-reset")
    return
  }
  const entering = lines.some((line) => line && readThinkingAttr(line.el, "data-roll-state") === "entering")
  if (entering) scheduleThinkingReveal(node)
  if (total > THINKING_WINDOW_LINES) scheduleThinkingCleanup(node)
}

function stopThinkingRollTimers(node) {
  if (!node) return
  const win = typeof window === "undefined" ? null : window
  if (node.rollTimer && win && typeof win.clearTimeout === "function") {
    win.clearTimeout(node.rollTimer)
    node.rollTimer = 0
  }
  if (node.rollPendingTimer && win && typeof win.clearTimeout === "function") {
    win.clearTimeout(node.rollPendingTimer)
    node.rollPendingTimer = 0
  }
  if (node.rollCleanup && win && typeof win.clearTimeout === "function") {
    win.clearTimeout(node.rollCleanup)
    node.rollCleanup = 0
  }
  if (node.revealFrame && win && typeof win.cancelAnimationFrame === "function") {
    win.cancelAnimationFrame(node.revealFrame)
    node.revealFrame = 0
  }
}

function scheduleThinkingRollTick(node) {
  if (!node || node.rollPendingTimer) return
  const win = typeof window === "undefined" ? null : window
  if (!win || typeof win.setTimeout !== "function") return
  node.rollPendingTimer = win.setTimeout(() => {
    node.rollPendingTimer = 0
    if (!node || node.mode !== THINKING_MODE_WINDOW) return
    const pending = typeof node.rollPending === "string" ? node.rollPending : ""
    node.rollPending = ""
    if (pending === "" || pending === node.rollDrawn) return
    node.rollDrawn = pending
    renderThinkingRoll(node)
  }, THINKING_ROLL_MS)
}

function requestThinkingRoll(node) {
  if (!node || !node.roll || !node.text) return
  if (node.mode !== THINKING_MODE_WINDOW) return
  const text = typeof node.text.textContent === "string" ? node.text.textContent : ""
  if (thinkingReducedMotion()) {
    node.rollPending = ""
    node.rollDrawn = text
    renderThinkingRoll(node)
    return
  }
  if (node.rollPendingTimer) {
    node.rollPending = text
    return
  }
  if (node.rollDrawn === text) return
  if (node.rollDrawn === undefined) {
    node.rollDrawn = text
    renderThinkingRoll(node)
    return
  }
  node.rollDrawn = ""
  node.rollPending = text
  scheduleThinkingRollTick(node)
}

function thinkingBlock(text, label) {
  const block = el("div", "thinking disclosure")
  const toggle = el("button", "thinking-title disclosure-head")
  toggle.type = "button"
  toggle.innerHTML = iconMarkup("chevron-down", "thinking-mark")
  const name = el("span", "thinking-label", label)
  toggle.appendChild(name)
  const content = el("div", "disclosure-track")
  const clip = el("div", "disclosure-clip")
  const windowBox = el("div", "thinking-window")
  const measure = el("div", "thinking-measure")
  const roll = el("div", "thinking-roll")
  windowBox.append(measure, roll)
  const body = el("p", "thinking-text disclosure-body")
  body.textContent = text
  clip.append(windowBox, body)
  content.appendChild(clip)
  block.append(toggle, content)
  const disclosure = createDisclosure({
    mode: "track",
    doc: typeof document === "undefined" ? null : document,
    win: typeof window === "undefined" ? null : window,
    nodes: { root: block, head: toggle, content, body },
    userAttrs: { "data-reader-open": "true" },
    onToggle: () => onRowToggle(),
  })
  return { block, toggle, label: name, content, text: body, measure, window: windowBox, roll, disclosure }
}

function setThinkingWindowMode(node) {
  if (!node) return
  node.mode = THINKING_MODE_WINDOW
  setThinkingAttr(node.block, "data-thinking-mode", THINKING_MODE_WINDOW)
}

function setThinkingFullMode(node) {
  if (!node) return
  node.full = true
  node.mode = "full"
  dropThinkingAttr(node.block, "data-thinking-mode")
  stopThinkingRollTimers(node)
}

function handleThinkingToggle(node) {
  if (!node) return
  node.manual = true
  stopThinkingFold(node)
  const open = thinkingOpen(node)
  if (!node.full) {
    setThinkingFullMode(node)
    if (!open) {
      node.disclosure.setOpen(true)
      setThinkingAttr(node.block, "data-reader-open", "true")
    }
    return
  }
  if (open) setThinkingAttr(node.block, "data-reader-open", "true")
}

function buildThinking() {
  const row = el("div", "row row-agent row-thinking")
  const time = document.createElement("time")
  time.className = "row-time"
  time.textContent = timeLabel(new Date())
  const body = el("div", "row-body")
  const parts = thinkingBlock("", THINKING_LABEL_LIVE)
  body.appendChild(parts.block)
  row.append(body, time)
  const node = {
    row,
    block: parts.block,
    toggle: parts.toggle,
    label: parts.label,
    content: parts.content,
    text: parts.text,
    measure: parts.measure,
    window: parts.window,
    roll: parts.roll,
    disclosure: parts.disclosure,
    manual: false,
    live: true,
    full: false,
    mode: THINKING_MODE_WINDOW,
    timer: 0,
    turnKey: "",
    rollLines: [],
    rollDrawn: undefined,
    rollPending: "",
    rollPendingTimer: 0,
    rollCleanup: 0,
    revealFrame: 0,
    lineHeight: 0,
  }
  setThinkingWindowMode(node)
  node.toggle.addEventListener("click", () => handleThinkingToggle(node))
  return node
}

function setThinkingOpen(node, open) {
  node.disclosure.setOpen(open)
}

function thinkingOpen(node) {
  return node.disclosure.isOpen()
}

function stopThinkingFold(node) {
  if (!node.timer) return
  window.clearTimeout(node.timer)
  node.timer = 0
}

function growThinking(node) {
  node.disclosure.grow(() => node.manual)
}

function foldThinkingSoon(node) {
  if (node.manual || node.timer || !thinkingOpen(node)) return
  node.timer = window.setTimeout(() => {
    node.timer = 0
    if (node.manual) return
    setThinkingOpen(node, false)
  }, THINKING_FOLD_MS)
}

function thinkingLedger() {
  if (!Array.isArray(state.thinkingBlocks)) state.thinkingBlocks = []
  return state.thinkingBlocks
}

function pruneLiveThinking() {
  const ledger = thinkingLedger()
  const kept = []
  for (const entry of ledger) {
    if (!entry || !entry.node) continue
    const row = entry.node.row
    if (row && row.parentNode === null) continue
    kept.push(entry)
  }
  if (kept.length > 16) kept.splice(0, kept.length - 16)
  state.thinkingBlocks = kept
  return kept
}

function rememberLiveThinking(node, turnKey) {
  const ledger = pruneLiveThinking()
  if (ledger.some((entry) => entry.node === node)) return
  ledger.push({ node, turnKey, claimed: false })
}

function thinkingTurnTime(entry) {
  const key =
    entry && typeof entry.turnKey === "string"
      ? entry.turnKey
      : entry && entry.node && typeof entry.node.turnKey === "string"
        ? entry.node.turnKey
        : ""
  const ms = Date.parse(key)
  return Number.isFinite(ms) ? ms : null
}

function thinkingEntryMatchesTurn(entry, at) {
  const turnTime = thinkingTurnTime(entry)
  if (turnTime === null) return true
  if (!Number.isFinite(at)) return false
  return at >= turnTime
}

function relatedThinking(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false
  if (left.trim() === "" || right.trim() === "") return false
  return left === right || left.startsWith(right) || right.startsWith(left)
}

function liveThinkingText(node) {
  if (!node || !node.text) return ""
  return typeof node.text.textContent === "string" ? node.text.textContent : ""
}

function updateLiveThinkingText(node, text) {
  if (!node || !node.text || typeof text !== "string") return false
  const current = liveThinkingText(node)
  if (text.length <= current.length) return false
  if (current !== "" && !text.startsWith(current)) return false
  node.text.textContent = text
  if (node.roll && node.mode === THINKING_MODE_WINDOW) requestThinkingRoll(node)
  if (state.thinkingEl === node && state.turn && typeof state.turn === "object") {
    state.turn = { ...state.turn, thinking: text }
  }
  return true
}

function claimLiveThinking(text, at) {
  if (typeof text !== "string" || text.trim() === "") return null
  const entries = pruneLiveThinking()
  const active = state.thinkingEl
  let fallback = null
  if (active && !entries.some((entry) => entry.node === active)) {
    entries.push({ node: active, turnKey: active.turnKey, claimed: false })
  }
  for (const entry of entries) {
    if (!entry || !entry.node) continue
    if (entry.claimed === true) continue
    if (!thinkingEntryMatchesTurn(entry, at)) continue
    const current = liveThinkingText(entry.node)
    if (relatedThinking(current, text)) {
      entry.claimed = true
      if (text.length > current.length && text.startsWith(current)) updateLiveThinkingText(entry.node, text)
      return entry.node
    }
    if (current === "" && active === entry.node && fallback === null) fallback = entry
  }
  if (fallback !== null) {
    fallback.claimed = true
    updateLiveThinkingText(fallback.node, text)
    return fallback.node
  }
  return null
}

function discardThinking() {
  const node = state.thinkingEl
  state.thinkingEl = null
  if (!node) return
  stopThinkingFold(node)
  stopThinkingRollTimers(node)
  if (node.row && typeof node.row.remove === "function") node.row.remove()
  if (Array.isArray(state.thinkingBlocks)) {
    state.thinkingBlocks = state.thinkingBlocks.filter((entry) => !entry || entry.node !== node)
  }
}

function settleThinking() {
  const node = state.thinkingEl
  if (!node) return
  state.thinkingEl = null
  node.live = false
  node.label.textContent = THINKING_LABEL_SETTLED
  if (!node.manual) foldThinkingSoon(node)
}

function thinkingText() {
  const turn = state.turn
  if (!turn || typeof turn.thinking !== "string") return ""
  return turn.thinking.trim() === "" ? "" : turn.thinking
}

function streamingText() {
  const turn = state.turn
  if (!turn || turn.running !== true || typeof turn.partial !== "string") return ""
  return turn.partial
}

function nearTimelineBottom() {
  const box = els.timeline
  if (!box) return false
  return box.scrollHeight - box.clientHeight - box.scrollTop < THINKING_FOLLOW_GAP_PX
}

function thinkingLivePhase(turn) {
  if (!turn || typeof turn.phase !== "string" || turn.phase === "") return true
  return turn.phase === "thinking"
}

function syncThinking() {
  const text = thinkingText()
  const turn = state.turn
  const running = Boolean(turn && turn.running === true)
  const key = running && typeof turn.startedAt === "string" ? turn.startedAt : ""
  if (state.thinkingEl && (state.thinkingEl.turnKey !== key || text === "")) settleThinking()
  if (text === "") return
  let fresh = false
  if (!state.thinkingEl) {
    state.thinkingEl = buildThinking()
    state.thinkingEl.turnKey = key
    invalidatePillAnchor()
    fresh = true
  }
  const node = state.thinkingEl
  const grew = node.text.textContent !== text
  const live = thinkingLivePhase(turn) && streamingText() === ""
  const follow = grew && nearTimelineBottom()
  if (grew) node.text.textContent = text
  if (live !== node.live) {
    node.live = live
    node.label.textContent = live ? THINKING_LABEL_LIVE : THINKING_LABEL_SETTLED
  }
  if (live) stopThinkingFold(node)
  if (!fresh && grew && live && !node.manual && !thinkingOpen(node)) growThinking(node)
  const anchor = state.partialEl && state.partialEl.row.parentNode === els.rows ? state.partialEl.row : null
  if (node.row.parentNode !== els.rows) {
    if (anchor !== null) els.rows.insertBefore(node.row, anchor)
    else els.rows.appendChild(node.row)
  }
  if (fresh) rememberLiveThinking(node, key)
  if (fresh) proseArrive([node.block])
  if (fresh) growThinking(node)
  if (!live) foldThinkingSoon(node)
  if (grew || fresh) requestThinkingRoll(node)
  if (follow) scheduleStickToBottom()
}

export { THINKING_LABEL_LIVE, THINKING_LABEL_SETTLED, THINKING_FOLD_MS, THINKING_ROLL_MS, THINKING_ROLL_SETTLE_MS, THINKING_WINDOW_LINES, thinkingBlock, buildThinking, setThinkingOpen, thinkingOpen, settleThinking, claimLiveThinking, updateLiveThinkingText, discardThinking, thinkingText, streamingText, syncThinking }

export function wireThinking(deps) {
  ({ invalidatePillAnchor, scheduleStickToBottom, onRowToggle } = deps)
}

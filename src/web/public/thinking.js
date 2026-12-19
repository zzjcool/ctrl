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

function thinkingBlock(text, label) {
  const block = el("div", "thinking disclosure")
  const toggle = el("button", "thinking-title disclosure-head")
  toggle.type = "button"
  toggle.innerHTML = iconMarkup("chevron-down", "thinking-mark")
  const name = el("span", "thinking-label", label)
  toggle.appendChild(name)
  const content = el("div", "disclosure-track")
  const clip = el("div", "disclosure-clip")
  const body = el("p", "thinking-text disclosure-body")
  body.textContent = text
  clip.appendChild(body)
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
  return { block, toggle, label: name, content, text: body, disclosure }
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
    disclosure: parts.disclosure,
    manual: false,
    live: true,
    timer: 0,
    turnKey: "",
  }
  node.toggle.addEventListener("click", () => {
    node.manual = true
    stopThinkingFold(node)
  })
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
  if (follow) scheduleStickToBottom()
}

export { THINKING_LABEL_LIVE, THINKING_LABEL_SETTLED, THINKING_FOLD_MS, thinkingBlock, buildThinking, setThinkingOpen, thinkingOpen, settleThinking, claimLiveThinking, updateLiveThinkingText, discardThinking, thinkingText, streamingText, syncThinking }

export function wireThinking(deps) {
  ({ invalidatePillAnchor, scheduleStickToBottom, onRowToggle } = deps)
}

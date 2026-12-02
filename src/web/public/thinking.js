import { el } from "./web-utils.js"
import { state, els } from "./store.js"
import { iconMarkup } from "./icons.js"
import { timeLabel } from "./time-format.js"
import { proseArrive } from "./arrival.js"

let invalidatePillAnchor = () => {}
let scheduleStickToBottom = () => {}

const THINKING_LABEL_LIVE = "正在思考"
const THINKING_LABEL_SETTLED = "思考"
const THINKING_FOLD_MS = 1000

function thinkingBlock(text, label) {
  const block = el("div", "thinking disclosure")
  const toggle = el("button", "thinking-title disclosure-head")
  toggle.type = "button"
  toggle.setAttribute("aria-expanded", "false")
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
  toggle.addEventListener("click", () => {
    const open = toggle.getAttribute("aria-expanded") !== "true"
    toggle.setAttribute("aria-expanded", open ? "true" : "false")
    block.setAttribute("data-disclosure-open", open ? "true" : "false")
    if (open) {
      block.setAttribute("data-reader-open", "true")
      block.setAttribute("data-disclosure-uncapped", "true")
    } else {
      block.removeAttribute("data-reader-open")
      block.removeAttribute("data-disclosure-uncapped")
    }
  })
  return { block, toggle, label: name, content, text: body }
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
    manual: false,
    live: true,
    opening: false,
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
  node.toggle.setAttribute("aria-expanded", open ? "true" : "false")
  node.block.setAttribute("data-disclosure-open", open ? "true" : "false")
}

function thinkingOpen(node) {
  return node.toggle.getAttribute("aria-expanded") === "true"
}

function stopThinkingFold(node) {
  if (!node.timer) return
  window.clearTimeout(node.timer)
  node.timer = 0
}

function growThinking(node) {
  if (node.opening) return
  node.opening = true
  window.requestAnimationFrame(() => {
    node.opening = false
    if (node.manual) return
    node.content.getBoundingClientRect()
    setThinkingOpen(node, true)
  })
}

function foldThinkingSoon(node) {
  if (node.manual || node.timer || !thinkingOpen(node)) return
  node.timer = window.setTimeout(() => {
    node.timer = 0
    if (node.manual) return
    setThinkingOpen(node, false)
  }, THINKING_FOLD_MS)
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
  return turn.thinking
}

function streamingText() {
  const turn = state.turn
  if (!turn || turn.running !== true || typeof turn.partial !== "string") return ""
  return turn.partial
}

function syncThinking() {
  const text = thinkingText()
  const turn = state.turn
  const running = Boolean(turn && turn.running === true)
  const key = running && typeof turn.startedAt === "string" ? turn.startedAt : ""
  if (state.thinkingEl && (state.thinkingEl.turnKey !== key || (text === "" && !running))) settleThinking()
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
  if (grew) node.text.textContent = text
  const answering = streamingText() !== ""
  if (answering === node.live) {
    node.live = !answering
    node.label.textContent = answering ? THINKING_LABEL_SETTLED : THINKING_LABEL_LIVE
  }
  if (answering) foldThinkingSoon(node)
  else stopThinkingFold(node)
  if (!fresh && grew && !answering && !node.manual && !thinkingOpen(node)) growThinking(node)
  const anchor = state.partialEl && state.partialEl.row.parentNode === els.rows ? state.partialEl.row : null
  if (node.row.parentNode !== els.rows) {
    if (anchor !== null) els.rows.insertBefore(node.row, anchor)
    else els.rows.appendChild(node.row)
  }
  if (fresh) proseArrive([node.block])
  if (fresh) growThinking(node)
  scheduleStickToBottom()
}

export { THINKING_LABEL_LIVE, THINKING_LABEL_SETTLED, THINKING_FOLD_MS, thinkingBlock, buildThinking, setThinkingOpen, thinkingOpen, stopThinkingFold, growThinking, foldThinkingSoon, settleThinking, thinkingText, streamingText, syncThinking }

export function wireThinking(deps) {
  ({ invalidatePillAnchor, scheduleStickToBottom } = deps)
}

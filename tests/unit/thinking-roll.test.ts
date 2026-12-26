import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { createDisclosure } from "../../src/web/public/disclosure.js"
import * as streamMetrics from "../../src/web/public/stream-metrics.js"
import { webModuleSource } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const thinkingModule = readFileSync(path.join(repoRoot, "src/web/public/thinking.js"), "utf8")

function sliceModule(source: string, marker: string, until: string): string {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `the module is missing ${marker}`)
  const end = source.indexOf(until, start)
  assert.ok(end > start, `the module is missing ${until} after ${marker}`)
  return source.slice(start, end)
}

const thinkingSource = sliceModule(thinkingModule, "const THINKING_LABEL_LIVE", "\nexport {")
const thinkingRevealModule = readFileSync(path.join(repoRoot, "src/web/public/thinking-reveal.js"), "utf8")
const thinkingRevealSource = sliceModule(thinkingRevealModule, "const THINKING_REVEAL_RATE_WINDOW_MS", "\nexport {")
const arrivalSource = webModuleSource("arrival.js")

function rulesOf(source: string, selector: string): Array<{ property: string; value: string }> {
  const found: Array<{ property: string; value: string }> = []
  const trimmed = source.replace(/\/\*[\s\S]*?\*\//g, "")
  for (const match of trimmed.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = (match[1] ?? "").split(",").map((part) => part.replace(/\s+/g, " ").trim())
    if (!selectors.includes(selector)) continue
    for (const part of (match[2] ?? "").split(";")) {
      const colon = part.indexOf(":")
      if (colon <= 0) continue
      found.push({ property: part.slice(0, colon).trim(), value: part.slice(colon + 1).trim() })
    }
  }
  return found
}

function declaredValue(selector: string, property: string): string[] {
  return rulesOf(styles, selector).filter((item) => item.property === property).map((item) => item.value)
}

class FakeNode {
  tagName: string
  className = ""
  type = ""
  hidden = false
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  clientWidth = 0
  offsetWidth = 0
  parentNode: FakeNode | null = null
  children: FakeNode[] = []
  attributes = new Map<string, string>()
  listeners = new Map<string, Array<(event?: unknown) => void>>()
  ownerDocument: FakeDocument
  canvasContext: { font: string; measureText: (text: string) => { width: number } } | null = null
  private body = ""

  constructor(tagName: string, doc: FakeDocument) {
    this.tagName = tagName
    this.ownerDocument = doc
  }

  get textContent(): string {
    return this.body
  }

  set textContent(value: string) {
    this.body = String(value ?? "")
  }

  get innerHTML(): string {
    return this.body
  }

  set innerHTML(value: string) {
    this.body = String(value ?? "")
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
    if (name === "hidden") this.hidden = true
  }

  getAttribute(name: string): string {
    return this.attributes.get(name) ?? ""
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
    if (name === "hidden") this.hidden = false
  }

  addEventListener(event: string, handler: (event?: unknown) => void): void {
    const list = this.listeners.get(event) ?? []
    list.push(handler)
    this.listeners.set(event, list)
  }

  click(): void {
    for (const handler of this.listeners.get("click") ?? []) handler()
  }

  appendChild(child: FakeNode): FakeNode {
    child.remove()
    child.parentNode = this
    this.children.push(child)
    return child
  }

  append(...nodes: FakeNode[]): void {
    for (const node of nodes) this.appendChild(node)
  }

  insertBefore(child: FakeNode, reference: FakeNode | null): FakeNode {
    child.remove()
    child.parentNode = this
    const at = reference === null ? -1 : this.children.indexOf(reference)
    this.children.splice(at < 0 ? this.children.length : at, 0, child)
    return child
  }

  remove(): void {
    if (this.parentNode === null) return
    const at = this.parentNode.children.indexOf(this)
    if (at >= 0) this.parentNode.children.splice(at, 1)
    this.parentNode = null
  }

  getBoundingClientRect(): { height: number; width: number } {
    return { height: 0, width: 0 }
  }

  getContext(kind: string): { font: string; measureText: (text: string) => { width: number } } | null {
    if (kind !== "2d") return null
    if (this.canvasContext === null) {
      this.canvasContext = {
        font: "12px monospace",
        measureText(text: string) {
          const chars = Array.from(text)
          const cjk = chars.some((ch) => (ch.codePointAt(0) || 0) > 0x2e7f)
          const width = this.font.includes("14px") ? (cjk ? 11 : 6.5) : (cjk ? 14 : 8)
          return { width: chars.length * width }
        },
      }
    }
    return this.canvasContext
  }
}

class FakeDocument {
  createElement(tagName: string): FakeNode {
    return new FakeNode(tagName, this)
  }
}

interface ThinkingNode {
  row: FakeNode
  block: FakeNode
  toggle: FakeNode
  label: FakeNode
  foldLabel: FakeNode
  liveEl: FakeNode
  spark: FakeNode
  dots: Array<{ el: FakeNode }>
  viewport: FakeNode
  track: FakeNode
  staticLine: FakeNode
  text: FakeNode
  chars: Array<{ el: FakeNode; ch: string; left: number; width: number; right: number; blur: number; opacity: number }>
  display: string
  manual: boolean
  live: boolean
  reduced: boolean
  phase: string
  turnKey: string
  trackX: number
  chars_: unknown
  entrance: { t: number; scale: number; y: number; opacity: number; sparkScale: number; sparkRot: number; burst: number[] }
  exit: { p: number; blur: number; opacity: number; scale: number; y: number; coast: number; sparkOpacity: number; labelOpacity: number; toggleOpacity: number }
  entranceDone: boolean
  raf: number
  trace: Record<string, unknown>
}

interface Harness {
  state: Record<string, unknown>
  rows: FakeNode
  node: () => ThinkingNode | null
  think: (text: string) => void
  answer: (text: string) => void
  endTurn: () => void
  sync: () => void
  advance: (ms: number) => void
  frame: (ms: number) => number
  runFrames: (ms: number, step?: number) => number
  pendingTimers: () => number
  pendingFrames: () => number
  open: () => boolean
  buildThinking: () => ThinkingNode
  thinkingBlock: (text: string, label: string) => ThinkingNode
  claimLiveThinking: (text: string, at: number) => ThinkingNode | null
  discardThinking: () => void
  updateLiveThinkingText: (node: ThinkingNode, text: string) => boolean
  rowsText: () => string[]
}

function rollClock(reduced: boolean, start = 0) {
  const timers = new Map<number, { at: number; handler: () => void }>()
  const frames = new Map<number, (stamp: number) => void>()
  let nextTimer = 1
  let nextFrame = 1
  let clock = start
  const window = {
    matchMedia: (query: string) => ({ matches: reduced && query.includes("prefers-reduced-motion") }),
    performance: { now: () => clock },
    requestAnimationFrame: (handler: (stamp: number) => void) => {
      const id = nextFrame
      nextFrame += 1
      frames.set(id, handler)
      return id
    },
    cancelAnimationFrame: (id: number) => {
      frames.delete(id)
    },
    setTimeout: (handler: () => void, ms: number) => {
      const id = nextTimer
      nextTimer += 1
      timers.set(id, { at: clock + ms, handler })
      return id
    },
    clearTimeout: (id: number) => {
      timers.delete(id)
    },
  }
  const advance = (ms: number) => {
    const target = clock + ms
    for (;;) {
      let due: [number, { at: number; handler: () => void }] | null = null
      for (const entry of timers) {
        if (entry[1].at > target) continue
        if (due === null || entry[1].at < due[1].at) due = entry
      }
      if (due === null) break
      timers.delete(due[0])
      clock = due[1].at
      due[1].handler()
    }
    clock = target
  }
  const frame = (ms: number) => {
    clock += ms
    const queued = [...frames.entries()]
    frames.clear()
    for (const [, handler] of queued) handler(clock)
    return queued.length
  }
  const runFrames = (ms: number, step = 16) => {
    let used = 0
    let calls = 0
    while (used < ms) {
      const count = frame(step)
      if (count === 0) break
      calls += count
      used += step
    }
    clock += Math.max(0, ms - used)
    return calls
  }
  return { window, advance, frame, runFrames, pendingTimers: () => timers.size, pendingFrames: () => frames.size }
}

function rollFactory(state: Record<string, unknown>, els: unknown, win: unknown, document: FakeDocument) {
  const el = (tag: string, className: string, text?: string): FakeNode => {
    const node = new FakeNode(tag, document)
    if (className) node.className = className
    if (text !== undefined && text !== null) node.textContent = String(text)
    return node
  }
  const factory = new Function(
    "state",
    "els",
    "window",
    "document",
    "el",
    "timeLabel",
    "iconMarkup",
    "createDisclosure",
    "proseArrive",
    "onRowToggle",
    "invalidatePillAnchor",
    "scheduleStickToBottom",
    "placeQuoteClock",
    "streamMetrics",
    `${arrivalSource}\n${webModuleSource("timeline-order.js")}\n${thinkingRevealSource}\n${thinkingSource}\nreturn { buildThinking, thinkingBlock, syncThinking, claimLiveThinking, updateLiveThinkingText, discardThinking }`,
  ) as (
    state: unknown,
    els: unknown,
    window: unknown,
    document: unknown,
    el: unknown,
    timeLabel: () => string,
    iconMarkup: (name: string, className?: string) => string,
    createDisclosure: (options?: unknown) => unknown,
    proseArrive: () => void,
    onRowToggle: () => void,
    invalidatePillAnchor: () => void,
    scheduleStickToBottom: () => void,
    placeQuoteClock: unknown,
    streamMetrics: unknown,
  ) => {
    buildThinking: () => ThinkingNode
    thinkingBlock: (text: string, label: string) => ThinkingNode
    syncThinking: () => void
    claimLiveThinking: (text: string, at: number) => ThinkingNode | null
    updateLiveThinkingText: (node: ThinkingNode, text: string) => boolean
    discardThinking: () => void
  }
  return factory(
    state,
    els,
    win,
    document,
    el,
    () => "09:41",
    (name: string, className?: string) =>
      `<span class="icon ${className ?? ""}" data-icon-name="${name}" aria-hidden="true"></span>`,
    (options?: unknown) => createDisclosure(options as Parameters<typeof createDisclosure>[0]),
    () => {},
    () => {},
    () => {},
    () => {},
    (row: { appendChild: (node: unknown) => void }, time: unknown) => { row.appendChild(time); return time },
    streamMetrics,
  )
}

function rollHarness(options: { reduced?: boolean; width?: number } = {}): Harness {
  const document = new FakeDocument()
  const rows = new FakeNode("div", document)
  const state: Record<string, unknown> = {
    thinkingEl: null,
    thinkingBlocks: [],
    turn: null,
    partialEl: null,
    rows: [],
    stickToBottom: true,
  }
  const els = {
    rows,
    timeline: { scrollHeight: 1000, clientHeight: 100, scrollTop: 990 },
    composerBox: new FakeNode("div", document),
  }
  const clock = rollClock(options.reduced === true)
  const api = rollFactory(state, els, clock.window, document)
  const node = () => (state.thinkingEl as ThinkingNode | null) ?? null
  const turn = (extra: Record<string, unknown>) => {
    const prior = (state.turn as Record<string, unknown> | null) ?? {}
    state.turn = { ...prior, running: true, startedAt: "2026-11-27T09:40:00.000Z", ...extra }
  }
  return {
    state,
    rows,
    node,
    think: (text: string) => turn({ phase: "thinking", thinking: text }),
    answer: (text: string) => turn({ phase: "writing", partial: text }),
    endTurn: () => {
      state.turn = { running: false }
    },
    sync: () => api.syncThinking(),
    buildThinking: () => api.buildThinking(),
    thinkingBlock: (text: string, label: string) => api.thinkingBlock(text, label),
    claimLiveThinking: (text: string, at: number) => api.claimLiveThinking(text, at),
    discardThinking: () => api.discardThinking(),
    updateLiveThinkingText: (current: ThinkingNode, text: string) => api.updateLiveThinkingText(current, text),
    advance: clock.advance,
    frame: clock.frame,
    runFrames: clock.runFrames,
    pendingTimers: clock.pendingTimers,
    pendingFrames: clock.pendingFrames,
    open: () => node()?.toggle.getAttribute("aria-expanded") === "true",
    rowsText: () => rows.children.map((child) => child.textContent),
  }
}

function settledNode(ui: Harness, thinkText: string): ThinkingNode {
  ui.think(thinkText)
  ui.sync()
  const node = ui.node()
  assert.ok(node)
  ui.answer("答")
  ui.sync()
  ui.advance(1000)
  return node
}

test("the single line thought keeps the 28px row and shares the motion tokens", () => {
  assert.deepEqual(declaredValue(".thinking-live", "height"), ["28px"])
  assert.deepEqual(declaredValue(".thinking-fold", "height"), ["28px"])
  assert.deepEqual(declaredValue(".thinking-viewport", "height"), ["24px"])
  assert.deepEqual(declaredValue(".thinking-track", "white-space"), ["nowrap"])
  const sparkAnimations = declaredValue(".thinking-spark svg", "animation")
  assert.equal(sparkAnimations[0], "sparkle-breathe var(--motion-pulse) ease-in-out infinite")
  assert.equal(sparkAnimations.includes("none"), true)
  assert.deepEqual(declaredValue(".thinking-fold .thinking-mark", "transition"), ["transform var(--motion-fast) ease"])
  assert.deepEqual(declaredValue('.thinking-fold[aria-expanded="true"] .thinking-mark', "transform"), ["rotate(90deg)"])
  assert.equal(styles.includes("--clamp-thought-live"), false, "the three line clamp token is gone")
  assert.equal(styles.includes(".thinking-window"), false, "the three line window rules are gone")
  assert.match(styles, /@keyframes sparkle-breathe/)
  assert.match(styles, /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.thinking-spark svg\s*\{\s*animation: none;/)
  assert.match(thinkingModule, /matchMedia\("\(prefers-reduced-motion: reduce\)"\)/)
})

test("the live thinking line paints no border, fill, or gradient at its left edge", () => {
  for (const selector of [".thinking", ".thinking-live", ".thinking-viewport", ".thinking-track", ".thinking-static"]) {
    assert.deepEqual(declaredValue(selector, "border-left"), [])
    assert.deepEqual(declaredValue(selector, "border"), [])
    assert.deepEqual(declaredValue(selector, "background"), [])
    assert.deepEqual(declaredValue(selector, "background-image"), [])
    assert.deepEqual(declaredValue(selector, "mask-image"), [])
    assert.deepEqual(declaredValue(selector, "-webkit-mask-image"), [])
  }
  assert.deepEqual(declaredValue(".thinking-fold", "border"), ["0"])
  assert.deepEqual(declaredValue(".thinking-viewport", "overflow"), ["hidden"])
})

test("new text streams into one line and older characters fade left with blur", () => {
  const ui = rollHarness()
  ui.think("第一行\n第二行")
  ui.sync()
  const node = ui.node()
  assert.ok(node)
  assert.equal(node.block.getAttribute("data-thinking-phase"), "thinking")
  assert.equal(node.label.textContent, "思考中")
  assert.equal(node.foldLabel.textContent, "查看思考")
  assert.equal(node.liveEl.hidden, false)
  assert.equal(node.toggle.hidden, true)
  assert.equal(node.text.textContent, "第一行\n第二行", "the full reasoning keeps its newlines")
  assert.equal(node.chars.length, 0, "the live line starts empty instead of jumping to the whole block")
  ui.runFrames(1200)
  assert.equal(node.chars.map((item) => item.ch).join(""), "第一行 第二行", "the track collapses whitespace to one line")
  assert.equal(node.track.children.length, node.chars.length)
  const newest = node.chars[node.chars.length - 1]
  const oldest = node.chars[0]
  assert.ok(newest && oldest)
  assert.equal(newest.el.style.filter, "none")
  assert.equal(newest.el.style.opacity, "1.000")
  assert.match(oldest.el.style.filter, /^blur\(/)
  assert.ok(Number(oldest.el.style.opacity) < Number(newest.el.style.opacity))
  let previousOpacity = 0
  let previousBlur = Number.POSITIVE_INFINITY
  for (const item of node.chars) {
    const opacity = Number(item.el.style.opacity)
    const blur = item.el.style.filter === "none" ? 0 : Number.parseFloat(item.el.style.filter.slice(5))
    assert.ok(opacity >= previousOpacity - 0.0001, "opacity rises monotonically toward the newest character")
    assert.ok(blur <= previousBlur + 0.0001, "blur grows monotonically toward the oldest character")
    previousOpacity = opacity
    previousBlur = blur
  }
  ui.think("第一行\n第二行\n第三行")
  ui.sync()
  assert.ok(node.chars.length <= 7, "the new line reveals from the old prefix")
  ui.runFrames(1200)
  assert.equal(node.track.children.length, node.chars.length)
  assert.equal(node.chars.map((item) => item.ch).join(""), "第一行 第二行 第三行")
  assert.equal(ui.rows.children.length, 1)
})

test("the left edge dissolves into the background instead of clipping a blurred slab", () => {
  const ui = rollHarness({ width: 160 })
  ui.think("一二三四五六七八九十".repeat(8))
  ui.sync()
  const node = ui.node()
  assert.ok(node)
  node.viewport.clientWidth = 160
  ui.runFrames(900)
  assert.ok(node.trackX < -200, "the line has scrolled left")
  const visible = node.chars.filter((item) => item.left + node.trackX + item.width > 0)
  const first = visible[0]
  const later = node.chars.find((item) => item.left + node.trackX > 96)
  assert.ok(first && later)
  assert.ok(first.left + node.trackX < 24, "the leading character sits at the viewport boundary")
  assert.ok(Number(first.el.style.opacity) < 0.06, "the clipped edge is almost transparent, not a saturated blur slab")
  assert.ok(Number(later.el.style.opacity) > Number(first.el.style.opacity), "opacity rises continuously away from the edge")
  assert.ok(Number(later.el.style.opacity) > 0.4, "the next characters read at a usable weight")
})

test("measured character widths follow the resolved thinking font and keep the edge fade aligned", () => {
  const globals = globalThis as unknown as Record<string, unknown>
  const previousWindow = globals.window
  const previousDocument = globals.document
  globals.window = { getComputedStyle: () => ({ fontStyle: "normal", fontWeight: "400", fontSize: "14px", fontFamily: "Test Sans", font: "400 14px Test Sans" }) }
  globals.document = new FakeDocument()
  try {
    streamMetrics.resetTextMetricsCache()
    const ui = rollHarness({ width: 298 })
    ui.think("一二三四五六七八九十".repeat(8))
    ui.sync()
    const node = ui.node()
    assert.ok(node)
    node.viewport.clientWidth = 298
    ui.runFrames(900)
    assert.equal(node.chars.length, 80)
    assert.equal(node.chars.every((item) => item.width === 11), true, "widths come from the resolved 14px track font, not the 12px monospace fallback")
    assert.equal(streamMetrics.charWidthCacheSize("400 14px Test Sans"), 10, "repeated characters reuse the cached measurement")
    assert.ok(node.trackX < -500)
    const last = node.chars[node.chars.length - 1]
    assert.ok(last)
    assert.ok(Math.abs(last.right + node.trackX - (298 - 20)) < 0.5, "the tail aligns with the viewport instead of drifting by fallback widths")
    const visible = node.chars.filter((item) => item.left + node.trackX + item.width > 0)
    const first = visible[0]
    assert.ok(first)
    assert.ok(first.left + node.trackX < 24, "the leading character sits at the viewport boundary")
    assert.ok(Number(first.el.style.opacity) < 0.06, "the clipped edge is almost transparent")
  } finally {
    globals.window = previousWindow
    globals.document = previousDocument
    streamMetrics.resetTextMetricsCache()
  }
})

test("a long reasoning keeps only a bounded tail of character spans", () => {
  const ui = rollHarness()
  const long = "想".repeat(600)
  ui.think(long)
  ui.sync()
  const node = ui.node()
  assert.ok(node)
  assert.equal(node.chars.length, 0, "the long block also starts empty")
  ui.runFrames(1200)
  assert.equal(node.display.length, 600, "every character is revealed in order")
  assert.ok(node.track.children.length <= 220, "the DOM window never grows past its limit")
  assert.ok(node.track.children.length >= 140, "the kept tail still fills the single line")
  assert.equal(node.text.textContent, long, "the full text stays reachable for expansion")
  assert.equal(node.chars.length, node.track.children.length)
  const newest = node.chars[node.chars.length - 1]
  assert.ok(newest)
  assert.equal(newest.el.style.opacity, "1.000")

  ui.think(`${long}${"再".repeat(60)}`)
  ui.sync()
  ui.runFrames(1200)
  assert.ok(node.track.children.length <= 220)
  assert.equal(node.display.length, 660)
  assert.equal(node.text.textContent.length, 660)
  assert.equal(node.track.children.filter((child) => child.textContent === "再").length, 60)
})

test("the entrance springs from below with a sparkle and four burst dots while text flows", () => {
  const ui = rollHarness()
  ui.think("灵感")
  ui.sync()
  const node = ui.node()
  assert.ok(node)
  assert.equal(ui.pendingFrames() > 0, true)
  ui.frame(16)
  assert.equal(node.entrance.scale, 0.84)
  assert.equal(node.entrance.y, 5)
  assert.equal(node.entrance.opacity, 0)
  assert.ok(node.entrance.sparkScale <= 0.001)
  assert.equal(node.entrance.sparkRot, -28)
  assert.deepEqual(node.entrance.burst, [0, 0, 0, 0])
  let maxScale = 0
  let maxBurst = 0
  for (let index = 0; index < 8; index += 1) {
    ui.frame(16)
    maxScale = Math.max(maxScale, node.entrance.scale)
    for (const dot of node.dots) maxBurst = Math.max(maxBurst, Number(dot.el.style.opacity || 0))
  }
  assert.ok(maxScale > 1.03 && maxScale < 1.08, `the spring overshoots toward 1.05, got ${maxScale}`)
  ui.think("灵感来了")
  ui.sync()
  assert.equal(node.entranceDone, false, "the text still flows before the entrance finishes")
  assert.equal(node.text.textContent, "灵感来了")
  assert.ok(node.chars.length < 4, "the new text reveals character by character")
  assert.ok(node.entrance.sparkScale > 1.1, "the sparkle pops past its resting size")
  for (let index = 0; index < 20; index += 1) {
    ui.frame(16)
    for (const dot of node.dots) maxBurst = Math.max(maxBurst, Number(dot.el.style.opacity || 0))
  }
  assert.ok(maxBurst > 0.7 && maxBurst < 0.9, `the burst peaks around 0.815, got ${maxBurst}`)
  for (let index = 0; index < 10; index += 1) ui.frame(16)
  for (let index = 0; index < 80 && ui.pendingFrames() > 0; index += 1) ui.frame(16)
  assert.equal(node.entranceDone, true)
  assert.equal(node.chars.length, 4, "the live line finishes the full thought")
  assert.equal(node.liveEl.style.transform, "")
  assert.equal(node.liveEl.style.opacity, "")
  assert.equal(node.spark.style.transform, "")
  assert.equal(node.dots.every((dot) => dot.el.style.opacity === "0"), true)
  assert.equal(ui.pendingFrames(), 0, "once the line settles, no animation frame is requested")
})

test("thinking ends with a smooth fade and a crossfaded fold that appears without bounce", () => {
  const ui = rollHarness()
  ui.think("想清楚")
  ui.sync()
  const node = ui.node()
  assert.ok(node)
  ui.frame(16)
  ui.runFrames(520)
  assert.equal(node.phase, "thinking")
  ui.answer("答")
  ui.sync()
  assert.equal(node.phase, "exiting")
  assert.equal(node.block.getAttribute("data-thinking-phase"), "exiting")
  assert.equal(node.liveEl.hidden, false)
  assert.equal(node.toggle.hidden, false, "the fold joins the overlay while the live line fades")
  assert.equal(node.toggle.style.opacity, "0.000")
  ui.advance(140)
  ui.frame(0)
  assert.ok(node.exit.p > 0.45 && node.exit.p < 0.55)
  assert.ok(Number(node.liveEl.style.opacity) > 0.4 && Number(node.liveEl.style.opacity) < 0.6)
  assert.equal(node.track.style.filter || "", "", "the exit never smears the track with an extra blur")
  assert.ok(node.exit.scale < 1 && node.exit.scale >= 0.985)
  assert.equal(node.exit.y, 0)
  assert.ok(node.exit.coast < 0 && node.exit.coast >= -8)
  assert.equal(node.exit.blur, 0)
  ui.advance(90)
  ui.frame(0)
  assert.ok(Number(node.liveEl.style.opacity) < 0.2)
  assert.ok(Number(node.toggle.style.opacity) > 0.3 && Number(node.toggle.style.opacity) < 1, "the fold fades in before the live line is hidden")
  ui.advance(50)
  assert.equal(node.phase, "settled")
  assert.equal(node.block.getAttribute("data-thinking-phase"), "settled")
  assert.equal(node.liveEl.hidden, true)
  assert.equal(node.toggle.hidden, false)
  assert.equal(node.toggle.style.transform || "", "", "the fold uses opacity only, never a transform")
  assert.equal(node.exit.p, 1)
  assert.equal(node.exit.blur, 0)
  assert.equal(node.exit.opacity, 0)
  assert.equal(node.exit.scale, 0.985)
  assert.equal(node.exit.y, 0)
  assert.equal(node.exit.coast, -8)
  assert.equal(node.exit.sparkOpacity, 0)
  assert.equal(node.exit.labelOpacity, 0)
  assert.equal(node.exit.toggleOpacity, 1)
  assert.equal(node.toggle.style.opacity, "1")
  assert.equal(ui.pendingTimers(), 0)
  assert.equal(ui.pendingFrames(), 0)
  ui.advance(500)
  assert.equal(node.toggle.style.opacity, "1", "the folded thought stays still")
})

test("the fold opens the full text and folds back with aria-expanded", () => {
  const ui = rollHarness()
  const node = settledNode(ui, "第一行\n第二行")
  assert.equal(node.toggle.hidden, false)
  assert.equal(node.toggle.getAttribute("aria-expanded"), "false")
  assert.equal(node.block.getAttribute("data-reader-open"), "")
  node.toggle.click()
  assert.equal(node.toggle.getAttribute("aria-expanded"), "true")
  assert.equal(node.block.getAttribute("data-disclosure-open"), "true")
  assert.equal(node.block.getAttribute("data-reader-open"), "true")
  assert.equal(node.text.textContent, "第一行\n第二行")
  node.toggle.click()
  assert.equal(node.toggle.getAttribute("aria-expanded"), "false")
  assert.equal(node.block.getAttribute("data-reader-open"), "")
})

test("reduced motion shows one static ellipsis line and folds with no animation", () => {
  const ui = rollHarness({ reduced: true })
  ui.think("一\n二\n三")
  ui.sync()
  const node = ui.node()
  assert.ok(node)
  assert.equal(node.reduced, true)
  assert.equal(node.track.hidden, true)
  assert.equal(node.staticLine.hidden, false)
  assert.equal(node.staticLine.textContent, "一 二 三")
  assert.equal(node.chars.length, 0)
  assert.equal(ui.pendingFrames(), 0)
  assert.equal(ui.pendingTimers(), 0)
  ui.answer("答")
  ui.sync()
  assert.equal(node.phase, "settled")
  assert.equal(node.liveEl.hidden, true)
  assert.equal(node.toggle.hidden, false)
  assert.equal(node.toggle.style.opacity, "1")
  assert.equal(ui.pendingTimers(), 0)
  assert.equal(ui.pendingFrames(), 0)
})

test("history reasoning stays folded with no animation and opens on click", () => {
  const ui = rollHarness()
  const block = ui.thinkingBlock("历史思考\n第二行", "查看思考")
  assert.equal(block.block.getAttribute("data-thinking-phase"), "settled")
  assert.equal(block.label.textContent, "查看思考")
  assert.equal(block.toggle.getAttribute("aria-expanded"), "false")
  assert.match(block.toggle.innerHTML, /data-icon-name="chevron-right"/)
  assert.equal(block.text.textContent, "历史思考\n第二行")
  assert.equal(block.liveEl, undefined, "a replay block never builds the live line")
  assert.equal(ui.pendingFrames(), 0)
  assert.equal(ui.pendingTimers(), 0)
  block.toggle.click()
  assert.equal(block.toggle.getAttribute("aria-expanded"), "true")
  assert.equal(block.block.getAttribute("data-reader-open"), "true")
})

test("discarding a retry removes the abandoned row and the next attempt opens fresh", () => {
  const ui = rollHarness()
  ui.think("第一版半段")
  ui.sync()
  const first = ui.node()
  assert.ok(first)
  assert.equal(ui.rows.children.length, 1)
  ui.discardThinking()
  assert.equal(ui.rows.children.length, 0)
  assert.equal(ui.pendingTimers(), 0)
  ui.think("重试后的完整想法")
  ui.sync()
  const second = ui.node()
  assert.ok(second)
  assert.notEqual(second, first)
  assert.equal(ui.rows.children.length, 1)
  assert.equal(second.text.textContent, "重试后的完整想法")
  assert.equal(second.phase, "thinking")
})

test("a step reset settles the old block and the next step opens a new one", () => {
  const ui = rollHarness()
  ui.think("第一段")
  ui.sync()
  const first = ui.node()
  assert.ok(first)
  ui.think("")
  ui.sync()
  assert.equal(ui.node(), null)
  assert.equal(first.phase, "exiting")
  assert.equal(ui.rows.children.length, 1)
  ui.advance(1000)
  assert.equal(first.phase, "settled")
  ui.think("第二段")
  ui.sync()
  const second = ui.node()
  assert.ok(second)
  assert.notEqual(second, first)
  assert.equal(ui.rows.children.length, 2)
  assert.equal(second.label.textContent, "思考中")
})

test("the settled live block still claims its persisted message and upgrades a prefix", () => {
  const ui = rollHarness()
  ui.think("部分思考")
  ui.sync()
  const node = ui.node()
  assert.ok(node)
  ui.endTurn()
  ui.sync()
  assert.equal(ui.node(), null)
  const claimed = ui.claimLiveThinking("部分思考完整版", Date.parse("2026-11-27T09:41:00.000Z"))
  assert.equal(claimed, node)
  assert.equal(node.text.textContent, "部分思考完整版")
  assert.equal(ui.rows.children.length, 1)
})

test("a long line settles its marquee and then stops asking for frames", () => {
  const ui = rollHarness({ width: 160 })
  ui.think("这是一段很长很长的思考内容，用来触发单行向左滚动和渐模糊的排队。")
  ui.sync()
  const node = ui.node()
  assert.ok(node)
  assert.equal(node.viewport.clientWidth, 0)
  node.viewport.clientWidth = 160
  ui.runFrames(600)
  assert.ok(node.trackX < 0, "the line has scrolled left to keep the newest text in view")
  ui.runFrames(1200)
  assert.equal(ui.pendingFrames(), 0, "an idle line requests no more frames")
  assert.equal(ui.frame(16), 0)
})

test("a streaming thought reveals incrementally and flushes the remainder when the answer starts", () => {
  const ui = rollHarness({ width: 420 })
  const chunks = [
    "好的，我先看清题目要求。",
    "逐步分析每一个条件与约束，",
    "确认正文和思考采用相同的平滑揭示节奏。",
    "然后再给出最终结论与建议。",
  ]
  let text = ""
  const steps: number[] = []
  let seen = 0
  for (const chunk of chunks) {
    text += chunk
    ui.think(text)
    ui.sync()
    for (let frame = 0; frame < 7; frame += 1) {
      ui.frame(16)
      const node = ui.node()
      if (!node) continue
      const grew = node.chars.length - seen
      if (grew > 0) steps.push(grew)
      seen = node.chars.length
    }
  }
  const node = ui.node()
  assert.ok(node)
  assert.ok(steps.length >= 10, `expected many small frame steps, got ${steps.length}`)
  const sorted = [...steps].sort((left, right) => left - right)
  assert.ok(sorted[Math.floor(sorted.length / 2)] <= 3, `median frame step too large: ${JSON.stringify(steps)}`)
  assert.ok(Math.max(...steps) <= 8, `a chunk-sized jump leaked into a frame: ${JSON.stringify(steps)}`)

  ui.answer("答")
  ui.sync()
  assert.equal(node.phase, "exiting")
  ui.runFrames(600)
  assert.equal(node.phase, "settled")
  assert.equal(node.display, text, "the folded full text is complete and never drops characters")
  assert.equal(node.text.textContent, text)
})

test("ending the turn mid-reveal completes the full line without waiting for a frame", () => {
  const ui = rollHarness()
  const text = "网络中断或轮次突然结束时也必须完整显示不丢字"
  ui.think(text)
  ui.sync()
  const node = ui.node()
  assert.ok(node)
  assert.equal(node.chars.length, 0)
  ui.endTurn()
  ui.sync()
  assert.equal(node.phase, "exiting")
  ui.advance(300)
  assert.equal(node.phase, "settled")
  assert.equal(node.display, text)
  assert.equal(node.chars.map((item) => item.ch).join(""), text)
  assert.equal(node.text.textContent, text)
})

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { createDisclosure } from "../../src/web/public/disclosure.js"
import { webModuleSource } from "./app-source.ts"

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
const arrivalSource = webModuleSource("arrival.js")

interface Declaration {
  property: string
  value: string
}

function rulesOf(source: string, selector: string): Declaration[] {
  const found: Declaration[] = []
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

class FakeText {
  nodeType = 3
  data: string
  constructor(data: string) {
    this.data = data
  }
}

class FakeNode {
  tagName: string
  className = ""
  type = ""
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  parentNode: FakeNode | null = null
  children: FakeNode[] = []
  attributes = new Map<string, string>()
  listeners = new Map<string, Array<() => void>>()
  ownerDocument: FakeDocument
  private body = ""
  private textChild: FakeText | null = null

  constructor(tagName: string, doc: FakeDocument) {
    this.tagName = tagName
    this.ownerDocument = doc
  }

  get textContent(): string {
    return this.body
  }

  set textContent(value: string) {
    this.body = String(value ?? "")
    this.textChild = new FakeText(this.body)
  }

  get firstChild(): FakeText | null {
    return this.textChild
  }

  get innerHTML(): string {
    return this.body
  }

  set innerHTML(value: string) {
    this.body = String(value ?? "")
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
  }

  getAttribute(name: string): string {
    return this.attributes.get(name) ?? ""
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }

  addEventListener(event: string, handler: () => void): void {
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

  getBoundingClientRect(): { height: number; top: number } {
    return { height: this.className.includes("thinking-line") ? 20 : 0, top: 0 }
  }
}

class FakeRange {
  node: FakeText | null = null
  start = 0
  end = 0
  doc: FakeDocument
  constructor(doc: FakeDocument) {
    this.doc = doc
  }

  selectNodeContents(node: FakeText): void {
    this.node = node
  }

  setStart(node: FakeText, offset: number): void {
    this.node = node
    this.start = offset
  }

  setEnd(_node: FakeText, offset: number): void {
    this.end = offset
  }

  getClientRects(): Array<{ top: number; height: number }> {
    const text = this.node?.data ?? ""
    const lines = wrappedLines(text, this.doc.wrapAt)
    return lines.map((_, index) => ({ top: 1 + index * 20, height: 18 }))
  }

  getBoundingClientRect(): { top: number; height: number } {
    const text = this.node?.data ?? ""
    const index = Math.min(this.start, Math.max(0, text.length - 1))
    const line = lineIndexOf(text, index, this.doc.wrapAt)
    return { top: 1 + line * 20, height: 18 }
  }
}

function wrappedLines(text: string, wrapAt: number): string[] {
  if (text === "") return [""]
  const lines: string[] = []
  let current = ""
  for (const char of text) {
    if (char === "\n") {
      lines.push(current)
      current = ""
      continue
    }
    if (current.length >= wrapAt) {
      lines.push(current)
      current = ""
    }
    current += char
  }
  lines.push(current)
  return lines
}

function lineIndexOf(text: string, index: number, wrapAt: number): number {
  let line = 0
  let column = 0
  for (let at = 0; at < index && at < text.length; at += 1) {
    const char = text[at]
    if (char === "\n") {
      line += 1
      column = 0
      continue
    }
    column += 1
    if (column >= wrapAt) {
      line += 1
      column = 0
    }
  }
  return line
}

class FakeDocument {
  wrapAt: number
  constructor(wrapAt: number) {
    this.wrapAt = wrapAt
  }

  createElement(tagName: string): FakeNode {
    return new FakeNode(tagName, this)
  }

  createRange(): FakeRange {
    return new FakeRange(this)
  }
}

interface ThinkingNode {
  row: FakeNode
  block: FakeNode
  toggle: FakeNode
  label: FakeNode
  content: FakeNode
  text: FakeNode
  measure: FakeNode
  window: FakeNode
  roll: FakeNode
  rollLines: Array<{ start: number; text: string; el: FakeNode }>
  manual: boolean
  live: boolean
  full: boolean
  timer: number
  turnKey: string
}

interface RollHarness {
  state: Record<string, unknown>
  rows: FakeNode
  node: () => ThinkingNode | null
  think: (text: string) => void
  answer: (text: string) => void
  sync: () => void
  pump: () => number
  advance: (ms: number) => void
  pendingTimers: () => number
  open: () => boolean
  visibleTexts: () => string[]
  allTexts: () => string[]
  buildThinking: () => ThinkingNode
  thinkingBlock: (text: string, label: string) => ThinkingNode
  syncThinking: () => void
  claimLiveThinking: (text: string, at: number) => ThinkingNode | null
}

function rollTimers(reduced: boolean) {
  const timers = new Map<number, { at: number; handler: () => void }>()
  const frames: Array<() => void> = []
  let clock = 0
  let nextTimer = 1
  const window = {
    matchMedia: (query: string) => ({ matches: reduced && query.includes("prefers-reduced-motion") }),
    requestAnimationFrame: (handler: () => void) => {
      frames.push(handler)
      return frames.length
    },
    cancelAnimationFrame: (id: number) => {
      frames[id - 1] = () => {}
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
    getComputedStyle: () => ({ lineHeight: "20px" }),
  }
  const pump = () => {
    const queued = frames.splice(0, frames.length)
    for (const handler of queued) handler()
    return queued.length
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
  return { window, pump, advance, pendingTimers: () => timers.size }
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
    `${arrivalSource}\n${thinkingSource}\nreturn { buildThinking, thinkingBlock, syncThinking, claimLiveThinking, updateLiveThinkingText, discardThinking }`,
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
  )
}

function rollHarness(options: { wrapAt?: number; reduced?: boolean } = {}): RollHarness {
  const document = new FakeDocument(options.wrapAt ?? 10)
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
  const clock = rollTimers(options.reduced === true)
  const api = rollFactory(state, els, clock.window, document)
  const node = () => (state.thinkingEl as ThinkingNode | null) ?? null
  const visible = () => {
    const current = node()
    if (!current) return []
    return current.roll.children
      .filter((child) => child.getAttribute("data-roll-state") !== "leaving")
      .map((child) => child.textContent)
  }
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
    sync: () => api.syncThinking(),
    syncThinking: () => api.syncThinking(),
    buildThinking: () => api.buildThinking(),
    thinkingBlock: (text: string, label: string) => api.thinkingBlock(text, label),
    claimLiveThinking: (text: string, at: number) => api.claimLiveThinking(text, at),
    pump: clock.pump,
    advance: clock.advance,
    pendingTimers: clock.pendingTimers,
    open: () => node()?.toggle.getAttribute("aria-expanded") === "true",
    visibleTexts: visible,
    allTexts: () => (node()?.roll.children ?? []).map((child) => child.textContent),
  }
}

test("the live window keeps only the newest three visual lines and rolls upward", () => {
  const ui = rollHarness()
  ui.think("第一行\n第二行\n第三行\n第四行\n第五行")
  ui.sync()
  ui.pump()
  const node = ui.node()
  assert.ok(node)
  assert.equal(node.block.getAttribute("data-thinking-mode"), "window")
  assert.deepEqual(ui.visibleTexts(), ["第三行", "第四行", "第五行"], "only the newest three lines are visible")
  assert.equal(node.roll.getAttribute("data-roll-shift"), "20", "one hidden line sits above the three line viewport")
  assert.equal(node.roll.getAttribute("data-roll-hidden"), "1")
  assert.equal(node.roll.children.length, 4, "the leaving line stays one beat for its fade out")
  assert.equal(node.roll.children[0]?.getAttribute("data-roll-state"), "leaving")

  ui.advance(260)
  assert.equal(ui.node()?.roll.children.length, 4)
  assert.equal(ui.node()?.roll.getAttribute("data-roll-shift"), "20")
  assert.deepEqual(ui.visibleTexts(), ["第三行", "第四行", "第五行"])
})

test("short reasoning stays short and never scrolls", () => {
  const ui = rollHarness()
  ui.think("一行\n两行")
  ui.sync()
  ui.pump()
  assert.deepEqual(ui.allTexts(), ["一行", "两行"])
  assert.equal(ui.node()?.roll.getAttribute("data-roll-shift"), "0")
  assert.equal(ui.node()?.roll.getAttribute("data-roll-hidden"), "0")
  assert.equal(ui.node()?.roll.children.some((child) => child.getAttribute("data-roll-state") === "leaving"), false)

  ui.think("一行\n两行\n三行")
  ui.sync()
  assert.deepEqual(ui.allTexts(), ["一行", "两行"], "a later delta waits for the roll throttle")
  ui.advance(110)
  assert.deepEqual(ui.visibleTexts(), ["一行", "两行", "三行"])
  assert.equal(ui.node()?.roll.getAttribute("data-roll-shift"), "0", "three lines still fit without scrolling")
})

test("a long wrapped line rolls to the tail of its newest three visual lines", () => {
  const ui = rollHarness({ wrapAt: 8 })
  const text = "一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥东西南北上下左右"
  ui.think(text)
  ui.sync()
  ui.pump()
  const visible = ui.visibleTexts()
  assert.equal(visible.length, 3)
  assert.equal(visible.join(""), text.slice(-24), "the window shows the newest three wrapped lines")
  assert.equal(visible[2], text.slice(-8))
  assert.equal(Number(ui.node()?.roll.getAttribute("data-roll-shift")), 20, "the kept line above the viewport sits one row up")
})

test("fast deltas coalesce into one appended line and never duplicate the block", () => {
  const ui = rollHarness()
  ui.think("a\nb\nc")
  ui.sync()
  ui.pump()
  assert.equal(ui.rows.children.length, 1)

  ui.think("a\nb\nc\nd")
  ui.sync()
  assert.deepEqual(ui.allTexts(), ["a", "b", "c"], "the first delta is held for the throttle beat")
  ui.advance(110)
  assert.deepEqual(ui.allTexts(), ["a", "b", "c", "d"])
  assert.equal(ui.node()?.roll.children[3]?.getAttribute("data-roll-state"), "entering")
  ui.pump()
  assert.equal(ui.node()?.roll.children[3]?.getAttribute("data-roll-state"), "")

  ui.think("a\nb\nc\nd\ne")
  ui.sync()
  ui.think("a\nb\nc\nd\ne\nf")
  ui.sync()
  ui.advance(110)
  ui.pump()
  assert.deepEqual(ui.visibleTexts(), ["d", "e", "f"])
  assert.equal(ui.rows.children.length, 1, "streaming updates never create a second thinking block")
  assert.equal(ui.node()?.text.textContent, "a\nb\nc\nd\ne\nf", "the hidden full text always holds every delta")
  assert.equal(ui.allTexts().filter((line) => line === "f").length, 1)
  ui.advance(260)
  assert.equal(ui.node()?.roll.children.length, 4, "the settled roll keeps only the last four lines")

  const claimed = ui.claimLiveThinking("a\nb\nc\nd\ne\nf", Date.parse("2026-11-27T09:41:00.000Z"))
  assert.equal(claimed, ui.node(), "the live block still owns the persisted reasoning")
  assert.equal(ui.rows.children.length, 1)
})

test("settling folds the three line window and a click opens the full reasoning", () => {
  const ui = rollHarness()
  const text = "第一行\n第二行\n第三行\n第四行\n第五行"
  ui.think(text)
  ui.sync()
  ui.pump()
  assert.equal(ui.open(), true)
  assert.equal(ui.node()?.label.textContent, "正在思考")

  ui.answer("答案")
  ui.sync()
  assert.equal(ui.node()?.label.textContent, "思考")
  assert.equal(ui.open(), true, "the label settles before the fold")
  ui.advance(999)
  assert.equal(ui.open(), true)
  ui.advance(1)
  assert.equal(ui.open(), false, "one second after settling the window folds into the title row")
  assert.equal(ui.node()?.toggle.getAttribute("aria-expanded"), "false")

  ui.node()?.toggle.click()
  assert.equal(ui.open(), true)
  assert.equal(ui.node()?.block.getAttribute("data-reader-open"), "true")
  assert.equal(ui.node()?.block.getAttribute("data-thinking-mode"), "", "the opened block shows the full text")
  assert.equal(ui.node()?.text.textContent, text)
  assert.equal(ui.node()?.full, true)

  ui.node()?.toggle.click()
  assert.equal(ui.open(), false)
  assert.equal(ui.node()?.block.getAttribute("data-reader-open"), "")
  ui.node()?.toggle.click()
  assert.equal(ui.open(), true)
  assert.equal(ui.node()?.block.getAttribute("data-reader-open"), "true")
})

test("a click during streaming expands the full text immediately and a second click folds it", () => {
  const ui = rollHarness()
  ui.think("第一行\n第二行\n第三行\n第四行")
  ui.sync()
  ui.pump()
  const node = ui.node()
  assert.ok(node)
  node.toggle.click()
  assert.equal(ui.open(), true, "the first click expands instead of folding the rolling window")
  assert.equal(node.block.getAttribute("data-reader-open"), "true")
  assert.equal(node.block.getAttribute("data-thinking-mode"), "")
  assert.equal(node.full, true)
  node.toggle.click()
  assert.equal(ui.open(), false)
  assert.equal(node.block.getAttribute("data-reader-open"), "")
})

test("reduced motion jumps straight to the newest three lines without transition state", () => {
  const ui = rollHarness({ reduced: true })
  ui.think("一\n二\n三\n四\n五")
  ui.sync()
  const node = ui.node()
  assert.ok(node)
  assert.deepEqual(ui.allTexts(), ["三", "四", "五"])
  assert.equal(node.roll.children.length, 3, "no leaving line is kept when motion is reduced")
  assert.equal(node.roll.getAttribute("data-roll-shift"), "0")
  assert.equal(node.roll.children.every((child) => child.getAttribute("data-roll-state") === ""), true)
  assert.equal(ui.pendingTimers(), 0, "no roll timers are scheduled under reduced motion")
  ui.think("一\n二\n三\n四\n五\n六")
  ui.sync()
  assert.deepEqual(ui.visibleTexts(), ["四", "五", "六"], "reduced motion updates without waiting for a throttle beat")
})

test("history reasoning blocks stay folded and open the full text without a rolling window", () => {
  const ui = rollHarness()
  const block = ui.thinkingBlock("历史思考\n第二行", "思考")
  assert.equal(block.block.getAttribute("data-thinking-mode"), "")
  assert.equal(block.toggle.getAttribute("aria-expanded"), "false")
  assert.equal(block.text.textContent, "历史思考\n第二行")
  block.toggle.click()
  assert.equal(block.toggle.getAttribute("aria-expanded"), "true")
  assert.equal(block.block.getAttribute("data-reader-open"), "true")
  assert.equal(block.roll.children.length, 0, "a replayed block never builds rolling lines")
})

test("the rolling window styles keep the three line clamp and the shared motion tokens", () => {
  assert.deepEqual(declaredValue(".thinking-window", "max-height"), ["var(--clamp-thought-live)"])
  assert.deepEqual(declaredValue(".thinking-window", "overflow"), ["hidden"])
  assert.deepEqual(declaredValue(".thinking-window", "transition"), ["opacity var(--motion-base) var(--ease-out)"])
  assert.deepEqual(declaredValue(".thinking-roll", "transition"), ["transform var(--motion-base) var(--ease-out)"])
  assert.deepEqual(declaredValue(".thinking-line", "transition"), ["opacity var(--motion-base) var(--ease-out)"])
  assert.match(styles, /--clamp-thought-live:\s*calc\(var\(--text-small\)\s*\*\s*4\.8\)/)
  assert.match(styles, /@media \(prefers-reduced-motion: reduce\)[\s\S]*transition-duration: 0s !important/)
  assert.match(thinkingModule, /matchMedia\("\(prefers-reduced-motion: reduce\)"\)/)
})

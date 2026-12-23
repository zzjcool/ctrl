import assert from "node:assert/strict"
import { test } from "node:test"
import { renderMarkdown } from "../../src/web/public/markdown.js"
import { proseArrive } from "../../src/web/public/arrival.js"
import { splitImageMarkers } from "../../src/web/public/images.js"
import { createDisclosure } from "../../src/web/public/disclosure.js"
import { readFileSync } from "node:fs"
import path from "node:path"
import { appSources, webDir } from "./app-source.ts"

const appJs = appSources()
const proseModule = readFileSync(path.join(webDir, "prose.js"), "utf8")

const iconMarkup = (name: string, className?: string): string =>
  `<span class="icon ${className ?? ""}" data-icon-name="${name}" aria-hidden="true"></span>`

class FakeNode {
  tagName: string
  className = ""
  type = ""
  dateTime = ""
  textContent = ""
  turnKey = ""
  dataset: Record<string, string> = {}
  painted = false
  parentNode: FakeNode | null = null
  children: FakeNode[] = []
  attributes = new Map<string, string>()
  listeners = new Map<string, Array<() => void>>()
  private html = ""
  readonly classList: { add: (name: string) => void; contains: (name: string) => boolean }

  constructor(tagName: string) {
    this.tagName = tagName
    const own = this
    this.classList = {
      add(name: string): void {
        const parts = own.className.split(" ").filter((part) => part !== "")
        if (!parts.includes(name)) parts.push(name)
        own.className = parts.join(" ")
      },
      contains(name: string): boolean {
        return own.className.split(" ").includes(name)
      },
    }
  }

  get innerHTML(): string {
    return this.html
  }

  set innerHTML(value: string) {
    this.html = String(value ?? "")
    for (const child of this.children) child.parentNode = null
    this.children.length = 0
    if (this.html === "") return
    const parsed = new FakeNode("#html")
    parsed.painted = true
    parsed.parentNode = this
    this.children.push(parsed)
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
  }

  getAttribute(name: string): string {
    return this.attributes.get(name) ?? ""
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }

  addEventListener(event: string, handler: () => void): void {
    const existing = this.listeners.get(event) ?? []
    existing.push(handler)
    this.listeners.set(event, existing)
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

  prepend(...nodes: FakeNode[]): void {
    for (const node of nodes) {
      node.remove()
      node.parentNode = this
      this.children.unshift(node)
    }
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
    const siblings = this.parentNode.children
    const at = siblings.indexOf(this)
    if (at >= 0) siblings.splice(at, 1)
    this.parentNode = null
  }

  querySelectorAll(selector: string): FakeNode[] {
    const attribute = /^\[([a-z-]+)\]$/.exec(selector)?.[1] ?? ""
    if (attribute === "") return []
    const found: FakeNode[] = []
    const visit = (node: FakeNode): void => {
      for (const child of node.children) {
        if (child.attributes.has(attribute)) found.push(child)
        visit(child)
      }
    }
    visit(this)
    return found
  }

  getBoundingClientRect(): { height: number } {
    return { height: 0 }
  }

  get firstElementChild(): FakeNode | null {
    return this.children.length === 0 ? null : this.children[0] ?? null
  }

  get lastElementChild(): FakeNode | null {
    return this.children.length === 0 ? null : this.children[this.children.length - 1] ?? null
  }

  get previousElementSibling(): FakeNode | null {
    if (this.parentNode === null) return null
    const siblings = this.parentNode.children
    const at = siblings.indexOf(this)
    return at <= 0 ? null : siblings[at - 1] ?? null
  }
}

function sliceFrom(marker: string, until: string): string {
  const start = appJs.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = appJs.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return appJs.slice(start, end).replace(/^export /gm, "")
}

function sliceModule(source: string, marker: string, until: string): string {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `prose.js is missing ${marker}`)
  const end = source.indexOf(until, start)
  assert.ok(end > start, `prose.js is missing ${until} after ${marker}`)
  return source.slice(start, end)
}

const renderProseSource = sliceModule(proseModule, "function renderProse(container, rawText)", "\nexport {")
const thinkingRevealModule = readFileSync(path.join(webDir, "thinking-reveal.js"), "utf8")
const thinkingRevealSource = sliceModule(thinkingRevealModule, "const THINKING_REVEAL_RATE_WINDOW_MS", "\nexport {")
const thinkingSource = sliceFrom("const THINKING_LABEL_LIVE", "\nfunction settleThinking()")
const buildRowSource = sliceFrom("function buildRow(event)", "\nexport function recordOf(event)")
const paintMessageSource = sliceFrom("function userLine(body, prose)", "function buildRow(event)")

interface TimelineRecord {
  seq: unknown
  day: string
  el: FakeNode
}

interface ThinkingNode {
  row: FakeNode
  block: FakeNode
  toggle: FakeNode
  label: FakeNode
  text: FakeNode
}

interface Runtime {
  buildRow: (event: unknown) => TimelineRecord | null
  buildThinking: () => ThinkingNode
  thinkingBlock: (text: string, label: string) => ThinkingNode
}

function runtime(state: Record<string, unknown>): Runtime {
  const document = { createElement: (tag: string) => new FakeNode(tag) }
  const el = (tag: string, className: string, text?: string): FakeNode => {
    const node = new FakeNode(tag)
    if (className) node.className = className
    if (text !== undefined && text !== null) node.textContent = String(text)
    return node
  }
  const source = `${renderProseSource}\n${thinkingRevealSource}\n${thinkingSource}\n${paintMessageSource}\n${buildRowSource}\nreturn { buildRow, buildThinking, thinkingBlock }`
  const run = new Function(
    "state",
    "document",
    "window",
    "el",
    "timeLabel",
    "toDate",
    "dayKey",
    "renderMarkdown",
    "cardPaint",
    "mermaidPaint",
    "iconMarkup",
    "splitImageMarkers",
    "appendTextWithJobLinks",
    "imageThumb",
    "numberOf",
    "createCardFor",
    "callInto",
    "resultInto",
    "proseArrive", "createDisclosure", "onRowToggle",
    "placeQuoteClock", "attachEventQuote", "refreshEventQuote",
    source,
  ) as (
    state: unknown,
    document: unknown,
    window: unknown,
    el: (tag: string, className: string, text?: string) => FakeNode,
    timeLabel: (date: Date) => string,
    toDate: (value: unknown) => Date | null,
    dayKey: (date: Date) => string,
    renderMarkdown: (text: string) => string,
    cardPaint: (host: FakeNode) => void,
    mermaidPaint: (host: FakeNode) => void,
    iconMarkup: (name: string, className?: string) => string,
    splitImageMarkers: (text: string) => unknown,
    appendTextWithJobLinks: (parent: FakeNode, text: string) => void,
    imageThumb: (file: unknown) => FakeNode,
    numberOf: (value: unknown) => number | null,
    createCardFor: (name: string) => unknown,
    callInto: () => void,
    resultInto: () => void,
    proseArrive: (nodes: readonly unknown[]) => void, createDisclosure: (options?: any) => any, onRowToggle: () => void,
    placeQuoteClock: unknown, attachEventQuote: unknown, refreshEventQuote: unknown,
  ) => Runtime

  return run(
    state,
    document,
    { requestAnimationFrame: (handler: () => void) => handler(), setTimeout: () => 0, clearTimeout: () => {} },
    el,
    () => "09:41",
    (value) => {
      const ms = typeof value === "number" ? value : Date.parse(String(value ?? ""))
      return Number.isFinite(ms) ? new Date(ms) : null
    },
    (date) =>
      `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`,
    renderMarkdown,
    () => {},
    () => {},
    iconMarkup,
    splitImageMarkers,
    () => {},
    () => new FakeNode("img"),
    (value) => (typeof value === "number" && Number.isFinite(value) ? value : null),
    () => null,
    () => {},
    () => {},
    proseArrive, createDisclosure, () => {},
    (row: FakeNode, time: FakeNode) => { row.appendChild(time); return time },
    (row: FakeNode, time: FakeNode) => { row.appendChild(time); return time },
    () => {},
  )
}

interface Rendered {
  row: FakeNode
  body: FakeNode
  painted: () => boolean
  state: Record<string, unknown>
}

function newAssistantState(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { thinkingEl: null, tools: new Map(), ...extra }
}

function renderAssistant(
  data: Record<string, unknown>,
  options: { seq?: number; ts?: string; live?: FakeNode | null; state?: Record<string, unknown> } = {},
): Rendered {
  const state: Record<string, unknown> = options.state ?? newAssistantState({ thinkingEl: options.live ?? null })
  if (!("thinkingEl" in state)) state.thinkingEl = options.live ?? null
  const api = runtime(state)
  const record = api.buildRow({
    seq: options.seq ?? 1,
    ts: options.ts ?? "2026-11-27T09:41:00.000Z",
    type: "assistant_message",
    data,
  })
  if (record === null) {
    const empty = new FakeNode("div")
    return { row: empty, body: empty, painted: () => false, state }
  }
  const body = record.el.children.find((child) => child.className.split(" ").includes("row-body")) ?? new FakeNode("div")
  return {
    row: record.el,
    body,
    painted: () => record.el.className.split(" ").includes("row-agent"),
    state,
  }
}

function findAll(node: FakeNode, className: string): FakeNode[] {
  const found: FakeNode[] = []
  const visit = (current: FakeNode): void => {
    for (const child of current.children) {
      if (child.className.split(" ").includes(className)) found.push(child)
      visit(child)
    }
  }
  visit(node)
  return found
}

test("an assistant message with thinking keeps a thinking block in the final DOM", () => {
  const ui = renderAssistant({ text: "答案", thinking: "先想一步" })
  const blocks = findAll(ui.body, "thinking")
  assert.equal(blocks.length, 1, "the thinking block survives the prose paint")
  assert.deepEqual(findAll(ui.body, "thinking-text").map((node) => node.textContent), ["先想一步"])
  assert.deepEqual(findAll(ui.body, "thinking-label").map((node) => node.textContent), ["查看思考"])
})

test("the thinking block sits above the prose it belongs to", () => {
  const ui = renderAssistant({ text: "答案", thinking: "先想一步" })
  const block = findAll(ui.body, "thinking")[0]
  assert.ok(block)
  assert.equal(ui.body.children[0], block, "the reasoning is the first child of the row body")
  assert.equal(ui.body.children.length, 2, "the prose follows the reasoning")
  assert.equal(ui.body.children[1]?.painted, true, "the prose was painted next to the reasoning")
})

test("a turn with reasoning but no prose still paints one row", () => {
  const ui = renderAssistant({ text: "", thinking: "想了很久，但没说话" })
  assert.equal(ui.painted(), true, "a reasoning-only turn is not dropped")
  assert.deepEqual(findAll(ui.body, "thinking-text").map((node) => node.textContent), ["想了很久，但没说话"])
  assert.equal(findAll(ui.body, "thinking").length, 1, "the reasoning is the whole content of the row")
  assert.deepEqual(
    ui.body.children.filter((child) => child.painted),
    [],
    "an empty answer paints no prose",
  )
})

test("a message without thinking paints no thinking block", () => {
  const missing = renderAssistant({ text: "答案" })
  assert.equal(missing.painted(), true)
  assert.deepEqual(findAll(missing.body, "thinking"), [])
  assert.equal(missing.body.children.filter((child) => child.painted).length, 1, "the answer still paints prose")

  const empty = renderAssistant({ text: "答案", thinking: "" })
  assert.deepEqual(findAll(empty.body, "thinking"), [])
  assert.equal(empty.painted(), true)

  const blank = renderAssistant({ text: "答案", thinking: "   " })
  assert.deepEqual(findAll(blank.body, "thinking"), [])
})

test("a message with neither prose nor thinking is still dropped", () => {
  assert.equal(renderAssistant({ text: "" }).painted(), false)
  assert.equal(renderAssistant({ text: "  \n " }).painted(), false)
  assert.equal(renderAssistant({ text: "", thinking: "" }).painted(), false)
})

test("a purely textual message still paints its prose", () => {
  const ui = renderAssistant({ text: "只有正文" })
  assert.match(ui.body.innerHTML, /只有正文/)
  assert.deepEqual(findAll(ui.body, "thinking"), [])
})

test("the live streaming block keeps its placeholder, label and own text", () => {
  const api = runtime({ thinkingEl: null, tools: new Map() })
  const live = api.buildThinking()
  assert.equal(live.row.className, "row row-agent row-thinking")
  assert.equal(live.label.textContent, "思考中")
  assert.equal(live.text.textContent, "")
  assert.equal(live.toggle.getAttribute("aria-expanded"), "false")
  assert.match(live.toggle.innerHTML, /data-icon-name="chevron-right"/)

  live.text.textContent = "边想边说"
  live.toggle.click()
  assert.equal(live.toggle.getAttribute("aria-expanded"), "true")
  assert.equal(live.block.getAttribute("data-disclosure-open"), "true")

  const settled = api.thinkingBlock("写完了", "思考")
  assert.equal(settled.label.textContent, "思考")
  assert.equal(settled.text.textContent, "写完了")
})

test("a step that only reasoned leaves no row while the live block owns its reasoning", () => {
  const live = new FakeNode("div")
  live.turnKey = "2026-11-27T09:50:00.000Z"
  const streaming = renderAssistant({ text: "", thinking: "只推理，没说话" }, { ts: "2026-11-27T09:50:05.000Z", live })
  assert.equal(streaming.painted(), false, "a bare clock under the tool card is not a row")

  const replayed = renderAssistant({ text: "", thinking: "只推理，没说话" }, { ts: "2026-11-27T09:50:05.000Z" })
  assert.equal(replayed.painted(), true, "on replay the same step shows its reasoning inline")
})

test("a live block only suppresses the turn it is streaming", () => {
  const live = new FakeNode("div")
  live.className = "row row-agent row-thinking"
  live.turnKey = "2026-11-27T09:50:00.000Z"

  const sameTurn = renderAssistant(
    { text: "答案", thinking: "本轮的思考" },
    { ts: "2026-11-27T09:50:05.000Z", live },
  )
  assert.deepEqual(findAll(sameTurn.body, "thinking"), [], "the live block already owns this turn's reasoning")

  const older = renderAssistant(
    { text: "旧答案", thinking: "更早一轮的思考" },
    { ts: "2026-11-27T09:10:00.000Z", live },
  )
  const blocks = findAll(older.body, "thinking")
  assert.equal(blocks.length, 1, "an older replayed turn keeps its own reasoning while another turn streams")
  assert.deepEqual(findAll(older.body, "thinking-text").map((node) => node.textContent), ["更早一轮的思考"])
})


test("a settled live block owns its replayed assistant message and takes the full text", () => {
  const live = {
    turnKey: "2026-11-27T09:40:00.000Z",
    text: { textContent: "部分思考" },
  }
  const state = newAssistantState({
    thinkingBlocks: [{ node: live, turnKey: "2026-11-27T09:40:00.000Z", claimed: false }],
  })
  const ui = renderAssistant(
    { text: "答案", thinking: "部分思考完整版" },
    { ts: "2026-11-27T09:41:00.000Z", state },
  )
  assert.equal(ui.painted(), true)
  assert.deepEqual(findAll(ui.body, "thinking"), [], "the settled live block already owns this reasoning")
  assert.equal(live.text.textContent, "部分思考完整版", "the partial attempt is replaced by the complete text")
})

test("two live blocks from two steps each keep their own reasoning without merging", () => {
  const first = { turnKey: "2026-11-27T09:40:00.000Z", text: { textContent: "第一步思考" } }
  const second = { turnKey: "2026-11-27T09:40:00.000Z", text: { textContent: "第二步思考" } }
  const state = newAssistantState({
    thinkingBlocks: [
      { node: first, turnKey: "2026-11-27T09:40:00.000Z", claimed: false },
      { node: second, turnKey: "2026-11-27T09:40:00.000Z", claimed: false },
    ],
  })
  const stepOne = renderAssistant(
    { text: "", thinking: "第一步思考" },
    { seq: 1, ts: "2026-11-27T09:40:05.000Z", state },
  )
  assert.equal(stepOne.painted(), false, "a reasoning-only step stays hidden under its live block")
  const stepTwo = renderAssistant(
    { text: "第二步答案", thinking: "第二步思考" },
    { seq: 2, ts: "2026-11-27T09:40:10.000Z", state },
  )
  assert.equal(stepTwo.painted(), true)
  assert.deepEqual(findAll(stepTwo.body, "thinking"), [])
  assert.equal(first.text.textContent, "第一步思考")
  assert.equal(second.text.textContent, "第二步思考")

  const stepThree = renderAssistant(
    { text: "第三步答案", thinking: "第三步思考" },
    { seq: 3, ts: "2026-11-27T09:40:15.000Z", state },
  )
  assert.equal(findAll(stepThree.body, "thinking").length, 1, "an unrelated new step still renders its own block")
})

test("adjacent duplicate thinking records merge into the complete block", () => {
  const state = newAssistantState()
  const first = renderAssistant(
    { text: "", thinking: "半段思考" },
    { seq: 1, ts: "2026-11-27T09:41:00.000Z", state },
  )
  const second = renderAssistant(
    { text: "", thinking: "半段思考完整版" },
    { seq: 2, ts: "2026-11-27T09:41:00.000Z", state },
  )
  assert.equal(first.painted(), true)
  assert.equal(second.painted(), false, "the shorter prefix duplicate paints no row")
  assert.deepEqual(findAll(first.body, "thinking-text").map((node) => node.textContent), ["半段思考完整版"])

  const repeat = renderAssistant(
    { text: "答案", thinking: "半段思考完整版" },
    { seq: 3, ts: "2026-11-27T09:41:00.000Z", state },
  )
  assert.equal(repeat.painted(), true)
  assert.deepEqual(findAll(repeat.body, "thinking"), [], "an identical duplicate thinking paints no second block")
})

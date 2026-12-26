import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { appSources, webDir, webModuleSource } from "./app-source.ts"
import { createDisclosure } from "../../src/web/public/disclosure.js"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const appJs = appSources()
const revealModule = readFileSync(path.join(webDir, "reveal.js"), "utf8")
const thinkingModule = readFileSync(path.join(webDir, "thinking.js"), "utf8")
const thinkingRevealModule = readFileSync(path.join(webDir, "thinking-reveal.js"), "utf8")
const pendingModule = readFileSync(path.join(webDir, "pending.js"), "utf8")

function sliceFrom(marker: string, until: string): string {
  const start = appJs.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = appJs.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return appJs.slice(start, end).replace(/^export /gm, "")
}

function sliceModule(source: string, marker: string, until: string): string {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `the module is missing ${marker}`)
  const end = source.indexOf(until, start)
  assert.ok(end > start, `the module is missing ${until} after ${marker}`)
  return source.slice(start, end)
}

const thinkingRevealSource = sliceModule(thinkingRevealModule, "const THINKING_REVEAL_RATE_WINDOW_MS", "\nexport {")
const partialSource = `${sliceModule(pendingModule, "const TURN_PHASES = {", "\nexport {")}\n${sliceFrom("function renderQueue(", "\nexport {")}\n${thinkingRevealSource}\n${sliceModule(thinkingModule, "const THINKING_LABEL_LIVE", "\nexport {")}`
const appendSource = `${webModuleSource("timeline-order.js")}\n${sliceFrom("function appendEvents", "function prependEvents")}`
const arrivalSource = `${webModuleSource("arrival.js")}\n${webModuleSource("partial-hold.js")}`
const revealSource = sliceModule(revealModule, "const REVEAL_RATE_WINDOW_MS", "\nexport {")

interface FakeNode {
  tag: string
  className: string
  hidden: boolean
  style: Record<string, string>
  textContent: string
  innerHTML: string
  dataset: Record<string, string>
  attributes: Record<string, string>
  setAttribute(name: string, value: string): void
  getAttribute(name: string): string
  getBoundingClientRect(): { height: number }
  children: FakeNode[]
  parent: FakeNode | null
  rendered: string
  fragment: boolean
  open: boolean
  listeners: Record<string, Array<() => void>>
  appendChild(node: FakeNode): FakeNode
  append(...nodes: FakeNode[]): void
  insertBefore(node: FakeNode, anchor: FakeNode | null): FakeNode
  remove(): void
  addEventListener(type: string, handler: () => void): void
  readonly lastElementChild: FakeNode | null
  readonly nextElementSibling: FakeNode | null
  readonly previousElementSibling: FakeNode | null
  readonly parentNode: FakeNode | null
}

function fakeNode(tag: string): FakeNode {
  const node = {
    tag,
    className: "",
    textContent: "",
    innerHTML: "",
    dataset: {},
    attributes: {} as Record<string, string>,
    children: [] as FakeNode[],
    parent: null as FakeNode | null,
    rendered: "",
    fragment: false,
    open: false,
    listeners: {} as Record<string, Array<() => void>>,
    setAttribute(name: string, value: string): void {
      node.attributes[name] = value
    },
    getAttribute(name: string): string {
      return node.attributes[name] ?? ""
    },
    getBoundingClientRect(): { height: number } {
      return { height: 0 }
    },
    addEventListener(type: string, handler: () => void): void {
      const list = node.listeners[type] ?? []
      list.push(handler)
      node.listeners[type] = list
    },
    appendChild(child: FakeNode): FakeNode {
      if (child.fragment) {
        for (const item of child.children.splice(0)) {
          item.remove()
          item.parent = node
          node.children.push(item)
        }
        return child
      }
      child.remove()
      child.parent = node
      node.children.push(child)
      return child
    },
    append(...nodes: FakeNode[]): void {
      for (const item of nodes) {
        item.parent = node
        node.children.push(item)
      }
    },
    insertBefore(child: FakeNode, anchor: FakeNode | null): FakeNode {
      if (anchor !== null && anchor.parent === node) {
        child.remove()
        child.parent = node
        node.children.splice(node.children.indexOf(anchor), 0, child)
        return child
      }
      child.remove()
      child.parent = node
      node.children.push(child)
      return child
    },
    remove(): void {
      const parent = node.parent
      if (parent === null) return
      const at = parent.children.indexOf(node)
      if (at >= 0) parent.children.splice(at, 1)
      node.parent = null
    },
    get lastElementChild(): FakeNode | null {
      return node.children[node.children.length - 1] ?? null
    },
    get nextElementSibling(): FakeNode | null {
      const parent = node.parent
      if (parent === null) return null
      const at = parent.children.indexOf(node)
      return at < 0 ? null : (parent.children[at + 1] ?? null)
    },
    get previousElementSibling(): FakeNode | null {
      const parent = node.parent
      if (parent === null) return null
      const at = parent.children.indexOf(node)
      return at <= 0 ? null : (parent.children[at - 1] ?? null)
    },
    get parentNode(): FakeNode | null {
      return node.parent
    },
  } as FakeNode
  return node
}

interface Turn {
  running: boolean
  partial?: string
  thinking?: string
  startedAt?: string
  phase?: string
}

interface ThinkingNode {
  row: FakeNode
  block: FakeNode
  toggle: FakeNode
  label: FakeNode
  foldLabel: FakeNode
  liveEl: FakeNode
  content: FakeNode
  text: FakeNode
  manual: boolean
  live: boolean
  phase: string
  timer: number
}

interface Harness {
  rows: FakeNode
  host: FakeNode
  state: {
    turn: Turn
    pendingEl: FakeNode | null
    partialEl: FakeNode | null
    thinkingEl: ThinkingNode | null
    stickToBottom: boolean
    rows: unknown[]
  }
  syncPanel: () => void
  panelHidden: () => boolean
  syncPartial: () => void
  syncThinking: () => void
  appendEvents: (events: unknown[], options?: { arrive?: boolean }) => void
  partialHold: { text: () => string; hold: () => void; release: () => void }
  partialRows: () => FakeNode[]
  partialText: () => string
  rowClasses: () => string[]
  hostClasses: () => string[]
  disclosed: () => boolean
  pumpFrames: () => number
  elapse: (ms: number) => void
  clickTitle: () => void
}

function harness(): Harness {
  const rows = fakeNode("div"), composerBox = fakeNode("div")
  const state = {
    turn: { running: false } as Turn,
    pendingEl: null as FakeNode | null,
    partialEl: null as FakeNode | null,
    thinkingEl: null as ThinkingNode | null,
    stickToBottom: true,
    rows: [] as unknown[],
  }
  const els = {
    rows,
    composerBox,
    runPanel: { hidden: true, dataset: {} },
    statusTitle: { textContent: "" },
    statusClock: { hidden: true },
    statusRate: { hidden: true, textContent: "" }, statusDetail: { hidden: true, textContent: "" },
    timer: { textContent: "" }, turnClock: { hidden: true }, turnTimer: { textContent: "" },
    jumpPill: null,
    jumpPillCount: null,
    timeline: { scrollHeight: 0, clientHeight: 0, scrollTop: 0 },
  }
  const document = {
    createElement: (tag: string) => fakeNode(tag),
    createDocumentFragment: () => {
      const fragment = fakeNode("#fragment")
      fragment.fragment = true
      return fragment
    },
  }
  const frames: Array<() => void> = [], timers = new Map<number, { at: number; handler: () => void }>()
  let clock = 0
  let nextTimer = 1
  const fakeWindow = {
    requestAnimationFrame: (handler: () => void) => {
      frames.push(handler)
      return frames.length
    },
    cancelAnimationFrame: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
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
  const el = (tag: string, className?: string, text?: string): FakeNode => {
    const node = fakeNode(tag)
    if (className) node.className = className
    if (text !== undefined && text !== null) node.textContent = String(text)
    return node
  }
  const assistantRow = fakeNode("div")
  assistantRow.className = "row row-agent"
  assistantRow.dataset.type = "assistant_message"
  const recordOf = () => ({ day: "2026-11-21", date: "2026-11-21", el: assistantRow })
  const factory = new Function(
    "els",
    "state",
    "window",
    "ResizeObserver",
    "document",
    "el",
    "timeLabel", "toDate", "syncedNow",
    "renderProse",
    "recordOf",
    "separator",
    "noteCursors",
    "scheduleTaskMeasure",
    "scheduleStickToBottom",
    "invalidatePillAnchor",
    "iconMarkup", "createDisclosure", "onRowToggle", "placeQuoteClock",
    `${arrivalSource}\n${revealSource}\n${partialSource}\n${appendSource}\nreturn { syncRunPanel, syncPartial, syncThinking, appendEvents, revealShowAll, partialHold }`,
  ) as (
    els: unknown,
    state: unknown,
    window: unknown,
    ResizeObserver: unknown,
    document: unknown,
    el: unknown,
    timeLabel: unknown, toDate: unknown, syncedNow: unknown,
    renderProse: unknown,
    recordOf: unknown,
    separator: unknown,
    noteCursors: unknown,
    scheduleTaskMeasure: unknown,
    scheduleStickToBottom: unknown,
    invalidatePillAnchor: unknown,
    iconMarkup: unknown, createDisclosure: unknown, onRowToggle: unknown, placeQuoteClock: unknown,
  ) => {
    syncRunPanel: () => void
    syncPartial: () => void
    syncThinking: () => void
    appendEvents: (events: unknown[], options?: { arrive?: boolean }) => void
    revealShowAll: () => void
    partialHold: { text: () => string; hold: () => void; release: () => void }
  }
  const api = factory(
    els,
    state,
    fakeWindow,
    class {
      observe() {}
      disconnect() {}
    },
    document,
    el,
    () => "12:00",
    (value: unknown) => { const ms = typeof value === "number" ? value : Date.parse(String(value ?? "")); return Number.isFinite(ms) ? new Date(ms) : null },
    () => 0,
    (container: FakeNode, text: string) => {
      container.rendered = String(text)
    },
    recordOf,
    () => {
      const separator = fakeNode("div")
      separator.className = "sep"
      return separator
    },
    () => {},
    () => {},
    () => {},
    () => {},
    (name: string, className?: string) =>
      `<span class="icon ${className ?? ""}" data-icon-name="${name}" aria-hidden="true"></span>`, (options?: unknown) => (createDisclosure as (input?: unknown) => any)(options), () => {}, (row: FakeNode, time: FakeNode) => { const meta = el("div", "row-meta"); meta.appendChild(time); meta.appendChild(el("button", "row-quote-btn")); row.appendChild(meta); row.dataset.quoteRow = "true"; return meta },
  )

  return {
    rows,
    host: composerBox,
    state,
    ...api,
    syncPanel: () => {
      api.syncRunPanel()
      api.revealShowAll()
    },
    partialRows: () => rows.children.filter((node) => node.className.includes("row-partial")),
    rowClasses: () => rows.children.filter((node) => node.className !== "sep").map((node) => node.className),
    hostClasses: () => composerBox.children.map((node) => node.className),
    panelHidden: () => els.runPanel.hidden,
    partialText: () => {
      const rowsWithPartial = rows.children.filter((node) => node.className.includes("row-partial"))
      const body = rowsWithPartial[0]?.children.find((node) => node.className === "row-body")
      return body?.rendered ?? ""
    },
    disclosed: () => state.thinkingEl?.toggle.getAttribute("aria-expanded") === "true",
    pumpFrames: () => {
      const queued = frames.splice(0, frames.length)
      for (const handler of queued) handler()
      return queued.length
    },
    elapse: (ms: number) => {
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
    },
    clickTitle: () => {
      for (const handler of state.thinkingEl?.toggle.listeners.click ?? []) handler()
    },
  }
}

test("a running turn shows one partial bubble under the last row and keeps the running line out of the transcript", () => {
  const ui = harness()
  ui.state.turn = { running: true, partial: "half an " }
  ui.syncPanel()

  assert.deepEqual(ui.rowClasses(), ["row row-agent row-partial"], "the bubble lands in the transcript")
  assert.equal(ui.panelHidden(), false, "the run panel inside the composer box is where the turn is spoken")
  assert.deepEqual(ui.hostClasses(), [], "and nothing is appended to the box from the timeline")
  assert.equal(ui.partialText(), "half an ")
})

test("a partial bubble carries its clock and quote line from the first frame", () => {
  const ui = harness()
  ui.state.turn = { running: true, partial: "half an " }
  ui.syncPanel()

  const [row] = ui.partialRows()
  assert.ok(row !== undefined, "the bubble is drawn")
  assert.deepEqual(row.children.map((node) => node.className), ["row-body", "row-meta"], "the bubble carries its body and meta line")
  const meta = row.children[1]
  assert.ok(meta)
  assert.deepEqual(meta.children.map((node) => node.className), ["row-time", "row-quote-btn"], "time and quote control share one line")
  assert.equal(meta.children[0]?.textContent, "12:00", "the elapsed label renders before the logged event arrives")
  assert.equal(row.dataset.quoteRow, "true", "the streaming message is immediately quotable")
})

test("the partial bubble grows in place instead of stacking copies", () => {
  const ui = harness()
  for (const partial of ["half ", "half an ", "half an answer"]) {
    ui.state.turn = { running: true, partial }
    ui.syncPanel()
    assert.equal(ui.partialRows().length, 1, `only one bubble may exist at ${partial}`)
    assert.equal(ui.partialText(), partial)
  }
  assert.equal(ui.rowClasses().length, 1, "the timeline holds the bubble")
  assert.equal(ui.hostClasses().length, 0, "and the box holds only the panel index.html drew")
})

test("the committed assistant message replaces the bubble, so the text is never on screen twice", () => {
  const ui = harness()
  ui.state.turn = { running: true, partial: "half an answer" }
  ui.syncPanel()
  assert.equal(ui.partialRows().length, 1)

  ui.state.turn = { running: true }
  ui.appendEvents([{ seq: 1, ts: "2026-11-21T12:00:00.000Z", type: "assistant_message", data: { text: "half an answer" } }])
  ui.syncPanel()

  assert.deepEqual(ui.partialRows(), [], "the bubble is gone once the message is logged")
  assert.deepEqual(ui.rowClasses(), ["row row-agent"], "the logged row remains")
  assert.equal(ui.panelHidden(), false, "and the run panel still speaks for the turn")
})

test("a stream reset keeps the bubble on screen until the logged message lands", () => {
  const ui = harness()
  ui.state.turn = { running: true, partial: "half an answer" }
  ui.syncPanel()
  assert.equal(ui.partialRows().length, 1)

  ui.partialHold.hold()
  ui.state.turn = { running: true }
  ui.syncPanel()
  assert.equal(ui.partialRows().length, 1, "the reset that ends the stream must not blank the answer")
  assert.equal(ui.partialText(), "half an answer")

  ui.appendEvents([{ seq: 1, ts: "2026-11-21T12:00:00.000Z", type: "assistant_message", data: { text: "half an answer" } }])
  assert.deepEqual(ui.partialRows(), [], "the logged row takes the bubble's place in the same step")
  assert.deepEqual(ui.rowClasses(), ["row row-agent"])
})

test("a turn that ends without a logged message lets go of the bubble at the next poll", () => {
  const ui = harness()
  ui.state.turn = { running: true, partial: "half an answer" }
  ui.syncPanel()
  ui.partialHold.hold()
  ui.state.turn = { running: false }
  ui.syncPanel()
  assert.equal(ui.partialRows().length, 1, "the bubble waits for the poll that brings the message")

  ui.partialHold.release()
  ui.syncPanel()
  assert.deepEqual(ui.partialRows(), [], "a poll that brought no message releases it")
})

test("a reply that is still streaming keeps its bubble when an earlier step's message lands", () => {
  const ui = harness()
  ui.state.turn = { running: true, partial: "step two" }
  ui.syncPanel()
  ui.appendEvents([{ seq: 1, ts: "2026-11-21T12:00:00.000Z", type: "assistant_message", data: { text: "step one" } }])
  assert.equal(ui.partialRows().length, 1, "the bubble is showing the next step, not the message that just landed")
  assert.equal(ui.partialText(), "step two")
  assert.deepEqual(ui.rowClasses().filter((name) => !name.includes("row-partial")), ["row row-agent"], "the landed step still gets its own row")
})

test("reasoning that resumes while the previous answer is still held brings the live line back", () => {
  const ui = harness()
  ui.state.turn = { running: true, startedAt: "2026-11-21T12:00:00.000Z", thinking: "先想想" }
  ui.syncPanel()
  ui.pumpFrames()
  const node = ui.state.thinkingEl
  assert.ok(node)
  ui.state.turn = { running: true, startedAt: "2026-11-21T12:00:00.000Z", thinking: "先想想", partial: "第一步的正文" }
  ui.syncPanel()
  assert.equal(node.phase, "exiting")
  ui.elapse(1000)
  assert.equal(node.phase, "settled")
  assert.equal(ui.disclosed(), false, "the folded block rests closed")

  ui.partialHold.hold()
  ui.state.turn = { running: true, startedAt: "2026-11-21T12:00:00.000Z", thinking: "先想想，再想想" }
  ui.syncPanel()
  ui.pumpFrames()
  assert.equal(ui.partialText(), "第一步的正文", "the answer stays on screen, held")
  assert.equal(node.phase, "thinking")
  assert.equal(node.liveEl.hidden, false, "the live line comes back while reasoning resumes")
  assert.equal(node.toggle.hidden, true)
  assert.equal(ui.state.thinkingEl?.label.textContent, "思考中")
})

test("a turn without partial text and a settled turn both keep the timeline free of bubbles", () => {
  const ui = harness()
  ui.state.turn = { running: true }
  ui.syncPanel()
  assert.deepEqual(ui.partialRows(), [])
  assert.deepEqual(ui.rowClasses(), [], "a running turn puts no line in the transcript")
  assert.equal(ui.panelHidden(), false)

  ui.state.turn = { running: true, partial: "later text" }
  ui.syncPanel()
  assert.equal(ui.partialRows().length, 1)

  ui.state.turn = { running: false }
  ui.syncPanel()
  assert.deepEqual(ui.rowClasses(), [], "a finished turn leaves neither bubble nor pending line")
  assert.equal(ui.panelHidden(), true, "and the panel leaves with the turn")
})

test("a thinking block sits above the answer and becomes a quiet fold when the answer starts", () => {
  const ui = harness()
  ui.state.turn = { running: true, thinking: "想一想" }
  ui.syncPanel()
  assert.deepEqual(ui.rowClasses(), ["row row-agent row-thinking"])
  assert.equal(ui.panelHidden(), false)
  const node = ui.state.thinkingEl
  assert.ok(node)
  assert.equal(node.text.textContent, "想一想")
  assert.equal(node.label.textContent, "思考中")
  assert.equal(node.liveEl.hidden, false)
  assert.equal(node.toggle.hidden, true)
  assert.equal(ui.disclosed(), false, "the live line never opens the hidden full text")
  assert.equal(ui.pumpFrames() >= 1, true, "the entrance frame is scheduled")

  ui.state.turn = { running: true, thinking: "想一想更多", partial: "答案" }
  ui.syncPanel()
  assert.deepEqual(ui.rowClasses(), ["row row-agent row-thinking", "row row-agent row-partial"])
  assert.equal(ui.panelHidden(), false)
  assert.equal(node.text.textContent, "想一想更多")
  assert.equal(node.phase, "exiting")
  assert.equal(ui.disclosed(), false)

  ui.elapse(1000)
  assert.equal(node.phase, "settled")
  assert.equal(node.liveEl.hidden, true)
  assert.equal(node.toggle.hidden, false)
  assert.equal(ui.disclosed(), false, "the fold stays folded when the exit finishes")

  ui.clickTitle()
  assert.equal(ui.disclosed(), true, "the fold toggles with a click, so Enter and Space work too")

  ui.state.turn = { running: true, thinking: "想一想更多", partial: "答案更多" }
  ui.syncPanel()
  ui.elapse(5000)
  assert.equal(ui.disclosed(), true, "a block the reader opened stays open for the rest of the turn")
})

test("no thinking block is rendered when the turn has no thinking", () => {
  const ui = harness()
  ui.state.turn = { running: true, partial: "答案" }
  ui.syncPanel()
  assert.equal(ui.rowClasses().some((name) => name.includes("row-thinking")), false)
  assert.equal(ui.state.thinkingEl, null)

  ui.state.turn = { running: true }
  ui.syncThinking()
  assert.equal(ui.rowClasses().some((name) => name.includes("row-thinking")), false)
})

test("a thinking block settles in place when the turn ends", () => {
  const ui = harness()
  ui.state.turn = { running: true, thinking: "想一想" }
  ui.syncPanel()
  ui.pumpFrames()
  const node = ui.state.thinkingEl
  assert.ok(node)
  assert.equal(ui.rowClasses().some((name) => name.includes("row-thinking")), true)

  ui.state.turn = { running: false }
  ui.syncPanel()
  assert.equal(
    ui.rowClasses().some((name) => name.includes("row-thinking")),
    true,
    "the settled block stays in the timeline instead of being deleted",
  )
  assert.equal(ui.state.thinkingEl, null, "a settled block no longer belongs to the running turn")
  assert.equal(node.foldLabel.textContent, "查看思考")
  assert.equal(node.phase, "exiting")

  ui.elapse(1000)
  assert.equal(node.phase, "settled")
  assert.equal(node.liveEl.hidden, true)
  assert.equal(node.toggle.hidden, false)
  assert.equal(node.toggle.getAttribute("aria-expanded"), "false", "the settled block rests folded")
  for (const handler of node.toggle.listeners.click ?? []) handler()
  assert.equal(node.toggle.getAttribute("aria-expanded"), "true", "and opens again on click")
  assert.equal(node.text.textContent, "想一想")
})

test("a waiting or tool phase settles the reasoning label without detaching the block", () => {
  const ui = harness()
  ui.state.turn = { running: true, startedAt: "2026-11-21T12:00:00.000Z", phase: "thinking", thinking: "先想想" }
  ui.syncPanel()
  ui.pumpFrames()
  const node = ui.state.thinkingEl
  assert.ok(node)
  assert.equal(node.label.textContent, "思考中")

  for (const phase of ["waiting", "tool", "writing", "compacting", "retrying"]) {
    ui.state.turn = { ...(ui.state.turn as Turn), phase }
    ui.syncPanel()
    assert.equal(node.phase, "exiting", `phase ${phase} starts the quiet exit`)
    assert.equal(ui.state.thinkingEl, node, `phase ${phase} keeps the block owned so no duplicate is painted`)
  }
  ui.elapse(1000)
  assert.equal(node.phase, "settled")
  assert.equal(node.toggle.getAttribute("aria-expanded"), "false", "the settled block rests folded")

  ui.state.turn = { ...(ui.state.turn as Turn), phase: "thinking" }
  ui.syncPanel()
  assert.equal(node.label.textContent, "思考中", "reasoning back in thinking is live again")
  assert.equal(node.phase, "thinking")
  assert.equal(node.liveEl.hidden, false)
  assert.equal(node.toggle.hidden, true)
})

test("a settled block kept through a phase change stops the next message from painting a duplicate", () => {
  const ui = harness()
  ui.state.turn = { running: true, startedAt: "2026-11-21T12:00:00.000Z", phase: "thinking", thinking: "先想想" }
  ui.syncPanel()
  ui.pumpFrames()
  const node = ui.state.thinkingEl
  assert.ok(node)

  ui.state.turn = { ...(ui.state.turn as Turn), phase: "waiting" }
  ui.syncPanel()
  assert.equal(node.phase, "exiting")
  assert.equal(node.label.textContent, "思考中")
  assert.equal(ui.state.thinkingEl, node)

  ui.appendEvents([{ seq: 1, ts: "2026-11-21T12:00:05.000Z", type: "assistant_message", data: { text: "答案", thinking: "先想想" } }])
  assert.equal(ui.rowClasses().filter((name) => name.includes("row-thinking")).length, 1, "the retained block owns the reasoning, so the message paints no second copy")
})

test("a reset that empties thinking settles the old block and the next delta opens a new one", () => {
  const ui = harness()
  const startedAt = "2026-11-21T12:00:00.000Z"
  ui.state.turn = { running: true, startedAt, phase: "thinking", thinking: "第一段的推理" }
  ui.syncPanel()
  ui.pumpFrames()
  const first = ui.state.thinkingEl
  assert.ok(first)

  ui.state.turn = { running: true, startedAt, phase: "waiting", thinking: "" }
  ui.syncPanel()
  const detached = ui.state.thinkingEl
  assert.equal(detached, null, "the emptied block is detached from the live turn")
  assert.equal(first.foldLabel.textContent, "查看思考")
  assert.equal(first.phase, "exiting")
  assert.equal(ui.rowClasses().filter((name) => name.includes("row-thinking")).length, 1, "the settled block stays in the timeline")
  ui.elapse(1000)
  assert.equal(first.phase, "settled")
  assert.equal(first.toggle.getAttribute("aria-expanded"), "false", "the settled block folds")

  ui.state.turn = { running: true, startedAt, phase: "thinking", thinking: "第二段的推理" }
  ui.syncPanel()
  ui.pumpFrames()
  const second = ui.state.thinkingEl
  assert.ok(second)
  assert.notEqual(second, first, "the next reasoning delta opens a fresh block")
  assert.equal(ui.rowClasses().filter((name) => name.includes("row-thinking")).length, 2, "each step keeps its own block")
  assert.equal(second.label.textContent, "思考中")
  assert.equal(second.phase, "thinking")
  assert.equal(second.text.textContent, "第二段的推理")
})

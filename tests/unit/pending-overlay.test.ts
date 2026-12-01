import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const design = readFileSync(path.join(repoRoot, "DESIGN.md"), "utf8")

function sliceFrom(source: string, marker: string, until: string): string {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = source.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return source.slice(start, end)
}

function declarationsOf(selector: string): string[] {
  const found: string[] = []
  const rule = /([^{}]+)\{([^{}]*)\}/g
  for (let match = rule.exec(styles); match; match = rule.exec(styles)) {
    const selectors = match[1].split(",").map((entry) => entry.replace(/\s+/g, " ").trim())
    if (!selectors.includes(selector)) continue
    found.push(match[2].replace(/\s+/g, " ").trim())
  }
  return found
}

function declaredValue(selector: string, property: string): string | undefined {
  for (const declarations of declarationsOf(selector)) {
    const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(declarations)
    if (match?.[1] !== undefined) return match[1].trim()
  }
  return undefined
}

interface FakeNode {
  tag: string
  className: string
  textContent: string
  innerHTML: string
  classList: { add: (...names: string[]) => void; remove: (...names: string[]) => void; contains: (name: string) => boolean }
  dataset: Record<string, string>
  attributes: Record<string, string>
  children: FakeNode[]
  parent: FakeNode | null
  setAttribute(name: string, value: string): void
  getAttribute(name: string): string
  getBoundingClientRect(): { height: number }
  appendChild(node: FakeNode): FakeNode
  append(...nodes: FakeNode[]): void
  insertBefore(node: FakeNode, anchor: FakeNode | null): FakeNode
  remove(): void
  addEventListener(type: string, handler: () => void): void
  readonly lastElementChild: FakeNode | null
  readonly nextElementSibling: FakeNode | null
  readonly firstElementChild: FakeNode | null
  readonly parentNode: FakeNode | null
}

function fakeNode(tag: string): FakeNode {
  const node = {
    tag,
    className: "",
    textContent: "",
    innerHTML: "",
    dataset: {} as Record<string, string>,
    attributes: {} as Record<string, string>,
    children: [] as FakeNode[],
    parent: null as FakeNode | null,
    setAttribute(name: string, value: string): void {
      node.attributes[name] = value
    },
    getAttribute(name: string): string {
      return node.attributes[name] ?? ""
    },
    getBoundingClientRect(): { height: number } {
      return { height: 0 }
    },
    addEventListener(): void {},
    appendChild(child: FakeNode): FakeNode {
      if (child.parent !== null) child.remove()
      child.parent = node
      node.children.push(child)
      return child
    },
    append(...nodes: FakeNode[]): void {
      for (const item of nodes) {
        if (item.parent !== null) item.remove()
        item.parent = node
        node.children.push(item)
      }
    },
    insertBefore(child: FakeNode, anchor: FakeNode | null): FakeNode {
      if (anchor === null) return node.appendChild(child)
      if (child.parent !== null) child.remove()
      child.parent = node
      node.children.splice(node.children.indexOf(anchor), 0, child)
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
    get firstElementChild(): FakeNode | null {
      return node.children[0] ?? null
    },
    get nextElementSibling(): FakeNode | null {
      const parent = node.parent
      if (parent === null) return null
      const at = parent.children.indexOf(node)
      return at < 0 ? null : (parent.children[at + 1] ?? null)
    },
    get parentNode(): FakeNode | null {
      return node.parent
    },
  } as unknown as FakeNode
  const names = (): string[] => node.className.split(" ").filter((name) => name !== "")
  node.classList = {
    add: (...list: string[]): void => {
      const set = new Set(names())
      for (const name of list) set.add(name)
      node.className = [...set].join(" ")
    },
    remove: (...list: string[]): void => {
      const drop = new Set(list)
      node.className = names().filter((name) => !drop.has(name)).join(" ")
    },
    contains: (name: string): boolean => names().includes(name),
  }
  return node
}

function tagsBelow(node: FakeNode): string[] {
  const found = [node.tag]
  for (const child of node.children) found.push(...tagsBelow(child))
  return found
}

const pendingSource = sliceFrom(appJs, "function buildPending", "const FOCUS_RANK")
const rowSource = sliceFrom(appJs, "function buildRow(", "function recordOf(")

interface Turn {
  running: boolean
  partial?: string
  thinking?: string
  startedAt?: string
  phase?: string
  tool?: string
  usage?: unknown
}

interface PendingHarness {
  rows: FakeNode
  host: FakeNode
  state: { turn: Turn; pendingEl: FakeNode | null }
  syncPending: () => void
}

function pendingHarness(): PendingHarness {
  const rows = fakeNode("div")
  const composerBox = fakeNode("div")
  const state = {
    turn: { running: false } as Turn,
    pendingEl: null as FakeNode | null,
    partialEl: null,
    thinkingEl: null,
    tools: new Map(),
    stickToBottom: true,
    rows: [] as unknown[],
  }
  const els = {
    rows,
    composerBox,
    jumpPill: null,
    jumpPillCount: null,
    timeline: { scrollHeight: 0, clientHeight: 0, scrollTop: 0 },
  }
  const document = {
    createElement: (tag: string) => fakeNode(tag),
    createDocumentFragment: () => fakeNode("#fragment"),
  }
  const fakeWindow = {
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  }
  const el = (tag: string, className?: string, text?: string): FakeNode => {
    const node = fakeNode(tag)
    if (className) node.className = className
    if (text !== undefined && text !== null) node.textContent = String(text)
    return node
  }
  const factory = new Function(
    "els",
    "state",
    "window",
    "ResizeObserver",
    "document",
    "el",
    "timeLabel",
    "renderProse",
    "recordOf",
    "separator",
    "noteCursors",
    "scheduleTaskMeasure",
    "scheduleStickToBottom",
    "invalidatePillAnchor",
    "iconMarkup",
    `${pendingSource}\nreturn { syncPending }`,
  ) as (els: unknown, ...rest: unknown[]) => { syncPending: () => void }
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
    () => {},
    () => null,
    () => fakeNode("div"),
    () => {},
    () => {},
    () => {},
    () => {},
    (name: string, className?: string) =>
      `<span class="icon ${className ?? ""}" data-icon-name="${name}" aria-hidden="true"></span>`,
  )
  return { rows, host: composerBox, state, syncPending: () => api.syncPending() }
}

function buildSettledRow(event: Record<string, unknown>): FakeNode {
  const state = { thinkingEl: null }
  const document = { createElement: (tag: string) => fakeNode(tag) }
  const el = (tag: string, className?: string, text?: string): FakeNode => {
    const node = fakeNode(tag)
    if (className) node.className = className
    if (text !== undefined && text !== null) node.textContent = String(text)
    return node
  }
  const factory = new Function(
    "el",
    "document",
    "timeLabel",
    "toDate",
    "dayKey",
    "state",
    "renderProse",
    `${rowSource}\nreturn buildRow`,
  ) as (el: unknown, ...rest: unknown[]) => (input: unknown) => { el: FakeNode } | null
  const buildRow = factory(
    el,
    document,
    () => "20:07",
    (value: unknown) => new Date(String(value)),
    () => "2026-11-21",
    state,
    (body: FakeNode, text: string) => {
      body.textContent = text
    },
  )
  const record = buildRow(event)
  assert.ok(record !== null, "the assistant message builds a row")
  return record.el
}

test("the running line draws no clock while the turn is still in flight", () => {
  const ui = pendingHarness()
  ui.state.turn = { running: true, startedAt: "2026-11-21T12:00:00.000Z", phase: "writing" }
  ui.syncPending()

  const pending = ui.host.children[0]
  assert.ok(pending !== undefined, "the running line is drawn")
  assert.equal(pending.className, "row row-pending", "the class the pill skips is still there")
  assert.deepEqual(
    pending.children.map((child) => child.className),
    ["row-body"],
    "the line holds its body and nothing else — no timestamp cell above it",
  )
  assert.equal(tagsBelow(pending).includes("time"), false, "a reply in progress carries no time element")
})

test("the running line lives outside the transcript, so text arriving below it cannot push it", () => {
  const ui = pendingHarness()
  ui.state.turn = { running: true, startedAt: "2026-11-21T12:00:00.000Z", phase: "thinking" }
  ui.syncPending()

  assert.equal(ui.host.children.length, 1, "the composer holds the running line")
  assert.equal(ui.host.children[0]?.parentNode, ui.host)
  assert.equal(ui.rows.children.length, 0, "the transcript holds no running line at all")

  ui.state.turn = { running: true, startedAt: "2026-11-21T12:00:00.000Z", phase: "writing", partial: "半句" }
  ui.syncPending()
  assert.equal(ui.host.children.length, 1, "a second sync keeps one line, never stacks copies")
  assert.equal(ui.rows.children.length, 1, "the partial bubble lands in the transcript while the line stays out")
  assert.deepEqual(
    ui.rows.children[0]?.children.map((child) => child.className),
    ["row-body"],
    "the bubble draws no clock either: the reply is still in progress",
  )

  ui.state.turn = { running: false }
  ui.syncPending()
  assert.equal(ui.host.children.length, 0, "the line leaves with the turn")
})

test("the floating line gives the band up while the jump pill is showing", () => {
  const hidden = declarationsOf(".stage:has(.jump-pill:not([hidden])) .row-pending")
  assert.equal(hidden.length, 1, "one rule decides which overlay owns the band above the composer")
  assert.match(hidden[0] ?? "", /visibility:\s*hidden/, "the pill covers no part of the running line")
})

test("the settled assistant row still carries the clock", () => {
  const row = buildSettledRow({
    seq: 7,
    ts: "2026-11-21T12:07:00.000Z",
    type: "assistant_message",
    data: { text: "答案" },
  })
  assert.deepEqual(
    row.children.map((child) => child.className),
    ["row-time", "row-body"],
    "the logged message keeps the two column grid: clock, then body",
  )
  assert.equal(row.children[0]?.tag, "time")
  assert.equal(row.children[0]?.textContent, "20:07")
})

test("a row with no clock spans the whole width, not the clock column", () => {
  assert.equal(
    declaredValue(".row", "grid-template-columns"),
    "var(--time-col) minmax(0, 1fr)",
    "a row that draws a clock still reserves the clock column for it",
  )
  assert.equal(
    declaredValue(".row:not(:has(.row-time))", "grid-template-columns"),
    "minmax(0, 1fr)",
    "a row with no clock body gets one track, so the body never lands in the clock column",
  )
  assert.equal(
    declaredValue(".row-pending", "grid-template-columns"),
    "minmax(0, 1fr)",
    "the floating line keeps its own single column rule",
  )
})

test("the floating line is positioned against the composer box and takes no room in the layout", () => {
  const pending = declarationsOf(".row-pending")
  assert.ok(pending.length > 0, "styles.css draws the running line")
  assert.equal(declaredValue(".row-pending", "position"), "absolute", "out of the flow: it shifts nothing")
  assert.equal(
    declaredValue(".row-pending", "bottom"),
    "calc(100% + var(--space-2))",
    "it sits one --space-2 step above the box it belongs to",
  )
  assert.equal(declaredValue(".row-pending", "grid-template-columns"), "minmax(0, 1fr)")
  assert.equal(
    pending.some((declarations) => declarations.includes("var(--time-col)")),
    false,
    "no empty timestamp column is reserved on the floating line",
  )
  assert.equal(declaredValue(".row-pending", "pointer-events"), "none", "it never eats a click meant for the page")
  assert.equal(
    declaredValue(".composer-box", "position"),
    "relative",
    "the composer box is the anchor the line is measured against",
  )
})

test("the composer box app.js reaches for is the one index.html draws", () => {
  assert.match(appJs, /composerBox: document\.getElementById\("composer-box"\)/)
  const tag = /<div class="composer-box" id="composer-box">/.exec(html)
  assert.ok(tag !== null, "index.html ships one composer box carrying that id")
})

test("DESIGN.md states both rules this change implements", () => {
  assert.match(design, /That line does not live in the transcript\./)
  assert.match(design, /A reply in progress carries no clock\./)
  assert.match(design, /it is drawn once `assistant_message` has landed/)
})

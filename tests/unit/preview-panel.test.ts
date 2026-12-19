import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  closePreview,
  openPreview,
  PREVIEW_FILE_LIMIT,
  previewClick,
  previewKeydown,
  previewName,
  previewPaint,
  previewRequest,
} from "../../src/web/public/preview.js"
import { renderMarkdown } from "../../src/web/public/markdown.js"
import { createOverlay } from "../../src/web/public/overlay.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function read(file: string): string {
  return readFileSync(path.join(repoRoot, file), "utf8")
}

class FakeText {
  readonly nodeType = 3
  parent: FakeEl | null = null
  data: string

  constructor(data: string) {
    this.data = data
  }

  get textContent(): string {
    return this.data
  }

  set textContent(value: string) {
    this.data = value
  }
}

class FakeClassList {
  readonly names = new Set<string>()

  add(...names: string[]): void {
    for (const name of names) this.names.add(name)
  }

  remove(...names: string[]): void {
    for (const name of names) this.names.delete(name)
  }

  contains(name: string): boolean {
    return this.names.has(name)
  }

  toggle(name: string, force?: boolean): boolean {
    if (force === true) this.names.add(name)
    else if (force === false) this.names.delete(name)
    else if (this.names.has(name)) this.names.delete(name)
    else this.names.add(name)
    return this.names.has(name)
  }
}

function htmlCollection(list: Array<FakeEl | FakeText>): ArrayLike<FakeEl | FakeText> {
  const shape: Record<string | number, unknown> = { length: list.length }
  for (let at = 0; at < list.length; at += 1) shape[at] = list[at]
  shape.item = (at: number) => list[at] ?? null
  return shape as unknown as ArrayLike<FakeEl | FakeText>
}

class FakeClock {
  private at = 0
  private seq = 0
  private readonly timers = new Map<number, { fn: () => void; due: number }>()

  setTimeout = (fn: () => void, ms = 0): number => {
    this.seq += 1
    this.timers.set(this.seq, { fn, due: this.at + Math.max(0, Number(ms) || 0) })
    return this.seq
  }

  clearTimeout = (id: number): void => {
    this.timers.delete(id)
  }

  requestAnimationFrame = (fn: () => void): number => this.setTimeout(fn, 16)

  advance(ms: number): void {
    const until = this.at + Math.max(0, ms)
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.due <= until)
        .sort((left, right) => left[1].due - right[1].due)[0]
      if (!due) break
      this.timers.delete(due[0])
      this.at = Math.max(this.at, due[1].due)
      due[1].fn()
    }
    this.at = until
  }

  pending(): number {
    return this.timers.size
  }
}

class FakeEl {
  readonly nodeType = 1
  readonly tagName: string
  readonly attributes = new Map<string, string>()
  readonly kids: Array<FakeEl | FakeText> = []
  readonly style: Record<string, string> = {}
  clientWidth = 0
  readonly contentWindow = {
    posted: [] as unknown[],
    postMessage(message: unknown): void {
      this.posted.push(message)
    },
  }
  readonly classList = new FakeClassList()
  readonly listeners = new Map<string, Array<(event: unknown) => void>>()
  ownerDocument: FakeDocument | null = null
  parent: FakeEl | null = null
  className = ""
  hidden = false
  focused = false
  isConnected = true
  parentElement: FakeEl | null = null
  srcdoc = ""
  private markup = ""

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  get children(): ArrayLike<FakeEl | FakeText> {
    return htmlCollection(this.kids)
  }

  get id(): string {
    return this.attributes.get("id") ?? ""
  }

  set id(value: string) {
    this.attributes.set("id", value)
  }

  get innerHTML(): string {
    return this.markup
  }

  set innerHTML(value: string) {
    this.markup = String(value ?? "")
  }

  get textContent(): string {
    return this.kids.map((child) => child.textContent).join("")
  }

  set textContent(value: string) {
    this.kids.length = 0
    this.kids.push(new FakeText(String(value)))
  }

  addEventListener(name: string, handler: (event: unknown) => void): void {
    const list = this.listeners.get(name) ?? []
    list.push(handler)
    this.listeners.set(name, list)
  }

  dispatch(name: string, event: Record<string, unknown>): void {
    for (const handler of this.listeners.get(name) ?? []) handler(event)
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
    if (name === "class") this.className = String(value)
  }

  dispatchEvent(): boolean {
    return true
  }

  removeEventListener(name: string, handler: (event: unknown) => void): void {
    const list = this.listeners.get(name) ?? []
    this.listeners.set(name, list.filter((item) => item !== handler))
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name)
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }

  appendChild(node: FakeEl | FakeText): FakeEl | FakeText {
    node.parent = this
    if (node.nodeType === 1) {
      (node as FakeEl).ownerDocument = this.ownerDocument
      ;(node as FakeEl).parentElement = this
    }
    this.kids.push(node)
    return node
  }

  replaceChild(node: FakeEl | FakeText, reference: FakeEl | FakeText): FakeEl | FakeText {
    const at = this.kids.indexOf(reference)
    if (at < 0) return this.appendChild(node)
    node.parent = this
    if (node.nodeType === 1) (node as FakeEl).parentElement = this
    this.kids[at] = node
    return reference
  }

  replaceChildren(): void {
    for (const child of this.kids) {
      child.parent = null
      if (child.nodeType === 1) (child as FakeEl).parentElement = null
    }
    this.kids.length = 0
  }

  closest(selector: string): FakeEl | null {
    const cls = selector.replace(/^\./, "")
    for (let node: FakeEl | null = this; node !== null; node = node.parent) {
      if (node.className.split(/\s+/).includes(cls)) return node
    }
    return null
  }

  focus(): void {
    const doc = this.ownerDocument
    if (doc) doc.activeElement = this
    this.focused = true
  }

  querySelectorAll(selector: string): FakeEl[] {
    const found: FakeEl[] = []
    const walk = (node: FakeEl): void => {
      for (const child of node.kids) {
        if (child.nodeType !== 1) continue
        const element = child as FakeEl
        if (FakeEl.matches(element, selector)) found.push(element)
        walk(element)
      }
    }
    walk(this)
    return found
  }

  querySelector(selector: string): FakeEl | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  static matches(node: FakeEl, selector: string): boolean {
    if (selector.startsWith("[") && selector.endsWith("]")) return node.hasAttribute(selector.slice(1, -1))
    if (selector.startsWith(".")) return node.className.split(/\s+/).includes(selector.slice(1))
    return node.tagName.toLowerCase() === selector.toLowerCase()
  }
}

interface FakeView {
  addEventListener: (name: string, handler: (event: unknown) => void) => void
  setTimeout: (fn: () => void, ms?: number) => number
  clearTimeout: (id: number) => void
  requestAnimationFrame: (fn: () => void) => number
}

function captureOf(options?: { capture?: boolean } | boolean): boolean {
  if (typeof options === "boolean") return options
  return Boolean(options && options.capture)
}

class FakeDocument {
  readonly elements = new Map<string, FakeEl>()
  readonly body = new FakeEl("body")
  readonly listeners = new Map<string, Array<(event: unknown) => void>>()
  readonly capturing = new Map<string, Array<(event: unknown) => void>>()
  readonly bubbling = new Map<string, Array<(event: unknown) => void>>()
  readonly clock = new FakeClock()
  readonly defaultView: FakeView
  readonly documentElement = new FakeEl("html")
  activeElement: FakeEl | null = null

  constructor() {
    this.defaultView = {
      addEventListener: (name, handler) => {
        const list = this.listeners.get(name) ?? []
        list.push(handler)
        this.listeners.set(name, list)
      },
      setTimeout: this.clock.setTimeout,
      clearTimeout: this.clock.clearTimeout,
      requestAnimationFrame: this.clock.requestAnimationFrame,
    }
    this.body.ownerDocument = this
  }

  add(id: string, tag: string): FakeEl {
    const element = new FakeEl(tag)
    element.ownerDocument = this
    element.id = id
    this.elements.set(id, element)
    this.body.appendChild(element)
    return element
  }

  addEventListener(name: string, handler: (event: unknown) => void, options?: { capture?: boolean } | boolean): void {
    const map = captureOf(options) ? this.capturing : this.bubbling
    const list = map.get(name) ?? []
    list.push(handler)
    map.set(name, list)
  }

  getElementById(id: string): FakeEl | null {
    return this.elements.get(id) ?? null
  }

  createElement(tag: string): FakeEl {
    const element = new FakeEl(tag)
    element.ownerDocument = this
    return element
  }

  dispatch(name: string, event: Record<string, unknown>): void {
    for (const handler of [...(this.capturing.get(name) ?? [])]) handler(event)
    for (const handler of [...(this.bubbling.get(name) ?? [])]) handler(event)
    for (const handler of [...(this.listeners.get(name) ?? [])]) handler(event)
  }

  removeEventListener(name: string, handler: (event: unknown) => void, options?: { capture?: boolean } | boolean): void {
    const map = captureOf(options) ? this.capturing : this.bubbling
    map.set(
      name,
      (map.get(name) ?? []).filter((entry) => entry !== handler),
    )
  }

  querySelector(selector: string): FakeEl | null {
    return this.body.querySelector(selector)
  }
}

interface Harness {
  doc: FakeDocument
  clock: FakeClock
  stage: FakeEl
  panel: FakeEl
  body: FakeEl
  name: FakeEl
  back: FakeEl
  reload: FakeEl
  max: FakeEl
  tab: FakeEl
  store: Map<string, string>
  replies: Array<{ ok: boolean; status: number; text: string }>
  urls: string[]
  observers: FakeResizeObserver[]
}

class FakeResizeObserver {
  readonly targets: unknown[] = []
  disconnected = false
  private readonly handler: (entries: unknown[]) => void

  constructor(handler: (entries: unknown[]) => void) {
    this.handler = handler
  }

  observe(target: unknown): void {
    this.targets.push(target)
  }

  disconnect(): void {
    this.disconnected = true
  }

  emit(width: number, height = 0): void {
    this.handler([{ target: this.targets[0], contentRect: { width, height } }])
  }
}

function install(): Harness {
  const doc = new FakeDocument()
  const stage = doc.createElement("div")
  stage.className = "stage"
  doc.body.appendChild(stage)
  const panel = doc.add("preview-panel", "div")
  panel.hidden = true
  doc.add("preview-panel-body", "div")
  doc.add("preview-panel-name", "span")
  doc.add("preview-back", "button")
  doc.add("preview-reload", "button")
  doc.add("preview-max", "button")
  doc.add("preview-open-tab", "a")
  const replies: Array<{ ok: boolean; status: number; text: string }> = []
  const urls: string[] = []
  const observers: FakeResizeObserver[] = []
  const store = new Map<string, string>()
  const global = globalThis as { document?: unknown; window?: unknown; fetch?: unknown }
  global.document = doc
  global.window = {
    document: doc,
    ...doc.defaultView,
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(String(key), String(value))
      },
      removeItem: (key: string) => {
        store.delete(String(key))
      },
    },
    ResizeObserver: class extends FakeResizeObserver {
      constructor(handler: (entries: unknown[]) => void) {
        super(handler)
        observers.push(this)
      }
    },
  }
  global.fetch = async (url: string) => {
    urls.push(String(url))
    const reply = replies.shift() ?? { ok: false, status: 503, text: "" }
    return {
      ok: reply.ok,
      status: reply.status,
      text: async () => reply.text,
    }
  }
  return {
    doc,
    clock: doc.clock,
    stage,
    panel,
    body: doc.getElementById("preview-panel-body") as FakeEl,
    name: doc.getElementById("preview-panel-name") as FakeEl,
    back: doc.getElementById("preview-back") as FakeEl,
    reload: doc.getElementById("preview-reload") as FakeEl,
    max: doc.getElementById("preview-max") as FakeEl,
    tab: doc.getElementById("preview-open-tab") as FakeEl,
    store,
    replies,
    urls,
    observers,
  }
}

function uninstall(): void {
  closePreview()
  const global = globalThis as { document?: unknown; window?: unknown; fetch?: unknown }
  delete global.document
  delete global.window
  delete global.fetch
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function fenceHost(doc: FakeDocument, paths: string): FakeEl {
  const html = renderMarkdown(`\`\`\`preview\n${paths}\n\`\`\``)
  const source = /data-preview-src="([^"]*)"/.exec(html)?.[1] ?? ""
  const host = doc.createElement("div")
  host.setAttribute("data-preview-src", source)
  const code = doc.createElement("pre")
  host.appendChild(code)
  return host
}

const SOURCE = "<h1>draft</h1>"

test("a local path maps to its basename under /api/v1/preview", () => {
  assert.equal(previewName("/tmp/focus-redesign/demo.html"), "demo.html")
  assert.equal(previewName("demo.html"), "demo.html")
  assert.equal(previewRequest("/tmp/focus-redesign/demo.html"), "/api/v1/preview?path=demo.html")
  assert.equal(previewRequest("/tmp/a b/demo.html"), "/api/v1/preview?path=demo.html")
})

test("a preview fence becomes one card per path and keeps the path in the title", () => {
  const doc = new FakeDocument()
  const host = fenceHost(doc, "/tmp/x/one.html\n/tmp/y/two.html")
  previewPaint(host)
  const cards = host.querySelectorAll(".preview-card")
  assert.equal(cards.length, 2)
  assert.equal(host.getAttribute("data-preview-state"), "ok")
  assert.equal(cards[0]?.getAttribute("data-preview-path"), "/tmp/x/one.html")
  assert.equal(cards[0]?.getAttribute("title"), "/tmp/x/one.html")
  assert.match(String(cards[0]?.innerHTML), /class="preview-file">one\.html</)
  assert.match(String(cards[0]?.innerHTML), /class="preview-open">预览</)
  assert.match(String(cards[0]?.innerHTML), /<svg viewBox="0 0 24 24" width="18" height="18"/)
  assert.equal(host.querySelectorAll("pre").length, 0, "the source block is replaced by the cards")
})

test("painting the same paths twice keeps the same card nodes", () => {
  const doc = new FakeDocument()
  const host = fenceHost(doc, "/tmp/x/one.html")
  previewPaint(host)
  const first = host.querySelector(".preview-card")
  assert.equal(previewPaint(host), null, "an unchanged path list is not repainted")
  assert.equal(host.querySelector(".preview-card"), first)
})

test("clicking a card opens the panel, fetches the basename and mounts a sandboxed frame", async () => {
  const ui = install()
  try {
    ui.replies.push({ ok: true, status: 200, text: SOURCE })
    const host = fenceHost(ui.doc, "/tmp/focus-redesign/demo.html")
    previewPaint(host)
    const card = host.querySelector(".preview-card") as FakeEl
    assert.equal(previewClick({ target: card } as unknown as Event), true)
    assert.equal(ui.panel.hidden, false)
    assert.equal(
      ui.stage.classList.contains("has-preview"),
      true,
      "opening the panel splits the stage into a chat column and a panel column",
    )
    assert.equal(ui.name.textContent, "demo.html")
    await flush()
    assert.deepEqual(ui.urls, ["/api/v1/preview?path=demo.html"])
    const frame = ui.body.querySelector("iframe")
    assert.ok(frame, "the panel renders the fetched document in a frame")
    assert.equal(frame.getAttribute("sandbox"), "allow-scripts")
    assert.match(String(frame.srcdoc), /<h1>draft<\/h1>/)
    assert.match(String(frame.srcdoc), /Content-Security-Policy/)
  } finally {
    uninstall()
  }
})

test("the head's 在新标签页打开 link points at the open preview and forgets it on close", async () => {
  const ui = install()
  try {
    assert.equal(ui.tab.hasAttribute("href"), false, "a closed panel offers no page to open")
    ui.replies.push({ ok: true, status: 200, text: SOURCE })
    await openPreview("/tmp/focus-redesign/demo.html", null)
    assert.equal(ui.tab.getAttribute("href"), "/api/v1/preview?path=demo.html", "the link names the basename the panel loaded")
    ui.replies.push({ ok: true, status: 200, text: "<h1>second</h1>" })
    await openPreview("/tmp/other/graph.html", null)
    assert.equal(ui.tab.getAttribute("href"), "/api/v1/preview?path=graph.html", "a second preview replaces it")
    closePreview()
    assert.equal(ui.tab.hasAttribute("href"), false, "closing drops the link with the file it named")
  } finally {
    uninstall()
  }
})

test("a file whose remembered mode is fullscreen opens the stage collapsed to the panel", async () => {
  const ui = install()
  try {
    ui.store.set("preview.fullscreen.demo.html", "1")
    ui.replies.push({ ok: true, status: 200, text: SOURCE })
    await openPreview("/tmp/focus-redesign/demo.html", null)
    await flush()
    assert.equal(ui.stage.classList.contains("has-preview-max"), true, "the remembered mode is applied on open")
    assert.equal(ui.panel.classList.contains("is-max"), true, "and the sheet itself carries the mode it grows on")
    assert.equal(ui.max.getAttribute("aria-pressed"), "true")
    assert.equal(ui.max.getAttribute("aria-label"), "退出全屏")
  } finally {
    uninstall()
  }
})

test("the fullscreen toggle writes the per-file key and closePreview keeps it", async () => {
  const ui = install()
  try {
    ui.replies.push({ ok: true, status: 200, text: SOURCE })
    await openPreview("/tmp/focus-redesign/demo.html", null)
    await flush()
    assert.equal(ui.stage.classList.contains("has-preview-max"), false, "the panel opens side by side by default")
    assert.equal(ui.max.getAttribute("aria-pressed"), "false")
    ui.max.dispatch("click", {})
    assert.equal(ui.stage.classList.contains("has-preview-max"), true)
    assert.equal(ui.panel.classList.contains("is-max"), true, "the toggle drives the sheet's own class in the same step")
    assert.equal(ui.max.getAttribute("aria-pressed"), "true")
    assert.equal(ui.store.get("preview.fullscreen.demo.html"), "1", "the choice is remembered under the file's basename")
    closePreview()
    assert.equal(ui.stage.classList.contains("has-preview-max"), false, "closing drops the class with the split")
    assert.equal(ui.panel.classList.contains("is-max"), false, "and the sheet drops the mode it was grown to")
    assert.equal(ui.store.get("preview.fullscreen.demo.html"), "1", "and does not clear the remembered mode")
    ui.replies.push({ ok: true, status: 200, text: SOURCE })
    await openPreview("/tmp/other/demo.html", null)
    await flush()
    assert.equal(ui.stage.classList.contains("has-preview-max"), true, "the same basename reopens in the mode it was left in")
    assert.equal(ui.panel.classList.contains("is-max"), true, "the sheet opens straight into the remembered fullscreen")
    ui.max.dispatch("click", {})
    assert.equal(ui.store.has("preview.fullscreen.demo.html"), false, "going back to the split deletes the key")
  } finally {
    uninstall()
  }
})

test("a preview fetch that never answers times out into the retry line", async () => {
  const ui = install()
  try {
    const timers: Array<{ fn: () => void; ms: number }> = []
    const view = ui.doc.defaultView as unknown as Record<string, unknown>
    view.setTimeout = (fn: () => void, ms: number) => {
      timers.push({ fn, ms })
      return timers.length
    }
    view.clearTimeout = () => {}
    let aborted = false
    const global = globalThis as { fetch?: unknown }
    global.fetch = (_url: unknown, init?: { signal?: { addEventListener?: (name: string, fn: () => void) => void } }) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener?.("abort", () => {
          aborted = true
          reject(new Error("aborted"))
        })
      })
    const pending = openPreview("/tmp/x/demo.html", null)
    await flush()
    assert.ok(timers.some((timer) => timer.ms === 20_000), "the preview arms a deadline the way every other read does")
    for (const timer of timers.splice(0)) timer.fn()
    await pending
    assert.equal(aborted, true, "the deadline aborts the stuck read")
    assert.match(ui.body.textContent, /文件加载失败/, "the panel lands on the retry line instead of spinning forever")
  } finally {
    uninstall()
  }
})

test("a failed fetch shows the status line and a retry button, never a blank body", async () => {
  const ui = install()
  try {
    ui.replies.push({ ok: false, status: 404, text: "" })
    await openPreview("/tmp/focus-redesign/demo.html", null)
    await flush()
    assert.equal(ui.panel.hidden, false)
    assert.match(ui.body.textContent, /文件加载失败：404/)
    const retry = ui.body.querySelector(".preview-retry") as FakeEl
    assert.ok(retry, "the failure offers a retry")
    ui.replies.push({ ok: true, status: 200, text: SOURCE })
    retry.dispatch("click", {})
    await flush()
    assert.deepEqual(ui.urls, ["/api/v1/preview?path=demo.html", "/api/v1/preview?path=demo.html"])
    assert.ok(ui.body.querySelector("iframe"))
  } finally {
    uninstall()
  }
})

test("a network failure is reported instead of an empty panel", async () => {
  const ui = install()
  try {
    const global = globalThis as { fetch?: unknown }
    global.fetch = async () => {
      throw new Error("offline")
    }
    await openPreview("/tmp/x/demo.html", null)
    await flush()
    assert.match(ui.body.textContent, /文件加载失败：网络异常/)
  } finally {
    uninstall()
  }
})

test("a wide viewport opens the preview untrapped and a narrow one traps the stage", async () => {
  const ui = install()
  try {
    const view = ui.doc.defaultView as unknown as Record<string, unknown>
    view.innerWidth = 1280
    ui.replies.push({ ok: true, status: 200, text: SOURCE })
    await openPreview("/tmp/x/demo.html", null)
    await flush()
    assert.equal(ui.panel.hidden, false)
    assert.equal(ui.stage.hasAttribute("inert"), false, "at desktop width the chat column stays tabbable beside the panel")
    closePreview()
    assert.equal(ui.stage.hasAttribute("inert"), false)
    view.innerWidth = 800
    ui.replies.push({ ok: true, status: 200, text: SOURCE })
    await openPreview("/tmp/x/demo.html", null)
    await flush()
    assert.equal(ui.stage.hasAttribute("inert"), true, "below the wide breakpoint the sheet traps the page behind it")
    closePreview()
    assert.equal(ui.stage.hasAttribute("inert"), false, "closing the sheet lifts the trap it set")
  } finally {
    uninstall()
  }
})

test("escape closes the panel and returns focus to the card that opened it", async () => {
  const ui = install()
  try {
    ui.replies.push({ ok: true, status: 200, text: SOURCE })
    const host = fenceHost(ui.doc, "/tmp/x/demo.html")
    ui.doc.body.appendChild(host)
    previewPaint(host)
    const card = host.querySelector(".preview-card") as FakeEl
    ui.doc.dispatch("click", { target: card })
    await flush()
    assert.equal(ui.panel.hidden, false)
    ui.doc.dispatch("keydown", { key: "Escape", cancelable: true, preventDefault: () => undefined })
    ui.clock.advance(260)
    assert.equal(ui.panel.hidden, true, "the panel leaves after the slide, not under its own transition")
    assert.equal(
      ui.stage.classList.contains("has-preview"),
      false,
      "closing the panel gives the chat column the whole stage back",
    )
    assert.equal(ui.doc.activeElement, card, "focus goes back to the card")
    assert.equal(card.getAttribute("aria-expanded"), "false")
  } finally {
    uninstall()
  }
})

test("a direct key event only closes an open panel", () => {
  const ui = install()
  try {
    const event = { key: "Escape", cancelable: true, preventDefault: () => undefined }
    assert.equal(previewKeydown(event), false)
    ui.panel.hidden = false
    assert.equal(previewKeydown(event), true)
    ui.clock.advance(260)
    assert.equal(ui.panel.hidden, true)
    assert.equal(previewKeydown({ key: "a" }), false)
  } finally {
    uninstall()
  }
})

test("the back button closes the panel and a second card replaces the content", async () => {
  const ui = install()
  try {
    ui.replies.push({ ok: true, status: 200, text: SOURCE })
    await openPreview("/tmp/x/one.html", null)
    await flush()
    const first = ui.body.querySelectorAll("iframe")
    assert.equal(first.length, 1, "the first file is mounted before the second card is loaded")
    assert.ok(String(first[0]?.srcdoc).includes(SOURCE), "the frame carries the first file's markup")
    ui.replies.push({ ok: true, status: 200, text: "<h1>two</h1>" })
    await openPreview("/tmp/y/two.html", null)
    await flush()
    assert.equal(ui.name.textContent, "two.html")
    assert.equal(ui.body.querySelectorAll("iframe").length, 1, "one preview at a time")
    ui.back.dispatch("click", {})
    ui.clock.advance(260)
    assert.equal(ui.panel.hidden, true)
    assert.equal(ui.body.querySelectorAll("iframe").length, 0)
    assert.equal(closePreview(), null)
  } finally {
    uninstall()
  }
})

test("the same card opens the panel again after it was closed", async () => {
  const ui = install()
  try {
    ui.replies.push({ ok: true, status: 200, text: SOURCE })
    const host = fenceHost(ui.doc, "/tmp/x/demo.html")
    ui.doc.body.appendChild(host)
    previewPaint(host)
    const card = host.querySelector(".preview-card") as FakeEl
    ui.doc.dispatch("click", { target: card })
    await flush()
    ui.clock.advance(16)
    assert.equal(ui.panel.classList.contains("is-open"), true, "the first click slides the panel in")
    ui.back.dispatch("click", {})
    ui.clock.advance(260)
    assert.equal(ui.panel.hidden, true, "the back chevron leaves the panel closed")
    assert.equal(ui.clock.pending(), 0, "nothing is still counting against the closed panel")
    ui.replies.push({ ok: true, status: 200, text: SOURCE })
    ui.doc.dispatch("click", { target: card })
    ui.clock.advance(16)
    assert.equal(ui.panel.hidden, false, "the second click on the same card reveals it again")
    assert.equal(ui.panel.classList.contains("is-open"), true, "and it is the open state that the slide reads")
    assert.equal(ui.stage.classList.contains("has-preview"), true, "the stage splits again")
    ui.clock.advance(600)
    assert.equal(ui.panel.hidden, false, "a timer left over from the first close never hides it again")
    assert.equal(ui.panel.classList.contains("is-open"), true)
    await flush()
    assert.ok(ui.body.querySelector("iframe"), "the reopened panel mounts the file it names")
    assert.deepEqual(ui.urls, ["/api/v1/preview?path=demo.html", "/api/v1/preview?path=demo.html"])
  } finally {
    uninstall()
  }
})

test("the trap follows every open and close, so the chat column can open the card again", async () => {
  const ui = install()
  try {
    const view = ui.doc.defaultView as unknown as Record<string, unknown>
    view.innerWidth = 800
    ui.replies.push({ ok: true, status: 200, text: SOURCE })
    const host = fenceHost(ui.doc, "/tmp/x/demo.html")
    ui.doc.body.appendChild(host)
    previewPaint(host)
    const card = host.querySelector(".preview-card") as FakeEl
    ui.doc.dispatch("click", { target: card })
    await flush()
    assert.equal(ui.stage.hasAttribute("inert"), true, "the sheet traps the chat column under it")
    ui.back.dispatch("click", {})
    assert.equal(ui.stage.hasAttribute("inert"), false, "closing lifts the trap it set")
    ui.clock.advance(260)
    ui.replies.push({ ok: true, status: 200, text: SOURCE })
    ui.doc.dispatch("click", { target: card })
    ui.clock.advance(16)
    assert.equal(ui.panel.hidden, false, "the card in the untrapped column opens it again")
    assert.equal(ui.stage.hasAttribute("inert"), true, "and the trap is set again for the second open")
  } finally {
    uninstall()
  }
})

test("escape ends the preview exactly the way the back chevron does, so the same card opens it again", async () => {
  const ui = install()
  try {
    ui.replies.push({ ok: true, status: 200, text: SOURCE })
    const host = fenceHost(ui.doc, "/tmp/x/demo.html")
    ui.doc.body.appendChild(host)
    previewPaint(host)
    const card = host.querySelector(".preview-card") as FakeEl
    ui.doc.dispatch("click", { target: card })
    await flush()
    ui.doc.dispatch("keydown", { key: "Escape", cancelable: true, preventDefault: () => undefined })
    ui.clock.advance(260)
    assert.equal(ui.panel.hidden, true)
    assert.equal(ui.panel.getAttribute("aria-hidden"), "true")
    assert.equal(card.getAttribute("aria-expanded"), "false", "escape drops the card's mark like the chevron does")
    assert.equal(ui.stage.classList.contains("has-preview"), false)
    assert.equal(ui.clock.pending(), 0, "escape leaves no timer behind")
    ui.reload.dispatch("click", {})
    await flush()
    assert.deepEqual(ui.urls, ["/api/v1/preview?path=demo.html"], "a closed panel keeps no file to reload")
    ui.replies.push({ ok: true, status: 200, text: SOURCE })
    ui.doc.dispatch("click", { target: card })
    ui.clock.advance(16)
    assert.equal(ui.panel.hidden, false, "the same card opens the panel again after escape")
    assert.equal(ui.panel.classList.contains("is-open"), true)
    assert.equal(card.getAttribute("aria-expanded"), "true")
  } finally {
    uninstall()
  }
})

test("clicking the card while the panel slides out keeps it open", async () => {
  const ui = install()
  try {
    ui.replies.push({ ok: true, status: 200, text: SOURCE })
    const host = fenceHost(ui.doc, "/tmp/x/demo.html")
    ui.doc.body.appendChild(host)
    previewPaint(host)
    const card = host.querySelector(".preview-card") as FakeEl
    ui.doc.dispatch("click", { target: card })
    await flush()
    ui.back.dispatch("click", {})
    ui.clock.advance(100)
    assert.equal(ui.panel.hidden, false, "the panel is still on its way out")
    ui.replies.push({ ok: true, status: 200, text: SOURCE })
    ui.doc.dispatch("click", { target: card })
    ui.clock.advance(600)
    assert.equal(ui.panel.hidden, false, "the stale exit timer never hides the panel that was reopened")
    assert.equal(ui.panel.classList.contains("is-open"), true)
  } finally {
    uninstall()
  }
})

test("a painted host whose cards were dropped is painted again", () => {
  const doc = new FakeDocument()
  const host = fenceHost(doc, "/tmp/x/one.html")
  previewPaint(host)
  assert.ok(host.querySelector(".preview-card"), "the first paint builds the card")
  host.replaceChildren()
  const painted = previewPaint(host)
  assert.ok(painted, "a fence whose cards are gone is repainted instead of cached away")
  assert.equal(host.querySelectorAll(".preview-card").length, 1)
})

test("a file over the preview ceiling reports it with a retry and mounts no frame", async () => {
  const ui = install()
  try {
    ui.replies.push({ ok: true, status: 200, text: "a".repeat(PREVIEW_FILE_LIMIT + 1) })
    await openPreview("/tmp/x/huge.html", null)
    await flush()
    assert.equal(ui.body.querySelectorAll("iframe").length, 0, "an oversized file is never mounted")
    const status = ui.body.querySelector(".preview-status")
    assert.ok(status, "the panel says why instead of staying blank")
    assert.match(String(status.textContent), /1MB/, "the line names the real ceiling in the unit a reader uses")
    assert.match(
      String(status.textContent),
      new RegExp(String(PREVIEW_FILE_LIMIT)),
      "and repeats the exact number the guard compares",
    )
    assert.equal(String(status.textContent).includes("字节"), true, "the ceiling is stated in bytes")
    assert.equal(String(status.textContent).includes("字符"), false, "not in characters")
    assert.equal(String(status.textContent).includes("右栏放不下"), false, "the width of the column is not the reason")
    assert.ok(ui.body.querySelector(".preview-retry"), "the oversized file offers a retry")
  } finally {
    uninstall()
  }
})

test("a 413 from the preview route shows the ceiling line without a retry", async () => {
  const ui = install()
  try {
    ui.replies.push({ ok: false, status: 413, text: "" })
    await openPreview("/tmp/x/big.html", null)
    await flush()
    assert.equal(ui.body.querySelectorAll("iframe").length, 0, "a refused file mounts nothing")
    assert.match(ui.body.textContent, /文件超过 1MB/, "413 lands on the ceiling line")
    assert.equal(ui.body.textContent.includes("字节"), true, "the line speaks bytes")
    assert.equal(ui.body.textContent.includes("文件加载失败：413"), false, "it is not a generic failure")
    assert.equal(ui.body.querySelector(".preview-retry"), null, "retrying the same file cannot succeed")
  } finally {
    uninstall()
  }
})

test("a long report keeps its measured height past the embedded 12000px cap", async () => {
  const ui = install()
  try {
    assert.match(read("src/web/public/preview.js"), /const PREVIEW_HEIGHT_LIMIT = 100000/)
    const frame = await mounted(ui, "/tmp/x/report.html")
    const host = ui.body.querySelector(".preview-doc") as FakeEl
    const token = String(host.getAttribute("data-html-token") ?? "")
    ui.doc.dispatch("message", {
      data: { type: "ctrl-html-height", token, width: 800, height: 23460 },
      source: frame.contentWindow,
    })
    assert.equal(frame.style.height, "23460px", "the panel gives a long report its full height")
    assert.notEqual(frame.style.height, "12000px", "the embedded block cap no longer clips it")
  } finally {
    uninstall()
  }
})

test("refresh bumps the request seq so a stale response never replaces the newer one", async () => {
  const ui = install()
  try {
    const resolvers: Array<(value: unknown) => void> = []
    const global = globalThis as { fetch?: unknown }
    global.fetch = (url: unknown) => {
      ui.urls.push(String(url))
      return new Promise((resolve) => {
        resolvers.push(resolve)
      })
    }
    const opened = openPreview("/tmp/x/demo.html", null)
    await flush()
    assert.equal(resolvers.length, 1, "the opening request is in flight")
    ui.reload.dispatch("click", {})
    assert.equal(resolvers.length, 2, "refresh starts a second request")
    resolvers[1]({ ok: true, status: 200, text: async () => "<h1>newer</h1>" })
    await flush()
    resolvers[0]({ ok: true, status: 200, text: async () => "<h1>older</h1>" })
    await opened
    await flush()
    const frames = ui.body.querySelectorAll("iframe")
    assert.equal(frames.length, 1, "one frame stays mounted")
    assert.match(String(frames[0]?.srcdoc), /<h1>newer<\/h1>/, "the refresh response wins")
    assert.equal(String(frames[0]?.srcdoc).includes("<h1>older</h1>"), false, "the stale response is dropped")
  } finally {
    uninstall()
  }
})

test("an automatic preview open yields to another open overlay", async () => {
  const ui = install()
  try {
    const surface = ui.doc.add("dummy-surface", "div")
    surface.hidden = true
    const dummy = createOverlay({ doc: ui.doc, surface: () => surface })
    dummy.open()
    try {
      ui.replies.push({ ok: true, status: 200, text: SOURCE })
      assert.equal(await openPreview("/tmp/x/demo.html", null), null, "preview.show yields while a drawer is open")
      assert.equal(ui.panel.hidden, true, "the hidden panel stays hidden")
      assert.deepEqual(ui.urls, [], "no document is fetched while yielding")
      dummy.close()
      ui.replies.push({ ok: true, status: 200, text: SOURCE })
      const frame = await openPreview("/tmp/x/demo.html", null)
      assert.ok(frame, "closing the other overlay lets the automatic open through")
      assert.equal(ui.panel.hidden, false)
      ui.replies.push({ ok: true, status: 200, text: SOURCE })
      assert.ok(await openPreview("/tmp/x/other.html", null), "an already-open preview is not blocked by its own overlay")
    } finally {
      if (dummy.isOpen()) dummy.close()
    }
  } finally {
    uninstall()
  }
})

test("the preview panel is focusable so the overlay can move focus into the dialog", () => {
  const html = read("src/web/public/index.html")
  assert.match(
    html,
    /<div class="preview-panel sheet" id="preview-panel" tabindex="-1" role="dialog"/,
    "the dialog surface carries tabindex=-1 so surface.focus() can enter it",
  )
})

test("a file exactly at the preview ceiling still mounts one frame", async () => {
  const ui = install()
  try {
    ui.replies.push({ ok: true, status: 200, text: "a".repeat(PREVIEW_FILE_LIMIT) })
    await openPreview("/tmp/x/edge.html", null)
    await flush()
    assert.equal(ui.body.querySelectorAll("iframe").length, 1, "the limit is inclusive, as in the preview route")
    assert.equal(ui.body.querySelector(".preview-retry"), null)
  } finally {
    uninstall()
  }
})

test("a 300KB draft mounts, even though the same payload refuses as an embedded block", async () => {
  const ui = install()
  try {
    ui.replies.push({ ok: true, status: 200, text: "a".repeat(300 * 1024) })
    await openPreview("/tmp/x/draft.html", null)
    await flush()
    assert.equal(ui.body.querySelectorAll("iframe").length, 1, "the embedded 64KB ceiling does not reach this path")
    assert.equal(ui.body.querySelector(".preview-retry"), null)
  } finally {
    uninstall()
  }
})

test("the panel is the stage's second column and the chat column keeps its 360px floor", () => {
  const css = read("src/web/public/preview.css")
  const design = read("DESIGN.md")
  assert.match(
    css,
    /\.stage\.has-preview \{\n {2}grid-template-columns: minmax\(0, 1fr\) min\(560px, 100vw - var\(--rail\) - 360px\);\n/,
    "the open stage is two columns, and the panel column never takes the chat column's 360px",
  )
  assert.match(
    css,
    /\.preview-panel \{\n {2}grid-column: 2;\n {2}grid-row: 1 \/ -1;\n/,
    "the panel is placed in the second column across every stage row, so it sits beside the chat instead of over it",
  )
  assert.equal(
    /^ {2}position: fixed;/m.test(css.slice(css.indexOf(".preview-panel {"), css.indexOf(".preview-panel.is-open"))),
    false,
    "the panel only leaves the flow when the stage cannot hold both columns",
  )
  assert.equal(
    design.includes("min(560px, 100vw - 240px)"),
    false,
    "DESIGN §11 no longer states the overlay width the sheet stopped using",
  )
  assert.equal(
    design.includes("min(560px, 100vw - var(--rail) - 360px)"),
    true,
    "DESIGN §11 states the column width the sheet is written with",
  )
  assert.equal(css.includes("min(920px"), false, "a wide viewport gets no wider panel than the baseline")
  assert.equal(css.includes("min-width: 1100px"), false, "and no wide break relaxes the width again")
  assert.equal(
    css.includes("@media (max-width: 620px)"),
    false,
    "the sheet already spans the viewport, so the phone needs no second width override",
  )
  assert.match(
    css.slice(css.indexOf("@media (max-width: 919px) {")),
    /\.preview-panel \{\n {4}position: fixed;\n {4}top: auto;\n {4}right: 0;\n {4}bottom: 0;\n {4}left: 0;\n {4}width: 100%;/,
    "on a phone the panel is a bottom sheet pinned to both side edges of the viewport",
  )
  assert.match(
    css,
    /\.preview-panel-body \.html-frame \{[^}]*height: var\(--space-8\);/,
    "the opening row survives, so a wide rule did not eat the frame's placeholder height",
  )
  assert.equal(css.includes("--preview"), false, "the panel width is not smuggled into a new custom property")
})

test("the panel lays a wider document out at its own width and scrolls it, never shrinks it", async () => {
  const ui = install()
  try {
    const frame = await mounted(ui, "/tmp/x/demo.html")
    const host = ui.body.querySelector(".preview-doc") as FakeEl
    assert.equal(host.getAttribute("data-html-fit"), "true", "the panel is the one consumer that asks for the fit")
    const box = host.querySelector(".html-embed") as FakeEl
    box.clientWidth = 920
    const token = String(host.getAttribute("data-html-token") ?? "")
    const report = (width: number): void => {
      ui.doc.dispatch("message", {
        data: { type: "ctrl-html-height", token, width, height: 720 },
        source: frame.contentWindow,
      })
    }
    report(1280)
    assert.equal(frame.style.width, "1280px", "the deck is laid out at the width it was drawn for")
    assert.equal(frame.style.transform ?? "", "", "and the reader's text keeps the size it was written at")
    assert.equal(box.style.height ?? "", "", "the wrapper takes the frame's own height, so no band is left under it")
    const observer = ui.observers[ui.observers.length - 1]
    assert.ok(observer)
    observer.emit(920)
    box.clientWidth = 1200
    observer.emit(1200)
    assert.equal(frame.style.width, "", "a new panel width is measured again before it decides")
    report(1280)
    assert.equal(frame.style.width, "1280px", "a panel still narrower than the deck keeps it at its own width")
    box.clientWidth = 1400
    observer.emit(1400)
    report(1280)
    assert.equal(frame.style.width, "", "a panel wider than the deck takes the frame back to the column")
  } finally {
    uninstall()
  }
})

async function mounted(ui: Harness, file: string): Promise<FakeEl> {
  ui.replies.push({ ok: true, status: 200, text: SOURCE })
  const frame = (await openPreview(file, null)) as FakeEl
  await flush()
  return frame
}

test("a width change in the panel asks the mounted frame to report again with its own token", async () => {
  const ui = install()
  try {
    const frame = await mounted(ui, "/tmp/x/demo.html")
    const host = ui.body.querySelector(".preview-doc") as FakeEl
    const observer = ui.observers[ui.observers.length - 1]
    assert.ok(observer, "the panel watches its own width once a file is mounted")
    assert.equal(observer?.targets[0], ui.body, "it watches the panel body")
    observer.emit(920)
    assert.deepEqual(frame.contentWindow.posted, [], "the first measurement is only the baseline")
    observer.emit(950)
    assert.deepEqual(frame.contentWindow.posted, [], "a change inside the 40px step is not a reflow")
    observer.emit(1000)
    const token = String(host.getAttribute("data-html-token") ?? "")
    assert.notEqual(token, "", "the mounted frame publishes its token on the host")
    assert.deepEqual(frame.contentWindow.posted, [{ type: "ctrl-preview-reflow", token }])
  } finally {
    uninstall()
  }
})

test("a height change in the panel asks the mounted frame to measure again", async () => {
  const ui = install()
  try {
    const frame = await mounted(ui, "/tmp/x/demo.html")
    const host = ui.body.querySelector(".preview-doc") as FakeEl
    const observer = ui.observers[ui.observers.length - 1]
    assert.ok(observer, "the panel watches its own height once a file is mounted")
    observer.emit(920, 700)
    assert.deepEqual(frame.contentWindow.posted, [], "the first measurement is only the baseline")
    observer.emit(920, 730)
    assert.deepEqual(frame.contentWindow.posted, [], "a change inside the 40px step is not a reflow")
    observer.emit(920, 800)
    const token = String(host.getAttribute("data-html-token") ?? "")
    assert.deepEqual(
      frame.contentWindow.posted,
      [{ type: "ctrl-preview-reflow", token }],
      "a body that grew asks the frame to measure again, so the fit follows the height",
    )
  } finally {
    uninstall()
  }
})

test("a host that lost its token is not asked to reflow", async () => {
  const ui = install()
  try {
    const frame = await mounted(ui, "/tmp/x/demo.html")
    const host = ui.body.querySelector(".preview-doc") as FakeEl
    const observer = ui.observers[ui.observers.length - 1]
    observer.emit(920)
    host.removeAttribute("data-html-token")
    observer.emit(1000)
    assert.deepEqual(frame.contentWindow.posted, [], "a reflow under no token is never sent")
  } finally {
    uninstall()
  }
})

test("closing the panel stops watching its width", async () => {
  const ui = install()
  try {
    await mounted(ui, "/tmp/x/demo.html")
    const observer = ui.observers[ui.observers.length - 1]
    assert.ok(observer)
    closePreview()
    assert.equal(observer?.disconnected, true, "a closed panel disconnects its observer")
  } finally {
    uninstall()
  }
})

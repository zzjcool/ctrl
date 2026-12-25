import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { closePreview, openPreview } from "../../src/web/public/preview.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function read(file: string): string {
  return readFileSync(path.join(repoRoot, file), "utf8")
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
    const want = force === undefined ? !this.names.has(name) : force
    if (want) this.names.add(name)
    else this.names.delete(name)
    return want
  }
}

class FakeEl {
  readonly tagName: string
  readonly attributes = new Map<string, string>()
  readonly kids: FakeEl[] = []
  readonly classList = new FakeClassList()
  readonly listeners = new Map<string, Array<(event: unknown) => void>>()
  ownerDocument: FakeDocument | null = null
  parent: FakeEl | null = null
  className = ""
  hidden = false
  clientWidth = 0
  innerHTML = ""
  private text = ""

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  get textContent(): string {
    return `${this.text}${this.kids.map((kid) => kid.textContent).join("")}`
  }

  set textContent(value: string) {
    this.kids.length = 0
    this.text = String(value ?? "")
  }

  get id(): string {
    return this.attributes.get("id") ?? ""
  }

  set id(value: string) {
    this.attributes.set("id", value)
  }

  appendChild(child: FakeEl): FakeEl {
    child.ownerDocument = this.ownerDocument
    child.parent = this
    this.kids.push(child)
    return child
  }

  replaceChildren(...nodes: FakeEl[]): void {
    this.kids.length = 0
    for (const node of nodes) this.appendChild(node)
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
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

  addEventListener(name: string, handler: (event: unknown) => void): void {
    const list = this.listeners.get(name) ?? []
    list.push(handler)
    this.listeners.set(name, list)
  }

  dispatch(name: string, event: Record<string, unknown>): void {
    for (const handler of this.listeners.get(name) ?? []) handler(event)
  }

  focus(): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this
  }

  contains(node: FakeEl | null): boolean {
    return node === this || this.kids.includes(node as FakeEl)
  }

  matches(selector: string): boolean {
    if (selector.startsWith(".")) return this.className.split(/\s+/).includes(selector.slice(1))
    if (selector.startsWith("#")) return this.id === selector.slice(1)
    return this.tagName.toLowerCase() === selector.toLowerCase()
  }

  querySelectorAll(selector: string): FakeEl[] {
    const found: FakeEl[] = []
    const walk = (node: FakeEl): void => {
      for (const kid of node.kids) {
        if (kid.matches(selector)) found.push(kid)
        walk(kid)
      }
    }
    walk(this)
    return found
  }

  querySelector(selector: string): FakeEl | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

class FakeDocument {
  readonly elements = new Map<string, FakeEl>()
  readonly body = new FakeEl("body")
  readonly defaultView: Record<string, unknown>
  activeElement: FakeEl | null = null
  private timerId = 0
  private readonly timers = new Map<number, { fn: () => void; due: number }>()
  private at = 0

  constructor() {
    this.defaultView = {
      innerWidth: 1280,
      innerHeight: 900,
      document: this,
      setTimeout: (fn: () => void, ms = 0): number => {
        this.timerId += 1
        this.timers.set(this.timerId, { fn, due: this.at + Math.max(0, Number(ms) || 0) })
        return this.timerId
      },
      clearTimeout: (id: number): void => {
        this.timers.delete(id)
      },
      requestAnimationFrame: (fn: () => void): number => {
        return this.defaultView.setTimeout as (callback: () => void, ms?: number) => number
          ? (this.defaultView.setTimeout as (callback: () => void, ms?: number) => number)(fn, 16)
          : 0
      },
    }
    this.body.ownerDocument = this
  }

  createElement(tag: string): FakeEl {
    const element = new FakeEl(tag)
    element.ownerDocument = this
    return element
  }

  add(id: string, tag: string): FakeEl {
    const element = this.createElement(tag)
    element.id = id
    this.elements.set(id, element)
    this.body.appendChild(element)
    return element
  }

  getElementById(id: string): FakeEl | null {
    return this.elements.get(id) ?? null
  }

  addEventListener(): void {}

  removeEventListener(): void {}

  querySelector(selector: string): FakeEl | null {
    return this.body.querySelector(selector)
  }

  advance(ms: number): void {
    const until = this.at + ms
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
}

function install(): { doc: FakeDocument; stage: FakeEl; page: FakeEl; panel: FakeEl; body: FakeEl; name: FakeEl; back: FakeEl } {
  const doc = new FakeDocument()
  const page = doc.createElement("div")
  page.className = "page"
  const stage = doc.createElement("div")
  stage.className = "stage"
  page.appendChild(stage)
  doc.body.appendChild(page)
  const panel = doc.add("preview-panel", "div")
  panel.hidden = true
  const body = doc.add("preview-panel-body", "div")
  const name = doc.add("preview-panel-name", "span")
  const back = doc.add("preview-back", "button")
  doc.add("preview-reload", "button")
  doc.add("preview-max", "button")
  doc.add("preview-open-tab", "a")
  const global = globalThis as { document?: unknown; window?: unknown; fetch?: unknown }
  global.document = doc
  global.window = doc.defaultView
  global.fetch = () => new Promise(() => undefined)
  return { doc, stage, page, panel, body, name, back }
}

function uninstall(): void {
  closePreview()
  const global = globalThis as { document?: unknown; window?: unknown; fetch?: unknown }
  delete global.document
  delete global.window
  delete global.fetch
}

test("opening shows the panel frame and its loading line on the first tick, before the bytes arrive", () => {
  const ui = install()
  try {
    openPreview("/tmp/x/demo.html", null)
    assert.equal(ui.panel.hidden, false, "the panel is revealed synchronously")
    assert.equal(ui.panel.classList.contains("is-open"), true, "it is already in place on the first paint")
    assert.equal(ui.panel.getAttribute("aria-hidden"), "false")
    assert.equal(ui.stage.classList.contains("has-preview"), true, "the stage splits in the same tick")
    assert.equal(ui.page.classList.contains("has-preview"), true, "the page split lands with it")
    assert.equal(ui.name.textContent, "demo.html")
    assert.match(String(ui.body.querySelector(".preview-status")?.textContent ?? ""), /加载中/, "the loading line paints before the fetch resolves")
    assert.equal(ui.body.querySelectorAll("iframe").length, 0, "no frame exists while the request is in flight")
  } finally {
    uninstall()
  }
})

test("the phone sheet measures its closed self before the open class starts the slide", () => {
  const ui = install()
  try {
    ui.doc.defaultView.innerWidth = 390
    const reads: boolean[] = []
    Object.defineProperty(ui.panel, "offsetWidth", {
      configurable: true,
      get(): number {
        reads.push(ui.panel.classList.contains("is-open"))
        return 0
      },
    })
    openPreview("/tmp/x/demo.html", null)
    assert.deepEqual(reads, [false], "the phone sheet reads layout after hidden clears and before is-open lands")
    assert.equal(ui.panel.hidden, false)
    assert.equal(ui.panel.classList.contains("is-open"), true)
  } finally {
    uninstall()
  }
})

test("closing keeps the split through the slide and merges only when the panel hides", () => {
  const ui = install()
  try {
    openPreview("/tmp/x/demo.html", null)
    ui.back.dispatch("click", {})
    ui.doc.advance(100)
    assert.equal(ui.panel.hidden, false, "the panel is still sliding out")
    assert.equal(ui.panel.classList.contains("is-open"), false, "the slide started")
    assert.equal(ui.stage.classList.contains("has-preview"), true, "the chat column keeps its width during the slide")
    ui.doc.advance(160)
    assert.equal(ui.panel.hidden, true)
    assert.equal(ui.stage.classList.contains("has-preview"), false, "the split merges when the panel is gone")
    assert.equal(ui.page.classList.contains("has-preview"), false)
  } finally {
    uninstall()
  }
})

test("the split snaps its columns and clips the sliding panel", () => {
  const css = read("src/web/public/preview.css")
  assert.equal(
    /\.page\.has-preview \{\n {2}transition: none;\n\}/.test(css),
    false,
    "the page keeps the grid-track transition while the preview opens and closes",
  )
  assert.match(css, /\.page\.has-preview \.stage \{\n {2}overflow-x: clip;\n\}/, "the panel slide is clipped inside the stage instead of widening the document")
  assert.match(
    css,
    /@media \(min-width: 920px\) \{\n {2}\.stage\.has-preview \{[\s\S]*?\.stage \{\n {4}grid-template-columns: minmax\(0, 1fr\) 0;\n {2}\}/,
    "the closed stage keeps a zero second track so the open split lands from one template to the next",
  )
  assert.equal(/transition:[^;]*grid-template-columns/.test(css), false, "the stage never animates its grid columns")
  assert.match(css, /body\.is-splitting \.page,\nbody\.is-splitting \.stage \{\n {2}transition: none;\n\}/, "dragging a splitter drops the page grid transition")
})

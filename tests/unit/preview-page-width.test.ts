import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { htmlFit, htmlMount } from "../../src/web/public/html.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const SOURCE = "<h1>demo</h1>"
const HEIGHT_MESSAGE = "ctrl-html-height"

function read(file: string): string {
  return readFileSync(path.join(repoRoot, file), "utf8")
}

class FakeWindow {
  listener: ((event: unknown) => void) | null = null

  addEventListener(_name: string, handler: (event: unknown) => void): void {
    this.listener = handler
  }

  deliver(event: unknown): void {
    if (this.listener) this.listener(event)
  }
}

class FakeElement {
  readonly tagName: string
  readonly attributes = new Map<string, string>()
  readonly children: FakeElement[] = []
  readonly style: Record<string, string> = {}
  readonly contentWindow = {}
  className = ""
  clientWidth = 0
  parent: FakeElement | null = null
  ownerDocument: FakeDocument | null = null
  isConnected = true
  srcdoc = ""

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  get parentElement(): FakeElement | null {
    return this.parent
  }

  get classList(): string[] {
    return this.className.split(/\s+/).filter((part) => part !== "")
  }

  appendChild(node: FakeElement): FakeElement {
    node.parent = this
    node.ownerDocument = this.ownerDocument
    this.children.push(node)
    return node
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
    if (name === "class") this.className = String(value)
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

  querySelectorAll(selector: string): FakeElement[] {
    const found: FakeElement[] = []
    const walk = (node: FakeElement): void => {
      for (const child of node.children) {
        if (matches(child, selector)) found.push(child)
        walk(child)
      }
    }
    walk(this)
    return found
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function matches(node: FakeElement, selector: string): boolean {
  if (selector.startsWith(".")) return node.classList.includes(selector.slice(1))
  if (selector.startsWith("[")) return node.hasAttribute(selector.slice(1, -1))
  return node.tagName.toLowerCase() === selector.toLowerCase()
}

class FakeDocument {
  createElement(tag: string): FakeElement {
    const node = new FakeElement(tag)
    node.ownerDocument = this
    return node
  }
}

interface Mounted {
  host: FakeElement
  frame: FakeElement
  box: FakeElement
}

function withWindow(body: (win: FakeWindow) => void): void {
  const win = new FakeWindow()
  const had = Object.hasOwn(globalThis, "window")
  const previous = (globalThis as { window?: unknown }).window
  ;(globalThis as { window?: unknown }).window = win
  try {
    body(win)
  } finally {
    if (had) (globalThis as { window?: unknown }).window = previous
    else delete (globalThis as { window?: unknown }).window
  }
}

function mount(win: FakeWindow, room: number, design: number, height: number): Mounted {
  const doc = new FakeDocument()
  const host = doc.createElement("div")
  const frame = htmlMount(host, SOURCE, true) as unknown as FakeElement
  const box = host.querySelector(".html-embed") as FakeElement
  box.clientWidth = room
  report(win, host, frame, design, height)
  return { host, frame, box }
}

function report(win: FakeWindow, host: FakeElement, frame: FakeElement, design: number, height: number): void {
  const token = String(host.getAttribute("data-html-token") ?? "")
  win.deliver({ data: { type: HEIGHT_MESSAGE, token, width: design, height }, source: frame.contentWindow })
}

test("a document drawn wider than the panel is laid out at its own width and read by scrolling", () => {
  withWindow((win) => {
    const page = mount(win, 390, 1440, 900)
    assert.equal(page.host.getAttribute("data-html-fit"), "true", "the panel is the consumer that asks for the fit")
    assert.equal(page.frame.style.width, "1440px", "the page is laid out at the width it was drawn for")
    assert.equal(page.frame.style.transform ?? "", "", "the page is never shrunk to sit inside the panel")
    assert.equal(page.frame.style.position ?? "", "", "and it keeps its place in the panel's own flow")
    assert.equal(page.box.style.height ?? "", "", "the wrapper takes the frame's own height, not a scaled one")
    assert.match(
      read("src/web/public/preview.css"),
      /\.preview-panel-body \.html-embed \{\n {2}position: relative;\n {2}overflow: auto;\n\}/,
      "the wrapper is the scroller, so a wide page is panned under the panel instead of reaching the page",
    )
  })
})

test("a document that fits the panel is laid out at the column's own width", () => {
  withWindow((win) => {
    const page = mount(win, 560, 560, 600)
    assert.equal(page.frame.style.width, "", "it is laid out at the column's own width")
    assert.equal(page.frame.style.transform ?? "", "", "and never magnified or shrunk")
    assert.equal(page.box.style.height ?? "", "")
    assert.equal(page.frame.style.height, "600px", "its own height still reaches the frame")
  })
})

test("a frame already drawn wide is not widened again by the width it reports at that width", () => {
  withWindow((win) => {
    const page = mount(win, 390, 1440, 900)
    report(win, page.host, page.frame, 4096, 900)
    assert.equal(page.frame.style.width, "1440px", "the width travels with the document, not with its own layout")
  })
})

test("a panel that grows past the drawn width takes the frame back to the column", () => {
  withWindow((win) => {
    const page = mount(win, 390, 1440, 900)
    page.box.clientWidth = 1600
    assert.equal(htmlFit(page.host), true)
    assert.equal(page.frame.style.width, "", "the page fits again, so it fills the column")
    report(win, page.host, page.frame, 1400, 900)
    assert.equal(page.frame.style.width, "", "the width it reports at the panel's new width is the one that counts")
  })
})

test("a panel that shuts back to its column re-measures instead of keeping the drawing it had", () => {
  withWindow((win) => {
    const page = mount(win, 1009, 1032, 4681)
    assert.equal(page.frame.style.width, "1032px", "the drawing needs 23px more than the panel has")
    page.box.clientWidth = 549
    assert.equal(htmlFit(page.host), true)
    assert.equal(page.frame.style.width, "", "it is laid out at the narrower column again")
    report(win, page.host, page.frame, 549, 4681)
    assert.equal(page.frame.style.width, "", "and the page reflows itself into 549px")
  })
})

test("an embedded page in a message never asks for the fit", () => {
  withWindow((win) => {
    const doc = new FakeDocument()
    const host = doc.createElement("div")
    const frame = htmlMount(host, SOURCE) as unknown as FakeElement
    assert.equal(host.getAttribute("data-html-fit"), null)
    const box = host.querySelector(".html-embed") as FakeElement
    box.clientWidth = 390
    report(win, host, frame, 1440, 900)
    assert.equal(frame.style.width ?? "", "", "a message's own column is the width it is read at")
    assert.equal(htmlFit(host), false, "and the fit pass leaves it alone")
  })
})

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
  clientHeight = 0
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
  body: FakeElement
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

function mount(win: FakeWindow, room: number, view: number, design: number, height: number): Mounted {
  const doc = new FakeDocument()
  const body = doc.createElement("div")
  body.clientHeight = view
  const host = doc.createElement("div")
  body.appendChild(host)
  const frame = htmlMount(host, SOURCE, true) as unknown as FakeElement
  const box = host.querySelector(".html-embed") as FakeElement
  box.clientWidth = room
  const token = String(host.getAttribute("data-html-token") ?? "")
  win.deliver({ data: { type: HEIGHT_MESSAGE, token, width: design, height }, source: frame.contentWindow })
  return { host, frame, box, body }
}

function scaleOf(frame: FakeElement): number {
  const found = /^scale\(([^)]+)\)$/.exec(String(frame.style.transform ?? ""))
  assert.ok(found, `the frame carries a scale, not ${String(frame.style.transform)}`)
  return Number(found[1])
}

test("a document wider than the panel takes its height factor when that factor is the larger one", () => {
  withWindow((win) => {
    const fit = mount(win, 560, 700, 1440, 900)
    assert.equal(fit.host.getAttribute("data-html-fit"), "true", "the panel is the consumer that asks for the fit")
    assert.equal(fit.frame.style.width, "1440px", "the deck is still laid out at the width it was drawn for")
    const scale = scaleOf(fit.frame)
    assert.ok(Math.abs(scale - 700 / 900) < 1e-9, `the height factor fills the panel, got ${scale}`)
    assert.ok(scale > 560 / 1440, "the width factor alone would have shrunk it to 39%")
    assert.equal(fit.box.style.height, "700px", "the wrapper is exactly the body's height, so no band is left under it")
  })
})

test("a document taller than the panel keeps the width factor and leaves the body its scroll", () => {
  withWindow((win) => {
    const fit = mount(win, 560, 700, 1440, 3000)
    const scale = scaleOf(fit.frame)
    assert.ok(Math.abs(scale - 560 / 1440) < 1e-9, `the width factor still governs, got ${scale}`)
    assert.ok(scale > 700 / 3000, "the height factor would have shrunk it further than the width did")
    assert.equal(fit.box.style.height, `${Math.ceil(3000 * (560 / 1440))}px`, "the wrapper is as tall as the document draws")
  })
})

test("a document that already fits the panel's width is never magnified", () => {
  withWindow((win) => {
    const fit = mount(win, 560, 700, 560, 600)
    assert.equal(fit.frame.style.width, "", "it is laid out at the column's own width")
    assert.equal(fit.frame.style.transform, "", "a short document that fits keeps its own scale")
    assert.equal(fit.box.style.height, "", "and the wrapper takes the frame's own height")
  })
})

test("a 1440 deck in the phone's 390-wide panel stays inside the wrapper instead of the page", () => {
  withWindow((win) => {
    const fit = mount(win, 390, 420, 1440, 900)
    const scale = scaleOf(fit.frame)
    assert.ok(Math.abs(scale - 420 / 900) < 1e-9, `the sheet's height is what it fills, got ${scale}`)
    assert.equal(fit.box.style.height, "420px", "the wrapper is the height of the sheet's body")
    assert.equal(fit.box.style.width ?? "", "", "the wrapper keeps the column's width, so nothing is laid out past the sheet")
    assert.ok(1440 * scale > 390, "the deck is wider than the sheet and is read by scrolling it under the column")
    assert.match(
      read("src/web/public/preview.css"),
      /\.preview-panel-body \.html-embed \{\n {2}position: relative;\n {2}overflow: auto;\n\}/,
      "the wrapper is the scroller, so the overflow never reaches the page",
    )
  })
})

test("the fit follows the body's height, up to magnifying a document shorter than it", () => {
  withWindow((win) => {
    const fit = mount(win, 560, 700, 1440, 900)
    fit.body.clientHeight = 500
    assert.equal(htmlFit(fit.host), true)
    assert.ok(Math.abs(scaleOf(fit.frame) - 500 / 900) < 1e-9, "a shorter body takes the height factor it now allows")
    assert.equal(fit.box.style.height, "500px", "and the wrapper follows it down")
    fit.body.clientHeight = 1000
    assert.equal(htmlFit(fit.host), true)
    const scale = scaleOf(fit.frame)
    assert.ok(Math.abs(scale - 1000 / 900) < 1e-9, `a body taller than the document scales it up, got ${scale}`)
    assert.ok(scale > 1, "the larger factor is the one that fills the panel")
    assert.equal(fit.box.style.height, `${Math.ceil(900 * (1000 / 900))}px`, "the wrapper is the body's height again")
  })
})

test("a host with no body above it keeps the width factor", () => {
  withWindow((win) => {
    const doc = new FakeDocument()
    const host = doc.createElement("div")
    const frame = htmlMount(host, SOURCE, true) as unknown as FakeElement
    const box = host.querySelector(".html-embed") as FakeElement
    box.clientWidth = 560
    const token = String(host.getAttribute("data-html-token") ?? "")
    win.deliver({ data: { type: HEIGHT_MESSAGE, token, width: 1440, height: 900 }, source: frame.contentWindow })
    assert.ok(Math.abs(scaleOf(frame) - 560 / 1440) < 1e-9, "no measurable body means no height factor to take")
    assert.equal(box.style.height, `${Math.ceil(900 * (560 / 1440))}px`)
  })
})

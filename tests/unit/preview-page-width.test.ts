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

test("a document wider than the panel keeps the frame at the panel width and never scales", () => {
  withWindow((win) => {
    const page = mount(win, 390, 1440, 900)
    assert.equal(page.host.getAttribute("data-html-fit"), "true", "the panel is the consumer that asks for the fit")
    assert.equal(page.frame.style.width ?? "", "", "a wide content report never widens the frame past the panel")
    assert.equal(page.frame.style.transform ?? "", "", "the page is never shrunk or stretched")
    assert.equal(page.frame.style.position ?? "", "", "and it keeps its place in the panel's own flow")
    assert.equal(page.box.style.height ?? "", "", "the wrapper takes the frame's own height, not a scaled one")
    assert.match(
      read("src/web/public/preview.css"),
      /\.preview-panel-body \.html-frame \{\n {2}display: block;\n {2}width: 100%;/,
      "the frame always fills the panel's own content width",
    )
    assert.match(
      read("src/web/public/preview.css"),
      /\.preview-panel-body \.html-embed \{\n {2}position: relative;\n {2}overflow: hidden;\n\}/,
      "the wrapper stays relative and opens no nested scroll box",
    )
  })
})

test("a document that fits the panel is laid out at the column's own width", () => {
  withWindow((win) => {
    const page = mount(win, 560, 560, 600)
    assert.equal(page.frame.style.width ?? "", "", "it is laid out at the column's own width")
    assert.equal(page.frame.style.transform ?? "", "", "and never magnified or shrunk")
    assert.equal(page.box.style.height ?? "", "")
    assert.equal(page.frame.style.height, "600px", "its own height still reaches the frame")
  })
})

test("a frame already at the panel width is not widened by the width it reports", () => {
  withWindow((win) => {
    const page = mount(win, 390, 1440, 900)
    report(win, page.host, page.frame, 4096, 900)
    assert.equal(page.frame.style.width ?? "", "", "the reported content width never changes the frame width")
  })
})

test("a panel that grows keeps the frame at the panel width", () => {
  withWindow((win) => {
    const page = mount(win, 390, 1440, 900)
    page.box.clientWidth = 1600
    assert.equal(htmlFit(page.host), true)
    assert.equal(page.frame.style.width ?? "", "", "the frame fills the wider column")
    report(win, page.host, page.frame, 1400, 900)
    assert.equal(page.frame.style.width ?? "", "", "the width it reports never overrides the column")
  })
})

test("a panel that narrows keeps the frame at the narrower column width", () => {
  withWindow((win) => {
    const page = mount(win, 1009, 1032, 4681)
    assert.equal(page.frame.style.width ?? "", "", "no inline width is written for a wide document")
    page.box.clientWidth = 549
    assert.equal(htmlFit(page.host), true)
    assert.equal(page.frame.style.width ?? "", "", "it stays at the narrower column width")
    report(win, page.host, page.frame, 549, 4681)
    assert.equal(page.frame.style.width ?? "", "", "and the page reflows itself into 549px")
  })
})

test("a fitted preview fills the panel room and follows it while the document is viewport locked", () => {
  withWindow((win) => {
    const doc = new FakeDocument()
    const panel = doc.createElement("div")
    panel.className = "preview-panel-body"
    let panelHeight = 500
    Object.defineProperty(panel, "clientHeight", { get: () => panelHeight })
    const host = doc.createElement("div")
    host.parent = panel
    const frame = htmlMount(host, SOURCE, true) as unknown as FakeElement
    assert.equal(frame.style.height, "500px", "the frame opens at the panel height so 100dvh pages get a real viewport")
    const token = String(host.getAttribute("data-html-token") ?? "")
    const reportHeight = (height: number): void => {
      win.deliver({ data: { type: HEIGHT_MESSAGE, token, width: 390, height }, source: frame.contentWindow })
    }
    reportHeight(120)
    assert.equal(frame.style.height, "500px", "short content still fills the panel viewport")
    reportHeight(1600)
    assert.equal(frame.style.height, "1600px", "long content grows past the panel")
    reportHeight(200)
    assert.equal(frame.style.height, "500px", "a short report never drops below the panel room")
    panelHeight = 700
    assert.equal(htmlFit(host), true)
    assert.equal(frame.style.height, "700px", "a panel resize moves the filled frame to the new room")
    reportHeight(1200)
    assert.equal(frame.style.height, "1200px")
    panelHeight = 300
    assert.equal(htmlFit(host), true)
    assert.equal(frame.style.height, "1200px", "a tall content frame keeps its height when the panel moves")
    const embeddedHost = doc.createElement("div")
    embeddedHost.parent = panel
    const embedded = htmlMount(embeddedHost, SOURCE) as unknown as FakeElement
    const embeddedToken = String(embeddedHost.getAttribute("data-html-token") ?? "")
    win.deliver({ data: { type: HEIGHT_MESSAGE, token: embeddedToken, width: 390, height: 120 }, source: embedded.contentWindow })
    assert.equal(embedded.style.height, "120px", "a message embed keeps its own content height")
  })
})

test("a preview frame scrolls only the panel and never resizes with a height animation", () => {
  withWindow(() => {
    const doc = new FakeDocument()
    const fitHost = doc.createElement("div")
    const fitFrame = htmlMount(fitHost, SOURCE, true) as unknown as FakeElement
    const fit = String(fitFrame.srcdoc)
    assert.ok(fit.includes("html{overflow-y:hidden!important;overflow-x:auto!important}"), "the preview document owns no vertical scroll bar")
    assert.ok(fit.includes("body{overflow-y:visible!important;overflow-x:visible!important;overflow-wrap:break-word}"), "the preview body wraps long words instead of growing a scroll bar")
    const embedded = htmlMount(doc.createElement("div"), SOURCE) as unknown as FakeElement
    assert.equal(String(embedded.srcdoc).includes("overflow-y:hidden!important"), false, "an embedded message keeps its own document rules")
    const panelCss = read("src/web/public/panel.css")
    assert.match(panelCss, /\.preview-panel-body \{\n {2}flex: 1 1 auto;\n {2}min-height: 0;\n {2}overflow-x: hidden;\n {2}overflow-y: auto;\n {2}overscroll-behavior: contain;\n {2}scrollbar-gutter: stable;\n\}/)
    const previewCss = read("src/web/public/preview.css")
    assert.match(previewCss, /\.preview-panel-body \.html-frame \{[^}]*transition: opacity var\(--motion-fast\) ease;/)
    assert.equal(previewCss.includes("transition: height var(--motion-base) ease-out, opacity"), false, "the panel frame snaps to its measured height")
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

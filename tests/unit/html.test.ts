import assert from "node:assert/strict"
import { test } from "node:test"
import { htmlFit, htmlMount, htmlPaint, htmlSandboxOk } from "../../src/web/public/html.js"
import { htmlParse, renderMarkdown } from "../../src/web/public/markdown.js"

const voidTags = new Set(["br", "hr", "img", "input", "link", "meta", "source", "wbr"])
const ENTITIES = /&(amp|lt|gt|quot|#39);/g

function decodeEntities(text: string): string {
  return text.replace(ENTITIES, (_match, entity: string) => {
    if (entity === "amp") return "&"
    if (entity === "lt") return "<"
    if (entity === "gt") return ">"
    if (entity === "quot") return '"'
    return "'"
  })
}

class FakeText {
  readonly nodeType = 3
  readonly tagName = "#text"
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

class FakeWindow {
  posted: unknown[] = []
  listener: ((event: unknown) => void) | null = null
  closed = false

  addEventListener(_name: string, handler: (event: unknown) => void): void {
    this.listener = handler
  }

  postMessage(message: unknown): void {
    this.posted.push(message)
  }

  deliver(event: unknown): void {
    if (this.listener) this.listener(event)
  }
}

class FakeEl {
  readonly nodeType = 1
  readonly tagName: string
  className = ""
  parent: FakeEl | null = null
  ownerDocument: FakeDocument | null = null
  readonly attributes = new Map<string, string>()
  readonly children: Array<FakeEl | FakeText> = []
  readonly style: Record<string, string> = { height: "" }
  clientWidth = 0
  readonly contentWindow = new FakeWindow()
  srcdoc = ""
  isConnected = true

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  get firstChild(): FakeEl | FakeText | null {
    return this.children[0] ?? null
  }

  get classList(): string[] {
    return this.className.split(/\s+/).filter((part) => part.length > 0)
  }

  get textContent(): string {
    return this.children.map((child) => child.textContent).join("")
  }

  getBoundingClientRect(): { top: number } {
    return { top: 0 }
  }

  set textContent(value: string) {
    for (const child of this.children) child.parent = null
    this.children.length = 0
    this.appendChild(new FakeText(String(value)))
  }

  appendChild(node: FakeEl | FakeText): FakeEl | FakeText {
    node.parent = this
    if (node.nodeType === 1) (node as FakeEl).ownerDocument = this.ownerDocument
    this.children.push(node)
    return node
  }

  insertBefore(node: FakeEl | FakeText, reference: FakeEl | FakeText | null): FakeEl | FakeText {
    const at = reference ? this.children.indexOf(reference) : -1
    node.parent = this
    if (at < 0) this.children.push(node)
    else this.children.splice(at, 0, node)
    return node
  }

  replaceChildren(...nodes: Array<FakeEl | FakeText>): void {
    for (const child of this.children) child.parent = null
    this.children.length = 0
    for (const node of nodes) this.appendChild(node)
  }

  replaceChild(node: FakeEl | FakeText, reference: FakeEl | FakeText): FakeEl | FakeText {
    const at = this.children.indexOf(reference)
    if (at < 0) return this.appendChild(node)
    node.parent = this
    if (node.nodeType === 1) (node as FakeEl).ownerDocument = this.ownerDocument
    this.children[at] = node
    reference.parent = null
    return reference
  }

  setAttribute(name: string, value: string): void {
    if (this.ownerDocument?.drops === name) return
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

  querySelectorAll(selector: string): FakeEl[] {
    const found: FakeEl[] = []
    const walk = (node: FakeEl): void => {
      for (const child of node.children) {
        if (child.nodeType !== 1) continue
        const element = child as FakeEl
        if (matches(element, selector)) found.push(element)
        walk(element)
      }
    }
    walk(this)
    return found
  }

  querySelector(selector: string): FakeEl | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  closest(selector: string): FakeEl | null {
    let node: FakeEl | null = this
    while (node) {
      if (matches(node, selector)) return node
      node = node.parent
    }
    return null
  }
}

function matches(node: FakeEl, selector: string): boolean {
  if (selector.startsWith("[") && selector.endsWith("]")) return node.hasAttribute(selector.slice(1, -1))
  if (selector.startsWith(".")) return node.classList.includes(selector.slice(1))
  return node.tagName.toLowerCase() === selector.toLowerCase()
}

class FakeComputed {
  private readonly tokens: Record<string, string>

  constructor(tokens: Record<string, string>) {
    this.tokens = tokens
  }

  getPropertyValue(name: string): string {
    return this.tokens[name] ?? ""
  }
}

interface FakeWatcher {
  run: () => void
  target: FakeEl | null
  options: Record<string, unknown>
}

class FakeKeyboardEvent {
  readonly type: string
  readonly key: string
  readonly bubbles: boolean
  readonly cancelable: boolean

  constructor(type: string, init: { key?: string; bubbles?: boolean; cancelable?: boolean } = {}) {
    this.type = type
    this.key = String(init.key ?? "")
    this.bubbles = init.bubbles === true
    this.cancelable = init.cancelable === true
  }
}

class FakeMediaQuery {
  readonly query: string
  readonly changeListeners: Array<(event: unknown) => void> = []
  addEventListener?: (type: string, handler: (event: unknown) => void) => void
  addListener?: (handler: (event: unknown) => void) => void

  constructor(query: string, legacy = false) {
    this.query = query
    if (legacy) {
      this.addListener = (handler) => {
        this.changeListeners.push(handler)
      }
    } else {
      this.addEventListener = (type, handler) => {
        if (type === "change") this.changeListeners.push(handler)
      }
    }
  }

  fireChange(): void {
    for (const handler of this.changeListeners) handler({ matches: true })
  }
}

class FakeDocument {
  drops = ""
  palette: Record<string, string> = {}
  legacyMedia = false
  readonly watchers: FakeWatcher[] = []
  readonly mediaQueries: FakeMediaQuery[] = []
  readonly events: unknown[] = []
  scrolledTo = -1
  readonly documentElement: FakeEl
  readonly defaultView: {
    getComputedStyle: (node: FakeEl) => FakeComputed
    MutationObserver: unknown
    KeyboardEvent: typeof FakeKeyboardEvent
    matchMedia: (query: string) => FakeMediaQuery
    scrollY: number
    scrollTo: (x: number, y: number) => void
  }

  constructor() {
    this.documentElement = new FakeEl("html")
    this.documentElement.ownerDocument = this
    const watchers = this.watchers
    const style = (): FakeComputed => new FakeComputed(this.palette)
    class Watcher implements FakeWatcher {
      readonly run: () => void
      target: FakeEl | null = null
      options: Record<string, unknown> = {}

      constructor(run: () => void) {
        this.run = run
        watchers.push(this)
      }

      observe(target: FakeEl, options: Record<string, unknown> = {}): void {
        this.target = target
        this.options = options
      }
    }
    this.defaultView = {
      getComputedStyle: style,
      MutationObserver: Watcher,
      KeyboardEvent: FakeKeyboardEvent,
      scrollY: 0,
      scrollTo: (_x: number, y: number) => {
        this.scrolledTo = y
      },
      matchMedia: (query: string) => {
        const media = new FakeMediaQuery(query, this.legacyMedia)
        this.mediaQueries.push(media)
        return media
      },
    }
  }

  createElement(tag: string): FakeEl {
    const node = new FakeEl(tag)
    node.ownerDocument = this
    node.isConnected = true
    return node
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text)
  }

  dispatchEvent(event: unknown): boolean {
    this.events.push(event)
    return true
  }
}

function parseMarkup(html: string): FakeEl[] {
  const doc = new FakeDocument()
  const roots: FakeEl[] = []
  const stack: FakeEl[] = []
  const put = (node: FakeEl | FakeText): void => {
    const top = stack[stack.length - 1]
    if (top) top.appendChild(node)
    else if (node.nodeType === 1) roots.push(node as FakeEl)
  }
  const tags = /<\/?[A-Za-z][^>]*>/g
  let at = 0
  let match: RegExpExecArray | null = tags.exec(html)
  while (match) {
    if (match.index > at) put(new FakeText(decodeEntities(html.slice(at, match.index))))
    const tag = match[0]
    at = match.index + tag.length
    if (tag.startsWith("</")) {
      stack.pop()
    } else {
      const name = /^<([A-Za-z][-A-Za-z0-9]*)/.exec(tag)?.[1] ?? "div"
      const node = doc.createElement(name)
      for (const attribute of tag.matchAll(/([^\s"'=<>/]+)="([^"]*)"/g)) {
        node.setAttribute(attribute[1] ?? "", decodeEntities(attribute[2] ?? ""))
      }
      put(node)
      if (!tag.endsWith("/>") && !voidTags.has(name.toLowerCase())) stack.push(node)
    }
    match = tags.exec(html)
  }
  if (at < html.length) put(new FakeText(decodeEntities(html.slice(at))))
  return roots
}

interface Rendered {
  container: FakeEl
  hosts: FakeEl[]
}

function render(text: string): Rendered {
  const roots = parseMarkup(renderMarkdown(text))
  const container = parseMarkup("<div></div>")[0] as FakeEl
  for (const root of roots) container.appendChild(root)
  return { container, hosts: container.querySelectorAll("[data-html-src]") }
}

function htmlFence(body: string): string {
  return "```html\n" + body + "\n```"
}

function paint(text: string): { host: FakeEl; frame: FakeEl | null; note: string } {
  const rendered = render(text)
  const host = rendered.container.querySelector("[data-html-state]") as FakeEl
  const before = rendered.hosts[0] ?? null
  const target = before ?? host
  if (before) htmlPaint(before)
  return {
    host: target,
    frame: target.querySelector("iframe"),
    note: target.querySelector(".fence-note")?.textContent ?? "",
  }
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

function fireTheme(doc: FakeDocument, attributes: Record<string, string>): void {
  for (const [name, value] of Object.entries(attributes)) {
    if (value === "") doc.documentElement.removeAttribute(name)
    else doc.documentElement.setAttribute(name, value)
  }
  for (const watcher of doc.watchers) watcher.run()
}

const PAYLOAD = [
  "<h1 id=\"title\">demo</h1>",
  "<script>document.title = \"ran\"</script>",
].join("\n")

test("a closed html fence is a host that markdown parsed, and the parse is cached", () => {
  const rendered = render(htmlFence(PAYLOAD))
  assert.equal(rendered.hosts.length, 1)
  const host = rendered.hosts[0] as FakeEl
  assert.equal(host.getAttribute("data-html-state"), "pending")
  assert.equal(host.getAttribute("data-html-src"), PAYLOAD)
  assert.equal(htmlParse(PAYLOAD), htmlParse(PAYLOAD), "the same source answers from the cache")
  assert.deepEqual(htmlParse(PAYLOAD), { ok: true, source: PAYLOAD })
})

test("an unclosed html fence stays a code block and never becomes a host", () => {
  const rendered = render("```html\n<h1>half")
  assert.deepEqual(rendered.hosts, [])
  assert.equal(rendered.container.querySelector("[data-html-state]"), null)
  assert.match(rendered.container.textContent, /half/)
})

test("an empty or oversized payload degrades to the source with a reason", () => {
  const empty = render(htmlFence("   "))
  const emptyHost = empty.container.querySelector("[data-html-state]") as FakeEl
  assert.equal(emptyHost.getAttribute("data-html-state"), "invalid")
  assert.equal(emptyHost.hasAttribute("data-html-src"), false)
  assert.match(emptyHost.querySelector(".fence-note")?.textContent ?? "", /空的/)

  const huge = htmlParse(`<p>${"x".repeat(65 * 1024)}</p>`)
  assert.equal(huge.ok, false)
  assert.match(huge.ok ? "" : huge.note, /65536/)
})

test("painting a host builds one iframe whose sandbox is allow-scripts alone", () => {
  withWindow(() => {
    const { host, frame } = paint(htmlFence(PAYLOAD))
    assert.ok(frame, "the host holds a frame")
    assert.equal(frame.tagName, "IFRAME")
    assert.equal(frame.getAttribute("sandbox"), "allow-scripts")
    assert.equal(String(frame.getAttribute("sandbox")).includes("allow-same-origin"), false)
    assert.equal(frame.getAttribute("referrerpolicy"), "no-referrer")
    assert.equal(host.getAttribute("data-html-state"), "ok")
    assert.equal(host.hasAttribute("data-html-src"), false, "a painted host cannot paint twice")
    assert.equal(htmlPaint(host), null)
    assert.equal(host.querySelector("pre"), null, "the source block gives way to the frame")
    assert.equal(host.querySelector(".fence-lang")?.textContent, "html", "the fence keeps its label")
    assert.deepEqual(
      host.children.map((child) => child.tagName),
      ["DIV", "DIV"],
      "the host holds the label and one padded embed box, nothing else",
    )
    assert.equal(host.querySelector(".html-embed")?.querySelector("iframe"), frame)
  })
})

test("the frame document carries the payload, a meta CSP and the height harness", () => {
  withWindow(() => {
    const { frame } = paint(htmlFence(PAYLOAD))
    assert.ok(frame)
    const srcdoc = String(frame?.srcdoc ?? "")
    assert.ok(srcdoc.startsWith("<!doctype html>") || srcdoc.startsWith("<!DOCTYPE html>"), "the wrapper starts as a standards document")
    assert.ok(srcdoc.includes(PAYLOAD), "the message text is the whole source")
    assert.match(srcdoc, /Content-Security-Policy/)
    assert.match(srcdoc, /connect-src 'none'/)
    assert.match(srcdoc, /form-action 'none'/)
    assert.match(srcdoc, /base-uri 'none'/)
    assert.match(srcdoc, /ctrl-html-height/)
    assert.match(srcdoc, /ctrl-html-link/)
    assert.match(srcdoc, /shield\("localStorage"\)/)
    assert.match(srcdoc, /shield\("sessionStorage"\)/)
    assert.ok(
      srcdoc.indexOf("ctrl-html-height") < srcdoc.indexOf(PAYLOAD),
      "the harness runs before the payload so an unclosed payload script cannot swallow it",
    )
  })
})

test("a payload keeps its own doctype instead of gaining a second one", () => {
  withWindow(() => {
    const { frame } = paint(htmlFence("<!DOCTYPE html>\n<p>page</p>"))
    const srcdoc = String(frame?.srcdoc ?? "")
    assert.equal(srcdoc.toLowerCase().split("<!doctype").length - 1, 1)
    assert.match(srcdoc.slice(0, 20), /^<!doctype html>/i)
    assert.ok(srcdoc.includes("<p>page</p>"))
  })
})

test("the frame follows the parent palette and refuses a hostile token value", () => {
  withWindow(() => {
    const rendered = render(htmlFence(PAYLOAD))
    const host = rendered.hosts[0] as FakeEl
    const doc = host.ownerDocument as FakeDocument
    doc.palette = { "--panel-2": "#141416", "--fg": "#F5F5F7", "--font-sans": "\"Geist\", sans-serif" }
    htmlPaint(host)
    const frame = host.querySelector("iframe")
    const srcdoc = String(frame?.srcdoc ?? "")
    assert.ok(srcdoc.includes('<style id="ctrl-html-theme-style">html{background:#141416'), "the colors land in a style the repaint can reach")
    assert.ok(srcdoc.includes("color:#F5F5F7"))
    assert.ok(srcdoc.includes("font-family:\"Geist\", sans-serif"))
    assert.equal(srcdoc.includes("#FFFFFF"), false)
    const hostile = render(htmlFence(PAYLOAD)).hosts[0] as FakeEl
    const hostileDoc = hostile.ownerDocument as FakeDocument
    hostileDoc.palette = { "--panel-2": "#FFF}</style><script>alert(1)</script>", "--fg": "#000}</style><script>alert(2)</script>" }
    htmlPaint(hostile)
    const kept = String(hostile.querySelector("iframe")?.srcdoc ?? "")
    assert.equal(kept.includes("alert(1)"), false, "a palette value is a color, never markup")
    assert.equal(kept.includes("alert(2)"), false)
  })
})

test("a theme or palette switch repaints every live frame without rebuilding one", () => {
  withWindow(() => {
    const rendered = render(htmlFence(PAYLOAD) + "\n\n" + htmlFence(PAYLOAD))
    const hosts = rendered.hosts
    assert.equal(hosts.length, 2)
    const doc = hosts[0]?.ownerDocument as FakeDocument
    assert.equal(doc, hosts[1]?.ownerDocument, "both frames live in one document")
    doc.palette = { "--panel-2": "#141416", "--fg": "#F5F5F7", "--font-sans": "\"Geist\", sans-serif" }
    for (const host of hosts) htmlPaint(host)
    const frames = hosts.map((host) => host.querySelector("iframe") as FakeEl)
    const tokens = hosts.map((host) => String(host.getAttribute("data-html-token")))
    const srcdocBefore = String(frames[0]?.srcdoc ?? "")
    assert.ok(srcdocBefore.includes("background:#141416"), "the first paint carries the tokens of its moment")
    assert.equal(doc.watchers.length, 1, "one observer per document, however many frames it holds")
    assert.deepEqual(doc.watchers[0]?.options.attributeFilter, ["data-theme", "data-theme-mode", "data-palette"])
    assert.equal(doc.watchers[0]?.target, doc.documentElement)

    doc.palette = { "--panel-2": "#0B1F14", "--fg": "#E7F5EC", "--font-sans": "\"Geist\", sans-serif" }
    fireTheme(doc, { "data-theme": "dark", "data-theme-mode": "dark" })
    for (const [at, frame] of frames.entries()) {
      assert.deepEqual(frame.contentWindow.posted, [
        {
          type: "ctrl-html-theme",
          token: tokens[at],
          css: "html{background:#0B1F14;color:#E7F5EC;font-family:\"Geist\", sans-serif}",
        },
      ])
    }
    assert.equal(hosts[0]?.querySelector("iframe"), frames[0], "the frame is updated in place, never rebuilt")
    assert.equal(String(frames[0]?.srcdoc ?? ""), srcdocBefore, "a repaint never rewrites the srcdoc the frame was born with")

    doc.palette = { "--panel-2": "#101A12", "--fg": "#D8E8DB" }
    fireTheme(doc, { "data-palette": "forest" })
    assert.deepEqual(frames[1]?.contentWindow.posted.at(-1), {
      type: "ctrl-html-theme",
      token: tokens[1],
      css: "html{background:#101A12;color:#D8E8DB}",
    })

    doc.palette = { "--panel-2": "#141416", "--fg": "#F5F5F7", "--font-sans": "\"Geist\", sans-serif" }
    fireTheme(doc, { "data-theme": "", "data-theme-mode": "auto", "data-palette": "" })
    assert.deepEqual(frames[0]?.contentWindow.posted, [
      {
        type: "ctrl-html-theme",
        token: tokens[0],
        css: "html{background:#0B1F14;color:#E7F5EC;font-family:\"Geist\", sans-serif}",
      },
      { type: "ctrl-html-theme", token: tokens[0], css: "html{background:#101A12;color:#D8E8DB}" },
      {
        type: "ctrl-html-theme",
        token: tokens[0],
        css: "html{background:#141416;color:#F5F5F7;font-family:\"Geist\", sans-serif}",
      },
    ])

    const worn = frames.map((frame) => String((frame.contentWindow.posted.at(-1) as { css?: string }).css ?? ""))
    assert.deepEqual(worn, [
      "html{background:#141416;color:#F5F5F7;font-family:\"Geist\", sans-serif}",
      "html{background:#141416;color:#F5F5F7;font-family:\"Geist\", sans-serif}",
    ])
    assert.equal(
      worn.every((css) => css.includes("font-family:\"Geist\", sans-serif")),
      true,
      "a repaint carries the document's font with the palette",
    )

    const quiet = frames.map((frame) => frame.contentWindow.posted.length)
    doc.palette = {}
    fireTheme(doc, { "data-theme-mode": "auto" })
    assert.deepEqual(frames.map((frame) => frame.contentWindow.posted.length), quiet, "a document with no tokens posts nothing")
  })
})

test("the sandbox is one token and never the origin escape", () => {
  assert.equal(htmlSandboxOk("allow-scripts"), true)
  assert.equal(htmlSandboxOk(" allow-scripts "), true)
  assert.equal(htmlSandboxOk("allow-scripts allow-same-origin"), false)
  assert.equal(htmlSandboxOk("allow-same-origin"), false)
  assert.equal(htmlSandboxOk("allow-scripts allow-popups"), false)
  assert.equal(htmlSandboxOk("allow-top-navigation"), false)
  assert.equal(htmlSandboxOk(""), false)
})

test("a frame whose sandbox did not survive construction degrades to the source", () => {
  withWindow(() => {
    const rendered = render(htmlFence(PAYLOAD))
    const host = rendered.hosts[0] as FakeEl
    const doc = host.ownerDocument as FakeDocument
    doc.drops = "sandbox"
    assert.equal(htmlPaint(host), null)
    assert.equal(host.getAttribute("data-html-state"), "invalid")
    assert.equal(host.querySelector("iframe"), null)
    assert.match(host.textContent, /demo/)
    assert.match(host.querySelector(".fence-note")?.textContent ?? "", /沙箱/)
  })
})

test("the document's own height reaches this frame and only this frame", () => {
  withWindow((win) => {
    const first = render(htmlFence(PAYLOAD)).hosts[0] as FakeEl
    const second = render(htmlFence("<p>other</p>")).hosts[0] as FakeEl
    htmlPaint(first)
    htmlPaint(second)
    const frame = first.querySelector("iframe") as FakeEl
    const other = second.querySelector("iframe") as FakeEl
    const token = String(first.getAttribute("data-html-token"))
    const otherToken = String(second.getAttribute("data-html-token"))
    assert.notEqual(token, otherToken)
    win.deliver({ data: { type: "ctrl-html-height", token, height: 320 }, source: frame.contentWindow })
    assert.equal(frame.style.height, "320px")
    win.deliver({ data: { type: "ctrl-html-height", token, height: 640 }, source: frame.contentWindow })
    assert.equal(frame.style.height, "640px")
    assert.equal(other.style.height, "", "a frame never wears another document's height")
    win.deliver({ data: { type: "ctrl-html-height", token, height: 900 }, source: other.contentWindow })
    assert.equal(frame.style.height, "640px")
    win.deliver({ data: { type: "ctrl-html-height", token: otherToken, height: 900 }, source: frame.contentWindow })
    assert.equal(other.style.height, "", "a message from another window is not an answer")
    win.deliver({ data: { type: "ctrl-html-height", token, height: 999999 }, source: frame.contentWindow })
    assert.equal(frame.style.height, "12000px")
    win.deliver({ data: { type: "ctrl-html-height", token, height: -4 }, source: frame.contentWindow })
    assert.equal(frame.style.height, "12000px")
    win.deliver({ data: null, source: frame.contentWindow })
    win.deliver({ data: { type: "unknown", token, height: 12 }, source: frame.contentWindow })
    assert.equal(frame.style.height, "12000px")
  })
})

test("the frame stays hidden until its own document reports a height", () => {
  withWindow((win) => {
    const first = render(htmlFence(PAYLOAD)).hosts[0] as FakeEl
    const second = render(htmlFence("<p>other</p>")).hosts[0] as FakeEl
    htmlPaint(first)
    htmlPaint(second)
    const frame = first.querySelector("iframe") as FakeEl
    const other = second.querySelector("iframe") as FakeEl
    const token = String(first.getAttribute("data-html-token"))
    const otherToken = String(second.getAttribute("data-html-token"))
    assert.equal(
      frame.hasAttribute("data-html-measured"),
      false,
      "a frame whose document has not answered is still the invisible opening row",
    )
    win.deliver({ data: { type: "ctrl-html-height", token: otherToken, height: 320 }, source: frame.contentWindow })
    assert.equal(frame.hasAttribute("data-html-measured"), false, "another host's token does not reveal this frame")
    win.deliver({ data: { type: "ctrl-html-height", token, height: 320 }, source: other.contentWindow })
    assert.equal(frame.hasAttribute("data-html-measured"), false, "another frame's window does not reveal this frame")
    win.deliver({ data: { type: "ctrl-html-height", token, height: -4 }, source: frame.contentWindow })
    assert.equal(frame.hasAttribute("data-html-measured"), false, "a height that is not a length is not a measurement")
    win.deliver({ data: { type: "ctrl-html-height", token, height: 320 }, source: frame.contentWindow })
    assert.equal(frame.getAttribute("data-html-measured"), "true", "the first reported height ends the opening row")
    assert.equal(frame.style.height, "320px")
    assert.equal(other.hasAttribute("data-html-measured"), false, "a frame keeps its own opening row")
    win.deliver({ data: { type: "ctrl-html-height", token, height: 640 }, source: frame.contentWindow })
    assert.equal(frame.style.height, "640px")
    assert.equal(frame.getAttribute("data-html-measured"), "true", "a revealed frame stays revealed on every later height")
  })
})

test("a link inside the frame follows only a URL the client would open", () => {
  withWindow((win) => {
    const host = render(htmlFence(PAYLOAD)).hosts[0] as FakeEl
    htmlPaint(host)
    const frame = host.querySelector("iframe") as FakeEl
    const token = String(host.getAttribute("data-html-token"))
    win.deliver({ data: { type: "ctrl-html-link", token, href: "javascript:alert(1)" }, source: frame.contentWindow })
    assert.deepEqual(frame.contentWindow.posted, [])
    win.deliver({ data: { type: "ctrl-html-link", token, href: "  javascript:alert(1) " }, source: frame.contentWindow })
    assert.deepEqual(frame.contentWindow.posted, [])
    win.deliver({ data: { type: "ctrl-html-link", token, href: "https://example.com/a" }, source: frame.contentWindow })
    assert.deepEqual(frame.contentWindow.posted, [
      { type: "ctrl-html-follow", token, href: "https://example.com/a" },
    ])
  })
})

interface HarnessRun {
  heights: number[]
  widths: number[]
  messages: Array<Record<string, unknown>>
  documentElement: { scrollWidth: number; scrollHeight: number }
  mountBody: () => void
  fire: (name: string, event: unknown) => void
  setContentHeight: (height: number) => void
}

function harnessParent(
  messages: Array<Record<string, unknown>>,
  heights: number[],
  widths: number[],
): { postMessage: (message: Record<string, unknown>) => void } {
  return {
    postMessage: (message: Record<string, unknown>): void => {
      if (!message || typeof message !== "object") return
      messages.push(message)
      if (message.type !== "ctrl-html-height") return
      if (typeof message.height === "number") heights.push(message.height)
      if (typeof message.width === "number") widths.push(message.width)
    },
  }
}

interface HarnessSizes {
  width: number
  contentWidth: number
  height: number
  widest?: number
  scroll?: number
  body?: boolean
  viewport?: number
  contentHeight?: number
  marginTop?: number
  marginBottom?: number
  innerHeight?: number
  clientHeight?: number
}

function harnessComputedStyle(sizes: HarnessSizes, bodyOf: unknown, node: unknown): { marginTop: string; marginBottom: string } {
  return {
    marginTop: `${node === bodyOf ? (sizes.marginTop ?? 0) : 0}px`,
    marginBottom: `${node === bodyOf ? (sizes.marginBottom ?? 0) : 0}px`,
  }
}

function runHarness(srcdoc: string, sizes: HarnessSizes): HarnessRun {
  const script = /<script>([\s\S]*?)<\/script>/.exec(srcdoc)?.[1] ?? ""
  const heights: number[] = []
  const widths: number[] = []
  const messages: Array<Record<string, unknown>> = []
  const handlers = new Map<string, Array<(event: unknown) => void>>()
  const listen = (name: string, handler: (event: unknown) => void): void => {
    const list = handlers.get(name) ?? []
    list.push(handler)
    handlers.set(name, list)
  }
  let contentHeight = sizes.contentHeight ?? sizes.height
  const clientHeight = sizes.clientHeight ?? sizes.viewport ?? sizes.height
  const innerHeight = sizes.innerHeight ?? sizes.viewport ?? sizes.height
  const rootFloor = clientHeight
  const splitHeight = sizes.contentHeight !== undefined || sizes.viewport !== undefined
  const documentElement = {
    clientWidth: sizes.width,
    clientHeight,
    scrollWidth: sizes.contentWidth,
    scrollHeight: splitHeight ? Math.max(contentHeight, rootFloor) : sizes.height,
  }
  const boxes = [
    {
      getBoundingClientRect: (): { right: number } => ({ right: sizes.widest ?? 0 }),
      scrollWidth: sizes.scroll ?? 0,
    },
  ]
  const bodyOf = {
    scrollWidth: sizes.contentWidth,
    get scrollHeight(): number {
      return splitHeight ? contentHeight : documentElement.scrollHeight
    },
    get offsetHeight(): number {
      return splitHeight ? contentHeight : documentElement.scrollHeight
    },
    querySelectorAll: (): unknown[] => boxes,
  }
  let body: typeof bodyOf | null = sizes.body === false ? null : bodyOf
  const document = {
    documentElement,
    get body(): typeof bodyOf | null {
      return body
    },
    getElementById: (id: string): { getBoundingClientRect: () => { top: number } } => ({
      getBoundingClientRect: () => ({ top: id === "section" ? 320 : 0 }),
    }),
    addEventListener: listen,
  }
  const window = {
    innerWidth: sizes.width,
    innerHeight,
    getComputedStyle: (node: unknown): { marginTop: string; marginBottom: string } => harnessComputedStyle(sizes, bodyOf, node),
    addEventListener: listen,
    setTimeout: (): number => 0,
  }
  const parent = harnessParent(messages, heights, widths)
  const run = new Function("window", "document", "parent", script) as (
    win: unknown,
    doc: unknown,
    host: unknown,
  ) => void
  run(window, document, parent)
  return {
    heights,
    widths,
    messages,
    documentElement,
    mountBody: (): void => {
      body = bodyOf
    },
    fire: (name: string, event: unknown): void => {
      for (const handler of handlers.get(name) ?? []) handler(event)
    },
    setContentHeight: (height: number): void => {
      contentHeight = height
      documentElement.scrollHeight = Math.max(height, rootFloor)
    },
  }
}

test("the harness reports the panel column width and its own height, never the content width", () => {
  withWindow(() => {
    const doc = new FakeDocument()
    const host = doc.createElement("div")
    const frame = htmlMount(host, PAYLOAD, true) as FakeEl
    const srcdoc = String(frame.srcdoc)
    assert.equal(srcdoc.includes("querySelectorAll"), false, "the harness never scans boxes to widen the frame")
    assert.ok(srcdoc.includes("root.clientWidth"), "it reports the width the column gave it")
    const token = String(host.getAttribute("data-html-token"))
    const wide = runHarness(srcdoc, { width: 920, contentWidth: 1400, widest: 1280, height: 812 })
    assert.deepEqual(wide.widths, [920], "the column width is reported even when the content is wider")
    assert.deepEqual(wide.heights, [812], "the height it reports is its own, never a scaled one")
    wide.fire("message", { data: { type: "ctrl-preview-reflow", token } })
    assert.deepEqual(wide.widths, [920], "a report that changed nothing is not sent twice")
    wide.documentElement.scrollHeight = 1200
    wide.fire("message", { data: { type: "ctrl-preview-reflow", token } })
    assert.deepEqual(wide.heights, [812, 1200], "the panel's reflow message makes the document report again")
    assert.deepEqual(wide.widths, [920, 920], "the reported width stays the panel's own width")
    wide.fire("message", { data: { type: "ctrl-preview-reflow", token: `${token}-other` } })
    assert.deepEqual(wide.heights, [812, 1200], "a reflow under another token is ignored")
  })
})

test("the harness includes the body's vertical margins and horizontal scrollbar in its height", () => {
  withWindow(() => {
    const doc = new FakeDocument()
    const frame = htmlMount(doc.createElement("div"), PAYLOAD, true) as FakeEl
    const srcdoc = String(frame.srcdoc)
    const flush = runHarness(srcdoc, {
      width: 390,
      contentWidth: 396,
      height: 1299,
      contentHeight: 1284,
      viewport: 1269,
      innerHeight: 1284,
    })
    assert.deepEqual(flush.heights, [1299], "a flush body keeps the old content height plus the horizontal bar")
    const margined = runHarness(srcdoc, {
      width: 390,
      contentWidth: 396,
      height: 1299,
      contentHeight: 1284,
      viewport: 1269,
      innerHeight: 1284,
      marginTop: 32,
      marginBottom: 32,
    })
    assert.deepEqual(margined.heights, [1363], "body margins move content down and add bottom breathing room")
    assert.deepEqual(margined.widths, [390], "the reported width still follows the panel column")
  })
})

test("a document that reports before its body is parsed keeps the column width", () => {
  withWindow(() => {
    const doc = new FakeDocument()
    const frame = htmlMount(doc.createElement("div"), PAYLOAD, true) as FakeEl
    const late = runHarness(String(frame.srcdoc), {
      width: 920,
      contentWidth: 1400,
      widest: 1280,
      height: 64,
      body: false,
    })
    assert.deepEqual(late.widths, [920], "the first report comes out of the head at the column width")
    late.documentElement.scrollHeight = 812
    late.mountBody()
    late.fire("DOMContentLoaded", {})
    assert.deepEqual(late.widths, [920, 920], "the body report keeps the same column width")
    assert.deepEqual(late.heights, [64, 812])
  })
})

test("a clipped line reports its box, never the text it hides", () => {
  withWindow(() => {
    const doc = new FakeDocument()
    const frame = htmlMount(doc.createElement("div"), PAYLOAD, true) as FakeEl
    const clipped = runHarness(String(frame.srcdoc), {
      width: 390,
      contentWidth: 390,
      widest: 346,
      scroll: 15806,
      height: 5235,
    })
    assert.deepEqual(
      clipped.widths,
      [390],
      "a nowrap line with text-overflow hides 15806px of text in a 346px box; the page still fits 390",
    )
  })
})

test("a document that already fits its frame reports the frame's own width", () => {
  withWindow(() => {
    const doc = new FakeDocument()
    const frame = htmlMount(doc.createElement("div"), PAYLOAD, true) as FakeEl
    const narrow = runHarness(String(frame.srcdoc), {
      width: 920,
      contentWidth: 920,
      widest: 800,
      height: 240,
    })
    assert.deepEqual(narrow.widths, [920], "a document narrower than the frame is never laid out wider")
    assert.deepEqual(narrow.heights, [240], "it still reports its own height")
  })
})

test("a host that asked for the fit keeps the frame at the panel width and never scales it", () => {
  withWindow((win) => {
    const doc = new FakeDocument()
    const host = doc.createElement("div")
    const frame = htmlMount(host, PAYLOAD, true) as FakeEl
    assert.equal(host.getAttribute("data-html-fit"), "true", "the panel is the consumer that asks for the fit")
    const box = host.querySelector(".html-embed") as FakeEl
    assert.ok(box, "the frame sits in its own box")
    box.clientWidth = 920
    const token = String(host.getAttribute("data-html-token"))
    win.deliver({ data: { type: "ctrl-html-height", token, width: 1280, height: 800 }, source: frame.contentWindow })
    assert.equal(frame.style.width ?? "", "", "a wide content report never widens the frame past its panel")
    assert.equal(frame.style.transform ?? "", "", "the page is never scaled")
    assert.equal(frame.style.transformOrigin ?? "", "")
    assert.equal(frame.style.position ?? "", "")
    assert.equal(box.style.height ?? "", "", "the box is as tall as the frame draws itself")
    win.deliver({ data: { type: "ctrl-html-height", token, width: 800, height: 300 }, source: frame.contentWindow })
    assert.equal(frame.style.width ?? "", "", "a later report still leaves the frame at the panel width")
    frame.style.width = "1280px"
    assert.equal(htmlFit(host), true, "the fit pass still clears a stale inline width")
    assert.equal(frame.style.width, "", "the frame returns to the panel's CSS width")
  })
})

test("a frame mounted without the fit keeps the column's width", () => {
  withWindow((win) => {
    const doc = new FakeDocument()
    const host = doc.createElement("div")
    const frame = htmlMount(host, PAYLOAD) as FakeEl
    assert.equal(host.getAttribute("data-html-fit"), null, "an embedded page in a message asks for no fit")
    const box = host.querySelector(".html-embed") as FakeEl
    box.clientWidth = 920
    const token = String(host.getAttribute("data-html-token"))
    win.deliver({ data: { type: "ctrl-html-height", token, width: 1280, height: 800 }, source: frame.contentWindow })
    assert.equal(frame.style.height, "800px", "the height still reaches the frame")
    assert.equal(frame.style.width ?? null, null, "a message fence never shrinks its page")
    assert.equal(frame.style.transform ?? null, null)
    assert.equal(box.style.height, "")
  })
})

test("a fitted preview fills the panel room and follows it while the document is viewport locked", () => {
  withWindow((win) => {
    const doc = new FakeDocument()
    const panel = doc.createElement("div")
    let panelHeight = 500
    Object.defineProperty(panel, "classList", { value: { contains: (name: string) => name === "preview-panel-body" } })
    panel.getBoundingClientRect = () => ({ top: 0, right: 0, bottom: panelHeight, left: 0, width: 400, height: panelHeight, x: 0, y: 0, toJSON: () => ({}) })
    const host = doc.createElement("div")
    host.parent = panel
    const frame = htmlMount(host, PAYLOAD, true) as FakeEl
    assert.equal(frame.style.height, "500px", "the frame opens at the panel height so 100dvh pages get a real viewport")
    const token = String(host.getAttribute("data-html-token"))
    win.deliver({ data: { type: "ctrl-html-height", token, width: 390, height: 120 }, source: frame.contentWindow })
    assert.equal(frame.style.height, "500px", "short content still fills the panel viewport")
    win.deliver({ data: { type: "ctrl-html-height", token, width: 390, height: 1600 }, source: frame.contentWindow })
    assert.equal(frame.style.height, "1600px", "long content grows past the panel")
    win.deliver({ data: { type: "ctrl-html-height", token, width: 390, height: 200 }, source: frame.contentWindow })
    assert.equal(frame.style.height, "500px", "a short report never drops below the panel room")
    panelHeight = 700
    assert.equal(htmlFit(host), true)
    assert.equal(frame.style.height, "700px", "a panel resize moves the filled frame to the new room")
    win.deliver({ data: { type: "ctrl-html-height", token, width: 390, height: 1200 }, source: frame.contentWindow })
    assert.equal(frame.style.height, "1200px")
    panelHeight = 300
    assert.equal(htmlFit(host), true)
    assert.equal(frame.style.height, "1200px", "a tall content frame keeps its height when the panel moves")
    const embeddedHost = doc.createElement("div")
    embeddedHost.parent = panel
    const embedded = htmlMount(embeddedHost, PAYLOAD) as FakeEl
    const embeddedToken = String(embeddedHost.getAttribute("data-html-token"))
    win.deliver({ data: { type: "ctrl-html-height", token: embeddedToken, width: 390, height: 120 }, source: embedded.contentWindow })
    assert.equal(embedded.style.height, "120px", "a message embed keeps its own content height")
  })
})

test("an anchor offset from the frame scrolls the parent to it", () => {
  withWindow((win) => {
    const doc = new FakeDocument()
    const host = doc.createElement("div")
    const frame = htmlMount(host, PAYLOAD) as FakeEl
    const token = String(host.getAttribute("data-html-token"))
    win.deliver({ data: { type: "ctrl-html-anchor", token, top: 320 }, source: frame.contentWindow })
    assert.equal(doc.scrolledTo, 320, "the outer scrolling surface lands on the anchor offset")
  })
})

test("the harness forwards Escape from the frame and scrolls in-page anchors inside it", () => {
  withWindow(() => {
    const doc = new FakeDocument()
    const host = doc.createElement("div")
    const frame = htmlMount(host, PAYLOAD) as FakeEl
    const token = String(host.getAttribute("data-html-token"))
    const run = runHarness(String(frame.srcdoc), { width: 390, contentWidth: 390, height: 240 })
    assert.deepEqual(run.heights, [240])

    run.fire("keydown", { key: "Enter" })
    assert.equal(
      run.messages.filter((message) => message.type === "ctrl-html-escape").length,
      0,
      "only Escape is forwarded",
    )
    run.fire("keydown", { key: "Escape" })
    assert.deepEqual(
      run.messages.filter((message) => message.type === "ctrl-html-escape"),
      [{ type: "ctrl-html-escape", token }],
      "the harness posts ctrl-html-escape under its own token",
    )

    let prevented = false
    const event = (href: string) => ({
      target: { nodeName: "A", parentNode: null, getAttribute: (name: string) => (name === "href" ? href : null) },
      preventDefault: () => {
        prevented = true
      },
    })
    prevented = false
    run.fire("click", event("#section"))
    assert.equal(prevented, true, "an in-page anchor is handled inside the frame, never navigated to the parent")
    assert.deepEqual(
      run.messages.filter((message) => message.type === "ctrl-html-anchor"),
      [{ type: "ctrl-html-anchor", token, top: 320 }],
      "the target offset is forwarded so the outer panel can scroll to it",
    )
    assert.equal(
      run.messages.filter((message) => message.type === "ctrl-html-link").length,
      0,
      "an in-page anchor is not forwarded as a link to the parent",
    )

    prevented = false
    run.fire("click", event("https://example.com/page"))
    assert.equal(prevented, true, "a real link is still intercepted")
    assert.deepEqual(
      run.messages.filter((message) => message.type === "ctrl-html-link"),
      [{ type: "ctrl-html-link", token, href: "https://example.com/page" }],
    )
  })
})

test("Escape reaches the parent document only when the host sits inside the preview panel", () => {
  withWindow((win) => {
    const doc = new FakeDocument()
    const panel = doc.createElement("div")
    panel.className = "preview-panel"
    const host = doc.createElement("div")
    panel.appendChild(host)
    const frame = htmlMount(host, PAYLOAD) as FakeEl
    const token = String(host.getAttribute("data-html-token"))
    win.deliver({ data: { type: "ctrl-html-escape", token }, source: frame.contentWindow })
    assert.equal(doc.events.length, 1)
    const event = doc.events[0] as FakeKeyboardEvent
    assert.equal(event.type, "keydown")
    assert.equal(event.key, "Escape")
    assert.equal(event.bubbles, true)
    assert.equal(event.cancelable, true)

    const outside = doc.createElement("div")
    const outsideFrame = htmlMount(outside, PAYLOAD) as FakeEl
    const outsideToken = String(outside.getAttribute("data-html-token"))
    win.deliver({ data: { type: "ctrl-html-escape", token: outsideToken }, source: outsideFrame.contentWindow })
    assert.equal(doc.events.length, 1, "a host outside .preview-panel never dispatches Escape")

    win.deliver({ data: { type: "ctrl-html-escape", token }, source: { other: true } })
    assert.equal(doc.events.length, 1, "a message from another window is ignored")
  })
})

test("a short document reports its body height, and a shrinking document resizes the frame down", () => {
  withWindow((win) => {
    const doc = new FakeDocument()
    const host = doc.createElement("div")
    const frame = htmlMount(host, PAYLOAD) as FakeEl
    const token = String(host.getAttribute("data-html-token"))
    const run = runHarness(String(frame.srcdoc), {
      width: 390,
      contentWidth: 390,
      height: 48,
      contentHeight: 48,
      viewport: 844,
    })
    assert.equal(run.documentElement.scrollHeight, 844, "the root is floored at the viewport height")
    assert.deepEqual(run.heights, [48], "a short document reports its content height, not the viewport floor")
    win.deliver({ data: { type: "ctrl-html-height", token, height: run.heights[0] }, source: frame.contentWindow })
    assert.equal(frame.style.height, "48px")

    run.setContentHeight(120)
    run.fire("message", { data: { type: "ctrl-preview-reflow", token } })
    assert.deepEqual(run.heights, [48, 120], "a document that grows reports the new height")
    win.deliver({ data: { type: "ctrl-html-height", token, height: run.heights[1] }, source: frame.contentWindow })
    assert.equal(frame.style.height, "120px")

    run.setContentHeight(32)
    assert.equal(run.documentElement.scrollHeight, 844, "the root still never drops below the viewport")
    run.fire("message", { data: { type: "ctrl-preview-reflow", token } })
    assert.deepEqual(run.heights, [48, 120, 32], "a document that shrinks reports the smaller height")
    win.deliver({ data: { type: "ctrl-html-height", token, height: run.heights[2] }, source: frame.contentWindow })
    assert.equal(frame.style.height, "32px", "the parent resize lowers the frame's height")
  })
})

test("htmlMount accepts a per-frame heightLimit that caps both the harness and the parent resize", () => {
  withWindow((win) => {
    const mount = htmlMount as unknown as (
      host: FakeEl,
      source: string,
      fit?: boolean,
      limit?: number,
      heightLimit?: number,
    ) => FakeEl | null
    const doc = new FakeDocument()
    const shortHost = doc.createElement("div")
    const tallHost = doc.createElement("div")
    const shortFrame = mount(shortHost, PAYLOAD, false, undefined, 300) as FakeEl
    const tallFrame = mount(tallHost, PAYLOAD, false, undefined, 900) as FakeEl
    assert.match(String(shortFrame.srcdoc), /var limit = 300;/)
    assert.match(String(tallFrame.srcdoc), /var limit = 900;/)
    assert.match(String(htmlMount(doc.createElement("div"), PAYLOAD)?.srcdoc), /var limit = 12000;/)

    const shortToken = String(shortHost.getAttribute("data-html-token"))
    const tallToken = String(tallHost.getAttribute("data-html-token"))
    const capped = runHarness(String(shortFrame.srcdoc), { width: 390, contentWidth: 390, height: 1200 })
    assert.deepEqual(capped.heights, [300], "the harness caps its reported height at the mount's heightLimit")
    win.deliver({ data: { type: "ctrl-html-height", token: shortToken, height: 1200 }, source: shortFrame.contentWindow })
    assert.equal(shortFrame.style.height, "300px")
    win.deliver({ data: { type: "ctrl-html-height", token: tallToken, height: 1200 }, source: tallFrame.contentWindow })
    assert.equal(tallFrame.style.height, "900px", "each frame keeps its own heightLimit")
    win.deliver({ data: { type: "ctrl-html-height", token: shortToken, height: 180 }, source: shortFrame.contentWindow })
    assert.equal(shortFrame.style.height, "180px")
  })
})

test("the frame inherits optional palette tokens as ctrl variables and rejects hostile values", () => {
  withWindow(() => {
    const doc = new FakeDocument()
    doc.palette = {
      "--panel-2": "#141416",
      "--fg": "#F5F5F7",
      "--font-sans": "\"Geist\", sans-serif",
      "--accent": "#F2734F",
      "--code-bg": "#2C2529",
      "--line": "#332E30",
      "--line-strong": "#453F41",
      "--fg-muted": "#A99EA1",
    }
    const host = doc.createElement("div")
    const frame = htmlMount(host, PAYLOAD) as FakeEl
    const css = /<style id="ctrl-html-theme-style">([^<]*)<\/style>/.exec(String(frame.srcdoc))?.[1] ?? ""
    assert.ok(css.includes("background:#141416"))
    assert.ok(css.includes("color:#F5F5F7"))
    assert.ok(css.includes("font-family:\"Geist\", sans-serif"))
    assert.ok(css.includes("--ctrl-panel-2:#141416"))
    assert.ok(css.includes("--ctrl-fg:#F5F5F7"))
    assert.ok(css.includes("--ctrl-accent:#F2734F"))
    assert.ok(css.includes("--ctrl-code-bg:#2C2529"))
    assert.ok(css.includes("--ctrl-line:#332E30"))
    assert.ok(css.includes("--ctrl-line-strong:#453F41"))
    assert.ok(css.includes("--ctrl-fg-muted:#A99EA1"))

    const hostileDoc = new FakeDocument()
    hostileDoc.palette = {
      "--panel-2": "#141416",
      "--fg": "#F5F5F7",
      "--accent": "#F2734F;}</style><script>alert(1)</script>",
      "--line": "red; color: blue",
    }
    const hostile = htmlMount(hostileDoc.createElement("div"), PAYLOAD) as FakeEl
    const kept = String(hostile.srcdoc)
    assert.equal(kept.includes("alert(1)"), false)
    assert.equal(kept.includes("--ctrl-accent"), false)
    assert.equal(kept.includes("--ctrl-line"), false)
    assert.equal(kept.includes("--ctrl-line-strong"), false)
  })
})

test("a prefers-color-scheme change repaints every surviving frame once", () => {
  withWindow(() => {
    const rendered = render(htmlFence(PAYLOAD) + "\n\n" + htmlFence(PAYLOAD))
    const hosts = rendered.hosts
    const doc = hosts[0]?.ownerDocument as FakeDocument
    doc.palette = { "--panel-2": "#141416", "--fg": "#F5F5F7", "--font-sans": "\"Geist\", sans-serif" }
    for (const host of hosts) htmlPaint(host)
    const alive = hosts[0] as FakeEl
    const gone = hosts[1] as FakeEl
    const frame = alive.querySelector("iframe") as FakeEl
    const token = String(alive.getAttribute("data-html-token"))
    assert.equal(doc.mediaQueries.length, 1, "one media query listener per document, however many frames it holds")
    const media = doc.mediaQueries[0] as FakeMediaQuery
    assert.equal(media.query, "(prefers-color-scheme: dark)")
    assert.equal(media.changeListeners.length, 1)
    gone.isConnected = false
    doc.palette = { "--panel-2": "#0B1F14", "--fg": "#E7F5EC", "--font-sans": "\"Geist\", sans-serif" }
    media.fireChange()
    assert.deepEqual(frame.contentWindow.posted, [
      {
        type: "ctrl-html-theme",
        token,
        css: "html{background:#0B1F14;color:#E7F5EC;font-family:\"Geist\", sans-serif}",
      },
    ])
    assert.equal(media.changeListeners.length, 1, "later paints never register a duplicate listener")
  })
})

test("an older matchMedia with only addListener still triggers a repaint", () => {
  withWindow(() => {
    const doc = new FakeDocument()
    doc.legacyMedia = true
    doc.palette = { "--panel-2": "#141416", "--fg": "#F5F5F7" }
    const host = doc.createElement("div")
    const frame = htmlMount(host, PAYLOAD) as FakeEl
    const token = String(host.getAttribute("data-html-token"))
    const media = doc.mediaQueries[0] as FakeMediaQuery
    assert.equal(media.changeListeners.length, 1)
    doc.palette = { "--panel-2": "#0B1F14", "--fg": "#E7F5EC" }
    media.fireChange()
    assert.deepEqual(frame.contentWindow.posted, [
      { type: "ctrl-html-theme", token, css: "html{background:#0B1F14;color:#E7F5EC}" },
    ])
  })
})

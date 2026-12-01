import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { renderMarkdown } from "../../src/web/public/markdown.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")

function sliceFrom(marker: string, until: string): string {
  const start = appJs.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = appJs.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return appJs.slice(start, end)
}

const proseSource = sliceFrom("function renderProse(container, rawText)", "\nconst ARG_PRIORITY")

const VOID = new Set(["br", "hr", "img", "input", "link", "meta", "source", "wbr"])

type Part = string | FakeNode

class FakeNode {
  readonly nodeType = 1
  readonly tagName: string
  readonly ownerDocument: FakeDocument
  readonly attributes = new Map<string, string>()
  readonly parts: Part[] = []
  parentNode: FakeNode | null = null

  constructor(tagName: string, ownerDocument: FakeDocument) {
    this.tagName = tagName.toUpperCase()
    this.ownerDocument = ownerDocument
  }

  get childNodes(): FakeNode[] {
    return this.parts.filter((part): part is FakeNode => typeof part !== "string")
  }

  get innerHTML(): string {
    return this.parts.map(serializePart).join("")
  }

  set innerHTML(value: string) {
    this.parts.length = 0
    parseChildren(this, String(value ?? ""))
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
  }

  getAttribute(name: string): string {
    return this.attributes.get(name) ?? ""
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name)
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }

  appendChild(node: FakeNode): FakeNode {
    if (node.parentNode) node.parentNode.removeChild(node)
    node.parentNode = this
    this.parts.push(node)
    return node
  }

  removeChild(node: FakeNode): FakeNode {
    const at = this.parts.indexOf(node)
    if (at >= 0) this.parts.splice(at, 1)
    node.parentNode = null
    return node
  }

  matches(selector: string): boolean {
    return matchesSelector(this, selector)
  }

  querySelectorAll(selector: string): FakeNode[] {
    const found: FakeNode[] = []
    const walk = (node: FakeNode): void => {
      for (const part of node.parts) {
        if (typeof part === "string") continue
        if (matchesSelector(part, selector)) found.push(part)
        walk(part)
      }
    }
    walk(this)
    return found
  }
}

type FakeDocument = { createElement: (tagName: string) => FakeNode }

function serializePart(part: Part): string {
  if (typeof part === "string") return part
  const name = part.tagName.toLowerCase()
  const attributes = [...part.attributes.entries()].map(([key, value]) => ` ${key}="${value}"`).join("")
  if (VOID.has(name)) return `<${name}${attributes}>`
  return `<${name}${attributes}>${part.innerHTML}</${name}>`
}

function tagNameOf(tag: string): string {
  const name = /^<\s*([A-Za-z][A-Za-z0-9-]*)/.exec(tag)
  return name ? name[1].toLowerCase() : ""
}

function closeOf(html: string, from: number): { body: number; next: number } {
  let depth = 1
  let index = from
  while (index < html.length) {
    const open = html.indexOf("<", index)
    if (open < 0) break
    const end = html.indexOf(">", open)
    if (end < 0) break
    const tag = html.slice(open, end + 1)
    index = end + 1
    if (tag.startsWith("</")) {
      depth -= 1
      if (depth === 0) return { body: open, next: index }
      continue
    }
    if (tag.endsWith("/>")) continue
    if (VOID.has(tagNameOf(tag))) continue
    depth += 1
  }
  return { body: html.length, next: html.length }
}

function parseChildren(parent: FakeNode, html: string): void {
  let index = 0
  let text = ""
  const flush = (): void => {
    if (text === "") return
    parent.parts.push(text)
    text = ""
  }
  while (index < html.length) {
    const open = html.indexOf("<", index)
    if (open < 0) {
      text += html.slice(index)
      break
    }
    text += html.slice(index, open)
    const end = html.indexOf(">", open)
    if (end < 0) {
      text += html.slice(open)
      break
    }
    const tag = html.slice(open, end + 1)
    if (tag.startsWith("</")) {
      flush()
      index = end + 1
      continue
    }
    const name = tagNameOf(tag)
    const node = new FakeNode(name, parent.ownerDocument)
    for (const match of tag.matchAll(/([A-Za-z][A-Za-z0-9-]*)="([^"]*)"/g)) node.setAttribute(match[1], match[2])
    flush()
    if (!VOID.has(name) && !tag.endsWith("/>")) {
      const close = closeOf(html, end + 1)
      parseChildren(node, html.slice(end + 1, close.body))
      index = close.next
    } else {
      index = end + 1
    }
    parent.appendChild(node)
  }
  flush()
}

function matchesSelector(node: FakeNode, selector: string): boolean {
  if (selector.startsWith("[")) return node.hasAttribute(selector.slice(1, -1))
  if (selector.startsWith(".")) return (node.getAttribute("class") ?? "").split(/\s+/).includes(selector.slice(1))
  return node.tagName.toLowerCase() === selector.toLowerCase()
}

interface Paints {
  card: number
  html: number
  mermaid: number
}

interface Renderer {
  renderProse: (container: FakeNode, rawText: string) => void
  paints: Paints
  container: () => FakeNode
}

interface Runtime {
  renderProse: (container: FakeNode, rawText: string) => void
  paints: Paints
  container: () => FakeNode
  reference: (rawText: string) => string
}

function renderer(): Renderer {
  const doc: FakeDocument = { createElement: (tagName: string) => new FakeNode(tagName, doc) }
  const paints: Paints = { card: 0, html: 0, mermaid: 0 }
  const el = (tagName: string, className: string): FakeNode => {
    const node = new FakeNode(tagName, doc)
    if (className) node.setAttribute("class", className)
    return node
  }
  const cardPaint = (host: FakeNode): void => {
    if (!host.hasAttribute("data-card-src")) return
    paints.card += 1
    host.removeAttribute("data-card-src")
    host.setAttribute("data-card-state", "ok")
    host.appendChild(el("div", "card-body"))
  }
  const htmlPaint = (host: FakeNode): void => {
    if (!host.hasAttribute("data-html-src")) return
    paints.html += 1
    host.removeAttribute("data-html-src")
    host.setAttribute("data-html-state", "ok")
    host.appendChild(el("iframe", "html-frame"))
  }
  const mermaidPaint = (host: FakeNode): void => {
    if (!host.hasAttribute("data-mermaid-src")) return
    paints.mermaid += 1
    host.removeAttribute("data-mermaid-src")
    host.appendChild(el("div", "mermaid-diagram"))
  }
  const factory = new Function(
    "renderMarkdown",
    "cardPaint",
    "htmlPaint",
    "mermaidPaint",
    `${proseSource}\nreturn { renderProse }`,
  ) as (
    renderMarkdown: (text: string) => string,
    cardPaint: (host: FakeNode) => void,
    htmlPaint: (host: FakeNode) => void,
    mermaidPaint: (host: FakeNode) => void,
  ) => { renderProse: (container: FakeNode, rawText: string) => void }
  const { renderProse } = factory(renderMarkdown, cardPaint, htmlPaint, mermaidPaint)
  const container = (): FakeNode => {
    const node = new FakeNode("div", doc)
    node.setAttribute("class", "row-body")
    return node
  }
  return { renderProse, paints, container }
}

function runtime(): Runtime {
  const main = renderer()
  const reference = (rawText: string): string => {
    const node = main.container()
    renderer().renderProse(node, rawText)
    return node.innerHTML
  }
  return { renderProse: main.renderProse, paints: main.paints, container: main.container, reference }
}

const CARD = '```html\n<div id="app">hello</div>\n```'
const MERMAID = "```mermaid\ngraph TD;\nA-->B;\n```"
const FENCE = "```js\nconst a = 1 < 2\n```"

test("a growing reply reuses the blocks it already painted", () => {
  const ui = runtime()
  const body = ui.container()
  const one = "第一段文字"
  const two = "第二段文字"
  const three = "第三段文字"

  ui.renderProse(body, one)
  assert.equal(body.childNodes.length, 1)
  const first = body.childNodes[0]

  ui.renderProse(body, `${one}\n\n${two}`)
  assert.equal(body.childNodes.length, 2)
  assert.equal(body.childNodes[0], first, "the paragraph that did not change keeps its node")
  const second = body.childNodes[1]

  ui.renderProse(body, `${one}\n\n${two}\n\n${three}`)
  assert.equal(body.childNodes.length, 3)
  assert.equal(body.childNodes[0], first)
  assert.equal(body.childNodes[1], second)
  assert.equal(body.innerHTML, ui.reference(`${one}\n\n${two}\n\n${three}`))
})

test("a rendered card survives the tail of the same reply growing", () => {
  const ui = runtime()
  const body = ui.container()
  const head = "开头说明"

  ui.renderProse(body, `${head}\n\n${CARD}`)
  const frame = body.querySelectorAll(".html-frame")[0]
  assert.ok(frame, "the card renders a frame")
  assert.equal(ui.paints.html, 1)

  ui.renderProse(body, `${head}\n\n${CARD}\n\n尾巴`)
  ui.renderProse(body, `${head}\n\n${CARD}\n\n尾巴继续长`)
  ui.renderProse(body, `${head}\n\n${CARD}\n\n尾巴继续长下去`)

  assert.equal(body.querySelectorAll(".html-frame")[0], frame, "the frame is the very same node")
  assert.equal(ui.paints.html, 1, "the card is painted once, not once per paint")
  assert.equal(body.innerHTML, ui.reference(`${head}\n\n${CARD}\n\n尾巴继续长下去`))
})

test("a card and a diagram stop repainting as soon as their fence closes", () => {
  const ui = runtime()
  const body = ui.container()
  const head = "说明"

  ui.renderProse(body, head)
  ui.renderProse(body, `${head}\n\n${CARD}\n\n${MERMAID}`)
  const frame = body.querySelectorAll(".html-frame")[0]
  const diagram = body.querySelectorAll(".mermaid-diagram")[0]
  assert.equal(ui.paints.html, 1)
  assert.equal(ui.paints.mermaid, 1)

  ui.renderProse(body, `${head}\n\n${CARD}\n\n${MERMAID}\n\n${FENCE}`)
  assert.equal(body.querySelectorAll(".html-frame")[0], frame)
  assert.equal(body.querySelectorAll(".mermaid-diagram")[0], diagram)
  assert.equal(ui.paints.html, 1)
  assert.equal(ui.paints.mermaid, 1)
  assert.equal(body.innerHTML, ui.reference(`${head}\n\n${CARD}\n\n${MERMAID}\n\n${FENCE}`))
})

test("a half written fence falls back to a whole rebuild instead of throwing", () => {
  const ui = runtime()
  const body = ui.container()
  const half = `开头\n\n${CARD}`
  const open = "```html\n<div>还没写完"

  ui.renderProse(body, half)
  assert.doesNotThrow(() => ui.renderProse(body, `${half}\n\n${open}`))
  assert.equal(body.innerHTML, ui.reference(`${half}\n\n${open}`))
  assert.equal(ui.paints.html, 1, "an unfinished fence is not painted as a card")

  const closed = `${half}\n\n${open}</div>\n\`\`\``
  ui.renderProse(body, closed)
  assert.equal(ui.paints.html, 2, "the fence is painted once the closing marker arrives")
  assert.equal(body.innerHTML, ui.reference(closed))
})

test("a container whose structure drifted is rebuilt from scratch", () => {
  const ui = runtime()
  const body = ui.container()
  const text = `第一段\n\n第二段\n\n${CARD}`

  ui.renderProse(body, text)
  const dropped = body.childNodes[body.childNodes.length - 1]
  body.removeChild(dropped)
  assert.equal(body.childNodes.length, 2)

  assert.doesNotThrow(() => ui.renderProse(body, text))
  assert.equal(body.childNodes.length, 3, "the missing block comes back")
  assert.equal(body.innerHTML, ui.reference(text))
})

test("the incremental result matches a whole rebuild for every markdown block", () => {
  const ui = runtime()
  const incremental = ui.container()
  const pieces = [
    "# 标题",
    "# 标题\n\n> 引用一行",
    "# 标题\n\n> 引用一行\n\n- 甲\n- 乙",
    "# 标题\n\n> 引用一行\n\n- 甲\n- 乙\n\n---",
    "# 标题\n\n> 引用一行\n\n- 甲\n- 乙\n\n---\n\n| 列一 | 列二 |\n| --- | --- |\n| a | b |",
    `# 标题\n\n> 引用一行\n\n- 甲\n- 乙\n\n---\n\n| 列一 | 列二 |\n| --- | --- |\n| a | b |\n\n${FENCE}`,
    `# 标题\n\n> 引用一行\n\n- 甲\n- 乙\n\n---\n\n| 列一 | 列二 |\n| --- | --- |\n| a | b |\n\n${FENCE}\n\n${CARD}`,
    `# 标题\n\n> 引用一行\n\n- 甲\n- 乙\n\n---\n\n| 列一 | 列二 |\n| --- | --- |\n| a | b |\n\n${FENCE}\n\n${CARD}\n\n${MERMAID}`,
  ]
  for (const piece of pieces) ui.renderProse(incremental, piece)
  assert.equal(incremental.innerHTML, ui.reference(pieces[pieces.length - 1]))
  assert.equal(ui.paints.html, 1)
  assert.equal(ui.paints.mermaid, 1)
})

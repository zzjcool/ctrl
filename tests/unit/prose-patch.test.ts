import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { renderMarkdown } from "../../src/web/public/markdown.js"
import { webDir, webModuleSource } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const proseModule = readFileSync(path.join(webDir, "prose.js"), "utf8")
const stylesCss = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

function sliceFrom(source: string, marker: string, until: string): string {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `prose.js is missing ${marker}`)
  const end = source.indexOf(until, start)
  assert.ok(end > start, `prose.js is missing ${until} after ${marker}`)
  return source.slice(start, end)
}

const proseSource = sliceFrom(proseModule, "function renderProse(container, rawText)", "\nexport {")

const VOID = new Set(["br", "hr", "img", "input", "link", "meta", "source", "wbr"])

type Part = string | FakeNode

type FakeEvent = { type: string; target: FakeNode; currentTarget: FakeNode }

type FakeHandler = (event: FakeEvent) => void

class FakeNode {
  readonly nodeType = 1
  readonly tagName: string
  readonly ownerDocument: FakeDocument
  readonly attributes = new Map<string, string>()
  readonly parts: Part[] = []
  readonly listeners = new Map<string, Set<FakeHandler>>()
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

  addEventListener(type: string, handler: FakeHandler): void {
    const handlers = this.listeners.get(type) ?? new Set<FakeHandler>()
    handlers.add(handler)
    this.listeners.set(type, handlers)
  }

  removeEventListener(type: string, handler: FakeHandler): void {
    this.listeners.get(type)?.delete(handler)
  }

  dispatchAnimationEnd(target: FakeNode = this): void {
    const event: FakeEvent = { type: "animationend", target, currentTarget: this }
    for (const handler of [...(this.listeners.get("animationend") ?? [])]) handler(event)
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

function renderer(reduced = false): Renderer {
  const doc: FakeDocument = { createElement: (tagName: string) => new FakeNode(tagName, doc) }
  const paints: Paints = { card: 0, html: 0, mermaid: 0 }
  const windowLike = { matchMedia: (): { matches: boolean } => ({ matches: reduced }) }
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
    "window",
    `${webModuleSource("arrival.js")}\n${proseSource}\nreturn { renderProse }`,
  ) as (
    renderMarkdown: (text: string) => string,
    cardPaint: (host: FakeNode) => void,
    htmlPaint: (host: FakeNode) => void,
    mermaidPaint: (host: FakeNode) => void,
    window: { matchMedia: (query: string) => { matches: boolean } },
  ) => { renderProse: (container: FakeNode, rawText: string) => void }
  const { renderProse } = factory(renderMarkdown, cardPaint, htmlPaint, mermaidPaint, windowLike)
  const container = (): FakeNode => {
    const node = new FakeNode("div", doc)
    node.setAttribute("class", "row-body")
    return node
  }
  return { renderProse, paints, container }
}

function runtime(reduced = false): Runtime {
  const main = renderer(reduced)
  const reference = (rawText: string): string => {
    const node = main.container()
    renderer().renderProse(node, rawText)
    return node.innerHTML
  }
  return { renderProse: main.renderProse, paints: main.paints, container: main.container, reference }
}

function freshOf(container: FakeNode): FakeNode[] {
  return container.querySelectorAll("[data-fresh]")
}

function settleArrivals(container: FakeNode): void {
  for (const node of freshOf(container)) node.dispatchAnimationEnd()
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
  settleArrivals(body)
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
  settleArrivals(body)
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
  settleArrivals(body)
  assert.equal(body.innerHTML, ui.reference(`${head}\n\n${CARD}\n\n${MERMAID}\n\n${FENCE}`))
})

test("a half written fence falls back to a whole rebuild instead of throwing", () => {
  const ui = runtime()
  const body = ui.container()
  const half = `开头\n\n${CARD}`
  const open = "```html\n<div>还没写完"

  ui.renderProse(body, half)
  assert.doesNotThrow(() => ui.renderProse(body, `${half}\n\n${open}`))
  settleArrivals(body)
  assert.equal(body.innerHTML, ui.reference(`${half}\n\n${open}`))
  assert.equal(ui.paints.html, 1, "an unfinished fence is not painted as a card")

  const closed = `${half}\n\n${open}</div>\n\`\`\``
  ui.renderProse(body, closed)
  assert.equal(ui.paints.html, 2, "the fence is painted once the closing marker arrives")
  settleArrivals(body)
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
  settleArrivals(body)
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
  settleArrivals(incremental)
  assert.equal(incremental.innerHTML, ui.reference(pieces[pieces.length - 1]))
  assert.equal(ui.paints.html, 1)
  assert.equal(ui.paints.mermaid, 1)
})

test("a block that arrives carries the fresh mark, and a painted block is never marked again", () => {
  const ui = runtime()
  const body = ui.container()

  ui.renderProse(body, "第一段")
  assert.deepEqual(freshOf(body), [], "the first whole paint is not an arrival")

  ui.renderProse(body, "第一段\n\n第二段")
  const blocks = body.childNodes
  assert.equal(blocks.length, 2)
  assert.deepEqual(freshOf(body), [blocks[1]], "only the paragraph that just arrived is marked")
  assert.equal(blocks[0].hasAttribute("data-fresh"), false, "a block already on screen is never re-marked")
})

test("the tail a reply is still writing is replaced, not marked as an arrival", () => {
  const ui = runtime()
  const body = ui.container()

  ui.renderProse(body, "开头段落\n\n还在写")
  assert.deepEqual(freshOf(body), [], "a growing paragraph is the block the stream is rewriting")

  ui.renderProse(body, "开头段落\n\n还在写字")
  assert.deepEqual(freshOf(body), [], "the grown tail arrives again as the same block, so it does not fade again")

  ui.renderProse(body, "开头段落\n\n还在写字\n\n新的段落")
  assert.deepEqual(freshOf(body), [body.childNodes[2]], "the paragraph after the tail is the arrival")
})

test("the fresh mark comes off on the block's own animation end", () => {
  const ui = runtime()
  const body = ui.container()

  ui.renderProse(body, "第一段")
  ui.renderProse(body, "第一段\n\n第二段")
  const arrived = body.childNodes[1]
  assert.equal(arrived.hasAttribute("data-fresh"), true)
  assert.equal(arrived.listeners.get("animationend")?.size, 1)

  arrived.dispatchAnimationEnd()
  assert.equal(arrived.hasAttribute("data-fresh"), false, "the mark is spent, so the block cannot replay")
  assert.equal(arrived.listeners.get("animationend")?.size, 0, "the listener leaves with the mark")

  arrived.dispatchAnimationEnd()
  assert.equal(arrived.hasAttribute("data-fresh"), false)
})

test("a child animation ending is not the block's own arrival", () => {
  const ui = runtime()
  const body = ui.container()

  ui.renderProse(body, "说明")
  ui.renderProse(body, `说明\n\n${CARD}`)
  const card = body.childNodes[1]
  const inner = card.childNodes[0]
  assert.ok(inner, "the card has its own children")

  card.dispatchAnimationEnd(inner)
  assert.equal(card.hasAttribute("data-fresh"), true, "a bubble from a child does not spend the block's mark")

  card.dispatchAnimationEnd()
  assert.equal(card.hasAttribute("data-fresh"), false)
})

test("a reader who asked for less motion gets no arrival mark at all", () => {
  const ui = runtime(true)
  const body = ui.container()

  ui.renderProse(body, "第一段")
  ui.renderProse(body, "第一段\n\n第二段")
  ui.renderProse(body, `第一段\n\n第二段\n\n${CARD}`)
  assert.deepEqual(freshOf(body), [], "the mark only exists to start an animation the reader turned off")
  assert.equal(body.childNodes.length, 3)
})

type CssRule = { context: string[]; selector: string; body: string }

function cssRules(source: string): CssRule[] {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, "")
  const rules: CssRule[] = []
  const stack: string[] = []
  let head = ""
  let body = ""
  const container = (): boolean => {
    const top = stack[stack.length - 1] ?? ""
    return (
      stack.length === 0 ||
      top.startsWith("@media") ||
      top.startsWith("@supports") ||
      top.startsWith("@keyframes") ||
      top.startsWith("@layer")
    )
  }
  for (const char of text) {
    if (char === "{") {
      stack.push(head.trim())
      head = ""
      body = ""
      continue
    }
    if (char === "}") {
      const own = stack.pop() ?? ""
      const value = body.trim()
      if (value !== "") rules.push({ context: [...stack, own], selector: own, body: value })
      head = ""
      body = ""
      continue
    }
    if (container()) head += char
    else body += char
  }
  return rules
}

function keyframeSteps(rules: CssRule[], name: string): Map<string, string> {
  const steps = new Map<string, string>()
  for (const rule of rules) {
    if ((rule.context[rule.context.length - 2] ?? "") !== `@keyframes ${name}`) continue
    steps.set(rule.selector, flat(rule))
  }
  return steps
}

function flat(rule: CssRule): string {
  return rule.body.replace(/\s+/g, " ").trim().replace(/;$/, "")
}

function selectorsOf(rule: CssRule): string[] {
  return rule.selector
    .split(",")
    .map((selector) => selector.replace(/\s+/g, " ").trim())
    .filter((selector) => selector !== "")
}

function arrivalRules(rules: CssRule[]): CssRule[] {
  return rules
    .filter((rule) => !rule.context.some((ancestor) => ancestor.startsWith("@keyframes")))
    .filter((rule) => /\banimation:\s*(?:prose-in|card-in)\b/.test(rule.body))
}

test("an arriving block moves once without fading its fill over the page, and no rule animates a block that did not arrive", () => {
  const rules = cssRules(stylesCss)
  const text = keyframeSteps(rules, "prose-in")
  assert.doesNotMatch(text.get("from") ?? "", /opacity/)
  assert.match(text.get("from") ?? "", /transform: translateY\(6px\)/)
  assert.doesNotMatch(text.get("to") ?? "", /opacity/)
  assert.match(text.get("to") ?? "", /transform: none/)

  const card = keyframeSteps(rules, "card-in")
  assert.doesNotMatch(card.get("from") ?? "", /opacity/)
  assert.match(card.get("from") ?? "", /transform: scale\(0\.975\) translateY\(6px\)/)
  assert.doesNotMatch(card.get("to") ?? "", /opacity/)

  const arriving = arrivalRules(rules)
  assert.ok(arriving.length >= 2, "both registers have a rule")
  assert.deepEqual(
    arriving.filter((rule) => !rule.selector.includes("[data-fresh]")).map((rule) => rule.selector),
    [],
    "an arrival is gated on [data-fresh]; a rule that always matches would replay the motion on every repaint",
  )
})

test("the card register is the slow one and an embedded page is not scaled", () => {
  const rules = cssRules(stylesCss)
  const arriving = arrivalRules(rules)

  const text = arriving.filter((rule) => /animation:\s*prose-in/.test(rule.body) && !rule.selector.includes("fence-html"))
  assert.deepEqual(
    text.map(flat),
    ["animation: prose-in var(--motion-base) var(--ease-out) both"],
    "a paragraph, a list and a plain code block arrive at the structural register",
  )

  const card = arriving.filter((rule) => /animation:\s*card-in/.test(rule.body))
  assert.equal(card.length, 1)
  assert.match(card[0].selector, /\[data-fresh\]\.fence-card/)
  assert.match(card[0].selector, /\[data-fresh\]\.fence-mermaid/)
  assert.doesNotMatch(card[0].selector, /fence-html/, "a page inside a frame is not scaled")
  assert.equal(flat(card[0]), "animation: card-in var(--motion-slow) var(--ease-out) both")

  const page = arriving.filter((rule) => rule.selector.includes("[data-fresh].fence-html"))
  assert.equal(page.length, 1, "the frame gets its own arrival")
  assert.equal(flat(page[0]), "animation: prose-in var(--motion-slow) var(--ease-out) both")
})

test("the arrival registers are tokens, not literals inside a rule", () => {
  const rules = cssRules(stylesCss)
  const declared = new Map<string, string>()
  for (const rule of rules) {
    if (rule.selector.trim() !== ":root") continue
    for (const match of rule.body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)) {
      if (!declared.has(match[1])) declared.set(match[1], match[2].trim())
    }
  }
  assert.equal(declared.get("--motion-slow"), "240ms")
  assert.match(declared.get("--ease-out") ?? "", /^cubic-bezier\(0\.2, 0\.7, 0\.3, 1\)$/)
  assert.equal(declared.get("--motion-base"), "220ms", "the structural register is 220ms")

  for (const rule of arrivalRules(rules)) {
    assert.match(rule.body, /var\(--motion-(?:base|slow)\)/, "an arrival duration is a --motion-* token")
    assert.match(rule.body, /var\(--ease-out\)/, "an arrival easing is the --ease-out token")
  }
})

test("an arriving block stands still under prefers-reduced-motion", () => {
  const rules = cssRules(stylesCss)
  const off = rules.filter((rule) =>
    rule.context.some((ancestor) => ancestor.startsWith("@media (prefers-reduced-motion: reduce)")),
  )
  const still = off.filter((rule) => rule.selector.includes("[data-fresh]"))
  assert.equal(still.length, 1, "the arrivals are switched off in the one off-switch block")
  assert.equal(flat(still[0]), "animation: none")

  const switched = selectorsOf(still[0])
  for (const rule of arrivalRules(rules)) {
    for (const selector of selectorsOf(rule)) {
      assert.ok(switched.includes(selector), `${selector} is switched off under prefers-reduced-motion`)
    }
  }
})

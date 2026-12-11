import assert from "node:assert/strict"
import { test } from "node:test"
import { cardPaint } from "../../src/web/public/card.js"
import { cardParse, renderMarkdown } from "../../src/web/public/markdown.js"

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

class FakeEl {
  readonly nodeType = 1
  readonly tagName: string
  className = ""
  parent: FakeEl | null = null
  ownerDocument: FakeDocument | null = null
  readonly attributes = new Map<string, string>()
  readonly children: Array<FakeEl | FakeText> = []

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
}

function matches(node: FakeEl, selector: string): boolean {
  if (selector.startsWith("[") && selector.endsWith("]")) return node.hasAttribute(selector.slice(1, -1))
  if (selector.startsWith(".")) return node.classList.includes(selector.slice(1))
  return node.tagName.toLowerCase() === selector.toLowerCase()
}

class FakeDocument {
  createElement(tag: string): FakeEl {
    const node = new FakeEl(tag)
    node.ownerDocument = this
    return node
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text)
  }
}

const fakeDocument = new FakeDocument()

function parseMarkup(html: string): FakeEl[] {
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
      const node = fakeDocument.createElement(name)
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
  html: string
  hosts: FakeEl[]
}

function render(text: string): Rendered {
  const html = renderMarkdown(text)
  const roots = parseMarkup(html)
  const container = fakeDocument.createElement("div")
  for (const root of roots) container.appendChild(root)
  return { container, html, hosts: container.querySelectorAll("[data-card-src]") }
}

function painted(text: string): FakeEl[] {
  const rendered = render(text)
  for (const host of rendered.hosts) cardPaint(host)
  return rendered.container.querySelectorAll("[data-card-state]")
}

function cardFence(value: unknown): string {
  return "```card\n" + (typeof value === "string" ? value : JSON.stringify(value)) + "\n```"
}

function check(value: unknown): ReturnType<typeof cardParse> {
  return cardParse(typeof value === "string" ? value : JSON.stringify(value))
}

function reason(checked: ReturnType<typeof cardParse>): string {
  return checked.ok ? "" : checked.note
}

function shape(node: FakeEl | FakeText): unknown {
  if (node.nodeType === 3) return "#text"
  const element = node as FakeEl
  return [element.tagName, element.className, element.children.map(shape)]
}

function elements(node: FakeEl): FakeEl[] {
  return node.children.filter((child): child is FakeEl => child.nodeType === 1)
}

function allText(node: FakeEl): string {
  return node.textContent
}

function hasTag(node: FakeEl, tag: string): boolean {
  if (node.tagName === tag.toUpperCase()) return true
  return elements(node).some((child) => hasTag(child, tag))
}

function firstPainted(text: string): FakeEl {
  const found = painted(text)
  assert.equal(found.length, 1, "exactly one card host must be painted")
  return found[0] as FakeEl
}

function noteOf(host: FakeEl): string {
  return host.querySelector(".fence-note")?.textContent ?? ""
}

test("a table cell carrying a script tag is a text node, not an element", () => {
  const host = firstPainted(
    cardFence({ type: "table", headers: ["a"], rows: [["<script>alert(1)</script>"]] }),
  )
  assert.equal(host.getAttribute("data-card-state"), "ok")
  assert.equal(hasTag(host, "script"), false, "a cell must never produce an element from its text")
  const cell = host.querySelector("td")
  assert.ok(cell)
  assert.equal(cell.textContent, "<script>alert(1)</script>")
  const kids = elements(cell)
  assert.deepEqual(kids, [], "the cell holds one text node and no child elements")
})

test("a table cell carrying an img with onerror is text, and the card carries no handler attribute", () => {
  const host = firstPainted(
    cardFence({ type: "table", headers: ["a"], rows: [['<img src=x onerror="alert(1)">']] }),
  )
  assert.equal(host.getAttribute("data-card-state"), "ok")
  assert.equal(hasTag(host, "img"), false)
  assert.equal(host.querySelector("td")?.textContent, '<img src=x onerror="alert(1)">')
  const probe = (node: FakeEl): string[] => [
    ...[...node.attributes.keys()].filter((name) => /^on/i.test(name)),
    ...elements(node).flatMap(probe),
  ]
  assert.deepEqual(probe(host), [])
})

test("a callout body and title are text, so markup inside them stays inert", () => {
  const host = firstPainted(
    cardFence({ type: "callout", variant: "danger", title: "<b>t</b>", body: "<iframe src=x></iframe>" }),
  )
  assert.equal(host.getAttribute("data-card-variant"), "danger")
  assert.equal(host.querySelector(".card-callout-title")?.textContent, "<b>t</b>")
  assert.equal(host.querySelector(".card-callout-body")?.textContent, "<iframe src=x></iframe>")
  assert.equal(hasTag(host, "iframe"), false)
  assert.equal(hasTag(host, "b"), false)
})

test("a list item carrying markup is text and never becomes a nested element", () => {
  const host = firstPainted(
    cardFence({ type: "list", items: ["<svg onload=alert(1)>", { text: "b", items: ["<a href=x>c</a>"] }] }),
  )
  assert.equal(hasTag(host, "svg"), false)
  assert.equal(hasTag(host, "a"), false)
  assert.equal(host.querySelector("li")?.textContent, "<svg onload=alert(1)>")
})

test("an unknown type invalidates the whole card and keeps the source readable", () => {
  const rendered = render(cardFence({ type: "chart", headers: ["a"] }))
  assert.equal(rendered.hosts.length, 0, "an invalid card carries no data-card-src to paint")
  const host = rendered.container.querySelector("[data-card-state]")
  assert.ok(host)
  assert.equal(host.getAttribute("data-card-state"), "invalid")
  assert.match(noteOf(host), /已按原文显示/)
  assert.match(noteOf(host), /type 必须是/)
  assert.match(allText(host), /"chart"/, "the original json stays visible")
  assert.equal(hasTag(host, "table"), false)
})

test("an unclosed card fence stays an ordinary code block with no parsing at all", () => {
  const html = renderMarkdown('```card\n{"type":"table","headers":["a"],"rows":[["1"]]}')
  assert.equal(html.includes("data-card-state"), false)
  assert.equal(html.includes("data-card-src"), false)
  assert.ok(html.startsWith('<div class="fence">'))
  assert.ok(html.includes("&quot;type&quot;"))
  assert.ok(html.includes('<div class="fence-lang">card</div>'))
})

test("broken json is invalid and the source stays visible", () => {
  for (const broken of ['{"type":"callout","body":"a"', '{"type":"callout",,"body":"a"}']) {
    const rendered = render("```card\n" + broken + "\n```")
    const host = rendered.container.querySelector("[data-card-state]")
    assert.ok(host)
    assert.equal(host.getAttribute("data-card-state"), "invalid", broken)
    assert.match(noteOf(host), /JSON 解析失败/)
    assert.ok(allText(host).includes('"type":"callout"'), broken)
    assert.equal(host.hasAttribute("data-card-src"), false)
  }
})

test("a body past 2000 characters is invalid", () => {
  const acceptable = check({ type: "callout", variant: "info", body: "x".repeat(2000) })
  assert.equal(acceptable.ok, true)
  const tooLong = check({ type: "callout", variant: "info", body: "x".repeat(2001) })
  assert.equal(tooLong.ok, false)
  assert.match(reason(tooLong), /body/)
})

test("a title past 200 characters is invalid", () => {
  const acceptable = check({ type: "callout", variant: "info", title: "t".repeat(200), body: "b" })
  assert.equal(acceptable.ok, true)
  const tooLong = check({ type: "callout", variant: "info", title: "t".repeat(201), body: "b" })
  assert.equal(tooLong.ok, false)
  assert.match(reason(tooLong), /title/)
})

test("a table with 1000 rows is invalid on the array ceiling", () => {
  const rows = Array.from({ length: 1000 }, () => ["1"])
  const checked = check({ type: "table", headers: ["a"], rows })
  assert.equal(checked.ok, false)
  assert.match(reason(checked), /rows/)
  const atLimit = check({ type: "table", headers: ["a"], rows: Array.from({ length: 100 }, () => ["1"]) })
  assert.equal(atLimit.ok, true)
})

test("a header array past 20 columns is invalid", () => {
  const headers = Array.from({ length: 21 }, (_value, index) => `h${index}`)
  const checked = check({ type: "table", headers, rows: [] })
  assert.equal(checked.ok, false)
  assert.match(reason(checked), /headers/)
})

test("a row narrower or wider than the headers is invalid", () => {
  const short = check({ type: "table", headers: ["a", "b"], rows: [["1"]] })
  assert.equal(short.ok, false)
  assert.match(reason(short), /一样宽/)
  const wide = check({ type: "table", headers: ["a"], rows: [["1", "2"]] })
  assert.equal(wide.ok, false)
})

test("a list nested six levels deep is invalid on the depth ceiling", () => {
  const nest = (levels: number): Record<string, unknown> => {
    let node: Record<string, unknown> = { text: "l0" }
    for (let level = 1; level < levels; level += 1) node = { text: `l${level}`, items: [node] }
    return node
  }
  const deep = check({ type: "list", items: [nest(6)] })
  assert.equal(deep.ok, false)
  assert.match(reason(deep), /嵌套最多 3 层/)
  const atLimit = check({ type: "list", items: [nest(3)] })
  assert.equal(atLimit.ok, true)
})

test("a variant outside the four semantic slots is invalid", () => {
  const checked = check({ type: "callout", variant: "javascript", body: "b" })
  assert.equal(checked.ok, false)
  assert.match(reason(checked), /variant 必须是/)
  for (const variant of ["info", "warn", "danger", "success"]) {
    assert.equal(check({ type: "callout", variant, body: "b" }).ok, true, variant)
  }
})

test("null, an array and a bare string are invalid at the top level", () => {
  for (const value of ["null", "[]", '"table"', "0", "true"]) {
    const checked = cardParse(value)
    assert.equal(checked.ok, false, value)
    assert.match(reason(checked), /顶层必须是一个对象/)
  }
})

test("a json source past 50KB is invalid before anything is parsed", () => {
  const pad = "x".repeat(600)
  const rows = Array.from({ length: 100 }, () => [pad])
  const source = JSON.stringify({ type: "table", headers: ["a"], rows })
  assert.ok(source.length > 50 * 1024, `the fixture is ${source.length} characters`)
  const checked = cardParse(source)
  assert.equal(checked.ok, false)
  assert.match(reason(checked), /原文超过/)
  const rendered = render("```card\n" + source + "\n```")
  assert.equal(rendered.hosts.length, 0)
  assert.equal(rendered.container.querySelector("[data-card-state]")?.getAttribute("data-card-state"), "invalid")
})

test("a non finite number anywhere in the document is rejected", () => {
  const checked = cardParse('{"type":"callout","variant":"info","body":"b","n":1e999}')
  assert.equal(checked.ok, false)
  assert.match(reason(checked), /数字必须是有限数/)
})

test("unknown fields are ignored instead of failing the card", () => {
  const checked = check({
    type: "callout",
    variant: "info",
    body: "b",
    width: "wide",
    nested: { deep: [1, 2, 3] },
  })
  assert.equal(checked.ok, true)
  assert.deepEqual(checked.ok ? checked.card : null, { type: "callout", variant: "info", title: null, body: "b" })
})

test("a card table builds the same dom the pipe table already builds", () => {
  const host = firstPainted(cardFence({ type: "table", headers: ["a", "b"], rows: [["1", "2"], ["3", "4"]] }))
  const pipe = render("| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |").container.querySelector(".table-wrap")
  assert.ok(pipe)
  assert.deepEqual(shape(host), shape(pipe), "the card table is the pipe table's own dom")
  assert.equal(host.querySelectorAll("th").length, 2)
  assert.equal(host.querySelectorAll("td").length, 4)
  assert.equal(host.querySelector("th")?.textContent, "a")
  assert.equal(host.getAttribute("data-card-state"), "ok")
  assert.equal(host.hasAttribute("data-card-src"), false, "the payload attribute is spent once painted")
})

test("a card table labels every body cell with its column header", () => {
  const host = firstPainted(cardFence({ type: "table", headers: ["a", "b"], rows: [["1", "2"], ["3", "4"]] }))
  assert.deepEqual(
    host.querySelectorAll("td").map((cell) => cell.getAttribute("data-label")),
    ["a", "b", "a", "b"],
    "the phone layout reads the label where the header row is hidden",
  )
  assert.deepEqual(
    host.querySelectorAll("th").map((cell) => cell.getAttribute("data-label")),
    [null, null],
    "the header row itself is not a label",
  )
  assert.equal(host.querySelectorAll("td")[0]?.textContent, "1")
})

test("a card list builds ul and li, nesting included, with no wrapper markup", () => {
  const host = firstPainted(
    cardFence({ type: "list", items: ["a", { text: "b", items: ["b1", { text: "b2", items: ["b2x"] }] }] }),
  )
  const list = host.firstChild as FakeEl
  assert.equal(list.tagName, "UL")
  assert.equal(elements(list).length, 2)
  const nested = list.querySelectorAll("ul")
  assert.equal(nested.length, 2, "two nested levels below the root")
  assert.equal(list.textContent, "abb1b2b2x")
  const items = list.querySelectorAll("li")
  assert.deepEqual(items.map((item) => item.children[0]?.textContent), ["a", "b", "b1", "b2", "b2x"])
})

test("a callout carries its variant on the root and the two lines inside it", () => {
  const host = firstPainted(cardFence({ type: "callout", variant: "warn", title: "注意", body: "一行" }))
  assert.equal(host.getAttribute("data-card-variant"), "warn")
  assert.ok(host.classList.includes("card-callout"))
  assert.ok(host.classList.includes("prose"))
  const lines = elements(host)
  assert.deepEqual(lines.map((line) => line.className), ["card-callout-title", "card-callout-body"])
  assert.deepEqual(lines.map((line) => line.textContent), ["注意", "一行"])
  const bare = firstPainted(cardFence({ type: "callout", variant: "info", body: "只有正文" }))
  assert.deepEqual(elements(bare).map((line) => line.className), ["card-callout-body"])
})

test("the same card text is parsed once", () => {
  const source = JSON.stringify({ type: "table", headers: ["a"], rows: [["1"]] })
  const first = cardParse(source)
  assert.equal(cardParse(source), first, "a second parse must hand back the cached result, not a copy")
  assert.equal(cardParse(source), cardParse(source))
})

test("re-rendering the same card never duplicates its dom", () => {
  const text = "前半句\n\n" + cardFence({ type: "table", headers: ["a"], rows: [["1"]] }) + "\n\n后半句"
  const container = fakeDocument.createElement("div")
  const counts: string[] = []
  for (let frame = 0; frame < 6; frame += 1) {
    container.replaceChildren()
    for (const root of parseMarkup(renderMarkdown(text))) container.appendChild(root)
    for (const host of container.querySelectorAll("[data-card-src]")) cardPaint(host)
    const host = container.querySelector("[data-card-state]") as FakeEl
    cardPaint(host)
    counts.push(`${host.children.length}:${host.querySelectorAll("td").length}:${host.querySelectorAll("table").length}`)
  }
  assert.deepEqual(counts, Array.from({ length: 6 }, () => "1:1:1"))
  assert.equal(container.querySelectorAll("table").length, 1)
  assert.equal(container.querySelectorAll(".fence-card").length, 0, "the painted host sheds the fence class")
})

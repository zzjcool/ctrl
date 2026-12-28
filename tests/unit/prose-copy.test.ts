import assert from "node:assert/strict"
import { test } from "node:test"

const VOID = new Set(["br", "hr", "img", "input", "link", "meta", "source", "wbr"])

type FakeEvent = { currentTarget: FakeNode; target: FakeNode }

type FakeHandler = (event: FakeEvent) => void

class FakeNode {
  nodeType: number
  tagName: string
  ownerDocument: FakeDocument
  attributes: Map<string, string>
  parts: Array<string | FakeNode>
  listeners: Map<string, Set<FakeHandler>>
  parentNode: FakeNode | null

  constructor(tagName: string, ownerDocument: FakeDocument) {
    this.nodeType = 1
    this.tagName = String(tagName).toUpperCase()
    this.ownerDocument = ownerDocument
    this.attributes = new Map()
    this.parts = []
    this.listeners = new Map()
    this.parentNode = null
  }

  get className(): string {
    return this.attributes.get("class") ?? ""
  }

  set className(value: string) {
    this.attributes.set("class", String(value ?? ""))
  }

  get textContent(): string {
    let out = ""
    for (const part of this.parts) out += typeof part === "string" ? part : part.textContent
    return out
  }

  set textContent(value: string) {
    this.parts = []
    const text = String(value ?? "")
    if (text !== "") this.parts.push(text)
  }

  get innerHTML(): string {
    return this.parts.map(serializePart).join("")
  }

  set innerHTML(value: string) {
    this.parts = []
    parseChildren(this, String(value ?? ""))
  }

  get childNodes(): FakeNode[] {
    return this.parts.filter((part): part is FakeNode => part instanceof FakeNode)
  }

  get children(): FakeNode[] {
    return this.childNodes
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(String(name), String(value))
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(String(name)) ?? null
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(String(name))
  }

  removeAttribute(name: string): void {
    this.attributes.delete(String(name))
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
        if (!(part instanceof FakeNode)) continue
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

  dispatchClick(): void {
    const event: FakeEvent = { currentTarget: this, target: this }
    for (const handler of [...(this.listeners.get("click") ?? [])]) handler(event)
  }
}

class FakeDocument {
  getElementById(): FakeNode | null {
    return null
  }

  createElement(tagName: string): FakeNode {
    return new FakeNode(tagName, this)
  }

  createTextNode(text: string): string {
    return String(text ?? "")
  }
}

function serializePart(part: string | FakeNode): string {
  if (typeof part === "string") return part
  const tag = part.tagName.toLowerCase()
  const attributes = [...part.attributes.entries()].map(([key, value]) => ` ${key}="${value}"`).join("")
  if (VOID.has(tag)) return `<${tag}${attributes}>`
  return `<${tag}${attributes}>${part.innerHTML}</${tag}>`
}

function tagNameOf(tag: string): string {
  const name = /^<\s*([A-Za-z][A-Za-z0-9-]*)/.exec(tag)
  return name?.[1]?.toLowerCase() ?? ""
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
    for (const match of tag.matchAll(/([A-Za-z][A-Za-z0-9-]*)="([^"]*)"/g)) {
      node.setAttribute(match[1] ?? "", match[2] ?? "")
    }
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
  if (selector.startsWith(".")) {
    const names = node.className.split(/\s+/)
    return selector
      .slice(1)
      .split(".")
      .every((name) => names.includes(name))
  }
  return node.tagName.toLowerCase() === selector.toLowerCase()
}

const doc = new FakeDocument()
const timers = new Map<number, { fn: () => void; at: number }>()
let nextTimerId = 1
let timerNow = 0
const fakeWindow = {
  matchMedia: () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined }),
  setTimeout: (fn: () => void, ms: number) => {
    const id = nextTimerId
    nextTimerId += 1
    timers.set(id, { fn, at: timerNow + Number(ms || 0) })
    return id
  },
  clearTimeout: (id: number) => {
    timers.delete(id)
  },
  navigator: { clipboard: { writeText: async () => undefined } },
}
const scope = globalThis as unknown as Record<string, unknown>
scope.document = doc
scope.window = fakeWindow
Object.defineProperty(scope, "navigator", {
  value: fakeWindow.navigator,
  configurable: true,
  writable: true,
})

const proseUrl = new URL("../../src/web/public/prose.js", import.meta.url).href
const prose = (await import(proseUrl)) as Record<string, any>
const markdownUrl = new URL("../../src/web/public/markdown.js", import.meta.url).href
const markdown = (await import(markdownUrl)) as Record<string, any>

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function resetTimers(): void {
  timers.clear()
  timerNow = 0
}

function advanceTimers(ms: number): void {
  timerNow += ms
  const due = [...timers.entries()]
    .filter(([, timer]) => timer.at <= timerNow)
    .sort((left, right) => left[1].at - right[1].at)
  for (const [id, timer] of due) {
    if (!timers.has(id)) continue
    timers.delete(id)
    timer.fn()
  }
}

function containerWith(markdownText: string): FakeNode {
  const container = doc.createElement("div")
  container.innerHTML = String(markdown.renderMarkdown(markdownText))
  return container
}

test("mounting copy buttons is idempotent and labels each control", () => {
  const container = containerWith("```js\nconst a = 1\n```")
  assert.equal(prose.mountCodeCopy(container), 1)
  const buttons = container.querySelectorAll(".prose-copy")
  assert.equal(buttons.length, 1)
  const button = buttons[0] as FakeNode
  assert.equal(button.getAttribute("type"), "button")
  assert.equal(button.getAttribute("aria-label"), "复制代码")
  assert.equal(button.getAttribute("aria-live"), "polite")
  assert.equal(button.textContent, "复制")
  assert.equal(prose.mountCodeCopy(container), 0)
  assert.equal(container.querySelectorAll(".prose-copy").length, 1)
  assert.equal(container.querySelectorAll(".prose-copy")[0], button)
})

test("embedded card, html, mermaid and preview fences get no copy button", () => {
  const text = [
    "```js\nconst plain = 1\n```",
    "```html\n<div>x</div>\n```",
    "```card\n{\"type\":\"callout\",\"variant\":\"info\",\"body\":\"b\"}\n```",
    "```mermaid\ngraph TD;\nA-->B;\n```",
    "```preview\n/root/a.png\n```",
  ].join("\n\n")
  const container = containerWith(text)
  assert.equal(prose.mountCodeCopy(container), 1)
  assert.equal(container.querySelectorAll(".prose-copy").length, 1)
  const mountedFence = container.querySelectorAll(".fence")[0] as FakeNode
  const mountedHead = mountedFence.querySelectorAll(".fence-head")[0] as FakeNode
  const mountedPre = mountedFence.querySelectorAll("pre")[0] as FakeNode
  assert.equal((container.querySelectorAll(".prose-copy")[0] as FakeNode).parentNode, mountedHead)
  assert.equal(mountedPre.querySelectorAll(".prose-copy").length, 0)
  assert.match(mountedHead.innerHTML, /fence-lang/u)
  assert.equal(mountedFence.querySelectorAll(".fence-gutter").length, 1)
  assert.equal((mountedFence.querySelectorAll(".fence-gutter")[0] as FakeNode).getAttribute("aria-hidden"), "true")

  const custom = doc.createElement("div")
  custom.innerHTML =
    '<div class="card-embed"><pre><code class="fence-code">card</code></pre></div>' +
    '<div class="html-embed"><pre><code class="fence-code">html</code></pre></div>' +
    '<div class="mermaid-embed"><pre><code class="fence-code">mermaid</code></pre></div>' +
    '<div class="preview-embed"><pre><code class="fence-code">preview</code></pre></div>' +
    '<div class="fence"><pre><code class="fence-code">plain</code></pre></div>'
  assert.equal(prose.mountCodeCopy(custom), 1)
  const buttons = custom.querySelectorAll(".prose-copy")
  assert.equal(buttons.length, 1)
  const mounted = buttons[0] as FakeNode
  const owner = mounted.parentNode?.parentNode ?? null
  const parentText = owner?.textContent ?? ""
  assert.match(parentText, /plain/u)
  assert.doesNotMatch(parentText, /card|html|mermaid|preview/u)
})

test("fence headers keep line numbers outside the code and copy the pure source", async () => {
  resetTimers()
  const diff = "--- a/old\n+++ b/new\n@@ -1 +1 @@\n-old line\n+new line"
  const container = containerWith("```diff\n" + diff + "\n```")
  const copied: string[] = []
  const clipboard = {
    writeText: async (text: string) => {
      copied.push(text)
    },
  }
  assert.equal(prose.mountCodeCopy(container, { clipboard }), 1)
  const fence = container.querySelectorAll(".fence")[0] as FakeNode
  const head = fence.querySelectorAll(".fence-head")[0] as FakeNode
  const pre = fence.querySelectorAll("pre")[0] as FakeNode
  const code = fence.querySelectorAll(".fence-code")[0] as FakeNode
  const gutter = fence.querySelectorAll(".fence-gutter")[0] as FakeNode
  const button = fence.querySelectorAll(".prose-copy")[0] as FakeNode
  assert.equal(button.parentNode, head)
  assert.equal(head.querySelectorAll(".fence-lang")[0]?.textContent, "diff")
  assert.equal(pre.querySelectorAll(".prose-copy").length, 0)
  assert.equal(gutter.getAttribute("aria-hidden"), "true")
  assert.equal(gutter.textContent, "1\n2\n3\n4\n5")
  assert.equal(code.textContent, diff)
  button.dispatchClick()
  await settle()
  assert.deepEqual(copied, [diff])
  assert.equal(button.textContent, "已复制")
})

test("single-line, blank-line, empty and unlabeled fences use the same numbered frame", () => {
  const multi = containerWith("```\nline one\n\nline three\n```")
  assert.equal(prose.mountCodeCopy(multi), 1)
  assert.equal(multi.querySelectorAll(".fence-gutter")[0]?.textContent, "1\n2\n3")
  assert.equal(multi.querySelectorAll(".fence-lang").length, 0)
  assert.equal(multi.querySelectorAll(".prose-copy").length, 1)
  assert.equal(multi.querySelectorAll(".fence-head").length, 1)

  const single = containerWith("```js\nconst x = 1\n```")
  assert.equal(prose.mountCodeCopy(single), 1)
  assert.equal(single.querySelectorAll(".fence-gutter")[0]?.textContent, "1")
  assert.equal(single.querySelectorAll(".fence-code")[0]?.textContent, "const x = 1")

  const empty = containerWith("```js\n```")
  assert.equal(prose.mountCodeCopy(empty), 1)
  assert.equal(empty.querySelectorAll(".fence-gutter")[0]?.textContent, "")
  assert.equal(empty.querySelectorAll(".prose-copy").length, 1)
})

test("a successful copy flips the label to 已复制 and restores it after 1600ms", async () => {
  resetTimers()
  const container = containerWith("```js\nlet x = 1\n```")
  const copied: string[] = []
  const clipboard = {
    writeText: async (text: string) => {
      copied.push(text)
    },
  }
  assert.equal(prose.mountCodeCopy(container, { clipboard }), 1)
  const button = container.querySelectorAll(".prose-copy")[0] as FakeNode
  button.dispatchClick()
  await settle()
  assert.deepEqual(copied, ["let x = 1"])
  assert.equal(button.textContent, "已复制")
  advanceTimers(1599)
  assert.equal(button.textContent, "已复制")
  advanceTimers(1)
  assert.equal(button.textContent, "复制")
})

test("a missing or rejected clipboard degrades to 复制失败 without throwing", async () => {
  resetTimers()
  assert.equal(await prose.copyCodeText("x", null), false)
  assert.equal(
    await prose.copyCodeText("x", {
      writeText: async () => {
        throw new Error("denied")
      },
    }),
    false,
  )
  const container = containerWith("```js\nstill here\n```")
  const clipboard = {
    writeText: async () => {
      throw new Error("denied")
    },
  }
  assert.equal(prose.mountCodeCopy(container, { clipboard }), 1)
  const button = container.querySelectorAll(".prose-copy")[0] as FakeNode
  button.dispatchClick()
  await settle()
  assert.equal(button.textContent, "复制失败")
  advanceTimers(1600)
  assert.equal(button.textContent, "复制")

  const missing = containerWith("```js\nno clipboard\n```")
  assert.equal(prose.mountCodeCopy(missing, { clipboard: null }), 1)
  const missingButton = missing.querySelectorAll(".prose-copy")[0] as FakeNode
  missingButton.dispatchClick()
  await settle()
  assert.equal(missingButton.textContent, "复制失败")
})

function fallbackDocument(result: boolean): { doc: Record<string, any>; copied: string[]; created: Array<Record<string, any>> } {
  const copied: string[] = []
  const created: Array<Record<string, any>> = []
  const body: Record<string, any> = {
    children: [] as Array<Record<string, any>>,
    appendChild(node: Record<string, any>) {
      node.parentNode = doc
      body.children.push(node)
      return node
    },
    removeChild(node: Record<string, any>) {
      body.children = body.children.filter((item: Record<string, any>) => item !== node)
      node.parentNode = null
      return node
    },
  }
  const doc: Record<string, any> = {
    body,
    activeElement: null,
    createElement(tag: string) {
      const node: Record<string, any> = {
        tagName: String(tag).toUpperCase(),
        className: "",
        value: "",
        attributes: new Map<string, string>(),
        parentNode: null,
        focused: null,
        selected: 0,
        range: null,
        setAttribute(name: string, value: string) {
          node.attributes.set(name, value)
        },
        getAttribute(name: string) {
          return node.attributes.get(name) ?? null
        },
        focus(options: unknown) {
          node.focused = options
          doc.activeElement = node
        },
        select() {
          node.selected += 1
        },
        setSelectionRange(start: number, end: number) {
          node.range = [start, end]
        },
        remove() {
          body.removeChild(node)
        },
      }
      created.push(node)
      return node
    },
    execCommand(command: string) {
      if (command !== "copy") return false
      const area = created[created.length - 1]
      if (area) copied.push(String(area.value))
      return result
    },
  }
  return { doc, copied, created }
}

test("a missing or rejected clipboard falls back to execCommand with the exact source", async () => {
  resetTimers()
  const scope = globalThis as unknown as Record<string, any>
  const originalDocument = scope.document
  const originalNavigator = scope.navigator
  const source = "```text\n  leading  \n" + "T".repeat(64) + "\n\n尾随空格  \n```"
  const fallback = fallbackDocument(true)
  scope.document = fallback.doc
  scope.navigator = { clipboard: undefined }
  try {
    const container = containerWith(source)
    const clipboard = {
      writeText: async () => {
        throw new Error("denied")
      },
    }
    assert.equal(prose.mountCodeCopy(container, { clipboard }), 1)
    const button = container.querySelectorAll(".prose-copy")[0] as FakeNode
    button.dispatchClick()
    await settle()
    const expected = container.querySelectorAll(".fence-code")[0]?.textContent ?? ""
    assert.deepEqual(fallback.copied, [expected])
    assert.equal(button.textContent, "已复制")
    const created = fallback.created[0] as Record<string, any>
    assert.equal(created.className, "copy-input")
    assert.equal(created.getAttribute("readonly"), "")
    assert.equal(created.getAttribute("aria-hidden"), "true")
    assert.deepEqual(created.focused, { preventScroll: true })
    assert.equal(created.selected, 1)
    assert.deepEqual(created.range, [0, expected.length])
    assert.deepEqual(fallback.doc.body.children, [])
    const missing = containerWith("```js\nmissing clipboard\n```")
    assert.equal(prose.mountCodeCopy(missing, { clipboard: null }), 1)
    const missingButton = missing.querySelectorAll(".prose-copy")[0] as FakeNode
    missingButton.dispatchClick()
    await settle()
    assert.equal(missingButton.textContent, "已复制")
    assert.equal(fallback.copied.length, 2)
  } finally {
    scope.document = originalDocument
    scope.navigator = originalNavigator
  }
})

test("a failing fallback still reports 复制失败 when both clipboard paths fail", async () => {
  resetTimers()
  const scope = globalThis as unknown as Record<string, any>
  const originalDocument = scope.document
  const fallback = fallbackDocument(false)
  scope.document = fallback.doc
  try {
    const container = containerWith("```js\nnever copied\n```")
    const clipboard = {
      writeText: async () => {
        throw new Error("denied")
      },
    }
    assert.equal(prose.mountCodeCopy(container, { clipboard }), 1)
    const button = container.querySelectorAll(".prose-copy")[0] as FakeNode
    button.dispatchClick()
    await settle()
    assert.equal(button.textContent, "复制失败")
    assert.equal(fallback.copied.length, 1)
    assert.equal(fallback.created.length, 1)
    assert.deepEqual(fallback.doc.body.children, [])
    advanceTimers(1600)
    assert.equal(button.textContent, "复制")
  } finally {
    scope.document = originalDocument
  }
})

test("overlapping clicks keep the latest outcome and reset the restore timer", async () => {
  resetTimers()
  const container = containerWith("```js\nrace copy\n```")
  const pending: Array<{ resolve: () => void; reject: (error: Error) => void }> = []
  const clipboard = {
    writeText: () => new Promise<void>((resolve, reject) => {
      pending.push({ resolve, reject })
    }),
  }
  assert.equal(prose.mountCodeCopy(container, { clipboard }), 1)
  const button = container.querySelectorAll(".prose-copy")[0] as FakeNode
  button.dispatchClick()
  button.dispatchClick()
  assert.equal(pending.length, 2)
  pending[1]?.resolve()
  await settle()
  assert.equal(button.textContent, "已复制")
  pending[0]?.reject(new Error("late failure"))
  await settle()
  assert.equal(button.textContent, "已复制", "an older click never overwrites a newer success")
  advanceTimers(1000)
  assert.equal(button.textContent, "已复制")
  button.dispatchClick()
  pending[2]?.resolve()
  await settle()
  advanceTimers(1000)
  assert.equal(button.textContent, "已复制", "a repeated click restarts the restore timer")
  advanceTimers(600)
  assert.equal(button.textContent, "复制")
})

test("incremental prosePatch renders mount copy buttons without duplicating or breaking blocks", () => {
  const container = doc.createElement("div")
  const first = "开头\n\n```js\nconst a = 1\n```"
  const second = `${first}\n\n\`\`\`js\nconst b = 2\n\`\`\``
  prose.renderProse(container, first)
  assert.equal(container.querySelectorAll(".fence-code").length, 1)
  assert.equal(container.querySelectorAll(".prose-copy").length, 1)
  const firstButton = container.querySelectorAll(".prose-copy")[0]
  prose.renderProse(container, second)
  assert.equal(container.querySelectorAll(".fence-code").length, 2)
  assert.equal(container.querySelectorAll(".prose-copy").length, 2)
  assert.equal(container.querySelectorAll(".fence-gutter").length, 2)
  assert.equal(container.querySelectorAll(".fence-gutter")[1]?.textContent, "1")
  const buttons = container.querySelectorAll(".prose-copy")
  assert.equal(buttons[0], firstButton)
  assert.notEqual(buttons[1], firstButton)
  prose.renderProse(container, second)
  assert.equal(container.querySelectorAll(".prose-copy").length, 2)
  assert.equal(container.querySelectorAll(".fence-gutter").length, 2)
  assert.equal(container.querySelectorAll(".prose-copy")[0], firstButton)
  const reference = doc.createElement("div")
  prose.renderProse(reference, second)
  assert.equal(container.innerHTML, reference.innerHTML)
})

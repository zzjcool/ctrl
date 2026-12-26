import assert from "node:assert/strict"
import { test } from "node:test"
import { feedInlineText } from "../../src/web/public/ink-inline.js"

class FakeNode {
  nodeType: number
  ownerDocument: FakeDocument
  parentNode: FakeNode | null = null
  childNodes: FakeNode[] = []
  data = ""
  tagName = ""
  attributes: Record<string, string> = {}
  className = ""

  constructor(nodeType: number, doc: FakeDocument, data = "") {
    this.nodeType = nodeType
    this.ownerDocument = doc
    this.data = data
  }

  get nextSibling(): FakeNode | null {
    const parent = this.parentNode
    if (!parent) return null
    const index = parent.childNodes.indexOf(this)
    return index >= 0 ? parent.childNodes[index + 1] ?? null : null
  }

  get textContent(): string {
    if (this.nodeType !== 1) return this.nodeType === 8 ? "" : this.data
    return this.childNodes.map((child) => child.textContent).join("")
  }

  appendChild(node: FakeNode): FakeNode {
    if (node.parentNode) node.parentNode.removeChild(node)
    node.parentNode = this
    this.childNodes.push(node)
    return node
  }

  insertBefore(node: FakeNode, reference: FakeNode): FakeNode {
    if (node.parentNode) node.parentNode.removeChild(node)
    const index = this.childNodes.indexOf(reference)
    node.parentNode = this
    if (index < 0) this.childNodes.push(node)
    else this.childNodes.splice(index, 0, node)
    return node
  }

  removeChild(node: FakeNode): FakeNode {
    const index = this.childNodes.indexOf(node)
    if (index >= 0) this.childNodes.splice(index, 1)
    node.parentNode = null
    return node
  }

  replaceChild(next: FakeNode, previous: FakeNode): FakeNode {
    const index = this.childNodes.indexOf(previous)
    if (next.parentNode) next.parentNode.removeChild(next)
    next.parentNode = this
    if (index >= 0) this.childNodes.splice(index, 1, next)
    previous.parentNode = null
    return previous
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = String(value)
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null
  }
}

class FakeDocument {
  createComment(data: string): FakeNode {
    return new FakeNode(8, this, data)
  }

  createTextNode(data: string): FakeNode {
    return new FakeNode(3, this, data)
  }

  createElement(tag: string): FakeNode {
    const node = new FakeNode(1, this)
    node.tagName = tag
    return node
  }
}

interface Harness {
  doc: FakeDocument
  block: { doc: FakeDocument; host: FakeNode; kind: string; inline?: unknown }
  state: Record<string, unknown>
  ops: { raw: (state: unknown, block: unknown, text: string) => void; breakBatch: () => void }
}

function makeHarness(): Harness {
  const doc = new FakeDocument()
  const host = doc.createElement("p")
  const block = { doc, host, kind: "paragraph" }
  const ops = {
    raw: (_state: unknown, target: unknown, text: string) => {
      const thing = target as { host: FakeNode }
      thing.host.appendChild(doc.createTextNode(text))
    },
    breakBatch: () => {},
  }
  return { doc, block, state: {}, ops }
}

function feed(harness: Harness, chunks: string[]): void {
  for (const chunk of chunks) {
    const ok = feedInlineText(harness.state, harness.block, chunk, harness.ops)
    assert.equal(ok, true)
  }
}

function serialize(node: FakeNode): string {
  if (node.nodeType === 3) return node.data
  if (node.nodeType === 8) return ""
  const inner = node.childNodes.map((child) => serialize(child)).join("")
  if (node.tagName === "a") {
    const href = node.getAttribute("href")
    return `<a href="${href}" target="_blank" rel="noopener noreferrer">${inner}</a>`
  }
  return `<${node.tagName}>${inner}</${node.tagName}>`
}

function html(harness: Harness): string {
  return harness.block.host.childNodes.map((child) => serialize(child)).join("")
}

test("inline streaming converts closed bold and hides raw delimiters across chunks", () => {
  const harness = makeHarness()
  feed(harness, ["说明：\n- **持久", "化具体已读锚点*", "*：记录\n", "__粗体下划线__ 与 **中文标点：**，后", "接；**a**和**b**"])
  assert.equal(harness.block.host.textContent, "说明：\n- 持久化具体已读锚点：记录\n粗体下划线 与 中文标点：，后接；a和b")
  assert.equal(html(harness), "说明：\n- <strong>持久化具体已读锚点</strong>：记录\n<strong>粗体下划线</strong> 与 <strong>中文标点：</strong>，后接；<strong>a</strong>和<strong>b</strong>")
})

test("unclosed opening marker stays hidden and closes into strong later", () => {
  const harness = makeHarness()
  feed(harness, ["前 **暂存"])
  assert.equal(harness.block.host.textContent, "前 暂存")
  assert.equal(html(harness), "前 暂存")
  feed(harness, ["文本** 后"])
  assert.equal(harness.block.host.textContent, "前 暂存文本 后")
  assert.equal(html(harness), "前 <strong>暂存文本</strong> 后")
})

test("triple and nested emphasis, inline code, and underscores follow markdown semantics", () => {
  const harness = makeHarness()
  feed(harness, ["***粗斜*** 与 **粗体 *斜体*** 和 `行内 **代码**`"])
  assert.equal(html(harness), "<em><strong>粗斜</strong></em> 与 <strong>粗体 <em>斜体</em></strong> 和 <code>行内 **代码**</code>")
  const words = makeHarness()
  feed(words, ["foo_bar_baz 一些__重点__内容"])
  assert.equal(html(words), "foo_bar_baz 一些__重点__内容")
})

test("streaming links wrap rendered labels and invalid links stay literal", () => {
  const harness = makeHarness()
  feed(harness, ["[**链", "接**](https://example.com/bold)", " 与 [x](ftp://bad)"])
  assert.equal(html(harness), '<a href="https://example.com/bold" target="_blank" rel="noopener noreferrer"><strong>链接</strong></a> 与 [x](ftp://bad)')
  const escaped = makeHarness()
  feed(escaped, ["\\*\\*not\\*\\* 和 *ok*"])
  assert.equal(html(escaped), "**not** 和 <em>ok</em>")
})

test("host changes reset inline state for table-like cells", () => {
  const harness = makeHarness()
  feed(harness, ["**表头**"])
  const first = harness.block.host
  const cell = harness.doc.createElement("td")
  harness.block.host = cell
  feed(harness, ["**表格粗体** 与值"])
  assert.equal(html({ ...harness, block: { ...harness.block, host: first } }), "<strong>表头</strong>")
  assert.equal(html({ ...harness, block: { ...harness.block, host: cell } }), "<strong>表格粗体</strong> 与值")
})

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import {
  createInkTable,
  inkTableApplyAlignments,
  inkTableCommitHeader,
  inkTableFinishRow,
  inkTableLineIsSeparator,
  inkTablePipe,
  inkTableStartRow,
} from "../../src/web/public/ink-table.js"

const repoRoot = path.resolve(import.meta.dirname, "../..")
const read = (file: string): string => readFileSync(path.join(repoRoot, file), "utf8")

class FakeNode {
  nodeType = 1
  tagName: string
  ownerDocument: FakeDocument
  parentNode: FakeNode | null = null
  childNodes: FakeNode[] = []
  className = ""
  hidden = false
  attributes: Record<string, string> = {}
  private body = ""

  constructor(tag: string, doc: FakeDocument) {
    this.tagName = tag
    this.ownerDocument = doc
  }

  get textContent(): string {
    if (this.childNodes.length === 0) return this.body
    return this.childNodes.map((child) => child.textContent).join("")
  }

  set textContent(value: string) {
    this.childNodes = []
    this.body = String(value)
  }

  appendChild(node: FakeNode): FakeNode {
    if (node.parentNode) node.parentNode.removeChild(node)
    node.parentNode = this
    this.childNodes.push(node)
    return node
  }

  removeChild(node: FakeNode): FakeNode {
    const at = this.childNodes.indexOf(node)
    if (at >= 0) this.childNodes.splice(at, 1)
    node.parentNode = null
    return node
  }

  remove(): void {
    if (this.parentNode) this.parentNode.removeChild(this)
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = String(value)
  }
}

class FakeDocument {
  createElement(tag: string): FakeNode {
    return new FakeNode(tag, this)
  }
}

test("a streaming table header stays hidden until the separator fixes its alignments", () => {
  const doc = new FakeDocument()
  const container = doc.createElement("div")
  const table = createInkTable(doc, container as never)
  assert.equal(table.el.hidden, true, "the empty table wrapper is hidden instead of flashing a zero-height box")
  const row = inkTableStartRow(doc, table)
  const left = inkTablePipe(doc, table, true)
  left.textContent = "左"
  const center = inkTablePipe(doc, table, true)
  center.textContent = "中"
  const right = inkTablePipe(doc, table, true)
  right.textContent = "右"
  inkTableFinishRow(doc, table)
  assert.equal(table.thead.childNodes.length, 0, "the header row waits outside the live DOM while the header line streams")
  assert.equal(table.pendingHeader, row)
  assert.deepEqual(table.labels, ["左", "中", "右"])
  assert.equal(inkTableLineIsSeparator("| :--- | :---: | ---: |"), true)
  inkTableApplyAlignments(table, "| :--- | :---: | ---: |")
  assert.equal(table.el.hidden, false, "the table appears only after the separator line is complete")
  assert.equal(table.thead.childNodes.length, 1)
  assert.equal(table.thead.childNodes[0], row)
  assert.equal(table.pendingHeader, null)
  const attrs = (cell: unknown): Record<string, string> => (cell as { attributes: Record<string, string> }).attributes
  assert.deepEqual([left, center, right].map((cell) => attrs(cell).style), [
    "text-align:left",
    "text-align:center",
    "text-align:right",
  ], "header cells commit with their final alignment, so they never move from left to center or right")
  const body = inkTableStartRow(doc, table)
  const cell = inkTablePipe(doc, table, false)
  cell.textContent = "1"
  inkTableFinishRow(doc, table)
  assert.equal(table.tbody?.childNodes[0], body)
  assert.equal(attrs(cell)["data-label"], "左")
  assert.equal(attrs(cell).style, "text-align:left")
})

test("a pipe line without a separator commits its header before showing a body row", () => {
  const doc = new FakeDocument()
  const table = createInkTable(doc, doc.createElement("div") as never)
  const row = inkTableStartRow(doc, table)
  const first = inkTablePipe(doc, table, true)
  first.textContent = "A"
  const second = inkTablePipe(doc, table, true)
  second.textContent = "B"
  inkTableFinishRow(doc, table)
  assert.equal(table.thead.childNodes.length, 0)
  inkTableCommitHeader(table)
  assert.equal(table.el.hidden, false)
  assert.equal(table.thead.childNodes.length, 1)
  assert.equal(table.thead.childNodes[0], row)
})

test("streaming tables and inline styles carry their final geometry from the first frame", () => {
  const styles = read("src/web/public/styles.css")
  const prose = read("src/web/public/prose.css")
  const toolStream = read("src/web/public/tool-stream.css")
  const inkProse = read("src/web/public/ink-prose.js")
  const inkInline = read("src/web/public/ink-inline.js")
  assert.match(styles, /\.row-body \{[^}]*letter-spacing: -0\.001em/, "letter-spacing keeps ink batch spans on the same greedy line breaks as plain text")
  assert.match(styles, /\.row-body table \{[^}]*table-layout: fixed/, "fixed table layout stops streaming pipe cells from reallocating column widths")
  assert.match(styles, /\.row-agent \.prose strong,\s*\.row-body \.prose \.ink-strong \{[^}]*font-weight: 640/, "pending bold in prose matches the closed strong weight")
  assert.match(styles, /\.row-body \.ink-strong \{[^}]*font-weight: 700/, "pending bold in table cells matches the default strong weight")
  assert.match(prose, /\.row-body :not\(pre\) > code,\s*\.row-body \.ink-code \{[^}]*white-space: pre-wrap;\s*overflow-wrap: anywhere/, "pending code wraps like the final code element")
  assert.match(toolStream, /\.row-thinking,\s*\.row-tool-stream \{[^}]*animation: none/, "live thinking and tool-stream rows never replay rv-rise")
  const timeline = read("src/web/public/timeline.js")
  assert.match(timeline, /node\.style\.animation = "none"/, "settled streaming agent and tool rows suppress rv-rise without leaving a snapshot class")
  assert.match(read("src/web/public/tool-stream.js"), /entry\.row\.style\.animation = "none"/, "upgraded tool placeholder keeps its row still without adding a class")
  assert.match(inkProse, /function pendingClasses\(block\)/, "ink batches compute the pending inline style class while a delimiter is still open")
  assert.match(inkProse, /clearPendingStyles/, "block and flush boundaries clear pending inline classes")
  assert.match(inkProse, /const styled = Boolean\(span\.classList &&/, "cleanup keeps styled ink spans instead of replacing them with fresh text nodes")
  assert.match(inkInline, /for \(const node of wrapper\.querySelectorAll\("\.ink-code"\)\)/, "closing inline code strips the pending class from the wrapped span")
  const queue = read("src/web/public/composer-queue.js")
  assert.match(queue, /const oldRow = entry\.record\.el/, "the server copy keeps the optimistic row node instead of replaying its entrance")
  assert.match(queue, /oldRow\.style\.animation = "none"/, "the confirmed row cancels the row animation instead of restarting rv-rise")
  assert.match(queue, /oldRow\.animate\(\[\{ transform: handoff\.transform \}, \{ transform: "none" \}\]/, "a mid-flight optimistic row hands its remaining transform off to WAAPI")
})

test("the pending inline style classes match strong, em, del and code geometry", () => {
  const inkProse = read("src/web/public/ink-prose.js")
  assert.match(inkProse, /entry\.kind === "strong" \? "ink-strong"/)
  assert.match(inkProse, /entry\.kind === "em" \? "ink-em"/)
  assert.match(inkProse, /entry\.kind === "del" \? "ink-del"/)
  assert.match(inkProse, /if \(inline\.code && !names\.includes\("ink-code"\)\) names\.push\("ink-code"\)/)
  const styles = read("src/web/public/styles.css")
  assert.match(styles, /\.row-body \.ink-em \{[^}]*font-style: italic/)
  assert.match(styles, /\.row-body \.ink-del \{[^}]*text-decoration: line-through/)
  assert.match(styles, /\.row-body p > code,\s*\.row-body p > \.ink-code \{[^}]*padding: 4px 8px/)
})
test("the live partial row carries its footer clock and quote control from the first frame", () => {
  const queue = read("src/web/public/composer-queue.js")
  const quoteCss = read("src/web/public/quote.css")
  const styles = read("src/web/public/styles.css")
  const toolStream = read("src/web/public/tool-stream.css")
  assert.match(queue, /function partialClockDate\(\)/, "the live row derives its clock before the logged event lands")
  assert.match(queue, /toDate\(state\.turn\.startedAt\)/, "the live clock prefers the authoritative turn timestamp")
  assert.match(queue, /placeQuoteClock\(row, time, \{\s*role: "assistant",\s*getText: \(\) => partialText\(\) \|\| revealText,?\s*\}\)/, "the live row mounts the shared clock and quote line with its streaming text")
  assert.match(quoteCss, /\.row-quote-btn \{[^}]*transition: background var\(--motion-fast\) ease, color var\(--motion-fast\) ease;/u, "the quote icon never fades through an opacity transition")
  assert.equal(/\.row-quote-btn \{[^}]*opacity:/u.test(quoteCss), false, "the quote icon stays fully opaque by default")
  assert.match(quoteCss, /\.row-quote-btn \{[^}]*color: var\(--fg-dim\)/u, "the quote icon keeps readable contrast")
  assert.match(styles, /\.row-time \{[^}]*color: var\(--fg-dim\)/u, "the footer clock keeps readable contrast")
  assert.match(toolStream, /\.row-partial,\s*\.row-partial-frozen\s*\{\s*animation: none;\s*\}/u, "the live row's real meta line replaces the reserved footer padding")
})

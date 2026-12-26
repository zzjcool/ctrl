import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { createDisclosure } from "../../src/web/public/disclosure.js"
import { moduleText } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const moduleSource = readFileSync(path.join(repoRoot, "src/web/public/focus-more.js"), "utf8")
  .replace(/^export /gm, "")
  .replace(/^import .*$/gm, "")

type Handler = (event?: unknown) => void

type Sync = (rows: Entry[], limit: number) => number

type Install = (node: FakeNode, rowOf: (entry: Entry) => FakeNode) => Sync | null

class FakeNode {
  readonly tagName: string
  className = ""
  hidden = false
  tabIndex = -1
  parentNode: FakeNode | null = null
  readonly dataset: Record<string, string> = {}
  readonly attributes: Record<string, string> = {}
  readonly children: FakeNode[] = []
  readonly handlers = new Map<string, Handler[]>()
  readonly styleProps = new Map<string, string>()
  private text = ""

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  get textContent(): string {
    return this.text
  }

  set textContent(value: string) {
    this.text = String(value)
    if (this.text === "") this.children.length = 0
  }

  get style(): { setProperty: (name: string, value: string) => void } {
    return {
      setProperty: (name: string, value: string) => {
        this.styleProps.set(name, value)
      },
    }
  }

  get nextSibling(): FakeNode | null {
    const parent = this.parentNode
    if (parent === null) return null
    const at = parent.children.indexOf(this)
    return at < 0 ? (parent.children[0] ?? null) : (parent.children[at + 1] ?? null)
  }

  appendChild(node: FakeNode): FakeNode {
    node.parentNode = this
    this.children.push(node)
    return node
  }

  append(...nodes: FakeNode[]): void {
    for (const node of nodes) this.appendChild(node)
  }

  insertBefore(node: FakeNode, reference: FakeNode | null): FakeNode {
    node.parentNode = this
    const at = reference === null ? -1 : this.children.indexOf(reference)
    if (at < 0) this.children.push(node)
    else this.children.splice(at, 0, node)
    return node
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = String(value)
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null
  }

  removeAttribute(name: string): void {
    delete this.attributes[name]
  }

  addEventListener(name: string, handler: Handler): void {
    const known = this.handlers.get(name) ?? []
    known.push(handler)
    this.handlers.set(name, known)
  }

  fire(name: string, event?: Record<string, unknown>): void {
    for (const handler of this.handlers.get(name) ?? []) handler(event)
  }
}

function makeEl(tag: string, className?: string, text?: string): FakeNode {
  const node = new FakeNode(tag)
  if (className !== undefined && className !== "") node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

const built = new Function("createDisclosure", "el", `${moduleSource}\nreturn { installFocusMore }`) as (
  createDisclosure: unknown,
  el: unknown,
) => { installFocusMore: Install }

const installFocusMore = built(createDisclosure, makeEl).installFocusMore

interface Entry {
  more?: boolean
  depth?: number
  item?: { id: string; jobs: Array<{ id: string }> }
}

function rowOf(entry: Entry): FakeNode {
  const row = new FakeNode("li")
  if (entry.more === true) {
    row.className = "focus-chain-more"
    return row
  }
  row.className = "focus-item"
  row.dataset.id = entry.item?.id ?? ""
  return row
}

function cutRows(count: number, plain: number): Entry[] {
  const rows: Entry[] = []
  for (let index = 0; index < count; index += 1) {
    const jobs = index === plain ? [] : [{ id: `job-${index}` }, { id: `job-${index}-second` }]
    rows.push({ item: { id: `foc-${String(index).padStart(2, "0")}`, jobs } })
  }
  return rows
}

interface Panel {
  host: FakeNode
  more: FakeNode
  list: FakeNode
  sync: Sync
}

function panel(): Panel {
  const host = new FakeNode("div")
  const more = host.appendChild(new FakeNode("p"))
  const empty = host.appendChild(new FakeNode("p"))
  const sync = installFocusMore(more, rowOf)
  assert.equal(typeof sync, "function", "the note is wired into a sync handle")
  const list = host.children[1]
  assert.equal(list.tagName, "UL", "the folded rows live in a list right after the note")
  assert.equal(host.children[2], empty, "the list is a sibling, not a wrapper around the note")
  return { host, more, list, sync: sync as Sync }
}

test("the focus note turns into a folded disclosure that starts closed", () => {
  const page = panel()
  assert.equal(page.more.getAttribute("role"), "button", "the note is a keyboard reachable control")
  assert.equal(page.more.tabIndex, 0, "the note joins the tab order")
  assert.equal(page.more.getAttribute("aria-controls"), "focus-more-list", "the control names the list it opens")
  assert.equal(page.more.getAttribute("aria-expanded"), "false", "the rows start folded")
  assert.equal(page.list.hidden, true, "the folded list is not painted")
  assert.equal(page.list.className, "focus-list", "the rows reuse the panel list look")
  assert.equal(page.list.getAttribute("id"), "focus-more-list")
  assert.deepEqual([...page.list.styleProps.keys()], [], "the list carries no inline height or overflow")
})

test("only the rows past the panel cap are drawn, and each carries a job handle", () => {
  const page = panel()
  assert.equal(page.sync(cutRows(13, 12), 10), 3, "three rows fall past the ten row cap")
  assert.equal(page.more.textContent, "还有 3 条", "the note says how many rows wait below")
  assert.equal(page.more.hidden, false, "the note shows up once rows are cut")
  assert.deepEqual(
    page.list.children.map((row) => row.dataset.id),
    ["foc-10", "foc-11", "foc-12"],
    "the drawn rows are the ones slice(0, 10) left out",
  )
  assert.deepEqual(
    page.list.children.map((row) => row.dataset.jobId),
    ["job-10", "job-11", undefined],
    "a row opens its first job in the drawer; a row without a job keeps no handle",
  )
  assert.equal(page.list.hidden, true, "filling the list does not unfold it")
})

test("Enter and Space both open the folded rows, a stray key does not", () => {
  const page = panel()
  page.sync(cutRows(13, 12), 10)
  page.more.fire("keydown", { key: "a" })
  assert.equal(page.more.getAttribute("aria-expanded"), "false", "a letter key leaves the fold alone")
  let prevented = 0
  page.more.fire("keydown", {
    key: "Enter",
    preventDefault: () => {
      prevented += 1
    },
  })
  assert.equal(prevented, 1, "the toggle key is consumed by the note")
  assert.equal(page.more.getAttribute("aria-expanded"), "true", "Enter unfolds the rows")
  assert.equal(page.list.hidden, false, "the unfolded rows are paint ready")
  assert.equal(page.list.getAttribute("data-disclosure-open"), "true")
  page.more.fire("keydown", { key: " ", preventDefault: () => {} })
  assert.equal(page.more.getAttribute("aria-expanded"), "false", "Space folds them back")
  assert.equal(page.list.hidden, true)
  page.more.fire("click", {})
  assert.equal(page.more.getAttribute("aria-expanded"), "true", "a pointer click still toggles the fold")
})

test("rows that fit again collapse the fold and clear the note", () => {
  const page = panel()
  page.sync(cutRows(13, 12), 10)
  page.more.fire("keydown", { key: "Enter" })
  assert.equal(page.list.hidden, false)
  assert.equal(page.sync(cutRows(10, 9), 10), 0, "a list inside the cap leaves nothing folded")
  assert.equal(page.more.textContent, "", "the note stops counting")
  assert.equal(page.more.hidden, true, "the note disappears")
  assert.equal(page.more.getAttribute("aria-expanded"), "false", "the fold is closed again")
  assert.equal(page.list.hidden, true)
  assert.deepEqual(page.list.children, [], "the stale rows are dropped")
})

test("a chain placeholder row renders without a job handle", () => {
  const page = panel()
  const rows: Entry[] = [...cutRows(10, 9), { more: true, depth: 2 }]
  assert.equal(page.sync(rows, 10), 1)
  assert.equal(page.list.children.length, 1)
  assert.equal(page.list.children[0].className, "focus-chain-more")
  assert.equal(page.list.children[0].dataset.jobId, undefined, "the placeholder is not a job row")
})

test("the panel draws only the capped window and hands the rest to the note", () => {
  const focus = moduleText("focus.js")
  assert.match(focus, /const limit = .*state\.workQueueLimit/u, "the panel cap follows the configured limit")
  assert.match(focus, /const shown = restRows\.slice\(0, limit\)/u, "the list still draws only the capped window")
  assert.match(focus, /els\.focusMore\?\.syncMore\?\.\(restRows, shown\.length\)/u, "the rows the window left out go to the note")
  assert.match(focus, /^installFocusMore\(els\.focusMore, /mu, "the note is wired once at module load")
})

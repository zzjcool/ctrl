import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { splitImageMarkers } from "../../src/web/public/images.js"
import { webDir } from "./app-source.ts"

const revealModule = readFileSync(path.join(webDir, "reveal.js"), "utf8")

function sliceModule(source: string, marker: string, until: string): string {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `reveal.js is missing ${marker}`)
  const end = source.indexOf(until, start)
  assert.ok(end > start, `reveal.js is missing ${until} after ${marker}`)
  return source.slice(start, end)
}

const revealSource = sliceModule(revealModule, "const REVEAL_RATE_WINDOW_MS", "\nexport {")

const MEDIA = "/root/.ctrl/agents/main/media/20261204T063442Z-a1b2c3.png"

interface FakeNode {
  tagName: string
  className: string
  children: FakeNode[]
  parentElement: FakeNode | null
  appendChild: (child: FakeNode) => FakeNode
  replaceChildren: (...nodes: FakeNode[]) => void
  remove: () => void
}

function fake(tag: string): FakeNode {
  const node = {
    tagName: tag.toUpperCase(),
    className: "",
    children: [] as FakeNode[],
    parentElement: null as FakeNode | null,
    appendChild(child: FakeNode): FakeNode {
      node.children.push(child)
      child.parentElement = node
      return child
    },
    replaceChildren(...nodes: FakeNode[]): void {
      for (const child of node.children) child.parentElement = null
      node.children = []
      for (const child of nodes) node.appendChild(child)
    },
    remove(): void {
      const parent = node.parentElement
      if (parent === null) return
      parent.children = parent.children.filter((child) => child !== node)
      node.parentElement = null
    },
  }
  return node
}

interface Partial {
  row: FakeNode
  body: FakeNode
}

interface RevealApi {
  revealPush: (text: string) => void
  revealShowAll: () => void
  revealPaint: () => void
}

interface Harness {
  partial: () => Partial
  api: RevealApi
  prose: string[]
  thumbs: string[]
  built: FakeNode[]
}

function harness(): Harness {
  const built: FakeNode[] = []
  const prose: string[] = []
  const thumbs: string[] = []
  const document = {
    visibilityState: "visible",
    createElement: (tag: string) => {
      const node = fake(tag)
      built.push(node)
      return node
    },
  }
  const window = {
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    matchMedia: () => ({ matches: false }),
  }
  const state: { partialEl: Partial | null } = { partialEl: null }
  const renderProse = (container: FakeNode, text: string) => {
    prose.push(String(text))
    container.replaceChildren()
  }
  const imageThumb = (file: string) => {
    thumbs.push(String(file))
    return fake("a")
  }
  const factory = new Function(
    "state",
    "window",
    "document",
    "renderProse",
    "console",
    "splitImageMarkers",
    "imageThumb",
    `${revealSource}\nreturn { revealPush, revealShowAll, revealPaint }`,
  ) as (
    state: unknown,
    window: unknown,
    document: unknown,
    prose: unknown,
    logger: unknown,
    split: unknown,
    thumb: unknown,
  ) => RevealApi
  const api = factory(state, window, document, renderProse, console, splitImageMarkers, imageThumb)
  return {
    built,
    prose,
    thumbs,
    api,
    partial: () => {
      const row = fake("div")
      const body = fake("div")
      row.appendChild(body)
      const next = { row, body }
      state.partialEl = next
      return next
    },
  }
}

function paint(ui: Harness, text: string): void {
  ui.api.revealPush(text)
  ui.api.revealShowAll()
}

function strip(partial: Partial): FakeNode | undefined {
  return partial.row.children.find((child) => child.className === "user-images")
}

test("a delta without a marker spends the plain renderProse path and builds nothing", () => {
  const ui = harness()
  const partial = ui.partial()
  paint(ui, "hello there")
  assert.deepEqual(ui.prose, ["hello there"], "the text reaches renderProse unchanged")
  assert.equal(ui.built.length, 0, "a delta carrying no marker must not touch the DOM builder")
  assert.equal(ui.thumbs.length, 0)
  assert.equal(partial.row.children.length, 1, "the row keeps its body and grows no strip")

  paint(ui, "hello there, still no marker")
  assert.deepEqual(ui.prose, ["hello there", "hello there, still no marker"])
  assert.equal(ui.built.length, 0, "the cheap check runs before the splitter")
})

test("a delta carrying a complete marker paints a thumbnail after the prose", () => {
  const ui = harness()
  const partial = ui.partial()
  paint(ui, `看这张 [image:${MEDIA}]`)
  assert.deepEqual(ui.prose, ["看这张"], "the prose keeps the words and drops the marker")
  const painted = strip(partial)
  assert.ok(painted, "the row grows a .user-images strip")
  assert.equal(partial.row.children[partial.row.children.length - 1], painted, "the strip sits after the body")
  assert.equal(painted.children.length, 1)
  assert.equal(painted.children[0].tagName, "A", "the strip holds the shared thumbnail builder's node")
  assert.deepEqual(ui.thumbs, [MEDIA], "the marker path goes to the one imageThumb builder")
})

test("a marker split by the reveal stays text until its closing bracket arrives", () => {
  const ui = harness()
  const partial = ui.partial()
  assert.doesNotThrow(() => paint(ui, "看这张 [image:20261204T0634"))
  assert.deepEqual(ui.prose, ["看这张 [image:20261204T0634"], "the half marker renders as plain characters")
  assert.equal(strip(partial), undefined, "an unclosed marker is not a thumbnail yet")
  assert.equal(ui.thumbs.length, 0)

  paint(ui, `看这张 [image:${MEDIA}]`)
  assert.deepEqual(ui.prose[1], "看这张", "the frame that closes the marker drops it from the prose")
  assert.deepEqual(ui.thumbs, [MEDIA], "and turns it into the thumbnail")
})

test("a marker that stays put across deltas reuses its strip instead of rebuilding it", () => {
  const ui = harness()
  const partial = ui.partial()
  paint(ui, `看这张 [image:${MEDIA}]`)
  const first = strip(partial)
  assert.ok(first)
  const thumb = first.children[0]

  paint(ui, `看这张 [image:${MEDIA}] 很漂亮`)
  paint(ui, `看这张 [image:${MEDIA}] 很漂亮，真的`)
  assert.deepEqual(ui.thumbs, [MEDIA], "the same marker set is spent once")
  assert.equal(strip(partial), first, "the strip object survives every later frame")
  assert.equal(first.children[0], thumb, "the picture is not reloaded per delta")
  assert.equal(ui.prose[ui.prose.length - 1], "看这张 很漂亮，真的", "the prose keeps growing")
})

test("an answer that loses its marker drops the strip with it", () => {
  const ui = harness()
  const partial = ui.partial()
  paint(ui, `看这张 [image:${MEDIA}]`)
  assert.ok(strip(partial))
  paint(ui, "看这张")
  assert.equal(strip(partial), undefined, "a marker that is gone takes its strip with it")
  assert.equal(partial.row.children.length, 1, "only the body is left in the row")
})

test("reveal.js imports the shared marker splitter and thumbnail builder", () => {
  assert.match(revealModule, /import \{ splitImageMarkers \} from "\.\/images\.js"/)
  assert.match(revealModule, /import \{ imageThumb \} from "\.\/cards\.js"/)
  assert.equal(
    revealModule.includes('createElement("img")'),
    false,
    "the reveal must not grow a second picture builder",
  )
  assert.equal(revealModule.includes("function imageThumb"), false)
  assert.equal(revealModule.includes("function splitImageMarkers"), false)
})

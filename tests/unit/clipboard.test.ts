import assert from "node:assert/strict"
import { test } from "node:test"

const COPY_FILE = new URL("../../src/web/public/clipboard.js", import.meta.url).href
const clipboard = (await import(COPY_FILE)) as {
  copyText: (text: string, options?: Record<string, unknown>) => Promise<{ ok: boolean; method: string | null; error: unknown }>
  legacyCopyText: (text: string, options?: Record<string, unknown>) => boolean
}

class FakeRange {
  readonly start: number
  readonly end: number

  constructor(start: number, end: number) {
    this.start = start
    this.end = end
  }

  cloneRange(): FakeRange {
    return new FakeRange(this.start, this.end)
  }
}

class FakeSelection {
  ranges: FakeRange[] = []

  get rangeCount(): number {
    return this.ranges.length
  }

  getRangeAt(index: number): FakeRange {
    return this.ranges[index] as FakeRange
  }

  removeAllRanges(): void {
    this.ranges = []
  }

  addRange(range: FakeRange): void {
    this.ranges.push(range)
  }
}

class FakeProxy {
  nodeType = 1
  tagName: string
  className = ""
  value = ""
  attributes = new Map<string, string>()
  parentNode: FakeDoc | null = null
  focused: Array<unknown> = []
  selected = 0
  selectionRange: [number, number] | null = null
  removed = 0

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  focus(options?: unknown): void {
    this.focused.push(options)
  }

  select(): void {
    this.selected += 1
  }

  setSelectionRange(start: number, end: number): void {
    this.selectionRange = [start, end]
  }

  remove(): void {
    this.removed += 1
    if (this.parentNode) this.parentNode.body.children = this.parentNode.body.children.filter((node) => node !== this)
    this.parentNode = null
  }
}

class FakeBody {
  children: FakeProxy[] = []
  ownerDocument: FakeDoc | null = null
  scrollTop = 0
  scrollLeft = 0

  appendChild(node: FakeProxy): FakeProxy {
    node.parentNode = this.ownerDocument
    this.children.push(node)
    return node
  }
}

class FakeDoc {
  body = new FakeBody()
  activeElement: Record<string, any> | null = null
  created: FakeProxy[] = []
  execCalls = 0
  execResult = true
  selection = new FakeSelection()
  defaultView: FakeWindow | null = null
  scrollingElement = { scrollTop: 0, scrollLeft: 0 }

  constructor() {
    this.body.ownerDocument = this
  }

  createElement(tag: string): FakeProxy {
    const node = new FakeProxy(tag)
    this.created.push(node)
    return node
  }

  getSelection(): FakeSelection {
    return this.selection
  }

  execCommand(command: string): boolean {
    assert.equal(command, "copy")
    this.execCalls += 1
    return this.execResult
  }
}

class FakeWindow {
  navigator: Record<string, any> = {}
  isSecureContext = true
  scrollX = 0
  scrollY = 500
  scrollToCalls: Array<[number, number]> = []
  private readonly doc: FakeDoc

  constructor(doc: FakeDoc) {
    this.doc = doc
  }

  getSelection(): FakeSelection {
    return this.doc.selection
  }

  scrollTo(x: number, y: number): void {
    this.scrollToCalls.push([x, y])
    this.scrollX = x
    this.scrollY = y
  }
}

function makeEnv(options: { clipboard?: unknown; secure?: boolean; exec?: boolean } = {}) {
  const doc = new FakeDoc()
  const win = new FakeWindow(doc)
  doc.defaultView = win
  win.isSecureContext = options.secure !== false
  if ("clipboard" in options) win.navigator.clipboard = options.clipboard
  doc.execResult = options.exec !== false
  const active = {
    textContent: "复制",
    scrollTop: 240,
    scrollLeft: 12,
    focused: 0,
    focus(options?: unknown): void {
      this.focused += 1
      void options
      doc.activeElement = active as unknown as Record<string, any>
    },
  }
  doc.activeElement = active
  doc.scrollingElement.scrollTop = 240
  doc.selection.addRange(new FakeRange(2, 5))
  return { doc, win, active }
}

const EXACT = `  leading spaces  \n${"T".repeat(64)}\n\ntrail  \n`

test("clipboard api writes the exact text and avoids the fallback", async () => {
  const writes: string[] = []
  const env = makeEnv({ clipboard: { writeText: async (text: string) => { writes.push(text) } } })
  const result = await clipboard.copyText(EXACT, { document: env.doc, window: env.win })
  assert.equal(result.ok, true)
  assert.equal(result.method, "clipboard")
  assert.deepEqual(writes, [EXACT])
  assert.equal(env.doc.created.length, 0)
  assert.equal(env.doc.execCalls, 0)
  assert.equal(env.active.focused, 0)
})

test("missing clipboard falls back to a fixed readonly textarea and restores focus, selection and scroll", async () => {
  const env = makeEnv({ exec: true })
  const originalExec = env.doc.execCommand.bind(env.doc)
  const observed: FakeProxy[] = []
  env.doc.execCommand = (command: string) => {
    const area = env.doc.created[0] as FakeProxy
    observed.push(area)
    assert.equal(command, "copy")
    assert.equal(area.tagName, "TEXTAREA")
    assert.equal(area.className, "copy-input")
    assert.equal(area.value, EXACT)
    assert.equal(area.getAttribute("readonly"), "")
    assert.equal(area.getAttribute("aria-hidden"), "true")
    assert.equal(area.getAttribute("tabindex"), "-1")
    assert.deepEqual(area.focused, [{ preventScroll: true }])
    assert.equal(area.selected, 1)
    assert.deepEqual(area.selectionRange, [0, EXACT.length])
    assert.equal(env.doc.body.children.includes(area), true)
    env.doc.activeElement = area as unknown as Record<string, any>
    env.win.scrollY = 900
    env.doc.scrollingElement.scrollTop = 120
    return originalExec(command)
  }
  const result = await clipboard.copyText(EXACT, { document: env.doc, window: env.win })
  assert.equal(result.ok, true)
  assert.equal(result.method, "execCommand")
  assert.equal(observed.length, 1)
  assert.equal(env.doc.execCalls, 1)
  assert.equal(observed[0]?.removed, 1)
  assert.deepEqual(env.doc.body.children, [])
  assert.equal(env.doc.activeElement, env.active)
  assert.equal(env.active.focused, 1)
  assert.equal(env.doc.selection.rangeCount, 1)
  assert.deepEqual(env.doc.selection.ranges[0], new FakeRange(2, 5))
  assert.equal(env.win.scrollY, 500)
  assert.deepEqual(env.win.scrollToCalls, [[0, 500]])
  assert.equal(env.doc.scrollingElement.scrollTop, 240)
  assert.equal(env.active.scrollTop, 240)
})

test("rejected writeText falls back to execCommand and keeps the rejection", async () => {
  const env = makeEnv({
    clipboard: {
      writeText: async () => {
        throw new Error("denied")
      },
    },
    exec: true,
  })
  const result = await clipboard.copyText(EXACT, { document: env.doc, window: env.win })
  assert.equal(result.ok, true)
  assert.equal(result.method, "execCommand")
  assert.equal(result.error instanceof Error && result.error.message === "denied", true, "the original rejection is kept")
  assert.equal(env.doc.created.length, 1)
  assert.equal(env.doc.created[0]?.value, EXACT)
  assert.equal(env.doc.execCalls, 1)
  assert.deepEqual(env.doc.body.children, [])
  assert.equal(env.doc.activeElement, env.active)
})

test("insecure contexts skip the clipboard api and use the synchronous fallback", async () => {
  let apiCalls = 0
  const env = makeEnv({
    clipboard: {
      writeText: async () => {
        apiCalls += 1
      },
    },
    secure: false,
    exec: true,
  })
  const result = await clipboard.copyText(EXACT, { document: env.doc, window: env.win })
  assert.equal(result.ok, true)
  assert.equal(result.method, "execCommand")
  assert.equal(apiCalls, 0)
  assert.equal(env.doc.execCalls, 1)
  assert.equal(env.doc.created[0]?.value, EXACT)
})

test("failed fallback returns false without throwing and always restores state", async () => {
  const env = makeEnv({
    clipboard: {
      writeText: async () => {
        throw new Error("nope")
      },
    },
    exec: false,
  })
  const result = await clipboard.copyText("x", { document: env.doc, window: env.win })
  assert.equal(result.ok, false)
  assert.equal(result.method, null)
  assert.equal(result.error instanceof Error && result.error.message === "nope", true)
  assert.equal(env.doc.execCalls, 1)
  assert.equal(env.doc.created[0]?.removed, 1)
  assert.deepEqual(env.doc.body.children, [])
  assert.equal(env.doc.activeElement, env.active)
  assert.equal(env.active.focused, 1)
  assert.equal(env.doc.selection.rangeCount, 1)
})

test("missing document body or execCommand returns false", async () => {
  const noBody = makeEnv({ exec: true })
  noBody.doc.body = { children: [], appendChild: () => { throw new Error("should not append") } } as unknown as FakeBody
  assert.equal(await clipboard.copyText("x", { document: noBody.doc, window: noBody.win }).then((result) => result.ok), false)
  const noExec = makeEnv({ exec: true })
  ;(noExec.doc as unknown as Record<string, unknown>).execCommand = undefined
  assert.equal(clipboard.legacyCopyText("x", { document: noExec.doc, window: noExec.win }), false)
})

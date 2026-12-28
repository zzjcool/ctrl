import assert from "node:assert/strict"
import { afterEach, test } from "node:test"

type Handler = (event?: any) => any

interface KeyEvent {
  key: string
  shiftKey: boolean
  defaultPrevented: boolean
  preventDefault: () => void
}

class FakeNode {
  tagName: string
  className = ""
  textContent = ""
  innerHTML = ""
  id = ""
  type = ""
  disabled = false
  hidden = false
  isConnected = true
  parentElement: FakeNode | null = null
  children: FakeNode[] = []
  attributes = new Map<string, string>()
  handlers = new Map<string, Handler[]>()
  style: Record<string, string> = {}
  focused = 0
  view: FakeDocument | null = null

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  setAttribute(name: string, value: unknown): void {
    this.attributes.set(name, String(value))
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name)
  }

  addEventListener(type: string, handler: Handler): void {
    const list = this.handlers.get(type) ?? []
    list.push(handler)
    this.handlers.set(type, list)
  }

  removeEventListener(type: string, handler: Handler): void {
    const list = this.handlers.get(type) ?? []
    this.handlers.set(
      type,
      list.filter((entry) => entry !== handler),
    )
  }

  append(...nodes: FakeNode[]): void {
    for (const node of nodes) {
      node.parentElement = this
      node.isConnected = true
      this.children.push(node)
    }
  }

  appendChild(node: FakeNode): FakeNode {
    this.append(node)
    return node
  }

  remove(): void {
    if (this.parentElement === null) return
    this.parentElement.children = this.parentElement.children.filter((child) => child !== this)
    this.parentElement = null
    this.isConnected = false
  }

  focus(): void {
    this.focused += 1
    if (this.view) this.view.activeElement = this
  }

  fire(type: string, event?: any): void {
    for (const handler of [...(this.handlers.get(type) ?? [])]) handler(event)
  }
}

class FakeDocument {
  body: FakeNode | null
  activeElement: FakeNode | null = null
  keys: Array<{ handler: Handler; capture: boolean }> = []

  constructor() {
    this.body = new FakeNode("body")
  }

  createElement(tag: string): FakeNode {
    const node = new FakeNode(tag)
    node.view = this
    return node
  }

  addEventListener(type: string, handler: Handler, capture = false): void {
    if (type !== "keydown") return
    this.keys.push({ handler, capture })
  }

  removeEventListener(type: string, handler: Handler, capture = false): void {
    if (type !== "keydown") return
    const at = this.keys.findIndex((entry) => entry.handler === handler && entry.capture === capture)
    if (at >= 0) this.keys.splice(at, 1)
  }

  pressKey(key: string, shiftKey = false): KeyEvent {
    const event: KeyEvent = {
      key,
      shiftKey,
      defaultPrevented: false,
      preventDefault: () => {
        event.defaultPrevented = true
      },
    }
    for (const entry of [...this.keys]) entry.handler(event)
    return event
  }
}

interface FakeWindow {
  setTimeout: (fn: () => void, ms: number) => number
  clearTimeout: (id: number) => void
  runAll: () => void
  pending: () => number
  delays: () => number[]
}

function makeWindow(): FakeWindow {
  const timers = new Map<number, { fn: () => void; ms: number }>()
  let next = 1
  return {
    setTimeout: (fn, ms) => {
      const id = next
      next += 1
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout: (id) => {
      timers.delete(id)
    },
    runAll: () => {
      for (const [id, timer] of [...timers]) {
        timers.delete(id)
        timer.fn()
      }
    },
    pending: () => timers.size,
    delays: () => [...timers.values()].map((timer) => timer.ms),
  }
}

type ModuleApi = {
  openToolDetail: (card: Record<string, any>, trigger?: any) => FakeNode | null
  closeToolDetail: () => void
  isToolDetailOpen: () => boolean
}

const detail = (await import(new URL("../../src/web/public/tool-card-detail.js", import.meta.url).href)) as ModuleApi
let cleanups: Array<() => void> = []

function stubGlobal(name: string, value: unknown): void {
  const scope = globalThis as unknown as Record<string, unknown>
  const descriptor = Object.getOwnPropertyDescriptor(scope, name)
  cleanups.push(() => {
    if (descriptor) Object.defineProperty(scope, name, descriptor)
    else Reflect.deleteProperty(scope, name)
  })
  Object.defineProperty(scope, name, { value, configurable: true, writable: true })
}

function removeGlobal(name: string): void {
  const scope = globalThis as unknown as Record<string, unknown>
  const descriptor = Object.getOwnPropertyDescriptor(scope, name)
  cleanups.push(() => {
    if (descriptor) Object.defineProperty(scope, name, descriptor)
    else Reflect.deleteProperty(scope, name)
  })
  Reflect.deleteProperty(scope, name)
}

interface DomOptions {
  body?: boolean
  clipboard?: unknown
  win?: FakeWindow
}

function installDom(options: DomOptions = {}): { doc: FakeDocument; win: FakeWindow } {
  const doc = new FakeDocument()
  if (options.body === false) doc.body = null
  const win = options.win ?? makeWindow()
  const clipboard = "clipboard" in options ? options.clipboard : { writeText: async () => undefined }
  stubGlobal("document", doc)
  stubGlobal("window", win)
  stubGlobal("navigator", { clipboard })
  return { doc, win }
}

afterEach(() => {
  detail.closeToolDetail()
  for (const run of cleanups.reverse()) run()
  cleanups = []
})

function bodyOf(doc: FakeDocument): FakeNode {
  const body = doc.body
  assert.ok(body !== null, "the fake document needs a body")
  return body
}

function allNodes(root: FakeNode): FakeNode[] {
  const found: FakeNode[] = [root]
  for (const child of root.children) found.push(...allNodes(child))
  return found
}

function byClass(root: FakeNode, name: string): FakeNode[] {
  return allNodes(root).filter((node) => node.className.split(/\s+/).includes(name))
}

function one(root: FakeNode, name: string): FakeNode {
  const found = byClass(root, name)
  assert.ok(found.length > 0, `missing .${name}`)
  return found[0] as FakeNode
}

function click(node: FakeNode, target: FakeNode = node): void {
  node.fire("click", { target })
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

function makeCard(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    nameEl: { textContent: "exec" },
    stateEl: { textContent: "已完成" },
    durEl: { getAttribute: (name: string) => (name === "data-text" ? "0.8s" : null), textContent: "fallback" },
    metaEl: { textContent: "命令 · 2 行" },
    argsFullText: '{"cmd":"ls"}',
    outputFullText: "file.txt",
    root: { dataset: { state: "done" } },
    ...overrides,
  }
}

function blockFor(dialog: FakeNode, label: string): { labelEl: FakeNode; pre: FakeNode } {
  const blocks = byClass(dialog, "tool-detail-block")
  const block = blocks.find((entry) => one(entry, "tool-detail-label").textContent === label)
  assert.ok(block !== undefined, `missing block ${label}`)
  const found = block as FakeNode
  return { labelEl: one(found, "tool-detail-label"), pre: one(found, "tool-detail-pre") }
}

test("opening builds a labelled dialog with metadata, arguments and output", () => {
  const { doc } = installDom()
  const trigger = doc.createElement("button")
  bodyOf(doc).append(trigger)
  const dialog = detail.openToolDetail(makeCard(), trigger)
  assert.ok(dialog !== null)
  assert.equal(detail.isToolDetailOpen(), true)
  assert.equal(dialog.getAttribute("role"), "dialog")
  assert.equal(dialog.getAttribute("aria-modal"), "true")
  assert.equal(dialog.getAttribute("aria-labelledby"), "tool-detail-title")
  assert.equal(dialog.getAttribute("tabindex"), "-1")
  const title = one(dialog, "tool-detail-title")
  assert.equal(title.id, "tool-detail-title")
  assert.equal(title.getAttribute("id"), "tool-detail-title")
  assert.equal(title.textContent, "exec · 详情")
  const close = one(dialog, "tool-detail-close")
  assert.equal(close.getAttribute("aria-label"), "关闭详情")
  assert.equal(close.getAttribute("type"), "button")
  assert.ok(close.innerHTML.includes("svg"), "the close button carries the iconMarkup x icon")
  const meta = one(dialog, "tool-detail-meta")
  assert.deepEqual(
    meta.children.map((child) => child.textContent),
    ["exec", "已完成", "0.8s", "命令 · 2 行"],
  )
  assert.equal(blockFor(dialog, "参数").pre.textContent, '{"cmd":"ls"}')
  assert.equal(blockFor(dialog, "输出").pre.textContent, "file.txt")
  assert.equal(one(bodyOf(doc), "tool-detail-overlay").parentElement, bodyOf(doc))
  assert.equal(doc.activeElement, close, "opening puts focus on the close button")
})

test("failure labels the output block as error and preview files get their own block", () => {
  const { doc } = installDom()
  const card = makeCard({
    root: { dataset: { state: "fail" } },
    outputFullText: "boom",
    previewName: "shot.png",
    previewPath: "/tmp/shot.png",
  })
  const dialog = detail.openToolDetail(card)
  assert.ok(dialog !== null)
  const labels = byClass(dialog, "tool-detail-block").map((block) => one(block, "tool-detail-label").textContent)
  assert.deepEqual(labels, ["参数", "错误", "预览文件"])
  assert.equal(blockFor(dialog, "错误").pre.textContent, "boom")
  assert.equal(blockFor(dialog, "预览文件").pre.textContent, "/tmp/shot.png")
  detail.closeToolDetail()
  const fallback = detail.openToolDetail(makeCard({ imageFile: "pic.jpg", imageSource: "/var/pic.jpg" }))
  assert.ok(fallback !== null)
  assert.equal(blockFor(fallback, "预览文件").pre.textContent, "/var/pic.jpg")
  detail.closeToolDetail()
  const named = detail.openToolDetail(makeCard({ previewFile: "plain.gif" }))
  assert.ok(named !== null)
  assert.equal(blockFor(named, "预览文件").pre.textContent, "plain.gif")
})

test("empty arguments and output show placeholders while empty metadata is skipped", () => {
  const { doc } = installDom()
  const card = makeCard({
    nameEl: { textContent: "" },
    name: "",
    stateEl: { textContent: "" },
    durEl: { getAttribute: () => null, textContent: "" },
    metaEl: { textContent: "" },
    argsFullText: "",
    outputFullText: "",
  })
  const dialog = detail.openToolDetail(card)
  assert.ok(dialog !== null)
  assert.equal(one(dialog, "tool-detail-title").textContent, "tool · 详情")
  assert.deepEqual(
    one(dialog, "tool-detail-meta").children.map((child) => child.textContent),
    ["tool"],
  )
  assert.equal(blockFor(dialog, "参数").pre.textContent, "（无参数）")
  assert.equal(blockFor(dialog, "输出").pre.textContent, "（无输出）")
  assert.equal(byClass(dialog, "tool-detail-block").length, 2)
})

test("the two action buttons copy their full text and restore their labels", async () => {
  const writes: string[] = []
  const { doc, win } = installDom({
    clipboard: {
      writeText: async (text: string) => {
        writes.push(text)
      },
    },
  })
  const dialog = detail.openToolDetail(makeCard())
  assert.ok(dialog !== null)
  const buttons = byClass(dialog, "tool-detail-action")
  assert.equal(buttons.length, 2)
  const copyArgs = buttons[0] as FakeNode
  const copyOutput = buttons[1] as FakeNode
  assert.equal(copyArgs.textContent, "复制参数")
  assert.equal(copyOutput.textContent, "复制输出")
  assert.ok(copyOutput.className.split(/\s+/).includes("tool-detail-action-primary"))
  click(copyArgs)
  await flush()
  assert.deepEqual(writes, ['{"cmd":"ls"}'])
  assert.equal(copyArgs.textContent, "已复制")
  assert.deepEqual(win.delays(), [1200])
  win.runAll()
  assert.equal(copyArgs.textContent, "复制参数")
  click(copyOutput)
  await flush()
  assert.deepEqual(writes, ['{"cmd":"ls"}', "file.txt"])
  assert.equal(copyOutput.textContent, "已复制")
  detail.closeToolDetail()
  assert.equal(win.pending(), 0, "closing clears the label restore timer")
})

test("copy failures label failed and restore, and a missing clipboard does not throw", async () => {
  const { doc, win } = installDom({
    clipboard: {
      writeText: async () => {
        throw new Error("denied")
      },
    },
  })
  const dialog = detail.openToolDetail(makeCard())
  assert.ok(dialog !== null)
  const copyArgs = byClass(dialog, "tool-detail-action")[0] as FakeNode
  assert.doesNotThrow(() => click(copyArgs))
  await flush()
  assert.equal(copyArgs.textContent, "复制失败")
  assert.deepEqual(win.delays(), [1200])
  win.runAll()
  assert.equal(copyArgs.textContent, "复制参数")
  detail.closeToolDetail()
  stubGlobal("navigator", { clipboard: {} })
  const second = detail.openToolDetail(makeCard())
  assert.ok(second !== null)
  const copyOutput = byClass(second, "tool-detail-action")[1] as FakeNode
  assert.doesNotThrow(() => click(copyOutput))
  await flush()
  assert.equal(copyOutput.textContent, "复制失败")
  assert.equal(doc.activeElement, one(second, "tool-detail-close"))
  detail.closeToolDetail()
})

test("Escape prevents default, closes the overlay, detaches keydown and restores focus", () => {
  const { doc } = installDom()
  const trigger = doc.createElement("button")
  bodyOf(doc).append(trigger)
  detail.openToolDetail(makeCard(), trigger)
  assert.equal(doc.keys.length, 1)
  const event = doc.pressKey("Escape")
  assert.equal(event.defaultPrevented, true)
  assert.equal(detail.isToolDetailOpen(), false)
  assert.equal(byClass(bodyOf(doc), "tool-detail-overlay").length, 0)
  assert.equal(doc.keys.length, 0)
  assert.equal(doc.activeElement, trigger)
  assert.equal(trigger.focused, 1)
})

test("overlay clicks close only on the overlay itself and the close button closes", () => {
  const { doc } = installDom()
  const dialog = detail.openToolDetail(makeCard())
  assert.ok(dialog !== null)
  const overlay = one(bodyOf(doc), "tool-detail-overlay")
  click(overlay, dialog)
  assert.equal(detail.isToolDetailOpen(), true, "clicks inside the dialog do not dismiss it")
  click(overlay, overlay)
  assert.equal(detail.isToolDetailOpen(), false)
  assert.equal(byClass(bodyOf(doc), "tool-detail-overlay").length, 0)
  const second = detail.openToolDetail(makeCard())
  assert.ok(second !== null)
  click(one(second, "tool-detail-close"))
  assert.equal(detail.isToolDetailOpen(), false)
  assert.equal(byClass(bodyOf(doc), "tool-detail-overlay").length, 0)
})

test("Tab and Shift+Tab cycle through the dialog's enabled visible controls", () => {
  const { doc } = installDom()
  const dialog = detail.openToolDetail(makeCard())
  assert.ok(dialog !== null)
  const close = one(dialog, "tool-detail-close")
  const buttons = byClass(dialog, "tool-detail-action")
  const copyArgs = buttons[0] as FakeNode
  const copyOutput = buttons[1] as FakeNode
  doc.activeElement = copyOutput
  const forward = doc.pressKey("Tab")
  assert.equal(forward.defaultPrevented, true)
  assert.equal(doc.activeElement, close)
  doc.activeElement = close
  const backward = doc.pressKey("Tab", true)
  assert.equal(backward.defaultPrevented, true)
  assert.equal(doc.activeElement, copyOutput)
  doc.activeElement = copyArgs
  const middle = doc.pressKey("Tab")
  assert.equal(middle.defaultPrevented, false)
  assert.equal(doc.activeElement, copyArgs)
  close.disabled = true
  copyArgs.setAttribute("hidden", "")
  doc.activeElement = copyOutput
  const filtered = doc.pressKey("Tab")
  assert.equal(filtered.defaultPrevented, true)
  assert.equal(doc.activeElement, copyOutput, "disabled and hidden controls are skipped")
  assert.ok(copyOutput.focused > 1)
})

test("closing returns focus to the trigger or activeElement when still connected", () => {
  const { doc } = installDom()
  const body = bodyOf(doc)
  const trigger = doc.createElement("button")
  body.append(trigger)
  detail.openToolDetail(makeCard(), trigger)
  detail.closeToolDetail()
  assert.equal(doc.activeElement, trigger)
  assert.equal(trigger.focused, 1)
  const fallback = doc.createElement("button")
  body.append(fallback)
  doc.activeElement = fallback
  detail.openToolDetail(makeCard())
  detail.closeToolDetail()
  assert.equal(doc.activeElement, fallback)
  assert.equal(fallback.focused, 1)
  const gone = doc.createElement("button")
  body.append(gone)
  detail.openToolDetail(makeCard(), gone)
  gone.remove()
  detail.closeToolDetail()
  assert.equal(gone.focused, 0, "a disconnected trigger is not focused")
})

test("reopening replaces the old overlay and keeps one dialog in the document", () => {
  const { doc } = installDom()
  const body = bodyOf(doc)
  const trigger1 = doc.createElement("button")
  const trigger2 = doc.createElement("button")
  body.append(trigger1, trigger2)
  const first = detail.openToolDetail(makeCard(), trigger1)
  assert.ok(first !== null)
  const second = detail.openToolDetail(makeCard({ nameEl: { textContent: "read" } }), trigger2)
  assert.ok(second !== null)
  assert.notEqual(first, second)
  assert.equal(byClass(body, "tool-detail-overlay").length, 1)
  assert.equal(detail.isToolDetailOpen(), true)
  assert.equal(one(second, "tool-detail-title").textContent, "read · 详情")
  assert.ok(trigger1.focused >= 1, "closing the old dialog restored its trigger")
  detail.closeToolDetail()
  assert.equal(doc.activeElement, trigger2)
  assert.equal(trigger2.focused, 1)
  assert.equal(byClass(body, "tool-detail-overlay").length, 0)
})

test("without a document or body opening returns null without throwing", () => {
  removeGlobal("document")
  assert.equal(detail.openToolDetail(makeCard()), null)
  assert.equal(detail.isToolDetailOpen(), false)
  assert.doesNotThrow(() => detail.closeToolDetail())
  const { doc } = installDom({ body: false })
  assert.equal(doc.body, null)
  assert.equal(detail.openToolDetail(makeCard()), null)
  assert.equal(detail.isToolDetailOpen(), false)
})

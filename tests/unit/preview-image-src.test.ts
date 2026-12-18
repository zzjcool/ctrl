import assert from "node:assert/strict"
import { test } from "node:test"
import { mediaUrl } from "../../src/web/public/images.js"
import { closePreview, previewClick, previewPaint } from "../../src/web/public/preview.js"

const SHOT_A = "/tmp/x/20240304T060708Z-abcdef.jpg"
const SHOT_B = "/tmp/x/20240304T060709Z-abcdef.png"
const SHOT_C = "/tmp/x/20240304T060710Z-abcdef.webp"
const SHOT_D = "/tmp/x/20240304T060711Z-abcdef.jpeg"

class FakeClassList {
  readonly names = new Set<string>()

  add(...names: string[]): void {
    for (const name of names) this.names.add(name)
  }

  remove(...names: string[]): void {
    for (const name of names) this.names.delete(name)
  }

  contains(name: string): boolean {
    return this.names.has(name)
  }

  toggle(name: string, force?: boolean): boolean {
    if (force === true) this.names.add(name)
    else if (force === false) this.names.delete(name)
    else if (this.names.has(name)) this.names.delete(name)
    else this.names.add(name)
    return this.names.has(name)
  }
}

class FakeEl {
  readonly attributes = new Map<string, string>()
  readonly children: FakeEl[] = []
  readonly classList = new FakeClassList()
  readonly listeners = new Map<string, Array<(event: unknown) => void>>()
  readonly tagName: string
  ownerDocument: FakeDocument | null = null
  parent: FakeEl | null = null
  className = ""
  hidden = false
  focused = false
  private text = ""

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  get src(): string {
    const raw = this.attributes.get("src") ?? ""
    return raw === "" ? "" : `http://127.0.0.1:1${raw}`
  }

  set src(value: string) {
    this.attributes.set("src", String(value))
  }

  get innerHTML(): string {
    return this.text
  }

  set innerHTML(value: string) {
    this.children.length = 0
    this.text = String(value ?? "")
  }

  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join("")
  }

  set textContent(value: string) {
    this.children.length = 0
    this.text = String(value)
  }

  get id(): string {
    return this.attributes.get("id") ?? ""
  }

  set id(value: string) {
    this.attributes.set("id", value)
  }

  addEventListener(name: string, handler: (event: unknown) => void): void {
    const list = this.listeners.get(name) ?? []
    list.push(handler)
    this.listeners.set(name, list)
  }

  dispatch(name: string, event: Record<string, unknown>): void {
    for (const handler of this.listeners.get(name) ?? []) handler(event)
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

  appendChild(node: FakeEl): FakeEl {
    node.parent = this
    node.ownerDocument = this.ownerDocument
    this.children.push(node)
    return node
  }

  replaceChild(node: FakeEl, reference: FakeEl): FakeEl {
    const at = this.children.indexOf(reference)
    if (at < 0) return this.appendChild(node)
    node.parent = this
    node.ownerDocument = this.ownerDocument
    this.children[at] = node
    return reference
  }

  replaceChildren(): void {
    for (const child of this.children) child.parent = null
    this.children.length = 0
    this.text = ""
  }

  closest(selector: string): FakeEl | null {
    const name = selector.replace(/^\./, "")
    for (let node: FakeEl | null = this; node !== null; node = node.parent) {
      if (node.className.split(/\s+/).includes(name)) return node
    }
    return null
  }

  focus(): void {
    this.focused = true
  }

  querySelectorAll(selector: string): FakeEl[] {
    const found: FakeEl[] = []
    const walk = (node: FakeEl): void => {
      for (const child of node.children) {
        if (FakeEl.matches(child, selector)) found.push(child)
        walk(child)
      }
    }
    walk(this)
    return found
  }

  querySelector(selector: string): FakeEl | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  static matches(node: FakeEl, selector: string): boolean {
    if (selector.startsWith("[") && selector.endsWith("]")) return node.hasAttribute(selector.slice(1, -1))
    if (selector.startsWith(".")) return node.className.split(/\s+/).includes(selector.slice(1))
    return node.tagName.toLowerCase() === selector.toLowerCase()
  }
}

class FakeDocument {
  readonly elements = new Map<string, FakeEl>()
  readonly body = new FakeEl("body")
  readonly listeners = new Map<string, Array<(event: unknown) => void>>()
  readonly store = new Map<string, string>()
  readonly defaultView: Record<string, unknown>

  constructor() {
    this.body.ownerDocument = this
    this.defaultView = {
      addEventListener: (name: string, handler: (event: unknown) => void) => {
        const list = this.listeners.get(name) ?? []
        list.push(handler)
        this.listeners.set(name, list)
      },
      requestAnimationFrame: (run: () => void) => {
        run()
        return 1
      },
      localStorage: {
        getItem: (key: string) => this.store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          this.store.set(key, String(value))
        },
        removeItem: (key: string) => {
          this.store.delete(key)
        },
      },
    }
  }

  add(id: string, tag: string): FakeEl {
    const element = this.createElement(tag)
    element.id = id
    this.elements.set(id, element)
    this.body.appendChild(element)
    return element
  }

  createElement(tag: string): FakeEl {
    const element = new FakeEl(tag)
    element.ownerDocument = this
    return element
  }

  getElementById(id: string): FakeEl | null {
    return this.elements.get(id) ?? null
  }

  addEventListener(name: string, handler: (event: unknown) => void): void {
    const list = this.listeners.get(name) ?? []
    list.push(handler)
    this.listeners.set(name, list)
  }

  querySelector(selector: string): FakeEl | null {
    return this.body.querySelector(selector)
  }
}

interface View {
  doc: FakeDocument
  body: FakeEl
}

function uninstall(): void {
  closePreview()
  const global = globalThis as { document?: unknown; window?: unknown; fetch?: unknown }
  delete global.document
  delete global.window
  delete global.fetch
}

function install(): View {
  const doc = new FakeDocument()
  const stage = doc.createElement("div")
  stage.className = "stage"
  doc.body.appendChild(stage)
  const panel = doc.add("preview-panel", "div")
  panel.hidden = true
  doc.add("preview-panel-body", "div")
  doc.add("preview-panel-name", "span")
  doc.add("preview-back", "button")
  doc.add("preview-reload", "button")
  doc.add("preview-max", "button")
  const global = globalThis as { document?: unknown; window?: unknown; fetch?: unknown }
  global.document = doc
  global.window = { document: doc, ...doc.defaultView }
  global.fetch = async () => ({ ok: false, status: 503, text: async () => "" })
  return { doc, body: doc.getElementById("preview-panel-body") as FakeEl }
}

function fenceHost(doc: FakeDocument, paths: string[]): FakeEl {
  const host = doc.createElement("div")
  host.className = "fence fence-preview"
  host.setAttribute("data-preview-src", paths.join("\n"))
  host.setAttribute("data-preview-image", "1")
  host.appendChild(doc.createElement("pre"))
  doc.body.appendChild(host)
  return host
}

function open(doc: FakeDocument, paths: string[]): FakeEl[] {
  const host = fenceHost(doc, paths)
  previewPaint(host)
  const cards = host.querySelectorAll(".preview-card")
  previewClick({ target: cards[0] } as unknown as Event)
  return cards
}

function mounted(doc: FakeDocument, paths: string[]): FakeEl[] {
  open(doc, paths)
  return doc.getElementById("preview-panel-body")?.querySelectorAll("img") ?? []
}

test("a picture the browser cannot decode names the src that failed, not the absolutized url", () => {
  const ui = install()
  try {
    const images = mounted(ui.doc, [SHOT_A, SHOT_B])
    assert.deepEqual(
      images.map((img) => img.getAttribute("src")),
      [mediaUrl(SHOT_A), mediaUrl(SHOT_B)],
      "the panel mounts both pictures before anything fails",
    )
    assert.equal(String(images[1]?.src).startsWith("http://"), true, "the browser absolutizes src, so the raw property is not what the reader wrote")
    images[1]?.dispatch("error", {})
    const text = ui.body.textContent
    assert.match(text, /文件加载失败：网络异常/)
    assert.equal(text.includes(mediaUrl(SHOT_B)), true, "the panel names the picture that failed")
    assert.equal(text.includes(mediaUrl(SHOT_A)), false, "the picture that loaded is not blamed")
    assert.equal(/http:\/\//.test(text), false, "the absolute url the browser computed stays out of the note")
    assert.equal(ui.body.querySelectorAll("img").length, 0, "the broken picture gives the body back")
    assert.ok(ui.body.querySelector(".preview-retry"), "a named failure still offers a retry")
  } finally {
    uninstall()
  }
})

test("several broken pictures name each src and count the failures", () => {
  const ui = install()
  try {
    const images = mounted(ui.doc, [SHOT_A, SHOT_B])
    images[0]?.dispatch("error", {})
    assert.equal(ui.body.textContent.includes(mediaUrl(SHOT_A)), true)
    images[1]?.dispatch("error", {})
    const text = ui.body.textContent
    assert.equal(text.includes(mediaUrl(SHOT_A)), true, "the first failure stays named")
    assert.equal(text.includes(mediaUrl(SHOT_B)), true, "the second failure joins it")
    assert.match(text, /共 2 张失败/)
    assert.ok(ui.body.querySelector(".preview-retry"))
  } finally {
    uninstall()
  }
})

test("the note lists at most three srcs and still counts every failure", () => {
  const ui = install()
  try {
    const images = mounted(ui.doc, [SHOT_A, SHOT_B, SHOT_C, SHOT_D])
    assert.equal(images.length, 4)
    for (const img of images) img.dispatch("error", {})
    const text = ui.body.textContent
    for (const shot of [SHOT_A, SHOT_B, SHOT_C]) {
      assert.equal(text.includes(mediaUrl(shot)), true, `${shot} is listed`)
    }
    assert.equal(text.includes(mediaUrl(SHOT_D)), false, "the fourth src is not listed, so a long fence cannot flood the note")
    assert.match(text, /共 4 张失败/)
  } finally {
    uninstall()
  }
})

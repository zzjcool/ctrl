import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { imageMimeType } from "../../src/media/images.ts"
import { mediaUrl } from "../../src/web/public/images.js"
import { previewParse, renderMarkdown } from "../../src/web/public/markdown.js"
import { closePreview, openPreview, previewClick, previewPaint } from "../../src/web/public/preview.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const SHOT_A = "/root/.ctrl/agents/main/media/20240304T050607Z-abcdef.png"
const SHOT_B = "/root/.ctrl/agents/main/media/20240304T060708Z-abcdef.jpg"
const GIF = "/root/.ctrl/agents/main/media/20240304T070809Z-abcdef.gif"

function read(file: string): string {
  return readFileSync(path.join(repoRoot, file), "utf8")
}

function fence(body: string): string {
  return renderMarkdown(`\`\`\`preview\n${body}\n\`\`\``)
}

function iconBody(name: string): string {
  const sheet = read("src/web/public/icons.js")
  const at = sheet.indexOf(`"${name}":`)
  assert.notEqual(at, -1, `icons.js draws no ${name} glyph`)
  const open = sheet.indexOf('"', at + name.length + 3)
  const close = sheet.indexOf('",', open + 1)
  return JSON.parse(sheet.slice(open, close + 1)) as string
}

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
  private markup = ""
  private text = ""

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  get innerHTML(): string {
    return this.markup
  }

  set innerHTML(value: string) {
    this.markup = String(value ?? "")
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

  dispatch(name: string, event: Record<string, unknown>): void {
    for (const handler of this.listeners.get(name) ?? []) handler(event)
  }

  querySelector(selector: string): FakeEl | null {
    return this.body.querySelector(selector)
  }
}

interface View {
  doc: FakeDocument
  body: FakeEl
  urls: string[]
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
  const urls: string[] = []
  const global = globalThis as { document?: unknown; window?: unknown; fetch?: unknown }
  global.document = doc
  global.window = { document: doc, ...doc.defaultView }
  global.fetch = async (url: string) => {
    urls.push(String(url))
    return { ok: false, status: 503, text: async () => "" }
  }
  return { doc, body: doc.getElementById("preview-panel-body") as FakeEl, urls }
}

function uninstall(): void {
  closePreview()
  const global = globalThis as { document?: unknown; window?: unknown; fetch?: unknown }
  delete global.document
  delete global.window
  delete global.fetch
}

function fenceHost(doc: FakeDocument, body: string): FakeEl {
  const host = doc.createElement("div")
  host.className = "fence fence-preview"
  host.setAttribute("data-preview-src", body)
  if (fence(body).includes('data-preview-image="1"')) host.setAttribute("data-preview-image", "1")
  host.appendChild(doc.createElement("pre"))
  doc.body.appendChild(host)
  return host
}

function card(doc: FakeDocument, body: string): FakeEl {
  const host = fenceHost(doc, body)
  previewPaint(host)
  return host.querySelector(".preview-card") as FakeEl
}

test("an image fence is marked with data-preview-image and a document fence is not", () => {
  for (const shot of [SHOT_A, SHOT_B, "/tmp/x/shot.jpeg", "/tmp/x/shot.webp", GIF]) {
    assert.match(fence(shot), /data-preview-image="1"/, `${shot} is an image path`)
  }
  assert.match(fence("/tmp/x/SHOT.PNG"), /data-preview-image="1"/, "the extension is read without case")
  assert.equal(fence("/tmp/x/demo.html").includes("data-preview-image"), false, "a document is not an image")
  assert.equal(fence("/tmp/x/demo.html\n/tmp/x/demo.htm").includes("data-preview-image"), false)
  assert.equal(
    fence(`${SHOT_A}\n/tmp/x/demo.html`).includes("data-preview-image"),
    false,
    "a mixed fence is a document fence, because the panel mounts one presentation per fence",
  )
  assert.equal(fence("# a note").includes("data-preview-image"), false, "an invalid fence carries no image marker")
})

test("the note says a path has to start with a slash", () => {
  const relative = previewParse("shot.png")
  if (relative.ok) assert.fail("a relative path is not a machine path, whatever its extension")
  assert.match(relative.note, /路径要以 \/ 开头/)
  const html = fence("shot.png")
  assert.match(html, /data-preview-state="invalid"/)
  assert.match(html, /路径要以 \/ 开头/)
  assert.equal(html.includes("data-preview-image"), false, "an invalid fence is not an image fence")
})

test("an image fence paints the image icon on every card, and the card says where it points", () => {
  const ui = install()
  try {
    const host = fenceHost(ui.doc, `${SHOT_A}\n${SHOT_B}`)
    previewPaint(host)
    const cards = host.querySelectorAll(".preview-card")
    assert.equal(cards.length, 2)
    for (const row of cards) {
      assert.equal(
        String(row.innerHTML).includes(iconBody("image")),
        true,
        "an image card opens with the image icon, not the file one",
      )
      assert.equal(String(row.innerHTML).includes(iconBody("file")), false)
      assert.equal(row.getAttribute("data-preview-image"), "1", "the card carries the presentation it opens")
      assert.match(String(row.innerHTML), /class="preview-open">预览</)
    }
    assert.match(String(cards[0]?.getAttribute("title")), /20240304T050607Z-abcdef\.png$/)
    const documents = fenceHost(ui.doc, "/tmp/x/demo.html")
    previewPaint(documents)
    const documentCard = documents.querySelector(".preview-card") as FakeEl
    assert.equal(
      String(documentCard.innerHTML).includes(iconBody("file")),
      true,
      "a document card keeps the file icon",
    )
    assert.equal(String(documentCard.innerHTML).includes(iconBody("image")), false)
    assert.equal(documentCard.getAttribute("data-preview-image"), null)
  } finally {
    uninstall()
  }
})

test("opening an image card mounts one img per path in fence order and never a frame", () => {
  const ui = install()
  try {
    const tab = ui.doc.add("preview-open-tab", "a")
    const host = fenceHost(ui.doc, `${SHOT_A}\n${SHOT_B}`)
    previewPaint(host)
    const cards = host.querySelectorAll(".preview-card")
    assert.equal(previewClick({ target: cards[1] } as unknown as Event), true)
    assert.equal(
      tab.getAttribute("href"),
      mediaUrl(SHOT_B),
      "the new-tab link points at the clicked picture's media URL",
    )
    assert.equal(
      String(tab.getAttribute("href")).startsWith("/api/v1/preview"),
      false,
      "an image fence never links to the document preview route",
    )
    const images = ui.body.querySelectorAll("img")
    assert.deepEqual(
      images.map((img) => img.getAttribute("src")),
      [mediaUrl(SHOT_A), mediaUrl(SHOT_B)],
      "the panel draws the whole fence, top to bottom, through the media route",
    )
    assert.equal(ui.body.querySelectorAll("iframe").length, 0, "a picture is not an embedded document")
    const box = ui.body.querySelector(".preview-image") as FakeEl
    assert.equal(box.getAttribute("data-preview-image"), "1", "the mounted container is the image one")
    assert.equal(box.children.length, 2)
    assert.deepEqual(ui.urls, [], "an image is never fetched as a document")
    const mounted = ui.body.querySelectorAll("[data-html-fit]")
    assert.equal(mounted.length, 0, "a picture is not run through htmlFit's scale")
  } finally {
    uninstall()
  }
})

test("an image name the media route cannot serve says 404 and offers a retry", () => {
  const ui = install()
  try {
    previewClick({ target: card(ui.doc, "/tmp/x/shot.png") } as unknown as Event)
    assert.match(ui.body.textContent, /文件加载失败：404/)
    assert.ok(ui.body.querySelector(".preview-retry"), "the panel never stays blank")
    assert.equal(ui.body.querySelectorAll("img").length, 0, "a name no route serves draws no broken picture")
  } finally {
    uninstall()
  }
  const gif = install()
  try {
    previewClick({ target: card(gif.doc, GIF) } as unknown as Event)
    assert.match(gif.body.textContent, /文件加载失败：404/, "the media route has no gif name, so a gif says so")
    assert.ok(gif.body.querySelector(".preview-retry"))
  } finally {
    uninstall()
  }
})

test("a media image the browser cannot decode says the network error and offers a retry", () => {
  const ui = install()
  try {
    previewClick({ target: card(ui.doc, SHOT_A) } as unknown as Event)
    const image = ui.body.querySelector("img") as FakeEl
    image.dispatch("error", {})
    assert.match(ui.body.textContent, /文件加载失败：网络异常/)
    assert.ok(ui.body.querySelector(".preview-retry"))
    assert.equal(ui.body.querySelectorAll("img").length, 0, "the broken picture gives the body back")
  } finally {
    uninstall()
  }
})

test("an image is scaled to the column by its own ratio, with no cap and no crop", () => {
  const css = read("src/web/public/preview.css")
  const start = css.indexOf(".preview-panel-body .preview-image img {")
  assert.notEqual(start, -1, "preview.css states how a picture fills the panel")
  const block = css.slice(start, css.indexOf("}", start))
  assert.match(block, /width: 100%;/, "a picture takes the panel's column width")
  assert.match(block, /object-fit: contain;/, "and is contained rather than cropped")
  assert.equal(/max-height/.test(block), false, "a picture has no ceiling of its own, so the body scrolls instead")
  assert.equal(/transform/.test(block), false, "the scale that serves a document is not written into the picture")

  const script = read("src/web/public/preview.js")
  assert.match(script, /doc\.createElement\("img"\)/, "the panel builds the picture node instead of a frame")
  assert.match(script, /mediaUrl\(/, "the picture is asked for through the media route")
  const load = script.slice(script.indexOf("async function previewLoad"), script.indexOf("export function openPreview"))
  assert.match(
    load,
    /previewImages\.length > 0\)[\s\S]{0,200}return previewImageMount\(/,
    "the image branch leaves previewLoad before the document fetch",
  )
  assert.ok(load.indexOf("if (previewImages.length > 0)") < load.indexOf("fetch(requestUrl"), "the image branch runs before any document fetch")
})

test("the media route names every extension the fence reads as a picture", () => {  assert.equal(imageMimeType("/root/.ctrl/media/20240304T050607Z-abcdef.png"), "image/png")
  assert.equal(imageMimeType("/root/.ctrl/media/20240304T050607Z-abcdef.PNG"), "image/png")
  assert.equal(imageMimeType("/root/.ctrl/media/20240304T050607Z-abcdef.jpg"), "image/jpeg")
  assert.equal(imageMimeType("/root/.ctrl/media/20240304T050607Z-abcdef.jpeg"), "image/jpeg")
  assert.equal(imageMimeType("/root/.ctrl/media/20240304T050607Z-abcdef.webp"), "image/webp")
  assert.equal(imageMimeType("/root/.ctrl/media/20240304T050607Z-abcdef.html"), undefined)
  assert.equal(mediaUrl(SHOT_A), "/media/20240304T050607Z-abcdef.png", "the basename is the name the route serves")
})

test("a tool card's image url opens the panel on that one picture, not on a document", () => {
  const ui = install()
  try {
    const tab = ui.doc.add("preview-open-tab", "a")
    const frame = ui.doc.createElement("button")
    const url = "/api/v1/image?path=%2Ftmp%2Fctrl-live-shot-2.png"
    frame.setAttribute("data-preview-image-url", url)
    openPreview(url, frame)
    const images = ui.body.querySelectorAll("img")
    assert.equal(images.length, 1, "the panel mounts the one picture the card shows")
    assert.equal(images[0]?.getAttribute("src"), url, "the picture comes from the image route, byte for byte")
    assert.equal(ui.body.querySelectorAll("iframe").length, 0, "a tool picture is not an embedded document")
    assert.deepEqual(ui.urls, [], "an image url is never fetched as a document")
    assert.equal(
      ui.doc.getElementById("preview-panel-name")?.textContent,
      "ctrl-live-shot-2.png",
      "the panel names the file from the path it carries",
    )
    assert.equal(tab.getAttribute("href"), url, "the new-tab link is the picture itself")
  } finally {
    uninstall()
  }
})

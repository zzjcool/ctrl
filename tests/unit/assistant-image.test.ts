import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { attachmentBytes, attachmentMeta, fitImageBox, imageName, mediaName, mediaUrl, rememberAttachmentMeta, splitImageMarkers } from "../../src/web/public/images.js"
import { moduleText } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const cardsJs = moduleText("cards.js")

const timelineJs = moduleText("timeline.js")

const utilsJs = moduleText("web-utils.js")

function functionSource(source: string, ...names: string[]): string {
  const parsed = ts.createSourceFile("module.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined && names.includes(node.name.text)) {
      found.push(source.slice(node.getStart(parsed), node.getEnd()).replace(/^export /, ""))
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  for (const name of names) {
    assert.equal(
      found.some((body) => body.startsWith(`function ${name}(`)),
      true,
      `${name} is missing from this module`,
    )
  }
  return found.join("\n\n")
}

type Paint = (event?: unknown) => void

interface FakeNode {
  tagName: string
  className: string
  textContent: string
  src: string
  alt: string
  title: string
  href: string
  target: string
  rel: string
  loading: string
  decoding: string
  width: number
  height: number
  srcset: string
  sizes: string
  attributes: Map<string, string>
  children: FakeNode[]
  parentElement: FakeNode | null
  handlers: Map<string, Paint[]>
  setAttribute: (name: string, value: unknown) => void
  getAttribute: (name: string) => string | null
  addEventListener: (type: string, handler: Paint) => void
  appendChild: (child: FakeNode) => FakeNode
  replaceChildren: (...nodes: FakeNode[]) => void
  replaceWith: (node: FakeNode) => void
}

function fake(tag: string): FakeNode {
  const node = {
    tagName: tag.toUpperCase(),
    className: "",
    textContent: "",
    src: "",
    alt: "",
    title: "",
    href: "",
    target: "",
    rel: "",
    loading: "",
    decoding: "",
    width: 0,
    height: 0,
    srcset: "",
    sizes: "",
    attributes: new Map<string, string>(),
    children: [] as FakeNode[],
    parentElement: null as FakeNode | null,
    handlers: new Map<string, Paint[]>(),
    setAttribute(name: string, value: unknown): void {
      node.attributes.set(name, String(value))
    },
    getAttribute(name: string): string | null {
      return node.attributes.get(name) ?? null
    },
    addEventListener(type: string, handler: Paint): void {
      const list = node.handlers.get(type) ?? []
      list.push(handler)
      node.handlers.set(type, list)
    },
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
    replaceWith(next: FakeNode): void {
      const parent = node.parentElement
      if (parent === null) return
      const at = parent.children.indexOf(node)
      if (at < 0) return
      parent.children[at] = next
      next.parentElement = parent
      node.parentElement = null
    },
  }
  return node
}

interface Harness {
  el: (tag: string, className?: string, text?: string) => FakeNode
  userLine: (body: FakeNode, prose: string) => void
  paintMessage: (body: FakeNode, text: unknown, paintText: (body: FakeNode, prose: string) => void, options?: unknown) => boolean
  imageThumb: (file: unknown, bytes?: number, options?: unknown) => FakeNode
}

function harness(): Harness {
  const document = { createElement: (tag: string) => fake(tag) }
  const appendTextWithJobLinks = (line: FakeNode, text: string): void => {
    line.textContent = text
  }
  const source = [
    functionSource(utilsJs, "el"),
    functionSource(timelineJs, "userLine", "paintMessage"),
    functionSource(cardsJs, "fileLabel", "fileChip", "imageThumb"),
    "return { el, userLine, paintMessage, imageThumb }",
  ].join("\n\n")
  const build = new Function(
    "document",
    "splitImageMarkers",
    "mediaName",
    "mediaUrl",
    "imageName",
    "attachmentBytes",
    "appendTextWithJobLinks",
    "attachmentMeta",
    "fitImageBox",
    source,
  ) as (
    document: unknown,
    split: unknown,
    name: unknown,
    url: unknown,
    image: unknown,
    bytes: unknown,
    links: unknown,
    meta: unknown,
    fit: unknown,
  ) => Harness
  return build(document, splitImageMarkers, mediaName, mediaUrl, imageName, attachmentBytes, appendTextWithJobLinks, attachmentMeta, fitImageBox)
}

const MEDIA = "/root/.ctrl/agents/main/media/20240304T050607Z-abcdef.png"

function firstChild(node: FakeNode, className: string): FakeNode {
  const found = node.children.find((child) => child.className.split(/\s+/).includes(className))
  assert.ok(found, `the body is missing .${className}, got ${node.children.map((child) => child.className).join(" | ")}`)
  return found
}

test("an assistant reply paints an image marker through the path a user message uses", () => {
  const api = harness()
  const reply = fake("div")
  const prose = (body: FakeNode, text: string): void => {
    body.appendChild(api.el("p", "prose", text))
  }
  const painted = api.paintMessage(reply, `看这张 [image:${MEDIA}]`, prose)
  assert.equal(painted, true, "a reply carrying a thumbnail is painted")
  assert.equal(firstChild(reply, "prose").textContent, "看这张", "the prose keeps the words and drops the marker")
  const strip = firstChild(reply, "user-images")
  const link = strip.children[0]
  assert.ok(link, "the strip holds one thumbnail")
  assert.equal(link.tagName, "A", "a thumbnail is a link to the original")
  assert.equal(link.href, "/media/20240304T050607Z-abcdef.png")
  assert.equal(link.target, "_blank")
  assert.equal(link.rel, "noopener")
  assert.equal(link.title, MEDIA, "the whole path stays in title")
  assert.equal(link.getAttribute("aria-label"), "20240304T050607Z-abcdef.png", "the link is named by the file")
  const img = link.children[0]
  assert.ok(img, "the link wraps the picture")
  assert.equal(img.tagName, "IMG")
  assert.equal(img.src, "/media/20240304T050607Z-abcdef.png", "the thumbnail asks the media route")
  assert.equal(img.alt, "图片")

  const message = fake("div")
  assert.equal(api.paintMessage(message, `看这张 [image:${MEDIA}]`, api.userLine), true)
  const line = firstChild(message, "user-text")
  assert.equal(line.textContent, "看这张", "a user line keeps the words and drops the marker")
  assert.equal(line.children[0].className, "user-mark")
  const userStrip = firstChild(message, "user-images")
  assert.equal(userStrip.children[0]?.href, link.href, "both messages spend the same thumbnail")
  assert.equal(userStrip.children[0]?.getAttribute("aria-label"), link.getAttribute("aria-label"))
})

test("a message that is only a marker paints the thumbnail and no empty prose", () => {
  const api = harness()
  const body = fake("div")
  const painted: string[] = []
  assert.equal(api.paintMessage(body, `[image:${MEDIA}]`, (_host, text) => painted.push(text)), true)
  assert.deepEqual(painted, [], "the marker leaves no prose behind")
  assert.equal(body.children.length, 1)
  assert.equal(body.children[0]?.className, "user-images")
  assert.equal(api.paintMessage(fake("div"), "", () => assert.fail("empty text paints nothing")), false)
})

test("a thumbnail that fails to load shows the file name instead of a broken icon", () => {
  const api = harness()
  const strip = fake("div")
  strip.appendChild(api.imageThumb(MEDIA))
  const link = strip.children[0]
  assert.ok(link, "the thumbnail was built")
  const img = link.children[0]
  assert.ok(img, "the thumbnail holds its picture")
  for (const handler of img.handlers.get("error") ?? []) handler()
  assert.equal(strip.children.length, 1)
  const chip = strip.children[0]
  assert.ok(chip, "the broken picture is replaced, not left as a torn icon")
  assert.equal(chip.tagName, "SPAN")
  assert.equal(chip.className, "user-file")
  assert.equal(chip.textContent, "20240304T050607Z-abcdef.png", "the fallback shows the file name")
  assert.equal(chip.title, MEDIA, "the fallback keeps the whole path")
  assert.equal(api.imageThumb("/tmp/shot.png").className, "user-file", "a name the route cannot serve never becomes a request")
  assert.equal(api.imageThumb("/tmp/shot.png").textContent, "shot.png")
})

test("a live thumbnail stays eager while a historical one is lazy, and metadata drives width height and srcset", () => {
  const api = harness()
  const link = api.imageThumb(MEDIA)
  const img = link.children[0]
  assert.ok(img, "the link wraps the picture")
  assert.equal(img.loading, "eager", "a live message asks for its picture immediately")
  assert.equal(img.decoding, "async", "decoding still runs off the main thread")
  const shot = "/root/.ctrl/agents/main/media/20240304T050608Z-abcdef.png"
  rememberAttachmentMeta(shot, { width: 1170, height: 2532 })
  assert.deepEqual(attachmentMeta(shot), { width: 1170, height: 2532 })
  const historical = api.imageThumb(shot, undefined, { lazy: true })
  const pic = historical.children[0]
  assert.ok(pic)
  assert.equal(pic.loading, "lazy")
  assert.equal(pic.decoding, "async")
  assert.equal(pic.width, 1170)
  assert.equal(pic.height, 2532)
  assert.equal(pic.getAttribute("width"), "1170")
  assert.equal(pic.getAttribute("height"), "2532")
  assert.equal(historical.href, "/media/20240304T050608Z-abcdef.png", "the original link stays unchanged")
  assert.equal(pic.src, historical.href, "the original stays the fallback source")
  const srcset = pic.getAttribute("srcset") ?? pic.srcset
  assert.match(srcset, /\/media\/20240304T050608Z-abcdef\.png\?w=386 386w/)
  assert.match(srcset, /\/media\/20240304T050608Z-abcdef\.png\?w=772 772w/)
  assert.match(pic.getAttribute("sizes") ?? "", /320px/)

  const historyBody = fake("div")
  api.paintMessage(historyBody, `[image:${shot}]`, () => {}, { history: true })
  const historyImg = firstChild(historyBody, "user-images").children[0]?.children[0]
  assert.equal(historyImg?.loading, "lazy", "a historical row asks for the image lazily")
  const liveBody = fake("div")
  api.paintMessage(liveBody, `[image:${shot}]`, () => {})
  assert.equal(firstChild(liveBody, "user-images").children[0]?.children[0]?.loading, "eager")
})

test("timeline.js paints both message branches through one function, and §11 states the rule", () => {
  const messageRows = functionSource(timelineJs, "paintMessage")
  assert.equal(
    timelineJs.split("\"user-images\"").length - 1,
    1,
    "the image strip is built in exactly one place",
  )
  assert.equal(messageRows.includes("imageThumb("), true, "the shared path spends the one thumbnail builder")
  const userCase = timelineJs.slice(timelineJs.indexOf("case \"user_message\""), timelineJs.indexOf("case \"assistant_message\""))
  assert.equal(userCase.includes("buildUserRow(row, body, data, options)"), true, userCase)
  const userRow = functionSource(timelineJs, "buildUserRow")
  assert.equal(userRow.includes("paintMessage(body, text, userLine, options)"), true, userRow)
  assert.equal(userRow.includes("paintViewImage(body, text, options)"), true, "a view_image note rides its own builder, off the user row")
  const agentCase = timelineJs.slice(timelineJs.indexOf("case \"assistant_message\""), timelineJs.indexOf("case \"tool_call\""))
  assert.equal(agentCase.includes("paintMessage(body, text, renderProse, options)"), true, agentCase)
  assert.equal(agentCase.includes("imageThumb("), false, "the reply must not grow a second image path")

  const design = readFileSync(path.join(repoRoot, "DESIGN.md"), "utf8")
  const from = design.indexOf("## 11. File reference preview")
  assert.notEqual(from, -1, "DESIGN has no §11")
  const section = design.slice(from, design.indexOf("\n## ", from + 1)).replace(/\s+/g, " ")
  assert.equal(section.includes("`[image:<path>]`"), true, "§11 names the marker")
  assert.equal(
    section.includes("in a user's message and in the assistant's reply"),
    true,
    "§11 says the marker renders the same in both",
  )
  assert.equal(section.includes("loading=\"lazy\""), true, "§11 states the lazy historical rule")
})

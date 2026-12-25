import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import {
  __resetAttachments,
  absorbMarkers,
  addAttachment,
  attachmentList,
  chipText,
  composeMessage,
  dropAttachment,
  markerOf,
  messageText,
  putAttachments,
  readMarkers,
  setAttachChange,
  setAttachNotify,
  takeAttachments,
} from "../../src/web/public/composer-attach.js"
import { moduleText } from "./app-source.ts"

const repoRoot = path.resolve(import.meta.dirname, "../..")

const read = (file: string): string => readFileSync(path.join(repoRoot, file), "utf8")

interface FakeNode {
  tagName: string
  type: string
  className: string
  title: string
  src: string
  muted?: boolean
  playsInline?: boolean
  preload?: string
  textContent: string
  hidden: boolean
  dataset: Record<string, string>
  innerHTML: string
  children: FakeNode[]
  handlers: Map<string, Array<() => void>>
  attributes: Map<string, string>
  firstChild: FakeNode | null
  appendChild: (child: FakeNode) => FakeNode
  removeChild: (child: FakeNode) => FakeNode
  replaceChildren: (...nodes: FakeNode[]) => void
  addEventListener: (type: string, handler: () => void) => void
  setAttribute: (name: string, value: string) => void
  getAttribute: (name: string) => string | null
}

function fake(tag: string): FakeNode {
  const node: FakeNode = {
    tagName: tag.toUpperCase(),
    type: "",
    className: "",
    title: "",
    src: "",
    innerHTML: "",
    textContent: "",
    hidden: true,
    dataset: {},
    children: [],
    handlers: new Map(),
    attributes: new Map(),
    firstChild: null,
    appendChild(child) {
      node.children.push(child)
      node.firstChild = node.children[0] ?? null
      return child
    },
    removeChild(child) {
      node.children = node.children.filter((item) => item !== child)
      node.firstChild = node.children[0] ?? null
      return child
    },
    replaceChildren(...nodes) {
      node.children = nodes
      node.firstChild = nodes[0] ?? null
    },
    addEventListener(type, handler) {
      const list = node.handlers.get(type) ?? []
      list.push(handler)
      node.handlers.set(type, list)
    },
    setAttribute(name, value) {
      node.attributes.set(name, String(value))
    },
    getAttribute(name) {
      return node.attributes.get(name) ?? null
    },
  }
  return node
}

interface FakeDocument {
  box: FakeNode
  getElementById: (id: string) => FakeNode | null
  createElement: (tag: string) => FakeNode
}

function mount(): FakeDocument {
  const box = fake("div")
  box.hidden = true
  const document = {
    box,
    getElementById: (id: string) => (id === "composer-attach" ? box : null),
    createElement: (tag: string) => fake(tag),
  }
  ;(globalThis as unknown as { document: unknown }).document = document
  return document
}

function press(node: FakeNode): void {
  for (const handler of node.handlers.get("click") ?? []) handler()
}

test("a marker keeps the protocol it always had, and the field only gets it at send time", () => {
  assert.equal(markerOf({ kind: "image", path: "/m/shot.png" }), "[image:/m/shot.png]")
  assert.equal(markerOf({ kind: "file", path: "/m/notes.md" }), "[file:/m/notes.md]")
  assert.equal(markerOf({ path: "/m/notes.md" }), "[file:/m/notes.md]", "anything that is not a picture is a file marker")
  assert.equal(messageText("看这个", [{ kind: "image", path: "/m/shot.png" }]), "[image:/m/shot.png] 看这个")
  assert.equal(
    messageText("看这个", [
      { kind: "image", path: "/m/shot.png" },
      { kind: "file", path: "/m/notes.md" },
    ]),
    "[image:/m/shot.png] [file:/m/notes.md] 看这个",
    "the strip writes its markers in the order it stands",
  )
  assert.equal(messageText("", [{ kind: "file", path: "/m/a.md" }]), "[file:/m/a.md]", "no words, no stray space")
  assert.equal(messageText("  ", []), "", "an empty field and an empty strip are nothing to send")
  assert.equal(messageText("只说话", []), "只说话", "prose alone is untouched")
})

test("a chip reads its basename and the size the tab was told, never an invented one", () => {
  assert.equal(chipText("/root/.ctrl/agents/main/media/notes.md", 12 * 1024), "notes.md · 12 KB")
  assert.equal(chipText("/a/b/tiny.txt", 12), "tiny.txt · 12 B")
  assert.equal(chipText("/a/b/no-size.md"), "no-size.md", "a size the page does not know is not invented")
  assert.equal(chipText("/a/b/zero.md", 0), "zero.md")
})

test("a marker taken out of a message is read back with the kind it was written with", () => {
  const parsed = readMarkers("看 [image:/m/shot.png] 和 [file:/m/notes.md] 这两份")
  assert.deepEqual(parsed.attachments, [
    { kind: "image", path: "/m/shot.png" },
    { kind: "file", path: "/m/notes.md" },
  ])
  assert.equal(parsed.prose, "看 和 这两份", "the markers leave the words without leaving a gap")
  assert.deepEqual(readMarkers("[image:]").attachments, [], "an empty marker names nothing and lifts nothing")
  assert.equal(readMarkers("[file:...]").prose, "[file:...]", "a placeholder stays the text it is")
})

test("the strip paints one removable card per attachment and hides itself when it holds none", () => {
  __resetAttachments()
  const doc = mount()
  const counts: number[] = []
  const notes: string[] = []
  setAttachChange((count) => counts.push(count))
  setAttachNotify((message: string) => notes.push(message))
  const png = "/root/.ctrl/agents/main/media/20261221T060244Z-076b6e.png"
  const md = "/root/.ctrl/agents/main/media/20261221T060245Z-076b6f.md"
  const zip = "/root/.ctrl/agents/main/media/20261221T060246Z-076b70.zip"

  assert.equal(doc.box.hidden, true, "an empty strip takes no row")
  assert.equal(addAttachment({ path: png, kind: "image", bytes: 12 * 1024 }), true)
  assert.equal(doc.box.hidden, false)
  assert.equal(doc.box.children.length, 1)
  const chip = doc.box.children[0]
  assert.equal(chip.tagName, "DIV", "the card is a layout box, not one giant remove button")
  assert.match(chip.className, /\buser-file\b/, "the composer card keeps the transcript chip class")
  assert.match(chip.className, /\bcomposer-chip\b/)
  assert.equal(chip.dataset.preview, "true")
  assert.equal(chip.dataset.previewKind, "image")
  const main = chip.children[0]
  const remove = chip.children[1]
  assert.equal(main.tagName, "BUTTON", "the preview target is a keyboard button")
  assert.equal(main.type, "button", "a card inside the form never submits the message")
  assert.match(main.className, /\bcomposer-chip-main\b/)
  assert.equal(main.getAttribute("aria-label"), "预览 20261221T060244Z-076b6e.png")
  const thumb = main.children[0].children[0]
  assert.equal(thumb.tagName, "IMG")
  assert.match(thumb.className, /\bcomposer-chip-thumb\b/)
  assert.equal(thumb.src, "/media/20261221T060244Z-076b6e.png")
  const body = main.children[1]
  assert.equal(body.children[0].className, "composer-chip-text")
  assert.equal(body.children[0].textContent, "20261221T060244Z-076b6e.png")
  assert.equal(body.children[0].title, "20261221T060244Z-076b6e.png")
  assert.equal(body.children[1].className, "composer-chip-size")
  assert.equal(body.children[1].textContent, "12 KB")
  assert.equal(remove.tagName, "BUTTON")
  assert.equal(remove.className, "composer-chip-x")
  assert.equal(remove.getAttribute("aria-label"), "移除附件")
  assert.match(remove.innerHTML, /data-icon="x"|class="icon"/, "the remove mark is the icon set's, not a text glyph")
  assert.deepEqual(counts, [1], "the app is told the strip changed, once")

  assert.equal(addAttachment({ path: png, kind: "image", bytes: 12 * 1024 }), false)
  assert.equal(doc.box.children.length, 1, "the same file twice is one card")

  assert.equal(addAttachment({ path: md, kind: "file", bytes: 4096 }), true)
  assert.equal(doc.box.children.length, 2)
  const mdCard = doc.box.children[1]
  assert.equal(mdCard.dataset.preview, "true")
  assert.equal(mdCard.dataset.previewKind, "text")
  assert.equal(mdCard.children[0].getAttribute("data-preview-kind"), "text")
  assert.equal(mdCard.children[0].getAttribute("data-preview-url"), "/api/v1/preview?attachment=20261221T060245Z-076b6f.md")
  assert.equal(mdCard.children[1].getAttribute("aria-label"), "移除附件")

  assert.equal(addAttachment({ path: zip, kind: "file", bytes: 2048 }), true)
  assert.equal(doc.box.children.length, 3)
  const zipCard = doc.box.children[2]
  assert.equal(zipCard.dataset.preview, "false")
  assert.equal(zipCard.children[0].getAttribute("data-preview-url"), null, "an unsupported card offers no preview URL")
  assert.match(zipCard.children[0].getAttribute("aria-label") ?? "", /暂不支持预览/)
  press(zipCard.children[0])
  assert.deepEqual(notes, ["该文件类型暂不支持预览"], "an unsupported card explains the refusal instead of opening")

  press(remove)
  assert.deepEqual(attachmentList(), [
    { path: md, kind: "file", bytes: 4096 },
    { path: zip, kind: "file", bytes: 2048 },
  ])
  assert.equal(doc.box.children.length, 2, "one remove takes that one attachment, not the strip")
  assert.equal(composeMessage("发"), `[file:${md}] [file:${zip}] 发`)
  __resetAttachments()
})


test("a video chip renders its player, preview trigger and keeps the file marker", () => {
  __resetAttachments()
  const doc = mount()
  const video = "/root/.ctrl/agents/main/media/20261221T060247Z-076b71.mp4"
  assert.equal(addAttachment({ path: video, kind: "file", bytes: 2 * 1024 * 1024 }), true)
  const chip = doc.box.children[0]
  assert.equal(chip.dataset.kind, "video", "a video path is normalized even when restored as a file marker")
  assert.equal(chip.dataset.preview, "true")
  assert.equal(chip.dataset.previewKind, "video")
  const main = chip.children[0]
  assert.equal(main.getAttribute("data-preview-kind"), "video")
  assert.equal(main.getAttribute("data-preview-url"), "/media/20261221T060247Z-076b71.mp4")
  assert.equal(main.getAttribute("aria-label"), "预览 20261221T060247Z-076b71.mp4")
  const media = main.children[0]
  const thumb = media.children[0]
  assert.equal(thumb.tagName, "VIDEO")
  assert.match(thumb.className, /\bcomposer-chip-thumb\b/)
  assert.match(thumb.className, /\bcomposer-chip-video\b/)
  assert.equal(thumb.muted, true)
  assert.equal(thumb.playsInline, true)
  assert.equal(thumb.preload, "metadata")
  assert.equal(thumb.src, "/media/20261221T060247Z-076b71.mp4")
  assert.equal(thumb.getAttribute("muted"), "")
  assert.equal(thumb.getAttribute("playsinline"), "")
  assert.equal(composeMessage("看看"), `[file:${video}] 看看`, "video markers keep the existing file protocol")
  assert.equal(markerOf({ kind: "video", path: video }), `[file:${video}]`)
  takeAttachments()
  assert.equal(absorbMarkers(`[file:${video}]`), "")
  assert.equal(attachmentList()[0]?.kind, "video", "a restored queue marker paints a video chip again")
  __resetAttachments()
})

test("the attachment card keeps the long name truncated and the remove target finger sized", () => {
  const css = moduleText("attach.css")
  assert.match(css, /\.composer-chip\s*\{[^}]*display: inline-flex/)
  assert.match(css, /\.composer-chip-text\s*\{[^}]*overflow: hidden;[^}]*white-space: nowrap;[^}]*text-overflow: ellipsis;/s)
  assert.match(css, /\.composer-chip-thumb\s*\{[^}]*object-fit: cover;/s)
  assert.match(css, /\.composer-chip-x\s*\{[^}]*min-height: 48px;/s)
  assert.equal(/\.composer-chip[^}]*box-shadow/.test(css), false, "hover and press never lift the card with a shadow")
})

test("sending takes the strip, and a restored queue line puts its markers back into it", () => {
  __resetAttachments()
  mount()
  addAttachment({ path: "/m/shot.png", kind: "image", bytes: 4096 })
  addAttachment({ path: "/m/notes.md", kind: "file" })
  assert.equal(composeMessage("看这两份"), "[image:/m/shot.png] [file:/m/notes.md] 看这两份")
  const taken = takeAttachments()
  assert.equal(taken.length, 2)
  assert.deepEqual(attachmentList(), [], "a sent message leaves no chip behind")

  const back = absorbMarkers("[image:/m/shot.png] [file:/m/notes.md]\n第二行")
  assert.equal(back, "第二行", "the markers leave the restored text")
  assert.deepEqual(
    attachmentList().map((item) => [item.kind, item.path]),
    [
      ["image", "/m/shot.png"],
      ["file", "/m/notes.md"],
    ],
  )
  assert.equal(dropAttachment("/m/notes.md"), true)
  assert.equal(dropAttachment("/m/notes.md"), false, "nothing to remove is not a change")

  putAttachments(taken)
  assert.deepEqual(
    attachmentList().map((item) => item.path),
    ["/m/shot.png", "/m/notes.md"],
    "a refused send hands the same chips back",
  )
  __resetAttachments()
})

test("the field is a plain textarea again: attaching writes a chip, not marker text", () => {
  const composer = moduleText("composer.js")
  const attach = composer.slice(composer.indexOf("async function attachFiles(list) {"), composer.indexOf("function pastedImages"))
  assert.match(attach, /addAttachment\(\{ path: saved\.path/, "the upload lands on the strip")
  assert.equal(/insertSnippet\(saved/.test(attach), false, "the marker never goes into the field")
  assert.equal(/`\[(image|file):\$\{saved\.path\}\]`/.test(attach), false, "the field is not a marker store")

  const send = composer.slice(composer.indexOf("async function sendMessage() {"), composer.indexOf("async function abortTurn()"))
  assert.match(send, /const text = composeMessage\(draft\)\.trim\(\)/, "the wire text is built from the strip at send time")
  assert.match(send, /takeAttachments\(\)/, "a sent message clears its chips")
  assert.match(send, /els\.input\.value = draft/, "a failed send puts the words back and keeps the chips")

  const queue = moduleText("composer-queue.js")
  assert.match(queue, /els\.input\.value = absorbMarkers\(/, "a queue line put back in the field becomes chips again")
})

test("the strip stands inside the composer box, above the field, and the box unfolds for it", () => {
  const html = moduleText("index.html")
  const form = html.indexOf('id="composer"')
  const strip = html.indexOf('id="composer-attach"')
  const box = html.indexOf('id="composer-box"')
  const field = html.indexOf('id="composer-line"')
  assert.ok(form >= 0 && strip > form && box > strip && field > box, "the strip stands inside the form, above the box and its field")
  assert.match(html.slice(strip, strip + 90), /hidden/, "it starts hidden, with nothing attached")

  const css = moduleText("attach.css")
  assert.match(css, /\.composer-attach\s*\{[^}]*display: flex/)
  assert.match(css, /\.composer-attach\[hidden\]\s*\{\s*display: none/)
  assert.match(css, /\.composer-chip\s*\{[^}]*display: inline-flex/)
  assert.match(css, /\.composer-chip-text\s*\{[^}]*text-overflow: ellipsis/)

  const shape = moduleText("composer-shape.js")
  assert.match(shape, /deps\.form\.classList\.contains\("is-attached"\)/, "a chip holds the box open like the words do")
  assert.match(moduleText("composer.js"), /classList\.toggle\("is-attached", count > 0\)/)
})

test("DESIGN.md says where a marker is read now", () => {
  const design = read("DESIGN.md")
  assert.equal(design.includes("A marker is read only in prose."), false, "the old sentence is gone")
  assert.match(design, /A marker is read in prose, and the composer's field never shows one\./)
  assert.match(design, /the marker is\nwritten into the message only at send time/, "the doc names when the marker is written")
  assert.match(design, /`\[image:<path>\]` and `\[file:<path>\]`/, "and the protocol it keeps")
  assert.match(design, /or an attachment stands on the strip/, "the unfold rule covers the strip")
})

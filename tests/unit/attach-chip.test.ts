import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  ATTACHMENT_ACCEPT,
  attachmentBytes,
  attachmentKind,
  attachmentMeta,
  attachmentMaxBytes,
  attachmentPreviewUrl,
  attachmentRejectReason,
  bareExtension,
  fileKind,
  isVideoType,
  previewKind,
  previewTarget,
  rememberAttachment,
  rememberAttachmentMeta,
  splitImageMarkers,
  videoName,
  VIDEO_EXTENSIONS,
  VIDEO_MAX_BYTES,
  VIDEO_TYPES,
} from "../../src/web/public/images.js"
import { byteText, percentText, progressText, uploadAttachment } from "../../src/web/public/upload.js"
import { appSources, moduleText } from "./app-source.ts"
import { rmTreeSync } from "../support/scratch.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

interface FakeNode {
  tagName: string
  className: string
  textContent: string
  title: string
  href: string
  children: FakeNode[]
  appendChild: (child: FakeNode) => FakeNode
  getAttribute: (name: string) => string | null
  setAttribute: (name: string, value: string) => void
}

function fake(tag: string): FakeNode {
  const attributes = new Map<string, string>()
  const node: FakeNode = {
    tagName: tag.toUpperCase(),
    className: "",
    textContent: "",
    title: "",
    href: "",
    children: [],
    appendChild(child) {
      node.children.push(child)
      return child
    },
    getAttribute: (name) => attributes.get(name) ?? null,
    setAttribute: (name, value) => {
      attributes.set(name, value)
    },
  }
  return node
}

function el(tag: string, className?: string, text?: string): FakeNode {
  const node = fake(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = String(text)
  return node
}

interface Chips {
  fileLabel: (file: unknown) => string
  fileChip: (file: unknown, bytes?: number) => FakeNode
  invalidAttachmentChip: (raw: unknown) => FakeNode
  imageThumb: (file: unknown, bytes?: number) => FakeNode
}

function chips(): Chips {
  const source = moduleText("cards.js")
  const start = source.indexOf("function fileLabel(file)")
  const end = source.indexOf("export {", start)
  assert.ok(start >= 0 && end > start, "cards.js keeps its chip builders above the export list")
  const build = new Function(
    "el",
    "mediaName",
    "mediaUrl",
    "imageName",
    "videoName",
    "videoThumb",
    "document",
    `${source.slice(start, end)}\nreturn { fileLabel, fileChip, invalidAttachmentChip, imageThumb }`,
  ) as (
    el: unknown,
    mediaName: unknown,
    mediaUrl: unknown,
    imageName: unknown,
    videoName: unknown,
    videoThumb: unknown,
    document: unknown,
  ) => Chips
  return build(el, mediaNameOf, mediaUrlOf, mediaNameOf, () => "", () => null, { createElement: (tag: string) => fake(tag) })
}

function mediaNameOf(file: unknown): string {
  const name = String(file ?? "").split("/").pop() || ""
  return /^\d{8}T\d{6}Z-[0-9a-f]{6}\.(png|jpg|jpeg|webp)$/.test(name) ? name : ""
}

function mediaUrlOf(file: unknown): string {
  const name = mediaNameOf(file)
  return name ? `/media/${encodeURIComponent(name)}` : ""
}

test("a file name is classified as image, text or binary from its extension", () => {
  assert.equal(fileKind({ name: "shot.png", type: "image/png" }), "image")
  assert.equal(fileKind({ name: "shot.webp" }), "image")
  assert.equal(fileKind({ name: "notes.md", type: "text/markdown" }), "text")
  assert.equal(fileKind({ name: "data.CSV" }), "text")
  assert.equal(fileKind({ name: "bundle.zip", type: "application/zip" }), "binary")
  assert.equal(fileKind({ name: "no-extension", type: "image/png" }), "image", "a pasted picture may arrive without a name")
  assert.equal(fileKind({ name: "page.html", type: "text/html" }), "text")
  assert.equal(fileKind({ name: "run.php" }), "binary")
  assert.equal(fileKind(null), "binary")
  assert.equal(attachmentKind(bareExtension("notes.md")), "text")
  assert.equal(bareExtension("page.html"), "html")
  assert.equal(ATTACHMENT_ACCEPT.startsWith("image/png,image/jpeg,image/webp"), true)
  assert.equal(ATTACHMENT_ACCEPT.includes(".md"), true)
  assert.equal(ATTACHMENT_ACCEPT.includes(".html"), true, "the picker offers html attachments")
  assert.equal(ATTACHMENT_ACCEPT.includes(".svg"), false)
  assert.match(moduleText("index.html"), /id="file"[\s\S]*?accept="[^"]*\.html/)
})


test("videos are accepted next to pictures in the picker and classified across extensions and MIME types", () => {
  assert.equal(ATTACHMENT_ACCEPT.startsWith("image/png,image/jpeg,image/webp"), true)
  assert.equal(ATTACHMENT_ACCEPT.includes("image/*"), true)
  assert.equal(ATTACHMENT_ACCEPT.includes("video/*"), true)
  for (const mime of VIDEO_TYPES) assert.equal(ATTACHMENT_ACCEPT.includes(mime), true, mime)
  for (const extension of VIDEO_EXTENSIONS) assert.equal(ATTACHMENT_ACCEPT.includes(`.${extension}`), true, extension)
  assert.equal(ATTACHMENT_ACCEPT.includes(".md"), true)
  assert.equal(ATTACHMENT_ACCEPT.includes(".html"), true)
  assert.equal(ATTACHMENT_ACCEPT.includes(".bin"), true)
  assert.equal(VIDEO_EXTENSIONS.join(","), "mp4,m4v,mov,webm,3gp,ogv")
  assert.equal(VIDEO_TYPES.length, VIDEO_EXTENSIONS.length)
  assert.equal(VIDEO_MAX_BYTES, 100 * 1024 * 1024)
  assert.equal(attachmentMaxBytes("video"), 100 * 1024 * 1024)
  assert.equal(attachmentMaxBytes("image"), 5 * 1024 * 1024)
  assert.equal(attachmentMaxBytes("file"), 25 * 1024 * 1024)
  assert.equal(isVideoType("video/mp4"), true)
  assert.equal(isVideoType("video/quicktime"), true)
  assert.equal(isVideoType("image/png"), false)
  assert.equal(isVideoType(undefined), false)
  assert.equal(attachmentKind("mp4"), "video")
  assert.equal(attachmentKind(bareExtension("clip.MOV")), "video")
  assert.equal(fileKind({ name: "clip.mp4" }), "video")
  assert.equal(fileKind({ name: "clip.webm", type: "" }), "video")
  assert.equal(fileKind({ name: "clip", type: "video/quicktime" }), "video")
  assert.equal(fileKind({ name: "clip.avi", type: "video/x-msvideo" }), "binary")
  assert.equal(fileKind({ name: "shot.png", type: "" }), "image")
  assert.equal(attachmentRejectReason({ name: "clip.mp4", type: "video/mp4" }), "")
  assert.equal(attachmentRejectReason({ name: "clip.mov", type: "" }), "")
  assert.equal(
    attachmentRejectReason({ name: "clip.avi", type: "video/x-msvideo" }),
    "不支持的视频格式：.avi（支持 mp4、mov、m4v、webm、3gp、ogv）",
  )
  assert.equal(
    attachmentRejectReason({ name: "clip.mkv", type: "video/x-matroska" }),
    "不支持的视频格式：.mkv（支持 mp4、mov、m4v、webm、3gp、ogv）",
  )
  assert.match(attachmentRejectReason({ name: "clip", type: "video/x-msvideo" }), /不支持的视频格式/)
  assert.equal(attachmentRejectReason({ name: "notes.md", type: "text/markdown" }), "")
  assert.equal(videoName("/root/.ctrl/agents/main/media/20240304T050607Z-abcdef.mp4"), "20240304T050607Z-abcdef.mp4")
  assert.equal(videoName("/root/.ctrl/agents/main/media/20240304T050607Z-abcdef.png"), "")
  assert.equal(attachmentPreviewUrl("/root/.ctrl/agents/main/media/20240304T050607Z-abcdef.mp4"), "")
  assert.equal(previewKind("/root/.ctrl/agents/main/media/20240304T050607Z-abcdef.mp4"), "video")
  assert.deepEqual(previewTarget("/root/.ctrl/agents/main/media/20240304T050607Z-abcdef.mp4"), {
    kind: "video",
    url: "/media/20240304T050607Z-abcdef.mp4",
    image: false,
  })
  assert.match(moduleText("index.html"), /accept="[^"]*video\/\*[^"]*\.mp4/)
  assert.match(moduleText("index.html"), /accept="[^"]*video\/\*[^"]*\.mov/)
})

test("a file marker leaves the prose and renders the chip with its basename and size", () => {
  const ui = chips()
  const parsed = splitImageMarkers("看 [file:/root/.ctrl/agents/main/media/notes.md] 这份")
  assert.deepEqual(parsed.images, ["/root/.ctrl/agents/main/media/notes.md"])
  assert.equal(parsed.text, "看 这份", "the marker is lifted out of the words")

  const chip = ui.fileChip(parsed.images[0], 12 * 1024)
  assert.equal(chip.className, "user-file")
  assert.equal(chip.textContent, "notes.md · 12 KB")
  assert.equal(chip.title, "/root/.ctrl/agents/main/media/notes.md")
  assert.equal(ui.fileChip("/a/b/tiny.txt", 12).textContent, "tiny.txt · 12 B")
  assert.equal(ui.fileChip("/a/b/big.zip", 3 * 1024 * 1024).textContent, "big.zip · 3 MB")
  assert.equal(ui.fileChip("/a/b/no-size.md").textContent, "no-size.md", "a size the page does not know is not invented")
  assert.equal(ui.imageThumb("/root/.ctrl/agents/main/media/notes.md").className, "user-file", "a stored text file is a chip")
  assert.equal(ui.imageThumb("/root/.ctrl/agents/main/media/notes.md").textContent, "notes.md")
})

test("a marker whose payload is empty or only dots paints the error chip instead of a chip named after it", () => {
  const ui = chips()
  for (const text of ["[file:...]", "[image:…]", "[file: . ]", "[file:]"]) {
    const parsed = splitImageMarkers(text)
    assert.equal(parsed.text, "", `${text} leaves no characters behind`)
    assert.equal(parsed.images.length, 1, `${text} is one broken marker`)
    const chip = ui.imageThumb(parsed.images[0])
    assert.equal(chip.className, "user-file is-invalid")
    assert.equal(chip.textContent, "附件标记无效")
    assert.equal(chip.title, text, "the marker the page could not read stays in title")
  }
  assert.deepEqual(splitImageMarkers("[image:]"), { text: "[image:]", images: [] }, "an empty image marker is still plain text")
})

test("the page keeps the size it was told so the settled chip can name it", () => {
  assert.equal(attachmentBytes("/m/aaaa.md"), undefined)
  rememberAttachment("/m/aaaa.md", 4096)
  assert.equal(attachmentBytes("/m/aaaa.md"), 4096)
  rememberAttachment("/m/aaaa.md", 0)
  assert.equal(attachmentBytes("/m/aaaa.md"), 4096, "a meaningless size never overwrites a real one")
})

test("attachment dimensions are remembered by path and by media name", () => {
  const path = "/root/.ctrl/agents/main/media/20260101T000000Z-aaaaaa.png"
  assert.equal(attachmentMeta(path), undefined)
  rememberAttachmentMeta(path, { width: 320, height: 200 })
  assert.deepEqual(attachmentMeta(path), { width: 320, height: 200 })
  assert.deepEqual(attachmentMeta("20260101T000000Z-aaaaaa.png"), { width: 320, height: 200 })
  rememberAttachmentMeta(path, { width: 0, height: 0 })
  assert.deepEqual(attachmentMeta(path), { width: 320, height: 200 }, "a meaningless pair never overwrites a real one")
  rememberAttachmentMeta({ "/root/.ctrl/agents/main/media/20260101T000000Z-bbbbbb.png": { width: 64, height: 48 } })
  assert.deepEqual(attachmentMeta("/root/.ctrl/agents/main/media/20260101T000000Z-bbbbbb.png"), { width: 64, height: 48 })
})

test("the uploader reports the bytes it has sent, through xhr because fetch has no upload event", () => {
  assert.equal(percentText(1, 4), "25%")
  assert.equal(percentText(9, 4), "100%", "a browser may overshoot the total by a rounding step")
  assert.equal(percentText(0, 0), "0%")
  assert.equal(byteText(512), "512 B")
  assert.equal(byteText(12 * 1024), "12 KB")
  assert.equal(byteText(1536 * 1024), "1.5 MB")
  assert.equal(progressText(512, 2048), "25% · 512 B / 2 KB")

  const upload = moduleText("upload.js")
  assert.match(upload, /new XMLHttpRequest\(\)/)
  assert.match(upload, /request\.upload\.addEventListener\("progress"/)
  assert.match(upload, /setRequestHeader\("x-file-name"/)
  assert.match(upload, /encodeURIComponent\(String\(file\.name/)
  assert.equal(/fetch\(/.test(upload), false, "an upload reads its progress from xhr, not from fetch")

  const app = appSources()
  assert.match(app, /"\/api\/v1\/agent\/files"/, "the page posts attachments to the file endpoint")
  assert.match(app, /uploadAttachment\(file, progress\.feed\)/)
  assert.match(
    moduleText("composer-attach.js"),
    /`\[\$\{kind\}:\$\{attachment\.path\}\]`/,
    "the marker is written from the stored path, at send time",
  )
})

test("the progress band sits above the field and is released when the last upload ends", () => {
  const html = moduleText("index.html")
  const band = html.indexOf('id="composer-progress"')
  const field = html.indexOf('class="composer-line"')
  const box = html.indexOf('id="composer-box"')
  assert.ok(box >= 0 && band > box && field > band, "the band is inside the box and above the field")
  assert.match(html.slice(band - 400, band), /hidden/, "it starts hidden")

  const css = moduleText("attach.css")
  assert.match(css, /\.composer-progress\s*\{[^}]*display: flex/)
  assert.match(css, /\.composer-progress-bar\s*\{[^}]*height: 4px/)
  assert.match(css, /\.user-file\.is-invalid\s*\{[^}]*color: var\(--fail\)/)
  assert.equal(html.indexOf('href="/attach.css"') > html.indexOf('href="/composer.css"'), true, "the sheet loads after the composer rules")

  const app = moduleText("composer.js")
  const attach = app.slice(app.indexOf("async function attachFiles(list) {"), app.indexOf("function pastedImages"))
  assert.match(attach, /progress\.begin\(/)
  assert.match(attach, /progress\.end\(\)/)
  assert.match(attach, /t\("composer\.0-exceeds-1-mb-and-was-not-uploaded"/)
  assert.match(attach, /t\("composer\.upload-failed-0"/)
  assert.match(attach, /attachmentMaxBytes\(fileKind\(file\)\)/)
})

test("a pasted or dropped file of any kind reaches the same attach path", () => {
  const app = moduleText("app.js")
  const paste = app.slice(app.indexOf("addEventListener(\"paste\""), app.indexOf("els.attach.addEventListener"))
  assert.equal(paste.includes("isImageType"), false, "the paste path no longer filters on an image type")
  assert.match(paste, /void attachFiles\(files\)/)
  const drop = app.slice(app.indexOf("addEventListener(\"drop\""), app.indexOf("els.input.addEventListener(\"keydown\""))
  assert.equal(drop.includes("isImageType"), false, "a dropped file of any kind is offered to the uploader")
  assert.match(drop, /void attachFiles\(files\)/)
})

test("an upload that stops answering times out instead of holding the composer", async () => {
  class FakeXhr {
    static last: FakeXhr | null = null
    timeout = 0
    status = 0
    responseText = ""
    readonly upload = { addEventListener: () => {} }
    private readonly listeners = new Map<string, Array<() => void>>()
    open(): void {}
    setRequestHeader(): void {}
    send(): void {
      FakeXhr.last = this
    }
    addEventListener(name: string, handler: () => void): void {
      const list = this.listeners.get(name) ?? []
      list.push(handler)
      this.listeners.set(name, list)
    }
    fire(name: string): void {
      for (const handler of this.listeners.get(name) ?? []) handler()
    }
  }
  const global = globalThis as Record<string, unknown>
  const previous = global.XMLHttpRequest
  global.XMLHttpRequest = FakeXhr
  try {
    const pending = uploadAttachment({ name: "big.png", type: "image/png", size: 10 } as unknown as File, () => {})
    const request = FakeXhr.last
    assert.ok(request !== null, "the upload opened an xhr")
    assert.equal(request.timeout, 120_000, "the upload carries a deadline so a stalled server cannot freeze the progress band forever")
    const big = uploadAttachment({ name: "big.mov", type: "video/quicktime", size: 25_000_000 } as unknown as File, () => {})
    const bigRequest = FakeXhr.last
    assert.ok(bigRequest !== null && bigRequest !== request, "the second upload opened its own xhr")
    assert.equal(bigRequest.timeout, 250_000, "a maximum-size file gets a deadline scaled to its size instead of the floor")
    bigRequest.fire("timeout")
    await assert.rejects(big, /超时/)
    request.fire("timeout")
    await assert.rejects(pending, /超时/)
  } finally {
    if (previous === undefined) delete global.XMLHttpRequest
    else global.XMLHttpRequest = previous
  }
})

test("a written text file is the one thing the endpoint accepts as a text part", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-files-web-"))
  try {
    const file = path.join(dir, "notes.md")
    writeFileSync(file, "# hi\n")
    assert.equal(bareExtension(file), "md")
    assert.equal(splitImageMarkers(`[file:${file}]`).images[0], file)
  } finally {
    rmTreeSync(dir)
  }
})

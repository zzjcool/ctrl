import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  IMAGE_MAX_BYTES,
  isImageType,
  mediaName,
  mediaUrl,
  splitImageMarkers,
} from "../../src/web/public/images.js"
import { appSources } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const publicDir = path.join(repoRoot, "src/web/public")

function read(name: string): string {
  return readFileSync(path.join(publicDir, name), "utf8")
}

test("a user message is split into its prose and its image paths", () => {
  assert.deepEqual(splitImageMarkers("just words"), { text: "just words", images: [] })
  assert.deepEqual(splitImageMarkers("[image:/a.png]"), { text: "", images: ["/a.png"] })
  assert.deepEqual(splitImageMarkers("看这个 [image:/a.png] 是什么"), {
    text: "看这个 是什么",
    images: ["/a.png"],
  })
  assert.deepEqual(splitImageMarkers("[image:/a.png] [image:/b.webp]"), {
    text: "",
    images: ["/a.png", "/b.webp"],
  })
  assert.deepEqual(splitImageMarkers("one\ntwo [image:/a.png]\nthree"), {
    text: "one\ntwo\nthree",
    images: ["/a.png"],
  })
  assert.deepEqual(splitImageMarkers("[image:]"), { text: "[image:]", images: [] }, "an empty marker is not a marker")
  assert.deepEqual(splitImageMarkers("keep  my   spacing"), { text: "keep  my   spacing", images: [] })
  assert.deepEqual(splitImageMarkers(null), { text: "", images: [] })
})

test("a marker inside a fenced code block is the code's characters, not an attachment", () => {
  assert.deepEqual(splitImageMarkers("```\n[image:/a.png]\n```"), { text: "```\n[image:/a.png]\n```", images: [] })
  assert.deepEqual(splitImageMarkers("```js\n[file:/a.md]\n```"), { text: "```js\n[file:/a.md]\n```", images: [] })
  assert.deepEqual(splitImageMarkers("~~~\n[image:/a.png]\n~~~"), { text: "~~~\n[image:/a.png]\n~~~", images: [] })
})

test("a marker inside inline code is the code's characters, not an attachment", () => {
  assert.deepEqual(splitImageMarkers("写 `[image:/a.png]` 这样"), { text: "写 `[image:/a.png]` 这样", images: [] })
  assert.deepEqual(splitImageMarkers("看 `[file:/a.md]` 这样"), { text: "看 `[file:/a.md]` 这样", images: [] })
  assert.deepEqual(splitImageMarkers("``[image:/a.png]``"), { text: "``[image:/a.png]``", images: [] })
})

test("a marker outside code still becomes a thumbnail", () => {
  assert.deepEqual(splitImageMarkers("看这个 [image:/a.png] 是什么"), { text: "看这个 是什么", images: ["/a.png"] })
  assert.deepEqual(splitImageMarkers("```\ncode\n```\n看这个 [image:/a.png]"), {
    text: "```\ncode\n```\n看这个",
    images: ["/a.png"],
  })
})

test("a marker between two code blocks is still a thumbnail", () => {
  const text = "```\n[image:/in1.png]\n```\n看 [image:/out.png]\n```\n[image:/in2.png]\n```"
  assert.deepEqual(splitImageMarkers(text), {
    text: "```\n[image:/in1.png]\n```\n看\n```\n[image:/in2.png]\n```",
    images: ["/out.png"],
  })
})

test("an unclosed fence swallows the rest of the message", () => {
  assert.deepEqual(splitImageMarkers("```\n[image:/b.png]"), { text: "```\n[image:/b.png]", images: [] })
  assert.deepEqual(splitImageMarkers("看 [image:/a.png]\n```\n[image:/b.png]\n没有收尾"), {
    text: "看\n```\n[image:/b.png]\n没有收尾",
    images: ["/a.png"],
  })
})

test("only a stored media name becomes a thumbnail url", () => {
  assert.equal(mediaName("/root/.ctrl/agents/main/media/20240304T050607Z-abcdef.png"), "20240304T050607Z-abcdef.png")
  assert.equal(mediaUrl("/root/.ctrl/agents/main/media/20240304T050607Z-abcdef.jpg"), "/media/20240304T050607Z-abcdef.jpg")
  assert.equal(mediaName("/tmp/shot.png"), "")
  assert.equal(mediaUrl("/tmp/shot.png"), "")
  assert.equal(mediaName("../../agent.json"), "")
  assert.equal(mediaUrl("../../etc/passwd.png"), "")
  assert.equal(mediaName("20240304T050607Z-abcdef.gif"), "")
})

test("the page accepts the same three types and the same 5 MB ceiling as the server", () => {
  assert.equal(isImageType("image/png"), true)
  assert.equal(isImageType("image/jpeg"), true)
  assert.equal(isImageType("image/webp"), true)
  assert.equal(isImageType("image/gif"), false)
  assert.equal(isImageType("text/plain"), false)
  assert.equal(isImageType(undefined), false)
  assert.equal(IMAGE_MAX_BYTES, 5 * 1024 * 1024)
})

test("the composer wires paste, drop and a file button to the upload endpoint", () => {
  const html = read("index.html")
  assert.match(html, /id="attach"/)
  assert.match(html, /id="attach"[^>]*>\s*<span class="icon" data-icon="file"/, "the attach button names the attachment, not a picture")
  assert.match(read("icons.js"), /^\s{2}"file":/m, "the attach button names the file glyph, so icons.js must vendor it")
  assert.match(html, /id="file"/)
  assert.match(html, /accept="image\/png,image\/jpeg,image\/webp,[^"]*\.html[,"]/)
  assert.match(html, /accept="[^"]*image\/\*[^"]*video\/\*[^"]*\.mp4[^"]*\.mov/)
  assert.match(html, /accept="[^"]*\.webm[^"]*\.3gp[^"]*\.ogv/)
  assert.match(html, /可粘贴或拖入图片\/视频\/文件/)
  assert.match(html, /id="file"[^>]*multiple/s)

  const app = appSources()
  assert.match(app, /"\/api\/v1\/agent\/images"/)
  assert.match(app, /addEventListener\("paste"/)
  assert.match(app, /addEventListener\("drop"/)
  assert.match(app, /addEventListener\("dragover"/)
  assert.match(app, /clipboardData/)
  assert.match(app, /els\.file\.click\(\)/)
  assert.match(read("composer-attach.js"), /`\[\$\{kind\}:\$\{attachment\.path\}\]`/, "an uploaded picture becomes a marker from its stored path")
  assert.match(app, /user-images/)
})

test("a thumbnail is capped so a long picture reads and its slot exists before the picture lands", () => {
  const styles = read("styles.css")
  const rule = /\.user-image img\s*\{([^}]*)\}/.exec(styles)
  assert.ok(rule, "styles.css needs a .user-image img rule")
  assert.match(String(rule[1]), /max-height:\s*var\(--clamp-media-msg\)/)
  assert.match(styles, /--clamp-media-msg:\s*420px/, "the message thumbnail cap is a clamp token, not a rule-local literal")
  const cap = /--clamp-media-msg:\s*(\d+)px/.exec(styles)?.[1]
  assert.ok(Number(cap) >= 380, `a 1170x2532 screenshot shows at ${cap}px, so the cap keeps its long edge readable`)
  const slot = /\.user-image:not\(\.is-loaded\)\s*\{([^}]*)\}/.exec(styles)
  assert.ok(slot, "styles.css needs a .user-image slot for the state before the picture lands")
  assert.match(String(slot[1]), /min-height:\s*calc\(var\(--clamp-media\) \/ 2\)/, "the empty slot is a box, not a 2px line")
  assert.match(String(slot[1]), /min-width:\s*calc\(var\(--clamp-media\) \/ 2\)/, "and it holds that width before the picture lands")
  const landed = /\.user-image\s*\{([^}]*)\}/.exec(styles)
  assert.ok(landed, "styles.css needs a .user-image rule")
  assert.doesNotMatch(String(landed[1]), /min-(height|width):/, "the loaded frame must not keep the reservation: it would paint a band under a short wide picture")

  const app = appSources()
  assert.match(app, /link\.target = "_blank"/)
  assert.match(app, /link\.rel = "noopener"/)
})

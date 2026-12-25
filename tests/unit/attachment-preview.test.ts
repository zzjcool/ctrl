import assert from "node:assert/strict"
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { attachmentPreviewKind, bareExtension } from "../../src/media/extensions.ts"
import { resolveAttachmentPreview } from "../../src/server/preview-routes.ts"
import { attachmentPreviewUrl, mediaUrl, previewKind, previewTarget } from "../../src/web/public/images.js"
import { rmTree } from "../support/scratch.ts"

const MEDIA = "/root/.ctrl/agents/main/media"

test("the page and the server classify the same attachment types as previewable", () => {
  const cases: Array<[string, string]> = [
    ["shot.png", "image"],
    ["shot.jpg", "image"],
    ["shot.jpeg", "image"],
    ["shot.webp", "image"],
    ["clip.mp4", "video"],
    ["clip.m4v", "video"],
    ["clip.mov", "video"],
    ["clip.webm", "video"],
    ["clip.3gp", "video"],
    ["clip.ogv", "video"],
    ["clip.avi", ""],
    ["shot.gif", ""],
    ["icon.svg", ""],
    ["notes.md", "text"],
    ["code.ts", "text"],
    ["data.json", "text"],
    ["trace.log", "text"],
    ["rows.csv", "text"],
    ["page.html", "html"],
    ["paper.pdf", "pdf"],
    ["archive.zip", ""],
    ["archive.tar", ""],
    ["program.bin", ""],
    ["run.php", ""],
  ]
  for (const [name, kind] of cases) {
    assert.equal(previewKind(name), kind, `${name} classifies in the page`)
    const extension = bareExtension(name)
    const serverKind = extension === undefined ? null : attachmentPreviewKind(extension)
    assert.equal(serverKind ?? "", kind, `${name} classifies the same on the server`)
    assert.equal(attachmentPreviewKind(name.split(".").pop() ?? ""), serverKind, `${name} keeps the extension table in sync`)
  }
})

test("only stored media names become preview targets, with image and attachment urls split", () => {
  const png = `${MEDIA}/20261221T060244Z-076b6e.png`
  const md = `${MEDIA}/20261221T060245Z-076b6f.md`
  const html = `${MEDIA}/20261221T060246Z-076b70.html`
  const pdf = `${MEDIA}/20261221T060247Z-076b71.pdf`
  const zip = `${MEDIA}/20261221T060248Z-076b72.zip`
  const video = `${MEDIA}/20261221T060249Z-076b73.mp4`
  assert.equal(previewKind("clip.mp4"), "video")
  assert.deepEqual(previewTarget(png), { kind: "image", url: mediaUrl(png), image: true })
  assert.deepEqual(previewTarget(video), { kind: "video", url: mediaUrl(video), image: false })
  assert.deepEqual(previewTarget(md), {
    kind: "text",
    url: "/api/v1/preview?attachment=20261221T060245Z-076b6f.md",
    image: false,
  })
  assert.deepEqual(previewTarget(html), {
    kind: "html",
    url: "/api/v1/preview?attachment=20261221T060246Z-076b70.html",
    image: false,
  })
  assert.deepEqual(previewTarget(pdf), {
    kind: "pdf",
    url: "/api/v1/preview?attachment=20261221T060247Z-076b71.pdf",
    image: false,
  })
  assert.equal(previewTarget(zip), null)
  assert.equal(previewTarget("/tmp/secret.png"), null, "a path outside the stored media name never previews")
  assert.equal(attachmentPreviewUrl(`${MEDIA}/20261221T060244Z-076b6e.png`), "", "images use the media url instead")
  assert.equal(attachmentPreviewUrl("../../agent.json"), "")
})

test("attachment preview resolution stays inside the media directory and refuses unsupported types", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-attach-preview-"))
  try {
    const media = path.join(home, "media")
    await mkdir(media, { recursive: true })
    const text = "20261221T060244Z-0a0001.txt"
    const html = "20261221T060245Z-0a0002.html"
    const pdf = "20261221T060246Z-0a0003.pdf"
    const image = "20261221T060247Z-0a0004.png"
    const zip = "20261221T060248Z-0a0005.zip"
    const binary = "20261221T060249Z-0a0006.bin"
    const video = "20261221T060251Z-0a0008.mp4"
    await writeFile(path.join(media, text), "hello preview")
    await writeFile(path.join(media, video), Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(8)]))
    await writeFile(path.join(media, html), "<h1>report</h1><script>window.x = 1</script>")
    await writeFile(path.join(media, pdf), "%PDF-1.4\n")
    await writeFile(path.join(media, image), "png")
    await writeFile(path.join(media, zip), "PK")
    await writeFile(path.join(media, binary), "bin")
    await writeFile(path.join(home, "agent.json"), "{\"secret\":true}")
    await symlink(path.join(home, "agent.json"), path.join(media, "20261221T060250Z-0a0007.txt"))

    const textResolved = await resolveAttachmentPreview(home, text)
    const htmlResolved = await resolveAttachmentPreview(home, html)
    const pdfResolved = await resolveAttachmentPreview(home, pdf)
    const imageResolved = await resolveAttachmentPreview(home, image)
    const videoResolved = await resolveAttachmentPreview(home, video)
    assert.equal(textResolved.kind, "ok")
    assert.equal(textResolved.kind === "ok" ? textResolved.preview : "", "text")
    assert.equal(htmlResolved.kind === "ok" ? htmlResolved.preview : "", "html")
    assert.equal(pdfResolved.kind === "ok" ? pdfResolved.preview : "", "pdf")
    assert.equal(imageResolved.kind === "ok" ? imageResolved.preview : "", "image")
    assert.equal(videoResolved.kind, "ok")
    assert.equal(videoResolved.kind === "ok" ? videoResolved.preview : "", "video")
    assert.equal((await resolveAttachmentPreview(home, zip)).kind, "missing")
    assert.equal((await resolveAttachmentPreview(home, binary)).kind, "missing")

    for (const attempt of ["", "../agent.json", "..%2Fagent.json", "/etc/passwd.txt", ".hidden.txt", "sub/dir.txt", "20261221T060244Z-0a0001.txt/../agent.json"]) {
      const resolved = await resolveAttachmentPreview(home, attempt)
      assert.notEqual(resolved.kind, "ok", `${attempt} cannot resolve`)
    }
    const escaped = await resolveAttachmentPreview(home, "20261221T060250Z-0a0007.txt")
    assert.equal(escaped.kind, "reject")
    assert.equal(escaped.kind === "reject" ? escaped.status : 0, 403, "a symlink out of the media directory is refused")
  } finally {
    await rmTree(home)
  }
})

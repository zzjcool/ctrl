import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, loadApp } from "./app-module.ts"

await loadApp()
const cards = (await import(new URL("../../src/web/public/cards.js", import.meta.url).href)) as Record<string, any>

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/web/public")

const SHOT = "/tmp/ctrl-live-shot-2.png"

const RECEIPT = `attached ${SHOT} — you will see it on the next step`

function sourceOf(file: string): string {
  return `/api/v1/image?path=${encodeURIComponent(file)}`
}

function painted(path = SHOT, output = RECEIPT, ok = true): Record<string, any> {
  const card = cards.createCard("view_image")
  cards.fillCall(card, { name: "view_image", args: { path } }, "2026-01-01T00:00:00.000Z")
  cards.finishCard(card, { name: "view_image", ok, output }, "2026-01-01T00:00:01.000Z")
  return card
}

function artifactName(card: Record<string, any>): string | null {
  return card.outDoneEl.querySelector(".tool-artifact-name")?.textContent ?? null
}

function click(node: Record<string, any>): void {
  for (const handler of node.handlers.get("click") ?? []) handler({ target: node })
}

function tagged(node: unknown, tag: string, found: Record<string, any>[] = []): Record<string, any>[] {
  const current = node as Record<string, any>
  if (!current || typeof current !== "object") return found
  if (String(current.tagName ?? "").toUpperCase() === tag.toUpperCase()) found.push(current)
  for (const child of (current.children as unknown[]) ?? []) tagged(child, tag, found)
  return found
}

function ruleBody(css: string, selector: string): string {
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (String(match[1]).trim() === selector) return String(match[2])
  }
  assert.fail(`missing CSS rule ${selector}`)
}

test("a successful view_image card shows a filename artifact and preview action instead of an inline picture", () => {
  const card = painted()
  assert.equal(card.root.className, "tool")
  assert.equal(card.root.classList.contains("has-media"), false)
  assert.equal(card.root.querySelector(".tool-image"), null)
  assert.equal(card.root.querySelector(".tool-preview"), null)
  assert.equal(tagged(card.root, "img").length, 0, "the card holds no inline image node")
  const artifact = card.outDoneEl.querySelector(".tool-artifact")
  assert.ok(artifact, "the result names the picture as an artifact")
  assert.match(String(artifact.innerHTML), /tool-artifact-icon/)
  assert.match(String(artifact.innerHTML), /<svg/)
  assert.equal(artifactName(card), "ctrl-live-shot-2.png")
  assert.equal(card.pre.className, "tool-out-text")
  assert.equal(card.pre.textContent, RECEIPT, "the output row still carries the receipt")
  const previewBtn = card.previewBtn
  assert.equal(previewBtn.hidden, false)
  assert.equal(previewBtn.disabled, false)
  assert.equal(previewBtn.dataset.toolAct, "preview")
  assert.equal(previewBtn.textContent, "预览")
  assert.equal(previewBtn.getAttribute("data-preview-image-url"), sourceOf(SHOT))
  assert.equal(previewBtn.getAttribute("aria-label"), "预览 ctrl-live-shot-2.png")
})

test("a result whose call row was never seen still names the picture it attached", () => {
  const card = cards.createCard("view_image")
  cards.finishCard(card, { name: "view_image", ok: true, output: RECEIPT }, "2026-01-01T00:00:01.000Z")
  assert.equal(artifactName(card), "ctrl-live-shot-2.png")
  assert.equal(card.pre.textContent, RECEIPT)
  assert.equal(card.previewBtn.hidden, false)
  assert.equal(card.previewBtn.getAttribute("data-preview-image-url"), sourceOf(SHOT))
  assert.equal(card.root.querySelector(".tool-image"), null)
})

test("view_image accepts only absolute png jpeg and webp paths", () => {
  for (const file of ["/tmp/a.png", "/tmp/a.jpg", "/tmp/a.jpeg", "/tmp/a.webp", "/tmp/a.PNG"]) {
    const card = painted(file)
    const name = file.split("/").pop() ?? file
    assert.equal(artifactName(card), name, `${file} is accepted`)
    assert.equal(card.previewBtn.hidden, false)
    assert.equal(card.previewBtn.getAttribute("data-preview-image-url"), sourceOf(file))
  }
  for (const [label, file] of [
    ["a text file", "/tmp/notes.txt"],
    ["a gif", "/tmp/notes.gif"],
    ["a relative path", "shots/ctrl.png"],
    ["an empty path", ""],
    ["a multiline path", "/tmp/a\n.png"],
    ["an overlong path", `/tmp/${"a".repeat(1024)}.png`],
  ] as const) {
    const card = painted(file, "attached", true)
    assert.equal(card.outDoneEl.querySelector(".tool-artifact"), null, `${label} draws no artifact`)
    assert.equal(card.previewBtn.hidden, true, `${label} hides the preview action`)
    assert.equal(tagged(card.root, "img").length, 0, `${label} draws no inline image`)
  }
  const receipt = cards.createCard("view_image")
  cards.finishCard(
    receipt,
    { name: "view_image", ok: true, output: "attached /tmp/notes.gif — you will see it" },
    "2026-01-01T00:00:01.000Z",
  )
  assert.equal(receipt.outDoneEl.querySelector(".tool-artifact"), null)
  assert.equal(receipt.previewBtn.hidden, true)
})

test("a failed view_image result keeps its text and hides the preview action", () => {
  const card = painted(SHOT, RECEIPT, false)
  assert.equal(card.root.dataset.state, "fail")
  assert.equal(card.root.classList.contains("has-media"), false)
  assert.equal(card.outDoneEl.querySelector(".tool-artifact"), null)
  assert.equal(card.root.querySelector(".tool-image"), null)
  assert.equal(tagged(card.root, "img").length, 0)
  assert.equal(card.pre.textContent, RECEIPT)
  assert.equal(card.pre.className, "tool-out-text")
  assert.equal(card.previewBtn.hidden, true)
  assert.equal(card.previewBtn.disabled, true)
})

test("only a successful view_image result gets an artifact and preview action", () => {
  const other = cards.createCard("bash")
  cards.fillCall(other, { name: "bash", args: { path: SHOT } }, "2026-01-01T00:00:00.000Z")
  cards.finishCard(other, { name: "bash", ok: true, output: "ok" }, "2026-01-01T00:00:01.000Z")
  assert.equal(other.outDoneEl.querySelector(".tool-artifact"), null)
  assert.equal(other.previewBtn.hidden, true)
  assert.equal(tagged(other.root, "img").length, 0)
})

test("a replayed result keeps one artifact and does not stack preview actions", () => {
  const card = painted()
  const previewBtn = card.previewBtn
  cards.finishCard(card, { name: "view_image", ok: true, output: RECEIPT }, "2026-01-01T00:00:02.000Z")
  const artifacts = card.outDoneEl.querySelectorAll(".tool-artifact")
  assert.equal(artifacts.length, 1)
  assert.equal(artifactName(card), "ctrl-live-shot-2.png")
  assert.equal(card.outDoneEl.children.length, 1)
  assert.equal(card.previewBtn, previewBtn)
  assert.equal(card.previewBtn.hidden, false)
  assert.equal(card.root.querySelector(".tool-image"), null)
  assert.equal(tagged(card.root, "img").length, 0)
})

test("clicking the preview action opens the one preview panel on that picture", () => {
  const card = painted()
  assert.equal(card.previewBtn.hidden, false)
  click(card.previewBtn)
  const body = element("preview-panel-body")
  assert.ok(body, "the preview panel body exists")
  const box = body.querySelector(".preview-image")
  assert.ok(box, "the panel mounts its image container")
  const img = tagged(box, "img")[0]
  assert.ok(img, "the panel draws the picture")
  assert.equal(img.getAttribute("src"), sourceOf(SHOT), "the panel asks for the same path the card names")
  assert.equal(element("preview-panel-name")?.textContent, "ctrl-live-shot-2.png", "the panel names the file, not the url")
  const panel = element("preview-panel")
  assert.equal(panel?.hidden, false, "the panel is open")
  assert.equal(panel?.classList.contains("is-open"), true)
  assert.equal(card.previewBtn.getAttribute("aria-expanded"), "true")
})

test("the B card CSS fixes view_image at 120px and styles its artifact instead of an inline picture", () => {
  const streamCss = readFileSync(path.join(webDir, "tool-stream.css"), "utf8")
  const previewCss = readFileSync(path.join(webDir, "preview.css"), "utf8")
  const tool = ruleBody(streamCss, ".tool")
  assert.match(tool, /height:\s*var\(--space-tool-card-height\);/, "the picture card shares the fixed 120px tool card")
  assert.match(tool, /grid-template-rows:\s*var\(--space-tool-head-height\)\s+var\(--space-tool-head-gap\)\s+var\(--space-tool-body-height\)\s+var\(--space-tool-foot-gap\)\s+var\(--space-tool-foot-height\);/)
  assert.doesNotMatch(streamCss, /\.tool-image\b/)
  assert.doesNotMatch(previewCss, /\.tool-image\b/)
  assert.doesNotMatch(previewCss, /\.tool-image-frame\b/)
  assert.doesNotMatch(streamCss, /\.has-media\b/)
  assert.doesNotMatch(previewCss, /\.has-media\b/)
  const artifact = ruleBody(streamCss, ".tool-artifact")
  assert.match(artifact, /display:\s*inline-flex;/)
  assert.match(artifact, /align-items:\s*center;/)
  assert.match(artifact, /gap:\s*var\(--space-2\);/)
  assert.match(ruleBody(streamCss, ".tool-artifact .icon svg"), /width:\s*16px;/)
  assert.match(ruleBody(streamCss, ".tool-artifact-name"), /text-overflow:\s*ellipsis;/)
  assert.match(ruleBody(streamCss, ".tool-artifact-name"), /color:\s*var\(--fg-body\);/)
  assert.match(ruleBody(streamCss, ".tool-act"), /cursor:\s*pointer;/)
  assert.match(ruleBody(streamCss, ".tool-act-primary"), /color:\s*var\(--accent\);/)
})

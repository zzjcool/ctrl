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

function imageHost(card: Record<string, any>): Record<string, any> | undefined {
  const children = card.root.children as Record<string, any>[]
  return children.find(
    (child) => child && typeof child.getAttribute === "function" && child.getAttribute("data-image-src") !== null,
  )
}

function tagged(node: unknown, tag: string, found: Record<string, any>[] = []): Record<string, any>[] {
  const current = node as Record<string, any>
  if (!current || typeof current !== "object") return found
  if (String(current.tagName ?? "").toUpperCase() === tag.toUpperCase()) found.push(current)
  for (const child of (current.children as unknown[]) ?? []) tagged(child, tag, found)
  return found
}

test("the picture a view_image call looked at is painted into its own card", () => {
  const card = painted()
  const host = imageHost(card)
  assert.ok(host, "a successful view_image result paints a picture, not a file-name chip")
  assert.equal(host.className, "tool-image")
  const children = card.root.children as Record<string, any>[]
  assert.ok(
    children.indexOf(host) < children.indexOf(card.details),
    "the picture sits above the output row, so it is visible with the output folded",
  )
  const frame = host.querySelector(".tool-image-frame")
  assert.ok(frame, "the picture lives in one clickable frame")
  assert.equal(frame.tagName, "BUTTON", "the frame is a real button, so it is reachable by keyboard")
  assert.equal(frame.getAttribute("data-preview-image-url"), sourceOf(SHOT), "the frame opens the routing image url")
  assert.equal(frame.getAttribute("aria-label"), "放大查看 ctrl-live-shot-2.png")
  const img = tagged(frame, "img")[0]
  assert.ok(img, "the frame holds the picture itself")
  assert.equal(img.src, sourceOf(SHOT), "the picture asks the image route for the exact path the tool read")
  assert.equal(img.alt, "ctrl-live-shot-2.png")
  assert.notEqual(img.loading, "lazy", "the picture loads with the row, not when it scrolls into view")
  const caption = host.querySelector(".tool-image-name")
  assert.ok(caption, "the file name stays as the caption")
  assert.equal(caption.textContent, "ctrl-live-shot-2.png")
  assert.equal(caption.title, SHOT, "the caption keeps the whole path in its title")
  assert.equal(card.pre.textContent, RECEIPT, "the output row still carries the tool receipt")
  assert.equal(card.details.hidden, false, "the output row is not hidden by the picture")
})

test("a result whose call row was never seen still names the picture it attached", () => {
  const card = cards.createCard("view_image")
  cards.finishCard(card, { name: "view_image", ok: true, output: RECEIPT }, "2026-01-01T00:00:01.000Z")
  const host = imageHost(card)
  assert.ok(host, "the receipt names the path when no tool call row arrived")
  const img = tagged(host, "img")[0]
  assert.equal(img.src, sourceOf(SHOT))
})

test("a picture that cannot load keeps the file name and states the reason", () => {
  const card = painted()
  const host = imageHost(card)
  assert.ok(host, "the picture was painted before it failed")
  const img = tagged(host, "img")[0]
  for (const handler of img.handlers.get("error") ?? []) handler()
  assert.equal(host.querySelector(".tool-image-frame"), null, "the broken picture frame is dropped")
  const note = host.querySelector(".tool-image-failed")
  assert.ok(note, "the fallback is one line, not a torn icon")
  assert.match(String(note.textContent), /^图片加载失败/)
  assert.equal(tagged(host, "img").length, 0, "no broken image node survives")
  assert.equal(host.querySelector(".tool-image-name").textContent, "ctrl-live-shot-2.png", "the file name stays")
  assert.equal(card.root.dataset.state, "ok", "a missing picture does not turn the tool result into a failure")
  assert.equal(card.pre.textContent, RECEIPT)
})

test("only a successful view_image of an image gets a picture", () => {
  const refused = painted(SHOT, "view_image refuses /tmp/secret.txt: only PNG, JPEG and WebP are supported", false)
  assert.equal(imageHost(refused), undefined, "a failed result paints no picture")
  const other = cards.createCard("bash")
  cards.fillCall(other, { name: "bash", args: { path: SHOT } }, "2026-01-01T00:00:00.000Z")
  cards.finishCard(other, { name: "bash", ok: true, output: "ok" }, "2026-01-01T00:00:01.000Z")
  assert.equal(imageHost(other), undefined, "another tool never borrows the picture card")
  for (const [label, path] of [
    ["a text file", "/tmp/notes.txt"],
    ["a relative path", "shots/ctrl.png"],
    ["an empty path", ""],
  ] as const) {
    assert.equal(imageHost(painted(path, "attached", true)), undefined, `${label} is never requested as a picture`)
  }
})

test("a replayed result keeps the one picture instead of stacking a second", () => {
  const card = painted()
  const first = imageHost(card)
  cards.finishCard(card, { name: "view_image", ok: true, output: RECEIPT }, "2026-01-01T00:00:02.000Z")
  const cards2 = (card.root.children as Record<string, any>[]).filter(
    (child) => child && typeof child.getAttribute === "function" && child.getAttribute("data-image-src") !== null,
  )
  assert.equal(cards2.length, 1)
  assert.equal(cards2[0], first)
})

test("clicking the picture opens the one preview panel on that same picture", () => {
  const card = painted()
  const host = imageHost(card)
  assert.ok(host, "the picture was painted before it was clicked")
  const frame = host.querySelector(".tool-image-frame")
  for (const handler of frame.handlers.get("click") ?? []) handler()
  const body = element("preview-panel-body")
  assert.ok(body, "the preview panel body exists")
  const box = body.querySelector(".preview-image")
  assert.ok(box, "the panel mounts its image container")
  const img = tagged(box, "img")[0]
  assert.ok(img, "the panel draws the picture")
  assert.equal(img.getAttribute("src"), sourceOf(SHOT), "the panel asks for the same path the card shows")
  assert.equal(element("preview-panel-name")?.textContent, "ctrl-live-shot-2.png", "the panel names the file, not the url")
  assert.equal(element("preview-panel")?.hidden, false, "the panel is open")
})

test("the picture fills the card's column and stops at the media clamp in both widths", () => {
  const css = readFileSync(path.join(webDir, "preview.css"), "utf8")
  const block = (selector: string): string => {
    const at = css.indexOf(`${selector} {`)
    assert.notEqual(at, -1, `preview.css has no ${selector} rule`)
    return css.slice(at, css.indexOf("}", at))
  }
  const image = block(".tool-image img")
  assert.match(image, /width: auto;/, "the picture keeps its own ratio instead of stretching")
  assert.match(image, /max-width: 100%;/, "a picture wider than the card stops at the column at 390 and 1280 alike")
  assert.match(image, /max-height: var\(--clamp-shot\);/, "a tall picture stops at the picture clamp")
  assert.match(image, /object-fit: contain;/, "the picture is contained instead of cropped")
  assert.equal(/transform/.test(image), false)
  const styles = readFileSync(path.join(webDir, "styles.css"), "utf8")
  assert.match(styles, /--clamp-shot: min\(80dvh, 720px\);/, "the picture cap is a clamp token on the shared scale")
  const design = readFileSync(path.join(webDir, "../../..", "DESIGN.md"), "utf8")
  assert.match(design, /\| `--clamp-shot` \|/, "the clamp table owns the new token")
  const frame = block(".tool-image-frame")
  assert.match(frame, /width: 100%;/)
  assert.match(frame, /cursor: zoom-in;/, "the frame says it opens larger")
  assert.match(block(".tool-image"), /padding: 0 var\(--space-4\) var\(--space-3\);/)
  assert.match(block(".tool-image-name"), /font-size: var\(--text-micro\);/)
})

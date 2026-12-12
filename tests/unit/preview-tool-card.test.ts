import assert from "node:assert/strict"
import { test } from "node:test"
import { loadApp } from "./app-module.ts"

await loadApp()
const cards = (await import(new URL("../../src/web/public/cards.js", import.meta.url).href)) as Record<string, any>

function finished(name: string, output: string, ok = true): Record<string, any> {
  const card = cards.createCard(name)
  cards.fillCall(card, { name, args: { content: "# hi", name: "report" } }, "2026-01-01T00:00:00.000Z")
  cards.finishCard(card, { name, ok, output }, "2026-01-01T00:00:01.000Z")
  return card
}

function hostsOf(card: Record<string, any>): Record<string, any>[] {
  const children = card.root.children as Record<string, any>[]
  return children.filter(
    (child) => child && typeof child.getAttribute === "function" && child.getAttribute("data-preview-src") !== null,
  )
}

test("a finished preview tool card carries a painted, clickable card for the file it wrote", () => {
  const card = finished("preview", "showing report.html (1234 bytes, md) — /api/preview?path=report.html")
  const hosts = hostsOf(card)
  assert.equal(hosts.length, 1, "the preview tool card gains exactly one preview host")
  const host = hosts[0]
  assert.equal(host.getAttribute("data-preview-src"), "/report.html", "the host names the file the tool wrote")
  assert.equal(host.getAttribute("data-preview-state"), "ok", "previewPaint accepted the source")
  const painted = host.querySelector(".preview-card")
  assert.ok(painted, "previewPaint drew the clickable card")
  assert.equal(painted.tagName, "BUTTON", "the card is the same button a fence paints")
  assert.equal(painted.getAttribute("data-preview-path"), "/report.html")

  const children = card.root.children as Record<string, any>[]
  assert.ok(
    children.indexOf(host) < children.indexOf(card.details),
    "the card sits above the collapsed output row, so it is reachable without opening the output",
  )
})

test("the same card is painted once and the second result keeps that one host", () => {
  const card = finished("preview", "showing report.html (1234 bytes, md) — /api/preview?path=report.html")
  const first = hostsOf(card)[0]
  cards.finishCard(card, { name: "preview", ok: true, output: "showing report.html (1234 bytes, md) — /api/preview?path=report.html" }, "2026-01-01T00:00:02.000Z") as void
  const hosts = hostsOf(card)
  assert.equal(hosts.length, 1, "a replayed result does not stack a second host")
  assert.equal(hosts[0], first)
  assert.ok(hosts[0].querySelector(".preview-card"), "the painted card is still there")
})

test("a preview result with no usable path keeps the card text only", () => {
  for (const [label, output] of [
    ["refused", "preview refused: name \"..\" must be one file name with no directory, dots-only or empty stem"],
    ["no receipt", "showing report.html (12 bytes, md)"],
    ["escaping name", "showing report.html (12 bytes, md) — /api/preview?path=..%2Fsecret.html"],
  ] as const) {
    const card = finished("preview", output)
    assert.deepEqual(hostsOf(card), [], `a ${label} result draws no empty card`)
  }
})

test("another tool whose output mentions the preview route gains no host", () => {
  const card = finished("bash", "showing report.html (12 bytes, md) — /api/preview?path=report.html")
  assert.deepEqual(hostsOf(card), [], "only the preview tool paints a card")
})

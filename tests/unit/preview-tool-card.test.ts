import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, loadApp, requests, resetRequests } from "./app-module.ts"

await loadApp()
const cards = (await import(new URL("../../src/web/public/cards.js", import.meta.url).href)) as Record<string, any>

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/web/public")

function finished(name: string, output: string, ok = true): Record<string, any> {
  const card = cards.createCard(name)
  cards.fillCall(card, { name, args: { content: "# hi", name: "report" } }, "2026-01-01T00:00:00.000Z")
  cards.finishCard(card, { name, ok, output }, "2026-01-01T00:00:01.000Z")
  return card
}

function artifactName(card: Record<string, any>): string | null {
  return card.outDoneEl.querySelector(".tool-artifact-name")?.textContent ?? null
}

function click(node: Record<string, any>): void {
  for (const handler of node.handlers.get("click") ?? []) handler({ target: node })
}

function ruleBody(css: string, selector: string): string {
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (String(match[1]).trim() === selector) return String(match[2])
  }
  assert.fail(`missing CSS rule ${selector}`)
}

test("a finished preview tool card uses the fixed B card, names its artifact and opens the preview panel", () => {
  const output = "showing report.html (1234 bytes, md) — /api/preview?path=report.html\nEND_TOOL_OUTPUT"
  const card = finished("preview", output)
  assert.equal(card.root.className, "tool")
  assert.equal(card.root.classList.contains("has-media"), false)
  assert.equal(card.root.querySelector(".tool-preview"), null)
  assert.equal(card.outDoneEl.className, "tool-out-done")
  const artifact = card.outDoneEl.querySelector(".tool-artifact")
  assert.ok(artifact, "the result shows one artifact row")
  assert.match(String(artifact.innerHTML), /tool-artifact-icon/, "the artifact carries the file icon")
  assert.match(String(artifact.innerHTML), /<svg/, "the file icon is drawn")
  assert.equal(artifactName(card), "report.html")
  assert.equal(card.pre.className, "tool-out-text")
  assert.equal(card.pre.textContent, output, "the full raw output stays on the card text node")
  assert.equal(card.outputFullText, output, "the card model keeps the complete output")
  assert.equal(card.metaEl.textContent, "1.2 KB")
  const previewBtn = card.previewBtn
  assert.equal(previewBtn.hidden, false)
  assert.equal(previewBtn.disabled, false)
  assert.equal(previewBtn.dataset.toolAct, "preview")
  assert.equal(previewBtn.textContent, "预览")
  assert.equal(previewBtn.getAttribute("aria-label"), "预览 report.html")
  assert.equal(card.previewSource, "/report.html")
  resetRequests()
  click(previewBtn)
  const panel = element("preview-panel")
  assert.ok(panel, "the preview panel exists")
  assert.equal(panel.hidden, false, "the preview panel opens")
  assert.equal(panel.classList.contains("is-open"), true)
  assert.equal(element("preview-panel-name")?.textContent, "report.html")
  assert.equal(previewBtn.getAttribute("aria-expanded"), "true")
  assert.equal(
    requests.some((call) => call.path === "/api/v1/preview?path=report.html"),
    true,
    "the preview action goes through openPreview and requests the report",
  )
})

test("a failed preview result keeps its text and hides the preview action", () => {
  const output = "preview refused: name \"..\" must be one file name"
  const card = finished("preview", output, false)
  assert.equal(card.root.dataset.state, "fail")
  assert.equal(card.root.classList.contains("has-media"), false)
  assert.equal(card.outDoneEl.querySelector(".tool-artifact"), null)
  assert.equal(card.pre.textContent, output)
  assert.equal(card.pre.className, "tool-out-text")
  assert.equal(card.previewBtn.hidden, true)
  assert.equal(card.previewBtn.disabled, true)
})

test("preview results reject invalid names and receipt forms", () => {
  for (const [label, output] of [
    ["refused", "preview refused: name \"..\" must be one file name with no directory, dots-only or empty stem"],
    ["no receipt", "showing report.html (12 bytes, md)"],
    ["escaping name", "showing report.html (12 bytes, md) — /api/preview?path=..%2Fsecret.html"],
    ["directory", "showing report.html (12 bytes, md) — /api/preview?path=dir%2Freport.html"],
    ["dots only", "showing report.html (12 bytes, md) — /api/preview?path=.."],
    ["broken encoding", "showing report.html (12 bytes, md) — /api/preview?path=%E0%A4%A"],
    ["empty name", "showing report.html (12 bytes, md) — /api/preview?path="],
  ] as const) {
    const card = finished("preview", output)
    assert.equal(card.outDoneEl.querySelector(".tool-artifact"), null, `a ${label} result draws no artifact`)
    assert.equal(card.previewBtn.hidden, true, `a ${label} result hides the preview action`)
    assert.equal(card.root.classList.contains("has-media"), false)
  }
})

test("multiple receipts keep one artifact and use only the first receipt", () => {
  const card = finished(
    "preview",
    "showing first.html (12 bytes, md) — /api/preview?path=first.html then /api/preview?path=second.html",
  )
  assert.equal(card.outDoneEl.querySelectorAll(".tool-artifact").length, 1)
  assert.equal(artifactName(card), "first.html")
  assert.equal(card.previewSource, "/first.html")
  assert.equal(card.previewBtn.getAttribute("aria-label"), "预览 first.html")
  const rejected = finished(
    "preview",
    "showing first.html (12 bytes, md) — /api/preview?path=..%2Fsecret.html then /api/preview?path=second.html",
  )
  assert.equal(rejected.outDoneEl.querySelector(".tool-artifact"), null)
  assert.equal(rejected.previewBtn.hidden, true)
})

test("a historical preview result without a call row still shows its artifact and preview action", () => {
  const output = "showing history.html (2 bytes, md) — /api/preview?path=history.html"
  const card = cards.createCard("preview")
  cards.finishCard(card, { name: "preview", ok: true, output }, "2026-01-01T00:00:01.000Z")
  assert.equal(artifactName(card), "history.html")
  assert.equal(card.pre.textContent, output)
  assert.equal(card.previewBtn.hidden, false)
  assert.equal(card.previewBtn.getAttribute("aria-label"), "预览 history.html")
})

test("a replayed preview result refreshes one artifact and one preview action", () => {
  const report = "showing report.html (1234 bytes, md) — /api/preview?path=report.html"
  const card = finished("preview", report)
  const previewBtn = card.previewBtn
  cards.finishCard(card, { name: "preview", ok: true, output: report }, "2026-01-01T00:00:02.000Z")
  assert.equal(card.outDoneEl.children.length, 1)
  assert.equal(card.outDoneEl.querySelectorAll(".tool-artifact").length, 1)
  assert.equal(artifactName(card), "report.html")
  assert.equal(card.previewBtn, previewBtn)
  assert.equal(card.previewBtn.hidden, false)
  const next = "showing next.html (12 bytes, md) — /api/preview?path=next.html"
  cards.finishCard(card, { name: "preview", ok: true, output: next }, "2026-01-01T00:00:03.000Z")
  assert.equal(card.outDoneEl.querySelectorAll(".tool-artifact").length, 1)
  assert.equal(artifactName(card), "next.html")
  assert.equal(card.previewSource, "/next.html")
  assert.equal(card.previewBtn.getAttribute("aria-label"), "预览 next.html")
})

test("another tool whose output mentions the preview route gains no artifact", () => {
  const card = finished("bash", "showing report.html (12 bytes, md) — /api/preview?path=report.html")
  assert.equal(card.outDoneEl.querySelector(".tool-artifact"), null)
  assert.equal(card.previewBtn.hidden, true)
})

test("the B card CSS fixes tools at 120px and removes the old preview media surface", () => {
  const streamCss = readFileSync(path.join(webDir, "tool-stream.css"), "utf8")
  const previewCss = readFileSync(path.join(webDir, "preview.css"), "utf8")
  const tool = ruleBody(streamCss, ".tool")
  assert.match(tool, /height:\s*var\(--space-tool-card-height\);/, "every tool card is a fixed 120px box")
  assert.match(tool, /grid-template-rows:\s*var\(--space-tool-head-height\)\s+var\(--space-tool-head-gap\)\s+var\(--space-tool-body-height\)\s+var\(--space-tool-foot-gap\)\s+var\(--space-tool-foot-height\);/)
  assert.match(tool, /overflow:\s*hidden;/)
  assert.doesNotMatch(streamCss, /\.has-media\b/)
  assert.doesNotMatch(streamCss, /\.tool-preview\b/)
  assert.doesNotMatch(previewCss, /\.tool-preview\b/)
  assert.equal(previewCss.includes(".tool-preview .preview-cards"), false)
  assert.match(ruleBody(streamCss, ".tool-artifact"), /display:\s*inline-flex;/)
  assert.match(ruleBody(streamCss, ".tool-artifact-name"), /text-overflow:\s*ellipsis;/)
  assert.match(ruleBody(streamCss, ".tool-actions"), /display:\s*inline-flex;/)
  assert.match(ruleBody(streamCss, ".tool-act"), /cursor:\s*pointer;/)
  assert.match(ruleBody(streamCss, ".tool-act-primary"), /color:\s*var\(--accent\);/)
})

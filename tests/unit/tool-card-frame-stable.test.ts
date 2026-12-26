import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { loadApp, type FakeElement } from "./app-module.ts"

await loadApp()

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const webDir = path.join(repoRoot, "src/web/public")
const frameCss = readFileSync(path.join(webDir, "tool-stream.css"), "utf8")
const cards = (await import(new URL("../../src/web/public/cards.js", import.meta.url).href)) as Record<string, any>
const icons = (await import(new URL("../../src/web/public/icons.js", import.meta.url).href)) as Record<string, any>
const toolStream = (await import(new URL("../../src/web/public/tool-stream.js", import.meta.url).href)) as Record<string, any>
const timeline = (await import(new URL("../../src/web/public/timeline.js", import.meta.url).href)) as Record<string, any>
const detail = (await import(new URL("../../src/web/public/tool-card-detail.js", import.meta.url).href)) as Record<string, any>
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const state = store.state as Record<string, any>
const els = store.els as Record<string, any>

function ruleBody(source: string, selector: string): string {
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const heads = (match[1] ?? "").split(",").map((part) => part.trim())
    if (heads.includes(selector)) return match[2] ?? ""
  }
  assert.fail(`missing rule ${selector}`)
}

function has(rule: string, property: string, value: string): boolean {
  const flat = rule.replace(/\s+/g, " ").trim()
  const pattern = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*${pattern}(?:\\s*;|\\s*$)`).test(flat)
}

function click(node: FakeElement): void {
  for (const handler of node.handlers.get("click") ?? []) handler({ target: node })
}

function reset(): void {
  toolStream.clearToolStreams()
  state.rows.length = 0
  state.tools.clear()
  state.toolStreamEntries = []
  state.toolStreamRows = []
  const rows = els.rows as FakeElement
  for (const child of rows.children) {
    if (child && typeof child === "object") (child as FakeElement).parentElement = null
  }
  rows.children.length = 0
}

function rootClasses(card: Record<string, any>): string[] {
  return String(card.root.className).split(/\s+/).filter((name) => name !== "")
}

test("the fixed frame is one 120px box with a 24/4/64/0/20 grid in every state", () => {
  const frame = ruleBody(frameCss, ".tool")
  assert.ok(has(frame, "height", "var(--space-tool-card-height)"), `card height got ${frame}`)
  assert.ok(has(frame, "display", "grid"), `card display got ${frame}`)
  assert.ok(has(frame, "grid-template-columns", "minmax(0, 1fr)"), `card columns got ${frame}`)
  assert.ok(has(frame, "grid-template-rows", "var(--space-tool-head-height) var(--space-tool-head-gap) var(--space-tool-body-height) var(--space-tool-foot-gap) var(--space-tool-foot-height)"), `card rows got ${frame}`)
  assert.ok(has(frame, "row-gap", "0"), `card gap got ${frame}`)
  assert.ok(has(frame, "padding", "var(--space-tool-pad-top) var(--space-tool-pad-x) var(--space-tool-pad-bottom)"), `card padding got ${frame}`)
  assert.ok(has(frame, "position", "relative"), `card positioning got ${frame}`)
  assert.ok(has(frame, "overflow", "hidden"), `card clipping got ${frame}`)
  assert.ok(has(frame, "border", "0"), `card border got ${frame}`)
  assert.ok(has(frame, "background", "var(--card-bg)"), `card fill got ${frame}`)

  const head = ruleBody(frameCss, ".tool > .tool-head")
  assert.ok(has(head, "grid-row", "1"), `head row track got ${head}`)
  assert.ok(has(head, "height", "var(--space-tool-head-height)"), `head row got ${head}`)
  assert.ok(has(head, "display", "flex"), `head display got ${head}`)
  assert.ok(has(head, "flex-wrap", "nowrap"), `head wrap got ${head}`)
  assert.ok(has(head, "padding", "0"), `head padding got ${head}`)

  const body = ruleBody(frameCss, ".tool > .tool-body")
  assert.ok(has(body, "display", "grid"), `body display got ${body}`)
  assert.ok(has(body, "grid-template-columns", "44px minmax(0, 1fr)"), `body columns got ${body}`)
  assert.ok(has(body, "grid-row", "3"), `body row track got ${body}`)
  assert.ok(has(body, "grid-template-rows", "var(--space-tool-row-height) var(--space-tool-output-height)"), `body rows got ${body}`)
  assert.ok(has(body, "row-gap", "var(--space-tool-hairline-gap-top)"), `body row gap got ${body}`)
  assert.ok(has(body, "column-gap", "var(--space-3)"), `body column gap got ${body}`)

  const label = ruleBody(frameCss, ".tool-row-label")
  assert.ok(has(label, "line-height", "var(--space-tool-row-height)"), `row label got ${label}`)
  assert.ok(has(label, "color", "var(--fg-faint)"), `row label color got ${label}`)
  const labelOut = ruleBody(frameCss, ".tool-row-label-out")
  assert.ok(has(labelOut, "align-self", "start"), `output label align got ${labelOut}`)
  assert.ok(has(labelOut, "border-top", "1px solid var(--line)"), `output label got ${labelOut}`)
  assert.ok(has(labelOut, "padding-top", "var(--space-tool-hairline-gap-bottom)"), `output label pad got ${labelOut}`)
  assert.ok(has(labelOut, "line-height", "calc(var(--space-tool-row-height) - 1px)"), `output label line got ${labelOut}`)

  const argsLine = ruleBody(frameCss, ".tool-args-line")
  assert.ok(has(argsLine, "height", "var(--space-tool-row-height)"), `args row got ${argsLine}`)
  assert.ok(has(argsLine, "line-height", "var(--space-tool-row-height)"), `args row line got ${argsLine}`)
  assert.ok(has(argsLine, "overflow", "hidden"), `args row clip got ${argsLine}`)
  const argsValue = ruleBody(frameCss, ".tool-args-value")
  assert.ok(has(argsValue, "height", "var(--space-tool-row-height)"), `args value got ${argsValue}`)
  assert.ok(has(argsValue, "white-space", "nowrap"), `args value nowrap got ${argsValue}`)
  assert.ok(has(argsValue, "text-overflow", "ellipsis"), `args value ellipsis got ${argsValue}`)

  const outRow = ruleBody(frameCss, ".tool-out-row")
  assert.ok(has(outRow, "display", "flex"), `output row display got ${outRow}`)
  assert.ok(has(outRow, "height", "var(--space-tool-output-height)"), `output row got ${outRow}`)
  assert.ok(has(outRow, "padding-top", "var(--space-tool-hairline-gap-bottom)"), `output row top pad got ${outRow}`)
  assert.ok(has(outRow, "padding-bottom", "var(--space-tool-hairline-gap-bottom)"), `output row bottom pad got ${outRow}`)
  assert.ok(has(outRow, "line-height", "var(--space-tool-row-height)"), `output row line got ${outRow}`)
  assert.ok(has(outRow, "border-top", "1px solid var(--line)"), `output row hairline got ${outRow}`)
  assert.ok(has(outRow, "overflow", "hidden"), `output row clip got ${outRow}`)

  const foot = ruleBody(frameCss, ".tool > .tool-foot")
  assert.ok(has(foot, "grid-row", "5"), `foot track got ${foot}`)
  assert.ok(has(foot, "display", "flex"), `foot display got ${foot}`)
  assert.ok(has(foot, "height", "var(--space-tool-foot-height)"), `foot row got ${foot}`)
  assert.ok(has(ruleBody(frameCss, ".tool-act"), "height", "var(--space-tool-action-height)"), "action row height")
  assert.ok(has(foot, "gap", "var(--space-2)"), `foot gap got ${foot}`)
})

test("the streaming state and phone breakpoint keep the same fixed frame", () => {
  const streamArgs = ruleBody(frameCss, ".tool-stream-args")
  assert.ok(has(streamArgs, "height", "var(--space-tool-row-height)"), `streaming args got ${streamArgs}`)
  assert.ok(has(streamArgs, "white-space", "nowrap"), `streaming args nowrap got ${streamArgs}`)
  assert.ok(has(streamArgs, "overflow", "hidden"), `streaming args clip got ${streamArgs}`)
  assert.ok(has(ruleBody(frameCss, ".tool.is-streaming .tool-name"), "display", "none"), "streaming hides the name")
  assert.ok(has(ruleBody(frameCss, ".tool.is-streaming .tool-stream-label"), "display", "inline-block"), "streaming shows the label")
  assert.ok(has(ruleBody(frameCss, ".tool.is-streaming .tool-args-value"), "display", "none"), "streaming hides static args")
  assert.ok(has(ruleBody(frameCss, ".tool.is-streaming .tool-stream-args"), "display", "block"), "streaming shows the stream args")

  const argsTrack = ruleBody(frameCss, ".tool-stream-track")
  assert.ok(has(argsTrack, "font-family", "var(--font-mono)"), `streaming track font got ${argsTrack}`)
  assert.ok(has(argsTrack, "color", "var(--fg-dim)"), `streaming track color got ${argsTrack}`)

  const reserve = ruleBody(frameCss, ".row-time-reserve")
  assert.ok(has(reserve, "visibility", "hidden"), `reserved clock got ${reserve}`)
  assert.match(frameCss, /\.row-partial,\s*\.row-partial-frozen\s*\{[^}]*animation:\s*none/u, "partial rows stay still")
  assert.equal(/\.row-partial,\s*\.row-partial-frozen\s*\{[^}]*padding-bottom/u.test(frameCss), false, "the real footer meta replaces the reserved padding")

  assert.equal(frameCss.includes(".has-media"), false, "media cards no longer leave the fixed frame")
  assert.equal(frameCss.includes("data-detail-open"), false, "the detail modal no longer grows the card")
  assert.equal(/\.tool-out(?![-\w])/.test(frameCss), false, "the old inline output disclosure rules are gone")
  assert.equal(/\.tool:not\(/.test(frameCss), false, "the fixed frame applies to every tool card")
  assert.equal(/\.tool-args-wrap|\.tool-pre\b|\.disclosure/.test(frameCss), false)

  const narrow = /@media \(max-width: 620px\) \{([\s\S]*?)\n\}/.exec(frameCss)
  assert.ok(narrow !== null, "tool-stream.css keeps a narrow screen block")
  const narrowBody = ruleBody(narrow[1] as string, ".tool > .tool-body")
  assert.ok(has(narrowBody, "grid-template-columns", "40px minmax(0, 1fr)"), `narrow body columns got ${narrowBody}`)
  assert.ok(has(narrowBody, "column-gap", "var(--space-2)"), `narrow body gap got ${narrowBody}`)
  assert.ok(has(ruleBody(narrow[1] as string, ".tool"), "padding", "var(--space-tool-pad-top) var(--space-tool-pad-x-narrow) var(--space-tool-pad-bottom)"), "narrow card padding")
  assert.equal(/visibility:\s*hidden/.test(narrow[1] as string), false, "narrow screens never hide the head or the output row")
  assert.equal(/\.tool\s*\{[^}]*height:/.test(narrow[1] as string), false, "narrow screens keep the 120px frame")

  const calm = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(frameCss)
  assert.ok(calm !== null, "tool-stream.css keeps a reduced motion block")
  assert.match(calm[1] as string, /\.tool,\s*\.tool-stream-dot\s*\{[\s\S]*transition:\s*none/)
  assert.match(calm[1] as string, /\.tool-stream-dot\s*\{[\s\S]*animation:\s*none/)
  assert.match(calm[1] as string, /\.tool-stream-dot\s*\{[\s\S]*transform:\s*none/)
})

test("the card mounts head, body and foot slots immediately with the detail closed", () => {
  const card = cards.createCard("bash") as Record<string, any>
  assert.deepEqual(
    (card.root.children as FakeElement[]).map((child) => child.className),
    ["tool-head", "tool-body", "tool-foot"],
  )
  const head = card.root.children[0] as FakeElement
  assert.equal((head.children as FakeElement[]).map((child) => child.className).join(" "), "tool-mark tool-title tool-head-right")
  const title = head.querySelector(".tool-title") as FakeElement
  assert.equal(title.children[0], card.nameEl)
  assert.equal(title.children[1], card.streamLabelEl)
  const right = head.querySelector(".tool-head-right") as FakeElement
  assert.equal(right.children[0], card.durEl)
  assert.equal(right.children[1], card.stateEl)
  assert.equal(card.stateEl.textContent, "运行中")
  assert.equal(card.root.dataset.state, "running")
  assert.equal(card.durEl.getAttribute("data-text"), "—")
  assert.equal((String(card.markEl.innerHTML).match(/tool-stream-dot"/g) ?? []).length, 3)

  const body = card.root.children[1] as FakeElement
  assert.equal(body, card.bodyEl)
  assert.deepEqual(
    (body.children as FakeElement[]).map((child) => child.className),
    ["tool-row-label", "tool-args-line", "tool-row-label tool-row-label-out", "tool-out-row"],
  )
  assert.equal((body.children[0] as FakeElement).textContent, "参数")
  assert.equal((body.children[2] as FakeElement).textContent, "输出")
  const argsLine = body.children[1] as FakeElement
  assert.equal(argsLine.children[0], card.argsEl)
  assert.equal(argsLine.children[1], card.argsStreamEl)
  assert.equal(card.argsStreamEl.className, "tool-stream-args thinking-viewport")
  const outRow = body.children[3] as FakeElement
  assert.equal(outRow, card.outRowEl)
  assert.equal(outRow.children[0], card.outStreamingEl)
  assert.equal(card.outStreamingEl.textContent, "正在生成参数…")
  assert.equal(outRow.children[1], card.outDoneEl)
  assert.equal(card.outDoneEl.children[0], card.outTextEl)
  assert.equal(outRow.children[2], card.outFailEl)

  const foot = card.root.children[2] as FakeElement
  assert.equal(foot, card.footEl)
  assert.equal(foot.children[0], card.metaEl)
  assert.equal(foot.children[1], card.actionsEl)
  const buttons = card.actionsEl.children as FakeElement[]
  assert.deepEqual(buttons.map((button) => button.dataset.toolAct), ["preview", "copy", "detail"])
  assert.deepEqual(buttons.map((button) => button.textContent), ["预览", "复制", "详情"])
  assert.equal(buttons[0]?.hidden, true)
  assert.equal(buttons[0]?.disabled, true)

  assert.equal(card.root.querySelector(".tool-out"), null)
  assert.equal(card.root.querySelector(".tool-args-wrap"), null)
  assert.equal(card.root.querySelector(".disclosure-head"), null)
  assert.equal(card.root.querySelector(".tool-pre"), null)
  assert.equal(card.details, null)
  assert.equal(card.summary, null)
  assert.equal(card.argsWrap, null)
  assert.equal(card.argsToggle, null)
  assert.equal(card.outputDisclosure, null)
  assert.equal(card.root.dataset.detailOpen, undefined)

  cards.fillCall(card, { name: "bash", args: { cmd: "echo hi" } }, "2026-01-01T00:00:00.000Z")
  assert.equal(card.argsEl.textContent, "cmd: echo hi")
  assert.equal(card.argsEl.title, "cmd: echo hi")
  assert.equal(card.outStreamingEl.textContent, "等待执行…")
  assert.equal(card.durEl.getAttribute("data-text"), "0ms")
  assert.equal(card.root.children.length, 3)
  assert.equal(card.root.dataset.detailOpen, undefined)

  click(card.detailBtn)
  const doc = (globalThis as any).document as { body: FakeElement }
  const overlay = doc.body.querySelector(".tool-detail-overlay") as FakeElement | null
  assert.ok(overlay, "the detail button opens the modal overlay")
  assert.ok(overlay.querySelector(".tool-detail-dialog"))
  assert.equal(card.root.children.length, 3, "opening detail leaves the fixed card skeleton untouched")
  assert.equal(card.root.dataset.detailOpen, undefined)
  assert.equal(rootClasses(card).includes("has-media"), false)
  detail.closeToolDetail()
  assert.equal(doc.body.querySelector(".tool-detail-overlay"), null)
})

test("long multi-line arguments stay one line while the full fields live in argsFullText", () => {
  const card = cards.createCard("focus_open") as Record<string, any>
  const goal = "查清工具卡片固定外框与参数流式截断的布局约束。".repeat(12)
  const args = {
    checks: [{ cwd: "/root", kind: "command", run: "curl -s http://127.0.0.1:7333/api/health" }],
    cwd: "/root",
    goal,
    note: "line one\nline two",
  }
  cards.fillCall(card, { name: "focus_open", args }, "2026-01-01T00:00:00.000Z")
  const line = card.argsEl.textContent as string
  assert.equal(line.includes("\n"), false, "the summary collapses newlines")
  assert.equal(card.argsEl.title, line, "the title carries the same single line")
  assert.match(line, /goal: 查清工具卡片/)
  assert.match(line, /note: line one line two/)
  assert.ok(line.length <= 5 * 220 + 40, "the summary keeps bounded text")
  assert.equal(card.argsFullText, JSON.stringify(args, null, 2))
  assert.ok(card.argsFullText.includes(goal), "the detail source still carries every character")
  assert.ok(card.argsFullText.includes('"note": "line one\\nline two"'), "the detail keeps its newlines")
  assert.equal(card.argsRaw, args)
  assert.equal(card.argsWrap, null)
  assert.equal(card.argsToggle, null)
  assert.equal(card.root.children.length, 3)
})

test("finishing swaps the mark, stores the raw output and freezes the duration", () => {
  const ok = cards.createCard("read_file") as Record<string, any>
  cards.fillCall(ok, { name: "read_file", args: { path: "notes.txt" } }, "2026-01-01T00:00:00.000Z")
  cards.finishCard(ok, { name: "read_file", ok: true, output: "line one\nline two\nline three\n" }, "2026-01-01T00:00:01.000Z")
  assert.equal(ok.root.dataset.state, "ok")
  assert.equal(ok.stateEl.textContent, "已完成")
  assert.equal(ok.root.getAttribute("aria-busy"), "false")
  assert.equal(ok.markEl.innerHTML, icons.iconMarkup("check"))
  assert.equal(ok.outTextEl.textContent, "line one\nline two\nline three")
  assert.equal(ok.outTextEl.title, "line one line two line three")
  assert.equal(ok.outputFullText, "line one\nline two\nline three")
  assert.equal(ok.outFailEl.textContent, "line one\nline two\nline three")
  assert.equal(ok.outDoneEl.children[0], ok.outTextEl)
  assert.equal(ok.durEl.getAttribute("data-text"), "1.0s")
  assert.equal(ok.durEl.textContent, "1.0s")
  assert.equal(ok.root.children.length, 3)

  const fail = cards.createCard("bash") as Record<string, any>
  cards.fillCall(fail, { name: "bash", args: { command: "false" } }, "2026-01-01T00:00:00.000Z")
  cards.finishCard(fail, { name: "bash", ok: false, output: "boom" }, "2026-01-01T00:00:01.000Z")
  assert.equal(fail.root.dataset.state, "fail")
  assert.equal(fail.stateEl.textContent, "失败")
  assert.equal(fail.root.getAttribute("aria-busy"), "false")
  assert.equal(fail.markEl.innerHTML, icons.iconMarkup("x"))
  assert.equal(fail.outTextEl.textContent, "boom")
  assert.equal(fail.outputFullText, "boom")
  assert.equal(fail.outFailEl.textContent, "boom")
  assert.equal(fail.root.children.length, 3)

  const empty = cards.createCard("recall") as Record<string, any>
  cards.fillCall(empty, { name: "recall", args: { mode: "ls" } }, "2026-01-01T00:00:00.000Z")
  cards.finishCard(empty, { name: "recall", ok: true, output: "" }, "2026-01-01T00:00:01.000Z")
  assert.equal(empty.outTextEl.textContent, "（无输出）")
  assert.equal(empty.outFailEl.textContent, "（无输出）")
  assert.equal(empty.outputFullText, "")
})

test("preview and image results keep the fixed B card frame and expose an artifact and preview button", () => {
  const preview = cards.createCard("preview") as Record<string, any>
  cards.fillCall(preview, { name: "preview", args: { name: "notes.html" } }, "2026-01-01T00:00:00.000Z")
  cards.finishCard(preview, { name: "preview", ok: true, output: "showing notes.html (12 bytes, md) — /api/preview?path=notes.html" }, "2026-01-01T00:00:01.000Z")
  assert.equal(rootClasses(preview).includes("has-media"), false)
  assert.equal(preview.root.children.length, 3)
  assert.equal(preview.root.querySelector(".tool-preview"), null)
  assert.equal(preview.root.querySelector(".tool-image"), null)
  const previewArtifact = preview.outDoneEl.querySelector(".tool-artifact") as FakeElement | null
  assert.ok(previewArtifact, "the preview result mounts an artifact in the output row")
  assert.equal(previewArtifact.querySelector(".tool-artifact-name")?.textContent, "notes.html")
  assert.equal(preview.previewBtn.hidden, false)
  assert.equal(preview.previewBtn.disabled, false)
  assert.equal(preview.previewBtn.getAttribute("aria-label"), "预览 notes.html")
  assert.equal(preview.previewBtn.dataset.toolAct, "preview")
  assert.equal(preview.previewSource, "/notes.html")
  assert.equal(preview.previewName, "notes.html")

  const image = cards.createCard("view_image") as Record<string, any>
  cards.fillCall(image, { name: "view_image", args: { path: "/tmp/shot.png" } }, "2026-01-01T00:00:00.000Z")
  cards.finishCard(image, { name: "view_image", ok: true, output: "attached /tmp/shot.png — you will see it" }, "2026-01-01T00:00:01.000Z")
  assert.equal(rootClasses(image).includes("has-media"), false)
  assert.equal(image.root.children.length, 3)
  assert.equal(image.root.querySelector(".tool-image"), null)
  const imageArtifact = image.outDoneEl.querySelector(".tool-artifact") as FakeElement | null
  assert.ok(imageArtifact, "the image result mounts an artifact in the output row")
  assert.equal(imageArtifact.querySelector(".tool-artifact-name")?.textContent, "shot.png")
  assert.equal(image.previewBtn.hidden, false)
  assert.equal(image.previewBtn.disabled, false)
  assert.equal(image.previewBtn.getAttribute("data-preview-image-url"), "/api/v1/image?path=%2Ftmp%2Fshot.png")
  assert.equal(image.previewBtn.getAttribute("aria-label"), "预览 shot.png")
  assert.equal(image.previewName, "shot.png")

  const plain = cards.createCard("bash") as Record<string, any>
  cards.fillCall(plain, { name: "bash", args: { cmd: "ls" } }, "2026-01-01T00:00:00.000Z")
  cards.finishCard(plain, { name: "bash", ok: true, output: "ok" }, "2026-01-01T00:00:01.000Z")
  assert.equal(rootClasses(plain).includes("has-media"), false)
  assert.equal(plain.previewBtn.hidden, true)
  assert.equal(plain.root.children.length, 3)

  assert.equal(frameCss.includes("has-media"), false)
  assert.equal(frameCss.includes(".tool-preview"), false)
  assert.equal(frameCss.includes(".tool-image"), false)
})

test("the streaming row reserves its clock row and upgrades into the same fixed B card", () => {
  reset()
  toolStream.applyToolStreamFrame({ sessionId: "s1", text: "", kind: "tool", reset: false, tool: { index: 0, callId: "c1", name: "bash", args: '{"cmd":"ec', chars: 11 } })
  const rows = els.rows as FakeElement
  const row = (rows.children as FakeElement[]).find((child) => String(child.className).includes("row-tool-stream")) as FakeElement
  assert.ok(row)
  const card = row.querySelector(".tool") as FakeElement
  assert.ok(card)
  assert.equal(card.classList.contains("is-streaming"), true)
  assert.equal(card.children.length, 3)
  assert.equal((card.children[0] as FakeElement).className, "tool-head")
  assert.equal((card.children[1] as FakeElement).className, "tool-body")
  assert.equal((card.children[2] as FakeElement).className, "tool-foot")
  assert.equal((card.querySelector(".tool-out-row") as FakeElement).children.length, 3)
  assert.ok(row.querySelector(".row-time-reserve"), "the placeholder reserves the clock row")
  assert.equal(row.children.length, 2, "body plus the reserved clock")
  assert.equal((card.querySelector(".tool-out-streaming") as FakeElement).textContent, "正在生成参数…")
  assert.equal((card.querySelector(".tool-dur") as FakeElement).getAttribute("data-text"), "0ms")

  timeline.appendEvents([{ seq: 42, ts: "2026-11-21T12:00:00.000Z", type: "tool_call", data: { callId: "c1", name: "bash", args: { cmd: "echo hi" } } }])
  assert.equal(row.querySelector(".row-time-reserve"), null, "the reserved clock leaves on upgrade")
  assert.equal(row.querySelectorAll(".row-time").length, 1, "the real clock takes the same slot")
  assert.equal(row.children.length, 2, "the row keeps the same body and clock structure")
  assert.equal(row.querySelector(".tool"), card, "the placeholder card is reused")
  assert.equal(card.classList.contains("is-streaming"), false)
  assert.equal(card.children.length, 3)
  assert.equal((card.querySelector(".tool-args-value") as FakeElement).textContent, "cmd: echo hi")
  assert.equal((card.querySelector(".tool-out-streaming") as FakeElement).textContent, "等待执行…")
  assert.equal((card.querySelector(".tool-state") as FakeElement).textContent, "准备中")
  assert.equal(card.dataset.state, "streaming")

  timeline.appendEvents([{ seq: 43, ts: "2026-11-21T12:00:01.000Z", type: "tool_result", data: { callId: "c1", name: "bash", ok: true, output: "hi\n" } }])
  assert.equal(row.querySelector(".tool"), card)
  assert.equal(card.dataset.state, "ok")
  assert.equal((card.querySelector(".tool-state") as FakeElement).textContent, "已完成")
  assert.equal((card.querySelector(".tool-out-text") as FakeElement).textContent, "hi")
  assert.equal((card.querySelector(".tool-dur") as FakeElement).getAttribute("data-text"), "1.0s")
  assert.equal(card.children.length, 3)
})

test("a job card keeps the same fixed skeleton with no toggle row to grow", () => {
  const job = cards.createJobCard("delegate") as Record<string, any>
  assert.ok(job.root.classList.contains("job"))
  assert.equal(job.root.children.length, 3)
  assert.equal((job.root.children[0] as FakeElement).className, "tool-head")
  assert.equal((job.root.children[1] as FakeElement).className, "tool-body")
  assert.equal((job.root.children[2] as FakeElement).className, "tool-foot")
  assert.equal(job.toggle, null)
  assert.equal(job.root.querySelector(".tool-toggle"), null)
  assert.equal(frameCss.includes("toggle"), false)
  assert.ok(has(ruleBody(frameCss, ".tool"), "height", "var(--space-tool-card-height)"), "job cards share the one fixed .tool frame")
})

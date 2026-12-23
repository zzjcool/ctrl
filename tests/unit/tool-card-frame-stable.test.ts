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
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const queue = (await import(new URL("../../src/web/public/composer-queue.js", import.meta.url).href)) as Record<string, any>

const state = store.state as Record<string, any>
const els = store.els as Record<string, any>

function ruleBody(source: string, selector: string): string {
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const head = (match[1] ?? "").trim()
    if (head === selector) return match[2] as string
  }
  assert.fail(`missing rule ${selector}`)
}

function has(rule: string, property: string, value: RegExp | string): boolean {
  const flat = rule.replace(/\s+/g, " ").trim()
  const pattern = typeof value === "string" ? value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : value.source
  return new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*${pattern}(?:\\s*;|\\s*$)`).test(flat)
}

function click(node: FakeElement): void {
  for (const handler of node.handlers.get("click") ?? []) handler({ target: node })
}

function reset(): void {
  queue.clearPartial(true)
  toolStream.clearToolStreams()
  state.rows.length = 0
  state.tools.clear()
  state.seen.clear()
  state.turn = { running: false }
  state.partialEl = null
  state.thinkingEl = null
  state.thinkingBlocks = []
  state.thinkingDedupe = null
  state.toolStreamEntries = []
  state.toolStreamRows = []
  state.pendingNewCount = 0
  state.stickToBottom = true
  const rows = els.rows as FakeElement
  for (const child of rows.children) {
    if (child && typeof child === "object") (child as FakeElement).parentElement = null
  }
  rows.children.length = 0
}

test("the fixed frame is one 64px box with two 32px rows in every state", () => {
  const frame = ruleBody(frameCss, ".tool:not(.job):not(.has-media)")
  assert.ok(has(frame, "height", "64px"), `card height got ${frame}`)
  assert.ok(has(frame, "position", "relative"), `card positioning got ${frame}`)
  assert.ok(has(frame, "grid-template-rows", "32px 32px"), `card rows got ${frame}`)
  assert.ok(has(frame, "overflow", "hidden"), `card clipping got ${frame}`)
  const head = ruleBody(frameCss, ".tool:not(.job):not(.has-media) > .tool-head")
  assert.ok(has(head, "height", "32px"), `head row got ${head}`)
  assert.ok(has(head, "flex-wrap", "nowrap"), `head wrap got ${head}`)
  const outHead = ruleBody(frameCss, ".tool:not(.job):not(.has-media) > .tool-out > .disclosure-head")
  assert.ok(has(outHead, "height", "32px"), `output row got ${outHead}`)
  assert.ok(has(outHead, "width", "100%"), `output row width got ${outHead}`)
  const overlay = ruleBody(frameCss, ".tool-stream")
  assert.ok(has(overlay, "position", "absolute"), `streaming overlay got ${overlay}`)
  assert.ok(has(overlay, "inset", "0"), `streaming overlay inset got ${overlay}`)
  assert.ok(has(overlay, "grid-template-rows", "32px 32px"), `streaming rows got ${overlay}`)
  const args = ruleBody(frameCss, ".tool-stream-args")
  assert.ok(has(args, "white-space", "nowrap"), `streaming args got ${args}`)
  assert.ok(has(args, "overflow", "hidden"), `streaming args got ${args}`)
  assert.ok(has(args, "text-overflow", "ellipsis"), `streaming args got ${args}`)
  assert.ok(has(args, "position", "relative"), `streaming args viewport got ${args}`)
  assert.ok(has(args, "height", "var(--space-5)"), `streaming args height got ${args}`)
  const argsTrack = ruleBody(frameCss, ".tool-stream-track")
  assert.ok(has(argsTrack, "font-family", "var(--font-mono)"), `streaming track font got ${argsTrack}`)
  assert.ok(has(argsTrack, "color", "var(--fg-dim)"), `streaming track color got ${argsTrack}`)
  const collapsedArgs = ruleBody(frameCss, ".tool:not(.job):not(.has-media) > .tool-args-wrap")
  assert.ok(has(collapsedArgs, "display", "none"), `collapsed arguments got ${collapsedArgs}`)
  const expanded = ruleBody(frameCss, '.tool:not(.job):not(.has-media)[data-detail-open="true"]')
  assert.ok(has(expanded, "height", "auto"), `expanded card got ${expanded}`)
  const reserve = ruleBody(frameCss, ".row-time-reserve")
  assert.ok(has(reserve, "visibility", "hidden"), `reserved clock got ${reserve}`)
  assert.match(frameCss, /\.row-partial,\s*\.row-partial-frozen\s*\{[^}]*padding-bottom:\s*calc\(var\(--space-6\) \+ var\(--space-1\)\)/u)
  const narrow = /@media \(max-width: 620px\) \{([\s\S]*?)\n\}/.exec(frameCss)
  assert.ok(narrow !== null, "tool-stream.css keeps a narrow screen block")
  assert.match(narrow[1] as string, /\.tool-stream\s*\{[\s\S]*padding: 0 var\(--space-3\)/)
  assert.equal(/visibility:\s*hidden/.test(narrow[1] as string), false, "narrow screens never hide the head or the output row")
  const calm = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(frameCss)
  assert.ok(calm !== null, "tool-stream.css keeps a reduced motion block")
  assert.match(calm[1] as string, /\.tool-stream-dot\s*\{[\s\S]*animation:\s*none/)
  assert.match(calm[1] as string, /\.tool-stream-dot\s*\{[\s\S]*transform:\s*none/)
})

test("the card mounts its fixed slots and the detail layer stays closed until asked", () => {
  const card = cards.createCard("bash") as Record<string, any>
  const head = card.root.children.find((child: FakeElement) => child.className === "tool-head") as FakeElement
  assert.ok(head, "the head is mounted")
  assert.ok(card.markEl, "the status slot is mounted")
  assert.equal(card.markEl.innerHTML, icons.iconMarkup("pulse"), "the running slot carries the pulse glyph")
  assert.ok(card.summaryEl, "the single line summary is mounted")
  assert.ok(card.outLine, "the output summary is mounted inside the disclosure head")
  assert.equal(card.root.children.includes(card.details), true, "the output disclosure stays mounted with the card")
  assert.equal(card.root.dataset.detailOpen, undefined, "the detail layer starts closed")
  cards.fillCall(card, { name: "bash", args: { cmd: "echo hi" } }, "2026-01-01T00:00:00.000Z")
  assert.equal(card.summaryEl.textContent, "cmd: echo hi")
  assert.equal(card.summaryEl.title, "cmd: echo hi")
  assert.equal(card.argsToggle.hidden, true)
  click(card.summary)
  assert.equal(card.root.dataset.detailOpen, "true", "opening the output row opens the detail layer")
  assert.equal(card.summary.getAttribute("aria-expanded"), "true")
  click(card.summary)
  assert.equal(card.root.dataset.detailOpen, undefined, "closing puts the frame back to one fixed box")
})

test("long multi-line arguments stay one summary line while the full fields remain reachable", () => {
  const card = cards.createCard("focus_open") as Record<string, any>
  const goal = "查清工具卡片固定外框与参数流式截断的布局约束。".repeat(12)
  const args = {
    checks: [{ cwd: "/root", kind: "command", run: "curl -s http://127.0.0.1:7333/api/health" }],
    cwd: "/root",
    goal,
    note: "line one\nline two",
  }
  cards.fillCall(card, { name: "focus_open", args }, "2026-01-01T00:00:00.000Z")
  assert.equal(card.summaryEl.textContent.includes("\n"), false, "the summary collapses newlines")
  assert.equal(card.summaryEl.title, card.summaryEl.textContent, "the title carries the same single line")
  assert.ok(String(card.summaryEl.textContent).length <= 1200, "the summary keeps bounded text")
  assert.equal(card.argsToggle.hidden, false, "long arguments keep their full detail control")
  click(card.argsToggle)
  assert.equal(card.argsWrap.getAttribute("data-disclosure-open"), "true")
  const values = card.argsFull.querySelectorAll(".tool-arg-full-val").map((node: FakeElement) => node.textContent)
  assert.ok(values.includes(goal), "the expanded detail still carries every character")
  assert.ok(values.includes("line one\nline two"), "the expanded detail keeps its newlines")
})

test("finishing swaps the mark and writes one output summary line for ok and fail", () => {
  const ok = cards.createCard("read_file") as Record<string, any>
  cards.fillCall(ok, { name: "read_file", args: { path: "notes.txt" } }, "2026-01-01T00:00:00.000Z")
  cards.finishCard(ok, { name: "read_file", ok: true, output: "line one\nline two\nline three" }, "2026-01-01T00:00:01.000Z")
  assert.equal(ok.root.dataset.state, "ok")
  assert.equal(ok.stateEl.textContent, "ok")
  assert.equal(ok.markEl.innerHTML, icons.iconMarkup("check"))
  assert.equal(ok.outLine.textContent, "line one line two line three")
  assert.equal(ok.outLine.textContent.includes("\n"), false)
  assert.equal(ok.pre.textContent, "line one\nline two\nline three")

  const fail = cards.createCard("bash") as Record<string, any>
  cards.fillCall(fail, { name: "bash", args: { command: "false" } }, "2026-01-01T00:00:00.000Z")
  cards.finishCard(fail, { name: "bash", ok: false, output: "boom" }, "2026-01-01T00:00:01.000Z")
  assert.equal(fail.root.dataset.state, "fail")
  assert.equal(fail.stateEl.textContent, "fail")
  assert.equal(fail.markEl.innerHTML, icons.iconMarkup("x"))
  assert.equal(fail.outLine.textContent, "boom")

  const empty = cards.createCard("recall") as Record<string, any>
  cards.fillCall(empty, { name: "recall", args: { mode: "ls" } }, "2026-01-01T00:00:00.000Z")
  cards.finishCard(empty, { name: "recall", ok: true, output: "" }, "2026-01-01T00:00:01.000Z")
  assert.equal(empty.outLine.textContent, "（无输出）")
})

test("media cards step outside the fixed frame and keep their picture host", () => {
  const image = cards.createCard("view_image") as Record<string, any>
  cards.fillCall(image, { name: "view_image", args: { path: "/tmp/shot.png" } }, "2026-01-01T00:00:00.000Z")
  cards.finishCard(image, { name: "view_image", ok: true, output: "attached /tmp/shot.png — you will see it" }, "2026-01-01T00:00:01.000Z")
  assert.equal(image.root.classList.contains("has-media"), true)
  assert.ok(image.root.querySelector(".tool-image"))

  const plain = cards.createCard("bash") as Record<string, any>
  cards.fillCall(plain, { name: "bash", args: { cmd: "ls" } }, "2026-01-01T00:00:00.000Z")
  cards.finishCard(plain, { name: "bash", ok: true, output: "ok" }, "2026-01-01T00:00:01.000Z")
  assert.equal(plain.root.classList.contains("has-media"), false)

  const job = cards.createJobCard("delegate") as Record<string, any>
  assert.ok(job.root.classList.contains("job"))
  assert.ok(frameCss.includes(".tool:not(.job):not(.has-media)"))
})

test("the streaming row reserves its clock row and upgrades into the same fixed card", () => {
  reset()
  toolStream.applyToolStreamFrame({ sessionId: "s1", text: "", kind: "tool", reset: false, tool: { index: 0, callId: "c1", name: "bash", args: '{"cmd":"ec', chars: 11 } })
  const rows = els.rows as FakeElement
  const row = (rows.children as FakeElement[]).find((child) => String(child.className).includes("row-tool-stream")) as FakeElement
  assert.ok(row)
  const card = row.querySelector(".tool") as FakeElement
  assert.ok(card)
  assert.equal(card.classList.contains("is-streaming"), true)
  assert.ok(row.querySelector(".row-time-reserve"), "the placeholder reserves the clock row")
  assert.equal(row.children.length, 2, "body plus the reserved clock")
  timeline.appendEvents([{ seq: 42, ts: "2026-11-21T12:00:00.000Z", type: "tool_call", data: { callId: "c1", name: "bash", args: { cmd: "echo hi" } } }])
  assert.equal(row.querySelector(".row-time-reserve"), null, "the reserved clock leaves on upgrade")
  assert.equal(row.querySelectorAll(".row-time").length, 1, "the real clock takes the same slot")
  assert.equal(row.children.length, 2, "the row keeps the same body and clock structure")
  assert.equal(row.querySelector(".tool"), card, "the placeholder card is reused")
  assert.equal(card.className.includes("is-streaming"), false)
  assert.equal((card.querySelector(".tool-summary") as FakeElement).textContent, "cmd: echo hi")
  assert.equal(row.querySelector(".tool-stream"), null)
})

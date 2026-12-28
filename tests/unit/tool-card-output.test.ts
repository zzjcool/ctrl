import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { loadApp, type FakeElement } from "./app-module.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const webDir = path.join(repoRoot, "src/web/public")
const toolCss = readFileSync(path.join(webDir, "tool-stream.css"), "utf8")
const durationCss = readFileSync(path.join(webDir, "tool-duration.css"), "utf8")
const revamp = readFileSync(path.join(webDir, "revamp.css"), "utf8")

function ruleBody(source: string, selector: string): string {
  let combined = ""
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const head = (match[1] ?? "").trim()
    if (head === selector) return match[2] ?? ""
    const heads = head.split(",").map((part) => part.trim())
    if (heads.includes(selector) && combined === "") combined = match[2] ?? ""
  }
  if (combined !== "") return combined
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

await loadApp()
const cards = (await import(new URL("../../src/web/public/cards.js", import.meta.url).href)) as Record<string, any>
const { state } = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const icons = (await import(new URL("../../src/web/public/icons.js", import.meta.url).href)) as Record<string, any>
const detail = (await import(new URL("../../src/web/public/tool-card-detail.js", import.meta.url).href)) as Record<string, any>

function toolCard(name: string, args: unknown): Record<string, any> {
  const card = cards.createCard(name) as Record<string, any>
  cards.fillCall(card, { name, args }, "2026-01-01T00:00:00.000Z")
  return card
}

test("the output row is one flat fixed-height line with single-line ellipsis", () => {
  const outRow = ruleBody(toolCss, ".tool-out-row")
  assert.ok(has(outRow, "display", "flex"), `output row display got ${outRow}`)
  assert.ok(has(outRow, "height", "var(--space-tool-output-height)"), `output row height got ${outRow}`)
  assert.ok(has(outRow, "padding-top", "var(--space-tool-hairline-gap-bottom)"), `output row top pad got ${outRow}`)
  assert.ok(has(outRow, "padding-bottom", "var(--space-tool-hairline-gap-bottom)"), `output row bottom pad got ${outRow}`)
  assert.ok(has(outRow, "line-height", "var(--space-tool-row-height)"), `output row line-height got ${outRow}`)
  assert.ok(has(outRow, "border-top", "1px solid var(--line)"), `output row hairline got ${outRow}`)
  assert.ok(has(outRow, "overflow", "hidden"), `output row clip got ${outRow}`)
  assert.ok(has(outRow, "font-family", "var(--font-mono)"), `output row font got ${outRow}`)
  assert.ok(has(outRow, "font-size", "var(--text-micro)"), `output row size got ${outRow}`)
  assert.ok(has(outRow, "color", "var(--fg-dim)"), `output row color got ${outRow}`)
  const outText = ruleBody(toolCss, ".tool-out-text")
  assert.ok(has(outText, "overflow", "hidden"), `output text clip got ${outText}`)
  assert.ok(has(outText, "text-overflow", "ellipsis"), `output text ellipsis got ${outText}`)
  assert.ok(has(outText, "white-space", "nowrap"), `output text nowrap got ${outText}`)
  assert.ok(has(outText, "min-width", "0"), `output text shrink got ${outText}`)
  assert.ok(has(ruleBody(toolCss, ".tool-out-streaming"), "display", "none"), "streaming text starts hidden")
  assert.ok(has(ruleBody(toolCss, ".tool-out-done"), "display", "none"), "done text starts hidden")
  const hiddenStates = /\.tool-out-streaming,\s*\.tool-out-done,\s*\.tool-out-fail\s*\{([^}]*)\}/.exec(toolCss)?.[1] ?? ""
  assert.ok(has(hiddenStates, "display", "none"), "fail text starts hidden")
  assert.ok(
    has(ruleBody(toolCss, '.tool[data-state="streaming"] .tool-out-streaming'), "display", "inline-flex"),
    "streaming state shows the generating note",
  )
  assert.ok(
    has(ruleBody(toolCss, '.tool[data-state="running"] .tool-out-streaming'), "display", "inline-flex"),
    "running state shows the executing note",
  )
  assert.ok(has(ruleBody(toolCss, '.tool[data-state="ok"] .tool-out-done'), "display", "inline-flex"), "ok shows output")
  assert.ok(has(ruleBody(toolCss, '.tool[data-state="fail"] .tool-out-fail'), "display", "inline-flex"), "fail shows error")
  assert.equal(/\.tool-out(?![-\w])/.test(toolCss), false, "the old inline output disclosure is gone")
  assert.equal(/\.disclosure|\.tool-args-wrap|\.tool-pre\b|\.tool-arg-key|\.tool-arg-val/.test(toolCss), false)
})

test("the failure state and state word use the fail ink token", () => {
  const failOut = ruleBody(toolCss, '.tool[data-state="fail"] .tool-out-fail')
  assert.ok(has(failOut, "color", "var(--fail)"), `fail output color got ${failOut}`)
  const failState = ruleBody(toolCss, '.tool[data-state="fail"] .tool-state')
  assert.ok(has(failState, "color", "var(--fail)"), `fail state color got ${failState}`)
  const failMark = ruleBody(toolCss, '.tool[data-state="fail"] .tool-mark')
  assert.ok(has(failMark, "color", "var(--fail)"), `fail mark color got ${failMark}`)
  const failText = ruleBody(toolCss, ".tool-out-fail")
  assert.ok(has(failText, "overflow", "hidden"), `fail text clip got ${failText}`)
  assert.ok(has(failText, "text-overflow", "ellipsis"), `fail text ellipsis got ${failText}`)
  assert.ok(has(failText, "white-space", "nowrap"), `fail text nowrap got ${failText}`)
})

test("the tool card droops the outline, paints the card fill and keeps duration digits steady", () => {
  const tool = ruleBody(toolCss, ".tool")
  assert.ok(has(tool, "border", "0"), `the card shell carries no outline, got ${tool}`)
  assert.ok(has(tool, "background", "var(--card-bg)"), `the card face carries the card fill, got ${tool}`)
  assert.ok(has(tool, "overflow", "hidden"), `the card clips its rows, got ${tool}`)
  assert.doesNotMatch(toolCss, /\.tool\s*\{[^}]*box-shadow/, "the card casts no shadow")
  const dur = ruleBody(durationCss, ".tool-dur")
  assert.ok(has(dur, "font-variant-numeric", "tabular-nums"), `duration digits got ${dur}`)
  assert.ok(has(dur, "width", "44px"), `duration width got ${dur}`)
  assert.ok(has(ruleBody(toolCss, ".tool .tool-dur"), "text-align", "right"), "duration aligns right")
})

test("the card mounts the B output row, argument row and action buttons", () => {
  const card = cards.createCard("bash") as Record<string, any>
  const body = card.root.querySelector(".tool-body") as FakeElement
  assert.ok(body)
  const labels = body.querySelectorAll(".tool-row-label") as FakeElement[]
  assert.deepEqual(labels.map((label) => label.textContent), ["参数", "输出"])
  assert.ok(labels[1]?.className.split(/\s+/).includes("tool-row-label-out"))
  const argsLine = body.querySelector(".tool-args-line") as FakeElement
  assert.ok(argsLine)
  assert.equal(argsLine.children[0], card.argsEl)
  assert.equal(argsLine.children[1], card.argsStreamEl)
  assert.ok(card.argsStreamEl.className.split(/\s+/).includes("thinking-viewport"))
  const outRow = body.querySelector(".tool-out-row") as FakeElement
  assert.ok(outRow)
  assert.equal(outRow.children[0], card.outStreamingEl)
  assert.equal(card.outStreamingEl.textContent, "正在生成参数…")
  assert.ok(card.outStreamingEl.className.split(/\s+/).includes("tool-stream-note"))
  assert.equal(outRow.children[1], card.outDoneEl)
  assert.equal(outRow.children[2], card.outFailEl)
  assert.equal(card.outDoneEl.children[0], card.outTextEl)
  assert.equal(card.outTextEl.className, "tool-out-text")
  assert.equal(card.outFailEl.className, "tool-out-fail")
  assert.equal(card.root.querySelector(".tool-out"), null)
  assert.equal(card.root.querySelector(".tool-args-wrap"), null)
  assert.equal(card.root.querySelector(".tool-pre"), null)
  assert.equal(card.root.querySelector(".disclosure-head"), null)
  assert.equal(card.root.querySelector(".tool-arg-key"), null)

  const actions = card.root.querySelector(".tool-actions") as FakeElement
  const buttons = actions.children as FakeElement[]
  assert.deepEqual(buttons.map((button) => button.dataset.toolAct), ["preview", "copy", "detail"])
  assert.deepEqual(buttons.map((button) => button.textContent), ["预览", "复制", "详情"])
  for (const button of buttons) {
    assert.equal(button.tagName, "BUTTON")
    assert.equal(button.type, "button")
  }
  assert.equal(buttons[0]?.hidden, true)
  assert.equal(buttons[0]?.disabled, true)
  assert.equal(buttons[0]?.className, "tool-act tool-act-primary")
  assert.equal(buttons[1]?.className, "tool-act")
  assert.equal(buttons[2]?.className, "tool-act")
})

test("state words, marks and frozen duration cover preparation, running, ok and fail", () => {
  const card = cards.createCard("bash") as Record<string, any>
  cards.fillCall(card, { callId: "call-state", name: "bash", args: { cmd: "echo hi" } }, "2026-01-01T00:00:00.000Z")
  assert.equal(card.root.dataset.state, "streaming")
  assert.equal(card.stateEl.textContent, "准备中")
  assert.equal(card.root.getAttribute("aria-busy"), "true")
  assert.equal((String(card.markEl.innerHTML).match(/tool-stream-dot"/g) ?? []).length, 3)
  assert.equal(card.durEl.getAttribute("data-text"), "0ms")
  assert.equal(card.durEl.textContent, "0ms")
  assert.equal(card.duration.running, true)
  state.tools.set("call-state", card)
  cards.applyToolExecutionFrame({ phase: "start", callId: "call-state", name: "bash", startedAt: "2026-01-01T00:00:00.000Z", serverNow: "2026-01-01T00:00:00.000Z" })
  assert.equal(card.root.dataset.state, "running")
  assert.equal(card.stateEl.textContent, "运行中")
  assert.equal(card.durEl.getAttribute("data-text"), "0ms")

  cards.finishCard(card, { callId: "call-state", name: "bash", ok: true, output: "hello\nworld\n", durationMs: 1234 }, "2026-01-01T00:00:01.000Z")
  assert.equal(card.root.dataset.state, "ok")
  assert.equal(card.stateEl.textContent, "已完成")
  assert.equal(card.root.getAttribute("aria-busy"), "false")
  assert.equal(card.markEl.innerHTML, icons.iconMarkup("check"))
  assert.equal(card.durEl.getAttribute("data-text"), "1.2s")
  assert.equal(card.durEl.textContent, "1.2s")
  assert.equal(card.duration.running, false)
  assert.equal(card.outTextEl.textContent, "hello\nworld")
  assert.equal(card.outTextEl.title, "hello world")
  assert.equal(card.outputFullText, "hello\nworld")
  assert.equal(card.outFailEl.textContent, "hello\nworld")
  assert.equal(card.outDoneEl.children[0], card.outTextEl)

  const failed = toolCard("bash", { command: "false" }) as Record<string, any>
  cards.finishCard(failed, { name: "bash", ok: false, output: "boom\n", elapsedMs: 250 }, "2026-01-01T00:00:01.000Z")
  assert.equal(failed.root.dataset.state, "fail")
  assert.equal(failed.stateEl.textContent, "失败")
  assert.equal(failed.root.getAttribute("aria-busy"), "false")
  assert.equal(failed.markEl.innerHTML, icons.iconMarkup("x"))
  assert.equal(failed.durEl.getAttribute("data-text"), "250ms")
  assert.equal(failed.outTextEl.textContent, "boom")
  assert.equal(failed.outFailEl.textContent, "boom")
  assert.equal(failed.outputFullText, "boom")
})

test("copy writes the tool name, full pretty arguments and raw output to the clipboard", async () => {
  const card = toolCard("bash", { cmd: "echo hi" }) as Record<string, any>
  cards.finishCard(card, { name: "bash", ok: true, output: "hi\n" }, "2026-01-01T00:00:01.000Z")
  const copied: string[] = []
  const nav = (globalThis as any).navigator
  const originalClipboard = nav.clipboard
  nav.clipboard = { writeText: (text: string) => { copied.push(text); return Promise.resolve() } }
  try {
    click(card.copyBtn)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(copied, ['[bash]\n{\n  "cmd": "echo hi"\n}\n\nhi'])
    assert.equal(card.copyBtn.textContent, "已复制")
  } finally {
    nav.clipboard = originalClipboard
  }
})

test("the detail button opens the modal overlay with full arguments and output", () => {
  const card = toolCard("bash", { cmd: "echo hi", note: "line one\nline two" }) as Record<string, any>
  cards.finishCard(card, { name: "bash", ok: true, output: "line one\nline two", durationMs: 800 }, "2026-01-01T00:00:01.000Z")
  detail.closeToolDetail()
  const doc = (globalThis as any).document as { body: FakeElement }
  assert.equal(doc.body.querySelector(".tool-detail-overlay"), null)
  click(card.detailBtn)
  const overlay = doc.body.querySelector(".tool-detail-overlay") as FakeElement | null
  assert.ok(overlay, "the detail button opens the overlay")
  const dialog = overlay.querySelector(".tool-detail-dialog") as FakeElement | null
  assert.ok(dialog)
  assert.equal(dialog.getAttribute("role"), "dialog")
  assert.equal(dialog.getAttribute("aria-modal"), "true")
  assert.equal(overlay.querySelector(".tool-detail-title")?.textContent, "bash · 详情")
  const blocks = overlay.querySelectorAll(".tool-detail-block") as FakeElement[]
  assert.equal(blocks.length, 2)
  const argsPre = blocks[0]?.querySelector(".tool-detail-pre") as FakeElement
  const outputPre = blocks[1]?.querySelector(".tool-detail-pre") as FakeElement
  assert.equal(argsPre.textContent, card.argsFullText)
  assert.equal(outputPre.textContent, "line one\nline two")
  assert.equal(card.root.dataset.detailOpen, undefined)
  assert.equal(card.root.children.length, 3)
  detail.closeToolDetail()
  assert.equal(doc.body.querySelector(".tool-detail-overlay"), null)
})

test("arguments summary orders priority keys, caps at five keys and uses one line", () => {
  const args = { zeta: "z", extra: "e", url: "u", id: "i", task: "t", query: "q", path: "/p", cmd: "c" }
  assert.equal(
    cards.argsLine(args),
    "cmd: c  ·  path: /p  ·  query: q  ·  task: t  ·  id: i  ·  +3",
  )
  assert.equal(cards.argsLine({ zeta: "z", alpha: "a", cmd: "c" }), "cmd: c  ·  alpha: a  ·  zeta: z")
  assert.equal(cards.argsLine({ cmd: "one\n  two\tthree", extra: "e\nf" }), "cmd: one two three  ·  extra: e f")
  assert.equal(cards.argsLine({}), "")
  assert.equal(cards.argsLine(null), "")
})

test("fillCall truncates long values and stores the full pretty JSON", () => {
  const long = "x".repeat(400)
  const args = { cmd: long, path: "/tmp", note: "line one\nline two" }
  const card = toolCard("bash", args) as Record<string, any>
  assert.equal(card.argsEl.textContent, `cmd: ${"x".repeat(220)}  ·  path: /tmp  ·  note: line one line two`)
  assert.equal(card.argsEl.title, card.argsEl.textContent)
  assert.doesNotMatch(card.argsEl.title, /x{221}/)
  assert.equal(card.argsRaw, args)
  assert.equal(card.argsFullText, JSON.stringify(args, null, 2))
  assert.ok(card.argsFullText.includes(long))
  assert.ok(card.argsFullText.includes("\n"))
  assert.deepEqual(JSON.parse(card.argsFullText), args)

  const scalar = toolCard("bash", "y".repeat(400)) as Record<string, any>
  assert.equal(scalar.argsEl.textContent, "y".repeat(300))
  assert.equal(scalar.argsEl.textContent.length, 300)
  assert.equal(scalar.argsFullText, "y".repeat(400))
})

test("finishCard keeps the full raw multiline output and a clamped one-line title", () => {
  const raw = "first\nsecond\n" + "z".repeat(400)
  const card = toolCard("read_file", { path: "notes.txt" }) as Record<string, any>
  cards.finishCard(card, { name: "read_file", ok: true, output: `${raw}\n\n` }, "2026-01-01T00:00:01.000Z")
  assert.equal(card.outputFullText, raw)
  assert.equal(card.outTextEl.textContent, raw)
  assert.equal(card.outTextEl.title.includes("\n"), false)
  assert.equal(card.outTextEl.title, `first second ${"z".repeat(400)}`.slice(0, 300))
  assert.equal(card.outTextEl.title.length, 300)
})

test("conversation rows hover without a halo or lift", () => {
  assert.doesNotMatch(revamp, /\.row(?::not\([^)]*\))?:hover\s*\{/, "no row paints a halo around a tool or notice card")
  assert.match(revamp, /@media \(hover: hover\)[\s\S]*?\.tool:hover\s*\{\s*background: var\(--card-bg-hover\);\s*\}/)
  assert.doesNotMatch(revamp, /\.tool:hover\s*\{[^}]*(?:transform|box-shadow|translate|scale)/)
  assert.match(toolCss, /@media \(hover: hover\) \{\s*\.tool:hover \{\s*background: var\(--card-bg-hover\);\s*\}\s*\}/)
  assert.doesNotMatch(toolCss, /\.tool:hover\s*\{[^}]*(?:transform|box-shadow|translate|scale)/)
})

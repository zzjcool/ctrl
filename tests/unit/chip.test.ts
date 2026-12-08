import assert from "node:assert/strict"
import { test } from "node:test"
import { loadApp } from "./app-module.ts"

await loadApp()

const { CHIP_ATTR, CHIP_TONES, CHIP_VARIANTS, CHIP_VARIANT_ATTR, chipMarkup, chipToneOf, createChip } = await import(
  "../../src/web/public/chip.js"
)

test("one vocabulary answers for every state the app used to spell five ways", () => {
  assert.equal(CHIP_ATTR, "data-chip")
  assert.equal(CHIP_VARIANT_ATTR, "data-chip-variant")
  assert.deepEqual([...CHIP_TONES], ["neutral", "busy", "ok", "warn", "fail", "muted"])
  assert.deepEqual([...CHIP_VARIANTS], ["pill", "dot", "count"])

  const states: Array<[string, string]> = [
    ["running", "busy"],
    ["doing", "busy"],
    ["open", "busy"],
    ["done", "ok"],
    ["ok", "ok"],
    ["applied", "ok"],
    ["exited", "ok"],
    ["blocked", "warn"],
    ["paused", "warn"],
    ["failed", "fail"],
    ["killed", "fail"],
    ["lost", "fail"],
    ["discarded", "fail"],
    ["none", "neutral"],
    ["", "neutral"],
    ["nonsense", "neutral"],
  ]
  for (const [state, tone] of states) assert.equal(chipToneOf(state), tone, state)
  assert.equal(chipToneOf("RUNNING"), "busy", "the lookup is case blind")
  assert.equal(chipToneOf(undefined), "neutral")
})

test("markup and element agree on the same four attributes", () => {
  const options = { label: "在跑", state: "running", className: "focus-state", title: "doing · 在跑" }
  const html = chipMarkup(options)
  assert.equal(
    html,
    '<span class="focus-state" data-chip="busy" title="doing · 在跑">在跑</span>',
    "one class from the caller, one tone from the table, nothing else",
  )

  const element = createChip(options)
  assert.equal(element.tagName, "SPAN")
  assert.equal(element.className, "focus-state")
  assert.equal(element.getAttribute("data-chip"), "busy")
  assert.equal(element.getAttribute("title"), "doing · 在跑")
  assert.equal(element.textContent, "在跑")
  assert.equal(element.children.length, 0, "a pill is one element, not a wrapper")
})

test("a variant is one attribute, and a dotted chip carries the pip", () => {
  assert.equal(chipMarkup({ label: "7", variant: "count" }), '<span data-chip="neutral" data-chip-variant="count">7</span>')
  assert.match(chipMarkup({ label: "在跑", variant: "dot", state: "doing" }), /data-chip-variant="dot"/)
  assert.match(chipMarkup({ label: "在跑", variant: "dot", state: "doing" }), /<span class="ui-chip-pip" aria-hidden="true"><\/span>在跑/)
  const dotted = createChip({ label: "在跑", variant: "dot", state: "doing" })
  assert.equal(dotted.children[0].className, "ui-chip-pip")
  assert.equal(dotted.children[0].getAttribute("aria-hidden"), "true")
  assert.equal(dotted.children[1].textContent, "在跑")
  assert.equal(chipMarkup({ label: "x" }).includes("data-chip-variant"), false, "the pill is the default, so it is not spelled out")
})

test("a chip escapes the text it is handed and takes an icon by name", () => {
  assert.equal(chipMarkup({ label: "<b>" }), '<span data-chip="neutral">&lt;b&gt;</span>')
  assert.equal(chipMarkup({ label: "x", title: 'a"b' }), '<span data-chip="neutral" title="a&quot;b">x</span>')
  const marked = chipMarkup({ label: "文件", icon: "file" })
  assert.match(marked, /^<span data-chip="neutral"><span class="icon ui-chip-mark" aria-hidden="true"><svg /)
  assert.match(marked, />文件<\/span>$/)
  const element = createChip({ label: "文件", icon: "file" })
  assert.match(element.innerHTML, /<span class="icon ui-chip-mark" aria-hidden="true"><svg /)
})

test("an explicit tone wins over a state word, and extra attributes pass through", () => {
  const html = chipMarkup({ label: "x", state: "done", tone: "warn", id: "probe-chip", attrs: { "data-known": "1" } })
  assert.match(html, /data-chip="warn"/)
  assert.match(html, /id="probe-chip"/)
  assert.match(html, /data-known="1"/)
  const element = createChip({ label: "x", state: "done", tone: "warn" })
  assert.equal(element.getAttribute("data-chip"), "warn")
})

test("both builders read the same option names, including the text alias", () => {
  assert.equal(chipMarkup({ text: 3 }), chipMarkup({ label: "3" }))
  assert.equal(createChip({ text: 3 }).textContent, "3")
  assert.equal(chipMarkup({}), '<span data-chip="neutral"></span>')
  assert.equal(createChip({}).textContent, "")
})

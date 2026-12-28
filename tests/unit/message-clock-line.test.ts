import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { loadApp } from "./app-module.ts"
import { appSources } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const css = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

const quoteCss = readFileSync(path.join(repoRoot, "src/web/public/quote.css"), "utf8")

const appJs = appSources()

const RULE = /([^{}]*)\{([^{}]*)\}/g

const RAW_PIXEL = /(?<![\w-])\d+(?:\.\d+)?px/i

interface CssRule {
  selector: string
  body: string
}

function cssRules(sheet: string): CssRule[] {
  const rules: CssRule[] = []
  for (const match of sheet.matchAll(RULE)) rules.push({ selector: (match[1] ?? "").trim(), body: match[2] ?? "" })
  return rules
}

function ruleBody(sheet: string, selector: string): string {
  const found = cssRules(sheet).filter((rule) => rule.selector === selector)
  assert.ok(found.length >= 1, `styles.css must declare ${selector}`)
  return found[0].body
}

function declarations(body: string): { property: string; value: string }[] {
  const found: { property: string; value: string }[] = []
  for (const part of body.split(";")) {
    const colon = part.indexOf(":")
    if (colon <= 0) continue
    const property = part.slice(0, colon).trim()
    const value = part.slice(colon + 1).trim()
    if (property === "" || value === "") continue
    found.push({ property, value })
  }
  return found
}

function declared(body: string, property: string): string {
  const hit = declarations(body).filter((declaration) => declaration.property === property)
  assert.equal(hit.length, 1, `expected exactly one ${property} declaration, found ${hit.length}`)
  return hit[0].value
}

function tokenPixels(name: string): number {
  const match = new RegExp(`--${name}:\\s*(\\d+)px`).exec(css)
  assert.ok(match, `styles.css must declare --${name} in whole pixels`)
  return Number(match[1])
}

function firstPixels(value: string): number {
  const match = RAW_PIXEL.exec(value)
  assert.ok(match, `${value} carries no pixel length`)
  return Number.parseFloat(match[0])
}

const userEvent = { seq: 1, ts: "2026-01-02T03:04:05.000Z", type: "user_message", data: { text: "看日志" } }

const agentEvent = { seq: 2, ts: "2026-01-02T03:04:06.000Z", type: "assistant_message", data: { text: "好" } }

const errorEvent = { seq: 3, ts: "2026-01-02T03:04:07.000Z", type: "error", data: { message: "炸了" } }

const clockOf = (row: { children: unknown[] }) => {
  const last = row.children[row.children.length - 1] as { tagName: string; className: string; textContent: string; children?: unknown[] }
  if (last.className === "row-meta") {
    const clock = last.children?.[0] as { tagName: string; className: string; textContent: string }
    assert.equal(clock.className, "row-time", "the first child of the meta line is the clock")
    return clock
  }
  assert.equal(last.className, "row-time", "the last child of the row is the clock line")
  return last
}

test("the timeline row is one track, so the message takes the row's whole width", () => {
  const row = ruleBody(css, ".row")
  const columns = declared(row, "grid-template-columns")
  assert.equal(columns, "minmax(0, 1fr)", "the row holds one track, and the body is what fills it")
  assert.doesNotMatch(columns, /var\(--time-col\)/, "a clock column charges every message for the width of its clock")
  assert.equal(declared(row, "display"), "grid", "the clock is a row of the same grid, not a column of it")
  assert.equal(declared(ruleBody(css, ".row-body"), "min-width"), "0")
  assert.doesNotMatch(row, /grid-template-areas|grid-auto-flow:\s*column/, "nothing may move the clock out of source order")
})

test("no rule keeps a clock track, and the token that sized it is gone from both sides", () => {
  assert.doesNotMatch(css, /--time-col\s*:/, "a token nothing references must not stay declared")
  assert.doesNotMatch(css, /var\(--time-col\)/, "a leftover reference leaves a row two-track again")
  const leftovers = cssRules(css)
    .filter((rule) => rule.selector.includes(".row-time"))
    .filter((rule) => rule.selector.includes(":has"))
    .map((rule) => rule.selector)
  assert.deepEqual(leftovers, [], "the single-track row needs no exception for a row that draws no clock")
})

test("the day separator and the boot skeleton ride the row's own single track", () => {
  for (const selector of [".sep", ".boot-row"]) {
    const columns = declared(ruleBody(css, selector), "grid-template-columns")
    assert.equal(columns, "minmax(0, 1fr)", `${selector} stands in for a row, so it is one track too`)
    assert.doesNotMatch(columns, /var\(--time-col\)/, `${selector} must not keep a clock track the row dropped`)
  }
})

test("the clock is a line under the message, on its left edge, one space step below it", () => {
  assert.equal(firstPixels(declared(ruleBody(css, ".row"), "gap")), tokenPixels("space-1"), "the clock hugs the message it belongs to")
  const time = ruleBody(css, ".row-time")
  assert.equal(declared(time, "text-align"), "left", "a line under the message starts where the message starts")
  assert.equal(declared(time, "font-size"), "var(--text-micro)")
  assert.doesNotMatch(time, /padding-top/, "a line under the body needs no leading of its own")
})

test("a user, an agent and a thinking row all append the clock after the body", async () => {
  const app = await loadApp()
  for (const event of [userEvent, agentEvent, errorEvent]) {
    const record = app.buildRow(event)
    assert.ok(record, `${event.type} builds a row`)
    assert.equal(record.el.children.length, 2, "the row holds a body and a clock line, nothing else")
    assert.equal(record.el.children[0].className, "row-body", "the message body comes first")
    const clock = clockOf(record.el)
    assert.equal(clock.tagName, "TIME", `${event.type} builds the clock as a time element`)
    const last = record.el.children[1] as { textContent?: string; className: string; children?: any[] }
    if (last.className === "row-meta") assert.equal(clock.textContent, (last.children?.[0] as { textContent: string }).textContent)
    else assert.equal(clock.textContent, String(last.textContent))
  }
  const thinking = app.buildThinking()
  assert.equal(thinking.row.children.length, 2)
  assert.equal(thinking.row.children[0].className, "row-body")
  clockOf(thinking.row)
  assert.doesNotMatch(appJs, /row\.append\(time, body\)/, "a clock appended before the body paints above the message")
})

test("every clock row carries one icon-only quote control on the shared meta line", async () => {
  const app = await loadApp()
  const toolCall = { seq: 4, ts: "2026-01-02T03:04:08.000Z", type: "tool_call", data: { callId: "c1", name: "bash", args: { cmd: "echo hi" } } }
  const toolResult = { seq: 5, ts: "2026-01-02T03:04:09.000Z", type: "tool_result", data: { callId: "c2", name: "bash", ok: true, output: "hi" } }
  const compaction = { seq: 6, ts: "2026-01-02T03:04:10.000Z", type: "compaction", data: { firstKeptSeq: 4 } }
  for (const event of [userEvent, agentEvent, errorEvent, toolCall, toolResult, compaction]) {
    const record = app.buildRow(event)
    assert.ok(record, `${event.type} builds a row`)
    const meta = record.el.children[1] as { className: string; children: any[]; getAttribute: (name: string) => string | null }
    assert.equal(meta.className, "row-meta", `${event.type} groups clock and quote control on one line`)
    assert.equal(meta.children.length, 2)
    const clock = meta.children[0]
    const button = meta.children[1]
    assert.equal(clock.className, "row-time")
    assert.equal(button.tagName, "BUTTON")
    assert.equal(button.type, "button")
    assert.equal(button.className, "row-quote-btn")
    assert.equal(button.textContent, "", `${event.type} quote control is icon-only, not a text button`)
    assert.match(String(button.innerHTML), /row-quote-icon/)
    assert.match(String(button.innerHTML), /stroke-width="1\.5"/)
    assert.equal(button.getAttribute("aria-label"), "引用这条消息")
    assert.equal(button.title, "引用")
    assert.equal(meta.getAttribute("data-time-pending"), "false", `${event.type} is not pending when its clock is ready`)
    assert.equal(button.getAttribute("aria-hidden"), null, `${event.type} quote control is exposed with its clock`)
  }
  const thinking = app.buildThinking()
  const thinkingMeta = thinking.row.children[1] as { className: string; children: any[] }
  assert.equal(thinkingMeta.className, "row-meta")
  assert.equal(thinkingMeta.children[0].className, "row-time")
  assert.equal(thinkingMeta.children[1].className, "row-quote-btn")
  assert.equal(thinkingMeta.children[1].textContent, "")
  const notice = app.recordOf({ seq: 7, ts: "2026-01-02T03:04:11.000Z", type: "focus_notice", data: { focusId: "f1", kind: "done", title: "交付", summary: "完成" } })
  assert.ok(notice)
  const noticeMeta = notice.el.children[1] as { className: string; children: any[]; getAttribute: (name: string) => string | null }
  assert.equal(noticeMeta.className, "row-meta")
  assert.equal(noticeMeta.children[1].className, "row-quote-btn")
  assert.equal(noticeMeta.getAttribute("data-time-pending"), "false")
  assert.equal(noticeMeta.children[1].getAttribute("aria-hidden"), null)
})

test("the quote control is a small token icon with swipe actions on touch and reduced motion off switches", () => {
  const meta = ruleBody(quoteCss, ".row-meta")
  assert.equal(declared(meta, "display"), "flex")
  assert.equal(declared(meta, "gap"), "var(--space-1)")
  assert.equal(declared(meta, "min-height"), "var(--space-5)")
  const button = ruleBody(quoteCss, ".row-quote-btn")
  assert.equal(declared(button, "width"), "var(--space-5)")
  assert.equal(declared(button, "height"), "var(--space-5)")
  assert.equal(declared(button, "border"), "0")
  assert.equal(declared(button, "background"), "transparent")
  assert.equal(declared(button, "color"), "var(--fg-dim)")
  assert.equal(/box-shadow|transform/.test(button), false, "the desktop icon has no shadow or movement")
  const pendingMeta = ruleBody(quoteCss, ".row-meta[data-time-pending=\"true\"]")
  assert.equal(declared(pendingMeta, "visibility"), "hidden", "a pending clock hides the whole meta line until time is ready")
  const hover = cssRules(quoteCss).find((rule) => rule.selector === ".row-quote-btn:hover")?.body ?? ""
  assert.match(hover, /background: var\(--accent-soft\)/)
  assert.match(hover, /color: var\(--accent\)/)
  assert.equal(/transform|box-shadow/.test(hover), false)
  assert.match(quoteCss, /\.row\[data-quote-row="true"\] \{[^}]*touch-action: pan-y;/u)
  const hitArea = ruleBody(quoteCss, ".row-quote-btn::after")
  assert.equal(declared(hitArea, "top"), "0")
  assert.equal(declared(hitArea, "bottom"), "0")
  assert.equal(declared(hitArea, "left"), "calc(-1 * var(--space-3))")
  assert.equal(declared(hitArea, "right"), "calc(-1 * var(--space-3))")
  const mobileGround = cssRules(quoteCss).find((rule) => rule.selector.includes(".row[data-quote-row=\"true\"] > .row-body") && rule.body.includes("background:"))
  assert.ok(mobileGround, "the mobile quote row declares its ground")
  assert.equal(declared(mobileGround.body, "background"), "var(--surface-soft)", "the mobile quote row rests on the phone page ground")
  assert.equal(/var\(--bg\)/.test(mobileGround.body), false, "the mobile quote row never paints the desktop --bg on the phone")
  assert.match(quoteCss, /\.row\[data-quote-row="true"\]\.is-swipe-open \.row-quote-action \{[^}]*opacity: 1;[^}]*visibility: visible;[^}]*pointer-events: auto;/u)
  assert.match(quoteCss, /@media \(max-width: 900px\) \{[\s\S]*?\.row-quote-action \{[\s\S]*?width: calc\(var\(--space-8\) - var\(--space-1\)\);/u)
  assert.match(quoteCss, /\.row-quote-action \{\s*grid-row: 1;\s*grid-column: 1;\s*justify-self: end;\s*align-self: stretch;/u)
  assert.match(quoteCss, /\.row-quote-action \{[^}]*contain: size;/u)
  assert.match(quoteCss, /\.row-quote-action \{[^}]*transform-origin: right center;/u)
  assert.match(quoteCss, /\.row-quote-action \{[^}]*transition: [^}]*width var\(--motion-base\) var\(--ease-out\), transform var\(--motion-base\) var\(--ease-out\);/u)
  assert.match(quoteCss, /\.row-quote-action-inner \{[^}]*transform: none;/u)
  assert.match(quoteCss, /\.row\[data-quote-row="true"\]\.row-notice \.row-quote-action \{\s*border-radius: var\(--radius-lg\);\s*\}/u)
  assert.match(quoteCss, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.row-quote-btn \{\s*transition: none;/u)
  assert.match(quoteCss, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.row-quote-action \{\s*transition: none;/u)
  assert.match(quoteCss, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.row-quote-action-inner \{\s*transition: none;/u)
})

test("the boot skeleton draws a message card and its clock bar on the same track", async () => {
  const app = await loadApp()
  const row = app.bootRow(2)
  assert.equal(row.dataset.kind, "agent")
  assert.equal(row.children.length, 1)
  assert.equal(row.children[0].className, "boot-msg")
  const head = row.children[0].children[0]
  const copy = row.children[0].children[1]
  assert.equal(head.className, "boot-msg-head")
  assert.equal(head.children[3].className, "skeleton-line boot-time")
  assert.equal(copy.className, "boot-copy")
  assert.ok(copy.children.length >= 3)
})

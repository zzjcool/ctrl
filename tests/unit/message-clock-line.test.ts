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

test("user and assistant messages put a quote button beside the clock while other rows keep the clock alone", async () => {
  const app = await loadApp()
  for (const event of [userEvent, agentEvent]) {
    const record = app.buildRow(event)
    assert.ok(record)
    const meta = record.el.children[1] as { className: string; children: any[] }
    assert.equal(meta.className, "row-meta", `${event.type} groups the clock and quote button on one line`)
    const clock = meta.children[0]
    const button = meta.children[1]
    assert.equal(meta.children.length, 2)
    assert.equal(clock.className, "row-time")
    assert.equal(button.tagName, "BUTTON")
    assert.equal(button.type, "button")
    assert.equal(button.className, "row-quote-btn")
    assert.equal(button.textContent, "引用")
    assert.equal(button.getAttribute("aria-label"), "引用这条消息")
  }
  const errorRow = app.buildRow(errorEvent)
  assert.ok(errorRow)
  assert.equal((errorRow.el.children[1] as { className: string }).className, "row-time", "a non-message row keeps its clock without a quote button")
  const thinking = app.buildThinking()
  assert.equal((thinking.row.children[1] as { className: string }).className, "row-time")
})

test("the quote button targets 32px on desktop and 44px on touch while staying on the token sheet", () => {
  assert.match(quoteCss, /\.row-meta \{[^}]*display: flex;[^}]*gap: var\(--space-2\);/u)
  assert.match(quoteCss, /\.row-quote-btn \{[^}]*min-height: 32px;/u)
  assert.match(quoteCss, /@media \(max-width: 900px\) \{\s*\.row-quote-btn \{[^}]*min-height: 44px;[^}]*min-width: 44px;/u)
  assert.match(quoteCss, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.row-quote-btn \{\s*transition: none;/u)
})

test("the boot skeleton draws its bars first and the clock's bar under them", async () => {
  const app = await loadApp()
  const row = app.bootRow(0)
  assert.equal(row.children.length, 2, "the placeholder row is a bar stack and a clock bar")
  assert.equal(row.children[0].className, "skeleton-lines")
  assert.equal(row.children[1].className, "skeleton-line")
  assert.equal(row.children[1].children.length, 0, "the clock bar is a leaf appended to the row, not a stack of its own")
})

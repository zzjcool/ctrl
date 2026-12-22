import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp, reply, resetRequests, respondWith, type FakeElement } from "./app-module.ts"

const app = await loadApp()

const focusUrl = new URL("../../src/web/public/focus.js", import.meta.url).href
const focus = (await import(focusUrl)) as Record<string, any>
const drawerUrl = new URL("../../src/web/public/focus-detail.js", import.meta.url).href
const drawer = (await import(drawerUrl)) as Record<string, any>
const markdownUrl = new URL("../../src/web/public/markdown.js", import.meta.url).href
const markdown = (await import(markdownUrl)) as Record<string, any>

const ID = "foc-md"

function item(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: ID, text: "**粗体** 和 `code`", state: "open", children: [], jobs: [], ...extra }
}

function rowFor(extra: Record<string, unknown> = {}): FakeElement {
  return focus.focusItemEl(item({ title: "卡片标题", ...extra }), 1) as FakeElement
}

function partOf(row: FakeElement, className: string): FakeElement {
  const found = (row.querySelectorAll(`.${className}`) as FakeElement[])[0]
  assert.ok(found !== undefined, `the row is missing its .${className} node`)
  return found
}

function nodes(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

async function paint(records: Array<Record<string, unknown>>): Promise<void> {
  drawer.closeFocusDetail()
  resetRequests()
  respondWith(() => reply({ items: records }))
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true, "the panel takes the records")
  drawer.openFocusDetail(ID)
}

function marks(): FakeElement[] {
  return nodes("focus-detail-body").querySelectorAll(".focus-md") as FakeElement[]
}

test("a panel row draws bold and inline code with the prose renderer", () => {
  const body = partOf(rowFor(), "focus-text")
  assert.equal(body.innerHTML, "<strong>粗体</strong> 和 <code>code</code>")
})

test("a panel row with no markdown stays the same plain text node", () => {
  const body = partOf(rowFor({ text: "把登录页改掉" }), "focus-text")
  assert.equal(body.innerHTML, "", "plain text is not turned into markup")
  assert.equal(body.textContent, "把登录页改掉", "the whole text stays a text node the browser can clamp")
})

test("a panel row flattens a list instead of opening a block", () => {
  const body = partOf(rowFor({ text: "- 读现状\n- 改代码" }), "focus-text")
  assert.equal(body.innerHTML, "读现状 · 改代码", "the items stay readable on the clamped line")
  assert.ok(!body.innerHTML.includes("<ul>"), "a clamped row cannot hold a list block")
  assert.ok(!body.innerHTML.includes("<li>"))
})

test("a panel row escapes html and keeps it as text", () => {
  const body = partOf(rowFor({ text: '<img src=x onerror="alert(1)">' }), "focus-text")
  assert.ok(!body.innerHTML.includes("<img"), "an html tag in the text never becomes markup")
  assert.ok(body.innerHTML.includes("&lt;img"))
})

test("the panel title is rendered and a repeated line is drawn only once", () => {
  const row = rowFor({ text: "正文第一行", title: "**改登录页**" })
  assert.equal(partOf(row, "focus-title").innerHTML, "<strong>改登录页</strong>")
  assert.equal(partOf(row, "focus-text").textContent, "正文第一行")
  const repeated = rowFor({ text: "同一句话", title: "同一句话" })
  assert.equal(partOf(repeated, "focus-title").textContent, "同一句话")
  assert.deepEqual(repeated.querySelectorAll(".focus-text"), [])
})

test("the detail renders its text with the renderer the timeline uses", async () => {
  const text = "**粗体**\n\n- 读现状\n- 改代码"
  await paint([item({ text })])
  assert.equal(nodes("focus-detail-text").innerHTML, markdown.renderMarkdown(text), "same renderer, same html")
  assert.ok(String(nodes("focus-detail-text").innerHTML).includes("<ul>"), "a list reaches the detail as a list")
})

test("the detail renders accept, why, evidence and checkpoint as markdown", async () => {
  await paint([
    item({
      accept: "**三块都拼上**",
      why: "等 `design` 定稿",
      evidence: ["- 旧证据\n- 新证据"],
      checkpoint: "改到 **按钮** 那里",
    }),
  ])
  const rendered = marks().map((node) => node.innerHTML)
  assert.ok(rendered.includes(markdown.renderMarkdown("**三块都拼上**")), `accept is rendered, got ${rendered.join(" | ")}`)
  assert.ok(rendered.includes(markdown.renderMarkdown("等 `design` 定稿")), "why is rendered")
  assert.ok(rendered.includes(markdown.renderMarkdown("改到 **按钮** 那里")), "checkpoint is rendered")
  assert.ok(rendered.includes(markdown.renderMarkdown("- 旧证据\n- 新证据")), "evidence is rendered")
})

test("the detail never executes html from a focus field", async () => {
  await paint([item({ text: '<img src=x onerror="alert(1)">\n\n[bad](javascript:alert(1))' })])
  const html = String(nodes("focus-detail-text").innerHTML)
  assert.ok(!html.includes("<img"), "an html tag in the text is not markup")
  assert.ok(html.includes("&lt;img"))
  assert.ok(!html.includes("<a"), "a javascript url never becomes an anchor")
})

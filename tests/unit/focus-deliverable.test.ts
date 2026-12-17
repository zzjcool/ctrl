import assert from "node:assert/strict"
import { test } from "node:test"
import { renderMarkdown } from "../../src/web/public/markdown.js"
import { deliverableMarkdown } from "../../src/web/public/deliverable.js"

const RAW = [
  "根因：worker stop→runner.cancel(\"stop requested\")→settle killed→jobExitHandler wake (src/server/server.ts:312)→deliverJobNotice (src/server/wake.ts:60-64)→jobNeedsNotice 旧逻辑对 killed 返回 true (src/server/focus-notice.ts:79-85)，而 jobNotice 把 source=focus_actor 的 focus row(state=open) 经 noticeKindOfState 落入 default \"failed\" (focus-notice.ts:51-64,98-101)。",
  "",
  "改动（commit 4deed14d，merge 3a83baae）：src/server/focus-notice.ts:77-85 actor focus 永不由 worker job 退出派生 notice，保留 legacy focus 真 failed 通知。tests/unit/focus-notice-delivery.test.ts:173-222 覆盖。",
  "",
  "五项：typecheck exit0；unit pass 4931 / fail 0；contract pass 243 / fail 0；e2e pass 62 / fail 0；no-comments pass。",
].join("\n")

function decode(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
}

function htmlText(html: string): string {
  return decode(html.replace(/<[^>]*>/g, ""))
}

function compact(text: string): string {
  return text.replace(/\s+/g, "")
}

test("deliverable plain paths, file references and commit hashes become inline code", () => {
  const html = renderMarkdown(deliverableMarkdown(RAW))
  assert.ok(html.includes("<code>src/server/server.ts:312</code>"))
  assert.ok(html.includes("<code>src/server/wake.ts:60-64</code>"))
  assert.ok(html.includes("<code>src/server/focus-notice.ts:79-85</code>"))
  assert.ok(html.includes("<code>focus-notice.ts:51-64,98-101</code>"))
  assert.ok(html.includes("<code>commit 4deed14d</code>"))
  assert.ok(html.includes("<code>merge 3a83baae</code>"))
  assert.ok(html.includes("<code>tests/unit/focus-notice-delivery.test.ts:173-222</code>"))
})

test("deliverable label lines are bold and single newlines between them start paragraphs", () => {
  const raw = "根因：第一段\n改动：第二段\n五项：第三段"
  const markdown = deliverableMarkdown(raw)
  const html = renderMarkdown(markdown)
  assert.equal((html.match(/<p class="prose">/g) ?? []).length, 3)
  assert.ok(html.includes("<strong>根因：</strong>"))
  assert.ok(html.includes("<strong>改动：</strong>"))
  assert.ok(html.includes("<strong>五项：</strong>"))
  assert.ok(!html.includes("<br>"))
  assert.ok(!markdown.includes("\n\n\n"))
})

test("deliverable keeps plain single newlines as line breaks instead of collapsing them", () => {
  const html = renderMarkdown(deliverableMarkdown("第一行不是标签\n第二行也不是标签"))
  assert.ok(html.includes("第一行不是标签<br>第二行也不是标签"))
  assert.equal((html.match(/<p class="prose">/g) ?? []).length, 1)
})

test("deliverable leaves existing code, links, lists and fences alone", () => {
  const raw = [
    "- 产物：`src/web/public/focus-detail-info.js`",
    "- 提交：`commit 4deed14d`",
    "",
    "[链接](https://a.dev/src/server/a.ts:1)",
    "",
    "```ts",
    "const file = \"src/server/a.ts:1\"",
    "```",
  ].join("\n")
  const html = renderMarkdown(deliverableMarkdown(raw))
  assert.ok(html.includes("<code>src/web/public/focus-detail-info.js</code>"))
  assert.ok(html.includes("<code>commit 4deed14d</code>"))
  assert.ok(!html.includes("<code>`"))
  assert.ok(html.includes('<a href="https://a.dev/src/server/a.ts:1" target="_blank" rel="noopener noreferrer">链接</a>'))
  assert.equal((html.match(/<li>/g) ?? []).length, 2)
  assert.ok(html.includes('class="fence-code"'))
  assert.ok(html.includes("src/server/a.ts:1"))
  assert.ok(!html.includes("<code>src/server/a.ts:1</code>"))
})

test("deliverable markup never drops or changes the original characters", () => {
  const raw = `${RAW}\n\n补充：带 "引号"、<尖括号> 与 & 符号，还有 src/server/wake.ts:61。\n\n修后复测：2585~2728 次，位移 1.68~2.09px。`
  const html = renderMarkdown(deliverableMarkdown(raw))
  assert.equal(compact(htmlText(html)), compact(raw))
  assert.ok(!html.includes("<del>"))
  assert.ok(html.includes("2585~2728"))
  assert.ok(!html.includes("<img"))
  assert.ok(html.includes("&lt;尖括号&gt;"))
  const unsafe = renderMarkdown(deliverableMarkdown("<img src=x onerror=\"alert(1)\"> src/a.ts:1"))
  assert.ok(!unsafe.includes("<img"))
  assert.ok(unsafe.includes("&lt;img"))
})

test("deliverable leaves indented code blocks untouched", () => {
  const raw = "    const file = \"src/server/a.ts:1\"\n    const flag = 1"
  const html = renderMarkdown(deliverableMarkdown(raw))
  assert.ok(html.includes('class="fence fence-plain"'))
  assert.ok(html.includes("src/server/a.ts:1"))
  assert.ok(!html.includes("<code>src/server/a.ts:1</code>"))
})

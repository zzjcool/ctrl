import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import { renderMarkdown, renderMarkdownInline } from "../../src/web/public/markdown.js"

test("html in the answer is escaped instead of executed", () => {
  const html = renderMarkdown('<img src=x onerror="alert(1)">\n\n<script>alert(1)</script>')
  assert.ok(!html.includes("<img"))
  assert.ok(!html.includes("<script"))
  assert.ok(html.includes("&lt;img"))
  assert.ok(html.includes("&lt;script"))
  assert.ok(html.includes("&quot;alert(1)&quot;"))
})

test("only http and https links become anchors", () => {
  const ok = renderMarkdown("[ok](https://a.dev)")
  assert.ok(ok.includes('<a href="https://a.dev" target="_blank" rel="noopener noreferrer">ok</a>'))
  assert.ok(renderMarkdown("[plain](HTTP://A.DEV)").includes('<a href="HTTP://A.DEV"'))

  const script = renderMarkdown("[bad](javascript:alert(1))")
  assert.ok(!script.includes("<a"))
  assert.ok(!script.includes('href="javascript:'))

  const data = renderMarkdown("[fine](data:text/html,x)")
  assert.ok(!data.includes("<a"))
})

test("fenced code blocks are not parsed as markdown", () => {
  const html = renderMarkdown("```js\n**bold**\n# heading\n<b>x</b>\n```")
  assert.ok(html.includes('class="fence"'))
  assert.ok(html.includes('class="fence-lang">js</div>'))
  assert.ok(html.includes('class="fence-code"'))
  assert.ok(html.includes("**bold**"))
  assert.ok(html.includes("# heading"))
  assert.ok(html.includes("&lt;b&gt;x&lt;/b&gt;"))
  assert.ok(!html.includes("<strong>"))
  assert.ok(!html.includes("<h1>"))
  assert.ok(html.startsWith('<div class="fence">'))
  assert.ok(html.endsWith("</code></pre></div>"))
})

test("asterisks inside inline code stay literal", () => {
  const html = renderMarkdown("`a * b * c`")
  assert.ok(html.includes("<code>a * b * c</code>"))
  assert.ok(!html.includes("<em>"))
})

test("nested lists keep their indentation as nesting", () => {
  const html = renderMarkdown("- a\n  - b\n    - c\n  - d")
  const opens = html.match(/<ul>/g) ?? []
  const closes = html.match(/<\/ul>/g) ?? []
  assert.ok(opens.length >= 2)
  assert.equal(opens.length, closes.length)
  assert.ok(html.lastIndexOf("<ul>") < html.indexOf("</ul>"))
  assert.ok(html.includes("<li>a<ul>"))
  assert.equal((html.match(/<li>/g) ?? []).length, 4)
})

test("an image renders as an img and its url is held to the same http(s) rule", () => {
  assert.equal(renderMarkdown("![图](https://a.dev/x.png)"), '<p class="prose"><img src="https://a.dev/x.png" alt="图" loading="lazy" decoding="async"></p>')
  const unsafe = renderMarkdown("![x](javascript:alert(1))")
  assert.ok(!unsafe.includes("<img"))
  assert.ok(!unsafe.includes("href="))
  assert.equal(unsafe, '<p class="prose">![x](javascript:alert(1))</p>')
  assert.ok(!renderMarkdown("![x](data:text/html,y)").includes("<img"))
})

test("a task list becomes the checkboxes it draws", () => {
  const html = renderMarkdown("- [ ] todo\n- [x] done")
  assert.equal((html.match(/<input/g) ?? []).length, 2)
  assert.equal((html.match(/type="checkbox"/g) ?? []).length, 2)
  assert.equal((html.match(/checked=""/g) ?? []).length, 1)
  assert.equal((html.match(/ disabled=""|disabled="" /g) ?? []).length, 2)
  assert.ok(html.includes("</li></ul>"))
})

test("struck text, a bare url, a setext underline and an indented block all parse", () => {
  assert.equal(renderMarkdown("~~gone~~"), '<p class="prose"><del>gone</del></p>')
  assert.equal(
    renderMarkdown("https://a.dev")
      .includes('<a href="https://a.dev" target="_blank" rel="noopener noreferrer">https://a.dev</a>'),
    true,
  )
  assert.equal(renderMarkdown("Title\n==="), "<h1>Title</h1>")
  assert.equal(
    renderMarkdown("    code line"),
    '<div class="fence fence-plain"><pre><code class="fence-code">code line</code></pre></div>',
  )
  assert.equal(
    renderMarkdown("[ref text][r]\n\n[r]: https://a.dev"),
    '<p class="prose"><a href="https://a.dev" target="_blank" rel="noopener noreferrer">ref text</a></p>',
  )
})

test("the same answer renders the same bytes however many times it arrives", () => {
  const answers = [
    "# t\n\n**b** *i* `c` [l](https://a.dev)",
    "| a | b |\n|---|---|\n| 1 | 2 |",
    "- a\n  - b\n- [x] c",
    "```card\n{\"type\":\"callout\",\"variant\":\"info\",\"body\":\"b\"}\n```",
    "```mermaid\ngraph TD;\nA-->B\n```",
    "```html\n<p>x</p>\n```",
    "```js\nconst a = 1",
    "> q\n\n---\n\n    indented",
  ]
  for (const answer of answers) {
    const once = renderMarkdown(answer)
    assert.equal(renderMarkdown(answer), once, answer)
    assert.equal(renderMarkdown(answer), once, answer)
  }
})

test("headings bold italic quotes rules and paragraphs render", () => {
  const html = renderMarkdown("## t\n\n**b** and *i*\n\n> q\n\n---")
  assert.ok(html.includes("<h2>t</h2>"))
  assert.ok(html.includes("<strong>b</strong>"))
  assert.ok(html.includes("<em>i</em>"))
  assert.ok(html.includes("<blockquote>"))
  assert.ok(html.includes("<p class=\"prose\">q</p>"))
  assert.ok(html.includes("<hr>"))
  assert.ok(html.includes('<p class="prose"><strong>b</strong> and <em>i</em></p>'))
  assert.ok(renderMarkdown("one\ntwo").includes("one<br>two"))
  assert.ok(renderMarkdown("#nope").includes("#nope"))
})

test("empty input renders nothing", () => {
  assert.equal(renderMarkdown(""), "")
  assert.equal(renderMarkdown("   \n\n  "), "")
})

test("the inline renderer keeps one flow line and opens no block", () => {
  assert.equal(renderMarkdownInline("**b** and `c`"), "<strong>b</strong> and <code>c</code>")
  assert.equal(renderMarkdownInline("one\ntwo"), "one<br>two")
  assert.equal(renderMarkdownInline("- a\n- b"), "a · b")
  assert.equal(renderMarkdownInline("## t\n\n- a"), "t<br>a")
  assert.equal(renderMarkdownInline("plain words"), "plain words")
  assert.ok(!renderMarkdownInline("- a\n- b").includes("<ul>"))
  assert.ok(!renderMarkdownInline("## t").includes("<h2>"))
})

test("the inline renderer shares the block renderer's safety policy", () => {
  const html = renderMarkdownInline('<img src=x onerror="alert(1)">')
  assert.ok(!html.includes("<img"))
  assert.ok(html.includes("&lt;img"))
  assert.ok(!renderMarkdownInline("[bad](javascript:alert(1))").includes("<a"))
  assert.ok(renderMarkdownInline("[ok](https://a.dev)").includes('<a href="https://a.dev"'))
})

test("a pipe table with an alignment row renders a table", () => {
  const html = renderMarkdown("| a | b |\n|---|---|\n| 1 | 2 |")
  assert.equal(
    html,
    '<div class="table-wrap"><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td data-label="a">1</td><td data-label="b">2</td></tr></tbody></table></div>',
  )
})

test("a pipe row without an alignment row stays a paragraph", () => {
  const html = renderMarkdown("| a | b |")
  assert.equal(html, '<p class="prose">| a | b |</p>')
  assert.ok(!html.includes("<table"))
})

test("alignment markers map to per column text-align styles", () => {
  const html = renderMarkdown("| a | b | c | d |\n|:---|:---:|---:|---|\n| 1 | 2 | 3 | 4 |")
  assert.equal(
    html,
    '<div class="table-wrap"><table><thead><tr><th style="text-align:left">a</th><th style="text-align:center">b</th><th style="text-align:right">c</th><th>d</th></tr></thead><tbody><tr><td data-label="a" style="text-align:left">1</td><td data-label="b" style="text-align:center">2</td><td data-label="c" style="text-align:right">3</td><td data-label="d">4</td></tr></tbody></table></div>',
  )
})

test("escaped pipes stay inside a single cell", () => {
  const html = renderMarkdown("| a \\| b | c |\n|---|---|")
  assert.equal(
    html,
    '<div class="table-wrap"><table><thead><tr><th>a | b</th><th>c</th></tr></thead><tbody></tbody></table></div>',
  )
  assert.equal((html.match(/<th[ >]/g) ?? []).length, 2)
})

test("inline markup inside table cells still renders", () => {
  const html = renderMarkdown("| **bold** | `code` |\n|---|---|")
  assert.equal(
    html,
    '<div class="table-wrap"><table><thead><tr><th><strong>bold</strong></th><th><code>code</code></th></tr></thead><tbody></tbody></table></div>',
  )
})

test("rows with too many cells are truncated to the header width", () => {
  const html = renderMarkdown("| a | b |\n|---|---|\n| 1 | 2 | 3 |")
  assert.equal(
    html,
    '<div class="table-wrap"><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td data-label="a">1</td><td data-label="b">2</td></tr></tbody></table></div>',
  )
  assert.equal((html.match(/<td[ >]/g) ?? []).length, 2)
})

function cssSelectors(css: string): string[] {
  return [...css.matchAll(/(^|\})([^{}@]+)\{/g)]
    .flatMap((match) => match[2].split(","))
    .map((selector) => selector.trim().replace(/\s+/g, " "))
    .filter((selector) => selector.length > 0)
}

function lastCompound(selector: string): string {
  const parts = selector.split(/\s*[>+~]\s*|\s+/).filter(Boolean)
  return parts[parts.length - 1] ?? ""
}

function isTableRule(selector: string): boolean {
  return /^(\.table-wrap|table|thead|tbody|tr|th|td)\b/.test(lastCompound(selector))
}

test("table styles hang off a real ancestor instead of the paragraph class", async () => {
  const css = await readFile(new URL("../../src/web/public/styles.css", import.meta.url), "utf8")
  const tableRules = cssSelectors(css).filter(isTableRule)
  assert.ok(tableRules.length >= 1, "expected at least one rule that targets .table-wrap or a table node")
  const dead = tableRules.filter((selector) => selector.split(/\s*[>+~]\s*|\s+/).slice(0, -1).includes(".prose"))
  assert.deepEqual(dead, [])
  const live = tableRules.filter((selector) => selector.split(/\s*[>+~]\s*|\s+/).slice(0, -1).includes(".row-body"))
  assert.ok(live.length >= 3, `expected .table-wrap, table, th and td rules scoped under .row-body, got ${live.join(" | ")}`)
  assert.ok(tableRules.some((selector) => lastCompound(selector) === ".table-wrap"))
  assert.ok(tableRules.some((selector) => lastCompound(selector) === "table"))
  assert.ok(tableRules.some((selector) => lastCompound(selector) === "th"))
  assert.ok(tableRules.some((selector) => lastCompound(selector) === "td"))
})

test("a rendered table is a sibling of paragraphs, never nested inside one", () => {
  const html = renderMarkdown("intro\n\n| a | b |\n|---|---|\n| 1 | 2 |")
  assert.ok(html.includes('<p class="prose">intro</p>'))
  assert.ok(html.includes('<div class="table-wrap"><table>'))
  assert.ok(!html.includes('<p class="prose"><div class="table-wrap">'))
  const paragraphBodies = [...html.matchAll(/<p class="prose">([^]*?)<\/p>/g)].map((match) => match[1])
  assert.equal(paragraphBodies.length, 1)
  assert.ok(paragraphBodies.every((body) => !body.includes("table-wrap") && !body.includes("<table")))
  assert.ok(html.indexOf('class="table-wrap"') > html.indexOf('<p class="prose">intro</p>'))
})

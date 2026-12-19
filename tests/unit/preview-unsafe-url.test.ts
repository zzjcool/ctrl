import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { ToolContext } from "../../src/engine/types.ts"
import { createPreviewTool } from "../../src/tools/preview.ts"
import { rmTreeSync } from "../support/scratch.ts"

const roots: string[] = []

after(() => {
  for (const dir of roots) rmTreeSync(dir)
})

function setup(): { previewDir: string; cwd: string; tool: ReturnType<typeof createPreviewTool> } {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-preview-unsafe-"))
  roots.push(dir)
  const previewDir = path.join(dir, "preview")
  const cwd = path.join(dir, "workspace")
  mkdirSync(cwd, { recursive: true })
  return { previewDir, cwd, tool: createPreviewTool({ previewDir }) }
}

function context(cwd: string): ToolContext {
  return { cwd, allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }
}

function page(previewDir: string, name: string): string {
  return readFileSync(path.join(previewDir, `${name}.html`), "utf8")
}

test("a relative link falls back to text and says why it has no base", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute({ content: "see [点这里](./a.md) for details", name: "rel-link" }, context(cwd))
  assert.equal(result.ok, true)
  assert.deepEqual(result.warnings, [
    'relative link left as text: "./a.md" (a relative path has no base here: the page is fetched from /api/preview, ' +
      "so this path would land in /api/ and never reach its file; give an absolute http(s) URL or a /api/ path)",
  ])
  const html = page(previewDir, "rel-link")
  assert.equal(html.includes("[点这里](./a.md)"), true)
  assert.equal(html.includes("<a href"), false)
})

test("a relative image falls back to text and says why it has no base", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute({ content: "shot: ![图](./shot.png)", name: "rel-image" }, context(cwd))
  assert.equal(result.ok, true)
  assert.deepEqual(result.warnings, [
    'relative image left as text: "./shot.png" (a relative path has no base here: the page is fetched from /api/preview, ' +
      "so this path would land in /api/ and never reach its file; give an absolute http(s) URL or a /api/ path)",
  ])
  const html = page(previewDir, "rel-image")
  assert.equal(html.includes("![图](./shot.png)"), true)
  assert.equal(html.includes("<img"), false)
})

test("a javascript: address falls back to text and says so in the warnings", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute({ content: "[click](javascript:alert(1))", name: "js-url" }, context(cwd))
  assert.equal(result.ok, true)
  assert.equal(result.warnings?.length, 1)
  assert.match(result.warnings?.[0] ?? "", /^unsafe link dropped: "javascript:alert\(1\)" \(/)
  assert.equal(page(previewDir, "js-url").includes("javascript:"), true)
  assert.equal(page(previewDir, "js-url").includes("<a href"), false)
})

test("an absolute address that is malformed falls back to text and says so in the warnings", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute(
    { content: "[a](http://) [b](<http://exa mple.com>)", name: "malformed" },
    context(cwd),
  )
  assert.equal(result.ok, true)
  const warnings = result.warnings ?? []
  assert.equal(warnings.length, 2)
  assert.match(warnings[0] ?? "", /^unsafe link dropped: "http:\/\/" \(it is not a well-formed absolute URL/)
  assert.match(warnings[1] ?? "", /^unsafe link dropped: "http:\/\/exa mple\.com" \(it is not a well-formed absolute URL/)
  assert.equal(page(previewDir, "malformed").includes("<a href"), false)
})

test("an absolute address with a malformed host name falls back to text", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute({ content: '[q](<https://">)', name: "bad-host" }, context(cwd))
  assert.equal(result.ok, true)
  assert.deepEqual(result.warnings, [
    'unsafe link dropped: "https://\\"" (its host name "\\"" cannot exist, so its markdown text is shown instead: write a plain or internationalised host name)',
  ])
  assert.equal(page(previewDir, "bad-host").includes("<a href"), false)
})

test("an international host name is a legal address and stays quiet", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute(
    { content: "[jp](https://例え.jp/) [cn](https://中文域名.cn/) [ru](https://пример.рф/)", name: "idn" },
    context(cwd),
  )
  assert.equal(result.ok, true)
  assert.equal("warnings" in result, false)
  const html = page(previewDir, "idn")
  assert.equal(html.includes('<a href="https://例え.jp/"'), true)
  assert.equal(html.includes('<a href="https://中文域名.cn/"'), true)
  assert.equal(html.includes('<a href="https://пример.рф/"'), true)
})

test("legal links and images produce no warnings at all", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute(
    {
      content:
        "read [the docs](https://example.com/docs) or [the mirror](http://127.0.0.1:8080/x) and ![chart](https://example.com/c.png)",
      name: "clean",
    },
    context(cwd),
  )
  assert.equal(result.ok, true)
  assert.equal("warnings" in result, false)
  const html = page(previewDir, "clean")
  assert.equal(html.includes('<a href="https://example.com/docs"'), true)
  assert.equal(html.includes('<a href="http://127.0.0.1:8080/x"'), true)
  assert.equal(html.includes('<img src="https://example.com/c.png"'), true)
})

test("an html body is written as-is and keeps absolute references quiet", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute(
    {
      content: '<p><img src="data:image/png;base64,AAA" data-src="./x.png"><a href="https://example.com">x</a></p>',
      format: "html",
      name: "raw",
    },
    context(cwd),
  )
  assert.equal(result.ok, true)
  assert.equal("warnings" in result, false)
  assert.equal(page(previewDir, "raw").includes('data-src="./x.png"'), true)
})

test("a relative html reference is reported and the page is still written", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute(
    {
      content: '<img src="./shot.png"><a href="appendix.md">a</a><script src="./app.js"></script>',
      format: "html",
      name: "rels",
    },
    context(cwd),
  )
  assert.equal(result.ok, true)
  assert.deepEqual(result.warnings, [
    'relative html reference "./shot.png" will not resolve: the page stands alone in the preview directory',
    'relative html reference "appendix.md" will not resolve: the page stands alone in the preview directory',
    'relative html reference "./app.js" will not resolve: the page stands alone in the preview directory',
  ])
  assert.equal(existsSync(path.join(previewDir, "rels.html")), true)
})

test("html refs that resolve elsewhere stay quiet", async () => {
  const { cwd, tool } = setup()
  const result = await tool.execute(
    {
      content:
        '<img src="blob:https://x/y"><img src="data:image/gif;base64,R0"><a href="/api/preview?path=a.html">a</a><a href="#top">t</a><a href="//cdn.example.com/x.js">c</a><a href="mailto:someone@例え.jp">m</a><a href="tel:+81-3-1234">p</a><img src="https://例え.jp/logo.png">',
      format: "html",
      name: "quiet-refs",
    },
    context(cwd),
  )
  assert.equal(result.ok, true)
  assert.equal("warnings" in result, false)
})

test("an absolute html reference that cannot load is reported and the page is still written", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute(
    {
      content:
        '<img src="https://"><a href="http://exa mple.com">a</a><script src="https:/app.js"></script><img src=\'https://"\'>',
      format: "html",
      name: "bad-abs",
    },
    context(cwd),
  )
  assert.equal(result.ok, true)
  assert.deepEqual(result.warnings, [
    'absolute html reference "https://" will not load: it is not a well-formed absolute URL, so fix the address or drop the reference',
    'absolute html reference "http://exa mple.com" will not load: it is not a well-formed absolute URL, so fix the address or drop the reference',
    'absolute html reference "https:/app.js" will not load: it does not have the http:// or https:// form, so fix the address or drop the reference',
    'absolute html reference "https://\\"" will not load: no browser can resolve its host name, so fix the address or drop the reference',
  ])
  assert.equal(page(previewDir, "bad-abs").includes('<img src="https://">'), true)
})

test("a dead interface listener keeps ok true but says the open request was not taken", async () => {
  const { previewDir, cwd } = setup()
  const tool = createPreviewTool({
    previewDir,
    onShow: () => {
      throw new Error("no stream")
    },
  })
  const result = await tool.execute({ content: "# quiet", name: "quiet" }, context(cwd))
  assert.equal(result.ok, true)
  assert.match(result.output, /^showing quiet\.html \(\d+ bytes, md\) — /)
  assert.match(result.output, /but the interface did not take the open request$/)
  assert.deepEqual(result.warnings, ["the interface did not take the open request for /quiet.html"])
  assert.equal(existsSync(path.join(previewDir, "quiet.html")), true)
})

test("dropped urls and a dead interface listener are reported together", async () => {
  const { previewDir, cwd } = setup()
  const tool = createPreviewTool({
    previewDir,
    onShow: () => {
      throw new Error("no stream")
    },
  })
  const result = await tool.execute({ content: "[a](./a.md)", name: "both" }, context(cwd))
  assert.equal(result.ok, true)
  assert.equal(result.warnings?.length, 2)
  assert.match(result.warnings?.[0] ?? "", /^relative link left as text: "\.\/a\.md"/)
  assert.match(result.warnings?.[1] ?? "", /^the interface did not take the open request for \/both\.html$/)
})

test("markdown links with backslashes or control characters are refused", async () => {
  const { previewDir, cwd, tool } = setup()
  const first = "/\\evil.com"
  const hostRelative = "//evil.com"
  const second = "\\evil.com"
  const control = "https://example.com/\u0001"
  const result = await tool.execute(
    { content: "[a](/\\evil.com) [b](//evil.com) [c](\\\\evil.com) [d](https://example.com/\u0001)", name: "slash-links" },
    context(cwd),
  )
  assert.equal(result.ok, true)
  assert.deepEqual(result.warnings, [
    `unsafe link dropped: ${JSON.stringify(first)} (it contains a backslash or control character, so its markdown text is shown instead)`,
    `unsafe link dropped: ${JSON.stringify(hostRelative)} (a //host address borrows the panel's own scheme and points at another host, so write the https:// form instead)`,
    `unsafe link dropped: ${JSON.stringify(second)} (it contains a backslash or control character, so its markdown text is shown instead)`,
    `unsafe link dropped: ${JSON.stringify(control)} (it contains a backslash or control character, so its markdown text is shown instead)`,
  ])
  assert.equal(page(previewDir, "slash-links").includes("<a href"), false)
})

test("html references with backslashes or control characters get an explicit warning", async () => {
  const { previewDir, cwd, tool } = setup()
  const refs = ["/\\evil.com", "\\\\evil.com", "https://example.com/\u0001"]
  const result = await tool.execute(
    {
      content: refs.map((ref) => `<img src="${ref}">`).join(""),
      format: "html",
      name: "slash-html",
    },
    context(cwd),
  )
  assert.equal(result.ok, true)
  assert.deepEqual(
    result.warnings,
    refs.map(
      (ref) =>
        `unsafe html reference ${JSON.stringify(ref)} will not load: it contains a backslash or control character, so fix the address or drop the reference`,
    ),
  )
  assert.equal(page(previewDir, "slash-html").includes('<img src="/\\evil.com">'), true)
})

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs"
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
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-preview-rel-"))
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

test("a path on the panel has a base, so the link is rendered instead of being eaten", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute(
    { content: "[打开台账](/api/preview?path=ledger.html)", name: "page-ref" },
    context(cwd),
  )
  assert.equal(result.ok, true)
  assert.equal("warnings" in result, false)
  const html = page(previewDir, "page-ref")
  assert.equal(
    html.includes('<a href="/api/preview?path=ledger.html" target="_blank" rel="noopener noreferrer">打开台账</a>'),
    true,
  )
})

test("an in-page anchor has a base, so the link is rendered instead of being eaten", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute(
    { content: "### 第 3 节\n\n[跳到第 3 节](#第-3-节)", name: "anchor" },
    context(cwd),
  )
  assert.equal(result.ok, true)
  assert.equal("warnings" in result, false)
  const html = page(previewDir, "anchor")
  assert.equal(html.includes('<a href="#第-3-节"'), true)
  assert.equal(html.includes("[跳到第 3 节]"), false)
})

test("a relative file path says it has no base instead of vanishing quietly", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute({ content: "see [报表](./ledger.html)", name: "rel-file" }, context(cwd))
  assert.equal(result.ok, true)
  assert.equal(result.warnings?.length, 1)
  assert.match(
    result.warnings?.[0] ?? "",
    /^relative link left as text: "\.\/ledger\.html" \(a relative path has no base here: .*give an absolute http\(s\) URL or a \/api\/ path\)$/,
  )
  const html = page(previewDir, "rel-file")
  assert.equal(html.includes("[报表](./ledger.html)"), true)
  assert.equal(html.includes("<a href"), false)
})

test("an unquoted html reference is reported instead of passing quietly", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute(
    { content: "<img src=./shot.png><a href=appendix.md>a</a>", format: "html", name: "unquoted" },
    context(cwd),
  )
  assert.equal(result.ok, true)
  assert.deepEqual(result.warnings, [
    'relative html reference "./shot.png" will not resolve: the page stands alone in the preview directory',
    'relative html reference "appendix.md" will not resolve: the page stands alone in the preview directory',
  ])
  assert.equal(page(previewDir, "unquoted").includes("<img src=./shot.png>"), true)
})

test("a srcset candidate is reported too", async () => {
  const { cwd, tool } = setup()
  const result = await tool.execute(
    { content: '<img srcset="./a.png 1x, ./b.png 2x">', format: "html", name: "srcset" },
    context(cwd),
  )
  assert.equal(result.ok, true)
  assert.deepEqual(result.warnings, [
    'relative html reference "./a.png" will not resolve: the page stands alone in the preview directory',
    'relative html reference "./b.png" will not resolve: the page stands alone in the preview directory',
  ])
})

test("raw html inside a markdown body is escaped and no longer warns", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute({ content: '# t\n\n<img src="./shot.png">', name: "md-raw" }, context(cwd))
  assert.equal(result.ok, true)
  assert.equal("warnings" in result, false)
  assert.equal(page(previewDir, "md-raw").includes("&lt;img src=&quot;./shot.png&quot;&gt;"), true)
})

test("a protocol-relative address is refused with its own reason", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute({ content: "[x](//evil.example.com/a)", name: "host-rel" }, context(cwd))
  assert.equal(result.ok, true)
  assert.equal(result.warnings?.length, 1)
  assert.match(
    result.warnings?.[0] ?? "",
    /^unsafe link dropped: "\/\/evil\.example\.com\/a" \(a \/\/host address borrows the panel's own scheme/,
  )
  assert.equal(page(previewDir, "host-rel").includes("<a href"), false)
})

test("an absolute address and its image stay quiet, so the relative handling does not regress them", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute(
    { content: "read [the docs](https://example.com/docs) and ![chart](https://example.com/c.png)", name: "abs" },
    context(cwd),
  )
  assert.equal(result.ok, true)
  assert.equal("warnings" in result, false)
  const html = page(previewDir, "abs")
  assert.equal(html.includes('<a href="https://example.com/docs"'), true)
  assert.equal(html.includes('<img src="https://example.com/c.png"'), true)
})

test("html scanning skips comments, declarations, raw-text bodies, text nodes, attribute values and template placeholders", async () => {
  const { previewDir, cwd, tool } = setup()
  const content = [
    "<!-- <img src=\"./comment.png\"> -->",
    "<!doctype html>",
    "<![CDATA[<img src=\"./cdata.png\">]]>",
    "<script>",
    "const html = '<img src=\"./inside-script.png\">'",
    "const url = `${feed.site}/${selfUrl}/${data.mkUrl(it,i)}`",
    "</script>",
    "<style>.hero{background:url(\"./inside-style.png\")}</style>",
    "<textarea><img src=\"./inside-textarea.png\"></textarea>",
    "<title><img src=\"./inside-title.png\"></title>",
    "<xmp><img src=\"./inside-xmp.png\"></xmp>",
    "<iframe><img src=\"./inside-iframe.png\"></iframe>",
    "<noembed><img src=\"./inside-noembed.png\"></noembed>",
    "<noframes><img src=\"./inside-noframes.png\"></noframes>",
    "<p>text mentions src=\"./in-text.png\" and href=\"./in-text-href.png\"</p>",
    "<div title='<img src=\"./in-attribute-value.png\">'></div>",
    "<img src=\"${feed.site}/a.png\">",
    "<img src=\"{{ asset.url }}\">",
    "<img srcset=\"${small.url} 1x, {{large.url}} 2x\">",
    "<img src=\"./real.png\">",
    "<plaintext><img src=\"./inside-plaintext.png\">",
  ].join("\n")
  const result = await tool.execute({ content, format: "html", name: "scan-skip" }, context(cwd))
  assert.equal(result.ok, true)
  assert.deepEqual(result.warnings, [
    'relative html reference "./real.png" will not resolve: the page stands alone in the preview directory',
  ])
  assert.equal(page(previewDir, "scan-skip").includes('<img src="./real.png">'), true)
})

test("srcset parsing keeps data and comma urls whole while relative candidates still warn", async () => {
  const { cwd, tool } = setup()
  const result = await tool.execute(
    {
      content: [
        '<img srcset="data:image/png;base64,AAAA 1x, https://example.com/a,b.png 2x, ./small.png 3x">',
        '<source srcset="data:image/png;base64,BBBB, ./next.png 2x">',
      ].join(""),
      format: "html",
      name: "srcset-semantics",
    },
    context(cwd),
  )
  assert.equal(result.ok, true)
  assert.deepEqual(result.warnings, [
    'relative html reference "./small.png" will not resolve: the page stands alone in the preview directory',
    'relative html reference "./next.png" will not resolve: the page stands alone in the preview directory',
  ])
})

test("repeated references dedupe and the warning list stops at twenty plus a summary", async () => {
  const { cwd, tool } = setup()
  const repeated = await tool.execute(
    {
      content: '<img src="./dup.png"><img src="./dup.png"><a href="./dup.png">x</a>',
      format: "html",
      name: "dedupe-refs",
    },
    context(cwd),
  )
  assert.equal(repeated.ok, true)
  assert.deepEqual(repeated.warnings, [
    'relative html reference "./dup.png" will not resolve: the page stands alone in the preview directory',
  ])
  const many = Array.from({ length: 25 }, (_, index) => `<img src="./shot-${index}.png">`).join("")
  const capped = await tool.execute({ content: many, format: "html", name: "many-refs" }, context(cwd))
  assert.equal(capped.ok, true)
  const warnings = capped.warnings ?? []
  assert.equal(warnings.length, 21)
  assert.equal(
    warnings[0],
    'relative html reference "./shot-0.png" will not resolve: the page stands alone in the preview directory',
  )
  assert.equal(
    warnings[19],
    'relative html reference "./shot-19.png" will not resolve: the page stands alone in the preview directory',
  )
  assert.equal(warnings[20], "additional reference warnings omitted: 5")
  const twenty = Array.from({ length: 20 }, (_, index) => `<img src="./exact-${index}.png">`).join("")
  const exact = await tool.execute({ content: twenty, format: "html", name: "exact-refs" }, context(cwd))
  assert.equal(exact.warnings?.length, 20)
  assert.equal(exact.warnings?.some((warning) => warning.includes("omitted")), false)
})

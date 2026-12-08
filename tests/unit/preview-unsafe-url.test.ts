import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { ToolContext } from "../../src/engine/types.ts"
import { createPreviewTool } from "../../src/tools/preview.ts"

const roots: string[] = []

after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true })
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

test("a relative link falls back to text and says so in the warnings", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute({ content: "see [点这里](./a.md) for details", name: "rel-link" }, context(cwd))
  assert.equal(result.ok, true)
  assert.deepEqual(result.warnings, [
    'unsafe link dropped: "./a.md" (only http and https are opened, so its markdown text is shown instead)',
  ])
  const html = page(previewDir, "rel-link")
  assert.equal(html.includes("[点这里](./a.md)"), true)
  assert.equal(html.includes("<a href"), false)
})

test("a relative image falls back to text and says so in the warnings", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute({ content: "shot: ![图](./shot.png)", name: "rel-image" }, context(cwd))
  assert.equal(result.ok, true)
  assert.deepEqual(result.warnings, [
    'unsafe image dropped: "./shot.png" (only http and https are opened, so its markdown text is shown instead)',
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
  const { cwd, tool } = setup()
  const result = await tool.execute({ content: '[q](<https://">)', name: "bad-host" }, context(cwd))
  assert.equal(result.ok, true)
  assert.deepEqual(result.warnings, [
    'unsafe link dropped: "https://\\"" (its host name is malformed, so its markdown text is shown instead)',
  ])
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

test("an html body is written as-is and produces no warnings", async () => {
  const { cwd, tool } = setup()
  const result = await tool.execute(
    { content: '<p><a href="./x.md">x</a></p>', format: "html", name: "raw" },
    context(cwd),
  )
  assert.equal(result.ok, true)
  assert.equal("warnings" in result, false)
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
  assert.match(result.warnings?.[0] ?? "", /^unsafe link dropped: "\.\/a\.md"/)
  assert.match(result.warnings?.[1] ?? "", /^the interface did not take the open request for \/both\.html$/)
})

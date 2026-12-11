import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import type { ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { ToolContext } from "../../src/engine/types.ts"
import { isBusTopic } from "../../src/server/event-bus.ts"
import { PREVIEW_DIR, PREVIEW_MAX_BYTES, previewRoot, servePreview } from "../../src/server/preview-routes.ts"
import { PREVIEW_TOOL_DIR, PREVIEW_TOOL_MAX_BYTES, createPreviewTool, pathProblem, previewDirOf } from "../../src/tools/preview.ts"
import { STREAM_TOPICS } from "../../src/web/public/stream.js"
import { rmTreeSync } from "../support/scratch.ts"

const roots: string[] = []

after(() => {
  for (const dir of roots) rmTreeSync(dir)
})

function scratch(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

function context(cwd: string): ToolContext {
  return { cwd, allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }
}

class FakeResponse {
  status = 0
  headers: Record<string, string> = {}
  body = ""

  get writableEnded(): boolean {
    return this.status !== 0
  }

  writeHead(status: number, headers?: Record<string, string | number>): this {
    this.status = status
    for (const [name, value] of Object.entries(headers ?? {})) this.headers[name.toLowerCase()] = String(value)
    return this
  }

  setHeader(name: string, value: string | number): void {
    this.headers[name.toLowerCase()] = String(value)
  }

  end(body?: string | Buffer): void {
    if (body !== undefined) this.body = String(body)
  }
}

function setup(prefix = "ctrl-preview-tool-"): { dir: string; previewDir: string; cwd: string; tool: ReturnType<typeof createPreviewTool> } {
  const dir = scratch(prefix)
  const previewDir = path.join(dir, "preview")
  const cwd = path.join(dir, "workspace")
  mkdirSync(cwd, { recursive: true })
  return { dir, previewDir, cwd, tool: createPreviewTool({ previewDir }) }
}

test("markdown lands in the preview dir as html and the result is a receipt only", async () => {
  const { previewDir, cwd, tool } = setup()
  const marker = "REPORT-BODY-MARKER-7f3c"
  const result = await tool.execute(
    { content: `# Weekly report\n\n${marker} with **bold** text`, name: "weekly" },
    context(cwd),
  )
  assert.equal(result.ok, true)
  assert.match(result.output, /^showing weekly\.html \(\d+ bytes, md\) — \/api\/preview\?path=weekly\.html$/)
  assert.equal(result.output.includes(marker), false)
  assert.equal(result.output.includes("<h1>"), false)
  const page = readFileSync(path.join(previewDir, "weekly.html"), "utf8")
  assert.match(page, /<h1>Weekly report<\/h1>/)
  assert.match(page, new RegExp(`${marker} with <strong>bold</strong> text`))
  assert.equal(Buffer.byteLength(page), Number(/\((\d+) bytes/.exec(result.output)?.[1]))
})

test("html is written through unchanged", async () => {
  const { previewDir, cwd, tool } = setup()
  const page = "<!doctype html><html><body><h1>Mock</h1></body></html>"
  const result = await tool.execute({ content: page, format: "html", name: "mock.html" }, context(cwd))
  assert.equal(result.ok, true)
  assert.match(result.output, /showing mock\.html \(\d+ bytes, html\)/)
  assert.equal(readFileSync(path.join(previewDir, "mock.html"), "utf8"), page)
})

test("a workspace file is read and rendered without coming back in the result", async () => {
  const { previewDir, cwd, tool } = setup()
  const marker = "FILE-BODY-MARKER-1b8e"
  writeFileSync(path.join(cwd, "notes.md"), `## Notes\n\n${marker}\n`)
  const result = await tool.execute({ file: "notes.md", name: "notes" }, context(cwd))
  assert.equal(result.ok, true)
  assert.equal(result.output.includes(marker), false)
  const page = readFileSync(path.join(previewDir, "notes.html"), "utf8")
  assert.match(page, new RegExp(`<h2>Notes</h2>`))
  assert.match(page, new RegExp(marker))
})

test("an html file is copied into the preview dir", async () => {
  const { previewDir, cwd, tool } = setup()
  writeFileSync(path.join(cwd, "chart.htm"), "<html><body>chart</body></html>")
  const result = await tool.execute({ file: "chart.htm", name: "chart" }, context(cwd))
  assert.equal(result.ok, true)
  assert.match(result.output, /showing chart\.html \(\d+ bytes, html\)/)
  assert.equal(readFileSync(path.join(previewDir, "chart.html"), "utf8"), "<html><body>chart</body></html>")
})

test("the written page is what /api/preview serves", async () => {
  const { dir, previewDir, cwd, tool } = setup()
  const result = await tool.execute({ content: "# Served\n\nbody", name: "served" }, context(cwd))
  assert.equal(result.ok, true)
  const response = new FakeResponse()
  await servePreview(response as unknown as ServerResponse, {
    root: previewDir,
    requested: "served.html",
    method: "GET",
  })
  assert.equal(response.status, 200)
  assert.equal(response.headers["content-type"], "text/html; charset=utf-8")
  assert.match(response.body, /<h1>Served<\/h1>/)
  assert.equal(previewRoot({ root: dir }), previewDir)
})

test("raw html inside markdown is escaped", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute(
    { content: "# Safe\n\n<script>alert(1)</script>\n\n[bad](javascript:alert(1))", name: "safe" },
    context(cwd),
  )
  assert.equal(result.ok, true)
  const page = readFileSync(path.join(previewDir, "safe.html"), "utf8")
  assert.equal(page.includes("<script>"), false)
  assert.match(page, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.equal(page.includes("href=\"javascript:"), false)
})

test("the default name is a timestamped html file in the preview dir", async () => {
  const { previewDir, cwd } = setup()
  const tool = createPreviewTool({ previewDir, now: () => new Date("2026-12-08T10:44:20.123Z") })
  const result = await tool.execute({ content: "# one" }, context(cwd))
  assert.equal(result.ok, true)
  assert.match(result.output, /showing preview-20261208-104420-123\.html \(/)
  assert.equal(existsSync(path.join(previewDir, "preview-20261208-104420-123.html")), true)
})

test("refusals name the rule and write nothing", async () => {
  const { previewDir, cwd, tool } = setup()
  writeFileSync(path.join(cwd, "notes.txt"), "plain")
  writeFileSync(path.join(cwd, "big.md"), "a".repeat(PREVIEW_MAX_BYTES + 1))
  writeFileSync(path.join(cwd, "empty.md"), "")
  const outside = path.join(path.dirname(cwd), "outside.md")
  writeFileSync(outside, "outside body")
  symlinkSync(outside, path.join(cwd, "link.md"))
  const refusals: Array<[string, Record<string, unknown>, RegExp]> = [
    ["exactly one source", { content: "# a", file: "notes.md" }, /exactly one of content or file/],
    ["a source at all", {}, /exactly one of content or file/],
    ["a known format", { content: "# a", format: "pdf" }, /is not one of md, html/],
    ["a known file type", { file: "notes.txt" }, /cannot tell how to render/],
    [
      "a body",
      { content: "   \n\n " },
      /content is empty: pass the markdown or html to show, or pass file to preview a workspace file/,
    ],
    [
      "an empty file",
      { file: "empty.md" },
      /the file "empty\.md" is empty: write the text into it, or pass content instead/,
    ],
    [
      "an in-limit body",
      { content: "a".repeat(PREVIEW_MAX_BYTES + 1) },
      /content is \d+ bytes, over the \d+ byte preview limit: split it into a few smaller previews/,
    ],
    [
      "an in-limit file",
      { file: "big.md" },
      /the file "big\.md" is \d+ bytes, over the \d+ byte preview limit: preview one section at a time/,
    ],
    [
      "an in-limit page",
      { content: "a".repeat(PREVIEW_MAX_BYTES - 500) },
      /the rendered page is \d+ bytes, over the \d+ byte preview limit: shorten the body/,
    ],
    ["a workspace path", { file: "../outside.md" }, /must stay inside the workspace: a \.\. segment resolves to .*outside\.md, so give the path relative to/],
    ["a symlinked path", { file: "link.md" }, /must stay inside the workspace: it resolves to .*outside\.md, outside .*workspace/],
    ["a relative path", { file: outside }, /path inside the workspace, not ".*outside\.md": pass it relative to/],
    ["an existing file", { file: "missing.md" }, /no such file/],
    ["a file name", { content: "# a", name: "../escape" }, /must be one file name/],
    ["a flat file name", { content: "# a", name: "deep/page" }, /must be one file name/],
    ["a dot-free stem", { content: "# a", name: "..." }, /must be one file name/],
  ]
  for (const [label, args, expected] of refusals) {
    const result = await tool.execute(args, context(cwd))
    assert.equal(result.ok, false, `should refuse: ${label}`)
    assert.match(result.output, expected, `should refuse: ${label}`)
    assert.equal(result.output.includes("a".repeat(64)), false, `should not echo: ${label}`)
  }
  assert.equal(existsSync(previewDir), false)
})

test("the interface is told to open the page, and a dead listener still leaves the file", async () => {
  const { previewDir, cwd } = setup()
  const seen: string[] = []
  const tool = createPreviewTool({
    previewDir,
    onShow: (file) => {
      seen.push(file)
    },
  })
  const result = await tool.execute({ content: "# shown", name: "shown" }, context(cwd))
  assert.equal(result.ok, true)
  assert.deepEqual(seen, ["/shown.html"])
  const broken = createPreviewTool({
    previewDir,
    onShow: () => {
      throw new Error("no stream")
    },
  })
  const quiet = await broken.execute({ content: "# quiet", name: "quiet" }, context(cwd))
  assert.equal(quiet.ok, true)
  assert.match(quiet.output, /^showing quiet\.html \(\d+ bytes, md\)/)
  assert.equal(existsSync(path.join(previewDir, "quiet.html")), true)
})

test("a symlink loop is named as a loop instead of pretending the file is missing", async () => {
  const { cwd, tool } = setup()
  symlinkSync("loop.md", path.join(cwd, "loop.md"))
  const result = await tool.execute({ file: "loop.md" }, context(cwd))
  assert.equal(result.ok, false)
  assert.match(result.output, /"loop\.md" loops through symbolic links/)
  assert.doesNotMatch(result.output, /no such file/)
})

test("a file used as a directory segment is named as such instead of missing", async () => {
  const { cwd, tool } = setup()
  writeFileSync(path.join(cwd, "notes.md"), "# notes")
  const result = await tool.execute({ file: "notes.md/inner.md" }, context(cwd))
  assert.equal(result.ok, false)
  assert.match(result.output, /"notes\.md\/inner\.md" runs through a path segment that is a file, not a directory/)
  assert.doesNotMatch(result.output, /no such file/)
})

test("a permission denial says so instead of reporting a missing file", () => {
  const denied = Object.assign(new Error("EACCES: permission denied, realpath 'secret.md'"), { code: "EACCES" })
  assert.match(pathProblem("secret.md", denied), /^permission denied: "secret\.md" exists but this process may not read it/)
  assert.doesNotMatch(pathProblem("secret.md", denied), /no such file/)
  const missing = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })
  assert.equal(pathProblem("secret.md", missing), "no such file: secret.md")
  const other = Object.assign(new Error("ENOMEM: not enough memory"), { code: "ENOMEM" })
  assert.equal(pathProblem("secret.md", other), "could not resolve \"secret.md\": ENOMEM: not enough memory")
})

test("the tool keeps the server's preview limits", () => {
  assert.equal(PREVIEW_TOOL_MAX_BYTES, PREVIEW_MAX_BYTES)
  assert.equal(PREVIEW_TOOL_DIR, PREVIEW_DIR)
})

test("the default preview dir is the directory the server serves", () => {
  const root = path.join(tmpdir(), "ctrl-root")
  assert.equal(previewDirOf(path.join(root, "agents", "main")), previewRoot({ root }))
})

test("the preview channel is a topic both sides of the stream know", () => {
  assert.equal(isBusTopic("preview.show"), true)
  assert.equal(STREAM_TOPICS.includes("preview.show"), true)
})

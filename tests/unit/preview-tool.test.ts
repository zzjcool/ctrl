import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import type { ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { ToolContext } from "../../src/engine/types.ts"
import { isBusTopic } from "../../src/server/event-bus.ts"
import { PREVIEW_DIR, PREVIEW_MAX_BYTES, previewRoot, servePreview } from "../../src/server/preview-routes.ts"
import {
  PREVIEW_TOOL_DIR,
  PREVIEW_TOOL_MAX_BYTES,
  PREVIEW_TOOL_MAX_BYTES_HARD,
  PREVIEW_TOOL_NAME_MAX_CHARS,
  PREVIEW_TOOL_NAME_MAX_HARD,
  createPreviewTool,
  pathProblem,
  previewDirOf,
} from "../../src/tools/preview.ts"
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
  assert.match(page, /<h1 id="weekly-report">Weekly report<\/h1>/)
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
  assert.match(page, new RegExp(`<h2 id="notes">Notes</h2>`))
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
  assert.match(response.body, /<h1 id="served">Served<\/h1>/)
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
  const bytesOver = PREVIEW_TOOL_MAX_BYTES_HARD + 1
  writeFileSync(path.join(cwd, "notes.txt"), "plain")
  writeFileSync(path.join(cwd, "big.md"), "a".repeat(bytesOver))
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
      "an over-hard body",
      { content: "a".repeat(bytesOver) },
      new RegExp(
        `content 当前 ${bytesOver} 字节，超过上限（提示上限 ${PREVIEW_TOOL_MAX_BYTES} 字节，实际可接受至 ${PREVIEW_TOOL_MAX_BYTES_HARD} 字节；超出 1 字节）（has ${bytesOver} bytes, hint max ${PREVIEW_TOOL_MAX_BYTES}, hard max ${PREVIEW_TOOL_MAX_BYTES_HARD}）；split it into a few smaller previews`,
      ),
    ],
    [
      "an over-hard file",
      { file: "big.md" },
      new RegExp(
        `the file "big\\.md" 当前 ${bytesOver} 字节，超过上限（提示上限 ${PREVIEW_TOOL_MAX_BYTES} 字节，实际可接受至 ${PREVIEW_TOOL_MAX_BYTES_HARD} 字节；超出 1 字节）（has ${bytesOver} bytes, hint max ${PREVIEW_TOOL_MAX_BYTES}, hard max ${PREVIEW_TOOL_MAX_BYTES_HARD}）；preview one section at a time`,
      ),
    ],
    [
      "an over-hard page",
      { content: "a".repeat(PREVIEW_TOOL_MAX_BYTES_HARD - 500) },
      new RegExp(
        `the rendered page 当前 \\d+ 字节，超过上限（提示上限 ${PREVIEW_TOOL_MAX_BYTES} 字节，实际可接受至 ${PREVIEW_TOOL_MAX_BYTES_HARD} 字节；超出 \\d+ 字节）（has \\d+ bytes, hint max ${PREVIEW_TOOL_MAX_BYTES}, hard max ${PREVIEW_TOOL_MAX_BYTES_HARD}）；shorten the body, or split it into a few smaller previews`,
      ),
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

test("preview accepts nominal+1 through hard bytes and refuses hard+1", async () => {
  const { cwd, tool } = setup()
  const nominalPlusBytes = PREVIEW_TOOL_MAX_BYTES + 1
  const bytesNominalPlus = await tool.execute(
    { content: "a".repeat(nominalPlusBytes), format: "html", name: "bytes-nominal-plus" },
    context(cwd),
  )
  assert.equal(bytesNominalPlus.ok, true, bytesNominalPlus.output)
  const bytesAtHard = await tool.execute(
    { content: "b".repeat(PREVIEW_TOOL_MAX_BYTES_HARD), format: "html", name: "bytes-hard" },
    context(cwd),
  )
  assert.equal(bytesAtHard.ok, true, bytesAtHard.output)
  const overBytes = PREVIEW_TOOL_MAX_BYTES_HARD + 1
  const bytesOver = await tool.execute(
    { content: "c".repeat(overBytes), format: "html", name: "bytes-over" },
    context(cwd),
  )
  assert.equal(bytesOver.ok, false, bytesOver.output)
  assert.ok(
    bytesOver.output.includes(
      `content 当前 ${overBytes} 字节，超过上限（提示上限 ${PREVIEW_TOOL_MAX_BYTES} 字节，实际可接受至 ${PREVIEW_TOOL_MAX_BYTES_HARD} 字节；超出 1 字节）`,
    ),
    bytesOver.output,
  )
  assert.ok(
    bytesOver.output.includes(
      `has ${overBytes} bytes, hint max ${PREVIEW_TOOL_MAX_BYTES}, hard max ${PREVIEW_TOOL_MAX_BYTES_HARD}`,
    ),
    bytesOver.output,
  )
  assert.ok(bytesOver.output.includes("split it into a few smaller previews"), bytesOver.output)

  writeFileSync(path.join(cwd, "hard.html"), "f".repeat(PREVIEW_TOOL_MAX_BYTES_HARD))
  const fileAtHard = await tool.execute({ file: "hard.html", name: "file-hard" }, context(cwd))
  assert.equal(fileAtHard.ok, true, fileAtHard.output)
  writeFileSync(path.join(cwd, "over.html"), "g".repeat(overBytes))
  const fileOver = await tool.execute({ file: "over.html", name: "file-over" }, context(cwd))
  assert.equal(fileOver.ok, false, fileOver.output)
  assert.ok(
    fileOver.output.includes(
      `the file "over.html" 当前 ${overBytes} 字节，超过上限（提示上限 ${PREVIEW_TOOL_MAX_BYTES} 字节，实际可接受至 ${PREVIEW_TOOL_MAX_BYTES_HARD} 字节；超出 1 字节）`,
    ),
    fileOver.output,
  )
  assert.ok(
    fileOver.output.includes(
      `has ${overBytes} bytes, hint max ${PREVIEW_TOOL_MAX_BYTES}, hard max ${PREVIEW_TOOL_MAX_BYTES_HARD}`,
    ),
    fileOver.output,
  )
  assert.ok(fileOver.output.includes("preview one section at a time"), fileOver.output)
})

test("preview accepts nominal+1 through hard names and refuses hard+1", async () => {
  const { cwd, tool } = setup()
  const nameNominalPlus = "n".repeat(PREVIEW_TOOL_NAME_MAX_CHARS + 1)
  const acceptedNameBuffer = await tool.execute({ content: "# ok", name: nameNominalPlus }, context(cwd))
  assert.equal(acceptedNameBuffer.ok, true, acceptedNameBuffer.output)
  const nameAtHard = "m".repeat(PREVIEW_TOOL_NAME_MAX_HARD)
  const acceptedNameHard = await tool.execute({ content: "# ok", name: nameAtHard }, context(cwd))
  assert.equal(acceptedNameHard.ok, true, acceptedNameHard.output)
  const overName = "x".repeat(PREVIEW_TOOL_NAME_MAX_HARD + 1)
  const nameOver = await tool.execute({ content: "# ok", name: overName }, context(cwd))
  assert.equal(nameOver.ok, false, nameOver.output)
  assert.ok(
    nameOver.output.includes(
      `name ${JSON.stringify(overName)} 当前 ${overName.length} 字，超过上限（提示上限 ${PREVIEW_TOOL_NAME_MAX_CHARS} 字，实际可接受至 ${PREVIEW_TOOL_NAME_MAX_HARD} 字；超出 1 字）`,
    ),
    nameOver.output,
  )
  assert.ok(
    nameOver.output.includes(
      `has ${overName.length} characters, hint max ${PREVIEW_TOOL_NAME_MAX_CHARS}, hard max ${PREVIEW_TOOL_NAME_MAX_HARD}`,
    ),
    nameOver.output,
  )
  assert.ok(
    nameOver.output.includes(
      `请缩短 name 到 ≤${PREVIEW_TOOL_NAME_MAX_CHARS} 字符（容错上限 ${PREVIEW_TOOL_NAME_MAX_HARD} 字符`,
    ),
    nameOver.output,
  )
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
  assert.equal(PREVIEW_TOOL_MAX_BYTES, 1024 * 1024)
  assert.equal(PREVIEW_TOOL_MAX_BYTES_HARD, 1_310_720)
  assert.equal(PREVIEW_MAX_BYTES, PREVIEW_TOOL_MAX_BYTES_HARD)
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

test("markdown headings get unique slug ids that keep Chinese so in-page anchors land", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute(
    {
      content: [
        "### 第 3 节",
        "",
        "[跳到第 3 节](#第-3-节)",
        "",
        "## Repeat Me",
        "",
        "## Repeat Me",
        "",
        "## Repeat Me",
        "",
        "## Hello *World*!",
      ].join("\n"),
      name: "heading-ids",
    },
    context(cwd),
  )
  assert.equal(result.ok, true)
  const page = readFileSync(path.join(previewDir, "heading-ids.html"), "utf8")
  assert.match(page, /<h3 id="第-3-节">第 3 节<\/h3>/)
  assert.match(page, /<a href="#第-3-节" target="_blank" rel="noopener noreferrer">跳到第 3 节<\/a>/)
  assert.match(page, /<h2 id="repeat-me">Repeat Me<\/h2>/)
  assert.match(page, /<h2 id="repeat-me-1">Repeat Me<\/h2>/)
  assert.match(page, /<h2 id="repeat-me-2">Repeat Me<\/h2>/)
  assert.match(page, /<h2 id="hello-world">Hello <em>World<\/em>!<\/h2>/)
})

test("the markdown stylesheet follows ctrl theme variables with standalone fallbacks", async () => {
  const { previewDir, cwd, tool } = setup()
  const result = await tool.execute({ content: "# Theme\n\n> q\n\n`c`\n\n---", name: "theme" }, context(cwd))
  assert.equal(result.ok, true)
  const html = readFileSync(path.join(previewDir, "theme.html"), "utf8")
  for (const rule of [
    "body{margin:0;padding:24px;background:var(--ctrl-panel-2, #fff);color:var(--ctrl-fg, #1f2328);",
    "a{color:var(--ctrl-accent, #0969da)}",
    "code{font:13px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--ctrl-code-bg, #f6f8fa);",
    "pre{background:var(--ctrl-code-bg, #f6f8fa);",
    "h1{font-size:1.8em;border-bottom:1px solid var(--ctrl-line, #d8dee4);",
    "h2{font-size:1.4em;border-bottom:1px solid var(--ctrl-line, #d8dee4);",
    "hr{border:0;border-top:1px solid var(--ctrl-line, #d8dee4);",
    "blockquote{margin-left:0;padding:0 1em;border-left:3px solid var(--ctrl-line-strong, #d0d7de);color:var(--ctrl-fg-muted, #57606a)}",
    "th,td{border:1px solid var(--ctrl-line-strong, #d0d7de);",
    "@media (prefers-color-scheme:dark){body{background:var(--ctrl-panel-2, #0d1117);color:var(--ctrl-fg, #e6edf3)}",
    "a{color:var(--ctrl-accent, #4493f8)}",
    "code,pre{background:var(--ctrl-code-bg, #161b22)}",
    "h1,h2{border-color:var(--ctrl-line, #30363d)}",
    "hr{border-color:var(--ctrl-line, #30363d)}",
    "th,td,blockquote{border-color:var(--ctrl-line-strong, #30363d)}",
    "blockquote{color:var(--ctrl-fg-muted, #9198a1)}",
  ]) {
    assert.equal(html.includes(rule), true, `missing theme rule: ${rule}`)
  }
})

test("a preview directory blocked by a regular file is refused instead of throwing", async () => {
  const { dir, cwd } = setup()
  const blocked = path.join(dir, "preview-is-a-file")
  writeFileSync(blocked, "not a directory")
  const tool = createPreviewTool({ previewDir: blocked })
  const result = await tool.execute({ content: "# blocked", name: "blocked" }, context(cwd))
  assert.equal(result.ok, false)
  assert.match(result.output, /^preview refused: could not prepare the preview directory /)
})

test("a write failure in the preview directory is refused instead of throwing", async () => {
  const { previewDir, cwd, tool } = setup()
  mkdirSync(previewDir, { recursive: true })
  mkdirSync(path.join(previewDir, "taken.html"))
  const result = await tool.execute({ content: "# taken", name: "taken" }, context(cwd))
  assert.equal(result.ok, false)
  assert.match(result.output, /^preview refused: could not write "taken\.html" into /)
})

test("a read failure after the file check comes back as a path problem instead of throwing", async (t) => {
  if (process.platform !== "linux" || !existsSync("/proc/self/mem")) return t.skip("needs /proc/self/mem")
  const { previewDir } = setup()
  const tool = createPreviewTool({ previewDir })
  const result = await tool.execute({ file: "mem", format: "md", name: "mem" }, context("/proc/self"))
  assert.equal(result.ok, false)
  assert.match(result.output, /^preview refused: could not resolve "mem": /)
  assert.doesNotMatch(result.output, /no such file/)
})

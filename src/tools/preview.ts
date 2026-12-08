import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { Marked } from "../web/public/vendor/marked/marked.esm.js"
import type { JsonSchema, ToolResult, ToolSpec } from "../engine/types.ts"
import { TOOL_SUMMARY } from "./summary.ts"

export const PREVIEW_TOOL_NAME = "preview"

export const PREVIEW_TOOL_DIR = "preview"

export const PREVIEW_TOOL_MAX_BYTES = 1024 * 1024

export const PREVIEW_TOOL_FORMATS = ["md", "html"] as const

export type PreviewToolFormat = (typeof PREVIEW_TOOL_FORMATS)[number]

type PreviewToken = {
  tokens?: unknown[]
  raw?: string
  href?: string
  text?: string
  block?: boolean
}

type PreviewRendererHost = {
  parser: {
    parse(tokens: unknown[]): string
    parseInline(tokens: unknown[]): string
  }
}

const NAME_SUFFIX = /\.(?:html?|md|markdown)$/i

const NAME_BODY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/

const markdownParser = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    html(this: PreviewRendererHost, token: PreviewToken): string {
      const text = escapeHtml(String(token.text ?? ""))
      if (token.block !== true) return text
      return `<p>${text.replace(/\n+$/, "").split("\n").join("<br>")}</p>`
    },
    link(this: PreviewRendererHost, token: PreviewToken): string {
      const href = String(token.href ?? "")
      if (!isSafeUrl(href)) return escapeHtml(String(token.raw ?? ""))
      const label = this.parser.parseInline(token.tokens ?? [])
      return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`
    },
    image(this: PreviewRendererHost, token: PreviewToken): string {
      const src = String(token.href ?? "")
      if (!isSafeUrl(src)) return escapeHtml(String(token.raw ?? ""))
      return `<img src="${escapeHtml(src)}" alt="${escapeHtml(String(token.text ?? ""))}">`
    },
  },
})

const MARKDOWN_STYLE = [
  ":root{color-scheme:light dark}",
  "body{margin:0;padding:24px;background:#ffffff;color:#1f2328;font:15px/1.7 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif}",
  "main{max-width:860px;margin:0 auto}",
  "h1,h2,h3,h4{line-height:1.3;margin:1.4em 0 .6em}",
  "h1{font-size:1.8em;border-bottom:1px solid #d8dee4;padding-bottom:.3em}",
  "h2{font-size:1.4em;border-bottom:1px solid #d8dee4;padding-bottom:.3em}",
  "p,ul,ol,blockquote,pre,table{margin:0 0 1em}",
  "a{color:#0969da}",
  "code{font:13px ui-monospace,SFMono-Regular,Menlo,monospace;background:#f6f8fa;border-radius:4px;padding:.15em .35em}",
  "pre{background:#f6f8fa;border-radius:6px;padding:12px 14px;overflow:auto}",
  "pre code{background:none;padding:0}",
  "blockquote{margin-left:0;padding:0 1em;border-left:3px solid #d0d7de;color:#57606a}",
  "table{border-collapse:collapse;width:100%}",
  "th,td{border:1px solid #d0d7de;padding:6px 10px;text-align:left}",
  "img{max-width:100%}",
  "hr{border:0;border-top:1px solid #d8dee4;margin:1.6em 0}",
  "@media (prefers-color-scheme:dark){body{background:#0d1117;color:#e6edf3}a{color:#4493f8}code,pre{background:#161b22}h1,h2{border-color:#30363d}th,td{border-color:#30363d}blockquote{border-color:#30363d;color:#9198a1}}",
].join("")

const PREVIEW_PARAMETERS = {
  type: "object",
  properties: {
    content: {
      type: "string",
      description:
        "The body to show. Markdown by default, or HTML when format is html. Give this or file, never both.",
    },
    file: {
      type: "string",
      description:
        "Path to an existing .md or .html file inside the workspace. Give this or content, never both.",
    },
    format: {
      type: "string",
      enum: [...PREVIEW_TOOL_FORMATS],
      description: "How to read the body: md (rendered) or html (written as-is). Defaults to the file extension, or md.",
    },
    name: {
      type: "string",
      description:
        "Output file name without directories, e.g. report.html. Defaults to a timestamped name. Anything outside .html is replaced.",
    },
  },
  required: [],
  additionalProperties: false,
} satisfies JsonSchema

export interface PreviewToolOptions {
  previewDir: string
  now?: () => Date
  onShow?: (file: string) => void
}

export function previewDirOf(agentHome: string): string {
  return path.resolve(agentHome, "..", "..", PREVIEW_TOOL_DIR)
}

function isSafeUrl(url: string): boolean {
  const candidate = url.toLowerCase()
  return candidate.startsWith("http://") || candidate.startsWith("https://")
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

function previewInside(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}

function stampOf(now: Date): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, "0")
  return [
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`,
    `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`,
    pad(now.getUTCMilliseconds(), 3),
  ].join("-")
}

function formatOf(raw: string): PreviewToolFormat | null {
  const value = raw.trim().toLowerCase()
  if (value === "md" || value === "markdown") return "md"
  if (value === "html" || value === "htm") return "html"
  return null
}

function formatOfFile(raw: string): PreviewToolFormat | null {
  const ext = path.extname(raw.trim()).toLowerCase()
  if (ext === ".md" || ext === ".markdown") return "md"
  if (ext === ".html" || ext === ".htm") return "html"
  return null
}

function baseNameOf(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === "") return null
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) return null
  const body = trimmed.replace(NAME_SUFFIX, "")
  return NAME_BODY.test(body) ? body : null
}

function markdownPage(title: string, body: string): string {
  return [
    "<!doctype html>",
    '<html lang="zh-CN">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${MARKDOWN_STYLE}</style>`,
    "</head>",
    "<body>",
    `<main>${body}</main>`,
    "</body>",
    "</html>",
    "",
  ].join("\n")
}

async function readWorkspaceFile(cwd: string, raw: string): Promise<{ text: string } | { error: string }> {
  if (raw === "" || path.isAbsolute(raw) || raw.startsWith("~")) {
    return { error: `file must be a path inside the workspace, not ${JSON.stringify(raw)}` }
  }
  if (raw.split(/[\\/]/).includes("..")) {
    return { error: `file must stay inside the workspace, not ${JSON.stringify(raw)}` }
  }
  let rootReal: string
  let targetReal: string
  try {
    rootReal = await realpath(cwd)
    targetReal = await realpath(path.resolve(cwd, raw))
  } catch {
    return { error: `no such file: ${raw}` }
  }
  if (!previewInside(rootReal, targetReal)) {
    return { error: `file must stay inside the workspace, not ${JSON.stringify(raw)}` }
  }
  const info = await stat(targetReal).catch(() => null)
  if (info === null || !info.isFile()) return { error: `not a file: ${raw}` }
  if (info.size > PREVIEW_TOOL_MAX_BYTES) {
    return { error: `the file is larger than the ${PREVIEW_TOOL_MAX_BYTES} byte preview limit` }
  }
  return { text: await readFile(targetReal, "utf8") }
}

function refused(reason: string): ToolResult {
  return { ok: false, output: `preview refused: ${reason}` }
}

export function createPreviewTool(opts: PreviewToolOptions): ToolSpec {
  return {
    name: PREVIEW_TOOL_NAME,
    summary: TOOL_SUMMARY.preview,
    truncateMode: "head-tail",
    description:
      "Show something to the user's interface, not to yourself. Write a rendered page into the shared preview directory, " +
      "tell the interface to open it in the preview panel, and return only a short receipt: the file, its size and the " +
      "URL the panel fetches it from. Accepts markdown (rendered with the same parser the chat uses) and HTML (written " +
      "as-is), either inline or from a workspace file. The page body never comes back in the result, so call it when the " +
      "user should see a report, a table, a chart or a mock page rather than read it in the chat.",
    parameters: PREVIEW_PARAMETERS,
    async execute(args, ctx): Promise<ToolResult> {
      const content = typeof args.content === "string" ? args.content : undefined
      const file = typeof args.file === "string" ? args.file.trim() : undefined
      if ((content === undefined) === (file === undefined)) {
        return refused("give exactly one of content or file")
      }
      const explicitFormat = typeof args.format === "string" && args.format.trim() !== "" ? args.format : undefined
      const askedFormat = explicitFormat === undefined ? null : formatOf(explicitFormat)
      if (explicitFormat !== undefined && askedFormat === null) {
        return refused(`format ${JSON.stringify(explicitFormat)} is not one of md, html`)
      }
      let text: string
      let format: PreviewToolFormat
      if (content !== undefined) {
        format = askedFormat ?? "md"
        text = content
      } else {
        const fromFile = formatOfFile(file ?? "")
        if (askedFormat === null && fromFile === null) {
          return refused(`cannot tell how to render ${JSON.stringify(file)}; pass format md or html`)
        }
        format = askedFormat ?? fromFile ?? "md"
        const read = await readWorkspaceFile(ctx.cwd, file ?? "")
        if ("error" in read) return refused(read.error)
        text = read.text
      }
      if (text.trim() === "") return refused("the body is empty")
      if (Buffer.byteLength(text) > PREVIEW_TOOL_MAX_BYTES) {
        return refused(`the body is larger than the ${PREVIEW_TOOL_MAX_BYTES} byte preview limit`)
      }
      const requestedName = typeof args.name === "string" && args.name.trim() !== "" ? args.name : undefined
      let baseName: string
      if (requestedName !== undefined) {
        const checked = baseNameOf(requestedName)
        if (checked === null) {
          return refused(
            `name ${JSON.stringify(requestedName)} must be one file name with no directory, dots-only or empty stem`,
          )
        }
        baseName = checked
      } else {
        baseName = `preview-${stampOf((opts.now ?? (() => new Date()))())}`
      }
      const name = `${baseName}.html`
      const body = format === "md" ? markdownPage(baseName, String(markdownParser.parse(text)).trim()) : text
      const bytes = Buffer.byteLength(body)
      if (bytes > PREVIEW_TOOL_MAX_BYTES) {
        return refused(`the rendered page is ${bytes} bytes, over the ${PREVIEW_TOOL_MAX_BYTES} byte preview limit`)
      }
      await mkdir(opts.previewDir, { recursive: true })
      await writeFile(path.join(opts.previewDir, name), body)
      const output = `showing ${name} (${bytes} bytes, ${format}) — /api/preview?path=${encodeURIComponent(name)}`
      if (opts.onShow !== undefined) {
        try {
          opts.onShow(`/${name}`)
        } catch {
          return { ok: true, output }
        }
      }
      return { ok: true, output }
    },
  }
}

import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { Marked } from "../web/public/vendor/marked/marked.esm.js"
import type { JsonSchema, ToolResult, ToolSpec } from "../engine/types.ts"
import { errorMessage, isRecord } from "../shared/strings.ts"
import { containedStrict } from "../util/path.ts"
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

type DroppedUrl = {
  kind: "link" | "image"
  url: string
  code: UrlRefusalCode
  reason: string
}

const NAME_SUFFIX = /\.(?:html?|md|markdown)$/i

const NAME_BODY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/

const SAFE_URL_PREFIXES = ["http://", "https://"] as const

const HOST_SHAPE = /^(?:[A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])$/

const HTML_REF = /(?:^|\s)(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi

const HTML_SRCSET_REF = /(?:^|\s)srcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi

const ABSOLUTE_REF = /^(?:[a-z][a-z0-9+.-]*:|\/|#|\?)/i

const QUIET_REF = /^(?:data|blob|mailto|tel):/i

const HTTP_REF = /^https?:/i

const SCHEME_SHAPE = /^[a-z][a-z0-9+.-]*:/i

const PAGE_REF = /^(?:#|\/(?!\/))/i

const HOST_RELATIVE_REF = /^\/\//

const SCHEME_REASON = "only http and https are opened, so its markdown text is shown instead"

const RELATIVE_REASON =
  "a relative path has no base here: the page is fetched from /api/preview, so this path would land in /api/ " +
  "and never reach its file; give an absolute http(s) URL or a /api/ path"

const HOST_RELATIVE_REASON =
  "a //host address borrows the panel's own scheme and points at another host, so write the https:// form instead"

type UrlRefusalCode = "scheme" | "relative" | "syntax" | "host"

type UrlRefusal = { code: UrlRefusalCode; reason: string }

function checkUrl(url: string): { href: string } | UrlRefusal {
  const candidate = url.trim()
  const lower = candidate.toLowerCase()
  if (PAGE_REF.test(candidate)) return { href: candidate }
  if (!SAFE_URL_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    if (HOST_RELATIVE_REF.test(candidate)) {
      return { code: "scheme", reason: HOST_RELATIVE_REASON }
    }
    if (!SCHEME_SHAPE.test(candidate)) return { code: "relative", reason: RELATIVE_REASON }
    return { code: "scheme", reason: SCHEME_REASON }
  }
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    return { code: "syntax", reason: "it is not a well-formed absolute URL, so its markdown text is shown instead" }
  }
  if (!HOST_SHAPE.test(parsed.hostname)) {
    return {
      code: "host",
      reason:
        `its host name ${JSON.stringify(parsed.hostname)} cannot exist, so its markdown text is shown instead: ` +
        "write a plain or internationalised host name",
    }
  }
  return { href: candidate }
}

function renderMarkdown(text: string): { html: string; dropped: DroppedUrl[]; refs: string[] } {
  const dropped: DroppedUrl[] = []
  const refs: string[] = []
  const parser = new Marked({
    gfm: true,
    breaks: true,
    renderer: {
      html(this: PreviewRendererHost, token: PreviewToken): string {
        const raw = String(token.text ?? "")
        refs.push(...htmlRefWarnings(raw))
        const text = escapeHtml(raw)
        if (token.block !== true) return text
        return `<p>${text.replace(/\n+$/, "").split("\n").join("<br>")}</p>`
      },
      link(this: PreviewRendererHost, token: PreviewToken): string {
        const href = String(token.href ?? "")
        const checked = checkUrl(href)
        if ("reason" in checked) {
          dropped.push({ kind: "link", url: href, code: checked.code, reason: checked.reason })
          return escapeHtml(String(token.raw ?? ""))
        }
        const label = this.parser.parseInline(token.tokens ?? [])
        return `<a href="${escapeHtml(checked.href)}" target="_blank" rel="noopener noreferrer">${label}</a>`
      },
      image(this: PreviewRendererHost, token: PreviewToken): string {
        const src = String(token.href ?? "")
        const checked = checkUrl(src)
        if ("reason" in checked) {
          dropped.push({ kind: "image", url: src, code: checked.code, reason: checked.reason })
          return escapeHtml(String(token.raw ?? ""))
        }
        return `<img src="${escapeHtml(checked.href)}" alt="${escapeHtml(String(token.text ?? ""))}">`
      },
    },
  })
  return { html: String(parser.parse(text)).trim(), dropped, refs }
}

function warningsOf(dropped: DroppedUrl[]): string[] {
  return dropped.map((entry) => {
    if (entry.code === "relative") {
      return `relative ${entry.kind} left as text: ${JSON.stringify(entry.url)} (${entry.reason})`
    }
    return `unsafe ${entry.kind} dropped: ${JSON.stringify(entry.url)} (${entry.reason})`
  })
}

const HTML_REF_FAULT: Record<UrlRefusalCode, string> = {
  scheme: "it does not have the http:// or https:// form",
  relative: "it is a relative path with no base to resolve against",
  syntax: "it is not a well-formed absolute URL",
  host: "no browser can resolve its host name",
}

function refWarnings(value: string): string[] {
  const trimmed = value.trim()
  if (trimmed === "" || QUIET_REF.test(trimmed)) return []
  if (!ABSOLUTE_REF.test(trimmed)) return [unresolvedRef(trimmed)]
  if (!HTTP_REF.test(trimmed)) return []
  const checked = checkUrl(trimmed)
  if (!("code" in checked)) return []
  return [
    `absolute html reference ${JSON.stringify(trimmed)} will not load: ${HTML_REF_FAULT[checked.code]}, ` +
      "so fix the address or drop the reference",
  ]
}

function htmlRefWarnings(html: string): string[] {
  const found: string[] = []
  for (const match of html.matchAll(HTML_REF)) {
    found.push(...refWarnings(match[1] ?? match[2] ?? match[3] ?? ""))
  }
  for (const match of html.matchAll(HTML_SRCSET_REF)) {
    const list = match[1] ?? match[2] ?? match[3] ?? ""
    for (const candidate of list.split(",")) {
      found.push(...refWarnings(candidate.trim().split(/\s+/)[0] ?? ""))
    }
  }
  return found
}

function unresolvedRef(ref: string): string {
  return `relative html reference ${JSON.stringify(ref)} will not resolve: the page stands alone in the preview directory`
}

function withWarnings(result: ToolResult, warnings: string[]): ToolResult {
  if (warnings.length === 0) return result
  return { ...result, warnings }
}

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

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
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

function errnoOf(error: unknown): string {
  return isRecord(error) && typeof error.code === "string" ? error.code : ""
}

export function pathProblem(raw: string, error: unknown): string {
  const code = errnoOf(error)
  if (code === "ENOENT") return `no such file: ${raw}`
  if (code === "ENOTDIR") return `${JSON.stringify(raw)} runs through a path segment that is a file, not a directory`
  if (code === "EACCES" || code === "EPERM") {
    return `permission denied: ${JSON.stringify(raw)} exists but this process may not read it, so check the file's mode`
  }
  if (code === "ELOOP") return `${JSON.stringify(raw)} loops through symbolic links, so it never resolves to a file`
  return `could not resolve ${JSON.stringify(raw)}: ${errorMessage(error)}`
}

async function readWorkspaceFile(cwd: string, raw: string): Promise<{ text: string } | { error: string }> {
  if (raw === "" || path.isAbsolute(raw) || raw.startsWith("~")) {
    return {
      error:
        `file must be a path inside the workspace, not ${JSON.stringify(raw)}: ` +
        `pass it relative to ${cwd}, for example reports/q3.html`,
    }
  }
  if (raw.split(/[\\/]/).includes("..")) {
    return {
      error:
        `file ${JSON.stringify(raw)} must stay inside the workspace: a .. segment resolves to ` +
        `${path.resolve(cwd, raw)}, so give the path relative to ${cwd} instead`,
    }
  }
  let rootReal: string
  try {
    rootReal = await realpath(cwd)
  } catch (error) {
    return { error: `the workspace directory ${JSON.stringify(cwd)} is not readable: ${errorMessage(error)}` }
  }
  let targetReal: string
  try {
    targetReal = await realpath(path.resolve(cwd, raw))
  } catch (error) {
    return { error: pathProblem(raw, error) }
  }
  if (!containedStrict(rootReal, targetReal)) {
    return {
      error:
        `file ${JSON.stringify(raw)} must stay inside the workspace: it resolves to ${targetReal}, ` +
        `outside ${rootReal}, so name a file under that root instead`,
    }
  }
  const stated = await stat(targetReal).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  )
  if ("error" in stated) return { error: pathProblem(raw, stated.error) }
  const info = stated.value
  if (!info.isFile()) return { error: `not a file: ${raw}` }
  if (info.size > PREVIEW_TOOL_MAX_BYTES) {
    return {
      error:
        `the file ${JSON.stringify(raw)} is ${info.size} bytes, over the ${PREVIEW_TOOL_MAX_BYTES} byte preview limit: ` +
        "preview one section at a time, or pass content with just the part worth showing",
    }
  }
  return { text: await readFile(targetReal, "utf8") }
}

type PreparedBody = { text: string; format: PreviewToolFormat }

async function prepareBody(args: Record<string, unknown>, cwd: string): Promise<PreparedBody | { error: string }> {
  const content = typeof args.content === "string" ? args.content : undefined
  const file = typeof args.file === "string" ? args.file.trim() : undefined
  if ((content === undefined) === (file === undefined)) {
    return { error: "give exactly one of content or file" }
  }
  const explicitFormat = typeof args.format === "string" && args.format.trim() !== "" ? args.format : undefined
  const askedFormat = explicitFormat === undefined ? null : formatOf(explicitFormat)
  if (explicitFormat !== undefined && askedFormat === null) {
    return { error: `format ${JSON.stringify(explicitFormat)} is not one of md, html` }
  }
  let text: string
  let format: PreviewToolFormat
  if (content !== undefined) {
    format = askedFormat ?? "md"
    text = content
  } else {
    const fromFile = formatOfFile(file ?? "")
    if (askedFormat === null && fromFile === null) {
      return { error: `cannot tell how to render ${JSON.stringify(file)}; pass format md or html` }
    }
    format = askedFormat ?? fromFile ?? "md"
    const read = await readWorkspaceFile(cwd, file ?? "")
    if ("error" in read) return { error: read.error }
    text = read.text
  }
  if (text.trim() === "") {
    return {
      error:
        content !== undefined
          ? "content is empty: pass the markdown or html to show, or pass file to preview a workspace file"
          : `the file ${JSON.stringify(file)} is empty: write the text into it, or pass content instead`,
    }
  }
  const sourceBytes = Buffer.byteLength(text)
  if (sourceBytes > PREVIEW_TOOL_MAX_BYTES) {
    return {
      error:
        content !== undefined
          ? `content is ${sourceBytes} bytes, over the ${PREVIEW_TOOL_MAX_BYTES} byte preview limit: ` +
            "split it into a few smaller previews, or write it to a workspace file and pass file"
          : `the file ${JSON.stringify(file)} is ${sourceBytes} bytes, over the ${PREVIEW_TOOL_MAX_BYTES} byte ` +
            "preview limit: preview one section at a time, or cut it down to the part worth showing",
    }
  }
  return { text, format }
}

function nameOf(args: Record<string, unknown>, now: () => Date): { baseName: string } | { error: string } {
  const requestedName = typeof args.name === "string" && args.name.trim() !== "" ? args.name : undefined
  if (requestedName === undefined) return { baseName: `preview-${stampOf(now())}` }
  const checked = baseNameOf(requestedName)
  if (checked === null) {
    return {
      error: `name ${JSON.stringify(requestedName)} must be one file name with no directory, dots-only or empty stem`,
    }
  }
  return { baseName: checked }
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
      const prepared = await prepareBody(args, ctx.cwd)
      if ("error" in prepared) return refused(prepared.error)
      const named = nameOf(args, opts.now ?? (() => new Date()))
      if ("error" in named) return refused(named.error)
      const { text, format } = prepared
      const name = `${named.baseName}.html`
      const rendered = format === "md" ? renderMarkdown(text) : null
      const body = rendered === null ? text : markdownPage(named.baseName, rendered.html)
      const warnings = rendered === null ? htmlRefWarnings(text) : [...warningsOf(rendered.dropped), ...rendered.refs]
      const bytes = Buffer.byteLength(body)
      if (bytes > PREVIEW_TOOL_MAX_BYTES) {
        return refused(
          `the rendered page is ${bytes} bytes, over the ${PREVIEW_TOOL_MAX_BYTES} byte preview limit: ` +
            "shorten the body, or split it into a few smaller previews",
        )
      }
      await mkdir(opts.previewDir, { recursive: true })
      await writeFile(path.join(opts.previewDir, name), body)
      const output = `showing ${name} (${bytes} bytes, ${format}) — /api/preview?path=${encodeURIComponent(name)}`
      if (opts.onShow !== undefined) {
        try {
          opts.onShow(`/${name}`)
        } catch {
          return withWarnings(
            { ok: true, output: `${output} but the interface did not take the open request` },
            [...warnings, `the interface did not take the open request for /${name}`],
          )
        }
      }
      return withWarnings({ ok: true, output }, warnings)
    },
  }
}

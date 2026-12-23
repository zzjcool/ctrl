import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { Marked } from "../web/public/vendor/marked/marked.esm.js"
import type { JsonSchema, ToolResult, ToolSpec } from "../engine/types.ts"
import { errorMessage, isRecord } from "../shared/strings.ts"
import { bytesLimit, charLimit, limitExceededMessage } from "../shared/limits.ts"
import { containedStrict } from "../util/path.ts"
import { TOOL_SUMMARY } from "./summary.ts"

const PREVIEW_TOOL_NAME = "preview"

export const PREVIEW_TOOL_DIR = "preview"

export const PREVIEW_TOOL_MAX_BYTES = 1024 * 1024
export const PREVIEW_TOOL_MAX_BYTES_LIMIT = bytesLimit(PREVIEW_TOOL_MAX_BYTES)
export const PREVIEW_TOOL_MAX_BYTES_HARD = PREVIEW_TOOL_MAX_BYTES_LIMIT.hard
export const PREVIEW_TOOL_NAME_MAX_CHARS = 120
export const PREVIEW_TOOL_NAME_LIMIT = charLimit(PREVIEW_TOOL_NAME_MAX_CHARS)
export const PREVIEW_TOOL_NAME_MAX_HARD = PREVIEW_TOOL_NAME_LIMIT.hard

const PREVIEW_TOOL_FORMATS = ["md", "html"] as const

type PreviewToolFormat = (typeof PREVIEW_TOOL_FORMATS)[number]

type PreviewToken = {
  tokens?: unknown[]
  raw?: string
  href?: string
  text?: string
  block?: boolean
  depth?: number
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

const NAME_BODY = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]{0,${PREVIEW_TOOL_NAME_MAX_HARD - 1}}$`)

const SAFE_URL_PREFIXES = ["http://", "https://"] as const

const HOST_SHAPE = /^(?:[A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])$/

const RAW_TEXT_TAGS = new Set([
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "plaintext",
])

const PLACEHOLDER_REF = /\$\{|\{\{/

const UNSAFE_URL_CHARS = /[\u0000-\u001f\u007f-\u009f\\]/

const WARNING_LIMIT = 20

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

const UNSAFE_CHARS_REASON =
  "it contains a backslash or control character, so its markdown text is shown instead"

const UNSAFE_CHARS_FAULT = "it contains a backslash or control character"

type UrlRefusalCode = "scheme" | "relative" | "syntax" | "host" | "chars"

type UrlRefusal = { code: UrlRefusalCode; reason: string }

function checkUrl(url: string): { href: string } | UrlRefusal {
  if (UNSAFE_URL_CHARS.test(url)) return { code: "chars", reason: UNSAFE_CHARS_REASON }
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

function inlineTextOf(tokens: unknown[] | undefined): string {
  if (!Array.isArray(tokens)) return ""
  let text = ""
  for (const item of tokens) {
    if (!isRecord(item)) continue
    const children = Array.isArray(item.tokens) ? item.tokens : undefined
    if (children !== undefined && children.length > 0) {
      text += inlineTextOf(children)
      continue
    }
    if (typeof item.text === "string") text += item.text
    else if (typeof item.raw === "string") text += item.raw
  }
  return text
}

function headingSlug(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/<[^>]*>/g, "")
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "")
    .trim()
    .replace(/\s+/g, "-")
  return slug === "" ? "section" : slug
}

function renderMarkdown(text: string): { html: string; dropped: DroppedUrl[] } {
  const dropped: DroppedUrl[] = []
  const usedHeadingIds = new Set<string>()
  const headingCounts = new Map<string, number>()
  const uniqueHeadingId = (headingText: string): string => {
    const base = headingSlug(headingText)
    let index = headingCounts.get(base) ?? 0
    let id = index === 0 ? base : `${base}-${index}`
    while (usedHeadingIds.has(id)) {
      index += 1
      id = `${base}-${index}`
    }
    headingCounts.set(base, index + 1)
    usedHeadingIds.add(id)
    return id
  }
  const parser = new Marked({
    gfm: true,
    breaks: true,
    renderer: {
      html(this: PreviewRendererHost, token: PreviewToken): string {
        const raw = String(token.text ?? "")
        const escaped = escapeHtml(raw)
        if (token.block !== true) return escaped
        return `<p>${escaped.replace(/\n+$/, "").split("\n").join("<br>")}</p>`
      },
      heading(this: PreviewRendererHost, token: PreviewToken): string {
        const depth = token.depth ?? 1
        const plain = inlineTextOf(token.tokens) || String(token.text ?? "")
        const id = uniqueHeadingId(plain)
        const body = this.parser.parseInline(token.tokens ?? [])
        return `<h${depth} id="${escapeHtml(id)}">${body}</h${depth}>\n`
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
  return { html: String(parser.parse(text)).trim(), dropped }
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
  chars: UNSAFE_CHARS_FAULT,
}

function refWarnings(value: string): string[] {
  const trimmed = value.trim()
  if (trimmed === "" || PLACEHOLDER_REF.test(trimmed)) return []
  if (UNSAFE_URL_CHARS.test(value)) {
    return [
      `unsafe html reference ${JSON.stringify(trimmed)} will not load: ${UNSAFE_CHARS_FAULT}, ` +
        "so fix the address or drop the reference",
    ]
  }
  if (QUIET_REF.test(trimmed)) return []
  if (!ABSOLUTE_REF.test(trimmed)) return [unresolvedRef(trimmed)]
  if (!HTTP_REF.test(trimmed)) return []
  const checked = checkUrl(trimmed)
  if (!("code" in checked)) return []
  return [
    `absolute html reference ${JSON.stringify(trimmed)} will not load: ${HTML_REF_FAULT[checked.code]}, ` +
      "so fix the address or drop the reference",
  ]
}

function isHtmlSpace(char: string): boolean {
  return char === " " || char === "\t" || char === "\n" || char === "\r" || char === "\f"
}

function parseSrcset(value: string): string[] {
  const candidates: string[] = []
  let cursor = 0
  while (cursor < value.length) {
    while (cursor < value.length && (isHtmlSpace(value[cursor]) || value[cursor] === ",")) cursor += 1
    if (cursor >= value.length) break
    let url = ""
    while (cursor < value.length && !isHtmlSpace(value[cursor])) {
      url += value[cursor]
      cursor += 1
    }
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "")
      if (url !== "") candidates.push(url)
      continue
    }
    let depth = 0
    while (cursor < value.length) {
      const char = value[cursor]
      if (char === "(") depth += 1
      else if (char === ")" && depth > 0) depth -= 1
      else if (char === "," && depth === 0) {
        cursor += 1
        break
      }
      cursor += 1
    }
    if (url !== "") candidates.push(url)
  }
  return candidates
}

interface ParsedTag {
  attrs: Array<[string, string]>
  selfClosing: boolean
  tagEnded: boolean
  next: number
}

function parseTagAttributes(html: string, from: number, startAttrs: Array<[string, string]>): ParsedTag {
  const attrs = startAttrs
  const seenAttrs = new Set<string>()
  let selfClosing = false
  let tagEnded = false
  let p = from
  while (p < html.length) {
    while (p < html.length && isHtmlSpace(html[p])) p += 1
    if (p >= html.length) break
    const char = html[p]
    if (char === ">") {
      p += 1
      tagEnded = true
      break
    }
    if (char === "/") {
      p += 1
      if (html[p] === ">") {
        selfClosing = true
        p += 1
        tagEnded = true
        break
      }
      continue
    }
    const attrStart = p
    while (p < html.length && !isHtmlSpace(html[p]) && html[p] !== "=" && html[p] !== ">" && html[p] !== "/") p += 1
    const attrName = html.slice(attrStart, p).toLowerCase()
    if (attrName === "") {
      p += 1
      continue
    }
    while (p < html.length && isHtmlSpace(html[p])) p += 1
    let attrValue: string | undefined
    if (html[p] === "=") {
      p += 1
      while (p < html.length && isHtmlSpace(html[p])) p += 1
      const quote = html[p]
      if (quote === '"' || quote === "'") {
        p += 1
        const valueStart = p
        while (p < html.length && html[p] !== quote) p += 1
        attrValue = html.slice(valueStart, p)
        if (p < html.length) p += 1
      } else {
        const valueStart = p
        while (p < html.length && !isHtmlSpace(html[p]) && html[p] !== ">") p += 1
        attrValue = html.slice(valueStart, p)
      }
    }
    if (attrValue !== undefined && !seenAttrs.has(attrName)) {
      if (attrName === "src" || attrName === "href" || attrName === "srcset") {
        seenAttrs.add(attrName)
        attrs.push([attrName, attrValue])
      }
    }
  }
  return { attrs, selfClosing, tagEnded, next: p }
}

function skipRawText(html: string, tagName: string, cursor: number): number {
  if (tagName === "plaintext") return html.length
  const close = new RegExp(`</${tagName}(?=[\\s/>])`, "i")
  const rest = html.slice(cursor)
  const match = close.exec(rest)
  if (match === null) return html.length
  const gt = html.indexOf(">", cursor + match.index + 2 + tagName.length)
  return gt < 0 ? html.length : gt + 1
}

function skipDeclaration(html: string, cursor: number, endToken: string, prefixLength: number): number {
  const end = html.indexOf(endToken, cursor + prefixLength)
  return end < 0 ? html.length : end + endToken.length
}

function htmlRefWarnings(html: string): string[] {
  const found: string[] = []
  let cursor = 0
  while (cursor < html.length) {
    const start = html.indexOf("<", cursor)
    if (start < 0) break
    cursor = start
    if (html.startsWith("<!--", cursor)) {
      cursor = skipDeclaration(html, cursor, "-->", 4)
      continue
    }
    if (html.startsWith("<![CDATA[", cursor)) {
      cursor = skipDeclaration(html, cursor, "]]>", 9)
      continue
    }
    if (html.startsWith("<!", cursor) || html.startsWith("<?", cursor) || html.startsWith("</", cursor)) {
      const end = html.indexOf(">", cursor + 2)
      cursor = end < 0 ? html.length : end + 1
      continue
    }
    const first = html[cursor + 1]
    if (first === undefined || !/[A-Za-z]/.test(first)) {
      cursor += 1
      continue
    }
    let p = cursor + 1
    while (p < html.length && /[A-Za-z0-9:-]/.test(html[p])) p += 1
    const tagName = html.slice(cursor + 1, p).toLowerCase()
    const parsed = parseTagAttributes(html, p, [])
    for (const [attrName, attrValue] of parsed.attrs) {
      if (attrName === "srcset") {
        for (const candidate of parseSrcset(attrValue)) found.push(...refWarnings(candidate))
      } else {
        found.push(...refWarnings(attrValue))
      }
    }
    cursor = parsed.next
    if (!parsed.tagEnded) break
    if (RAW_TEXT_TAGS.has(tagName) && !parsed.selfClosing) cursor = skipRawText(html, tagName, cursor)
  }
  return found
}

function unresolvedRef(ref: string): string {
  return `relative html reference ${JSON.stringify(ref)} will not resolve: the page stands alone in the preview directory`
}

function normalizeWarnings(warnings: string[]): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const warning of warnings) {
    if (seen.has(warning)) continue
    seen.add(warning)
    unique.push(warning)
  }
  if (unique.length <= WARNING_LIMIT) return unique
  const omitted = unique.length - WARNING_LIMIT
  return [...unique.slice(0, WARNING_LIMIT), `additional reference warnings omitted: ${omitted}`]
}

function withWarnings(result: ToolResult, warnings: string[]): ToolResult {
  const normalized = normalizeWarnings(warnings)
  if (normalized.length === 0) return result
  return { ...result, warnings: normalized }
}

const MARKDOWN_STYLE = [
  ":root{color-scheme:light dark}",
  "body{margin:0;padding:24px;background:var(--ctrl-panel-2, #fff);color:var(--ctrl-fg, #1f2328);font:15px/1.7 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif}",
  "main{max-width:860px;margin:0 auto}",
  "h1,h2,h3,h4{line-height:1.3;margin:1.4em 0 .6em}",
  "h1{font-size:1.8em;border-bottom:1px solid var(--ctrl-line, #d8dee4);padding-bottom:.3em}",
  "h2{font-size:1.4em;border-bottom:1px solid var(--ctrl-line, #d8dee4);padding-bottom:.3em}",
  "p,ul,ol,blockquote,pre,table{margin:0 0 1em}",
  "a{color:var(--ctrl-accent, #0969da)}",
  "code{font:13px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--ctrl-code-bg, #f6f8fa);border-radius:4px;padding:.15em .35em}",
  "pre{background:var(--ctrl-code-bg, #f6f8fa);border-radius:6px;padding:12px 14px;overflow:auto}",
  "pre code{background:none;padding:0}",
  "blockquote{margin-left:0;padding:0 1em;border-left:3px solid var(--ctrl-line-strong, #d0d7de);color:var(--ctrl-fg-muted, #57606a)}",
  "table{border-collapse:collapse;width:100%}",
  "th,td{border:1px solid var(--ctrl-line-strong, #d0d7de);padding:6px 10px;text-align:left}",
  "img{max-width:100%}",
  "hr{border:0;border-top:1px solid var(--ctrl-line, #d8dee4);margin:1.6em 0}",
  "@media (prefers-color-scheme:dark){body{background:var(--ctrl-panel-2, #0d1117);color:var(--ctrl-fg, #e6edf3)}a{color:var(--ctrl-accent, #4493f8)}code,pre{background:var(--ctrl-code-bg, #161b22)}h1,h2{border-color:var(--ctrl-line, #30363d)}hr{border-color:var(--ctrl-line, #30363d)}th,td,blockquote{border-color:var(--ctrl-line-strong, #30363d)}blockquote{color:var(--ctrl-fg-muted, #9198a1)}}",
].join("")

const PREVIEW_PARAMETERS = {
  type: "object",
  properties: {
    content: {
      type: "string",
      description:
        `The body to show. Markdown by default, or HTML when format is html; source and rendered page must each be ≤${PREVIEW_TOOL_MAX_BYTES} bytes (1 MB) and non-empty. Give exactly one of content or file, never both.`,
    },
    file: {
      type: "string",
      description:
        `Path to an existing .md/.markdown/.html/.htm file inside the workspace (relative, no .., not absolute/tilde); file must be ≤${PREVIEW_TOOL_MAX_BYTES} bytes (1 MB). Give exactly one of content or file, never both.`,
    },
    format: {
      type: "string",
      enum: [...PREVIEW_TOOL_FORMATS],
      description: "How to read the body: md (rendered) or html (written as-is). Defaults to the file extension, or md; unknown values rejected.",
    },
    name: {
      type: "string",
      description:
        "Output file name without directories, e.g. report.html; 1–120 chars of letters/digits/._- starting with a letter/digit (no /, \\ or ..), trailing .html/.htm/.md/.markdown stripped; output is always saved as <name>.html. Defaults to a timestamped name.",
    },
  },
  required: [],
  additionalProperties: false,
} satisfies JsonSchema

interface PreviewToolOptions {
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

type NameCheck = { ok: true; baseName: string } | { ok: false; reason: "length" | "shape"; length: number }

function baseNameOf(raw: string): NameCheck {
  const trimmed = raw.trim()
  if (trimmed === "") return { ok: false, reason: "shape", length: 0 }
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) {
    return { ok: false, reason: "shape", length: Array.from(trimmed).length }
  }
  const body = trimmed.replace(NAME_SUFFIX, "")
  const length = Array.from(body).length
  if (length > PREVIEW_TOOL_NAME_MAX_HARD) return { ok: false, reason: "length", length }
  if (!NAME_BODY.test(body)) return { ok: false, reason: "shape", length }
  return { ok: true, baseName: body }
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
  if (info.size > PREVIEW_TOOL_MAX_BYTES_HARD) {
    return { error: limitExceededMessage({
      label: `the file ${JSON.stringify(raw)}`, current: info.size, spec: PREVIEW_TOOL_MAX_BYTES_LIMIT, kind: "bytes",
      fix: "preview one section at a time (split it into smaller previews), or pass content with just the part worth showing",
    }) }
  }
  try {
    return { text: await readFile(targetReal, "utf8") }
  } catch (error) {
    return { error: pathProblem(raw, error) }
  }
}

type PreparedBody = { text: string; format: PreviewToolFormat }

async function prepareBody(args: Record<string, unknown>, cwd: string): Promise<PreparedBody | { error: string }> {
  if (args.content !== undefined && args.content !== null && typeof args.content !== "string") {
    return { error: `content must be a string (max ${PREVIEW_TOOL_MAX_BYTES} bytes); 请传 markdown/html 文本` }
  }
  if (args.file !== undefined && args.file !== null && typeof args.file !== "string") {
    return { error: "file must be a string path relative to the workspace (e.g. reports/q3.html); 请传文件路径字符串" }
  }
  if (args.format !== undefined && args.format !== null && typeof args.format !== "string") {
    return { error: "format must be md or html" }
  }
  const content = typeof args.content === "string" ? args.content : undefined
  const file = typeof args.file === "string" ? args.file.trim() : undefined
  if ((content === undefined) === (file === undefined)) {
    return { error: "give exactly one of content or file (either pass content inline or pass a workspace file path, not both)" }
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
  if (sourceBytes > PREVIEW_TOOL_MAX_BYTES_HARD) {
    return { error: limitExceededMessage({
      label: content !== undefined ? "content" : `the file ${JSON.stringify(file)}`, current: sourceBytes,
      spec: PREVIEW_TOOL_MAX_BYTES_LIMIT, kind: "bytes",
      fix: content !== undefined
        ? "split it into a few smaller previews, or write it to a workspace file and pass file"
        : "preview one section at a time (split it into smaller previews), or cut it down to the part worth showing",
    }) }
  }
  return { text, format }
}

function nameOf(args: Record<string, unknown>, now: () => Date): { baseName: string } | { error: string } {
  if (args.name !== undefined && args.name !== null && typeof args.name !== "string") {
    return {
      error:
        `name must be a string file name such as report.html (no directory, 1–${PREVIEW_TOOL_NAME_MAX_CHARS} chars; ` +
        `提示上限 ${PREVIEW_TOOL_NAME_MAX_CHARS} 字符，容错上限 ${PREVIEW_TOOL_NAME_MAX_HARD} 字符)`,
    }
  }
  const requestedName = typeof args.name === "string" && args.name.trim() !== "" ? args.name : undefined
  if (requestedName === undefined) return { baseName: `preview-${stampOf(now())}` }
  const checked = baseNameOf(requestedName)
  if (!checked.ok) {
    if (checked.reason === "length") {
      return { error: limitExceededMessage({
        prefix: "name ", label: JSON.stringify(requestedName), current: checked.length,
        spec: PREVIEW_TOOL_NAME_LIMIT, kind: "char",
        fix: `请缩短 name 到 ≤${PREVIEW_TOOL_NAME_MAX_CHARS} 字符（容错上限 ${PREVIEW_TOOL_NAME_MAX_HARD} 字符；示例 report.html，可把说明写进内容）`,
      }) }
    }
    return {
      error:
        `name ${JSON.stringify(requestedName)} 当前 ${checked.length} 字符，不符合文件名规则` +
        `（must be one file name without directories/.., 1–${PREVIEW_TOOL_NAME_MAX_CHARS} chars of letters/digits/._- starting with a letter or digit; ` +
        `容错上限 ${PREVIEW_TOOL_NAME_MAX_HARD} 字符）; ` +
        "请传如 report.html 或 report.md 的文件名（示例 report.html）",
    }
  }
  return { baseName: checked.baseName }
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
      "user should see a report, a table, a chart or a mock page rather than read it in the chat. " +
      `Limits are strict: give exactly one of content or file; content/file and the rendered page must be ≤${PREVIEW_TOOL_MAX_BYTES} bytes (1 MB); ` +
      `file must be a relative path inside the workspace to .md/.markdown/.html/.htm; format is md or html; name is 1–120 chars of letters/digits/._- with no directory or .. and is saved as <name>.html. ` +
      "Only http(s) or page-relative links/images are kept (external relative/file/unsafe refs are warned and dropped, at most 20 warnings); oversized or malformed arguments are rejected with a fix hint, never truncated.",
    parameters: PREVIEW_PARAMETERS,
    async execute(args, ctx): Promise<ToolResult> {
      const extra = Object.keys(args).filter(
        (key) => !["content", "file", "format", "name"].includes(key) && args[key] !== undefined,
      )
      if (extra.length > 0) {
        return refused(`unexpected parameter(s): ${extra.join(", ")}; accepted: content, file, format, name`)
      }
      const prepared = await prepareBody(args, ctx.cwd)
      if ("error" in prepared) return refused(prepared.error)
      const named = nameOf(args, opts.now ?? (() => new Date()))
      if ("error" in named) return refused(named.error)
      const { text, format } = prepared
      const name = `${named.baseName}.html`
      const rendered = format === "md" ? renderMarkdown(text) : null
      const body = rendered === null ? text : markdownPage(named.baseName, rendered.html)
      const warnings = rendered === null ? htmlRefWarnings(text) : warningsOf(rendered.dropped)
      const bytes = Buffer.byteLength(body)
      if (bytes > PREVIEW_TOOL_MAX_BYTES_HARD) {
        return refused(
          limitExceededMessage({
            label: "the rendered page",
            current: bytes,
            spec: PREVIEW_TOOL_MAX_BYTES_LIMIT,
            kind: "bytes",
            fix: "shorten the body, or split it into a few smaller previews",
          }),
        )
      }
      try {
        await mkdir(opts.previewDir, { recursive: true })
      } catch (error) {
        return refused(
          `could not prepare the preview directory ${JSON.stringify(opts.previewDir)}: ${errorMessage(error)}`,
        )
      }
      try {
        await writeFile(path.join(opts.previewDir, name), body)
      } catch (error) {
        return refused(
          `could not write ${JSON.stringify(name)} into ${JSON.stringify(opts.previewDir)}: ${errorMessage(error)}`,
        )
      }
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

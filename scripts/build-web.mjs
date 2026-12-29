import { execFileSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, extname, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, "..")
const outDir = resolve(repoRoot, process.env.CTRL_BUILD_OUTDIR ?? "dist")
const sourcePublicDir = join(repoRoot, "src", "web", "public")
const distPublicDir = join(outDir, "web", "public")

const SAFE_TAG = /^[0-9a-zA-Z._-]{1,80}$/

const SHELL_DEFERRED_CSS = new Set([
  "focus-question.css",
  "focus-search.css",
  "focus-stats.css",
  "revamp.css",
  "preview.css",
  "build-notice.css",
  "focus-skeleton.css",
])

const VIEW_CSS = new Map([
  ["focus", ["focus-deck.css", "focus-agent.css", "role-focuses.css", "agent-tree.css"]],
  ["work", ["work.css", "memory.css", "settings.css", "model-providers.css", "triggers.css", "machines-draft-test.css", "machine-metrics.css", "machines-forwards.css", "terminal.css"]],
  ["observe", ["observe-cost.css", "observe-refresh.css"]],
])

const VIEW_CSS_FILES = new Set([...VIEW_CSS.values()].flat())

const INLINE_SCRIPTS = ["theme.js", "rail.js", "splitter-track.js", "widths.js"]

const FONT_PRELOADS = [
  "/vendor/fonts/geist-sans-400.woff2",
  "/vendor/fonts/geist-sans-600.woff2",
]

const COMPRESS_EXTENSIONS = new Set([".js", ".css", ".svg", ".json", ".txt"])

function validTag(value) {
  return typeof value === "string" && SAFE_TAG.test(value) ? value : ""
}

function readGitHead() {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
    return validTag(sha)
  } catch {
    return ""
  }
}

function readStamp() {
  try {
    const parsed = JSON.parse(readFileSync(join(outDir, "build-stamp.json"), "utf8"))
    return validTag(typeof parsed.sha === "string" ? parsed.sha.trim() : "")
  } catch {
    return ""
  }
}

function resolveVersionTag() {
  const head = readGitHead()
  if (head !== "") return head
  return readStamp()
}

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, out)
    else if (entry.isFile()) out.push(full)
  }
  return out
}

function splitUrl(raw) {
  const hashAt = raw.indexOf("#")
  const frag = hashAt >= 0 ? raw.slice(hashAt) : ""
  const beforeHash = hashAt >= 0 ? raw.slice(0, hashAt) : raw
  const queryAt = beforeHash.indexOf("?")
  const pathname = queryAt >= 0 ? beforeHash.slice(0, queryAt) : beforeHash
  const query = queryAt >= 0 ? beforeHash.slice(queryAt + 1) : ""
  return { pathname, query, frag, hasQuery: queryAt >= 0 }
}

function hasVersionQuery(query) {
  return query.split("&").some((part) => part === "v" || part.startsWith("v="))
}

function versionJsSpecifier(spec, tag) {
  if (tag === "") return spec
  if (!spec.startsWith("./") && !spec.startsWith("../")) return spec
  const { pathname, hasQuery, frag } = splitUrl(spec)
  if (!pathname.endsWith(".js")) return spec
  if (hasQuery) return spec
  return `${pathname}?v=${tag}${frag}`
}

function rewriteJsSource(source, tag) {
  if (tag === "") return source
  return source
    .replace(/(\bfrom\s*)(["'])(\.\.?\/[^"']+)\2/g, (_match, prefix, quote, spec) => {
      return `${prefix}${quote}${versionJsSpecifier(spec, tag)}${quote}`
    })
    .replace(/(\bimport\s+)(["'])(\.\.?\/[^"']+)\2/g, (_match, prefix, quote, spec) => {
      return `${prefix}${quote}${versionJsSpecifier(spec, tag)}${quote}`
    })
    .replace(/(\bimport\s*\(\s*)(["'])(\.\.?\/[^"']+)\2/g, (_match, prefix, quote, spec) => {
      return `${prefix}${quote}${versionJsSpecifier(spec, tag)}${quote}`
    })
}

function versionAssetUrl(raw, tag) {
  if (tag === "") return raw
  const value = raw.trim()
  if (value === "") return raw
  if (/^(?:data:|https?:|blob:|mailto:|javascript:|\/\/|#)/i.test(value)) return raw
  if (!value.startsWith("/") && !value.startsWith("./") && !value.startsWith("../")) return raw
  const { pathname, query, frag, hasQuery } = splitUrl(value)
  if (pathname === "" || pathname === "/") return raw
  if (hasVersionQuery(query)) return raw
  const sep = hasQuery ? "&" : "?"
  return `${pathname}${sep}v=${tag}${frag}`
}

function rewriteCssSource(source, tag) {
  if (tag === "") return source
  return source.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/g, (match, dq, sq, bare) => {
    const raw = dq !== undefined ? dq : sq !== undefined ? sq : bare
    const next = versionAssetUrl(raw, tag)
    if (next === raw) return match
    const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : ""
    return `url(${quote}${next}${quote})`
  })
}

function versionHtmlUrl(raw, tag) {
  if (tag === "") return raw
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.startsWith("/api/")) return raw
  if (raw === "/" || raw.startsWith("/?") || raw.startsWith("/#")) return raw
  const { pathname, query, frag, hasQuery } = splitUrl(raw)
  if (pathname === "/" || pathname.endsWith("/")) return raw
  const last = pathname.slice(pathname.lastIndexOf("/") + 1)
  if (!last.includes(".")) return raw
  if (hasVersionQuery(query)) return raw
  const sep = hasQuery ? "&" : "?"
  return `${pathname}${sep}v=${tag}${frag}`
}

function rewriteHtmlUrls(html, tag) {
  if (tag === "") return html
  return html.replace(/(?<![\w:-])(href|src)(\s*=\s*)(["'])([^"']*)\3/gi, (match, name, eq, quote, value) => {
    const next = versionHtmlUrl(value, tag)
    if (next === value) return match
    return `${name}${eq}${quote}${next}${quote}`
  })
}

function attrOf(tag, name) {
  const match = new RegExp(`\\b${name}\\s*=\\s*(["'])([^"']*)\\1`, "i").exec(tag)
  return match?.[2]
}

function isStylesheetLink(tag) {
  const rel = attrOf(tag, "rel")
  if (rel === undefined) return false
  return rel.split(/\s+/).some((part) => part.toLowerCase() === "stylesheet")
}

function isFocusAgentPreload(tag) {
  const rel = attrOf(tag, "rel")
  if (rel === undefined) return false
  if (!rel.split(/\s+/).some((part) => part.toLowerCase() === "modulepreload")) return false
  const href = attrOf(tag, "href") ?? ""
  return href.split(/[?#]/)[0] === "/focus-agent.js"
}

function isLocalCssHref(href) {
  const clean = href.split(/[?#]/)[0]
  return clean.startsWith("/") && clean.endsWith(".css")
}

function versionedPath(pathname, tag) {
  return tag === "" ? pathname : `${pathname}?v=${tag}`
}

function cssFileForHref(href) {
  const file = resolve(distPublicDir, href.split(/[?#]/)[0].slice(1))
  if (file !== distPublicDir && !file.startsWith(`${distPublicDir}${sep}`)) {
    throw new Error(`stylesheet path escapes dist public dir: ${href}`)
  }
  return file
}

function readCssFile(href) {
  return readFileSync(cssFileForHref(href), "utf8")
}

function writeViewCss(tag) {
  const written = []
  for (const [name, files] of VIEW_CSS) {
    const parts = files.map((file) => rewriteCssSource(readFileSync(join(distPublicDir, file), "utf8"), tag))
    const filename = `view-${name}.css`
    writeFileSync(join(distPublicDir, filename), rewriteCssSource(parts.join("\n"), tag), "utf8")
    written.push(filename)
  }
  return written
}

function buildHeadCss(html, tag) {
  const hrefs = []
  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const tagText = match[0]
    if (!isStylesheetLink(tagText)) continue
    const href = attrOf(tagText, "href")
    if (href === undefined || !isLocalCssHref(href)) continue
    hrefs.push(href.split(/[?#]/)[0])
  }
  const criticalParts = []
  const deferredParts = []
  for (const href of hrefs) {
    const file = basename(href)
    if (VIEW_CSS_FILES.has(file)) continue
    const css = rewriteCssSource(readCssFile(href), tag)
    if (SHELL_DEFERRED_CSS.has(file)) deferredParts.push(css)
    else criticalParts.push(css)
  }
  const deferredCss = rewriteCssSource(deferredParts.join("\n"), tag)
  writeFileSync(join(distPublicDir, "deferred.css"), deferredCss, "utf8")
  const deferredHref = versionedPath("/deferred.css", tag)
  const criticalStyle = `<style id="critical-css">\n${criticalParts.join("\n")}\n</style>`
  const replacement = `${criticalStyle}\n    <link rel="stylesheet" href="${deferredHref}" media="print" onload="this.media='all'">\n    <noscript><link rel="stylesheet" href="${deferredHref}"></noscript>`
  let inserted = false
  let next = html.replace(/<link\b[^>]*>/gi, (linkTag) => {
    if (!isStylesheetLink(linkTag)) return linkTag
    const href = attrOf(linkTag, "href")
    if (href === undefined || !isLocalCssHref(href)) return linkTag
    if (inserted) return ""
    inserted = true
    return replacement
  })
  if (!inserted && hrefs.length > 0) {
    next = next.replace(/<\/head>/i, (headClose) => `${replacement}\n${headClose}`)
  }
  return next
}

function removeFocusAgentPreload(html) {
  return html.replace(/<link\b[^>]*>/gi, (linkTag) => {
    return isFocusAgentPreload(linkTag) ? "" : linkTag
  })
}

function inlineHeadScripts(html) {
  let next = html
  for (const name of INLINE_SCRIPTS) {
    const file = join(distPublicDir, name)
    if (!existsSync(file)) continue
    const content = readFileSync(file, "utf8").replace(/<\/script/gi, "<\\/script")
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const re = new RegExp(
      `<script\\b[^>]*\\bsrc\\s*=\\s*(["'])\\/${escapedName}(?:\\?[^"']*)?\\1[^>]*>\\s*<\\/script>`,
      "gi",
    )
    next = next.replace(re, () => `<script>${content}</script>`)
  }
  return next
}

function insertFontPreloads(html, tag) {
  const links = FONT_PRELOADS.map(
    (pathname) =>
      `<link rel="preload" as="font" type="font/woff2" href="${versionedPath(pathname, tag)}" crossorigin>`,
  ).join("\n    ")
  return html.replace(/<\/head>/i, (headClose) => `    ${links}\n  ${headClose}`)
}

function compressTextFiles() {
  let count = 0
  for (const file of walkFiles(distPublicDir)) {
    const name = basename(file)
    if (name === "index.html") continue
    if (!COMPRESS_EXTENSIONS.has(extname(name).toLowerCase())) continue
    const info = statSync(file)
    if (!info.isFile() || info.size < 1024) continue
    const data = readFileSync(file)
    const brotli = brotliCompressSync(data, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
    })
    const gzip = gzipSync(data, { level: 9 })
    writeFileSync(`${file}.br`, brotli)
    writeFileSync(`${file}.gz`, gzip)
    count += 1
  }
  return count
}

function main() {
  const tag = resolveVersionTag()
  rmSync(distPublicDir, { recursive: true, force: true })
  mkdirSync(dirname(distPublicDir), { recursive: true })
  cpSync(sourcePublicDir, distPublicDir, { recursive: true })

  let jsCount = 0
  for (const file of walkFiles(distPublicDir)) {
    if (extname(file).toLowerCase() !== ".js") continue
    const source = readFileSync(file, "utf8")
    const next = rewriteJsSource(source, tag)
    if (next !== source) writeFileSync(file, next, "utf8")
    jsCount += 1
  }

  let cssCount = 0
  for (const file of walkFiles(distPublicDir)) {
    if (extname(file).toLowerCase() !== ".css") continue
    const source = readFileSync(file, "utf8")
    const next = rewriteCssSource(source, tag)
    if (next !== source) writeFileSync(file, next, "utf8")
    cssCount += 1
  }

  const viewCss = writeViewCss(tag)
  cssCount += viewCss.length
  const indexPath = join(distPublicDir, "index.html")
  let html = readFileSync(indexPath, "utf8")
  html = buildHeadCss(html, tag)
  html = removeFocusAgentPreload(html)
  html = rewriteHtmlUrls(html, tag)
  html = inlineHeadScripts(html)
  html = insertFontPreloads(html, tag)
  writeFileSync(indexPath, html, "utf8")

  const compressed = compressTextFiles()
  process.stdout.write(
    `ctrl: build-web -> version ${tag === "" ? "(unversioned)" : tag.slice(0, 12)}; js ${jsCount}; css ${cssCount}; compressed ${compressed}\n`,
  )
}

main()

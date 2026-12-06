import { state } from "./store.js"
import { el } from "./web-utils.js"
import { noteSkeleton } from "./skeleton.js"

const MERMAID_CDN = "/vendor/mermaid/mermaid.esm.min.mjs"
const MERMAID_TIMEOUT_MS = 5000
const MERMAID_CACHE_MAX = 64
const MERMAID_THEME_QUERY = "(prefers-color-scheme: light)"
const MERMAID_THEME_ATTRIBUTES = ["data-theme", "data-theme-mode", "data-palette"]
const MERMAID_MODE_ATTRIBUTES = ["data-theme", "data-theme-mode"]
const MERMAID_THEME_TOKENS = [
  ["background", "--panel-2"],
  ["primaryColor", "--panel"],
  ["mainBkg", "--panel"],
  ["primaryTextColor", "--fg"],
  ["textColor", "--fg"],
  ["titleColor", "--fg"],
  ["primaryBorderColor", "--line-strong"],
  ["nodeBorder", "--line-strong"],
  ["clusterBkg", "--panel-2"],
  ["clusterBorder", "--line-strong"],
  ["lineColor", "--line-strong"],
  ["edgeLabelBackground", "--panel-2"],
]
const MERMAID_CSS_VALUE = /^[#A-Za-z0-9(),.%\s"'+-]{1,160}$/
const MERMAID_SRC = "data-mermaid-src"
const MERMAID_STATE = "data-mermaid-state"
const MERMAID_TIMEOUT_CODE = "mermaid-load-timeout"
const MERMAID_SHAPE_CODE = "mermaid-module-shape"
const MERMAID_PENDING_NOTE = "mermaid 正在加载渲染库，下面先按源码显示"
const MERMAID_UNAVAILABLE_NOTE = "mermaid 渲染库加载失败，下面按源码显示"
const MERMAID_PARTIAL_NOTE = "mermaid 渲染库没有加载完整，下面按源码显示"
const MERMAID_TIMEOUT_NOTE = "mermaid 渲染库加载超时，下面按源码显示"
const MERMAID_INVALID_NOTE = "这张 mermaid 图的语法有问题，下面按源码显示；请检查图本身"
const MERMAID_EMPTY_NOTE = "这张 mermaid 图没有画出内容，下面按源码显示；请检查图本身"

const MERMAID_OFFLINE_CODES = [MERMAID_TIMEOUT_CODE, MERMAID_SHAPE_CODE]

const MERMAID_OFFLINE_SIGNS = [
  "failed to fetch dynamically imported module",
  "error loading dynamically imported module",
  "importing a module script failed",
  "dynamically imported module",
  "chunk load error",
  "chunkloaderror",
  "loading chunk",
  "net::err_",
  "err_name_not_resolved",
  "err_internet_disconnected",
  "err_connection_",
  "networkerror",
  "network error",
  "network request failed",
  "failed to fetch",
  "fetch failed",
  "load failed",
  "cors policy",
  "the network connection was lost",
]

const MERMAID_PARTIAL_SIGNS = ["dynamically imported module", "module script failed", "chunk"]

const MERMAID_PARSE_SIGNS = ["parse error on line", "lexical error on line", "no diagram type detected", "unknown diagram", "expecting '"]

let mermaidLoad = null
let mermaidLoadFailed = ""
let mermaidDownload = (url) => import(url)
let mermaidQueue = Promise.resolve()
let mermaidSeq = 0
let mermaidWatched = false

const mermaidSvg = new Map()
const mermaidBroken = new Map()
const mermaidDrawn = new WeakMap()

const mermaidColorScheme = window.matchMedia?.(MERMAID_THEME_QUERY) ?? null

mermaidColorScheme?.addEventListener("change", () => {
  mermaidRetheme()
})

function mermaidPinnedTheme() {
  const root = typeof document === "undefined" ? null : document.documentElement
  if (!root || typeof root.getAttribute !== "function") return ""
  for (const name of MERMAID_MODE_ATTRIBUTES) {
    const value = String(root.getAttribute(name) ?? "")
      .trim()
      .toLowerCase()
    if (value === "dark" || value === "light") return value
  }
  return ""
}

function mermaidTheme() {
  const pinned = mermaidPinnedTheme()
  if (pinned === "dark") return "dark"
  if (pinned === "light") return "default"
  return window.matchMedia?.(MERMAID_THEME_QUERY)?.matches ? "default" : "dark"
}

function mermaidToken(name) {
  const root = typeof document === "undefined" ? null : document.documentElement
  const view = typeof window === "undefined" ? null : window
  if (!root || !view || typeof view.getComputedStyle !== "function") return ""
  let value = ""
  try {
    value = String(view.getComputedStyle(root)?.getPropertyValue(name) ?? "").trim()
  } catch {
    return ""
  }
  return MERMAID_CSS_VALUE.test(value) ? value : ""
}

function mermaidVariables() {
  const found = {}
  for (const [key, name] of MERMAID_THEME_TOKENS) {
    const value = mermaidToken(name)
    if (value) found[key] = value
  }
  if (Object.keys(found).length > 0) found.useGradient = false
  return found
}

function mermaidWatch() {
  const root = typeof document === "undefined" ? null : document.documentElement
  const Observer = typeof window === "undefined" ? null : window.MutationObserver
  if (mermaidWatched || typeof Observer !== "function" || !root) return
  mermaidWatched = true
  const observer = new Observer(() => mermaidRetheme())
  observer.observe(root, { attributes: true, attributeFilter: MERMAID_THEME_ATTRIBUTES })
}

mermaidWatch()

function mermaidConfig() {
  const config = { startOnLoad: false, securityLevel: "strict", theme: mermaidTheme(), fontFamily: "inherit" }
  const variables = mermaidVariables()
  if (Object.keys(variables).length > 0) config.themeVariables = variables
  return config
}

function mermaidRemember(cache, key, value) {
  cache.set(key, value)
  while (cache.size > MERMAID_CACHE_MAX) {
    const oldest = cache.keys().next()
    if (oldest.done) break
    cache.delete(oldest.value)
  }
}

function mermaidErrorText(error) {
  if (typeof error === "string") return error.toLowerCase()
  if (!error || typeof error !== "object") return ""
  const parts = []
  for (const key of ["name", "message", "code"]) {
    const value = error[key]
    if (typeof value === "string") parts.push(value)
  }
  const cause = error.cause
  if (cause && typeof cause === "object" && typeof cause.message === "string") parts.push(cause.message)
  return parts.join(" ").toLowerCase()
}

function mermaidErrorCode(error) {
  if (!error || typeof error !== "object") return ""
  const code = error.code
  return typeof code === "string" ? code : ""
}

function classifyMermaidError(error) {
  if (MERMAID_OFFLINE_CODES.includes(mermaidErrorCode(error))) return "unavailable"
  const text = mermaidErrorText(error)
  if (!text) return "invalid"
  for (const sign of MERMAID_PARSE_SIGNS) {
    if (text.includes(sign)) return "invalid"
  }
  for (const sign of MERMAID_OFFLINE_SIGNS) {
    if (text.includes(sign)) return "unavailable"
  }
  return "invalid"
}

function mermaidDeadlineError() {
  const error = new Error(`mermaid library did not arrive within ${MERMAID_TIMEOUT_MS} ms`)
  error.code = MERMAID_TIMEOUT_CODE
  return error
}

function mermaidShapeError() {
  const error = new Error("the mermaid module arrived without a usable render function")
  error.code = MERMAID_SHAPE_CODE
  return error
}

function mermaidOfflineNote(error) {
  if (mermaidErrorCode(error) === MERMAID_TIMEOUT_CODE) return MERMAID_TIMEOUT_NOTE
  const text = mermaidErrorText(error)
  for (const sign of MERMAID_PARTIAL_SIGNS) {
    if (text.includes(sign)) return MERMAID_PARTIAL_NOTE
  }
  return MERMAID_UNAVAILABLE_NOTE
}

function mermaidLibrary() {
  mermaidLoad ??= mermaidImportLibrary()
  return mermaidLoad
}

async function mermaidImportLibrary() {
  let timer = 0
  const deadline = new Promise((_resolve, reject) => {
    timer = window.setTimeout(() => reject(mermaidDeadlineError()), MERMAID_TIMEOUT_MS)
  })
  try {
    const module = await Promise.race([Promise.resolve(mermaidDownload(MERMAID_CDN)), deadline])
    const library = module?.default ?? module
    if (!library || typeof library.render !== "function" || typeof library.initialize !== "function") {
      throw mermaidShapeError()
    }
    library.initialize(mermaidConfig())
    return library
  } catch (error) {
    if (classifyMermaidError(error) === "unavailable") mermaidLoadFailed = mermaidOfflineNote(error)
    throw error
  } finally {
    window.clearTimeout(timer)
  }
}

function mermaidSweep(id) {
  for (const name of [id, `d${id}`, `${id}-error`]) {
    const stray = document.getElementById(name)
    if (stray) stray.remove()
  }
}

function mermaidDraw(library, source) {
  const job = mermaidQueue.then(async () => {
    mermaidSeq += 1
    const id = `mermaid-diagram-${mermaidSeq}`
    try {
      const drawn = await library.render(id, source)
      return String(drawn?.svg ?? "")
    } finally {
      mermaidSweep(id)
    }
  })
  mermaidQueue = job.then(
    () => "",
    () => "",
  )
  return job
}

function mermaidMark(host, state) {
  host.setAttribute(MERMAID_STATE, state)
}

function mermaidNote(host, text) {
  const shown = host.querySelector(".fence-note")
  if (shown) {
    shown.textContent = text
    return
  }
  host.insertBefore(el("p", "fence-note disclosure-label", text), host.firstChild)
}

function mermaidSkeleton(host) {
  host.insertBefore(noteSkeleton(MERMAID_PENDING_NOTE), host.firstChild)
}

function mermaidSettle(host, source, state, note) {
  mermaidRemember(mermaidBroken, source, { state, note })
  mermaidMark(host, state)
  mermaidNote(host, note)
  host.removeAttribute(MERMAID_SRC)
}

function mermaidDiagram(svg) {
  const box = el("div", "mermaid-diagram")
  box.innerHTML = String(svg ?? "")
  return box.firstElementChild ? box : null
}

function mermaidShow(host, source, svg) {
  const box = mermaidDiagram(svg)
  if (!box) {
    mermaidSettle(host, source, "invalid", MERMAID_EMPTY_NOTE)
    return
  }
  host.replaceChildren(box)
  host.removeAttribute(MERMAID_SRC)
  mermaidMark(host, "done")
  mermaidDrawn.set(host, source)
}

async function mermaidRun(host, source) {
  let library = null
  try {
    library = await mermaidLibrary()
  } catch (error) {
    mermaidSettle(host, source, "unavailable", mermaidOfflineNote(error))
    return
  }
  let svg = ""
  try {
    svg = await mermaidDraw(library, source)
  } catch (error) {
    const kind = classifyMermaidError(error)
    mermaidSettle(host, source, kind, kind === "unavailable" ? mermaidOfflineNote(error) : MERMAID_INVALID_NOTE)
    return
  }
  if (!String(svg ?? "").trim()) {
    mermaidSettle(host, source, "invalid", MERMAID_EMPTY_NOTE)
    return
  }
  mermaidRemember(mermaidSvg, source, svg)
  if (host.isConnected) mermaidShow(host, source, svg)
}

function mermaidPaint(host) {
  if (!host.hasAttribute(MERMAID_SRC)) return
  const source = String(host.dataset?.mermaidSrc ?? host.getAttribute(MERMAID_SRC) ?? "")
  if (!source.trim()) {
    host.removeAttribute(MERMAID_SRC)
    return
  }
  const broken = mermaidBroken.get(source)
  if (broken) {
    mermaidSettle(host, source, broken.state, broken.note)
    return
  }
  if (mermaidLoadFailed) {
    mermaidSettle(host, source, "unavailable", mermaidLoadFailed)
    return
  }
  const ready = mermaidSvg.get(source)
  if (ready) {
    mermaidShow(host, source, ready)
    return
  }
  mermaidMark(host, "pending")
  mermaidSkeleton(host)
  void mermaidRun(host, source)
}

function mermaidDrawnHosts() {
  if (typeof document.querySelectorAll !== "function") return []
  const found = []
  for (const host of document.querySelectorAll(`[${MERMAID_STATE}]`)) {
    if (host.getAttribute(MERMAID_STATE) === "done" && mermaidDrawn.has(host)) found.push(host)
  }
  return found
}

async function mermaidRepaint(library, host, source) {
  let svg = ""
  try {
    svg = await mermaidDraw(library, source)
  } catch {
    return
  }
  if (!String(svg ?? "").trim()) return
  mermaidRemember(mermaidSvg, source, svg)
  if (host.isConnected) mermaidShow(host, source, svg)
}

function mermaidRepaintAll(library) {
  library.initialize(mermaidConfig())
  for (const host of mermaidDrawnHosts()) {
    const source = mermaidDrawn.get(host)
    if (typeof source === "string") void mermaidRepaint(library, host, source)
  }
}

function mermaidRetheme() {
  mermaidSvg.clear()
  const loaded = mermaidLoad
  if (!loaded) return
  void loaded.then(mermaidRepaintAll, () => {})
}

export { MERMAID_CDN, MERMAID_TIMEOUT_MS, MERMAID_CACHE_MAX, MERMAID_THEME_QUERY, MERMAID_THEME_ATTRIBUTES, MERMAID_MODE_ATTRIBUTES, MERMAID_THEME_TOKENS, MERMAID_CSS_VALUE, MERMAID_SRC, MERMAID_STATE, MERMAID_TIMEOUT_CODE, MERMAID_SHAPE_CODE, MERMAID_PENDING_NOTE, MERMAID_UNAVAILABLE_NOTE, MERMAID_PARTIAL_NOTE, MERMAID_TIMEOUT_NOTE, MERMAID_INVALID_NOTE, MERMAID_EMPTY_NOTE, MERMAID_OFFLINE_CODES, MERMAID_OFFLINE_SIGNS, MERMAID_PARTIAL_SIGNS, MERMAID_PARSE_SIGNS, mermaidLoad, mermaidLoadFailed, mermaidDownload, mermaidQueue, mermaidSeq, mermaidWatched, mermaidSvg, mermaidBroken, mermaidDrawn, mermaidColorScheme, mermaidPinnedTheme, mermaidTheme, mermaidToken, mermaidVariables, mermaidWatch, mermaidConfig, mermaidRemember, mermaidErrorText, mermaidErrorCode, classifyMermaidError, mermaidDeadlineError, mermaidShapeError, mermaidOfflineNote, mermaidLibrary, mermaidImportLibrary, mermaidSweep, mermaidDraw, mermaidMark, mermaidNote, mermaidSkeleton, mermaidSettle, mermaidDiagram, mermaidShow, mermaidRun, mermaidPaint, mermaidDrawnHosts, mermaidRepaint, mermaidRepaintAll, mermaidRetheme }

import { htmlParse, isSafeUrl } from "./markdown.js"

const HTML_SRC = "data-html-src"
const HTML_STATE = "data-html-state"
const HTML_TOKEN = "data-html-token"
const HTML_SANDBOX = "allow-scripts"
const HTML_HEIGHT_MESSAGE = "ctrl-html-height"
const HTML_LINK_MESSAGE = "ctrl-html-link"
const HTML_FOLLOW_MESSAGE = "ctrl-html-follow"
export const HTML_REFLOW_MESSAGE = "ctrl-preview-reflow"
const HTML_HEIGHT_LIMIT = 12000
const HTML_CACHE_LIMIT = 200
const HTML_NOTE_CLASS = "fence-note disclosure-label"
const HTML_REFUSED_NOTE = "这个内嵌页面没有拿到沙箱，已按原文显示"
const HTML_FRAME_CLASS = "html-frame"
const HTML_MEASURED = "data-html-measured"
const HTML_CSS_VALUE = /^[#A-Za-z0-9(),.%\s"'+-]{1,160}$/

const HTML_POLICY = [
  "default-src 'none'",
  "img-src * data: blob:",
  "media-src * data: blob:",
  "font-src * data:",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ")

const HTML_HARNESS = [
  "(function () {",
  "  var token = \"__TOKEN__\";",
  "  var limit = __LIMIT__;",
  "  var shown = -1;",
  "  var send = function (kind, body) {",
  "    try { parent.postMessage(Object.assign({ type: kind, token: token }, body), \"*\") } catch (error) {}",
  "  };",
  "  var report = function () {",
  "    var root = document.documentElement;",
  "    var height = Math.ceil(Math.max(root ? root.scrollHeight : 0, document.body ? document.body.scrollHeight : 0));",
  "    if (!isFinite(height) || height === shown) return;",
  "    shown = height;",
  "    send(\"__HEIGHT__\", { height: Math.max(0, Math.min(height, limit)) });",
  "  };",
  "  var soon = function () {",
  "    var settle = function () { widen(); report() };",
  "    if (window.requestAnimationFrame) window.requestAnimationFrame(settle);",
  "    else settle();",
  "  };",
  "  var widened = false;",
  "  var widen = function () {",
  "    if (widened) return;",
  "    var root = document.documentElement;",
  "    if (!root || !document.head) return;",
  "    var wide = Math.max(root.scrollWidth, document.body ? document.body.scrollWidth : 0);",
  "    if (!(wide > window.innerWidth + 1)) return;",
  "    var meta = document.querySelector('meta[name=\"viewport\"]');",
  "    if (!meta) {",
  "      meta = document.createElement(\"meta\");",
  "      meta.setAttribute(\"name\", \"viewport\");",
  "      document.head.appendChild(meta);",
  "    }",
  "    widened = true;",
  "    meta.setAttribute(\"content\", \"width=\" + wide);",
  "    report();",
  "  };",
  "  document.addEventListener(\"click\", function (event) {",
  "    var node = event.target;",
  "    while (node && node.nodeName !== \"A\") node = node.parentNode;",
  "    if (!node || typeof node.getAttribute !== \"function\") return;",
  "    var href = node.getAttribute(\"href\");",
  "    if (!href) return;",
  "    event.preventDefault();",
  "    send(\"__LINK__\", { href: String(href) });",
  "  }, true);",
  "  window.addEventListener(\"message\", function (event) {",
  "    var data = event.data;",
  "    if (!data || data.token !== token) return;",
  "    if (data.type === \"__FOLLOW__\") {",
  "      try { window.location.assign(String(data.href)) } catch (error) {}",
  "      return;",
  "    }",
  "    if (data.type === \"__REFLOW__\") soon();",
  "  });",
  "  if (window.ResizeObserver) {",
  "    var watcher = new ResizeObserver(soon);",
  "    watcher.observe(document.documentElement);",
  "    if (document.body) watcher.observe(document.body);",
  "  }",
  "  if (window.MutationObserver) {",
  "    new MutationObserver(soon).observe(document.documentElement, {",
  "      subtree: true, childList: true, attributes: true, characterData: true,",
  "    });",
  "  }",
  "  window.addEventListener(\"load\", function () { widen(); report() });",
  "  document.addEventListener(\"DOMContentLoaded\", function () { widen(); report() });",
  "  report();",
  "  soon();",
  "  window.setTimeout(report, 60);",
  "}());",
].join("\n")

const htmlHosts = new Map()
let htmlSeq = 0
let htmlListenWindow = null
const htmlLastHeight = new WeakMap()

function htmlWindow() {
  return typeof window === "undefined" ? null : window
}

function htmlDoc(host) {
  return host.ownerDocument ?? (typeof document === "undefined" ? null : document)
}

function htmlHarness(token) {
  return HTML_HARNESS.replace(/__TOKEN__/g, token).replace(/__LIMIT__/g, String(HTML_HEIGHT_LIMIT))
    .replace(/__HEIGHT__/g, HTML_HEIGHT_MESSAGE)
    .replace(/__LINK__/g, HTML_LINK_MESSAGE)
    .replace(/__FOLLOW__/g, HTML_FOLLOW_MESSAGE)
    .replace(/__REFLOW__/g, HTML_REFLOW_MESSAGE)
}

function htmlThemeValue(doc, name) {
  if (!doc || typeof doc.defaultView?.getComputedStyle !== "function") return ""
  let value = ""
  try {
    value = String(doc.defaultView.getComputedStyle(doc.documentElement)?.getPropertyValue(name) ?? "").trim()
  } catch {
    return ""
  }
  return HTML_CSS_VALUE.test(value) ? value : ""
}

function htmlTheme(doc) {
  const parts = []
  const surface = htmlThemeValue(doc, "--panel-2")
  const ink = htmlThemeValue(doc, "--fg")
  const font = htmlThemeValue(doc, "--font-sans")
  if (surface) parts.push(`background:${surface}`)
  if (ink) parts.push(`color:${ink}`)
  if (font) parts.push(`font-family:${font}`)
  if (!parts.length) return ""
  return `<style>html{${parts.join(";")}}</style>`
}

function htmlDocument(source, token, doc) {
  const matched = /^\s*<!doctype[^>]*>/i.exec(source)
  const opening = matched ? matched[0].trim().replace(/\s+/g, " ") : "<!doctype html>"
  const rest = matched ? source.slice(matched[0].length) : source
  const head =
    `<meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta http-equiv="Content-Security-Policy" content="${HTML_POLICY}">` +
    `<style>html,body{margin:0;padding:0}</style>` +
    htmlTheme(doc)
  return `${opening}\n${head}\n<script>${htmlHarness(token)}</script>\n${rest}`
}

function htmlNote(host, note) {
  const existing = typeof host.querySelector === "function" ? host.querySelector(".fence-note") : null
  if (existing) {
    existing.textContent = note
    return
  }
  const doc = htmlDoc(host)
  if (!doc) return
  const line = doc.createElement("p")
  line.className = HTML_NOTE_CLASS
  line.textContent = note
  host.insertBefore(line, host.firstChild ?? null)
}

function htmlDegrade(host, note) {
  host.setAttribute(HTML_STATE, "invalid")
  host.removeAttribute(HTML_TOKEN)
  host.removeAttribute(HTML_SRC)
  htmlNote(host, note)
}

function htmlPrune() {
  for (const [token, host] of htmlHosts) {
    if (!host.isConnected) htmlHosts.delete(token)
  }
}

function htmlFrame(host) {
  if (typeof host.querySelector !== "function") return null
  return host.querySelector("iframe")
}

function htmlFollow(host, frame, href) {
  const url = String(href ?? "").trim()
  if (!isSafeUrl(url)) return false
  const target = frame.contentWindow
  if (!target || typeof target.postMessage !== "function") return false
  target.postMessage({ type: HTML_FOLLOW_MESSAGE, token: String(host.getAttribute(HTML_TOKEN) ?? ""), href: url }, "*")
  return true
}

function htmlResize(frame, value) {
  const height = Math.round(Number(value))
  if (!Number.isFinite(height) || height < 0) return false
  const applied = Math.min(height, HTML_HEIGHT_LIMIT)
  if (htmlLastHeight.get(frame) === applied) return false
  htmlLastHeight.set(frame, applied)
  frame.style.height = `${applied}px`
  frame.setAttribute(HTML_MEASURED, "true")
  return true
}

function htmlMessage(event) {
  const data = event?.data
  if (!data || typeof data !== "object") return
  const token = String(data.token ?? "")
  const host = htmlHosts.get(token)
  if (!host) return
  const frame = htmlFrame(host)
  if (!frame) {
    htmlHosts.delete(token)
    return
  }
  if (!frame.contentWindow || event.source !== frame.contentWindow) return
  if (data.type === HTML_HEIGHT_MESSAGE) {
    htmlResize(frame, data.height)
    return
  }
  if (data.type === HTML_LINK_MESSAGE) htmlFollow(host, frame, data.href)
}

function htmlListen(win) {
  if (htmlListenWindow === win || typeof win.addEventListener !== "function") return
  win.addEventListener("message", htmlMessage)
  htmlListenWindow = win
}

function htmlReplaceSource(host, frame, doc) {
  const box = doc.createElement("div")
  box.className = "html-embed"
  box.appendChild(frame)
  const source = typeof host.querySelector === "function" ? host.querySelector("pre") : null
  if (source && typeof host.replaceChild === "function") {
    host.replaceChild(box, source)
    return
  }
  if (typeof host.appendChild === "function") host.appendChild(box)
}

export function htmlSandboxOk(value) {
  const tokens = String(value ?? "")
    .split(/\s+/)
    .filter((token) => token !== "")
  return tokens.length === 1 && tokens[0] === HTML_SANDBOX
}

export function htmlPaint(host) {
  if (!host || typeof host.getAttribute !== "function") return null
  if (!host.hasAttribute(HTML_SRC)) return null
  return htmlMount(host, String(host.getAttribute(HTML_SRC) ?? ""))
}

export function htmlMount(host, source) {
  if (!host || typeof host.getAttribute !== "function") return null
  const checked = htmlParse(String(source ?? ""))
  if (!checked.ok) {
    htmlDegrade(host, checked.note)
    return null
  }
  const doc = htmlDoc(host)
  if (!doc) return null
  htmlSeq += 1
  const token = `html-${htmlSeq}`
  const frame = doc.createElement("iframe")
  frame.className = HTML_FRAME_CLASS
  frame.setAttribute("sandbox", HTML_SANDBOX)
  frame.setAttribute("referrerpolicy", "no-referrer")
  frame.setAttribute("title", "内嵌 HTML")
  frame.srcdoc = htmlDocument(checked.source, token, doc)
  if (!htmlSandboxOk(frame.getAttribute("sandbox"))) {
    htmlDegrade(host, HTML_REFUSED_NOTE)
    return null
  }
  host.setAttribute(HTML_STATE, "ok")
  host.setAttribute(HTML_TOKEN, token)
  host.removeAttribute(HTML_SRC)
  htmlReplaceSource(host, frame, doc)
  htmlHosts.set(token, host)
  if (htmlHosts.size > HTML_CACHE_LIMIT) htmlPrune()
  const win = htmlWindow()
  if (win) htmlListen(win)
  return frame
}

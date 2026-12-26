import { t, onLocaleChange } from "./i18n.js"
import { htmlParse, isSafeUrl } from "./markdown.js"

const HTML_SRC = "data-html-src"
const HTML_STATE = "data-html-state"
const HTML_TOKEN = "data-html-token"
const HTML_SANDBOX = "allow-scripts"
const HTML_HEIGHT_MESSAGE = "ctrl-html-height"
const HTML_LINK_MESSAGE = "ctrl-html-link"
const HTML_ANCHOR_MESSAGE = "ctrl-html-anchor"
const HTML_ESCAPE_MESSAGE = "ctrl-html-escape"
const HTML_FOLLOW_MESSAGE = "ctrl-html-follow"
export const HTML_REFLOW_MESSAGE = "ctrl-preview-reflow"
const HTML_HEIGHT_LIMIT = 12000
const HTML_CACHE_LIMIT = 200
const HTML_NOTE_CLASS = "fence-note disclosure-label"
let HTML_REFUSED_NOTE = t("html.this-embedded-page-could-not-get-a-sandbox-s")
onLocaleChange(() => { HTML_REFUSED_NOTE = t("html.this-embedded-page-could-not-get-a-sandbox-s") })
const HTML_FRAME_CLASS = "html-frame"
const HTML_THEME_MESSAGE = "ctrl-html-theme"
const HTML_THEME_STYLE = "ctrl-html-theme-style"
const HTML_THEME_ATTRIBUTES = ["data-theme", "data-theme-mode", "data-palette"]
const HTML_EMBED_CLASS = "html-embed"
const HTML_MEASURED = "data-html-measured"
const HTML_FIT = "data-html-fit"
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
  "  var fit = __FIT__;",
  "  var shown = -1;",
  "  var shownWidth = -1;",
  "  var send = function (kind, body) {",
  "    try { parent.postMessage(Object.assign({ type: kind, token: token }, body), \"*\") } catch (error) {}",
  "  };",
  "  var memory = function () {",
  "    var data = {};",
  "    var keys = function () { return Object.keys(data) };",
  "    return {",
  "      get length() { return keys().length },",
  "      key: function (index) { var list = keys(); return index >= 0 && index < list.length ? list[index] : null },",
  "      getItem: function (key) { var name = String(key); return Object.prototype.hasOwnProperty.call(data, name) ? data[name] : null },",
  "      setItem: function (key, value) { data[String(key)] = String(value) },",
  "      removeItem: function (key) { delete data[String(key)] },",
  "      clear: function () { data = {} },",
  "    };",
  "  };",
  "  var shield = function (name) {",
  "    try {",
  "      var probe = window[name];",
  "      if (probe && typeof probe.getItem === \"function\") return;",
  "    } catch (error) {}",
  "    try {",
  "      Object.defineProperty(window, name, { configurable: true, enumerable: true, value: memory() });",
  "    } catch (error) {}",
  "  };",
  "  shield(\"localStorage\");",
  "  shield(\"sessionStorage\");",
  "  var extent = function () {",
  "    var root = document.documentElement;",
  "    var body = document.body;",
  "    var height = 0;",
  "    if (body) {",
  "      height = Math.max(Number(body.scrollHeight) || 0, Number(body.offsetHeight) || 0);",
  "      var style = null;",
  "      if (typeof window.getComputedStyle === \"function\") {",
  "        try { style = window.getComputedStyle(body) } catch (error) {}",
  "      }",
  "      if (style) {",
  "        var marginTop = parseFloat(style.marginTop);",
  "        var marginBottom = parseFloat(style.marginBottom);",
  "        if (isFinite(marginTop)) height += marginTop;",
  "        if (isFinite(marginBottom)) height += marginBottom;",
  "      }",
  "    } else if (root) {",
  "      height = Number(root.scrollHeight) || 0;",
  "    }",
  "    if (root) {",
  "      var scroll = Number(root.scrollHeight) || 0;",
  "      var client = Number(root.clientHeight) || 0;",
  "      if (scroll > client) height = Math.max(height, scroll);",
  "      if (height <= 0) height = scroll;",
  "    }",
  "    return height > 0 ? height : 0;",
  "  };",
  "  var report = function () {",
  "    var root = document.documentElement;",
  "    var wide = Math.ceil(root && root.clientWidth ? root.clientWidth : window.innerWidth ? window.innerWidth : 0);",
  "    if (!isFinite(wide) || wide <= 1) return;",
  "    var bar = 0;",
  "    if (fit && typeof window.innerHeight === \"number\" && root && typeof root.clientHeight === \"number\" && root.clientHeight > 0) {",
  "      var gap = Math.round(window.innerHeight - root.clientHeight);",
  "      if (isFinite(gap) && gap > 0 && gap <= 40) bar = gap;",
  "    }",
  "    var height = Math.ceil(extent() + bar);",
  "    if (!isFinite(height)) return;",
  "    if (height === shown && wide === shownWidth) return;",
  "    shown = height;",
  "    shownWidth = wide;",
  "    send(\"__HEIGHT__\", { height: Math.max(0, Math.min(height, limit)), width: wide });",
  "  };",
  "  var soon = function () {",
  "    if (window.requestAnimationFrame) window.requestAnimationFrame(report);",
  "    else report();",
  "  };",
  "  document.addEventListener(\"click\", function (event) {",
  "    var node = event.target;",
  "    while (node && node.nodeName !== \"A\") node = node.parentNode;",
  "    if (!node || typeof node.getAttribute !== \"function\") return;",
  "    var href = node.getAttribute(\"href\");",
  "    if (!href) return;",
  "    if (String(href).charAt(0) === \"#\") {",
  "      event.preventDefault();",
  "      var id = String(href).slice(1);",
  "      var target = null;",
  "      try {",
  "        target = id && typeof document.getElementById === \"function\" ? document.getElementById(id) : null;",
  "      } catch (error) {}",
  "      if (target && typeof target.getBoundingClientRect === \"function\") {",
  "        var top = target.getBoundingClientRect().top + (window.scrollY || 0);",
  "        send(\"__ANCHOR__\", { top: Math.max(0, Math.round(top)) });",
  "      }",
  "      return;",
  "    }",
  "    event.preventDefault();",
  "    send(\"__LINK__\", { href: String(href) });",
  "  }, true);",
  "  document.addEventListener(\"keydown\", function (event) {",
  "    if (!event || event.key !== \"Escape\") return;",
  "    send(\"__ESCAPE__\", {});",
  "  });",
  "  window.addEventListener(\"message\", function (event) {",
  "    var data = event.data;",
  "    if (!data || data.token !== token) return;",
  "    if (data.type === \"__THEME__\") {",
  "      var wear = document.getElementById(\"__STYLEID__\");",
  "      if (wear && data.css) wear.textContent = String(data.css);",
  "      return;",
  "    }",
  "    if (data.type === \"__FOLLOW__\") {",
  "      try { window.location.assign(String(data.href)) } catch (error) {}",
  "      return;",
  "    }",
  "    if (data.type === \"__REFLOW__\") report();",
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
  "  window.addEventListener(\"load\", function () { report() });",
  "  document.addEventListener(\"DOMContentLoaded\", function () { report() });",
  "  report();",
  "  soon();",
  "  window.setTimeout(report, 60);",
  "}());",
].join("\n")

const htmlHosts = new Map()
const htmlWatched = new WeakSet()
let htmlSeq = 0
let htmlListenWindow = null
const htmlLastHeight = new WeakMap()
const htmlRooms = new WeakMap()
const htmlLimits = new WeakMap()

function htmlWindow() {
  return typeof window === "undefined" ? null : window
}

function htmlDoc(host) {
  return host.ownerDocument ?? (typeof document === "undefined" ? null : document)
}

function htmlHarness(token, heightLimit, fit) {
  return HTML_HARNESS.replace(/__TOKEN__/g, token).replace(/__LIMIT__/g, String(heightLimit)).replace(/__FIT__/g, fit ? "true" : "false")
    .replace(/__HEIGHT__/g, HTML_HEIGHT_MESSAGE)
    .replace(/__LINK__/g, HTML_LINK_MESSAGE)
    .replace(/__ANCHOR__/g, HTML_ANCHOR_MESSAGE)
    .replace(/__ESCAPE__/g, HTML_ESCAPE_MESSAGE)
    .replace(/__FOLLOW__/g, HTML_FOLLOW_MESSAGE)
    .replace(/__REFLOW__/g, HTML_REFLOW_MESSAGE)
    .replace(/__THEME__/g, HTML_THEME_MESSAGE)
    .replace(/__STYLEID__/g, HTML_THEME_STYLE)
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

function htmlThemeCss(doc, withFont) {
  const parts = []
  const surface = htmlThemeValue(doc, "--panel-2")
  const ink = htmlThemeValue(doc, "--fg")
  if (surface) parts.push(`background:${surface}`)
  if (ink) parts.push(`color:${ink}`)
  if (withFont) {
    const font = htmlThemeValue(doc, "--font-sans")
    if (font) parts.push(`font-family:${font}`)
  }
  const extra = [
    ["--accent", "--ctrl-accent"],
    ["--code-bg", "--ctrl-code-bg"],
    ["--line", "--ctrl-line"],
    ["--line-strong", "--ctrl-line-strong"],
    ["--fg-muted", "--ctrl-fg-muted"],
  ]
    .map(([source, target]) => [target, htmlThemeValue(doc, source)])
    .filter(([, value]) => value !== "")
  if (extra.length) {
    if (surface) parts.push(`--ctrl-panel-2:${surface}`)
    if (ink) parts.push(`--ctrl-fg:${ink}`)
    for (const [target, value] of extra) parts.push(`${target}:${value}`)
  }
  if (!parts.length) return ""
  return `html{${parts.join(";")}}`
}

function htmlTheme(doc) {
  const css = htmlThemeCss(doc, true)
  if (!css) return ""
  return `<style id="${HTML_THEME_STYLE}">${css}</style>`
}

function htmlRepaint(doc) {
  const css = htmlThemeCss(doc, true)
  if (!css) return
  for (const host of htmlHosts.values()) {
    if (!host.isConnected) continue
    const token = String(host.getAttribute(HTML_TOKEN) ?? "")
    const target = htmlFrame(host)?.contentWindow ?? null
    if (!token || !target || typeof target.postMessage !== "function") continue
    target.postMessage({ type: HTML_THEME_MESSAGE, token, css }, "*")
  }
}

function htmlWatch(doc) {
  if (htmlWatched.has(doc)) return
  const view = doc?.defaultView ?? null
  const root = doc?.documentElement ?? null
  const Observer = view?.MutationObserver
  const watched = typeof Observer === "function" && Boolean(root)
  const media = view?.matchMedia?.("(prefers-color-scheme: dark)") ?? null
  if (!watched && !media) return
  htmlWatched.add(doc)
  if (watched) {
    const observer = new Observer(() => htmlRepaint(doc))
    observer.observe(root, { attributes: true, attributeFilter: HTML_THEME_ATTRIBUTES })
  }
  if (media) {
    const repaint = () => htmlRepaint(doc)
    if (typeof media.addEventListener === "function") media.addEventListener("change", repaint)
    else if (typeof media.addListener === "function") media.addListener(repaint)
  }
}

function htmlBaseStyle(fit) {
  if (!fit) return "html,body{margin:0;padding:0}"
  return "html,body{margin:0;padding:0}html{overflow-y:hidden!important;overflow-x:auto!important}body{overflow-y:visible!important;overflow-x:visible!important;overflow-wrap:break-word}"
}

function htmlDocument(source, token, doc, heightLimit, fit) {
  const matched = /^\s*<!doctype[^>]*>/i.exec(source)
  const opening = matched ? matched[0].trim().replace(/\s+/g, " ") : "<!doctype html>"
  const rest = matched ? source.slice(matched[0].length) : source
  const head =
    `<meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta http-equiv="Content-Security-Policy" content="${HTML_POLICY}">` +
    `<style>${htmlBaseStyle(fit === true)}</style>` +
    htmlTheme(doc)
  return `${opening}\n${head}\n<script>${htmlHarness(token, heightLimit, fit === true)}</script>\n${rest}`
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

function htmlScrollBox(host, frame, top) {
  const frameRect = frame.getBoundingClientRect?.()
  if (!frameRect) return false
  let node = host.parentElement
  const doc = htmlDoc(host)
  while (node && node !== doc?.body && node !== doc?.documentElement) {
    const view = node.ownerDocument?.defaultView ?? null
    const style = typeof view?.getComputedStyle === "function" ? view.getComputedStyle(node) : null
    const overflow = String(style?.overflowY ?? style?.getPropertyValue?.("overflow-y") ?? "")
    if (overflow === "auto" || overflow === "scroll") {
      node.scrollTop = Math.max(0, Number(node.scrollTop || 0) + frameRect.top - node.getBoundingClientRect().top + top)
      return true
    }
    node = node.parentElement
  }
  const view = doc?.defaultView ?? null
  if (!view || typeof view.scrollTo !== "function") return false
  view.scrollTo(0, Math.max(0, Number(view.scrollY || 0) + frameRect.top + top))
  return true
}

function htmlAnchor(host, frame, value) {
  const top = Math.round(Number(value))
  if (!Number.isFinite(top) || top < 0) return false
  return htmlScrollBox(host, frame, top)
}

function htmlEscape(host) {
  if (!host.closest?.(".preview-panel")) return false
  const doc = htmlDoc(host)
  if (!doc || typeof doc.dispatchEvent !== "function") return false
  const view = doc.defaultView ?? null
  const EventCtor =
    typeof view?.KeyboardEvent === "function"
      ? view.KeyboardEvent
      : typeof globalThis.KeyboardEvent === "function"
        ? globalThis.KeyboardEvent
        : null
  if (!EventCtor) return false
  doc.dispatchEvent(new EventCtor("keydown", { key: "Escape", bubbles: true, cancelable: true }))
  return true
}

function htmlHeightLimit(value) {
  if (value === undefined || value === null || value === "") return HTML_HEIGHT_LIMIT
  const cap = Math.round(Number(value))
  if (!Number.isFinite(cap) || cap < 0) return HTML_HEIGHT_LIMIT
  return cap
}

function htmlParent(node) {
  if (!node) return null
  return node.parentElement ?? node.parent ?? null
}

function htmlRoom(node) {
  let current = htmlParent(node)
  while (current) {
    const classes = current.classList
    const panel = classes && (typeof classes.contains === "function" ? classes.contains("preview-panel-body") : typeof classes.includes === "function" && classes.includes("preview-panel-body"))
    if (panel) {
      const rect = typeof current.getBoundingClientRect === "function" ? current.getBoundingClientRect() : null
      const measured = Math.round(Number(rect && rect.height ? rect.height : 0))
      if (Number.isFinite(measured) && measured > 0) return measured
      const client = Math.round(Number(current.clientHeight ?? 0))
      return Number.isFinite(client) && client > 0 ? client : 0
    }
    current = htmlParent(current)
  }
  return 0
}

function htmlResize(frame, value, fit) {
  const height = Math.round(Number(value))
  if (!Number.isFinite(height) || height < 0) return false
  const cap = htmlLimits.get(frame) ?? HTML_HEIGHT_LIMIT
  const room = fit === true ? htmlRoom(frame) : 0
  const applied = Math.min(Math.max(height, room), cap)
  htmlRooms.set(frame, room)
  if (htmlLastHeight.get(frame) === applied) return false
  htmlLastHeight.set(frame, applied)
  frame.style.height = `${applied}px`
  frame.setAttribute(HTML_MEASURED, "true")
  return true
}

export function htmlFit(host) {
  if (!host || typeof host.getAttribute !== "function") return false
  if (host.getAttribute(HTML_FIT) !== "true") return false
  const frame = htmlFrame(host)
  if (!frame || !frame.style) return false
  if (frame.style.width) frame.style.width = ""
  const last = htmlLastHeight.get(frame)
  const room = htmlRooms.get(frame)
  if (last !== undefined && room !== undefined && last === room) {
    const next = htmlRoom(frame)
    if (next > 0 && next !== room) {
      const cap = htmlLimits.get(frame) ?? HTML_HEIGHT_LIMIT
      const applied = Math.min(next, cap)
      htmlRooms.set(frame, next)
      htmlLastHeight.set(frame, applied)
      frame.style.height = `${applied}px`
    }
  }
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
    htmlResize(frame, data.height, host.getAttribute(HTML_FIT) === "true")
    return
  }
  if (data.type === HTML_LINK_MESSAGE) htmlFollow(host, frame, data.href)
  if (data.type === HTML_ANCHOR_MESSAGE) htmlAnchor(host, frame, data.top)
  if (data.type === HTML_ESCAPE_MESSAGE) htmlEscape(host)
}

function htmlListen(win) {
  if (htmlListenWindow === win || typeof win.addEventListener !== "function") return
  win.addEventListener("message", htmlMessage)
  htmlListenWindow = win
}

function htmlReplaceSource(host, frame, doc) {
  const box = doc.createElement("div")
  box.className = HTML_EMBED_CLASS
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

export function htmlMount(host, source, fit, limit, heightLimit) {
  if (!host || typeof host.getAttribute !== "function") return null
  const checked = htmlParse(String(source ?? ""), limit)
  if (!checked.ok) {
    htmlDegrade(host, checked.note)
    return null
  }
  const doc = htmlDoc(host)
  if (!doc) return null
  htmlSeq += 1
  const token = `html-${htmlSeq}`
  const heightCap = htmlHeightLimit(heightLimit)
  const frame = doc.createElement("iframe")
  frame.className = HTML_FRAME_CLASS
  frame.setAttribute("sandbox", HTML_SANDBOX)
  frame.setAttribute("referrerpolicy", "no-referrer")
  frame.setAttribute("title", t("html.embedded-html"))
  if (fit === true) {
    const room = htmlRoom(host)
    if (room > 0) frame.style.height = `${room}px`
  }
  frame.srcdoc = htmlDocument(checked.source, token, doc, heightCap, fit === true)
  if (!htmlSandboxOk(frame.getAttribute("sandbox"))) {
    htmlDegrade(host, HTML_REFUSED_NOTE)
    return null
  }
  host.setAttribute(HTML_STATE, "ok")
  host.setAttribute(HTML_TOKEN, token)
  host.removeAttribute(HTML_SRC)
  if (fit === true) host.setAttribute(HTML_FIT, "true")
  else host.removeAttribute(HTML_FIT)
  htmlReplaceSource(host, frame, doc)
  htmlHosts.set(token, host)
  htmlLimits.set(frame, heightCap)
  if (htmlHosts.size > HTML_CACHE_LIMIT) htmlPrune()
  const win = htmlWindow()
  if (win) htmlListen(win)
  htmlWatch(doc)
  return frame
}

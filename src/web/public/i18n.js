import zhCN from "./i18n/zh-CN.json" with { type: "json" }
import enUS from "./i18n/en-US.json" with { type: "json" }
import htmlMap from "./i18n/html-map.json" with { type: "json" }

const SUPPORTED_LOCALES = ["zh-CN", "en-US"]
const DEFAULT_LOCALE = "zh-CN"
const LOCALE_STORAGE_KEY = "ctrl-locale"
const SETTINGS_PATH = "/api/v1/settings"
const CATALOGS = { "zh-CN": zhCN, "en-US": enUS }
const PLURAL_RULES = new Map()
const missing = new Set()
const listeners = new Set()

const bootCached = readCachedLocale()
const bootDetected = typeof window !== "undefined" ? detectLocale(browserLanguages()) : DEFAULT_LOCALE
let currentLocale = bootCached !== "" ? bootCached : bootDetected
let ready = false
let pendingReady = Promise.resolve(DEFAULT_LOCALE)
let ensureStarted = false

function browserLanguages() {
  if (typeof navigator === "undefined") return []
  const list = Array.isArray(navigator.languages) && navigator.languages.length > 0 ? navigator.languages : [navigator.language]
  return list.filter((item) => typeof item === "string" && item !== "")
}

function normalizeLocale(raw) {
  const value = String(raw ?? "").trim()
  if (value === "") return ""
  const lower = value.toLowerCase().replace(/_/g, "-")
  if (lower === "zh" || lower.startsWith("zh-")) return "zh-CN"
  if (lower === "en" || lower.startsWith("en-")) return "en-US"
  return ""
}

function detectLocale(languages) {
  const list = typeof languages === "string" ? [languages] : Array.isArray(languages) ? languages : browserLanguages()
  for (const raw of list) {
    const hit = normalizeLocale(raw)
    if (hit !== "") return hit
  }
  return DEFAULT_LOCALE
}

function resolveLocale(settingValue, languages) {
  const fixed = normalizeLocale(settingValue)
  if (fixed !== "") return fixed
  return detectLocale(languages)
}

function readCachedLocale() {
  try {
    if (typeof window === "undefined" || !window.localStorage) return ""
    return normalizeLocale(window.localStorage.getItem(LOCALE_STORAGE_KEY))
  } catch {
    return ""
  }
}

function writeCachedLocale(locale) {
  try {
    if (typeof window === "undefined" || !window.localStorage) return
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale)
  } catch {}
}

function pluralForm(locale, count) {
  let rules = PLURAL_RULES.get(locale)
  if (rules === undefined) {
    try {
      rules = new Intl.PluralRules(locale)
    } catch {
      rules = new Intl.PluralRules(DEFAULT_LOCALE)
    }
    PLURAL_RULES.set(locale, rules)
  }
  return rules.select(count)
}

function catalogOf(locale) {
  return CATALOGS[locale] || CATALOGS[DEFAULT_LOCALE]
}

function lookup(locale, key) {
  const catalog = catalogOf(locale)
  const value = catalog[key]
  return typeof value === "string" ? value : undefined
}

function translateIn(locale, key, params) {
  const name = String(key ?? "")
  let template
  if (params && typeof params === "object" && typeof params.count === "number" && Number.isFinite(params.count)) {
    const form = pluralForm(locale, params.count)
    template = lookup(locale, `${name}.${form}`) ?? lookup(locale, `${name}.other`) ?? lookup(locale, name)
  } else {
    template = lookup(locale, name)
  }
  if (template === undefined) {
    const fallback = lookup(DEFAULT_LOCALE, name)
    if (fallback !== undefined) {
      if (locale !== DEFAULT_LOCALE) missing.add(name)
      template = fallback
    } else {
      missing.add(name)
      return name
    }
  }
  if (!params || typeof params !== "object") return template
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, token) => {
    if (Object.prototype.hasOwnProperty.call(params, token)) {
      const value = params[token]
      return value === undefined || value === null ? "" : String(value)
    }
    if (Array.isArray(params)) {
      const index = Number(token)
      if (Number.isInteger(index) && index >= 0 && index < params.length) {
        const value = params[index]
        return value === undefined || value === null ? "" : String(value)
      }
    }
    return ""
  })
}

function t(key, params) {
  return translateIn(currentLocale, key, params)
}

function hasTranslation(key, locale = currentLocale) {
  return lookup(locale, String(key)) !== undefined
}

function missingKeys() {
  return [...missing]
}

function clearMissingKeys() {
  missing.clear()
}

function escapeHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

function parseParams(node) {
  const raw = node.getAttribute("data-i18n-params")
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" ? parsed : undefined
  } catch {
    return undefined
  }
}

function setElementText(node, text) {
  if (!node) return
  const children = node.children
  if (!children || children.length === 0) {
    node.textContent = text
    return
  }
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 3 && String(child.nodeValue ?? "").trim() !== "") {
      child.nodeValue = text
      return
    }
  }
  node.appendChild(node.ownerDocument.createTextNode(text))
}

const ATTRIBUTE_BINDINGS = [
  ["data-i18n-aria-label", "aria-label"],
  ["data-i18n-title", "title"],
  ["data-i18n-placeholder", "placeholder"],
  ["data-i18n-alt", "alt"],
  ["data-i18n-data-label", "data-label"],
  ["data-i18n-data-prompt", "data-prompt"],
]

const staticTextNodes = []
const staticAttrNodes = []
let staticCollected = false

const STATIC_ATTRS = ["aria-label", "title", "placeholder", "data-label", "data-prompt"]

function collectStaticTranslations() {
  if (staticCollected || typeof document === "undefined" || !document.body || document.readyState === "loading") return
  staticCollected = true
  const texts = htmlMap && htmlMap.text ? htmlMap.text : {}
  const attrs = htmlMap && htmlMap.attrs ? htmlMap.attrs : {}
  if (typeof document.createTreeWalker === "function") {
    try {
      const walker = document.createTreeWalker(document.body, 4)
      let node = walker.nextNode()
      while (node) {
        const value = typeof node.nodeValue === "string" ? node.nodeValue : ""
        const trimmed = value.trim()
        const key = Object.prototype.hasOwnProperty.call(texts, trimmed) ? texts[trimmed] : ""
        const parent = node.parentNode
        const tag = parent && parent.tagName ? String(parent.tagName).toUpperCase() : ""
        if (key !== "" && tag !== "SCRIPT" && tag !== "STYLE") {
          const at = value.indexOf(trimmed)
          staticTextNodes.push({ node, key, lead: value.slice(0, at), tail: value.slice(at + trimmed.length) })
        }
        node = walker.nextNode()
      }
    } catch {}
  }
  if (typeof document.body.querySelectorAll === "function") {
    for (const el of document.body.querySelectorAll("*")) {
      for (const attr of STATIC_ATTRS) {
        const bucket = attrs[attr]
        if (!bucket) continue
        const value = typeof el.getAttribute === "function" ? el.getAttribute(attr) : null
        if (typeof value !== "string" || !Object.prototype.hasOwnProperty.call(bucket, value)) continue
        staticAttrNodes.push({ node: el, attr, key: bucket[value] })
      }
    }
  }
}

function applyStaticTranslations() {
  for (const entry of staticTextNodes) {
    const next = `${entry.lead}${t(entry.key)}${entry.tail}`
    if (entry.node.nodeValue !== next) entry.node.nodeValue = next
  }
  for (const entry of staticAttrNodes) {
    if (typeof entry.node.setAttribute === "function") entry.node.setAttribute(entry.attr, t(entry.key))
  }
}

function applyTranslations(root) {
  if (typeof document === "undefined") return
  collectStaticTranslations()
  applyStaticTranslations()
  const scope = root && typeof root.querySelectorAll === "function" ? root : document
  const textNodes = scope.querySelectorAll("[data-i18n]")
  for (const node of textNodes) {
    const key = node.getAttribute("data-i18n")
    if (!key) continue
    setElementText(node, t(key, parseParams(node)))
  }
  for (const [attr, target] of ATTRIBUTE_BINDINGS) {
    const nodes = scope.querySelectorAll(`[${attr}]`)
    for (const node of nodes) {
      const key = node.getAttribute(attr)
      if (!key) continue
      node.setAttribute(target, t(key, parseParams(node)))
    }
  }
}

function persistLocale(locale) {
  writeCachedLocale(locale)
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = locale
  }
}

function notify(locale) {
  for (const listener of [...listeners]) {
    try {
      listener(locale)
    } catch {}
  }
}

function setLocaleInternal(locale, persist) {
  const next = normalizeLocale(locale)
  const chosen = next === "" ? DEFAULT_LOCALE : next
  const changed = chosen !== currentLocale
  currentLocale = chosen
  if (persist) persistLocale(chosen)
  if (typeof document !== "undefined" && document.documentElement && document.documentElement.lang !== chosen) {
    document.documentElement.lang = chosen
  }
  if (typeof document !== "undefined") applyTranslations(document)
  if (changed) notify(chosen)
  return currentLocale
}

function setLocale(locale) {
  const next = normalizeLocale(locale)
  if (next === "") return currentLocale
  return setLocaleInternal(next, true)
}

function applyLanguageSetting(value) {
  const raw = value === undefined || value === null || String(value).trim() === "" ? "auto" : value
  const resolved = resolveLocale(raw, browserLanguages())
  const result = setLocaleInternal(resolved, true)
  ready = true
  return result
}

async function fetchLanguageSetting() {
  if (typeof window === "undefined" || typeof fetch !== "function") return undefined
  try {
    const init = { headers: { accept: "application/json" }, credentials: "same-origin" }
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") init.signal = AbortSignal.timeout(5000)
    const response = await fetch(SETTINGS_PATH, init)
    if (!response.ok) return undefined
    const data = await response.json()
    const list = data && Array.isArray(data.settings) ? data.settings : []
    const setting = list.find((item) => item && item.key === "language")
    return setting ? String(setting.value ?? "") : undefined
  } catch {
    return undefined
  }
}

function ensureLocale() {
  if (ready) return Promise.resolve(currentLocale)
  if (ensureStarted) return pendingReady
  ensureStarted = true
  const cached = readCachedLocale()
  const fallback = typeof window !== "undefined" ? detectLocale(browserLanguages()) : DEFAULT_LOCALE
  const initial = cached !== "" ? cached : fallback
  setLocaleInternal(initial, false)
  pendingReady = fetchLanguageSetting().then((settingValue) => {
    if (settingValue !== undefined) {
      const resolved = resolveLocale(settingValue, browserLanguages())
      setLocaleInternal(resolved, settingValue !== "auto" || cached !== "")
    } else if (cached === "") {
      setLocaleInternal(fallback, false)
    }
    ready = true
    return currentLocale
  })
  return pendingReady
}

function localeReady() {
  return ensureLocale()
}

function onLocaleChange(listener) {
  if (typeof listener !== "function") return () => {}
  listeners.add(listener)
  try {
    listener(currentLocale)
  } catch {}
  return () => {
    listeners.delete(listener)
  }
}

function formatNumber(value, options) {
  const amount = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(amount)) return String(value ?? "")
  try {
    return new Intl.NumberFormat(currentLocale, options).format(amount)
  } catch {
    return String(amount)
  }
}

function formatDateTime(value, options) {
  const date = value instanceof Date ? value : new Date(typeof value === "number" ? value : String(value ?? ""))
  if (Number.isNaN(date.getTime())) return ""
  const config = options || { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }
  try {
    return new Intl.DateTimeFormat(currentLocale, config).format(date)
  } catch {
    return date.toISOString()
  }
}

if (typeof document !== "undefined" && document.documentElement) document.documentElement.lang = currentLocale

if (typeof document !== "undefined" && document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => applyTranslations(document), { once: true })
}

export {
  SUPPORTED_LOCALES,
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  normalizeLocale,
  detectLocale,
  resolveLocale,
  getLocale,
  setLocale,
  applyLanguageSetting,
  ensureLocale,
  localeReady,
  t,
  hasTranslation,
  missingKeys,
  clearMissingKeys,
  onLocaleChange,
  applyTranslations,
  formatNumber,
  formatDateTime,
  escapeHtml,
}

function getLocale() {
  return currentLocale
}

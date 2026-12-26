import { DEFAULT_LOCALE, translate, translation, translationKeys, type Locale } from "./i18n.ts"

export interface LocalizedServerError {
  code: string
  message: string
  params?: string[]
}

interface ErrorRule {
  code: string
  pattern: RegExp
}

const ERROR_RULES: readonly ErrorRule[] = [
  { code: "settings.unknown", pattern: /^unknown setting: ([\s\S]+)$/ },
  { code: "settings.notInteger", pattern: /^setting ([\s\S]+) is not an integer$/ },
  { code: "settings.mustBeInteger", pattern: /^([\s\S]+) must be an integer$/ },
  { code: "settings.mustBeOneOf", pattern: /^([\s\S]+) must be one of: ([\s\S]+)$/ },
  { code: "settings.mustBeString", pattern: /^([\s\S]+) must be a string$/ },
  { code: "settings.valuesMustBeObject", pattern: /^values must be an object mapping setting keys to values$/ },
  { code: "settings.dbUnavailable", pattern: /^memory database unavailable$/ },
  { code: "auth.invalidToken", pattern: /^invalid token$/ },
  { code: "auth.unauthorized", pattern: /^unauthorized$/ },
  { code: "http.invalidJson", pattern: /^invalid JSON request body$/ },
  { code: "http.bodyMustBeObject", pattern: /^request body must be a JSON object$/ },
  { code: "http.methodNotAllowed", pattern: /^method not allowed$/ },
  { code: "http.bodyTooLarge", pattern: /^request body too large \(limit (\d+) bytes\)$/ },
  { code: "onboarding.status", pattern: /^status must be pending, completed or skipped$/ },
  { code: "onboarding.step", pattern: /^step must be welcome, provider, preferences or first-message$/ },
  { code: "onboarding.providerSkipped", pattern: /^providerSkipped must be a boolean$/ },
  { code: "devModeBoolean", pattern: /^devMode must be a boolean$/ },
  { code: "pausedBoolean", pattern: /^paused must be a boolean$/ },
  { code: "daysRange", pattern: /^days must be an integer between 1 and (\d+)$/ },
]

interface TemplateMatcher {
  key: string
  zh: string
  regex: RegExp
  tokens: string[]
  weight: number
}

let matchers: TemplateMatcher[] | undefined

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function buildMatchers(): TemplateMatcher[] {
  if (matchers !== undefined) return matchers
  const list: TemplateMatcher[] = []
  for (const key of translationKeys(DEFAULT_LOCALE)) {
    if (!key.startsWith("server.")) continue
    const zh = translation(DEFAULT_LOCALE, key)
    if (zh === undefined || zh === "") continue
    let pattern = ""
    let last = 0
    const placeholder = /\{(\d+)\}/g
    let match: RegExpExecArray | null
    const tokens: string[] = []
    while ((match = placeholder.exec(zh)) !== null) {
      pattern += escapeRegex(zh.slice(last, match.index))
      pattern += "([\\s\\S]*?)"
      tokens.push(match[1])
      last = match.index + match[0].length
    }
    pattern += escapeRegex(zh.slice(last))
    list.push({ key, zh, regex: new RegExp(`^${pattern}$`, "u"), tokens, weight: zh.replace(/\{\d+\}/g, "").length })
  }
  list.sort((left, right) => right.weight - left.weight || left.key.localeCompare(right.key))
  matchers = list
  return list
}

function localizeParam(value: string, locale: Locale, depth: number): string {
  if (depth <= 0) return value
  const nested = localizeTemplate(value, locale, depth - 1)
  if (nested !== undefined) return nested.message
  if (value.startsWith("（") && value.endsWith("）")) {
    const inner = localizeTemplate(value.slice(1, -1), locale, depth - 1)
    if (inner !== undefined) return ` (${inner.message})`
  }
  return value
}

const LIMIT_EXCEEDED = /^([\s\S]*?) 当前 (\d+) ([^，]+)，超过上限（提示上限 (\d+) [^，]+，实际可接受至 (\d+) [^；]+；超出 (\d+) [^）]+）（has \d+ ([^,]+), hint max \d+, hard max \d+）；([\s\S]*)$/u

function localizeLimitMessage(message: string, locale: Locale, depth: number): LocalizedServerError | undefined {
  const match = LIMIT_EXCEEDED.exec(message)
  if (match === null) return undefined
  const label = match[1] ?? ""
  const current = match[2] ?? ""
  const englishUnit = match[7] ?? ""
  const nominal = match[4] ?? ""
  const hard = match[5] ?? ""
  const over = match[6] ?? ""
  const tail = match[8] ?? ""
  let fix = tail
  let detail = ""
  if (localizeTemplate(tail, locale, depth - 1) === undefined) {
    let split = -1
    for (let index = tail.lastIndexOf("（"); index >= 0; index = tail.lastIndexOf("（", index - 1)) {
      const fixCandidate = tail.slice(0, index)
      if (localizeTemplate(fixCandidate, locale, depth - 1) !== undefined) {
        split = index
        break
      }
      if (index === 0) break
    }
    if (split >= 0) {
      fix = tail.slice(0, split)
      detail = localizeParam(tail.slice(split), locale, depth)
      const translatedFix = localizeTemplate(fix, locale, depth - 1)
      if (translatedFix !== undefined) fix = translatedFix.message
    }
  } else {
    const translatedFix = localizeTemplate(fix, locale, depth - 1)
    if (translatedFix !== undefined) fix = translatedFix.message
  }
  const translated = translate(locale, "server.limit-exceeded", {
    "0": label,
    "1": current,
    "2": englishUnit,
    "3": nominal,
    "4": hard,
    "5": over,
    "6": `${fix}${detail}`,
  })
  if (translated === "server.limit-exceeded") return undefined
  return { code: "server.limit-exceeded", message: translated, params: [label, current, englishUnit, nominal, hard, over, `${fix}${detail}`] }
}

function localizeTemplate(message: string, locale: Locale, depth: number): LocalizedServerError | undefined {
  if (locale !== "en-US") return undefined
  if (depth > 0) {
    const limit = localizeLimitMessage(message, locale, depth)
    if (limit !== undefined) return limit
  }
  for (const entry of buildMatchers()) {
    const match = entry.regex.exec(message)
    if (match === null) continue
    const params: Record<string, string> = {}
    entry.tokens.forEach((token, index) => {
      const captured = match[index + 1] ?? ""
      if (!(token in params)) params[token] = localizeParam(captured, locale, depth)
    })
    const translated = translate(locale, entry.key, params)
    if (translated === entry.key) continue
    const list = Object.keys(params).sort((left, right) => Number(left) - Number(right)).map((key) => params[key] ?? "")
    return { code: entry.key, message: translated, params: list }
  }
  return undefined
}

export function localizeServerText(message: string, locale: Locale): string {
  if (locale !== "en-US") return message
  const localized = localizeTemplate(message, locale, 2)
  return localized === undefined ? message : localized.message
}

export function localizeServerError(message: string, locale: Locale): LocalizedServerError | undefined {
  for (const rule of ERROR_RULES) {
    const match = rule.pattern.exec(message)
    if (match === null) continue
    const params = match.slice(1).map((part) => part)
    const key = `error.${rule.code}`
    const translated = translate(locale, key, params)
    if (translated === key) continue
    return { code: rule.code, message: translated, params }
  }
  return localizeTemplate(message, locale, 2)
}

export function localizeErrorPayload(value: unknown, locale: Locale): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value
  const record = value as Record<string, unknown>
  if (typeof record.error !== "string") return value
  const localized = localizeServerError(record.error, locale)
  if (localized === undefined) return value
  const next: Record<string, unknown> = { ...record, error: localized.message }
  if (typeof next.code !== "string" || next.code === "") next.code = localized.code
  if (localized.params !== undefined && localized.params.length > 0 && next.params === undefined) next.params = localized.params
  return next
}

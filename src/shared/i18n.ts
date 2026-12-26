import zhCN from "../web/public/i18n/zh-CN.json" with { type: "json" }
import enUS from "../web/public/i18n/en-US.json" with { type: "json" }

export type Locale = "zh-CN" | "en-US"

export const SUPPORTED_LOCALES: readonly Locale[] = ["zh-CN", "en-US"]

export const DEFAULT_LOCALE: Locale = "zh-CN"

const CATALOGS: Record<Locale, Record<string, string>> = {
  "zh-CN": zhCN as Record<string, string>,
  "en-US": enUS as Record<string, string>,
}

const PLURAL_RULES = new Map<Locale, Intl.PluralRules>()

let runtimeLocale: Locale = DEFAULT_LOCALE

export function setRuntimeLocale(locale: Locale): void {
  runtimeLocale = locale
}

export function runtimeText(zh: string, key: string, params?: Record<string, unknown> | unknown[]): string {
  if (runtimeLocale === DEFAULT_LOCALE) return zh
  const translated = translate(runtimeLocale, key, params)
  return translated === key ? zh : translated
}

export function normalizeLocale(raw: unknown): Locale | undefined {
  const value = String(raw ?? "").trim()
  if (value === "") return undefined
  const lower = value.toLowerCase().replace(/_/g, "-")
  if (lower === "zh" || lower.startsWith("zh-")) return "zh-CN"
  if (lower === "en" || lower.startsWith("en-")) return "en-US"
  return undefined
}

export function localeFromAcceptLanguage(raw: string | string[] | undefined): Locale | undefined {
  const header = Array.isArray(raw) ? raw.join(",") : raw
  if (typeof header !== "string" || header.trim() === "") return undefined
  const ranked: Array<{ locale: Locale; q: number; order: number }> = []
  header.split(",").forEach((part, order) => {
    const pieces = part.trim().split(";")
    const tag = pieces[0]?.trim() ?? ""
    const locale = normalizeLocale(tag)
    if (locale === undefined) return
    let q = 1
    for (const piece of pieces.slice(1)) {
      const match = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(piece)
      if (match === null) continue
      const parsed = Number(match[1])
      if (Number.isFinite(parsed)) q = parsed
    }
    if (q <= 0) return
    ranked.push({ locale, q, order })
  })
  if (ranked.length === 0) return undefined
  ranked.sort((left, right) => right.q - left.q || left.order - right.order)
  return ranked[0].locale
}

export function requestLocale(request: { headers?: Record<string, string | string[] | undefined> } | undefined): Locale {
  const header = request?.headers?.["accept-language"]
  return localeFromAcceptLanguage(header) ?? DEFAULT_LOCALE
}

export function responseLocale(response: { req?: { headers?: Record<string, string | string[] | undefined> } } | undefined): Locale {
  return requestLocale(response?.req)
}

function catalogOf(locale: Locale): Record<string, string> {
  return CATALOGS[locale] ?? CATALOGS[DEFAULT_LOCALE]
}

function pluralForm(locale: Locale, count: number): string {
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

function lookup(locale: Locale, key: string): string | undefined {
  const value = catalogOf(locale)[key]
  return typeof value === "string" ? value : undefined
}

export function hasTranslation(locale: Locale, key: string): boolean {
  return lookup(locale, key) !== undefined
}

export function translationKeys(locale: Locale = DEFAULT_LOCALE): string[] {
  return Object.keys(catalogOf(locale))
}

export function translation(locale: Locale, key: string): string | undefined {
  return lookup(locale, key)
}

export function translate(locale: Locale, key: string, params?: Record<string, unknown> | unknown[]): string {
  const name = String(key ?? "")
  let template: string | undefined
  const countParam = !Array.isArray(params) && params && typeof params.count === "number" && Number.isFinite(params.count) ? params.count : undefined
  if (countParam !== undefined) {
    const form = pluralForm(locale, countParam)
    template = lookup(locale, `${name}.${form}`) ?? lookup(locale, `${name}.other`) ?? lookup(locale, name)
  } else {
    template = lookup(locale, name)
  }
  if (template === undefined) template = lookup(DEFAULT_LOCALE, name)
  if (template === undefined) return name
  if (params === undefined) return template
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, token: string) => {
    if (!Array.isArray(params) && Object.prototype.hasOwnProperty.call(params, token)) {
      const value = (params as Record<string, unknown>)[token]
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

export function localizeSettingCopy(
  setting: { key: string; label: string; notes: string; unit?: string },
  locale: Locale,
): { label: string; notes: string; unit?: string } {
  const label = lookup(locale, `setting.${setting.key}.label`)
  const notes = lookup(locale, `setting.${setting.key}.notes`)
  const unit = setting.unit === undefined ? undefined : lookup(locale, `setting.${setting.key}.unit`)
  const result: { label: string; notes: string; unit?: string } = {
    label: label ?? setting.label,
    notes: notes ?? setting.notes,
  }
  if (setting.unit !== undefined) result.unit = unit ?? setting.unit
  return result
}

export interface LocalizedError {
  code: string
  message: string
  params?: Record<string, string>
}

export function errorMessage(locale: Locale, code: string, params?: Record<string, string>): string {
  const key = `error.${code}`
  const message = translate(locale, key, params)
  return message === key ? "" : message
}

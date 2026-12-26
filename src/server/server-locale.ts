import { getSetting } from "../settings/settings.ts"
import { DEFAULT_LOCALE, normalizeLocale, translate, type Locale } from "../shared/i18n.ts"

function systemLocale(): Locale | undefined {
  const raw = process.env.CTRL_LOCALE ?? process.env.LC_ALL ?? process.env.LC_MESSAGES ?? process.env.LANG ?? ""
  return normalizeLocale(raw)
}

export function configuredLocale(): Locale {
  try {
    const setting = getSetting("language")
    if (setting === "auto") return systemLocale() ?? DEFAULT_LOCALE
    return normalizeLocale(setting) ?? DEFAULT_LOCALE
  } catch {
    return DEFAULT_LOCALE
  }
}

export function configuredText(zh: string, key: string, params?: Record<string, unknown> | unknown[]): string {
  const locale = configuredLocale()
  if (locale === DEFAULT_LOCALE) return zh
  const translated = translate(locale, key, params)
  return translated === key ? zh : translated
}

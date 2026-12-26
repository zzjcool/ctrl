import zhCN from "../../src/web/public/i18n/zh-CN.json" with { type: "json" }

function formatSnippet(template: string, params: unknown): string {
  if (!params || typeof params !== "object") return template
  const record = params as Record<string, unknown>
  if (typeof record.count === "number" && Number.isFinite(record.count)) {
    const plural = record.count === 1 ? "one" : "other"
    const formKey = `${template}.${plural}`
    const form = (zhCN as Record<string, string>)[formKey]
    if (typeof form === "string") template = form
  }
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, token: string) => {
    if (Object.prototype.hasOwnProperty.call(record, token)) {
      const value = record[token]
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

export function installSnippetT(): void {
  const scope = globalThis as unknown as Record<string, unknown>
  scope.onLocaleChange = (): (() => void) => () => {}
  scope.ensureLocale = (): Promise<string> => Promise.resolve("zh-CN")
  scope.getLocale = (): string => "zh-CN"
  scope.hasTranslation = (key: string): boolean => Object.prototype.hasOwnProperty.call(zhCN, key)
  scope.t = (key: string, params?: unknown): string => {
    const template = (zhCN as Record<string, string>)[key]
    if (typeof template !== "string") return key
    return formatSnippet(template, params)
  }
  scope.tr = scope.t
}

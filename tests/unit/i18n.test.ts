import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { localizeCapabilityPayload } from "../../src/server/api-i18n.ts"
import { localizeMetricsPayload, localizeNotes, localizeObserveReport, localizeSeriesLabels } from "../../src/server/observe-i18n.ts"
import { localeFromAcceptLanguage, normalizeLocale, requestLocale, responseLocale, translate } from "../../src/shared/i18n.ts"
import { localizeErrorPayload, localizeServerError, localizeServerText } from "../../src/shared/error-i18n.ts"
import { SETTING_SPECS } from "../../src/settings/registry.ts"
const i18n = await import(new URL("../../src/web/public/i18n.js", import.meta.url).href) as Record<string, (...args: any[]) => any>
const feNormalize = i18n.normalizeLocale
const detectLocale = i18n.detectLocale
const resolveLocale = i18n.resolveLocale
const setLocale = i18n.setLocale
const t = i18n.t
const missingKeys = i18n.missingKeys
const clearMissingKeys = i18n.clearMissingKeys
const escapeHtml = i18n.escapeHtml
const formatNumber = i18n.formatNumber
const onLocaleChange = i18n.onLocaleChange
const applyLanguageSetting = i18n.applyLanguageSetting
const getLocale = i18n.getLocale

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const publicDir = path.join(repoRoot, "src", "web", "public")
const readJson = (name: string): Record<string, unknown> => JSON.parse(readFileSync(path.join(publicDir, "i18n", name), "utf8"))
const zh = readJson("zh-CN.json") as Record<string, string>
const en = readJson("en-US.json") as Record<string, string>
const htmlMap = readJson("html-map.json") as { text: Record<string, string>; attrs: Record<string, Record<string, string>> }

function placeholders(value: string): string[] {
  return [...value.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((match) => match[1] ?? "").sort()
}

test("zh-CN and en-US catalogs keep the same keys, placeholders and non-empty copy", () => {
  const zhKeys = Object.keys(zh).sort()
  const enKeys = Object.keys(en).sort()
  assert.deepEqual(enKeys, zhKeys, "the two locale catalogs must stay in lockstep")
  for (const key of zhKeys) {
    assert.equal(typeof zh[key], "string", `${key} has a zh-CN string`)
    assert.equal(typeof en[key], "string", `${key} has an en-US string`)
    assert.ok(String(zh[key]).length > 0, `${key} has zh-CN copy`)
    assert.ok(String(en[key]).length > 0, `${key} has en-US copy`)
    assert.deepEqual(placeholders(String(en[key])), placeholders(String(zh[key])), `${key} keeps the same params in both locales`)
  }
})

test("en-US contains no Chinese copy beyond the language name", () => {
  const allowed = new Set(["language.zh-CN"])
  const cjk = /[\u3400-\u9fff]/u
  for (const [key, value] of Object.entries(en)) {
    if (allowed.has(key)) continue
    assert.equal(cjk.test(value), false, `${key} still carries Chinese text: ${value}`)
  }
})

test("static HTML translation map resolves every copy and attribute key in both catalogs", () => {
  for (const [source, key] of Object.entries(htmlMap.text)) {
    assert.equal(typeof zh[key], "string", `text ${source} maps to a real zh-CN key`)
    assert.equal(typeof en[key], "string", `text ${source} maps to a real en-US key`)
  }
  for (const [attr, bucket] of Object.entries(htmlMap.attrs)) {
    for (const [source, key] of Object.entries(bucket)) {
      assert.equal(typeof zh[key], "string", `${attr} ${source} maps to a real zh-CN key`)
      assert.equal(typeof en[key], "string", `${attr} ${source} maps to a real en-US key`)
    }
  }
})

test("settings registry copy is fully translatable and zh-CN stays the source language", () => {
  for (const spec of SETTING_SPECS) {
    assert.equal(zh[`setting.${spec.key}.label`], spec.label, `${spec.key} keeps its zh-CN label`)
    assert.equal(zh[`setting.${spec.key}.notes`], spec.notes, `${spec.key} keeps its zh-CN notes`)
    assert.equal(typeof en[`setting.${spec.key}.label`], "string", `${spec.key} has an English label`)
    assert.equal(typeof en[`setting.${spec.key}.notes`], "string", `${spec.key} has English notes`)
    if (spec.unit !== undefined) assert.equal(typeof en[`setting.${spec.key}.unit`], "string", `${spec.key} has an English unit`)
  }
  const language = SETTING_SPECS.find((spec) => spec.key === "language")
  assert.ok(language !== undefined, "language is a registered setting")
  assert.equal(language.kind, "enum")
  assert.deepEqual(language.options, ["auto", "zh-CN", "en-US"])
  assert.equal(language.fallback(), "auto")
})

test("frontend locale helpers normalize, detect and interpolate", () => {
  assert.equal(feNormalize("zh"), "zh-CN")
  assert.equal(feNormalize("zh-Hant-TW"), "zh-CN")
  assert.equal(feNormalize("en_GB"), "en-US")
  assert.equal(feNormalize("fr-FR"), "")
  assert.equal(detectLocale(["fr-FR", "en-GB"]), "en-US")
  assert.equal(detectLocale(["fr-FR"]), "zh-CN")
  assert.equal(detectLocale(["zh-CN"]), "zh-CN")
  assert.equal(detectLocale(["en-US"]), "en-US")
  assert.equal(resolveLocale("auto", ["en-US"]), "en-US")
  assert.equal(resolveLocale("auto", ["zh-CN"]), "zh-CN")
  assert.equal(resolveLocale("auto", ["fr-FR"]), "zh-CN")
  assert.equal(resolveLocale("zh-CN", ["en-US"]), "zh-CN")
  assert.equal(resolveLocale("en-US", ["zh-CN"]), "en-US")
  clearMissingKeys()
  setLocale("zh-CN")
  assert.equal(t("focus.answer"), "回答")
  setLocale("en-US")
  assert.equal(getLocale(), "en-US")
  assert.equal(t("focus.answer"), "Answer")
  assert.equal(t("focus.0-items", [3]), "3 items")
  assert.equal(t("settings.must-be-between-0-and-1", [1, 2]), "Must be between 1 and 2")
  assert.equal(t("missing.key"), "missing.key")
  assert.deepEqual(missingKeys(), ["missing.key"])
  clearMissingKeys()
  assert.equal(escapeHtml(`<a href="x">&'`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;")
  assert.equal(formatNumber(1234567.5), "1,234,567.5")
})

test("frontend locale changes notify listeners and applyLanguageSetting accepts auto", () => {
  const seen: string[] = []
  const off = onLocaleChange((locale: string) => seen.push(locale))
  applyLanguageSetting("zh-CN")
  assert.equal(getLocale(), "zh-CN")
  applyLanguageSetting("en-US")
  assert.equal(getLocale(), "en-US")
  assert.ok(seen.includes("zh-CN") || seen.includes("en-US"))
  off()
  const before = seen.length
  setLocale("zh-CN")
  assert.equal(seen.length, before, "an unsubscribed listener stops receiving locale changes")
  setLocale("zh-CN")
  assert.equal(t("focus.answer"), "回答")
})

test("shared locale parsing follows Accept-Language q ordering and falls back to zh-CN", () => {
  assert.equal(normalizeLocale("zh_CN"), "zh-CN")
  assert.equal(normalizeLocale("EN-us"), "en-US")
  assert.equal(normalizeLocale("ja-JP"), undefined)
  assert.equal(localeFromAcceptLanguage("fr-FR, en-US;q=0.8, zh-CN;q=0.7"), "en-US")
  assert.equal(localeFromAcceptLanguage("zh-CN;q=0.4, en-US;q=0.9"), "en-US")
  assert.equal(localeFromAcceptLanguage("en-US;q=0, zh-CN;q=0.5"), "zh-CN")
  assert.equal(localeFromAcceptLanguage("fr-FR"), undefined)
  assert.equal(localeFromAcceptLanguage(""), undefined)
  assert.equal(requestLocale({ headers: { "accept-language": "en-US" } }), "en-US")
  assert.equal(requestLocale({ headers: {} }), "zh-CN")
  assert.equal(requestLocale(undefined), "zh-CN")
  assert.equal(responseLocale({ req: { headers: { "accept-language": "en-US" } } }), "en-US")
  assert.equal(responseLocale(undefined), "zh-CN")
  assert.equal(translate("en-US", "focus.0-items", [2]), "2 items")
  assert.equal(translate("zh-CN", "focus.0-items", [2]), "2 项")
})

test("backend server errors localize static and templated Chinese messages", () => {
  assert.equal(localizeServerText("请填写接入点名称", "zh-CN"), "请填写接入点名称")
  assert.equal(localizeServerText("请填写接入点名称", "en-US"), "Endpoint name is required")
  assert.equal(localizeServerText("名称不能超过 64 个字符", "en-US"), "Name must not exceed 64 characters")
  assert.equal(localizeServerText("缺少 /tmp/dist：不存在", "en-US"), "Missing /tmp/dist: 不存在")
  assert.equal(localizeServerText("无法执行：boom", "en-US"), "Cannot execute: boom")
  assert.equal(localizeServerText("读不了 /tmp/a：EACCES", "en-US"), "Cannot read /tmp/a: EACCES")
  assert.equal(localizeServerText("滞留 worktree 3 个，阈值 2 个（self 1 · worker 2）", "en-US"), "3 stale worktrees, threshold 2 (self 1 · worker 2)")
  const hit = localizeServerError("请填写接入点名称", "en-US")
  assert.equal(hit?.code, "server.endpoint-name-is-required")
  assert.equal(hit?.message, "Endpoint name is required")
  assert.equal(localizeServerError("请填写接入点名称", "zh-CN"), undefined)
  const settingsErr = localizeServerError("unknown setting: nope", "zh-CN")
  assert.equal(settingsErr?.code, "settings.unknown")
  assert.equal(settingsErr?.message, "未知设置项：nope")
  assert.equal(localizeServerError("unknown setting: nope", "en-US")?.message, "unknown setting: nope")
})

test("error payload localization adds a stable code and params without dropping existing fields", () => {
  const source = { error: "名称不能超过 64 个字符", field: "name" }
  const english = localizeErrorPayload(source, "en-US") as Record<string, unknown>
  assert.equal(english.error, "Name must not exceed 64 characters")
  assert.equal(english.code, "server.name-must-not-exceed-0-characters")
  assert.deepEqual(english.params, ["64"])
  assert.equal(english.field, "name")
  assert.equal(source.error, "名称不能超过 64 个字符", "the input payload is never mutated")
  const preserved = localizeErrorPayload({ error: "memory database unavailable", code: "custom", params: ["x"] }, "en-US") as Record<string, unknown>
  assert.equal(preserved.error, "memory database unavailable")
  assert.equal(preserved.code, "custom")
  assert.deepEqual(preserved.params, ["x"])
  assert.equal(localizeErrorPayload({ ok: true }, "en-US") !== null, true)
})

test("onboarding validation errors localize through their API codes", () => {
  const status = localizeErrorPayload({ error: "status must be pending, completed or skipped" }, "en-US") as Record<string, unknown>
  assert.equal(status.code, "onboarding.status")
  assert.equal(status.error, en["error.onboarding.status"])
  const stepZh = localizeErrorPayload({ error: "step must be welcome, provider, preferences or first-message" }, "zh-CN") as Record<string, unknown>
  assert.equal(stepZh.code, "onboarding.step")
  assert.equal(stepZh.error, zh["error.onboarding.step"])
})

test("Focus naming and round-two copy stay aligned across both catalogs and the shell", () => {
  for (const locale of [zh, en]) {
    assert.equal(locale["work.focus"], "Focus")
    assert.match(String(locale["focus.back-to-list"]), /Focus/u)
    assert.match(String(locale["focus.focus-details"]), /Focus/u)
    assert.match(String(locale["setting.focusStallMinutes.label"]), /Focus/u)
    assert.equal(typeof locale["onboarding.switch-language"], "string")
    assert.equal(typeof locale["settings.restart-required-saved"], "string")
  }
  assert.match(String(zh["settings.restart-required-saved"]), /重启/u)
  assert.match(String(en["settings.restart-required-saved"]), /restart/iu)
  const lowerFocus = /(?<![A-Za-z0-9_@/-])focus(?![A-Za-z0-9_])/u
  for (const [name, locale] of [["zh-CN", zh], ["en-US", en]]) {
    for (const [key, value] of Object.entries(locale)) {
      assert.equal(lowerFocus.test(String(value)), false, `${name} ${key} keeps the Focus name capitalized: ${value}`)
    }
  }
  const html = readFileSync(path.join(publicDir, "index.html"), "utf8")
  assert.match(html, /<span class="side-name">Focus<\/span>/u)
  assert.match(html, /<span class="work-name" id="work-name">Focus<\/span>/u)
  assert.match(html, /id="onboarding-language"/u)
  assert.match(html, /data-work-open="focus" data-label="Focus"/u)
})

test("observe, series and capability validation payloads localize server generated copy", () => {
  const report = {
    verdict: {
      level: "warn",
      items: [{
        metric: "promptCache.hitRate",
        label: "提示缓存命中率",
        detail: "命中率 50.0%，阈值 30.0%（prompt 100 · cached 50）",
        knownBad: "命中率算出 120.0%：历史行可能把缓存算在 prompt_tokens 之外（focus_actor/worker 旧口径），这里按 100% 封顶",
      }],
    },
    anomalies: { counts: [{ key: "llm.retry", label: "LLM 重试", count: 2 }] },
    cost: { notes: ["费用", "total 与 days[] 只覆盖窗口内的 usage 行，不是全时累计。"] },
    queue: { error: "贵部分算失败：boom" },
  }
  assert.equal(localizeObserveReport(report, "zh-CN"), report)
  const localized = localizeObserveReport(report, "en-US")
  assert.equal(localized.verdict.items[0]?.label, "Prompt cache hit rate")
  assert.equal(localized.verdict.items[0]?.detail, "Hit rate 50.0%, threshold 30.0% (prompt 100 · cached 50)")
  assert.match(String(localized.verdict.items[0]?.knownBad), /^Computed hit rate 120\.0%/)
  assert.equal(localized.anomalies.counts[0]?.label, "LLM retry")
  assert.equal(localized.cost.notes[0], "Cost")
  assert.equal(localized.cost.notes[1], "total and days[] cover only usage rows within the window, not all-time totals.")
  assert.equal(localized.queue.error, "Failed to compute expensive parts: boom")
  assert.equal(report.verdict.items[0]?.label, "提示缓存命中率", "the original report stays untouched")
  const series = { series: [{ label: "请求数" }, { label: "费用" }, { label: "费用 (worker)" }], notes: ["费用"] }
  const localizedSeries = localizeSeriesLabels(localizeNotes(series, "en-US"), "en-US")
  assert.deepEqual(localizedSeries.series.map((entry) => entry.label), ["Requests", "Cost", "Cost (worker)"])
  assert.deepEqual(localizedSeries.notes, ["Cost"])
  const metrics = localizeMetricsPayload({ series: [{ label: "请求数" }], usage: { notes: ["费用", "total 与 days[] 只覆盖窗口内的 usage 行，不是全时累计。"] } }, "en-US")
  assert.equal(metrics.series[0]?.label, "Requests")
  assert.deepEqual(metrics.usage.notes, ["Cost", "total and days[] cover only usage rows within the window, not all-time totals."])
  const limit = localizeServerText("skill description 当前 1500 字，超过上限（提示上限 1024 字，实际可接受至 1280 字；超出 220 字）（has 1500 characters, hint max 1024, hard max 1280）；请缩短到 ≤1024 字（示例：一句话说明能力用途）（当前值 \"x\"）", "en-US")
  assert.match(limit, /^skill description is currently 1500 characters and exceeds the limit/)
  assert.match(limit, /\(Current value: "x"\)$/)
  assert.match(limit, /Please shorten to ≤1024 characters/)
  const validation = localizeCapabilityPayload({ ok: false, error: "请缩短到 ≤64 字（示例：一句话说明能力用途）", warnings: ["费用"] }, "en-US") as Record<string, unknown>
  assert.match(String(validation.error), /^Please shorten to/)
  assert.deepEqual(validation.warnings, ["Cost"])
  const dto = localizeCapabilityPayload({ id: "c1", kind: "skill", validation: { ok: false, error: "请填写接入点名称", warnings: ["费用"] } }, "en-US") as Record<string, any>
  assert.equal(dto.validation.error, "Endpoint name is required")
  assert.deepEqual(dto.validation.warnings, ["Cost"])
})

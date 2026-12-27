import assert from "node:assert/strict"
import { test } from "node:test"
import { createSettingsLanguage } from "../../src/web/public/settings-language.js"

function languageView(value: string, overridden = true): Record<string, unknown> {
  return { key: "language", group: "core", block: "appearance", tier: "basic", kind: "enum", value, fallback: "auto", options: ["auto", "zh-CN", "en-US"], label: "语言", notes: "", overridden }
}

function harness(request: (url: string, init: any) => Promise<any>) {
  const state: Record<string, any> = {
    settings: [languageView("en-US")],
    settingsDrafts: {},
  }
  const events: any[] = []
  const control = createSettingsLanguage({
    state,
    request,
    messageOf: (error: any) => String(error?.message || error),
    settingsApi: "/api/v1/settings",
    applyLanguageSetting: (value: string) => events.push(["apply", value]),
    fallbackOf: () => "auto",
    clearAllTransient: () => events.push(["clear"]),
    flash: (key: string, text: string, ms: number) => events.push(["flash", key, text, ms]),
    setError: (key: string, text: string) => events.push(["error", key, text]),
    syncMeta: () => events.push(["meta"]),
    render: () => events.push(["render"]),
    applyLanguageView: (view: any, mode: string) => {
      const current = state.settings.find((item: any) => item.key === "language")
      const next = view && typeof view.label === "string"
        ? { ...current, ...view }
        : { ...current, value: view?.value ?? current.fallback, overridden: mode !== "delete" }
      state.settings = state.settings.map((item: any) => item.key === "language" ? next : item)
    },
  })
  return { state, events, control }
}

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setImmediate(resolve))
}

test("language selection applies immediately and serializes rapid choices so the last one wins", async () => {
  const calls: Array<{ url: string; init: any }> = []
  let releaseFirst: (value: unknown) => void = () => {}
  const { state, events, control } = harness((url, init) => {
    calls.push({ url, init })
    if (calls.length === 1) return new Promise((resolve) => { releaseFirst = resolve })
    return Promise.resolve({ settings: [languageView("en-US")] })
  })
  control.reconcile(state.settings, true)
  control.choose("zh-CN")
  control.choose("en-US")
  assert.equal(state.settingsDrafts.language, "en-US")
  assert.deepEqual(events.filter((entry) => entry[0] === "apply").map((entry) => entry[1]), ["zh-CN", "en-US"])
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].init.body, { values: { language: "zh-CN" } })
  releaseFirst({ settings: [languageView("zh-CN")] })
  await settle()
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].init.body, { values: { language: "en-US" } })
  assert.equal(state.settingsDrafts.language, undefined)
  assert.equal(state.settings[0].value, "en-US")
  assert.equal(events.some((entry) => entry[0] === "flash" && entry[1] === "language" && entry[2] === "已保存"), true)
})

test("a failed language save rolls back to the confirmed language and reports an error", async () => {
  const { state, events, control } = harness(async () => {
    const error: any = new Error("boom")
    error.status = 500
    throw error
  })
  control.reconcile(state.settings, true)
  control.choose("zh-CN")
  assert.deepEqual(events.filter((entry) => entry[0] === "apply").map((entry) => entry[1]), ["zh-CN"])
  await settle()
  const applied = events.filter((entry) => entry[0] === "apply").map((entry) => entry[1])
  assert.deepEqual(applied, ["zh-CN", "en-US"])
  assert.equal(state.settingsDrafts.language, undefined)
  assert.equal(state.settings[0].value, "en-US")
  assert.deepEqual(events.find((entry) => entry[0] === "error"), ["error", "language", "保存失败，请重试"])
  assert.equal(events.some((entry) => entry[0] === "flash"), false)
})

test("reset applies auto immediately, deletes the setting and a stale payload cannot undo it", async () => {
  const calls: Array<{ url: string; init: any }> = []
  const { state, events, control } = harness((url, init) => {
    calls.push({ url, init })
    return Promise.resolve({ settings: [languageView("auto", false)] })
  })
  control.reconcile(state.settings, true)
  control.reset()
  assert.deepEqual(events.filter((entry) => entry[0] === "apply").map((entry) => entry[1]), ["auto"])
  await settle()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, "/api/v1/settings?key=language")
  assert.equal(calls[0].init.method, "DELETE")
  assert.equal(state.settingsDrafts.language, undefined)
  assert.equal(state.settings[0].value, "auto")
  assert.equal(state.settings[0].overridden, false)
  state.settings = [{ ...languageView("en-US", false) }]
  control.reconcile(state.settings, false)
  assert.equal(state.settings[0].value, "auto")
  assert.equal(state.settings[0].overridden, false)
})

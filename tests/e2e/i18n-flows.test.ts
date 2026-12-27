import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import {
  closeChrome,
  connect,
  consoleErrors,
  freePort,
  noOverflow,
  openPage,
  sleep,
  spawnChrome,
  waitForSocket,
  type Devtools,
  type PageContext,
} from "../support/cdp-page.ts"
import { rmTree } from "../support/scratch.ts"

const TOKEN = "i18n-e2e-token-4721"
const CJK = /[\u3400-\u9fff]/u

function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of [
    "CTRL_DATA_DIR",
    "CTRL_ROOT",
    "CTRL_HOME",
    "CTRL_AUTH_TOKEN",
    "CTRL_ONBOARDING",
    "CTRL_CONTAINER",
    "PI_DURABLE_BASE_URL",
    "PI_DURABLE_API_KEY",
    "PI_DURABLE_MODEL",
  ]) delete env[key]
  return { ...env, ...extra }
}

async function startFixture(options: { auth?: boolean; onboarding?: string; seedProvider?: boolean } = {}): Promise<{
  running: RunningServer
  root: string
  workspace: string
  origin: string
}> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-i18n-e2e-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-i18n-e2e-work-"))
  if (options.seedProvider === true) {
    writeFileSync(
      path.join(root, "providers.json"),
      JSON.stringify({
        version: 1,
        defaultProvider: "any-endpoint",
        providers: [{
          id: "any-endpoint",
          name: "默认接入点",
          protocol: "openai-completions",
          baseUrl: "http://127.0.0.1:3425/v1",
          apiKey: "",
          headers: {},
          timeoutMs: 0,
          models: [{ id: "demo/model" }],
          defaultModel: "demo/model",
          enabled: true,
        }],
      }),
    )
  }
  const env = cleanEnv({ CTRL_ONBOARDING: options.onboarding ?? "1" })
  const running = await startServer({
    root,
    agent: "i18n-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env,
    ...(options.auth === true ? { authToken: TOKEN } : {}),
  })
  return { running, root, workspace, origin: `http://127.0.0.1:${running.port}` }
}

async function withBrowser<T>(
  acceptLanguage: string,
  run: (devtools: Devtools) => Promise<T>,
): Promise<T> {
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-i18n-e2e-chrome-"))
  const port = await freePort()
  const chrome = spawnChrome(profile, port, [`--accept-lang=${acceptLanguage}`])
  let devtools: Devtools | null = null
  try {
    devtools = await connect(await waitForSocket(port))
    return await run(devtools)
  } finally {
    if (devtools !== null) devtools.close()
    await closeChrome(chrome)
    await rmTree(profile)
  }
}

async function api(origin: string, method: string, pathname: string, body?: unknown, language = "en-US"): Promise<{ status: number; json: any; text: string }> {
  const headers: Record<string, string> = { accept: "application/json", "accept-language": language }
  if (body !== undefined) headers["content-type"] = "application/json"
  const response = await fetch(`${origin}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json: unknown = undefined
  try { json = JSON.parse(text) } catch {}
  return { status: response.status, json, text }
}

async function fill(page: PageContext, selector: string, value: string): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) throw new Error(${JSON.stringify(`missing field ${selector}`)})
    node.value = ${JSON.stringify(value)}
    node.dispatchEvent(new Event("input", { bubbles: true }))
    node.dispatchEvent(new Event("change", { bubbles: true }))
    return node.value
  })()`)
}

async function click(page: PageContext, selector: string): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) throw new Error(${JSON.stringify(`missing click target ${selector}`)})
    node.click()
    return true
  })()`)
}

async function waitVisible(page: PageContext, selector: string, timeout = 15_000): Promise<void> {
  await page.waitFor(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) return false
    const style = getComputedStyle(node)
    const rect = node.getBoundingClientRect()
    return !node.hidden && style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0
  })()`, timeout)
}

async function waitOverlay(page: PageContext, timeout = 20_000): Promise<void> {
  await page.waitFor(`(() => {
    const node = document.getElementById("onboarding")
    return Boolean(node && !node.hidden && getComputedStyle(node).display !== "none")
  })()`, timeout)
}

async function waitStep(page: PageContext, step: string): Promise<void> {
  await waitVisible(page, `[data-onboarding-view="${step}"]`)
}

async function waitSettings(page: PageContext): Promise<void> {
  await page.waitFor(`document.querySelectorAll('.setting-row:not(.is-skeleton)').length >= 44 && document.getElementById('provider-editor') && !document.getElementById('provider-editor').hidden`, 20_000)
}

async function waitServerLanguage(origin: string, expected: string): Promise<void> {
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    const payload = await api(origin, "GET", "/api/v1/settings")
    const setting = (payload.json.settings as Array<Record<string, unknown>>).find((item) => item.key === "language")
    if (setting?.value === expected) return
    await sleep(100)
  }
  throw new Error(`server language never became ${expected}`)
}

async function waitPageLanguage(page: PageContext, expected: string): Promise<void> {
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    const settings = await page.evaluate<any>(`fetch('/api/v1/settings', { headers: { accept: 'application/json' } }).then((response) => response.json()).then((data) => JSON.stringify(data.settings || []))`)
    const setting = (JSON.parse(settings) as Array<Record<string, unknown>>).find((item) => item.key === "language")
    if (setting?.value === expected) return
    await sleep(100)
  }
  throw new Error(`page session saw language never became ${expected}`)
}

function cjkScan(selector: string, allowLanguageLabel: boolean): string {
  return `(() => {
    const root = document.querySelector(${JSON.stringify(selector)})
    if (!root) return ["missing ${selector}"]
    const cjk = /[\\u3400-\\u9fff]/u
    const allowed = (value) => ${allowLanguageLabel ? "/^(?:Language: |语言：)?简体中文$/u.test(value.trim())" : "false"}
    const out = []
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let node = walker.nextNode()
    while (node) {
      const parent = node.parentElement
      const value = String(node.nodeValue || "").trim()
      if (parent && value !== "" && !parent.closest("script,style,svg") && (!parent.checkVisibility || parent.checkVisibility()) && cjk.test(value) && !allowed(value)) {
        out.push("text:" + parent.className + ":" + value.slice(0, 80))
      }
      node = walker.nextNode()
    }
    for (const el of root.querySelectorAll("*")) {
      if (!el.checkVisibility || !el.checkVisibility()) continue
      for (const attr of ["aria-label", "title", "placeholder"]) {
        const value = el.getAttribute(attr)
        if (value && cjk.test(value) && !allowed(value)) out.push(attr + ":" + value.slice(0, 80))
      }
      if ((el.tagName === "INPUT" || el.tagName === "TEXTAREA") && cjk.test(String(el.value || "")) && !allowed(String(el.value || ""))) out.push("value:" + el.id + ":" + String(el.value).slice(0, 80))
    }
    return [...new Set(out)]
  })()`
}

function relevantErrors(devtools: Devtools): string[] {
  return consoleErrors(devtools.events, 0).filter((entry) => !/400|401|Bad Request|Unauthorized/u.test(entry))
}

async function checkAuthBoot(page: PageContext): Promise<void> {
  await page.waitFor(`document.getElementById('auth-drawer') && !document.getElementById('auth-drawer').hidden`, 15_000)
  await sleep(400)
  const boot = JSON.parse(await page.evaluate<any>(`JSON.stringify({
    lang: document.documentElement.lang,
    languages: navigator.languages,
    cached: localStorage.getItem("ctrl-locale"),
    drawerText: document.getElementById("auth-drawer").innerText,
    placeholder: document.getElementById("auth-token").placeholder,
    submit: document.getElementById("auth-submit").textContent,
    overflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth
  })`))
  assert.equal(boot.lang, "en-US")
  assert.equal(boot.languages[0], "en-US")
  assert.equal(boot.cached, null, "auto first paint does not write a locale cache before the server answers")
  assert.match(boot.drawerText, /Unlock ctrl/u)
  assert.equal(boot.placeholder, "Paste token")
  assert.equal(boot.submit, "Unlock")
  assert.equal(boot.overflow, true)
  assert.deepEqual(await page.evaluate<string[]>(cjkScan("#auth-drawer", false)), [])
}

async function loginFromAuth(page: PageContext): Promise<void> {
  await fill(page, "#auth-token", TOKEN)
  await click(page, "#auth-submit")
  await page.waitFor(`document.getElementById('auth-drawer')?.hidden === true && document.getElementById('onboarding') && !document.getElementById('onboarding').hidden`, 20_000)
  await waitOverlay(page)
  await waitStep(page, "welcome")
  await sleep(300)
}

async function checkWelcomeEnglish(page: PageContext): Promise<void> {
  assert.equal(await page.evaluate<string>(`document.documentElement.lang`), "en-US")
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-title").textContent`), "Welcome to ctrl")
  const backendErrors = JSON.parse(await page.evaluate<any>(`(async () => {
    const put = (body, lang) => fetch("/api/v1/onboarding", { method: "PUT", headers: { "content-type": "application/json", "accept-language": lang }, body: JSON.stringify(body) })
    const enReply = await put({ step: "bogus" }, "en-US")
    const enBody = await enReply.json()
    const zhReply = await put({ status: "bogus" }, "zh-CN")
    const zhBody = await zhReply.json()
    return JSON.stringify({ enStatus: enReply.status, enBody, zhStatus: zhReply.status, zhBody })
  })()`))
  assert.equal(backendErrors.enStatus, 400)
  assert.equal(backendErrors.enBody.code, "onboarding.step")
  assert.match(String(backendErrors.enBody.error), /welcome/iu)
  assert.equal(backendErrors.zhStatus, 400)
  assert.equal(backendErrors.zhBody.code, "onboarding.status")
  assert.match(String(backendErrors.zhBody.error), /pending/u)
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-language").textContent`), "Language: English")
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-language").getAttribute("aria-label")`), "Switch language")
  const steps = await page.evaluate<string[]>(`[...document.querySelectorAll("#onboarding-steps .onboarding-step-label, #onboarding-steps li")].map((node) => node.textContent.trim()).filter(Boolean)`)
  assert.ok(steps.some((label) => /Welcome/u.test(label)) && steps.some((label) => /Messages/u.test(label)), `step labels are English: ${JSON.stringify(steps)}`)
  const clippedSteps = await page.evaluate<number>(`[...document.querySelectorAll("#onboarding-steps .onboarding-step-label")].filter((node) => node.scrollWidth > node.clientWidth + 1).length`)
  assert.equal(clippedSteps, 0, "English step labels fit instead of clipping")
  assert.deepEqual(await page.evaluate<string[]>(cjkScan("#onboarding", false)), [])
  assert.equal(await noOverflow(page), true)
}

async function checkProviderEnglish(page: PageContext): Promise<void> {
  await click(page, "#onboarding-start")
  await waitStep(page, "provider")
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-title").textContent`), "Connect a model")
  const protocols = await page.evaluate<string[]>(`[...document.querySelectorAll("#onboarding-protocol option")].map((node) => node.textContent)`)
  assert.equal(protocols.length, 4)
  assert.ok(protocols.every((label) => !CJK.test(label)))
  assert.deepEqual(await page.evaluate<string[]>(cjkScan("#onboarding", false)), [])
  await fill(page, "#onboarding-baseurl", "ftp://invalid")
  await click(page, "#onboarding-test")
  await waitVisible(page, "#onboarding-provider-error")
  assert.match(await page.evaluate<string>(`document.getElementById("onboarding-provider-error").textContent`), /Base URL must be an http:\/\/ or https:\/\/ address/u)
}

async function checkToggleZhAndReload(page: PageContext): Promise<void> {
  await click(page, "#onboarding-language")
  await page.waitFor(`document.documentElement.lang === "zh-CN"`, 10_000)
  await sleep(250)
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-title").textContent`), "连接模型")
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-language").textContent`), "语言：中文")
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-language").getAttribute("aria-label")`), "切换语言")
  assert.match(await page.evaluate<string>(`document.getElementById("onboarding-provider-error").textContent`), /Base URL 必须是 http:\/\/ 或 https:\/\/ 地址/u)
  assert.equal(await page.evaluate<string>(`document.querySelector('[data-onboarding-view]:not([hidden])').getAttribute("data-onboarding-view")`), "provider")
  assert.equal(await page.evaluate<string>(`localStorage.getItem("ctrl-locale")`), "zh-CN")
  await waitPageLanguage(page, "zh-CN")
  const savedZh = JSON.parse(await page.evaluate<any>(`fetch('/api/v1/settings', { headers: { accept: 'application/json' } }).then((response) => response.json()).then((data) => JSON.stringify(data.settings || []))`)) as Array<Record<string, unknown>>
  assert.equal(savedZh.find((item) => item.key === "language")?.fallback, "auto")
  await page.devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(`document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting')`, 25_000)
  await waitOverlay(page)
  await waitStep(page, "provider")
  assert.equal(await page.evaluate<string>(`document.documentElement.lang`), "zh-CN")
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-title").textContent`), "连接模型")
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-language").textContent`), "语言：中文")
  assert.equal(await page.evaluate<string>(`document.querySelector('[data-onboarding-view]:not([hidden])').getAttribute("data-onboarding-view")`), "provider")
  assert.equal(await page.evaluate<string>(`localStorage.getItem("ctrl-locale")`), "zh-CN")
  await click(page, "#onboarding-language")
  await page.waitFor(`document.documentElement.lang === "en-US"`, 10_000)
  await sleep(250)
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-title").textContent`), "Connect a model")
  await waitPageLanguage(page, "en-US")
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-language").textContent`), "Language: English")
}

async function checkPreferencesAndFirstMessage(page: PageContext): Promise<void> {
  await click(page, "#onboarding-provider-later")
  await waitStep(page, "preferences")
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-title").textContent`), "Preferences")
  assert.deepEqual(await page.evaluate<string[]>(cjkScan("#onboarding", false)), [])
  await click(page, "#onboarding-preferences-continue")
  await waitStep(page, "first-message")
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-title").textContent`), "Send your first message")
  assert.deepEqual(await page.evaluate<string[]>(cjkScan("#onboarding", false)), [])
  const examples = await page.evaluate<string[]>(`[...document.querySelectorAll(".onboarding-example")].map((node) => node.textContent)`)
  assert.ok(examples.length > 0 && examples.every((label) => !CJK.test(label)))
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-message").value`), examples[0])
  assert.equal(await noOverflow(page), true)
}

test("fresh English browser detects English through auth and onboarding, switches live, and keeps the step across reload", async () => {
  const fixture = await startFixture({ auth: true, onboarding: "1" })
  try {
    await withBrowser("en-US", async (devtools) => {
      const page = await openPage(devtools, fixture.origin, { width: 390, height: 844, mobile: true, dpr: 3 }, "light")
      await checkAuthBoot(page)
      await loginFromAuth(page)
      await checkWelcomeEnglish(page)
      await checkProviderEnglish(page)
      await checkToggleZhAndReload(page)
      await checkPreferencesAndFirstMessage(page)
      assert.deepEqual(relevantErrors(devtools), [])
      await page.close()
    })
  } finally {
    await fixture.running.close()
    await rmTree(fixture.root)
    await rmTree(fixture.workspace)
  }
})

test("first visit follows Chinese or unsupported system languages while a saved preference wins over English browsers", async () => {
  const fixture = await startFixture({ onboarding: "1" })
  try {
    await withBrowser("zh-CN", async (devtools) => {
      const page = await openPage(devtools, fixture.origin, { width: 1280, height: 900, mobile: false }, "light")
      await waitOverlay(page)
      await waitStep(page, "welcome")
      assert.equal(await page.evaluate<string>(`document.documentElement.lang`), "zh-CN")
      assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-title").textContent`), "欢迎使用 ctrl")
      assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-language").textContent`), "语言：中文")
      assert.equal(await page.evaluate<string>(`localStorage.getItem("ctrl-locale")`), null, "auto detection stays uncached until the user picks a language")
      await page.close()
    })
    const setZh = await api(fixture.origin, "POST", "/api/v1/settings", { values: { language: "zh-CN" } })
    assert.equal(setZh.status, 200, setZh.text)
    await withBrowser("en-US", async (devtools) => {
      const page = await openPage(devtools, fixture.origin, { width: 390, height: 844, mobile: true, dpr: 3 }, "dark")
      await waitOverlay(page)
      await waitStep(page, "welcome")
      await sleep(200)
      assert.equal(await page.evaluate<string>(`document.documentElement.lang`), "zh-CN")
      assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-title").textContent`), "欢迎使用 ctrl")
      assert.equal(await page.evaluate<string>(`localStorage.getItem("ctrl-locale")`), "zh-CN")
      assert.equal(await noOverflow(page), true)
      await page.close()
    })
    const reset = await api(fixture.origin, "DELETE", "/api/v1/settings")
    assert.equal(reset.status, 200, reset.text)
    await withBrowser("fr-FR", async (devtools) => {
      const page = await openPage(devtools, fixture.origin, { width: 1280, height: 900, mobile: false }, "light")
      await waitOverlay(page)
      await waitStep(page, "welcome")
      await sleep(200)
      assert.equal(await page.evaluate<string>(`navigator.languages[0]`), "fr-FR")
      assert.equal(await page.evaluate<string>(`document.documentElement.lang`), "zh-CN")
      assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-title").textContent`), "欢迎使用 ctrl")
      await page.close()
    })
  } finally {
    await fixture.running.close()
    await rmTree(fixture.root)
    await rmTree(fixture.workspace)
  }
})

async function openSettingsZh(page: PageContext): Promise<void> {
  await page.waitFor(`document.getElementById('load-state')?.hidden === true`, 15_000)
  await sleep(400)
  await click(page, '[data-work-open="settings"]')
  await waitSettings(page)
  await sleep(400)
  assert.equal(await page.evaluate<string>(`document.documentElement.lang`), "zh-CN")
  assert.equal(await page.evaluate<string>(`document.getElementById("work-name").textContent`), "设置")
  assert.equal(await page.evaluate<string>(`document.querySelector('[data-work-open="settings"] .side-name').textContent`), "设置")
  assert.equal(await page.evaluate<string>(`document.querySelector("#settings-panel .settings-group-name").textContent`), "模型与推理")
  assert.equal(await page.evaluate<string>(`document.querySelector('.provider-row-name').textContent`), "默认接入点")
  assert.equal(await page.evaluate<string>(`document.getElementById("provider-name").value`), "默认接入点")
}

async function seedSettingsDrafts(page: PageContext): Promise<any> {
  await page.evaluate(`(() => {
    const name = document.getElementById('provider-name')
    name.value = 'My Draft Endpoint'
    name.dispatchEvent(new Event('input', { bubbles: true }))
    const base = document.getElementById('provider-baseurl')
    base.value = 'http://draft.example/v1'
    base.dispatchEvent(new Event('input', { bubbles: true }))
    const key = document.getElementById('provider-apikey')
    key.value = 'draft-key'
    key.dispatchEvent(new Event('input', { bubbles: true }))
    const custom = document.getElementById('provider-custom-model')
    if (custom) custom.open = true
    const search = document.getElementById('provider-model-search')
    search.value = 'demo'
    search.dispatchEvent(new Event('input', { bubbles: true }))
    const input = document.querySelector('.setting-row[data-key="maxSearchChars"] input.setting-input')
    input.value = '4321'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    document.querySelector('.setting-row[data-key="maxSearchChars"] .setting-more')?.click()
    const advanced = document.querySelector('.settings-advanced')
    if (advanced && advanced.getAttribute('aria-pressed') === 'false') advanced.click()
    const scroller = [...document.querySelectorAll('.work-page:not([hidden]) .work-body, .aside-scroll')].find((node) => node.scrollHeight > node.clientHeight) || document.scrollingElement
    window.__scroller = scroller
    scroller.scrollTop = Math.min(220, scroller.scrollHeight - scroller.clientHeight)
    return scroller.scrollTop
  })()`)
  await sleep(200)
  return JSON.parse(await page.evaluate<any>(`JSON.stringify({
    top: window.__scroller.scrollTop,
    draft: document.querySelector('.setting-row[data-key="maxSearchChars"] input.setting-input')?.value,
    moreOpen: document.querySelector('.setting-row[data-key="maxSearchChars"] .setting-more')?.getAttribute('aria-expanded'),
    name: document.getElementById('provider-name')?.value,
    base: document.getElementById('provider-baseurl')?.value,
    key: document.getElementById('provider-apikey')?.value,
    search: document.getElementById('provider-model-search')?.value,
    customOpen: document.getElementById('provider-custom-model')?.open,
    editorOpen: !document.getElementById('provider-editor')?.hidden
  })`))
}

async function switchSettingsEnglish(page: PageContext, origin: string): Promise<any> {
  await page.evaluate(`(() => {
    const row = document.querySelector('.setting-row[data-key="language"]')
    row.querySelector('input[value="en-US"]').click()
    return true
  })()`)
  await page.waitFor(`document.documentElement.lang === 'en-US'`, 10_000)
  await waitServerLanguage(origin, "en-US")
  await page.waitFor(`document.querySelector('.setting-row[data-key="language"] .row-feedback')?.textContent === 'Saved'`, 10_000)
  await sleep(150)
  return JSON.parse(await page.evaluate<any>(`JSON.stringify({
    saveHidden: document.querySelector('.setting-row[data-key="language"] .btn-setting-save')?.hidden,
    radiosDisabled: [...document.querySelectorAll('.setting-row[data-key="language"] .setting-radio-input')].some((node) => node.disabled),
    feedback: document.querySelector('.setting-row[data-key="language"] .row-feedback')?.textContent,
    top: window.__scroller.scrollTop,
    draft: document.querySelector('.setting-row[data-key="maxSearchChars"] input.setting-input')?.value,
    moreOpen: document.querySelector('.setting-row[data-key="maxSearchChars"] .setting-more')?.getAttribute('aria-expanded'),
    name: document.getElementById('provider-name')?.value,
    base: document.getElementById('provider-baseurl')?.value,
    key: document.getElementById('provider-apikey')?.value,
    search: document.getElementById('provider-model-search')?.value,
    customOpen: document.getElementById('provider-custom-model')?.open,
    editorOpen: !document.getElementById('provider-editor')?.hidden,
    groups: [...document.querySelectorAll('#settings-panel .settings-group-name')].map((node) => node.textContent),
    row: document.querySelector('.provider-row-name')?.textContent,
    editorLabel: document.querySelector('#provider-editor .provider-field-label')?.textContent,
    workName: document.getElementById('work-name')?.textContent,
    side: document.querySelector('[data-work-open="settings"] .side-name')?.textContent,
    back: document.getElementById('work-back')?.getAttribute('aria-label'),
    lang: document.documentElement.lang
  })`))
}

async function applySettingsTheme(page: PageContext): Promise<any> {
  await page.evaluate(`(() => {
    const theme = document.querySelector('.setting-row[data-key="theme"]')
    theme.querySelector('input[value="dark"]').click()
    theme.querySelector('.btn-setting-save').click()
    return true
  })()`)
  await page.waitFor(`document.documentElement.getAttribute('data-theme-mode') === 'dark'`, 8_000)
  await page.evaluate(`(() => {
    const palette = document.querySelector('.setting-row[data-key="palette"]')
    palette.querySelector('input[value="forest"]').click()
    palette.querySelector('.btn-setting-save').click()
    return true
  })()`)
  await page.waitFor(`document.documentElement.getAttribute('data-palette') === 'forest'`, 8_000)
  await sleep(300)
  return JSON.parse(await page.evaluate<any>(`JSON.stringify({
    mode: document.documentElement.getAttribute('data-theme-mode'),
    palette: document.documentElement.getAttribute('data-palette'),
    draft: document.querySelector('.setting-row[data-key="maxSearchChars"] input.setting-input')?.value,
    name: document.getElementById('provider-name')?.value,
    editorOpen: !document.getElementById('provider-editor')?.hidden,
    top: window.__scroller.scrollTop
  })`))
}

async function checkRestartSetting(page: PageContext, origin: string): Promise<void> {
  const restartInfo = JSON.parse(await page.evaluate<any>(`JSON.stringify({
    warn: [...document.querySelectorAll('.setting-row[data-key="pendingRetryMs"] .setting-tag.is-warn')].map((node) => node.textContent),
    label: document.querySelector('.setting-row[data-key="pendingRetryMs"] .setting-label')?.textContent
  })`))
  assert.ok(restartInfo.warn.includes("Restart required"), `restart tag is English: ${JSON.stringify(restartInfo.warn)}`)
  assert.equal(CJK.test(restartInfo.label), false)
  await page.evaluate(`(() => {
    const row = document.querySelector('.setting-row[data-key="pendingRetryMs"]')
    const input = row.querySelector('.setting-input')
    input.value = '45000'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    row.querySelector('.btn-setting-save').click()
    return true
  })()`)
  await page.waitFor(`document.querySelector('.setting-row[data-key="pendingRetryMs"] .row-feedback').textContent.includes('restart ctrl')`, 10_000)
  assert.match(await page.evaluate<string>(`document.querySelector('.setting-row[data-key="pendingRetryMs"] .row-feedback').textContent`), /Saved — restart ctrl to take effect/u)
  const savedSettings = await api(origin, "GET", "/api/v1/settings")
  const restartSetting = (savedSettings.json.settings as Array<Record<string, unknown>>).find((item) => item.key === "pendingRetryMs")
  assert.equal(restartSetting?.value, 45000)
}

async function reloadSettingsEnglish(page: PageContext): Promise<any> {
  await page.devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(`document.getElementById('load-state')?.hidden === true`, 15_000)
  await sleep(500)
  await click(page, '[data-work-open="settings"]')
  await waitSettings(page)
  await sleep(300)
  return JSON.parse(await page.evaluate<any>(`JSON.stringify({
    lang: document.documentElement.lang,
    mode: document.documentElement.getAttribute('data-theme-mode'),
    palette: document.documentElement.getAttribute('data-palette'),
    workName: document.getElementById('work-name')?.textContent,
    side: document.querySelector('[data-work-open="settings"] .side-name')?.textContent,
    row: document.querySelector('.provider-row-name')?.textContent,
    retry: document.querySelector('.setting-row[data-key="pendingRetryMs"] .setting-input')?.value,
    cachedLanguage: localStorage.getItem('ctrl-locale'),
    cachedTheme: localStorage.getItem('ctrl-theme'),
    cachedPalette: localStorage.getItem('ctrl-palette')
  })`))
}

test("settings language, theme and palette apply live without reload and keep drafts, provider state and restart feedback", async () => {
  const fixture = await startFixture({ onboarding: "0", seedProvider: true })
  try {
    await withBrowser("zh-CN", async (devtools) => {
      const page = await openPage(devtools, fixture.origin, { width: 1280, height: 900, mobile: false }, "light")
      await openSettingsZh(page)
      const draft = await seedSettingsDrafts(page)
      assert.equal(draft.top, 220)
      assert.equal(draft.draft, "4321")
      assert.equal(draft.moreOpen, "true")
      assert.equal(draft.editorOpen, true)
      const live = await switchSettingsEnglish(page, fixture.origin)
      assert.equal(live.lang, "en-US")
      assert.equal(live.saveHidden, true, "language row never asks for a second save click")
      assert.equal(live.radiosDisabled, false, "language radios stay usable while persisting")
      assert.equal(live.feedback, "Saved")
      assert.equal(live.top, 220)
      assert.equal(live.draft, "4321")
      assert.equal(live.moreOpen, "true")
      assert.equal(live.name, "My Draft Endpoint")
      assert.equal(live.base, "http://draft.example/v1")
      assert.equal(live.key, "draft-key")
      assert.equal(live.search, "demo")
      assert.equal(live.customOpen, true)
      assert.equal(live.editorOpen, true)
      assert.equal(live.row, "Default endpoint")
      assert.equal(live.editorLabel, "Provider name")
      assert.equal(live.workName, "Settings")
      assert.equal(live.side, "Settings")
      assert.equal(live.back, "Back")
      assert.equal(live.groups.length, 7)
      assert.ok(live.groups.every((label: string) => !CJK.test(label)), `group labels are English: ${JSON.stringify(live.groups)}`)
      assert.deepEqual(await page.evaluate<string[]>(cjkScan("#settings-panel", true)), [], "English settings carries no unexpected Chinese")
      const themed = await applySettingsTheme(page)
      assert.deepEqual(themed, { mode: "dark", palette: "forest", draft: "4321", name: "My Draft Endpoint", editorOpen: true, top: 220 })
      await checkRestartSetting(page, fixture.origin)
      const reloaded = await reloadSettingsEnglish(page)
      assert.equal(reloaded.lang, "en-US")
      assert.equal(reloaded.mode, "dark")
      assert.equal(reloaded.palette, "forest")
      assert.equal(reloaded.workName, "Settings")
      assert.equal(reloaded.side, "Settings")
      assert.equal(reloaded.row, "Default endpoint")
      assert.equal(String(reloaded.retry), "45000")
      assert.equal(reloaded.cachedLanguage, "en-US")
      assert.equal(reloaded.cachedTheme, "dark")
      assert.equal(reloaded.cachedPalette, "forest")
      assert.deepEqual(await page.evaluate<string[]>(cjkScan("#settings-panel", true)), [])
      assert.deepEqual(relevantErrors(devtools), [])
      await page.close()
    })
  } finally {
    await fixture.running.close()
    await rmTree(fixture.root)
    await rmTree(fixture.workspace)
  }
})

async function installLanguageMock(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    window.__langCalls = []
    window.__langDelay = 0
    window.__langFailNext = false
    const original = window.fetch.bind(window)
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input && input.url ? input.url : String(input)
      const method = init && init.method ? String(init.method).toUpperCase() : "GET"
      const body = init && typeof init.body === "string" ? init.body : ""
      const isLanguage = url.includes("/api/v1/settings") && ((method === "POST" && body.includes('"language"')) || (method === "DELETE" && url.includes("key=language")))
      if (isLanguage) {
        window.__langCalls.push({ method, url, body })
        const delay = window.__langDelay || 0
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
        if (window.__langFailNext) {
          window.__langFailNext = false
          return new Response(JSON.stringify({ error: "mock language failure" }), { status: 500, headers: { "content-type": "application/json" } })
        }
      }
      return original(input, init)
    }
    return true
  })()`)
}

async function selectLanguage(page: PageContext, value: string): Promise<void> {
  await page.evaluate(`(() => {
    const input = document.querySelector('.setting-row[data-key="language"] input[value="${value}"]')
    if (!input) throw new Error("missing language ${value}")
    input.click()
    return true
  })()`)
}

async function readSettingsLiveState(page: PageContext): Promise<any> {
  return JSON.parse(await page.evaluate<any>(`JSON.stringify({
    lang: document.documentElement.lang,
    workName: document.getElementById('work-name')?.textContent,
    checked: document.querySelector('.setting-row[data-key="language"] input:checked')?.value,
    saveHidden: document.querySelector('.setting-row[data-key="language"] .btn-setting-save')?.hidden,
    radios: [...document.querySelectorAll('.setting-row[data-key="language"] .setting-radio-input')].map((node) => ({ value: node.value, checked: node.checked, disabled: node.disabled, label: node.getAttribute('aria-label') })),
    groupRole: document.querySelector('.setting-row[data-key="language"] .setting-segmented')?.getAttribute('role'),
    groupLabelled: document.querySelector('.setting-row[data-key="language"] .setting-segmented')?.getAttribute('aria-labelledby') === document.querySelector('.setting-row[data-key="language"] .setting-label')?.id,
    statusRole: document.querySelector('.setting-row[data-key="language"] .row-feedback')?.getAttribute('role'),
    errorRole: document.querySelector('.setting-row[data-key="language"] .setting-error')?.getAttribute('role'),
    errorHidden: document.querySelector('.setting-row[data-key="language"] .setting-error')?.hidden,
    errorText: document.querySelector('.setting-row[data-key="language"] .setting-error')?.textContent,
    feedback: document.querySelector('.setting-row[data-key="language"] .row-feedback')?.textContent,
    top: window.__scroller ? window.__scroller.scrollTop : 0,
    draft: document.querySelector('.setting-row[data-key="maxSearchChars"] input.setting-input')?.value,
    moreOpen: document.querySelector('.setting-row[data-key="maxSearchChars"] .setting-more')?.getAttribute('aria-expanded'),
    name: document.getElementById('provider-name')?.value,
    base: document.getElementById('provider-baseurl')?.value,
    key: document.getElementById('provider-apikey')?.value,
    search: document.getElementById('provider-model-search')?.value,
    customOpen: document.getElementById('provider-custom-model')?.open,
    editorOpen: !document.getElementById('provider-editor')?.hidden,
    advancedPressed: document.querySelector('.settings-advanced')?.getAttribute('aria-pressed'),
    detailsOpen: [...document.querySelectorAll('#settings-panel details.settings-adv')].filter((node) => node.open).length
  })`))
}

function assertSettingsDraftsKept(live: any): void {
  assert.equal(live.top, 220)
  assert.equal(live.draft, "4321")
  assert.equal(live.moreOpen, "true")
  assert.equal(live.name, "My Draft Endpoint")
  assert.equal(live.base, "http://draft.example/v1")
  assert.equal(live.key, "draft-key")
  assert.equal(live.search, "demo")
  assert.equal(live.customOpen, true)
  assert.equal(live.editorOpen, true)
  assert.equal(live.advancedPressed, "true")
  assert.equal(live.detailsOpen, 4)
}

async function rapidSwitchEndsOnChinese(page: PageContext, origin: string): Promise<void> {
  await installLanguageMock(page)
  await page.evaluate(`window.__langDelay = 300; true`)
  await selectLanguage(page, "en-US")
  await selectLanguage(page, "zh-CN")
  const immediate = await readSettingsLiveState(page)
  assert.equal(immediate.lang, "zh-CN")
  assert.equal(immediate.workName, "设置")
  assert.equal(immediate.checked, "zh-CN")
  assert.equal(immediate.saveHidden, true)
  assert.equal(immediate.radios.every((radio: any) => radio.disabled === false), true)
  assert.equal(immediate.groupRole, "radiogroup")
  assert.equal(immediate.groupLabelled, true)
  assert.equal(immediate.statusRole, "status")
  assert.equal(immediate.errorRole, "alert")
  await page.waitFor(`window.__langCalls.length >= 1`, 5_000)
  await sleep(360)
  const during = await readSettingsLiveState(page)
  assert.equal(during.lang, "zh-CN", "an older response never flips the window back")
  assert.equal(during.checked, "zh-CN")
  await page.waitFor(`window.__langCalls.length >= 2`, 10_000)
  await page.waitFor(`document.querySelector('.setting-row[data-key="language"] .row-feedback')?.textContent === '已保存'`, 10_000)
  await waitServerLanguage(origin, "zh-CN")
  const calls = await page.evaluate<any[]>(`window.__langCalls`)
  assert.deepEqual(calls.map((call) => JSON.parse(call.body).values.language), ["en-US", "zh-CN"])
  await page.evaluate(`window.__langDelay = 0; true`)
}

async function failedSwitchRollsBackChinese(page: PageContext, origin: string): Promise<void> {
  await page.evaluate(`window.__langDelay = 180; window.__langFailNext = true; true`)
  await selectLanguage(page, "en-US")
  const optimistic = await readSettingsLiveState(page)
  assert.equal(optimistic.lang, "en-US")
  assert.equal(optimistic.workName, "Settings")
  assert.equal(optimistic.checked, "en-US")
  assert.equal(optimistic.radios.every((radio: any) => radio.disabled === false), true)
  await page.waitFor(`document.documentElement.lang === 'zh-CN' && document.querySelector('.setting-row[data-key="language"] .setting-error')?.hidden === false`, 5_000)
  const rolled = await readSettingsLiveState(page)
  assert.equal(rolled.lang, "zh-CN")
  assert.equal(rolled.workName, "设置")
  assert.equal(rolled.checked, "zh-CN")
  assert.equal(rolled.errorHidden, false)
  assert.equal(rolled.errorRole, "alert")
  assert.equal(rolled.errorText, "保存失败，请重试")
  assert.equal(rolled.saveHidden, true)
  assert.equal(rolled.radios.every((radio: any) => radio.disabled === false), true)
  const saved = await api(origin, "GET", "/api/v1/settings")
  assert.equal((saved.json.settings as Array<Record<string, unknown>>).find((item) => item.key === "language")?.value, "zh-CN")
  assertSettingsDraftsKept(rolled)
  await page.evaluate(`window.__langDelay = 0; true`)
}

async function successSwitchEnglish(page: PageContext, origin: string): Promise<void> {
  await selectLanguage(page, "en-US")
  await page.waitFor(`document.documentElement.lang === 'en-US'`, 5_000)
  await waitServerLanguage(origin, "en-US")
  await page.waitFor(`document.querySelector('.setting-row[data-key="language"] .row-feedback')?.textContent === 'Saved'`, 5_000)
  const live = await readSettingsLiveState(page)
  assert.equal(live.workName, "Settings")
  assert.equal(live.checked, "en-US")
  assert.equal(live.errorHidden, true)
  assert.equal(live.saveHidden, true)
  assert.equal(live.radios.some((radio: any) => radio.label === "Language: English"), true)
  assert.deepEqual(await page.evaluate<string[]>(cjkScan("#settings-panel", true)), [])
  assertSettingsDraftsKept(live)
}

async function failedSwitchRollsBackEnglish(page: PageContext, origin: string): Promise<void> {
  await page.evaluate(`window.__langDelay = 180; window.__langFailNext = true; true`)
  await selectLanguage(page, "zh-CN")
  const optimistic = await readSettingsLiveState(page)
  assert.equal(optimistic.lang, "zh-CN")
  assert.equal(optimistic.workName, "设置")
  await page.waitFor(`document.documentElement.lang === 'en-US' && document.querySelector('.setting-row[data-key="language"] .setting-error')?.textContent === 'Save failed. Please try again.'`, 5_000)
  const rolled = await readSettingsLiveState(page)
  assert.equal(rolled.workName, "Settings")
  assert.equal(rolled.checked, "en-US")
  assert.equal(rolled.errorRole, "alert")
  assert.equal(rolled.errorHidden, false)
  assert.equal(rolled.saveHidden, true)
  assert.deepEqual(await page.evaluate<string[]>(cjkScan("#settings-panel", true)), [])
  const saved = await api(origin, "GET", "/api/v1/settings")
  assert.equal((saved.json.settings as Array<Record<string, unknown>>).find((item) => item.key === "language")?.value, "en-US")
  assertSettingsDraftsKept(rolled)
  await page.evaluate(`window.__langDelay = 0; true`)
}

async function resetLanguageToAuto(page: PageContext, origin: string): Promise<void> {
  await page.evaluate(`(() => {
    const reset = document.querySelector('.setting-row[data-key="language"] .btn-setting-reset')
    if (!reset || reset.hidden) throw new Error("language reset is unavailable")
    reset.click()
    return true
  })()`)
  await page.waitFor(`document.documentElement.lang === 'zh-CN'`, 5_000)
  await waitServerLanguage(origin, "auto")
  await page.waitFor(`document.querySelector('.setting-row[data-key="language"] .row-feedback')?.textContent === '已恢复默认'`, 5_000)
  const live = await readSettingsLiveState(page)
  assert.equal(live.workName, "设置")
  assert.equal(live.checked, "auto")
  assert.equal(live.errorHidden, true)
  assert.equal(live.saveHidden, true)
  assertSettingsDraftsKept(live)
}

test("language selection persists immediately, serializes rapid switches and rolls back failures", async () => {
  const fixture = await startFixture({ onboarding: "0", seedProvider: true })
  try {
    await withBrowser("zh-CN", async (devtools) => {
      const page = await openPage(devtools, fixture.origin, { width: 1280, height: 900, mobile: false }, "light")
      await openSettingsZh(page)
      const draft = await seedSettingsDrafts(page)
      assert.equal(draft.top, 220)
      await rapidSwitchEndsOnChinese(page, fixture.origin)
      await failedSwitchRollsBackChinese(page, fixture.origin)
      await successSwitchEnglish(page, fixture.origin)
      await failedSwitchRollsBackEnglish(page, fixture.origin)
      await resetLanguageToAuto(page, fixture.origin)
      assert.deepEqual(relevantErrors(devtools), [])
      await page.close()
    })
  } finally {
    await fixture.running.close()
    await rmTree(fixture.root)
    await rmTree(fixture.workspace)
  }
})

const LANGUAGE_MATRIX = [
  { name: "1280-light", width: 1280, height: 900, mobile: false, dpr: 1, scheme: "light" },
  { name: "1280-dark", width: 1280, height: 900, mobile: false, dpr: 1, scheme: "dark" },
  { name: "390-light", width: 390, height: 844, mobile: true, dpr: 3, scheme: "light" },
  { name: "390-dark", width: 390, height: 844, mobile: true, dpr: 3, scheme: "dark" },
]

async function runLanguageMatrixConfig(fixture: { origin: string; running: RunningServer }, config: typeof LANGUAGE_MATRIX[number]): Promise<void> {
  await api(fixture.origin, "DELETE", "/api/v1/settings")
  await withBrowser("zh-CN", async (devtools) => {
    const page = await openPage(devtools, fixture.origin, { width: config.width, height: config.height, mobile: config.mobile, dpr: config.dpr }, config.scheme as "light" | "dark")
    try {
      await openSettingsZh(page)
      await seedSettingsDrafts(page)
      await selectLanguage(page, "en-US")
      await page.waitFor(`document.documentElement.lang === 'en-US'`, 5_000)
      await waitServerLanguage(fixture.origin, "en-US")
      await page.waitFor(`document.querySelector('.setting-row[data-key="language"] .row-feedback')?.textContent === 'Saved'`, 5_000)
      await sleep(120)
      const en = await readSettingsLiveState(page)
      assert.equal(en.workName, "Settings")
      assert.equal(en.saveHidden, true)
      assert.equal(await page.evaluate<boolean>(`document.documentElement.scrollWidth <= document.documentElement.clientWidth && document.body.scrollWidth <= document.body.clientWidth`), true, `${config.name} English settings has no horizontal overflow`)
      assert.deepEqual(await page.evaluate<string[]>(cjkScan("#settings-panel", true)), [], `${config.name} English settings has no Chinese leak`)
      assertSettingsDraftsKept(en)
      await selectLanguage(page, "zh-CN")
      await page.waitFor(`document.documentElement.lang === 'zh-CN'`, 5_000)
      await waitServerLanguage(fixture.origin, "zh-CN")
      await sleep(160)
      const zh = await readSettingsLiveState(page)
      assert.equal(zh.workName, "设置")
      assert.equal(zh.saveHidden, true)
      assert.equal(await page.evaluate<boolean>(`document.documentElement.scrollWidth <= document.documentElement.clientWidth && document.body.scrollWidth <= document.body.clientWidth`), true, `${config.name} Chinese settings has no horizontal overflow`)
      assertSettingsDraftsKept(zh)
      assert.deepEqual(relevantErrors(devtools), [], `${config.name} has no console errors`)
    } finally {
      await page.close()
    }
  })
}

test("language switches apply instantly at 1280 and 390 in both themes without overflow or console errors", async () => {
  const fixture = await startFixture({ onboarding: "0", seedProvider: true })
  try {
    for (const config of LANGUAGE_MATRIX) await runLanguageMatrixConfig(fixture, config)
  } finally {
    await fixture.running.close()
    await rmTree(fixture.root)
    await rmTree(fixture.workspace)
  }
})

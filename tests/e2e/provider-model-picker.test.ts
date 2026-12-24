import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { CTRL_PI_PROVIDER_ID } from "../../src/shared/ctrl-pi.ts"
import {
  closeChrome,
  connect,
  consoleErrors,
  freePort,
  sleep,
  spawnChrome,
  waitForSocket,
  type Devtools,
  type PageContext,
} from "../support/cdp-page.ts"
import { rmTree } from "../support/scratch.ts"

const AGENT = "provider-picker-e2e"
const KNOWN_KEY = "nvqkwd-rmctlp-bfd-4471"
const KNOWN_ONE = "known/one"
const KNOWN_TWO = "known/two"
const FETCHED_ONE = "ui/fetched-one"
const FETCHED_TWO = "ui/fetched-two"
const CUSTOM_ID = "vendor/custom-model-1"
const KEYBOARD_ID = "vendor/keyboard-model"
const SHOT_DIR = "/tmp/settings-provider-picker-shots"

interface Fixture {
  running: RunningServer
  root: string
  workspace: string
  profile: string
  chrome: ReturnType<typeof spawnChrome>
  devtools: Devtools
  modelServer: ReturnType<typeof createServer>
  modelOrigin: string
  modelBaseUrl: string
  modelRequests: Array<{ url: string; authorization: string | undefined }>
  url: string
}

interface PickerSnapshot {
  defaultProvider: string
  providers: Array<{
    id: string
    name: string
    protocol: string
    baseUrl: string
    models: Array<{ id: string; name?: string }>
    defaultModel: string
    apiKey: { configured: boolean; masked: string }
    headers: Record<string, string>
  }>
}

let fixture: Fixture

function seedKnownProvider(root: string, baseUrl: string): void {
  const agentDir = path.join(root, "pi-agent")
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(
    path.join(agentDir, "auth.json"),
    JSON.stringify({
      [CTRL_PI_PROVIDER_ID]: {
        type: "oauth",
        access: KNOWN_KEY,
        refresh: "none",
        expires: 1,
        baseUrl,
        api: "openai-responses",
      },
    }),
  )
  const models = [KNOWN_ONE, KNOWN_TWO].map((id) => ({
    id,
    name: `Known ${id}`,
    api: "openai-responses",
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 8192,
  }))
  writeFileSync(
    path.join(agentDir, "models-store.json"),
    JSON.stringify({ [CTRL_PI_PROVIDER_ID]: { checkedAt: 1, models } }),
  )
  writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: CTRL_PI_PROVIDER_ID, defaultModel: KNOWN_ONE }),
  )
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.PI_DURABLE_BASE_URL
  delete env.PI_DURABLE_API_KEY
  delete env.PI_DURABLE_MODEL
  return env
}

function createModelServer(requests: Array<{ url: string; authorization: string | undefined }>): ReturnType<typeof createServer> {
  return createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = request.url ?? ""
    const authorization = request.headers.authorization
    requests.push({ url, authorization })
    const fail = () => {
      response.writeHead(500, { "content-type": "application/json" })
      response.end(JSON.stringify({ error: `upstream failed ${authorization ?? ""}` }))
    }
    if (url.startsWith("/fail/")) {
      fail()
      return
    }
    if (url.startsWith("/empty/")) {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ data: [] }))
      return
    }
    if (url.startsWith("/v1/models")) {
      void sleep(650).then(() => {
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({ data: [{ id: FETCHED_ONE, name: "Fetched One" }, { id: FETCHED_TWO }] }))
      })
      return
    }
    response.writeHead(404, { "content-type": "application/json" })
    response.end(JSON.stringify({ error: "not found" }))
  })
}

before(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-picker-e2e-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-picker-e2e-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-picker-e2e-chrome-"))
  const modelRequests: Array<{ url: string; authorization: string | undefined }> = []
  const modelServer = createModelServer(modelRequests)
  await new Promise<void>((resolve) => modelServer.listen(0, "127.0.0.1", resolve))
  const port = (modelServer.address() as AddressInfo).port
  const modelOrigin = `http://127.0.0.1:${port}`
  const modelBaseUrl = `${modelOrigin}/v1`
  seedKnownProvider(root, modelBaseUrl)
  const running = await startServer({
    root,
    agent: AGENT,
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: cleanEnv(),
  })
  const devtoolsPort = await freePort()
  const chrome = spawnChrome(profile, devtoolsPort)
  const devtools = await connect(await waitForSocket(devtoolsPort))
  fixture = {
    running,
    root,
    workspace,
    profile,
    chrome,
    devtools,
    modelServer,
    modelOrigin,
    modelBaseUrl,
    modelRequests,
    url: `http://127.0.0.1:${running.port}/`,
  }
})

after(async () => {
  fixture.devtools.close()
  await closeChrome(fixture.chrome)
  await fixture.running.close()
  await new Promise<void>((resolve) => fixture.modelServer.close(() => resolve()))
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.profile)
})

function mediaFeatures(scheme: "light" | "dark", mobile: boolean): Array<{ name: string; value: string }> {
  return [
    { name: "prefers-color-scheme", value: scheme },
    { name: "hover", value: mobile ? "none" : "hover" },
    { name: "pointer", value: mobile ? "coarse" : "fine" },
  ]
}

function makePageContext(devtools: Devtools, sessionId: string, targetId: string): PageContext {
  const evaluate = async <T>(expression: string): Promise<T> => {
    const reply = await devtools.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)
    if (reply.exceptionDetails !== undefined) throw new Error(`page evaluation failed: ${expression}`)
    return (reply.result as { value?: T } | undefined)?.value as T
  }
  const waitFor = async (expression: string, timeoutMs = 20_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        if (await evaluate<boolean>(`Boolean(${expression})`)) return
      } catch {}
      await sleep(50)
    }
    throw new Error(`page never satisfied ${expression}`)
  }
  const setColorScheme = async (next: "light" | "dark"): Promise<void> => {
    await devtools.send("Emulation.setEmulatedMedia", { media: "", features: mediaFeatures(next, false) }, sessionId)
  }
  const screenshot = async (): Promise<string> => {
    const reply = await devtools.send("Page.captureScreenshot", { format: "png" }, sessionId)
    return String(reply.data ?? "")
  }
  return {
    devtools,
    sessionId,
    targetId,
    evaluate,
    waitFor,
    setColorScheme,
    screenshot,
    close: async () => {
      await devtools.send("Target.closeTarget", { targetId })
    },
  }
}

async function setMetrics(page: PageContext, width: number, height: number, dpr: number, mobile: boolean): Promise<void> {
  await page.devtools.send(
    "Emulation.setDeviceMetricsOverride",
    { width, height, deviceScaleFactor: dpr, mobile },
    page.sessionId,
  )
}

async function waitForProvidersReady(page: PageContext): Promise<void> {
  await page.waitFor(`document.querySelector('#providers-list .provider-item[data-provider-id="${CTRL_PI_PROVIDER_ID}"]')`)
  await page.waitFor(`(() => {
    const editor = document.getElementById('provider-editor')
    const item = document.querySelector('.provider-item.is-open')
    const form = editor && editor.querySelector('#provider-form')
    return editor && !editor.hidden && item && item.contains(editor) && Boolean(form) && Boolean(document.getElementById('provider-default-model'))
  })()`)
}

async function openPickerPage(
  width: number,
  height: number,
  dpr: number,
  mobile: boolean,
  scheme: "light" | "dark",
): Promise<PageContext> {
  const devtools = fixture.devtools
  const created = await devtools.send("Target.createTarget", { url: "about:blank" })
  const targetId = String(created.targetId ?? "")
  const attached = await devtools.send("Target.attachToTarget", { targetId, flatten: true })
  const sessionId = String(attached.sessionId ?? "")
  for (const method of ["Runtime.enable", "Page.enable", "Log.enable"]) {
    await devtools.send(method, {}, sessionId)
  }
  await devtools.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile }, sessionId)
  if (mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId)
  await devtools.send("Emulation.setEmulatedMedia", { media: "", features: mediaFeatures(scheme, mobile) }, sessionId)
  const page = makePageContext(devtools, sessionId, targetId)
  await devtools.send("Page.navigate", { url: fixture.url }, sessionId)
  await page.waitFor(`document.querySelector('[data-work-open="settings"]')`)
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting')`)
  await page.evaluate(`(() => { document.querySelector('[data-work-open="settings"]').click(); return true })()`)
  await page.waitFor(`!document.querySelector('[data-work-page="settings"]').hidden`)
  await waitForProvidersReady(page)
  return page
}

async function reloadPickerPage(page: PageContext): Promise<void> {
  await page.devtools.send("Page.navigate", { url: fixture.url }, page.sessionId)
  await page.waitFor(`document.querySelector('[data-work-open="settings"]')`)
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting')`)
  await page.evaluate(`(() => { document.querySelector('[data-work-open="settings"]').click(); return true })()`)
  await page.waitFor(`!document.querySelector('[data-work-page="settings"]').hidden`)
  await waitForProvidersReady(page)
}

async function openProviderById(page: PageContext, id: string): Promise<void> {
  await page.evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(`.provider-row[data-provider="${id}"]`)})
    if (!row) throw new Error('missing provider ${id}')
    row.click()
    return true
  })()`)
  await page.waitFor(`(() => {
    const editor = document.getElementById('provider-editor')
    const item = document.querySelector(${JSON.stringify(`.provider-item[data-provider-id="${id}"]`)})
    const form = editor && editor.querySelector('#provider-form')
    return editor && item && item.classList.contains('is-open') && !editor.hidden && editor.dataset.provider === ${JSON.stringify(id)} && Boolean(form)
  })()`)
}

async function click(page: PageContext, selector: string): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) throw new Error('missing ' + ${JSON.stringify(selector)})
    node.click()
    return true
  })()`)
}

async function setField(page: PageContext, selector: string, value: string): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) throw new Error('missing ' + ${JSON.stringify(selector)})
    node.value = ${JSON.stringify(value)}
    node.dispatchEvent(new Event('input', { bubbles: true }))
    node.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
}

async function selectorValue(page: PageContext, selector: string): Promise<string> {
  return await page.evaluate<string>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    return node ? node.value : ''
  })()`)
}

async function pageText(page: PageContext): Promise<string> {
  return await page.evaluate<string>("document.body.innerText")
}

async function providerSnapshot(page: PageContext): Promise<PickerSnapshot> {
  return await page.evaluate<PickerSnapshot>(`(async () => {
    const response = await fetch('/api/v1/providers')
    return await response.json()
  })()`)
}

async function pressKey(page: PageContext, key: string, code: string, vk: number, text?: string): Promise<void> {
  const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }
  if (text === undefined) await page.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyDown" }, page.sessionId)
  else await page.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyDown", text, unmodifiedText: text }, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyUp" }, page.sessionId)
}

async function pressEscape(page: PageContext): Promise<void> {
  await pressKey(page, "Escape", "Escape", 27)
  await sleep(80)
}

async function activeId(page: PageContext): Promise<string> {
  return await page.evaluate<string>("document.activeElement ? (document.activeElement.id || document.activeElement.className || document.activeElement.tagName) : ''")
}

async function tabUntil(page: PageContext, selector: string, maxTabs: number): Promise<void> {
  for (let index = 0; index < maxTabs; index += 1) {
    await pressKey(page, "Tab", "Tab", 9)
    await sleep(40)
    const hit = await page.evaluate<boolean>(`Boolean(document.activeElement && document.activeElement.matches(${JSON.stringify(selector)}))`)
    if (hit) return
  }
  throw new Error(`Tab never reached ${selector}, active ${await activeId(page)}`)
}

async function scrollPickerIntoView(page: PageContext, selector: string): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (node && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'center' })
    return true
  })()`)
  await sleep(180)
}

async function saveShot(page: PageContext, name: string): Promise<void> {
  const data = await page.screenshot()
  assert.equal(data.length > 1000, true, `${name}: screenshot payload`)
  mkdirSync(SHOT_DIR, { recursive: true })
  writeFileSync(path.join(SHOT_DIR, `after-e2e-${name}`), Buffer.from(data, "base64"))
}

function assertCleanErrors(start: number, label: string): void {
  const unexpected = consoleErrors(fixture.devtools.events, start).filter(
    (entry) => !/status of (400|502) \(/.test(entry),
  )
  assert.deepEqual(unexpected, [], `${label}: unexpected console errors`)
}

async function assertNoSecrets(page: PageContext, keys: string[], label: string): Promise<void> {
  const snapshot = await page.evaluate<{ inner: string; text: string; keyValue: string }>(`(() => {
    const input = document.getElementById('provider-apikey')
    return {
      inner: document.body.innerText,
      text: document.body.textContent || '',
      keyValue: input ? input.value : '',
    }
  })()`)
  for (const key of keys) {
    assert.equal(snapshot.inner.includes(key), false, `${label}: visible text leaks ${key}`)
    assert.equal(snapshot.text.includes(key), false, `${label}: DOM text leaks ${key}`)
    assert.equal(snapshot.keyValue.includes(key), false, `${label}: key input leaks ${key}`)
  }
}

async function assertNoOverflow(page: PageContext, label: string): Promise<void> {
  const overflow = await page.evaluate<{ doc: number; body: number; items: number; editor: number; form: number }>(`(() => {
    const doc = document.documentElement.scrollWidth - document.documentElement.clientWidth
    const body = document.body.scrollWidth - document.body.clientWidth
    const items = Math.max(0, ...Array.from(document.querySelectorAll('#providers-list .provider-item')).map((node) => node.scrollWidth - node.clientWidth))
    const editorNode = document.querySelector('#provider-editor')
    const formNode = document.querySelector('#provider-form')
    const editor = editorNode && !editorNode.hidden ? editorNode.scrollWidth - editorNode.clientWidth : 0
    const form = formNode ? formNode.scrollWidth - formNode.clientWidth : 0
    return { doc, body, items, editor, form }
  })()`)
  for (const [name, value] of Object.entries(overflow)) {
    assert.equal(value <= 1, true, `${label}: ${name} scrolls horizontally by ${value}px`)
  }
}

function safeId(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "-")
}

async function optionSnapshot(page: PageContext, id: string): Promise<{
  inputId: string
  type: string
  ariaLabel: string
  checked: boolean
  disabled: boolean
  added: boolean
  tag: string
  tagHidden: boolean
}> {
  return await page.evaluate(`(() => {
    const label = document.querySelector(${JSON.stringify(`.provider-model-option[data-model="${id}"]`)})
    if (!label) throw new Error('missing option ${id}')
    const input = label.querySelector('input.provider-model-option-input')
    const tag = label.querySelector('.provider-model-tag')
    return {
      inputId: input.id,
      type: input.type,
      ariaLabel: input.getAttribute('aria-label') || '',
      checked: input.checked,
      disabled: input.disabled,
      added: label.classList.contains('is-added'),
      tag: tag ? tag.textContent : '',
      tagHidden: tag ? tag.hidden : true,
    }
  })()`)
}

async function assertAddedOption(page: PageContext, id: string): Promise<void> {
  const state = await optionSnapshot(page, id)
  assert.equal(state.inputId, `provider-model-option-${safeId(id)}`)
  assert.equal(state.type, "checkbox")
  assert.equal(state.ariaLabel, `选择模型 ${id}`)
  assert.equal(state.checked, true)
  assert.equal(state.disabled, true)
  assert.equal(state.added, true)
  assert.equal(state.tag, "已添加")
  assert.equal(state.tagHidden, false)
}

async function assertUnaddedOption(page: PageContext, id: string): Promise<void> {
  const state = await optionSnapshot(page, id)
  assert.equal(state.inputId, `provider-model-option-${safeId(id)}`)
  assert.equal(state.type, "checkbox")
  assert.equal(state.ariaLabel, `选择模型 ${id}`)
  assert.equal(state.checked, false)
  assert.equal(state.disabled, false)
  assert.equal(state.added, false)
  assert.equal(state.tagHidden, true)
}

async function modelDraftState(page: PageContext): Promise<{
  chips: string[]
  values: string[]
  selected: string
  disabled: boolean
  optionLabel: string
  message: string
}> {
  return await page.evaluate(`(() => {
    const select = document.getElementById('provider-default-model')
    return {
      chips: Array.from(document.querySelectorAll('#provider-model-chips .provider-chip-id')).map((node) => node.textContent),
      values: Array.from(select.options).map((option) => option.value),
      selected: select.value,
      disabled: select.disabled,
      optionLabel: select.options.length > 0 ? select.options[0].textContent : '',
      message: document.getElementById('provider-model-message').textContent,
    }
  })()`)
}

async function assertTouchTargets(page: PageContext, label: string): Promise<void> {
  await page.evaluate(`(() => {
    const details = document.getElementById('provider-custom-model')
    if (!details.open) document.getElementById('provider-custom-summary').click()
    return true
  })()`)
  await page.waitFor(`document.getElementById('provider-custom-model').open`)
  const heights = await page.evaluate<Record<string, number>>(`(() => {
    const height = (selector) => {
      const node = document.querySelector(selector)
      return node ? node.getBoundingClientRect().height : -1
    }
    const min = (selector) => {
      const values = Array.from(document.querySelectorAll(selector)).map((node) => node.getBoundingClientRect().height)
      return values.length === 0 ? -1 : Math.min(...values)
    }
    return {
      defaultModel: height('#provider-default-model'),
      search: height('#provider-model-search'),
      refresh: height('#provider-refresh'),
      customSummary: height('#provider-custom-summary'),
      customInput: height('#provider-model-add'),
      addModel: height('#provider-add-model'),
      optionMin: min('.provider-model-option'),
      removeMin: min('.provider-chip-remove'),
    }
  })()`)
  for (const [name, value] of Object.entries(heights)) {
    assert.equal(Math.round(value) >= 44, true, `${label}: ${name} touch height ${value} < 44`)
  }
}

async function verifyEscapeFocus(page: PageContext, label: string): Promise<void> {
  await page.evaluate(`(() => {
    const button = document.getElementById('provider-add')
    button.focus()
    button.click()
    return true
  })()`)
  await page.waitFor(`document.getElementById('provider-add-dialog').open`)
  await page.waitFor(`document.activeElement && document.activeElement.id === 'provider-new-name'`)
  await pressEscape(page)
  await page.waitFor(`!document.getElementById('provider-add-dialog').open`)
  await page.waitFor(`document.activeElement && document.activeElement.id === 'provider-add'`)
  const state = await page.evaluate<{ open: boolean; active: string; workHidden: boolean; insideDialog: boolean }>(`(() => {
    const dialog = document.getElementById('provider-add-dialog')
    return {
      open: dialog.open,
      active: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : 'none',
      workHidden: document.querySelector('[data-work-page="settings"]').hidden,
      insideDialog: Boolean(document.activeElement && dialog.contains(document.activeElement)),
    }
  })()`)
  assert.equal(state.open, false, `${label}: Escape closes add dialog`)
  assert.equal(state.workHidden, false, `${label}: settings stay open after Escape`)
  assert.equal(state.active, "provider-add", `${label}: focus returns to the add button`)
  assert.equal(state.insideDialog, false, `${label}: focus leaves closed dialog`)
}

async function verifyDesktopKeyboard(): Promise<void> {
  const start = fixture.devtools.events.length
  const page = await openPickerPage(1280, 900, 1, false, "dark")
  try {
    await page.evaluate(`(() => {
      const nodes = document.querySelectorAll('#provider-model-chips .provider-chip-remove')
      if (nodes.length === 0) throw new Error('expected an existing chip')
      nodes[nodes.length - 1].focus()
      return true
    })()`)
    await pressKey(page, "Tab", "Tab", 9)
    assert.equal(await activeId(page), "provider-model-search")
    await pressKey(page, "Tab", "Tab", 9)
    assert.equal(await activeId(page), "provider-refresh")
    await pressKey(page, "Enter", "Enter", 13, "\r")
    await page.waitFor(`!document.getElementById('provider-refresh').disabled && document.getElementById('provider-model-status').textContent.includes('已获取 2 个可选模型')`)
    await page.waitFor(`document.querySelector('#provider-model-option-${safeId(FETCHED_ONE)}:not(:disabled)')`)
    await page.evaluate(`document.getElementById('provider-refresh').focus()`)
    await pressKey(page, "Tab", "Tab", 9)
    await sleep(40)
    assert.equal(await activeId(page), `provider-model-option-${safeId(FETCHED_ONE)}`)
    await pressKey(page, " ", "Space", 32)
    await page.waitFor(`Boolean(document.querySelector('.provider-chip-remove[data-model="${FETCHED_ONE}"]'))`)
    await assertAddedOption(page, FETCHED_ONE)
    await page.evaluate(`document.getElementById('provider-model-search').focus()`)
    await tabUntil(page, "#provider-custom-summary", 4)
    assert.equal(await activeId(page), "provider-custom-summary")
    await pressKey(page, "Enter", "Enter", 13, "\r")
    await page.waitFor(`document.getElementById('provider-custom-model').open`)
    await pressKey(page, "Tab", "Tab", 9)
    assert.equal(await activeId(page), "provider-model-add")
    await page.devtools.send("Input.insertText", { text: KEYBOARD_ID }, page.sessionId)
    assert.equal(await selectorValue(page, "#provider-model-add"), KEYBOARD_ID)
    await pressKey(page, "Tab", "Tab", 9)
    assert.equal(await activeId(page), "provider-add-model")
    await pressKey(page, "Enter", "Enter", 13, "\r")
    await page.waitFor(`Boolean(document.querySelector('.provider-chip-remove[data-model="${KEYBOARD_ID}"]'))`)
    assert.equal(await selectorValue(page, "#provider-model-add"), "")
    await tabUntil(page, "#provider-default-model", 3)
    assert.equal(await activeId(page), "provider-default-model")
    await pressKey(page, "ArrowDown", "ArrowDown", 40)
    await page.waitFor(`document.getElementById('provider-default-model').value === ${JSON.stringify(FETCHED_ONE)}`)
    await assertNoOverflow(page, "desktop-dark")
    await saveShot(page, "desktop-dark.png")
    assertCleanErrors(start, "desktop-dark")
  } finally {
    await page.close()
  }
}

async function verifyMobileAddDialogShrink(page: PageContext, label: string): Promise<void> {
  await page.evaluate(`(() => {
    const button = document.getElementById('provider-add')
    button.focus()
    button.click()
    return true
  })()`)
  await page.waitFor(`document.getElementById('provider-add-dialog').open`)
  await page.evaluate(`document.getElementById('provider-new-apikey').focus()`)
  await setMetrics(page, 390, 420, 3, true)
  await page.waitFor(`window.innerHeight <= 421`)
  await page.waitFor(`(() => {
    const active = document.activeElement
    if (!active || active.id !== 'provider-new-apikey') return false
    const rect = active.getBoundingClientRect()
    return rect.top >= 0 && rect.bottom <= window.innerHeight + 1
  })()`)
  const state = await page.evaluate<{ active: string; top: number; bottom: number; vh: number; overflow: string; scrollTop: number }>(`(() => {
    const active = document.activeElement
    const rect = active.getBoundingClientRect()
    const dialog = document.getElementById('provider-add-dialog')
    return {
      active: active ? active.id : '',
      top: rect.top,
      bottom: rect.bottom,
      vh: window.innerHeight,
      overflow: getComputedStyle(dialog).overflowY,
      scrollTop: dialog.scrollTop,
    }
  })()`)
  assert.equal(state.active, "provider-new-apikey", `${label}: API key stays focused`)
  assert.equal(state.top >= 0, true, `${label}: focused input top ${state.top}`)
  assert.equal(state.bottom <= state.vh + 1, true, `${label}: focused input bottom ${state.bottom} > ${state.vh}`)
  assert.equal(state.overflow, "auto", `${label}: add dialog is scrollable`)
  await click(page, "#provider-add-cancel")
  await page.waitFor(`!document.getElementById('provider-add-dialog').open`)
  await assertNoOverflow(page, `${label}-add-dialog-shrunk`)
}

async function verifyMobileEditorShrink(page: PageContext, label: string): Promise<void> {
  await page.evaluate(`document.getElementById('provider-save').focus()`)
  await setMetrics(page, 390, 420, 3, true)
  await page.waitFor(`window.innerHeight <= 421`)
  await page.waitFor(`(() => {
    const active = document.activeElement
    if (!active || active.id !== 'provider-save') return false
    const rect = active.getBoundingClientRect()
    return rect.top >= 0 && rect.bottom <= window.innerHeight + 1
  })()`)
  const state = await page.evaluate<{ active: string; top: number; bottom: number; vh: number }>(`(() => {
    const active = document.activeElement
    const rect = active.getBoundingClientRect()
    return { active: active ? active.id : '', top: rect.top, bottom: rect.bottom, vh: window.innerHeight }
  })()`)
  assert.equal(state.active, "provider-save", `${label}: save stays focused`)
  assert.equal(state.top >= 0, true, `${label}: focused save top ${state.top}`)
  assert.equal(state.bottom <= state.vh + 1, true, `${label}: focused save bottom ${state.bottom} > ${state.vh}`)
  await assertNoOverflow(page, `${label}-editor-shrunk`)
}

async function verifyMobileRefreshAndAdd(page: PageContext, label: string): Promise<void> {
  assert.deepEqual((await modelDraftState(page)).chips, [FETCHED_TWO])
  await click(page, "#provider-refresh")
  await page.waitFor(`document.getElementById('provider-refresh').disabled === true && document.getElementById('provider-refresh-label').textContent === '刷新中…'`)
  await page.waitFor(`document.getElementById('provider-refresh').disabled === false && document.getElementById('provider-model-status').textContent.includes('已获取 2 个可选模型')`)
  await assertUnaddedOption(page, FETCHED_ONE)
  await assertAddedOption(page, FETCHED_TWO)
  await click(page, `#provider-model-option-${safeId(FETCHED_ONE)}`)
  await page.waitFor(`Boolean(document.querySelector('.provider-chip-remove[data-model="${FETCHED_ONE}"]'))`)
  await assertAddedOption(page, FETCHED_ONE)
  await setField(page, "#provider-default-model", FETCHED_ONE)
  assert.equal((await modelDraftState(page)).selected, FETCHED_ONE)
  await scrollPickerIntoView(page, "#provider-default-model")
  await saveShot(page, `${label}-options-selected.png`)
  await click(page, `.provider-chip-remove[data-model="${FETCHED_ONE}"]`)
  await page.waitFor(`document.getElementById('provider-default-model').value === ${JSON.stringify(FETCHED_TWO)}`)
  assert.equal((await modelDraftState(page)).message, `已移除模型 ${FETCHED_ONE}，默认模型已切换为 ${FETCHED_TWO}`)
}

async function verifyMobileFallbackAndStates(page: PageContext, label: string): Promise<void> {
  await click(page, "#provider-custom-summary")
  await page.waitFor(`document.getElementById('provider-custom-model').open`)
  await setField(page, "#provider-model-add", "bad id")
  await click(page, "#provider-add-model")
  await page.waitFor(`document.getElementById('provider-model-custom-error').hidden === false && document.getElementById('provider-model-custom-error').textContent === '模型 ID 不能包含空白或换行'`)
  await scrollPickerIntoView(page, "#provider-custom-model")
  await saveShot(page, `${label}-validation-error.png`)
  await setField(page, "#provider-model-add", "")
  await setField(page, "#provider-baseurl", `${fixture.modelOrigin}/fail`)
  await click(page, "#provider-refresh")
  await page.waitFor(`document.getElementById('provider-model-refresh-error').hidden === false`)
  await scrollPickerIntoView(page, "#provider-model-refresh-error")
  await saveShot(page, `${label}-refresh-failure.png`)
  await assertNoSecrets(page, [KNOWN_KEY], `${label} failure`)
  await setField(page, "#provider-baseurl", fixture.modelBaseUrl)
  await click(page, "#provider-model-retry")
  await page.waitFor(`document.getElementById('provider-model-refresh-error').hidden === true && document.getElementById('provider-model-status').textContent.includes('已获取 2 个可选模型')`)
  await setField(page, "#provider-baseurl", `${fixture.modelOrigin}/empty`)
  await click(page, "#provider-refresh")
  await page.waitFor(`document.getElementById('provider-model-status').textContent.includes('上游没有返回可选模型，请使用自定义模型 ID 添加')`)
  assert.equal(await page.evaluate<boolean>("document.getElementById('provider-model-refresh-error').hidden === true && document.getElementById('provider-custom-model').open"), true)
  await scrollPickerIntoView(page, "#provider-model-options-empty")
  await saveShot(page, `${label}-empty-catalog.png`)
  await click(page, "#provider-cancel")
  await page.waitFor(`document.getElementById('provider-editor').dataset.mode === 'default' && document.getElementById('provider-cancel').hidden`)
  assert.equal(await selectorValue(page, "#provider-baseurl"), fixture.modelBaseUrl)
  assert.deepEqual((await modelDraftState(page)).chips, [FETCHED_TWO])
  const snapshot = await providerSnapshot(page)
  const provider = snapshot.providers.find((entry) => entry.id === CTRL_PI_PROVIDER_ID)
  assert.equal(provider?.baseUrl, fixture.modelBaseUrl)
  assert.deepEqual(provider?.models.map((model) => model.id), [FETCHED_TWO])
  await assertNoSecrets(page, [KNOWN_KEY], `${label} cancel`)
}

async function verifyMobileViewport(scheme: "light" | "dark"): Promise<void> {
  const label = `mobile-${scheme}`
  const start = fixture.devtools.events.length
  const page = await openPickerPage(390, 844, 3, true, scheme)
  try {
    await verifyMobileAddDialogShrink(page, label)
    await setMetrics(page, 390, 844, 3, true)
    await page.waitFor(`window.innerHeight === 844`)
    await verifyMobileRefreshAndAdd(page, label)
    await verifyMobileFallbackAndStates(page, label)
    await verifyMobileEditorShrink(page, label)
    await setMetrics(page, 390, 844, 3, true)
    await page.waitFor(`window.innerHeight === 844`)
    await assertTouchTargets(page, label)
    await assertNoOverflow(page, `${label}-final`)
    await saveShot(page, `${label}.png`)
    assertCleanErrors(start, label)
  } finally {
    await page.close()
  }
}

async function verifyInitialPicker(page: PageContext): Promise<void> {
  const initial = await page.evaluate<{
    selectTag: string
    textInput: boolean
    labelFor: string
    values: string[]
    selected: string
    chips: string[]
    datalist: boolean
  }>(`(() => {
    const form = document.getElementById('provider-form')
    const select = document.getElementById('provider-default-model')
    const label = form.querySelector('label[for="provider-default-model"]')
    return {
      selectTag: select.tagName,
      textInput: Boolean(form.querySelector('input#provider-default-model')),
      labelFor: label ? label.textContent : '',
      values: Array.from(select.options).map((option) => option.value),
      selected: select.value,
      chips: Array.from(document.querySelectorAll('#provider-model-chips .provider-chip-id')).map((node) => node.textContent),
      datalist: Boolean(document.querySelector('datalist#provider-model-options')),
    }
  })()`)
  assert.equal(initial.selectTag, "SELECT")
  assert.equal(initial.textInput, false)
  assert.equal(initial.labelFor.includes("默认模型"), true)
  assert.deepEqual(initial.values, [KNOWN_ONE, KNOWN_TWO])
  assert.equal(initial.selected, KNOWN_ONE)
  assert.deepEqual(initial.chips, [KNOWN_ONE, KNOWN_TWO])
  assert.equal(initial.datalist, false)
  await assertAddedOption(page, KNOWN_ONE)
  await assertAddedOption(page, KNOWN_TWO)
}

async function verifyRefreshAndDefaultChange(page: PageContext): Promise<void> {
  await click(page, "#provider-refresh")
  await page.waitFor(`document.getElementById('provider-refresh').disabled === true && document.getElementById('provider-refresh').getAttribute('aria-busy') === 'true' && document.getElementById('provider-refresh-label').textContent === '刷新中…' && document.getElementById('provider-model-status').textContent.includes('正在从上游拉取可选模型')`)
  await page.waitFor(`document.getElementById('provider-refresh').disabled === false && document.getElementById('provider-refresh').getAttribute('aria-busy') === 'false' && document.getElementById('provider-refresh-label').textContent === '刷新模型列表' && document.getElementById('provider-model-status').textContent.includes('已获取 2 个可选模型')`)
  await assertUnaddedOption(page, FETCHED_ONE)
  await assertUnaddedOption(page, FETCHED_TWO)
  await assertAddedOption(page, KNOWN_ONE)
  await assertAddedOption(page, KNOWN_TWO)
  assert.deepEqual((await modelDraftState(page)).chips, [KNOWN_ONE, KNOWN_TWO])
  const afterRefresh = await providerSnapshot(page)
  const refreshed = afterRefresh.providers.find((provider) => provider.id === CTRL_PI_PROVIDER_ID)
  assert.deepEqual(refreshed?.models.map((model) => model.id), [KNOWN_ONE, KNOWN_TWO])
  assert.equal(refreshed?.defaultModel, KNOWN_ONE)
  assert.equal(fixture.modelRequests.some((entry) => entry.url.endsWith("/v1/models") && entry.authorization === `Bearer ${KNOWN_KEY}`), true)
  await click(page, `#provider-model-option-${safeId(FETCHED_ONE)}`)
  await page.waitFor(`Boolean(document.querySelector('.provider-chip-remove[data-model="${FETCHED_ONE}"]'))`)
  await assertAddedOption(page, FETCHED_ONE)
  await scrollPickerIntoView(page, "#provider-default-model")
  await saveShot(page, "desktop-light-options.png")
  const afterAdd = await modelDraftState(page)
  assert.deepEqual(afterAdd.chips, [KNOWN_ONE, KNOWN_TWO, FETCHED_ONE])
  assert.deepEqual(afterAdd.values, [KNOWN_ONE, KNOWN_TWO, FETCHED_ONE])
  assert.equal(afterAdd.selected, KNOWN_ONE)
  assert.equal(afterAdd.message.includes(`已添加模型 ${FETCHED_ONE}`), true)
  await setField(page, "#provider-default-model", FETCHED_ONE)
  const changed = await modelDraftState(page)
  assert.equal(changed.selected, FETCHED_ONE)
  assert.equal(changed.message, "")
}

async function verifyRemoveAllAndRestore(page: PageContext): Promise<void> {
  await click(page, `.provider-chip-remove[data-model="${FETCHED_ONE}"]`)
  await page.waitFor(`document.getElementById('provider-default-model').value === ${JSON.stringify(KNOWN_ONE)}`)
  const switched = await modelDraftState(page)
  assert.deepEqual(switched.values, [KNOWN_ONE, KNOWN_TWO])
  assert.equal(switched.message, `已移除模型 ${FETCHED_ONE}，默认模型已切换为 ${KNOWN_ONE}`)
  await click(page, `.provider-chip-remove[data-model="${KNOWN_ONE}"]`)
  await page.waitFor(`document.getElementById('provider-default-model').value === ${JSON.stringify(KNOWN_TWO)}`)
  assert.equal((await modelDraftState(page)).message, `已移除模型 ${KNOWN_ONE}，默认模型已切换为 ${KNOWN_TWO}`)
  await click(page, `.provider-chip-remove[data-model="${KNOWN_TWO}"]`)
  await page.waitFor(`document.getElementById('provider-default-model').disabled === true`)
  const empty = await modelDraftState(page)
  assert.deepEqual(empty.chips, [])
  assert.deepEqual(empty.values, [""])
  assert.equal(empty.disabled, true)
  assert.equal(empty.optionLabel, "先添加模型")
  assert.equal(empty.selected, "")
  assert.equal(empty.message.includes("请先添加模型"), true)
  await click(page, `#provider-model-option-${safeId(FETCHED_TWO)}`)
  await page.waitFor(`document.getElementById('provider-default-model').value === ${JSON.stringify(FETCHED_TWO)}`)
  const restored = await modelDraftState(page)
  assert.deepEqual(restored.chips, [FETCHED_TWO])
  assert.deepEqual(restored.values, [FETCHED_TWO])
  assert.equal(restored.disabled, false)
  assert.equal(restored.selected, FETCHED_TWO)
}

async function verifySaveReloadPicker(page: PageContext): Promise<void> {
  await click(page, "#provider-save")
  await page.waitFor(`!document.getElementById('provider-feedback').hidden && document.getElementById('provider-feedback').textContent.includes('已保存更改')`)
  await page.waitFor(`document.getElementById('providers-status').textContent.includes('已保存接入点')`)
  const saved = await providerSnapshot(page)
  const savedProvider = saved.providers.find((provider) => provider.id === CTRL_PI_PROVIDER_ID)
  assert.deepEqual(savedProvider?.models.map((model) => model.id), [FETCHED_TWO])
  assert.equal(savedProvider?.defaultModel, FETCHED_TWO)
  await assertNoSecrets(page, [KNOWN_KEY], "after picker save")
  await reloadPickerPage(page)
  const reloaded = await modelDraftState(page)
  assert.deepEqual(reloaded.chips, [FETCHED_TWO])
  assert.deepEqual(reloaded.values, [FETCHED_TWO])
  assert.equal(reloaded.selected, FETCHED_TWO)
  await assertAddedOption(page, FETCHED_TWO)
}

test("model picker 1280x900 light refreshes catalog, edits chips and default select, and persists on reload", async () => {
  const start = fixture.devtools.events.length
  const page = await openPickerPage(1280, 900, 1, false, "light")
  try {
    await verifyInitialPicker(page)
    await verifyRefreshAndDefaultChange(page)
    await verifyRemoveAllAndRestore(page)
    await verifySaveReloadPicker(page)
    await assertNoOverflow(page, "desktop-light")
    await saveShot(page, "desktop-light.png")
    assertCleanErrors(start, "desktop-light")
  } finally {
    await page.close()
  }
})

test("custom model validation shows aria-invalid errors and accepts a unique id", async () => {
  const start = fixture.devtools.events.length
  const page = await openPickerPage(1280, 900, 1, false, "light")
  try {
    await click(page, "#provider-custom-summary")
    await page.waitFor(`document.getElementById('provider-custom-model').open`)
    const before = await modelDraftState(page)
    assert.deepEqual(before.chips, [FETCHED_TWO])
    const cases: Array<{ value: string; message: string }> = [
      { value: "", message: "请输入模型 ID" },
      { value: "bad id", message: "模型 ID 不能包含空白或换行" },
      { value: FETCHED_TWO, message: `模型 ${FETCHED_TWO} 已在列表中` },
    ]
    for (const entry of cases) {
      await setField(page, "#provider-model-add", entry.value)
      await click(page, "#provider-add-model")
      await page.waitFor(`document.getElementById('provider-model-custom-error').hidden === false && document.getElementById('provider-model-custom-error').textContent === ${JSON.stringify(entry.message)}`)
      const errorState = await page.evaluate<{ role: string; text: string; invalid: string; hidden: boolean; chips: string[] }>(`(() => {
        const error = document.getElementById('provider-model-custom-error')
        const input = document.getElementById('provider-model-add')
        return {
          role: error.getAttribute('role') || '',
          text: error.textContent,
          invalid: input.getAttribute('aria-invalid') || '',
          hidden: error.hidden,
          chips: Array.from(document.querySelectorAll('#provider-model-chips .provider-chip-id')).map((node) => node.textContent),
        }
      })()`)
      assert.equal(errorState.role, "alert")
      assert.equal(errorState.text, entry.message)
      assert.equal(errorState.invalid, "true")
      assert.equal(errorState.hidden, false)
      assert.deepEqual(errorState.chips, before.chips)
      assert.deepEqual((await modelDraftState(page)).values, before.values)
      if (entry.value === "bad id") {
        await scrollPickerIntoView(page, "#provider-custom-model")
        await saveShot(page, "desktop-light-validation-error.png")
      }
    }
    await setField(page, "#provider-model-add", CUSTOM_ID)
    await page.waitFor(`document.getElementById('provider-model-custom-error').hidden === true && document.getElementById('provider-model-add').getAttribute('aria-invalid') === 'false'`)
    await click(page, "#provider-add-model")
    await page.waitFor(`Boolean(document.querySelector('.provider-chip-remove[data-model="${CUSTOM_ID}"]'))`)
    assert.equal(await selectorValue(page, "#provider-model-add"), "")
    assert.equal(await page.evaluate<boolean>("document.getElementById('provider-model-custom-error').hidden === true && document.getElementById('provider-model-add').getAttribute('aria-invalid') === 'false'"), true)
    await assertAddedOption(page, CUSTOM_ID)
    const added = await modelDraftState(page)
    assert.deepEqual(added.chips, [FETCHED_TWO, CUSTOM_ID])
    assert.deepEqual(added.values, [FETCHED_TWO, CUSTOM_ID])
    assert.equal(added.selected, FETCHED_TWO)
    await click(page, "#provider-cancel")
    await page.waitFor(`document.getElementById('provider-editor').dataset.mode === 'default' && document.getElementById('provider-cancel').hidden`)
    assert.deepEqual((await modelDraftState(page)).chips, [FETCHED_TWO])
    assertCleanErrors(start, "validation")
  } finally {
    await page.close()
  }
})

async function verifyRefreshFailureRetry(page: PageContext): Promise<void> {
  const before = await providerSnapshot(page)
  const beforeProvider = before.providers.find((provider) => provider.id === CTRL_PI_PROVIDER_ID)
  assert.deepEqual(beforeProvider?.models.map((model) => model.id), [FETCHED_TWO])
  assert.equal(beforeProvider?.defaultModel, FETCHED_TWO)
  await setField(page, "#provider-baseurl", `${fixture.modelOrigin}/fail`)
  await click(page, "#provider-refresh")
  await page.waitFor(`document.getElementById('provider-model-refresh-error').hidden === false`)
  const failed = await page.evaluate<{ error: string; retryVisible: boolean; detailsOpen: boolean; chips: string[]; scrollWidth: number }>(`(() => {
    const error = document.getElementById('provider-model-refresh-error')
    const retry = document.getElementById('provider-model-retry')
    const rect = retry.getBoundingClientRect()
    return {
      error: error.textContent,
      retryVisible: !retry.hidden && rect.width > 0 && rect.height > 0,
      detailsOpen: document.getElementById('provider-custom-model').open,
      chips: Array.from(document.querySelectorAll('#provider-model-chips .provider-chip-id')).map((node) => node.textContent),
      scrollWidth: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`)
  assert.equal(failed.error.includes("拉取模型失败"), true)
  assert.equal(failed.error.includes("500"), true)
  assert.equal(failed.error.includes(KNOWN_KEY), false)
  assert.equal(failed.error.includes("credential"), true)
  assert.equal(failed.retryVisible, true)
  assert.equal(failed.detailsOpen, true)
  assert.deepEqual(failed.chips, [FETCHED_TWO])
  assert.equal(failed.scrollWidth <= 1, true)
  await scrollPickerIntoView(page, "#provider-model-refresh-error")
  await saveShot(page, "desktop-light-refresh-failure.png")
  assert.equal(fixture.modelRequests.some((entry) => entry.url.endsWith("/fail/models") && entry.authorization === `Bearer ${KNOWN_KEY}`), true)
  await assertNoSecrets(page, [KNOWN_KEY], "after refresh failure")
  await setField(page, "#provider-baseurl", fixture.modelBaseUrl)
  await click(page, "#provider-model-retry")
  await page.waitFor(`document.getElementById('provider-model-refresh-error').hidden === true && document.getElementById('provider-model-status').textContent.includes('已获取 2 个可选模型')`)
  await assertUnaddedOption(page, FETCHED_ONE)
  await assertAddedOption(page, FETCHED_TWO)
  assert.deepEqual((await modelDraftState(page)).chips, [FETCHED_TWO])
}

async function verifyEmptyDraftAndCancel(page: PageContext): Promise<void> {
  await setField(page, "#provider-baseurl", `${fixture.modelOrigin}/empty`)
  await click(page, "#provider-refresh")
  await page.waitFor(`document.getElementById('provider-model-status').textContent.includes('上游没有返回可选模型，请使用自定义模型 ID 添加')`)
  const empty = await page.evaluate<{ errorHidden: boolean; detailsOpen: boolean; refreshDisabled: boolean; customReady: boolean; chips: string[] }>(`(() => {
    const details = document.getElementById('provider-custom-model')
    const input = document.getElementById('provider-model-add')
    const add = document.getElementById('provider-add-model')
    return {
      errorHidden: document.getElementById('provider-model-refresh-error').hidden,
      detailsOpen: details.open,
      refreshDisabled: document.getElementById('provider-refresh').disabled,
      customReady: !details.hidden && input.getBoundingClientRect().height >= 44 && add.getBoundingClientRect().height >= 44,
      chips: Array.from(document.querySelectorAll('#provider-model-chips .provider-chip-id')).map((node) => node.textContent),
    }
  })()`)
  assert.equal(empty.errorHidden, true)
  assert.equal(empty.detailsOpen, true)
  assert.equal(empty.refreshDisabled, false)
  assert.equal(empty.customReady, true)
  assert.deepEqual(empty.chips, [FETCHED_TWO])
  await scrollPickerIntoView(page, "#provider-model-options-empty")
  await saveShot(page, "desktop-light-empty-catalog.png")
  await click(page, "#provider-cancel")
  await page.waitFor(`document.getElementById('provider-editor').dataset.mode === 'default' && document.getElementById('provider-cancel').hidden`)
  assert.equal(await selectorValue(page, "#provider-baseurl"), fixture.modelBaseUrl)
  assert.deepEqual((await modelDraftState(page)).chips, [FETCHED_TWO])
  const after = await providerSnapshot(page)
  const afterProvider = after.providers.find((provider) => provider.id === CTRL_PI_PROVIDER_ID)
  assert.equal(afterProvider?.baseUrl, fixture.modelBaseUrl)
  assert.deepEqual(afterProvider?.models.map((model) => model.id), [FETCHED_TWO])
  assert.equal(afterProvider?.defaultModel, FETCHED_TWO)
  await assertNoSecrets(page, [KNOWN_KEY], "after refresh cancel")
}

test("refresh failure, retry and empty catalog keep drafts local until cancellation", async () => {
  const start = fixture.devtools.events.length
  const page = await openPickerPage(1280, 900, 1, false, "light")
  try {
    await verifyRefreshFailureRetry(page)
    await verifyEmptyDraftAndCancel(page)
    assertCleanErrors(start, "failure-empty")
  } finally {
    await page.close()
  }
})

async function createZeroModelProvider(): Promise<void> {
  const response = await fetch(`${fixture.url}api/v1/providers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "picker-empty",
      name: "空模型接入点",
      protocol: "openai-completions",
      baseUrl: fixture.modelBaseUrl,
      headers: {},
      models: [],
      defaultModel: "",
      enabled: true,
      default: false,
    }),
  })
  assert.equal(response.status, 200)
}

async function verifyZeroModelEmptyCatalog(): Promise<void> {
  const start = fixture.devtools.events.length
  await createZeroModelProvider()
  const page = await openPickerPage(1280, 900, 1, false, "light")
  try {
    await openProviderById(page, "picker-empty")
    const initial = await modelDraftState(page)
    assert.deepEqual(initial.chips, [])
    assert.deepEqual(initial.values, [""])
    assert.equal(initial.disabled, true)
    await setField(page, "#provider-baseurl", `${fixture.modelOrigin}/empty`)
    await click(page, "#provider-refresh")
    await page.waitFor(`document.getElementById('provider-model-options-empty').hidden === false && document.getElementById('provider-model-options-empty').textContent.includes('上游没有返回可选模型')`)
    const empty = await page.evaluate<{ text: string; status: string; errorHidden: boolean; detailsOpen: boolean; refreshDisabled: boolean; customReady: boolean; uniqueId: boolean; options: number }>(`(() => {
      const details = document.getElementById('provider-custom-model')
      const input = document.getElementById('provider-model-add')
      const add = document.getElementById('provider-add-model')
      return {
        text: document.getElementById('provider-model-options-empty').textContent,
        status: document.getElementById('provider-model-status').textContent,
        errorHidden: document.getElementById('provider-model-refresh-error').hidden,
        detailsOpen: details.open,
        refreshDisabled: document.getElementById('provider-refresh').disabled,
        customReady: !details.hidden && input.getBoundingClientRect().height >= 44 && add.getBoundingClientRect().height >= 44,
        uniqueId: document.querySelectorAll('#provider-model-options-empty').length === 1,
        options: document.querySelectorAll('#provider-model-options .provider-model-option').length,
      }
    })()`)
    assert.equal(empty.text, "上游没有返回可选模型，请使用自定义模型 ID")
    assert.equal(empty.status.includes("上游没有返回可选模型"), true)
    assert.equal(empty.errorHidden, true)
    assert.equal(empty.detailsOpen, true)
    assert.equal(empty.refreshDisabled, false)
    assert.equal(empty.customReady, true)
    assert.equal(empty.uniqueId, true)
    assert.equal(empty.options, 0)
    await click(page, "#provider-cancel")
    await page.waitFor(`document.getElementById('provider-editor').dataset.mode === 'default' && document.getElementById('provider-cancel').hidden`)
    assert.equal(await selectorValue(page, "#provider-baseurl"), fixture.modelBaseUrl)
    const after = await providerSnapshot(page)
    const provider = after.providers.find((entry) => entry.id === "picker-empty")
    assert.equal(provider?.baseUrl, fixture.modelBaseUrl)
    assert.deepEqual(provider?.models.map((model) => model.id), [])
    assert.equal(provider?.defaultModel, "")
    assertCleanErrors(start, "empty-zero-model")
  } finally {
    await page.close()
    await fetch(`${fixture.url}api/v1/providers/picker-empty`, { method: "DELETE" })
  }
}

test("empty upstream models show empty placeholder and keep a zero-model provider untouched on cancel", async () => {
  await verifyZeroModelEmptyCatalog()
})

test("keyboard and touch layouts stay reachable with small viewports and no console errors", async () => {
  await verifyDesktopKeyboard()
  await verifyMobileViewport("light")
  await verifyMobileViewport("dark")
})

test("legacy refresh-models endpoint remains available for existing integrations", async () => {
  const response = await fetch(`${fixture.url}api/v1/providers/${encodeURIComponent(CTRL_PI_PROVIDER_ID)}/refresh-models`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  })
  assert.equal(response.status, 200)
  const payload = (await response.json()) as { fetched: number; provider: { models: Array<{ id: string }>; defaultModel: string } }
  assert.equal(payload.fetched, 2)
  assert.deepEqual(payload.provider.models.map((model) => model.id), [FETCHED_ONE, FETCHED_TWO])
})

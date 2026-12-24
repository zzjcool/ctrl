import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdirSync, writeFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { CTRL_PI_MODEL, CTRL_PI_PROVIDER_ID } from "../../src/shared/ctrl-pi.ts"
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

const AGENT = "providers-e2e"
const MIGRATED_KEY = "dgjvka-bqkzcx-jkp-7261"
const ADDED_KEY = "tjqnvx-ukcz-dmwl-8414"
const UI_CHECK_ID = "ui-check"

interface Fixture {
  running: RunningServer
  root: string
  workspace: string
  profile: string
  chrome: ReturnType<typeof spawnChrome>
  devtools: Devtools
  modelServer: ReturnType<typeof createServer>
  modelBaseUrl: string
  modelRequests: Array<{ url: string; authorization: string | undefined }>
  url: string
}

interface ProviderSnapshot {
  defaultProvider: string
  providers: Array<{
    id: string
    name: string
    protocol: string
    baseUrl: string
    enabled: boolean
    isDefault: boolean
    apiKey: { configured: boolean; masked: string; source: string; envOverride: boolean }
    headers: Record<string, string>
    timeoutMs?: number
    models: Array<{ id: string; name?: string }>
    defaultModel: string
  }>
}

let fixture: Fixture

function seedPi(root: string, baseUrl: string): void {
  const agentDir = path.join(root, "pi-agent")
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(
    path.join(agentDir, "auth.json"),
    JSON.stringify({
      [CTRL_PI_PROVIDER_ID]: {
        type: "oauth",
        access: MIGRATED_KEY,
        refresh: "none",
        expires: 1,
        baseUrl,
        api: "openai-responses",
      },
    }),
  )
  writeFileSync(
    path.join(agentDir, "models-store.json"),
    JSON.stringify({
      [CTRL_PI_PROVIDER_ID]: {
        checkedAt: 1,
        models: [
          {
            id: CTRL_PI_MODEL,
            name: "UI Migrated Model",
            api: "openai-responses",
            baseUrl,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200000,
            maxTokens: 8192,
          },
        ],
      },
    }),
  )
  writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: CTRL_PI_PROVIDER_ID, defaultModel: CTRL_PI_MODEL }),
  )
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.PI_DURABLE_BASE_URL
  delete env.PI_DURABLE_API_KEY
  delete env.PI_DURABLE_MODEL
  return env
}

before(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-providers-e2e-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-providers-e2e-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-providers-e2e-chrome-"))
  const modelRequests: Array<{ url: string; authorization: string | undefined }> = []
  const modelServer = createServer((request: IncomingMessage, response: ServerResponse) => {
    modelRequests.push({ url: request.url ?? "", authorization: request.headers.authorization })
    if ((request.url ?? "").endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(
        JSON.stringify({
          data: [{ id: "ui/fetched-one" }, { id: "ui/fetched-two" }],
        }),
      )
      return
    }
    response.writeHead(404, { "content-type": "application/json" })
    response.end(JSON.stringify({ error: "not found" }))
  })
  await new Promise<void>((resolve) => modelServer.listen(0, "127.0.0.1", resolve))
  const port = (modelServer.address() as AddressInfo).port
  const modelBaseUrl = `http://127.0.0.1:${port}/v1`
  seedPi(root, modelBaseUrl)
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

function makePageContext(devtools: Devtools, sessionId: string, targetId: string, mobile: boolean): PageContext {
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
    await devtools.send(
      "Emulation.setEmulatedMedia",
      { media: "", features: mediaFeatures(next, mobile) },
      sessionId,
    )
  }
  const screenshot = async (file?: string): Promise<string> => {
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

function itemSelector(id: string): string {
  return `.provider-item[data-provider-id="${id}"]`
}

function rowSelector(id: string): string {
  return `.provider-row[data-provider="${id}"]`
}

async function waitForProvidersReady(page: PageContext): Promise<void> {
  await page.waitFor(`document.querySelector('#providers-list .provider-item[data-provider-id="${CTRL_PI_PROVIDER_ID}"]')`)
  await page.waitFor(`(() => {
    const editor = document.getElementById('provider-editor')
    const item = document.querySelector('.provider-item.is-open')
    return editor && !editor.hidden && item && item.contains(editor) && editor.dataset.mode === 'default' && Boolean(editor.querySelector('#provider-form'))
  })()`)
}

async function openProviderPage(
  width: number,
  height: number,
  deviceScaleFactor: number,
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
  await devtools.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile }, sessionId)
  if (mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId)
  await devtools.send("Emulation.setEmulatedMedia", { media: "", features: mediaFeatures(scheme, mobile) }, sessionId)
  const page = makePageContext(devtools, sessionId, targetId, mobile)
  await devtools.send("Page.navigate", { url: fixture.url }, sessionId)
  await page.waitFor(`document.querySelector('[data-work-open="settings"]')`)
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting')`)
  await page.evaluate(`(() => { document.querySelector('[data-work-open="settings"]').click(); return true })()`)
  await page.waitFor(`!document.querySelector('[data-work-page="settings"]').hidden`)
  await waitForProvidersReady(page)
  return page
}

async function openSettingsAgain(page: PageContext): Promise<void> {
  await page.devtools.send("Page.navigate", { url: fixture.url }, page.sessionId)
  await page.waitFor(`document.querySelector('[data-work-open="settings"]')`)
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting')`)
  await page.evaluate(`(() => { document.querySelector('[data-work-open="settings"]').click(); return true })()`)
  await page.waitFor(`!document.querySelector('[data-work-page="settings"]').hidden`)
  await waitForProvidersReady(page)
}

async function openProvider(page: PageContext, id: string): Promise<void> {
  const selector = itemSelector(id)
  await page.evaluate(`(() => {
    const item = document.querySelector(${JSON.stringify(selector)})
    if (!item) throw new Error('missing provider item ' + ${JSON.stringify(id)})
    const editor = document.getElementById('provider-editor')
    if (!editor || editor.hidden || !item.contains(editor)) item.querySelector('.provider-row').click()
    return true
  })()`)
  await page.waitFor(`(() => {
    const item = document.querySelector(${JSON.stringify(selector)})
    const editor = document.getElementById('provider-editor')
    const form = editor && editor.querySelector('#provider-form')
    return item && item.classList.contains('is-open') && editor && !editor.hidden && item.contains(editor) && editor.dataset.mode === 'default' && Boolean(form)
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

async function click(page: PageContext, selector: string): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) throw new Error('missing ' + ${JSON.stringify(selector)})
    node.click()
    return true
  })()`)
}

async function pressEscape(page: PageContext): Promise<void> {
  await page.devtools.send("Page.bringToFront", {}, page.sessionId)
  await page.devtools.send(
    "Input.dispatchKeyEvent",
    { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
    page.sessionId,
  )
  await page.devtools.send(
    "Input.dispatchKeyEvent",
    { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
    page.sessionId,
  )
}

async function itemText(page: PageContext, id: string): Promise<string> {
  return await page.evaluate<string>(`(() => {
    const item = document.querySelector(${JSON.stringify(itemSelector(id))})
    return item ? item.innerText : ''
  })()`)
}

async function selectorText(page: PageContext, selector: string): Promise<string> {
  return await page.evaluate<string>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    return node ? node.innerText : ''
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

async function providerSnapshot(page: PageContext): Promise<ProviderSnapshot> {
  return await page.evaluate<ProviderSnapshot>(`(async () => {
    const response = await fetch('/api/v1/providers')
    return await response.json()
  })()`)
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
  const overflow = await page.evaluate<{ doc: number; items: number; editor: number; form: number }>(`(() => {
    const doc = document.documentElement.scrollWidth - document.documentElement.clientWidth
    const items = Math.max(0, ...Array.from(document.querySelectorAll('#providers-list .provider-item')).map((node) => node.scrollWidth - node.clientWidth))
    const editorNode = document.querySelector('#provider-editor')
    const formNode = document.querySelector('#provider-form')
    const editor = editorNode && !editorNode.hidden ? editorNode.scrollWidth - editorNode.clientWidth : 0
    const form = formNode ? formNode.scrollWidth - formNode.clientWidth : 0
    return { doc, items, editor, form }
  })()`)
  assert.equal(overflow.doc <= 1, true, `${label}: document scrolls horizontally by ${overflow.doc}px`)
  assert.equal(overflow.items <= 1, true, `${label}: provider item scrolls horizontally by ${overflow.items}px`)
  assert.equal(overflow.editor <= 1, true, `${label}: provider editor scrolls horizontally by ${overflow.editor}px`)
  assert.equal(overflow.form <= 1, true, `${label}: provider form scrolls horizontally by ${overflow.form}px`)
}

async function assertFormLabels(page: PageContext, selector = "#provider-form"): Promise<void> {
  const result = await page.evaluate<{ missing: string[]; fields: number }>(`(() => {
    const form = document.querySelector(${JSON.stringify(selector)})
    if (!form) return { missing: [${JSON.stringify(selector)}], fields: 0 }
    const fields = Array.from(form.querySelectorAll('input, select, textarea'))
    const missing = []
    for (const field of fields) {
      const hasFor = Boolean(field.id) && Boolean(form.querySelector('label[for="' + field.id + '"]'))
      const hasAria = (field.getAttribute('aria-label') || '').trim() !== ''
      const wrapped = Boolean(field.closest('label.provider-switch'))
      if (!field.id) missing.push('(no id)')
      else if (!hasFor && !hasAria && !wrapped) missing.push(field.id)
    }
    return { missing, fields: fields.length }
  })()`)
  assert.equal(result.fields > 0, true, `${selector} exposes controls`)
  assert.deepEqual(result.missing, [], `every control in ${selector} has a label`)
}

async function assertTouchTargets(page: PageContext, label: string): Promise<void> {
  const heights = await page.evaluate<Record<string, number>>(`(() => {
    const height = (selector) => {
      const node = document.querySelector(selector)
      if (!node) return -1
      return node.getBoundingClientRect().height
    }
    const switchInput = document.getElementById('provider-enabled')
    const switchLabel = switchInput ? switchInput.closest('.provider-switch') : null
    const rows = Array.from(document.querySelectorAll('#providers-list .provider-row')).map((node) => node.getBoundingClientRect().height)
    return {
      add: height('#provider-add'),
      test: height('#provider-test'),
      save: height('#provider-save'),
      keyToggle: height('#provider-key-toggle'),
      enabledSwitch: switchLabel ? switchLabel.getBoundingClientRect().height : -1,
      rowMin: rows.length === 0 ? -1 : Math.min(...rows),
    }
  })()`)
  for (const [name, value] of Object.entries(heights)) {
    assert.equal(Math.round(value) >= 44, true, `${label}: ${name} touch height ${value} < 44`)
  }
}

async function assertDialogFits(page: PageContext, selector: string, label: string): Promise<void> {
  const rect = await page.evaluate<{
    open: boolean
    left: number
    top: number
    right: number
    bottom: number
    vw: number
    vh: number
    scroll: number
    bodyScroll: number
  } | null>(`(() => {
    const dialog = document.querySelector(${JSON.stringify(selector)})
    if (!dialog) return null
    const box = dialog.getBoundingClientRect()
    const body = dialog.querySelector('.settings-dialog-body')
    return {
      open: dialog.open === true,
      left: box.left,
      top: box.top,
      right: box.right,
      bottom: box.bottom,
      vw: window.innerWidth,
      vh: window.innerHeight,
      scroll: dialog.scrollWidth - dialog.clientWidth,
      bodyScroll: body ? body.scrollWidth - body.clientWidth : 0,
    }
  })()`)
  assert.ok(rect, `${label}: dialog exists`)
  assert.equal(rect.open, true, `${label}: dialog is open`)
  assert.equal(rect.left >= -1, true, `${label}: dialog left ${rect.left}`)
  assert.equal(rect.top >= -1, true, `${label}: dialog top ${rect.top}`)
  assert.equal(rect.right <= rect.vw + 1, true, `${label}: dialog right ${rect.right} exceeds ${rect.vw}`)
  assert.equal(rect.bottom <= rect.vh + 1, true, `${label}: dialog bottom ${rect.bottom} exceeds ${rect.vh}`)
  assert.equal(rect.scroll <= 1, true, `${label}: dialog scrolls horizontally by ${rect.scroll}px`)
  assert.equal(rect.bodyScroll <= 1, true, `${label}: dialog body scrolls horizontally by ${rect.bodyScroll}px`)
}

function errorsSince(start: number): string[] {
  return consoleErrors(fixture.devtools.events, start)
}

type MigratedProviderState = {
  editorHidden: boolean
  editorMode: string
  insideOpen: boolean
  expanded: string | null
  nameValue: string
  protocol: string
  baseUrl: string
  defaultModel: string
  enabled: boolean
  isDefault: boolean
  defaultDisabled: boolean
  idValue: string
  idReadOnly: boolean
  keyValue: string
  keyStatus: string
  keyHint: string
  keyPlaceholder: string
  rowMeta: string
  rowState: string
  defaultTagHidden: boolean
}

async function collectMigratedProviderState(page: PageContext, item: string, row: string): Promise<MigratedProviderState> {
  return await page.evaluate<MigratedProviderState>(`(() => {
    const item = document.querySelector(${JSON.stringify(item)})
    const row = document.querySelector(${JSON.stringify(row)})
    const editor = document.getElementById('provider-editor')
    const enabled = document.getElementById('provider-enabled')
    const def = document.getElementById('provider-default')
    const id = document.getElementById('provider-id')
    const key = document.getElementById('provider-apikey')
    const tag = item ? item.querySelector('.provider-row .provider-default-tag') : null
    return {
      editorHidden: editor.hidden,
      editorMode: editor.dataset.mode,
      insideOpen: Boolean(item && item.classList.contains('is-open') && item.contains(editor)),
      expanded: row ? row.getAttribute('aria-expanded') : null,
      nameValue: document.getElementById('provider-name').value,
      protocol: document.getElementById('provider-protocol').value,
      baseUrl: document.getElementById('provider-baseurl').value,
      defaultModel: document.getElementById('provider-default-model').value,
      enabled: enabled.checked,
      isDefault: def.checked,
      defaultDisabled: def.disabled,
      idValue: id.value,
      idReadOnly: id.readOnly,
      keyValue: key.value,
      keyStatus: document.getElementById('provider-key-status').textContent,
      keyHint: document.getElementById('provider-key-hint').textContent,
      keyPlaceholder: key.placeholder,
      rowMeta: item.querySelector('.provider-row-meta').innerText,
      rowState: item.querySelector('.provider-row-state').innerText,
      defaultTagHidden: tag ? tag.hidden : true,
    }
  })()`)
}

function assertMigratedProviderState(state: MigratedProviderState): void {
  assert.equal(state.editorHidden, false)
  assert.equal(state.editorMode, "default")
  assert.equal(state.insideOpen, true)
  assert.equal(state.expanded, "true")
  assert.equal(state.nameValue, "默认接入点")
  assert.equal(state.protocol, "openai-responses")
  assert.equal(state.baseUrl, fixture.modelBaseUrl)
  assert.equal(state.defaultModel, CTRL_PI_MODEL)
  assert.equal(state.enabled, true)
  assert.equal(state.isDefault, true)
  assert.equal(state.defaultDisabled, true)
  assert.equal(state.idValue, CTRL_PI_PROVIDER_ID)
  assert.equal(state.idReadOnly, true)
  assert.equal(state.keyValue, "")
  assert.equal(state.keyStatus.includes("已配置"), true)
  assert.equal(state.keyStatus.includes("••••"), true)
  assert.equal(state.keyHint.includes("来源：配置"), true)
  assert.equal(state.keyPlaceholder.includes("••••"), true)
  assert.equal(state.rowMeta.includes("已启用"), true)
  assert.equal(state.rowMeta.includes("OpenAI Responses"), true)
  assert.equal(state.rowMeta.includes("密钥"), true)
  assert.equal(state.rowMeta.includes("••••"), true)
  assert.equal(state.rowMeta.includes("1 个模型"), true)
  assert.equal(state.rowState.includes("未测试"), true)
  assert.equal(state.defaultTagHidden, false)
}

async function verifyMigratedProvider(page: PageContext): Promise<void> {
  const item = itemSelector(CTRL_PI_PROVIDER_ID)
  const row = rowSelector(CTRL_PI_PROVIDER_ID)
  const text = await itemText(page, CTRL_PI_PROVIDER_ID)
  assert.equal(text.includes("默认接入点"), true)
  assert.equal(text.includes(fixture.modelBaseUrl), true)
  assert.equal(text.includes("OpenAI Responses"), true)
  assert.equal(text.includes(CTRL_PI_MODEL), true)
  assert.equal(text.includes("默认"), true)
  assert.equal(text.includes("已启用"), true)
  assert.equal(text.includes(MIGRATED_KEY), false)
  assert.equal(text.includes("••••"), true)
  const state = await collectMigratedProviderState(page, item, row)
  assertMigratedProviderState(state)
  assert.equal((await pageText(page)).includes(MIGRATED_KEY), false)
}

async function verifyKeyToggle(page: PageContext): Promise<void> {
  const before = await page.evaluate<string>("document.getElementById('provider-apikey').type")
  assert.equal(before, "password")
  await click(page, "#provider-key-toggle")
  await page.waitFor(`document.getElementById('provider-apikey').type === 'text' && document.getElementById('provider-key-toggle').getAttribute('aria-pressed') === 'true' && document.getElementById('provider-key-toggle').getAttribute('aria-label') === '隐藏密钥'`)
  await click(page, "#provider-key-toggle")
  await page.waitFor(`document.getElementById('provider-apikey').type === ${JSON.stringify(before)} && document.getElementById('provider-key-toggle').getAttribute('aria-pressed') === 'false' && document.getElementById('provider-key-toggle').getAttribute('aria-label') === '显示密钥'`)
}

async function verifyRowCollapse(page: PageContext): Promise<void> {
  const item = itemSelector(CTRL_PI_PROVIDER_ID)
  const row = rowSelector(CTRL_PI_PROVIDER_ID)
  const initial = await page.evaluate<{ expanded: string | null; inside: boolean; hidden: boolean }>(`(() => {
    const item = document.querySelector(${JSON.stringify(item)})
    const row = document.querySelector(${JSON.stringify(row)})
    const editor = document.getElementById('provider-editor')
    return { expanded: row.getAttribute('aria-expanded'), inside: Boolean(item && item.contains(editor)), hidden: editor.hidden }
  })()`)
  assert.equal(initial.expanded, "true")
  assert.equal(initial.inside, true)
  assert.equal(initial.hidden, false)
  await click(page, row)
  await page.waitFor(`!document.querySelector(${JSON.stringify(item)}).classList.contains('is-open') && document.querySelector(${JSON.stringify(row)}).getAttribute('aria-expanded') === 'false' && document.getElementById('provider-editor').hidden && !document.querySelector('.provider-item.is-open')`)
  await click(page, row)
  await page.waitFor(`(() => {
    const item = document.querySelector(${JSON.stringify(item)})
    const row = document.querySelector(${JSON.stringify(row)})
    const editor = document.getElementById('provider-editor')
    return item.classList.contains('is-open') && row.getAttribute('aria-expanded') === 'true' && !editor.hidden && item.contains(editor) && Boolean(editor.querySelector('#provider-form'))
  })()`)
  const reopened = await page.evaluate<string | null>(`document.querySelector(${JSON.stringify(row)}).getAttribute('aria-expanded')`)
  assert.equal(reopened, "true")
}

async function verifyAddDialogCancel(page: PageContext, label: string): Promise<void> {
  const dialog = "#provider-add-dialog"
  await click(page, "#provider-add")
  await page.waitFor(`document.getElementById('provider-add-dialog').open`)
  await assertFormLabels(page, "#provider-add-form")
  await assertDialogFits(page, dialog, `${label} add dialog`)
  await setField(page, "#provider-new-name", "临时取消")
  await click(page, "#provider-add-cancel")
  await page.waitFor(`!document.getElementById('provider-add-dialog').open`)
  assert.equal(await page.evaluate<boolean>("!document.getElementById('provider-editor').hidden"), true)
  await click(page, "#provider-add")
  await page.waitFor(`document.getElementById('provider-add-dialog').open`)
  assert.equal(await page.evaluate<string>("document.getElementById('provider-new-name').value"), "")
  await assertDialogFits(page, dialog, `${label} add dialog reopen`)
  await click(page, "#provider-add-cancel")
  await page.waitFor(`!document.getElementById('provider-add-dialog').open`)
}

async function verifyAddDialogEscape(page: PageContext, label: string): Promise<void> {
  await click(page, "#provider-add")
  await page.waitFor(`document.getElementById('provider-add-dialog').open`)
  await assertDialogFits(page, "#provider-add-dialog", `${label} add dialog escape`)
  await pressEscape(page)
  await sleep(120)
  const escapeState = await page.evaluate<{ open: boolean; workHidden: boolean; dialogs: number; active: string }>(`(() => ({
    open: document.getElementById('provider-add-dialog').open,
    workHidden: document.querySelector('[data-work-page="settings"]').hidden,
    dialogs: document.querySelectorAll('dialog[open]').length,
    active: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : 'none'
  }))()`)
  assert.equal(escapeState.open, false, `${label}: Escape closes only the dialog: ${JSON.stringify(escapeState)}`)
  assert.equal(escapeState.workHidden, false, `${label}: settings stay open: ${JSON.stringify(escapeState)}`)
}

async function verifyClearDialogCancel(page: PageContext, label: string): Promise<void> {
  await click(page, "#provider-key-clear")
  await page.waitFor(`document.getElementById('provider-clear-dialog').open`)
  await assertDialogFits(page, "#provider-clear-dialog", `${label} clear dialog`)
  const target = await selectorText(page, "#provider-clear-target")
  assert.equal(target.includes("默认接入点"), true)
  assert.equal(target.includes("••••"), true)
  assert.equal(target.includes(MIGRATED_KEY), false)
  await click(page, "#provider-clear-cancel")
  await page.waitFor(`!document.getElementById('provider-clear-dialog').open`)
  const meta = await selectorText(page, `${rowSelector(CTRL_PI_PROVIDER_ID)} .provider-row-meta`)
  assert.equal(meta.includes("密钥"), true)
  assert.equal(meta.includes("••••"), true)
  assert.equal(meta.includes("密钥未配置"), false)
}

async function verifyDeleteDialogCancel(page: PageContext, label: string): Promise<void> {
  await click(page, "#provider-delete")
  await page.waitFor(`document.getElementById('provider-delete-dialog').open`)
  await assertDialogFits(page, "#provider-delete-dialog", `${label} delete dialog`)
  const target = await selectorText(page, "#provider-delete-target")
  assert.equal(target.includes("默认接入点"), true)
  await click(page, "#provider-delete-cancel")
  await page.waitFor(`!document.getElementById('provider-delete-dialog').open`)
  assert.equal(await page.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(itemSelector(CTRL_PI_PROVIDER_ID))}))`), true)
}

async function addDraftModel(page: PageContext, id: string): Promise<void> {
  await setField(page, "#provider-model-add", id)
  await click(page, "#provider-add-model")
  await page.waitFor(`Boolean(document.querySelector(${JSON.stringify(`.provider-chip-remove[data-model="${id}"]`)}))`)
  assert.equal(await selectorValue(page, "#provider-model-add"), "")
}

async function submitNewProviderThroughDialog(page: PageContext): Promise<void> {
  await click(page, "#provider-add")
  await page.waitFor(`document.getElementById('provider-add-dialog').open`)
  await assertFormLabels(page, "#provider-add-form")
  await click(page, "#provider-add-submit")
  await page.waitFor(`!document.getElementById('provider-new-error').hidden`)
  assert.equal((await selectorText(page, "#provider-new-error")).includes("请填写供应商名称"), true)
  await setField(page, "#provider-new-name", "验收临时接入点")
  await setField(page, "#provider-new-baseurl", "ftp://invalid.example")
  await click(page, "#provider-add-submit")
  await page.waitFor(`!document.getElementById('provider-new-error').hidden && document.getElementById('provider-new-error').textContent.includes('http')`)
  const invalidMessage = await selectorText(page, "#provider-new-error")
  assert.equal(invalidMessage.includes("URL"), true)
  await setField(page, "#provider-new-id", UI_CHECK_ID)
  await setField(page, "#provider-new-protocol", "openai-completions")
  await setField(page, "#provider-new-baseurl", fixture.modelBaseUrl)
  await setField(page, "#provider-new-apikey", ADDED_KEY)
  await click(page, "#provider-add-submit")
  await page.waitFor(`!document.getElementById('provider-add-dialog').open`)
  await page.waitFor(`document.querySelector(${JSON.stringify(itemSelector(UI_CHECK_ID))})`)
  await page.waitFor(`(() => {
    const item = document.querySelector(${JSON.stringify(itemSelector(UI_CHECK_ID))})
    const editor = document.getElementById('provider-editor')
    return item && item.classList.contains('is-open') && editor && !editor.hidden && item.contains(editor) && editor.dataset.mode === 'default'
  })()`)
  await page.waitFor(`document.getElementById('providers-status').textContent.includes('已添加接入点')`)
  const status = await selectorText(page, "#providers-status")
  assert.equal(status.includes("已添加接入点"), true)
  assert.equal(status.includes("验收临时接入点"), true)
  assert.equal(await selectorValue(page, "#provider-editor #provider-name"), "验收临时接入点")
  assert.equal(await selectorValue(page, "#provider-id"), UI_CHECK_ID)
  assert.equal(await page.evaluate<boolean>("document.getElementById('provider-id').readOnly"), true)
  assert.equal(await selectorValue(page, "#provider-protocol"), "openai-completions")
  assert.equal(await selectorValue(page, "#provider-baseurl"), fixture.modelBaseUrl)
  assert.equal(await selectorValue(page, "#provider-apikey"), "")
  const addedMeta = await selectorText(page, `${rowSelector(UI_CHECK_ID)} .provider-row-meta`)
  assert.equal(addedMeta.includes("已启用"), true)
  assert.equal(addedMeta.includes("密钥"), true)
  assert.equal(addedMeta.includes("••••"), true)
  assert.equal(addedMeta.includes("0 个模型"), true)
  await assertNoSecrets(page, [ADDED_KEY, MIGRATED_KEY], "after add dialog submit")
}

async function configureAndSaveAddedProvider(page: PageContext): Promise<void> {
  await addDraftModel(page, "ui/model-temp")
  await click(page, '.provider-chip-remove[data-model="ui/model-temp"]')
  await page.waitFor(`!document.querySelector('.provider-chip-remove[data-model="ui/model-temp"]')`)
  await addDraftModel(page, "ui/model-a")
  await addDraftModel(page, "ui/model-b")
  await setField(page, "#provider-headers", "X-UI: yes")
  await setField(page, "#provider-timeout", "15000")
  await setField(page, "#provider-default-model", "ui/model-a")
  await click(page, "#provider-save")
  await page.waitFor(`!document.getElementById('provider-feedback').hidden && document.getElementById('provider-feedback').textContent.includes('已保存更改')`)
  await page.waitFor(`document.getElementById('providers-status').textContent.includes('已保存接入点')`)
  assert.equal(await page.evaluate<boolean>("document.getElementById('provider-cancel').hidden"), true)
  const itemTextAfterSave = await itemText(page, UI_CHECK_ID)
  assert.equal(itemTextAfterSave.includes("验收临时接入点"), true)
  assert.equal(itemTextAfterSave.includes(fixture.modelBaseUrl), true)
  assert.equal(itemTextAfterSave.includes("ui/model-a"), true)
  assert.equal(itemTextAfterSave.includes("ui/model-b"), true)
  assert.equal(itemTextAfterSave.includes(ADDED_KEY), false)
  const savedMeta = await selectorText(page, `${rowSelector(UI_CHECK_ID)} .provider-row-meta`)
  assert.equal(savedMeta.includes("已启用"), true)
  assert.equal(savedMeta.includes("OpenAI 兼容"), true)
  assert.equal(savedMeta.includes("密钥"), true)
  assert.equal(savedMeta.includes("••••"), true)
  assert.equal(savedMeta.includes("2 个模型"), true)
  assert.equal(await selectorValue(page, "#provider-headers"), "X-UI: yes")
  assert.equal(await selectorValue(page, "#provider-timeout"), "15000")
  assert.equal(await selectorValue(page, "#provider-default-model"), "ui/model-a")
  assert.equal(await page.evaluate<boolean>("document.querySelectorAll('#provider-model-chips .provider-chip').length === 2"), true)
  assert.equal(await page.evaluate<boolean>("document.getElementById('provider-default').checked === false && document.getElementById('provider-default').disabled === false"), true)
  assert.equal(await page.evaluate<boolean>("!document.getElementById('provider-make-default').hidden && !document.getElementById('provider-make-default').disabled"), true)
}

async function assertAddedProviderSnapshot(page: PageContext): Promise<void> {
  const snapshot = await providerSnapshot(page)
  const added = snapshot.providers.find((provider) => provider.id === UI_CHECK_ID)
  assert.ok(added, "added provider is persisted in the API")
  assert.equal(added.name, "验收临时接入点")
  assert.equal(added.protocol, "openai-completions")
  assert.equal(added.baseUrl, fixture.modelBaseUrl)
  assert.deepEqual(added.headers, { "X-UI": "yes" })
  assert.equal(added.timeoutMs, 15000)
  assert.deepEqual(added.models.map((model) => model.id), ["ui/model-a", "ui/model-b"])
  assert.equal(added.defaultModel, "ui/model-a")
  assert.equal(added.enabled, true)
  assert.equal(added.isDefault, false)
  assert.equal(added.apiKey.configured, true)
  assert.equal(added.apiKey.masked.includes("••••"), true)
  assert.equal(JSON.stringify(snapshot).includes(ADDED_KEY), false)
  await assertNoSecrets(page, [ADDED_KEY, MIGRATED_KEY], "after provider save")
}

async function addProviderThroughDialog(page: PageContext): Promise<void> {
  await submitNewProviderThroughDialog(page)
  await configureAndSaveAddedProvider(page)
  await assertAddedProviderSnapshot(page)
}

async function verifyCopyCancelAndEdit(page: PageContext): Promise<void> {
  await click(page, "#provider-copy-endpoint")
  await page.waitFor(`/^(已复制|复制失败)$/.test(document.querySelector('#provider-copy-endpoint .provider-copy-label').textContent)`)
  const copyLabel = await selectorText(page, "#provider-copy-endpoint .provider-copy-label")
  assert.equal(copyLabel === "已复制" || copyLabel === "复制失败", true)
  const copyFeedback = await selectorText(page, "#provider-feedback")
  assert.equal(copyFeedback.includes("已复制") || copyFeedback.includes("复制失败"), true)
  await assertNoSecrets(page, [ADDED_KEY], "after copy endpoint")
  assert.equal(await page.evaluate<boolean>("document.getElementById('provider-cancel').hidden"), true)
  await setField(page, "#provider-name", "不应保存")
  await setField(page, "#provider-baseurl", "https://invalid.example/change")
  await page.waitFor(`!document.getElementById('provider-cancel').hidden`)
  assert.equal(await page.evaluate<string>("document.getElementById('provider-editor').dataset.mode"), "editing")
  await click(page, "#provider-cancel")
  await page.waitFor(`document.getElementById('provider-editor').dataset.mode === 'default' && document.getElementById('provider-cancel').hidden`)
  assert.equal(await selectorValue(page, "#provider-name"), "验收临时接入点")
  assert.equal(await selectorValue(page, "#provider-baseurl"), fixture.modelBaseUrl)
  assert.equal(await selectorValue(page, "#provider-headers"), "X-UI: yes")
  assert.equal(await selectorValue(page, "#provider-timeout"), "15000")
  assert.equal(await selectorValue(page, "#provider-default-model"), "ui/model-a")
  assert.equal(await page.evaluate<boolean>("document.querySelectorAll('#provider-model-chips .provider-chip').length === 2"), true)
  const restoredMeta = await selectorText(page, `${rowSelector(UI_CHECK_ID)} .provider-row-meta`)
  assert.equal(restoredMeta.includes("2 个模型"), true)
  assert.equal(await page.evaluate<boolean>("document.getElementById('provider-id').readOnly"), true)
  await setField(page, "#provider-name", "验收临时接入点改")
  await setField(page, "#provider-baseurl", `${fixture.modelBaseUrl}/alt`)
  await click(page, "#provider-save")
  await page.waitFor(`!document.getElementById('provider-feedback').hidden && document.getElementById('provider-feedback').textContent.includes('已保存更改')`)
  await page.waitFor(`document.querySelector(${JSON.stringify(rowSelector(UI_CHECK_ID))}).innerText.includes('验收临时接入点改')`)
  const editedText = await itemText(page, UI_CHECK_ID)
  assert.equal(editedText.includes("验收临时接入点改"), true)
  assert.equal(editedText.includes(`${fixture.modelBaseUrl}/alt`), true)
  assert.equal(editedText.includes(ADDED_KEY), false)
  const editedMeta = await selectorText(page, `${rowSelector(UI_CHECK_ID)} .provider-row-meta`)
  assert.equal(editedMeta.includes("密钥"), true)
  assert.equal(editedMeta.includes("••••"), true)
  await assertNoSecrets(page, [ADDED_KEY], "after edit save")
  await openSettingsAgain(page)
  await openProvider(page, UI_CHECK_ID)
  const reloadedText = await itemText(page, UI_CHECK_ID)
  assert.equal(reloadedText.includes("验收临时接入点改"), true)
  assert.equal(reloadedText.includes(`${fixture.modelBaseUrl}/alt`), true)
  assert.equal(reloadedText.includes("ui/model-a"), true)
  assert.equal(reloadedText.includes("ui/model-b"), true)
  assert.equal(reloadedText.includes(ADDED_KEY), false)
  assert.equal(await selectorValue(page, "#provider-name"), "验收临时接入点改")
  assert.equal(await selectorValue(page, "#provider-baseurl"), `${fixture.modelBaseUrl}/alt`)
  assert.equal(await selectorValue(page, "#provider-headers"), "X-UI: yes")
  assert.equal(await selectorValue(page, "#provider-timeout"), "15000")
  assert.equal(await selectorValue(page, "#provider-default-model"), "ui/model-a")
  assert.equal(await selectorValue(page, "#provider-apikey"), "")
  const keyStatus = await selectorText(page, "#provider-key-status")
  assert.equal(keyStatus.includes("已配置"), true)
  assert.equal(keyStatus.includes("••••"), true)
  await assertNoSecrets(page, [ADDED_KEY, MIGRATED_KEY], "after reload")
}

async function verifyDefaultAndToggle(page: PageContext): Promise<void> {
  const uiItem = itemSelector(UI_CHECK_ID)
  const migratedItem = itemSelector(CTRL_PI_PROVIDER_ID)
  assert.equal(await page.evaluate<boolean>(`!document.querySelector(${JSON.stringify(`${uiItem} .provider-default-tag`)}).hidden`), false)
  assert.equal(await page.evaluate<boolean>(`!document.querySelector(${JSON.stringify(`${migratedItem} .provider-default-tag`)}).hidden`), true)
  assert.equal(await page.evaluate<boolean>("document.getElementById('provider-default').checked === false && document.getElementById('provider-default').disabled === false"), true)
  assert.equal(await page.evaluate<boolean>("!document.getElementById('provider-make-default').hidden && !document.getElementById('provider-make-default').disabled"), true)
  await click(page, "#provider-make-default")
  await page.waitFor(`document.getElementById('providers-status').textContent.includes('已设为默认接入点')`)
  await page.waitFor(`!document.querySelector(${JSON.stringify(`${uiItem} .provider-default-tag`)}).hidden`)
  await page.waitFor(`document.querySelector(${JSON.stringify(`${migratedItem} .provider-default-tag`)}).hidden`)
  await page.waitFor(`document.getElementById('provider-default').checked === true && document.getElementById('provider-default').disabled === true`)
  await page.waitFor(`document.getElementById('provider-make-default').hidden`)
  await page.waitFor(`!document.getElementById('provider-editor-default-badge').hidden`)
  const defaultFeedback = await selectorText(page, "#provider-feedback")
  assert.equal(defaultFeedback.includes("已设为默认接入点"), true)
  assert.equal(await page.evaluate<boolean>(`document.getElementById('provider-enabled').checked === true`), true)
  assert.equal(await selectorText(page, "#provider-toggle"), "停用")
  await click(page, "#provider-toggle")
  await page.waitFor(`document.getElementById('providers-status').textContent.includes('已停用接入点')`)
  await page.waitFor(`document.querySelector(${JSON.stringify(`${rowSelector(UI_CHECK_ID)} .provider-row-state`)}).innerText.includes('未启用')`)
  await page.waitFor(`document.querySelector(${JSON.stringify(`${uiItem} .provider-default-tag`)}).hidden`)
  await page.waitFor(`!document.querySelector(${JSON.stringify(`${migratedItem} .provider-default-tag`)}).hidden`)
  await page.waitFor(`document.getElementById('provider-enabled').checked === false`)
  assert.equal(await selectorText(page, "#provider-toggle"), "启用")
  const disabledState = await selectorText(page, `${rowSelector(UI_CHECK_ID)} .provider-row-state`)
  assert.equal(disabledState.includes("未启用"), true)
  const disabledMeta = await selectorText(page, `${rowSelector(UI_CHECK_ID)} .provider-row-meta`)
  assert.equal(disabledMeta.includes("未启用"), true)
  assert.equal(await page.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(`${uiItem} .provider-dot.is-off`)}))`), true)
  assert.equal(await page.evaluate<boolean>("document.getElementById('provider-make-default').hidden"), true)
  await click(page, "#provider-toggle")
  await page.waitFor(`document.getElementById('providers-status').textContent.includes('已启用接入点')`)
  await page.waitFor(`document.getElementById('provider-enabled').checked === true`)
  assert.equal(await selectorText(page, "#provider-toggle"), "停用")
  const enabledState = await selectorText(page, `${rowSelector(UI_CHECK_ID)} .provider-row-state`)
  assert.equal(enabledState.includes("未测试"), true)
  const enabledMeta = await selectorText(page, `${rowSelector(UI_CHECK_ID)} .provider-row-meta`)
  assert.equal(enabledMeta.includes("已启用"), true)
  assert.equal(await page.evaluate<boolean>("!document.getElementById('provider-make-default').hidden"), true)
}

async function verifyRefreshFlow(page: PageContext): Promise<void> {
  const uiItem = itemSelector(UI_CHECK_ID)
  const beforeRequests = fixture.modelRequests.length
  const before = await providerSnapshot(page)
  const beforeProvider = before.providers.find((provider) => provider.id === UI_CHECK_ID)
  assert.deepEqual(beforeProvider?.models.map((model) => model.id), ["ui/model-a", "ui/model-b"])
  assert.equal(beforeProvider?.defaultModel, "ui/model-a")
  await click(page, "#provider-refresh")
  await page.waitFor(`document.getElementById('provider-model-status').textContent.includes('已获取 2 个可选模型')`)
  await page.waitFor(`document.querySelector('.provider-model-option[data-model="ui/fetched-one"] input.provider-model-option-input')`)
  await page.waitFor(`document.querySelector('.provider-model-option[data-model="ui/fetched-two"] input.provider-model-option-input')`)
  const catalog = await page.evaluate<{ fetched: Array<{ checked: boolean; disabled: boolean; added: boolean; tag: string; tagHidden: boolean }>; known: Array<{ checked: boolean; disabled: boolean; added: boolean; tag: string; tagHidden: boolean }> }>(`(() => {
    const read = (id) => {
      const label = document.querySelector('.provider-model-option[data-model="' + id + '"]')
      const input = label.querySelector('input.provider-model-option-input')
      const tag = label.querySelector('.provider-model-tag')
      return { checked: input.checked, disabled: input.disabled, added: label.classList.contains('is-added'), tag: tag.textContent, tagHidden: tag.hidden }
    }
    return { fetched: ['ui/fetched-one', 'ui/fetched-two'].map(read), known: ['ui/model-a', 'ui/model-b'].map(read) }
  })()`)
  assert.deepEqual(catalog.fetched.map((entry) => [entry.checked, entry.disabled, entry.added]), [[false, false, false], [false, false, false]])
  assert.equal(catalog.fetched.every((entry) => entry.tagHidden && entry.tag === ""), true)
  assert.equal(catalog.known.every((entry) => entry.checked && entry.disabled && entry.added && !entry.tagHidden && entry.tag === "已添加"), true)
  assert.equal(await page.evaluate<boolean>("document.querySelectorAll('#provider-model-chips .provider-chip').length === 2 && !document.querySelector('.provider-chip-remove[data-model=\"ui/fetched-one\"]') && !document.querySelector('.provider-chip-remove[data-model=\"ui/fetched-two\"]')"), true)
  assert.equal(fixture.modelRequests.length > beforeRequests, true)
  assert.equal(fixture.modelRequests.some((entry) => entry.url.endsWith("/alt/models") && entry.authorization === `Bearer ${ADDED_KEY}`), true)
  const afterRefresh = await providerSnapshot(page)
  const afterRefreshProvider = afterRefresh.providers.find((provider) => provider.id === UI_CHECK_ID)
  assert.deepEqual(afterRefreshProvider?.models.map((model) => model.id), ["ui/model-a", "ui/model-b"])
  assert.equal(afterRefreshProvider?.defaultModel, "ui/model-a")
  await assertNoSecrets(page, [ADDED_KEY], "after model refresh")
  await click(page, "#provider-model-option-ui-fetched-one")
  await page.waitFor(`Boolean(document.querySelector(${JSON.stringify(`${uiItem} .provider-chip-remove[data-model="ui/fetched-one"]`)}))`)
  await page.waitFor(`document.getElementById('provider-default-model').querySelector('option[value="ui/fetched-one"]')`)
  const added = await page.evaluate<{ values: string[]; selected: string; checked: boolean; disabled: boolean; added: boolean; tag: string; tagHidden: boolean; message: string }>(`(() => {
    const select = document.getElementById('provider-default-model')
    const label = document.querySelector('.provider-model-option[data-model="ui/fetched-one"]')
    const input = label.querySelector('input.provider-model-option-input')
    const tag = label.querySelector('.provider-model-tag')
    return { values: Array.from(select.options).map((option) => option.value), selected: select.value, checked: input.checked, disabled: input.disabled, added: label.classList.contains('is-added'), tag: tag.textContent, tagHidden: tag.hidden, message: document.getElementById('provider-model-message').textContent }
  })()`)
  assert.deepEqual(added.values, ["ui/model-a", "ui/model-b", "ui/fetched-one"])
  assert.equal(added.selected, "ui/model-a")
  assert.equal(added.checked && added.disabled && added.added && !added.tagHidden && added.tag === "已添加", true)
  assert.equal(added.message.includes("已添加模型 ui/fetched-one"), true)
  await setField(page, "#provider-default-model", "ui/fetched-one")
  assert.equal(await selectorValue(page, "#provider-default-model"), "ui/fetched-one")
  await page.waitFor(`!document.getElementById('provider-cancel').hidden`)
  await click(page, "#provider-save")
  await page.waitFor(`!document.getElementById('provider-feedback').hidden && document.getElementById('provider-feedback').textContent.includes('已保存更改')`)
  await page.waitFor(`document.getElementById('providers-status').textContent.includes('已保存接入点')`)
  const saved = await providerSnapshot(page)
  const savedProvider = saved.providers.find((provider) => provider.id === UI_CHECK_ID)
  assert.deepEqual(savedProvider?.models.map((model) => model.id), ["ui/model-a", "ui/model-b", "ui/fetched-one"])
  assert.equal(savedProvider?.defaultModel, "ui/fetched-one")
  await assertNoSecrets(page, [ADDED_KEY], "after model refresh save")
  await openSettingsAgain(page)
  await openProvider(page, UI_CHECK_ID)
  const reloaded = await page.evaluate<{ values: string[]; selected: string; chips: string[]; added: boolean; checked: boolean; disabled: boolean }>(`(() => {
    const select = document.getElementById('provider-default-model')
    const label = document.querySelector('.provider-model-option[data-model="ui/fetched-one"]')
    const input = label.querySelector('input.provider-model-option-input')
    return { values: Array.from(select.options).map((option) => option.value), selected: select.value, chips: Array.from(document.querySelectorAll('#provider-model-chips .provider-chip-id')).map((node) => node.textContent), added: label.classList.contains('is-added'), checked: input.checked, disabled: input.disabled }
  })()`)
  assert.deepEqual(reloaded.values, ["ui/model-a", "ui/model-b", "ui/fetched-one"])
  assert.equal(reloaded.selected, "ui/fetched-one")
  assert.deepEqual(reloaded.chips, ["ui/model-a", "ui/model-b", "ui/fetched-one"])
  assert.equal(reloaded.added && reloaded.checked && reloaded.disabled, true)
  const reloadedText = await itemText(page, UI_CHECK_ID)
  assert.equal(reloadedText.includes("ui/fetched-one"), true)
  assert.equal(reloadedText.includes(ADDED_KEY), false)
  const reloadedMeta = await selectorText(page, `${rowSelector(UI_CHECK_ID)} .provider-row-meta`)
  assert.equal(reloadedMeta.includes("3 个模型"), true)
  await assertNoSecrets(page, [ADDED_KEY], "after model refresh reload")
}

async function verifyTestRefreshClear(page: PageContext): Promise<void> {
  const row = rowSelector(UI_CHECK_ID)
  const beforeRequests = fixture.modelRequests.length
  await click(page, "#provider-test")
  await page.waitFor(`!document.getElementById('provider-feedback').hidden && document.getElementById('provider-feedback').textContent.includes('连接成功')`)
  await page.waitFor(`document.querySelector(${JSON.stringify(`${row} .provider-row-state`)}).innerText.includes('已连接')`)
  const feedback = await selectorText(page, "#provider-feedback")
  assert.equal(feedback.includes("连接成功"), true)
  assert.equal(feedback.includes("2 个模型"), true)
  assert.equal(await page.evaluate<boolean>("document.getElementById('provider-feedback').classList.contains('is-ok')"), true)
  const stateText = await selectorText(page, `${row} .provider-row-state`)
  assert.equal(stateText.includes("已连接"), true)
  assert.equal(/已连接 · \d+ms/.test(stateText), true)
  const testRequests = fixture.modelRequests.slice(beforeRequests)
  assert.equal(testRequests.some((entry) => entry.url.endsWith("/alt/models") && entry.authorization === `Bearer ${ADDED_KEY}`), true)
  await assertNoSecrets(page, [ADDED_KEY], "after connection test")
  await verifyRefreshFlow(page)
  assert.equal(await page.evaluate<boolean>("document.getElementById('provider-key-clear').disabled === false"), true)
  const beforeCancel = await providerSnapshot(page)
  const beforeProvider = beforeCancel.providers.find((provider) => provider.id === UI_CHECK_ID)
  assert.equal(beforeProvider?.apiKey.configured, true)
  await click(page, "#provider-key-clear")
  await page.waitFor(`document.getElementById('provider-clear-dialog').open`)
  const target = await selectorText(page, "#provider-clear-target")
  assert.equal(target.includes("验收临时接入点改"), true)
  assert.equal(target.includes("••••"), true)
  assert.equal(target.includes(ADDED_KEY), false)
  await click(page, "#provider-clear-cancel")
  await page.waitFor(`!document.getElementById('provider-clear-dialog').open`)
  const afterCancelMeta = await selectorText(page, `${row} .provider-row-meta`)
  assert.equal(afterCancelMeta.includes("密钥"), true)
  assert.equal(afterCancelMeta.includes("••••"), true)
  assert.equal(afterCancelMeta.includes("密钥未配置"), false)
  const afterCancel = await providerSnapshot(page)
  const keptProvider = afterCancel.providers.find((provider) => provider.id === UI_CHECK_ID)
  assert.equal(keptProvider?.apiKey.configured, true)
  await click(page, "#provider-key-clear")
  await page.waitFor(`document.getElementById('provider-clear-dialog').open`)
  await click(page, "#provider-clear-confirm")
  await page.waitFor(`!document.getElementById('provider-clear-dialog').open`)
  await page.waitFor(`document.querySelector(${JSON.stringify(`${row} .provider-row-meta`)}).innerText.includes('密钥未配置')`)
  await page.waitFor(`!document.getElementById('provider-feedback').hidden && document.getElementById('provider-feedback').textContent.includes('密钥已清除')`)
  await page.waitFor(`document.getElementById('providers-status').textContent.includes('已清除密钥')`)
  const clearedMeta = await selectorText(page, `${row} .provider-row-meta`)
  assert.equal(clearedMeta.includes("密钥未配置"), true)
  assert.equal(clearedMeta.includes("••••"), false)
  const clearedKeyStatus = await selectorText(page, "#provider-key-status")
  assert.equal(clearedKeyStatus.includes("密钥未配置"), true)
  assert.equal(await page.evaluate<boolean>("document.getElementById('provider-key-clear').disabled === true"), true)
  const clearedPlaceholder = await page.evaluate<string>("document.getElementById('provider-apikey').placeholder")
  assert.equal(clearedPlaceholder.includes("未配置"), true)
  const cleared = await providerSnapshot(page)
  const clearedProvider = cleared.providers.find((provider) => provider.id === UI_CHECK_ID)
  assert.equal(clearedProvider?.apiKey.configured, false)
  assert.equal(clearedProvider?.apiKey.masked, "")
  assert.equal(clearedProvider?.headers["X-UI"], "yes")
  assert.equal(clearedProvider?.timeoutMs, 15000)
  await assertNoSecrets(page, [ADDED_KEY, MIGRATED_KEY], "after clear key")
}

async function verifyDeleteFlow(page: PageContext): Promise<void> {
  const uiItem = itemSelector(UI_CHECK_ID)
  const migratedItem = itemSelector(CTRL_PI_PROVIDER_ID)
  await click(page, "#provider-delete")
  await page.waitFor(`document.getElementById('provider-delete-dialog').open`)
  const deleteTarget = await selectorText(page, "#provider-delete-target")
  assert.equal(deleteTarget.includes("验收临时接入点改"), true)
  assert.equal(deleteTarget.includes(ADDED_KEY), false)
  await click(page, "#provider-delete-cancel")
  await page.waitFor(`!document.getElementById('provider-delete-dialog').open`)
  assert.equal(await page.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(uiItem)}))`), true)
  await click(page, "#provider-delete")
  await page.waitFor(`document.getElementById('provider-delete-dialog').open`)
  await click(page, "#provider-delete-confirm")
  await page.waitFor(`!document.getElementById('provider-delete-dialog').open`)
  await page.waitFor(`!document.querySelector(${JSON.stringify(uiItem)})`)
  await page.waitFor(`document.getElementById('providers-status').textContent.includes('已删除接入点')`)
  await page.waitFor(`(() => {
    const item = document.querySelector(${JSON.stringify(migratedItem)})
    const editor = document.getElementById('provider-editor')
    return item && item.classList.contains('is-open') && editor && !editor.hidden && item.contains(editor) && editor.dataset.mode === 'default'
  })()`)
  const migratedText = await itemText(page, CTRL_PI_PROVIDER_ID)
  assert.equal(migratedText.includes("默认接入点"), true)
  assert.equal(migratedText.includes(MIGRATED_KEY), false)
  assert.equal(migratedText.includes("••••"), true)
  assert.equal(await page.evaluate<boolean>(`!document.querySelector(${JSON.stringify(`${migratedItem} .provider-default-tag`)}).hidden`), true)
  const snapshot = await providerSnapshot(page)
  assert.deepEqual(snapshot.providers.map((provider) => provider.id), [CTRL_PI_PROVIDER_ID])
  assert.equal(snapshot.defaultProvider, CTRL_PI_PROVIDER_ID)
  await assertNoSecrets(page, [ADDED_KEY, MIGRATED_KEY], "after delete provider")
  await click(page, "#provider-delete")
  await page.waitFor(`document.getElementById('provider-delete-dialog').open`)
  await click(page, "#provider-delete-confirm")
  await page.waitFor(`!document.getElementById('provider-delete-dialog').open && !document.getElementById('providers-error').hidden`)
  const lastError = await selectorText(page, "#providers-error")
  assert.equal(lastError.includes("至少保留一个接入点"), true)
  assert.equal(await page.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(migratedItem)}))`), true)
  const finalSnapshot = await providerSnapshot(page)
  assert.deepEqual(finalSnapshot.providers.map((provider) => provider.id), [CTRL_PI_PROVIDER_ID])
}

test("providers settings renders migrated endpoint, adds and edits providers, tests connections and guards destructive actions at 1280x900 light", async () => {
  const start = fixture.devtools.events.length
  const page = await openProviderPage(1280, 900, 1, false, "light")
  try {
    await verifyMigratedProvider(page)
    await verifyKeyToggle(page)
    await verifyRowCollapse(page)
    await assertNoOverflow(page, "desktop-light")
    await verifyAddDialogCancel(page, "desktop-light")
    await addProviderThroughDialog(page)
    await verifyCopyCancelAndEdit(page)
    await verifyDefaultAndToggle(page)
    await verifyTestRefreshClear(page)
    await verifyDeleteFlow(page)
    await verifyAddDialogEscape(page, "desktop-light")
    const errors = errorsSince(start)
    const unexpected = errors.filter((entry) => !entry.includes("Failed to load resource: the server responded with a status of 400 (Bad Request)"))
    assert.deepEqual(unexpected, [])
    assert.equal(errors.every((entry) => entry.includes("Failed to load resource: the server responded with a status of 400 (Bad Request)")), true)
  } finally {
    await page.close()
  }
})

async function checkViewport(
  width: number,
  height: number,
  dpr: number,
  mobile: boolean,
  scheme: "light" | "dark",
  name: string,
): Promise<void> {
  const start = fixture.devtools.events.length
  const page = await openProviderPage(width, height, dpr, mobile, scheme)
  try {
    await verifyMigratedProvider(page)
    await assertNoOverflow(page, name)
    await assertTouchTargets(page, name)
    await verifyAddDialogCancel(page, name)
    await assertNoOverflow(page, `${name}-after-add-dialog`)
    await verifyClearDialogCancel(page, name)
    await verifyDeleteDialogCancel(page, name)
    const focus = await page.evaluate<string>(`(() => {
      const add = document.getElementById('provider-add')
      add.focus()
      const first = document.activeElement && document.activeElement.id
      const row = document.querySelector(${JSON.stringify(rowSelector(CTRL_PI_PROVIDER_ID))})
      row.focus()
      const second = document.activeElement && document.activeElement.dataset.provider
      return first + ':' + second
    })()`)
    assert.equal(focus, `provider-add:${CTRL_PI_PROVIDER_ID}`)
    await assertNoOverflow(page, `${name}-final`)
    await assertFormLabels(page)
    await verifyAddDialogEscape(page, name)
    assert.deepEqual(errorsSince(start), [])
  } finally {
    await page.close()
  }
}

test("providers settings stays within viewport with reachable controls at 1280x900 dark and 390x844 DPR3 light and dark", async () => {
  await checkViewport(1280, 900, 1, false, "dark", "desktop-dark")
  await checkViewport(390, 844, 3, true, "light", "mobile-light")
  await checkViewport(390, 844, 3, true, "dark", "mobile-dark")
})

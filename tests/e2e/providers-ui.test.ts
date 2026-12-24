import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdirSync, writeFileSync } from "node:fs"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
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
const SHOTS = process.env.PROVIDER_SHOTS ?? ""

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
    const data = String(reply.data ?? "")
    if (file && data !== "") {
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, Buffer.from(data, "base64"))
    }
    return data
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
  await page.waitFor(`document.querySelector('#providers-list .provider-card')`)
  return page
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

async function setChecked(page: PageContext, selector: string, checked: boolean): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) throw new Error('missing ' + ${JSON.stringify(selector)})
    node.checked = ${checked ? "true" : "false"}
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

async function cardText(page: PageContext, id: string): Promise<string> {
  return await page.evaluate<string>(`(() => {
    const card = document.querySelector(${JSON.stringify(`[data-provider-id="${id}"]`)})
    return card ? card.innerText : ''
  })()`)
}

async function pageText(page: PageContext): Promise<string> {
  return await page.evaluate<string>("document.body.innerText")
}

async function assertNoOverflow(page: PageContext, label: string): Promise<void> {
  const overflow = await page.evaluate<{ doc: number; cards: number; editor: number }>(`(() => {
    const doc = document.documentElement.scrollWidth - document.documentElement.clientWidth
    const cards = Math.max(0, ...Array.from(document.querySelectorAll('.provider-card')).map((node) => node.scrollWidth - node.clientWidth))
    const editorNode = document.querySelector('#provider-editor')
    const editor = editorNode ? editorNode.scrollWidth - editorNode.clientWidth : 0
    return { doc, cards, editor }
  })()`)
  assert.equal(overflow.doc <= 1, true, `${label}: document scrolls horizontally by ${overflow.doc}px`)
  assert.equal(overflow.cards <= 1, true, `${label}: provider card scrolls horizontally by ${overflow.cards}px`)
  assert.equal(overflow.editor <= 1, true, `${label}: provider editor scrolls horizontally by ${overflow.editor}px`)
}

async function assertFormLabels(page: PageContext): Promise<void> {
  const result = await page.evaluate<{ missing: string[]; fields: number }>(`(() => {
    const form = document.querySelector('#provider-form')
    if (!form) return { missing: ['#provider-form'], fields: 0 }
    const fields = Array.from(form.querySelectorAll('input, select, textarea'))
    const missing = []
    for (const field of fields) {
      if (!field.id) missing.push('(no id)')
      else if (!form.querySelector('label[for="' + field.id + '"]')) missing.push(field.id)
    }
    return { missing, fields: fields.length }
  })()`)
  assert.equal(result.fields > 0, true, "provider form exposes controls")
  assert.deepEqual(result.missing, [], "every provider form control has a label")
}

async function openSettingsAgain(page: PageContext): Promise<void> {
  await page.devtools.send("Page.navigate", { url: fixture.url }, page.sessionId)
  await page.waitFor(`document.querySelector('[data-work-open="settings"]')`)
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting')`)
  await page.evaluate(`(() => { document.querySelector('[data-work-open="settings"]').click(); return true })()`)
  await page.waitFor(`!document.querySelector('[data-work-page="settings"]').hidden`)
  await page.waitFor(`document.querySelector('#providers-list .provider-card')`)
}

async function shot(page: PageContext, name: string): Promise<void> {
  if (SHOTS === "") return
  await page.evaluate(`(() => {
    const target = document.querySelector('#provider-editor:not([hidden])') || document.querySelector('#settings-providers')
    if (target) target.scrollIntoView({ block: 'start' })
    return true
  })()`)
  await sleep(80)
  await page.screenshot(path.join(SHOTS, name))
}

function errorsSince(start: number): string[] {
  return consoleErrors(fixture.devtools.events, start)
}

async function verifyMigratedCard(page: PageContext): Promise<void> {
  const text = await cardText(page, CTRL_PI_PROVIDER_ID)
  assert.equal(text.includes("接入点"), true)
  assert.equal(text.includes(fixture.modelBaseUrl), true)
  assert.equal(text.includes("openai-responses"), true)
  assert.equal(text.includes(CTRL_PI_MODEL), true)
  assert.equal(text.includes("默认"), true)
  assert.equal(text.includes("已启用"), true)
  assert.equal(text.includes(MIGRATED_KEY), false)
  assert.equal(text.includes("••••"), true)
  assert.equal((await pageText(page)).includes(MIGRATED_KEY), false)
}

async function addAndEditProvider(page: PageContext): Promise<void> {
  await click(page, "#provider-add")
  await page.waitFor(`!document.getElementById('provider-editor').hidden`)
  await assertFormLabels(page)
  await click(page, "#provider-save")
  await page.waitFor(`!document.getElementById('providers-error').hidden`)
  assert.equal((await page.evaluate<string>("document.getElementById('providers-error').textContent")).includes("请填写"), true)
  await setField(page, "#provider-name", "验收临时接入点")
  await setField(page, "#provider-baseurl", "ftp://invalid.example")
  await click(page, "#provider-save")
  await page.waitFor(`document.getElementById('providers-error').textContent.includes('http')`)
  await setField(page, "#provider-id", "ui-check")
  await setField(page, "#provider-protocol", "openai-completions")
  await setField(page, "#provider-baseurl", fixture.modelBaseUrl)
  await setField(page, "#provider-apikey", ADDED_KEY)
  await setField(page, "#provider-headers", "X-UI: yes")
  await setField(page, "#provider-timeout", "15000")
  await setField(page, "#provider-models", "ui/model-a\nui/model-b")
  await setField(page, "#provider-default-model", "ui/model-a")
  await click(page, "#provider-save")
  await page.waitFor(`document.querySelector('[data-provider-id="ui-check"]')`)
  const added = await cardText(page, "ui-check")
  assert.equal(added.includes("验收临时接入点"), true)
  assert.equal(added.includes(fixture.modelBaseUrl), true)
  assert.equal(added.includes("ui/model-a"), true)
  assert.equal(added.includes("ui/model-b"), true)
  assert.equal(added.includes(ADDED_KEY), false)
  assert.equal((await pageText(page)).includes(ADDED_KEY), false)
  assert.equal((await page.evaluate<string>("document.getElementById('providers-status').textContent")).includes("已保存接入点"), true)
  await shot(page, "desktop-light-added.png")
}

async function editRefreshDefaultDelete(page: PageContext): Promise<void> {
  await click(page, '[data-provider-id="ui-check"] [data-action="edit"]')
  await page.waitFor(`!document.getElementById('provider-editor').hidden`)
  assert.equal(await page.evaluate<boolean>("document.getElementById('provider-id').readOnly"), true)
  await setField(page, "#provider-name", "验收临时接入点改")
  await setField(page, "#provider-baseurl", `${fixture.modelBaseUrl}/alt`)
  await click(page, "#provider-save")
  await page.waitFor(`document.getElementById('providers-list').innerText.includes('验收临时接入点改')`)
  const edited = await cardText(page, "ui-check")
  assert.equal(edited.includes(`${fixture.modelBaseUrl}/alt`), true)
  assert.equal(edited.includes(ADDED_KEY), false)
  await openSettingsAgain(page)
  const reloaded = await cardText(page, "ui-check")
  assert.equal(reloaded.includes("验收临时接入点改"), true)
  assert.equal(reloaded.includes(`${fixture.modelBaseUrl}/alt`), true)
  assert.equal(reloaded.includes(ADDED_KEY), false)
  await click(page, '[data-provider-id="ui-check"] [data-action="refresh"]')
  await page.waitFor(`document.getElementById('providers-status').textContent.includes('已拉取 2 个模型')`)
  const refreshed = await cardText(page, "ui-check")
  assert.equal(refreshed.includes("ui/fetched-one"), true)
  assert.equal(refreshed.includes("ui/fetched-two"), true)
  assert.equal(refreshed.includes(ADDED_KEY), false)
  assert.equal(fixture.modelRequests.some((entry) => entry.url.endsWith("/alt/models")), true)
  await click(page, '[data-provider-id="ui-check"] [data-action="default"]')
  await page.waitFor(`document.getElementById('providers-status').textContent.includes('已设为默认接入点')`)
  await page.waitFor(`document.querySelector('[data-provider-id="ui-check"] .provider-badge.is-default')`)
  await click(page, '[data-provider-id="ui-check"] [data-action="toggle"]')
  await page.waitFor(`document.getElementById('providers-status').textContent.includes('已停用接入点')`)
  assert.equal(await page.evaluate<boolean>(`Boolean(document.querySelector('[data-provider-id="ui-check"] .provider-badge.is-disabled'))`), true)
  assert.equal(await page.evaluate<boolean>(`Boolean(document.querySelector('[data-provider-id="${CTRL_PI_PROVIDER_ID}"] .provider-badge.is-default'))`), true)
  await click(page, '[data-provider-id="ui-check"] [data-action="toggle"]')
  await page.waitFor(`document.getElementById('providers-status').textContent.includes('已启用接入点')`)
  await click(page, '[data-provider-id="ui-check"] [data-action="delete"]')
  await page.waitFor(`document.querySelector('[data-provider-id="ui-check"] [data-action="delete"]').dataset.armed === 'true'`)
  await click(page, '[data-provider-id="ui-check"] [data-action="delete"]')
  await page.waitFor(`!document.querySelector('[data-provider-id="ui-check"]')`)
  assert.equal((await cardText(page, CTRL_PI_PROVIDER_ID)).includes(MIGRATED_KEY), false)
  await shot(page, "desktop-light-after.png")
}

test("providers settings displays endpoints, masks keys and persists edits at 1280x900 light", async () => {
  const start = fixture.devtools.events.length
  const page = await openProviderPage(1280, 900, 1, false, "light")
  try {
    await verifyMigratedCard(page)
    await assertNoOverflow(page, "desktop-light")
    await shot(page, "desktop-light-initial.png")
    await addAndEditProvider(page)
    await editRefreshDefaultDelete(page)
    assert.deepEqual(errorsSince(start), [])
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
    await verifyMigratedCard(page)
    await assertNoOverflow(page, name)
    await shot(page, `${name}.png`)
    await click(page, "#provider-add")
    await page.waitFor(`!document.getElementById('provider-editor').hidden`)
    await assertFormLabels(page)
    await assertNoOverflow(page, `${name}-editor`)
    await click(page, "#provider-cancel")
    await page.waitFor(`document.getElementById('provider-editor').hidden`)
    const focus = await page.evaluate<string>(`(() => {
      const add = document.getElementById('provider-add')
      add.focus()
      const first = document.activeElement && document.activeElement.id
      const edit = document.querySelector('[data-provider-id="${CTRL_PI_PROVIDER_ID}"] [data-action="edit"]')
      edit.focus()
      const second = document.activeElement && document.activeElement.getAttribute('data-action')
      return first + ':' + second
    })()`)
    assert.equal(focus, "provider-add:edit")
    await shot(page, `${name}-after.png`)
    assert.deepEqual(errorsSince(start), [])
  } finally {
    await page.close()
  }
}

test("providers settings stays readable and reachable at 1280x900 dark and 390x844 DPR3 light and dark", async () => {
  await checkViewport(1280, 900, 1, false, "dark", "desktop-dark")
  await checkViewport(390, 844, 3, true, "light", "mobile-light")
  await checkViewport(390, 844, 3, true, "dark", "mobile-dark")
})

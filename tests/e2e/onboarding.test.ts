import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { existsSync, mkdirSync } from "node:fs"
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
  type Viewport,
} from "../support/cdp-page.ts"
import { rmTree } from "../support/scratch.ts"

const AGENT = "onboarding-e2e"
const GOOD_KEY = "onboard-good-key-4821"
const BAD_KEY = "onboard-bad-key-4821"
const REPLY = "你好，这是第一条回复。"

interface ModelFixture {
  server: ReturnType<typeof createServer>
  url: string
  requests: Array<{ url: string; authorization: string | undefined }>
}

async function startModelServer(): Promise<ModelFixture> {
  const requests: Array<{ url: string; authorization: string | undefined }> = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const authorization = typeof request.headers.authorization === "string" ? request.headers.authorization : undefined
    requests.push({ url: request.url ?? "", authorization })
    if (request.method === "GET" && request.url === "/v1/models") {
      if (authorization !== `Bearer ${GOOD_KEY}`) {
        response.writeHead(401, { "content-type": "application/json" })
        response.end(JSON.stringify({ error: { message: "invalid api key" } }))
        return
      }
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ data: [{ id: "fake-model" }] }))
      return
    }
    if (request.method === "POST" && request.url === "/v1/chat/completions") {
      request.resume()
      request.on("end", () => {
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
        const frame = (delta: Record<string, unknown>, finish?: string) =>
          `data: ${JSON.stringify({
            id: "chatcmpl-onboarding",
            object: "chat.completion.chunk",
            model: "fake-model",
            choices: [{ index: 0, delta, ...(finish === undefined ? {} : { finish_reason: finish }) }],
          })}\n\n`
        response.write(frame({ role: "assistant", content: "" }))
        response.write(frame({ content: REPLY }))
        response.write(frame({}, "stop"))
        response.write(
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } })}\n\n`,
        )
        response.write("data: [DONE]\n\n")
        response.end()
      })
      return
    }
    response.writeHead(404, { "content-type": "application/json" })
    response.end(JSON.stringify({ error: "not found" }))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  return { server, url: `http://127.0.0.1:${port}/v1`, requests }
}

function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.PI_DURABLE_BASE_URL
  delete env.PI_DURABLE_API_KEY
  delete env.PI_DURABLE_MODEL
  delete env.CTRL_AUTH_TOKEN
  delete env.CTRL_ONBOARDING
  delete env.CTRL_CONTAINER
  delete env.CTRL_DATA_DIR
  delete env.CTRL_ROOT
  delete env.CTRL_HOME
  return { ...env, CTRL_ONBOARDING: "1", ...extra }
}

async function startFixture(root: string, workspace: string): Promise<RunningServer> {
  return startServer({
    root,
    agent: AGENT,
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: cleanEnv(),
  })
}

interface ApiReply {
  status: number
  text: string
  json: any
}

async function api(port: number, method: string, pathname: string, body?: unknown): Promise<ApiReply> {
  const headers: Record<string, string> = { accept: "application/json" }
  if (body !== undefined) headers["content-type"] = "application/json"
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json: unknown = undefined
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: response.status, text, json }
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

async function tap(page: PageContext, selector: string): Promise<void> {
  const point = await page.evaluate<{ x: number; y: number }>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) throw new Error(${JSON.stringify(`missing tap target ${selector}`)})
    const rect = node.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })()`)
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: point.x, y: point.y }] }, page.sessionId)
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  await sleep(80)
}

async function visible(page: PageContext, selector: string): Promise<boolean> {
  return await page.evaluate<boolean>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) return false
    const style = getComputedStyle(node)
    const rect = node.getBoundingClientRect()
    return !node.hidden && style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0
  })()`)
}

async function waitVisible(page: PageContext, selector: string, timeout = 15_000): Promise<void> {
  await page.waitFor(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) return false
    const style = getComputedStyle(node)
    const rect = node.getBoundingClientRect()
    return !node.hidden && style.display !== "none" && rect.width > 0 && rect.height > 0
  })()`, timeout)
}

async function overlayOpen(page: PageContext): Promise<boolean> {
  return await page.evaluate<boolean>(`(() => {
    const node = document.getElementById("onboarding")
    return Boolean(node && !node.hidden && getComputedStyle(node).display !== "none")
  })()`)
}

async function waitOverlay(page: PageContext, open: boolean, timeout = 15_000): Promise<void> {
  await page.waitFor(`(() => {
    const node = document.getElementById("onboarding")
    const shown = Boolean(node && !node.hidden && getComputedStyle(node).display !== "none")
    return shown === ${open ? "true" : "false"}
  })()`, timeout)
}

const SHOTS = process.env.CTRL_ONBOARDING_SHOTS ?? ""

async function shot(page: PageContext, name: string): Promise<void> {
  if (SHOTS === "") return
  mkdirSync(SHOTS, { recursive: true })
  await page.screenshot(path.join(SHOTS, name))
}

async function reloadPage(page: PageContext): Promise<void> {
  await page.devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor("document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting')", 25_000)
}

async function waitStep(page: PageContext, step: string): Promise<void> {
  await waitVisible(page, `[data-onboarding-view="${step}"]`)
}

async function readOnboardingFile(root: string): Promise<any> {
  const { readFileSync } = await import("node:fs")
  return JSON.parse(readFileSync(path.join(root, "onboarding.json"), "utf8"))
}

async function openWelcomeAndProvider(
  page: PageContext,
  root: string,
  model: ModelFixture,
  port: number,
): Promise<void> {
  await waitOverlay(page, true)
  await waitStep(page, "welcome")
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-title").textContent`), "欢迎使用 ctrl")
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-data-dir").textContent`), root)
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding").getAttribute("role")`), "dialog")
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding").getAttribute("aria-modal")`), "true")
  assert.equal(await page.evaluate<number>(`document.querySelectorAll("#onboarding-steps [aria-current=\\"step\\"]").length`), 1)
  assert.equal(await page.evaluate<boolean>(`document.getElementById("onboarding").contains(document.activeElement)`), true)
  assert.equal(await noOverflow(page), true)
  await shot(page, "01-mobile-light-welcome.png")
  await tap(page, "#onboarding-start")
  await waitStep(page, "provider")
  assert.equal(existsSync(path.join(root, "onboarding.json")), true)
  assert.equal((await readOnboardingFile(root)).step, "provider")
  await reloadPage(page)
  await waitOverlay(page, true)
  await waitStep(page, "provider")
  assert.equal((await readOnboardingFile(root)).step, "provider")
  await fill(page, "#onboarding-baseurl", model.url)
  await fill(page, "#onboarding-apikey", BAD_KEY)
  await fill(page, "#onboarding-model", "fake-model")
  await click(page, "#onboarding-test")
  await waitVisible(page, "#onboarding-provider-error")
  const failureText = await page.evaluate<string>(`document.getElementById("onboarding-provider-error").textContent`)
  assert.match(failureText, /连接测试失败/u)
  assert.equal(failureText.includes(BAD_KEY), false)
  await fill(page, "#onboarding-apikey", GOOD_KEY)
  assert.equal(await page.evaluate<boolean>(`document.getElementById("onboarding-provider-error").hidden`), true)
  const secretType = await page.evaluate<string>(`document.getElementById("onboarding-apikey").type`)
  await click(page, "#onboarding-key-toggle")
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-apikey").type`), "text")
  await click(page, "#onboarding-key-toggle")
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-apikey").type`), secretType)
  await click(page, "#onboarding-test")
  await page.waitFor(`document.getElementById("onboarding-test-result").textContent.includes("连接成功")`, 15_000)
  await waitVisible(page, "#onboarding-test-result")
  await click(page, "#onboarding-discover")
  await page.waitFor(`document.getElementById("onboarding-discover-result").textContent.includes("找到 1 个模型")`, 15_000)
  await waitVisible(page, "#onboarding-discover-result")
  await click(page, "#onboarding-provider-save")
  await waitStep(page, "preferences")
  const providers = await api(port, "GET", "/api/v1/providers")
  assert.equal(providers.status, 200, providers.text)
  assert.equal(providers.text.includes(GOOD_KEY), false)
  assert.equal(providers.json.providers.length, 1)
  assert.equal(providers.json.providers[0].baseUrl, model.url)
  assert.equal(providers.json.providers[0].apiKey.configured, true)
  assert.equal(providers.json.providers[0].apiKey.masked.includes(GOOD_KEY), false)
  assert.equal(await page.evaluate<boolean>(`document.body.innerHTML.includes(${JSON.stringify(GOOD_KEY)})`), false)
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-apikey").value`), "")
  assert.equal((await readOnboardingFile(root)).step, "preferences")
}

async function finishMobileOnboarding(
  page: PageContext,
  root: string,
  port: number,
  devtools: Devtools,
): Promise<void> {
  await shot(page, "02-mobile-light-preferences.png")
  await click(page, "#onboarding-theme-dark")
  await page.waitFor(`document.documentElement.getAttribute("data-theme") === "dark"`)
  await click(page, "#onboarding-preferences-continue")
  await waitStep(page, "first-message")
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-apikey").value`), "")
  assert.equal(await page.evaluate<boolean>(`document.getElementById("onboarding-message").value.trim().length > 0`), true)
  await shot(page, "03-mobile-dark-first-message.png")
  await fill(page, "#onboarding-message", "你好，请介绍一下你自己")
  await click(page, "#onboarding-send")
  await waitStep(page, "done")
  assert.equal(await page.evaluate<string>(`document.getElementById("onboarding-title").textContent`), "第一条消息已发送")
  const completed = await api(port, "GET", "/api/v1/onboarding")
  assert.equal(completed.json.status, "completed")
  assert.equal(completed.json.needsOnboarding, false)
  assert.equal((await readOnboardingFile(root)).status, "completed")
  assert.equal(JSON.stringify(await readOnboardingFile(root)).includes(GOOD_KEY), false)
  await shot(page, "04-mobile-dark-done.png")
  await click(page, "#onboarding-done-enter")
  await waitOverlay(page, false)
  await page.waitFor(`document.getElementById("rows") && document.getElementById("rows").textContent.includes(${JSON.stringify(REPLY)})`, 25_000)
  assert.equal(await page.evaluate<boolean>(`document.getElementById("onboarding-banner").hidden`), true)
  assert.equal(await noOverflow(page), true)
  assert.deepEqual(consoleErrors(devtools.events, 0).filter((line) => !line.includes("502 (Bad Gateway)")), [])
}

async function verifyReopenAndSkip(
  desktop: PageContext,
  port: number,
): Promise<void> {
  await sleep(300)
  assert.equal(await overlayOpen(desktop), false)
  await click(desktop, '[data-work-open="settings"]')
  await waitVisible(desktop, '[data-work-page="settings"]')
  await waitVisible(desktop, "#onboarding-reopen")
  await click(desktop, "#onboarding-reopen")
  await waitOverlay(desktop, true)
  await waitStep(desktop, "welcome")
  assert.equal((await api(port, "GET", "/api/v1/onboarding")).json.status, "pending")
  await shot(desktop, "05-desktop-reopen-welcome.png")
  await click(desktop, "#onboarding-start")
  await waitStep(desktop, "provider")
  await waitVisible(desktop, "#onboarding-provider-summary")
  const summaryText = await desktop.evaluate<string>(`document.getElementById("onboarding-provider-summary").textContent`)
  assert.equal(summaryText.includes(GOOD_KEY), false)
  assert.match(summaryText, /••••/u)
  await click(desktop, "#onboarding-provider-back")
  await waitStep(desktop, "welcome")
  await click(desktop, "#onboarding-skip")
  await waitOverlay(desktop, false)
  const skipped = await api(port, "GET", "/api/v1/onboarding")
  assert.equal(skipped.json.status, "skipped")
}

test("fresh onboarding configures provider, sends the first message, persists and reopens", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "ctrl-onboarding-e2e-main-"))
  const root = path.join(temp, "root")
  const workspace = path.join(temp, "work")
  const profile = path.join(temp, "chrome")
  mkdirSync(workspace, { recursive: true })
  const model = await startModelServer()
  let running = await startFixture(root, workspace)
  const devtoolsPort = await freePort()
  const chrome = spawnChrome(profile, devtoolsPort)
  const devtools: Devtools = await connect(await waitForSocket(devtoolsPort))
  let page: PageContext | null = null
  try {
    page = await openPage(devtools, `http://127.0.0.1:${running.port}`, { width: 390, height: 844, mobile: true, dpr: 3 }, "light")
    await openWelcomeAndProvider(page, root, model, running.port)
    await finishMobileOnboarding(page, root, running.port, devtools)
    await reloadPage(page)
    await sleep(300)
    assert.equal(await overlayOpen(page), false)
    assert.equal(await page.evaluate<boolean>(`document.getElementById("onboarding-banner").hidden`), true)
    await page.waitFor(`document.getElementById("rows") && document.getElementById("rows").textContent.includes(${JSON.stringify(REPLY)})`, 25_000)
    const firstPage = page
    await running.close()
    running = await startFixture(root, workspace)
    const restarted = await api(running.port, "GET", "/api/v1/onboarding")
    assert.equal(restarted.json.status, "completed")
    assert.equal(restarted.json.needsOnboarding, false)
    assert.equal(restarted.json.providerConfigured, true)
    const desktop = await openPage(devtools, `http://127.0.0.1:${running.port}`, { width: 1280, height: 900, mobile: false, dpr: 1 }, "light")
    await verifyReopenAndSkip(desktop, running.port)
    await desktop.close()
    await firstPage.close()
    page = null
  } finally {
    if (page !== null) await page.close().catch(() => {})
    await closeChrome(chrome)
    await running.close().catch(() => {})
    await new Promise<void>((resolve) => model.server.close(() => resolve()))
    await rmTree(temp)
  }
})

test("skipping model setup guides to settings and the banner disappears after configuring", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "ctrl-onboarding-e2e-skip-"))
  const root = path.join(temp, "root")
  const workspace = path.join(temp, "work")
  const profile = path.join(temp, "chrome")
  mkdirSync(workspace, { recursive: true })
  const running = await startFixture(root, workspace)
  const devtoolsPort = await freePort()
  const chrome = spawnChrome(profile, devtoolsPort)
  const devtools: Devtools = await connect(await waitForSocket(devtoolsPort))
  let page: PageContext | null = null
  try {
    page = await openPage(devtools, `http://127.0.0.1:${running.port}`, { width: 1280, height: 900, mobile: false }, "light")
    await waitOverlay(page, true)
    await waitStep(page, "welcome")
    await click(page, "#onboarding-start")
    await waitStep(page, "provider")
    await click(page, "#onboarding-provider-later")
    await waitStep(page, "preferences")
    assert.equal(await visible(page, "#onboarding-provider-skip-note"), true)
    await click(page, "#onboarding-preferences-continue")
    await waitStep(page, "first-message")
    await waitVisible(page, "#onboarding-first-unconfigured")
    assert.equal(await page.evaluate<boolean>(`document.getElementById("onboarding-first-configured").hidden`), true)
    await click(page, "#onboarding-first-enter")
    await waitOverlay(page, false)
    await waitVisible(page, "#onboarding-banner")
    const snapshot = await api(running.port, "GET", "/api/v1/onboarding")
    assert.equal(snapshot.json.status, "completed")
    assert.equal(snapshot.json.providerSkipped, true)
    assert.equal(snapshot.json.providerConfigured, false)
    await click(page, "#onboarding-banner")
    await waitVisible(page, '[data-work-page="settings"]')
    await reloadPage(page)
    await sleep(300)
    assert.equal(await overlayOpen(page), false)
    await waitVisible(page, "#onboarding-banner")
    if (!(await visible(page, "#onboarding-reopen"))) await click(page, '[data-work-open="settings"]')
    await waitVisible(page, "#onboarding-reopen")
    await click(page, "#onboarding-reopen")
    await waitOverlay(page, true)
    await waitStep(page, "welcome")
    await click(page, "#onboarding-skip")
    await waitOverlay(page, false)
    const skipped = await api(running.port, "GET", "/api/v1/onboarding")
    assert.equal(skipped.json.status, "skipped")
    assert.equal(skipped.json.providerSkipped, true)
    await waitVisible(page, "#onboarding-banner")
    const created = await api(running.port, "POST", "/api/v1/providers", {
      name: "Configured Later",
      protocol: "openai-completions",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "later-key-8271",
      models: ["fake-model"],
      defaultModel: "fake-model",
      enabled: true,
      default: true,
    })
    assert.equal(created.status, 200, created.text)
    await reloadPage(page)
    await sleep(300)
    assert.equal(await overlayOpen(page), false)
    assert.equal(await page.evaluate<boolean>(`document.getElementById("onboarding-banner").hidden`), true)
    assert.equal(await noOverflow(page), true)
    assert.deepEqual(consoleErrors(devtools.events, 0), [])
  } finally {
    if (page !== null) await page.close().catch(() => {})
    await closeChrome(chrome)
    await running.close()
    await rmTree(temp)
  }
})

test("an existing provider user is never shown the onboarding or a setup banner", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "ctrl-onboarding-e2e-legacy-"))
  const root = path.join(temp, "root")
  const workspace = path.join(temp, "work")
  const profile = path.join(temp, "chrome")
  mkdirSync(workspace, { recursive: true })
  const running = await startFixture(root, workspace)
  const devtoolsPort = await freePort()
  const chrome = spawnChrome(profile, devtoolsPort)
  const devtools: Devtools = await connect(await waitForSocket(devtoolsPort))
  let page: PageContext | null = null
  try {
    const created = await api(running.port, "POST", "/api/v1/providers", {
      name: "Existing Provider",
      protocol: "openai-completions",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "legacy-key-7361",
      models: ["fake-model"],
      defaultModel: "fake-model",
      enabled: true,
      default: true,
    })
    assert.equal(created.status, 200, created.text)
    const snapshot = await api(running.port, "GET", "/api/v1/onboarding")
    assert.equal(snapshot.json.status, "completed")
    assert.equal(snapshot.json.needsOnboarding, false)
    assert.equal(snapshot.json.firstRun, false)
    assert.equal(snapshot.json.providerConfigured, true)
    assert.equal(existsSync(path.join(root, "onboarding.json")), false)
    page = await openPage(devtools, `http://127.0.0.1:${running.port}`, { width: 390, height: 844, mobile: true, dpr: 3 }, "dark")
    await sleep(500)
    assert.equal(await overlayOpen(page), false)
    assert.equal(await page.evaluate<boolean>(`document.getElementById("onboarding-banner").hidden`), true)
    assert.equal(await noOverflow(page), true)
    assert.deepEqual(consoleErrors(devtools.events, 0), [])
  } finally {
    if (page !== null) await page.close().catch(() => {})
    await closeChrome(chrome)
    await running.close()
    await rmTree(temp)
  }
})

test("keyboard focus stays inside the dialog, escape does not dismiss, and reduced motion turns transitions off", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "ctrl-onboarding-e2e-a11y-"))
  const root = path.join(temp, "root")
  const workspace = path.join(temp, "work")
  const profile = path.join(temp, "chrome")
  mkdirSync(workspace, { recursive: true })
  const running = await startFixture(root, workspace)
  const devtoolsPort = await freePort()
  const chrome = spawnChrome(profile, devtoolsPort)
  const devtools: Devtools = await connect(await waitForSocket(devtoolsPort))
  let page: PageContext | null = null
  try {
    const viewport: Viewport = { width: 1280, height: 900, mobile: false, dpr: 1 }
    page = await openPage(devtools, `http://127.0.0.1:${running.port}`, viewport, "light")
    await waitOverlay(page, true)
    await waitStep(page, "welcome")
    await shot(page, "06-desktop-light-welcome.png")
    await page.setColorScheme("dark")
    await sleep(160)
    await shot(page, "07-desktop-dark-welcome.png")
    assert.equal(await page.evaluate<boolean>(`document.getElementById("onboarding").contains(document.activeElement)`), true)
    for (let index = 0; index < 12; index += 1) {
      await page.devtools.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 }, page.sessionId)
      await page.devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 }, page.sessionId)
      assert.equal(await page.evaluate<boolean>(`document.getElementById("onboarding").contains(document.activeElement)`), true)
    }
    await page.devtools.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, page.sessionId)
    await page.devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, page.sessionId)
    await sleep(120)
    assert.equal(await overlayOpen(page), true)
    await page.devtools.send("Emulation.setEmulatedMedia", {
      media: "",
      features: [
        { name: "prefers-color-scheme", value: "dark" },
        { name: "prefers-reduced-motion", value: "reduce" },
        { name: "hover", value: "hover" },
        { name: "pointer", value: "fine" },
      ],
    }, page.sessionId)
    await sleep(100)
    const duration = await page.evaluate<string>(`getComputedStyle(document.getElementById("onboarding-start")).transitionDuration`)
    assert.equal(duration, "0s")
    assert.equal(await noOverflow(page), true)
    assert.deepEqual(consoleErrors(devtools.events, 0), [])
  } finally {
    if (page !== null) await page.close().catch(() => {})
    await closeChrome(chrome)
    await running.close()
    await rmTree(temp)
  }
})

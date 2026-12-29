import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { seedFakePiAuth } from "../support/fake-pi-auth.ts"
import { startFakeLlm, type FakeLlm } from "../support/fake-llm.ts"
import { startSshdFixture, type SshdFixture } from "../support/sshd.ts"
import {
  closeChrome,
  connect,
  consoleErrors,
  freePort,
  openPage,
  spawnChrome,
  waitForSocket,
  type Devtools,
  type PageContext,
  type Viewport,
} from "../support/cdp-page.ts"
import { rmTree } from "../support/scratch.ts"

const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false, dpr: 1 }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const SHOTS = "/tmp/ctrl-web-terminal-shots"

interface Fixture {
  running: RunningServer
  root: string
  workspace: string
  profile: string
  home: string
  sshd: SshdFixture
  llm: FakeLlm
  chrome: ReturnType<typeof spawnChrome>
  devtools: Devtools
  url: string
  sshMachineId: string
}

interface Variant {
  name: string
  viewport: Viewport
  scheme: "light" | "dark"
  locale: "zh-CN" | "en-US"
}

const VARIANTS: Variant[] = [
  { name: "desktop-light-zh", viewport: DESKTOP, scheme: "light", locale: "zh-CN" },
  { name: "desktop-dark-en", viewport: DESKTOP, scheme: "dark", locale: "en-US" },
  { name: "mobile-light-zh", viewport: MOBILE, scheme: "light", locale: "zh-CN" },
  { name: "mobile-dark-en", viewport: MOBILE, scheme: "dark", locale: "en-US" },
]

let fixture: Fixture

function api(method: string, requestPath: string, body?: unknown): Promise<{ status: number; text: string; json: any }> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return fetch(`${fixture.url.replace(/\/$/u, "")}${requestPath}`, {
    method,
    headers: payload === undefined ? {} : { "content-type": "application/json" },
    body: payload,
  }).then(async (response) => {
    const text = await response.text()
    let json: any = null
    try {
      json = JSON.parse(text)
    } catch {}
    return { status: response.status, text, json }
  })
}

async function setLanguage(locale: "zh-CN" | "en-US"): Promise<void> {
  const reply = await api("POST", "/api/v1/settings", { values: { language: locale } })
  assert.equal(reply.status, 200, `set language ${locale}: ${reply.text}`)
}

async function seedSshMachine(): Promise<string> {
  const created = await api("POST", "/api/v1/machines", {
    name: "terminal-fixture",
    host: "127.0.0.1",
    port: fixture.sshd.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.sshd.clientKey },
  })
  assert.equal(created.status, 201, created.text)
  const id = String(created.json.id)
  const tested = await api("POST", `/api/v1/machines/${id}/test`)
  assert.equal(tested.status, 200, tested.text)
  assert.equal(tested.json.needsTrust, true, tested.text)
  const trust = await api("POST", `/api/v1/machines/${id}/trust`, { fingerprint: tested.json.fingerprint })
  assert.equal(trust.status, 200, trust.text)
  const ready = await api("POST", `/api/v1/machines/${id}/test`)
  assert.equal(ready.status, 200, ready.text)
  assert.equal(ready.json.ok, true, ready.text)
  return id
}

async function click(page: PageContext, selector: string): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) throw new Error('missing selector ' + ${JSON.stringify(selector)})
    node.click()
    return true
  })()`)
}

async function clickReal(page: PageContext, selector: string): Promise<void> {
  const point = await page.evaluate<{ x: number; y: number }>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) throw new Error('missing selector ' + ${JSON.stringify(selector)})
    const rect = node.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })()`)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
}

async function typeText(page: PageContext, text: string): Promise<void> {
  await page.evaluate(`(() => {
    const input = document.querySelector('.terminal-input')
    if (!input) throw new Error('missing terminal input')
    input.focus()
    return document.activeElement === input
  })()`)
  await page.devtools.send("Input.insertText", { text }, page.sessionId)
}

async function pressKey(page: PageContext, key: string, code: string, vk: number, modifiers = 0): Promise<void> {
  const text = key === "Enter" ? "\r" : undefined
  await page.devtools.send(
    "Input.dispatchKeyEvent",
    {
      type: "keyDown",
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      modifiers,
      ...(text === undefined ? {} : { text, unmodifiedText: text }),
    },
    page.sessionId,
  )
  await page.devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers }, page.sessionId)
}

async function runCommand(page: PageContext, command: string): Promise<void> {
  await typeText(page, command)
  await pressKey(page, "Enter", "Enter", 13)
}

async function emitMarker(page: PageContext, prefix: string, marker: string): Promise<void> {
  await runCommand(page, `printf '%s%s\\n' "${prefix}" "${marker}"`)
}

async function screenText(page: PageContext): Promise<string> {
  return await page.evaluate<string>(`(document.querySelector('.terminal-lines')?.innerText || '')`)
}

async function waitScreen(page: PageContext, needle: string, timeoutMs = 20_000): Promise<void> {
  await page.waitFor(`(document.querySelector('.terminal-lines')?.innerText || '').includes(${JSON.stringify(needle)})`, timeoutMs)
}

async function openTerminal(page: PageContext, machineId: string): Promise<void> {
  await click(page, `[data-work-open="machines"]`)
  await page.waitFor(`Boolean(document.querySelector('#machines-list .machine-row[data-machine-id="${machineId}"]'))`, 15_000)
  await click(page, `.machine-row[data-machine-id="${machineId}"] .machine-card-main`)
  await page.waitFor(`Boolean(document.querySelector('#machines-detail .machine-detail-terminal'))`, 15_000)
  await click(page, "#machines-detail .machine-detail-terminal")
  await page.waitFor(`Boolean(document.querySelector('.terminal-overlay'))`, 15_000)
  await page.waitFor(`document.querySelector('.terminal-overlay')?.dataset.status === 'connected'`, 25_000)
  await page.waitFor(`Boolean(document.querySelector('.terminal-lines .terminal-row'))`, 20_000)
}

async function closeTerminal(page: PageContext): Promise<void> {
  await click(page, ".terminal-close")
  await page.waitFor(`!document.querySelector('.terminal-overlay')`, 10_000)
}

async function assertNoOverflow(page: PageContext, label: string): Promise<void> {
  const facts = await page.evaluate<{ doc: number; overlay: number; panel: number }>(`(() => {
    const overlay = document.querySelector('.terminal-overlay')
    const panel = document.querySelector('.terminal-panel')
    return {
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      overlay: overlay ? overlay.scrollWidth - overlay.clientWidth : 0,
      panel: panel ? panel.scrollWidth - panel.clientWidth : 0,
    }
  })()`)
  assert.equal(facts.doc <= 1, true, `${label}: document overflows by ${facts.doc}px`)
  assert.equal(facts.overlay <= 1, true, `${label}: overlay overflows by ${facts.overlay}px`)
  assert.equal(facts.panel <= 1, true, `${label}: panel overflows by ${facts.panel}px`)
}

async function verifyLocalVariant(variant: Variant): Promise<void> {
  await setLanguage(variant.locale)
  const origin = fixture.url.replace(/\/$/u, "")
  await fixture.devtools.send("Browser.grantPermissions", {
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
    origin,
  })
  const page = await openPage(fixture.devtools, fixture.url, variant.viewport, variant.scheme)
  try {
    const start = fixture.devtools.events.length
    await openTerminal(page, "local")
    const marker = `LOCAL_${variant.name.replace(/[^a-z0-9]/giu, "_")}`
    await emitMarker(page, "OUT_", marker)
    await waitScreen(page, `OUT_${marker}`)
    const loadedWasm = await page.evaluate<boolean>(`performance.getEntriesByType('resource').some((entry) => entry.name.includes('/vendor/ghostty/ghostty-vt.wasm'))`)
    assert.equal(loadedWasm, true, `${variant.name}: Ghostty wasm must be loaded from local vendor`)
    await runCommand(page, `printf '\\033[31m%s%s\\033[0m\\n' "RED_" "${marker}"`)
    await page.waitFor(`Array.from(document.querySelectorAll('.terminal-run')).some((node) => node.textContent.includes('RED_${marker}') && node.style.color !== '')`, 15_000)
    if (variant.viewport.mobile) {
      const rect = await page.evaluate<{ x: number; y: number }>(`(() => {
        const r = document.querySelector('.terminal-screen').getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      })()`)
      await page.devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: rect.x, y: rect.y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] }, page.sessionId)
      await page.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
      await page.waitFor(`document.activeElement && document.activeElement.classList.contains('terminal-input')`, 5_000)
      await emitMarker(page, "TOUCH_", marker)
      await waitScreen(page, `TOUCH_${marker}`)
    }
    if (!variant.viewport.mobile && variant.name === "desktop-light-zh") {
      const before = await page.evaluate<string>(`document.querySelector('.terminal-size')?.textContent || ''`)
      await page.devtools.send("Emulation.setDeviceMetricsOverride", { width: 1040, height: 700, deviceScaleFactor: 1, mobile: false }, page.sessionId)
      await page.waitFor(`document.querySelector('.terminal-size')?.textContent !== ${JSON.stringify(before)}`, 10_000)
      const after = await page.evaluate<string>(`document.querySelector('.terminal-size')?.textContent || ''`)
      const [cols, rows] = after.split("x").map((value) => value.trim())
      await runCommand(page, `stty size`)
      await waitScreen(page, `${rows} ${cols}`)
      await page.devtools.send("Emulation.setDeviceMetricsOverride", { width: variant.viewport.width, height: variant.viewport.height, deviceScaleFactor: variant.viewport.dpr ?? 1, mobile: variant.viewport.mobile }, page.sessionId)
      await page.waitFor(`document.querySelector('.terminal-size')?.textContent === ${JSON.stringify(before)}`, 10_000)
      await typeText(page, "cat")
      await pressKey(page, "Enter", "Enter", 13)
      await pressKey(page, "c", "KeyC", 67, 2)
      await emitMarker(page, "AFTER_", marker)
      await waitScreen(page, `AFTER_${marker}`)
      const clipText = `printf '%s%s\\n' "CLIP_" "${marker}"`
      const wrote = await page.evaluate<string>(`navigator.clipboard.writeText(${JSON.stringify(clipText)}).then(() => 'ok', (error) => 'ERR:' + String(error))`)
      assert.equal(wrote, "ok", `${variant.name}: clipboard write failed: ${wrote}`)
      await clickReal(page, ".terminal-paste")
      await waitScreen(page, '"CLIP_"', 6_000)
      await pressKey(page, "Enter", "Enter", 13)
      await waitScreen(page, `CLIP_${marker}`)
      await page.evaluate(`(() => {
        const row = document.querySelector('.terminal-lines .terminal-row')
        if (!row) return false
        const range = document.createRange()
        range.selectNodeContents(row)
        const selection = window.getSelection()
        selection.removeAllRanges()
        selection.addRange(range)
        return true
      })()`)
      await clickReal(page, ".terminal-copy")
      await page.waitFor(`navigator.clipboard.readText().then((text) => text.trim().length > 0)`, 8_000)
    }
    await assertNoOverflow(page, variant.name)
    await page.screenshot(path.join(SHOTS, `${variant.name}-local.png`))
    const errors = consoleErrors(fixture.devtools.events, start)
    assert.deepEqual(errors, [], `${variant.name}: console errors: ${errors.join("\n")}`)
    await runCommand(page, `exit 3`)
    await page.waitFor(`(document.querySelector('.terminal-notice-text')?.textContent || '').includes('3')`, 15_000)
    await closeTerminal(page)
  } finally {
    await page.close()
  }
}

async function verifySshVariant(variant: Variant): Promise<void> {
  await setLanguage(variant.locale)
  const page = await openPage(fixture.devtools, fixture.url, variant.viewport, variant.scheme)
  try {
    const start = fixture.devtools.events.length
    await openTerminal(page, fixture.sshMachineId)
    const marker = `SSH_${variant.name.replace(/[^a-z0-9]/giu, "_")}`
    await runCommand(page, `printf '%s%s\\n' "SSHOUT_" "${marker}"; pwd`)
    await waitScreen(page, `SSHOUT_${marker}`)
    await waitScreen(page, "/root")
    const text = await screenText(page)
    assert.ok(text.includes(marker), `${variant.name}: ssh output missing marker: ${text.slice(-200)}`)
    await assertNoOverflow(page, `${variant.name}-ssh`)
    await page.screenshot(path.join(SHOTS, `${variant.name}-ssh.png`))
    const errors = consoleErrors(fixture.devtools.events, start)
    assert.deepEqual(errors, [], `${variant.name} ssh: console errors: ${errors.join("\n")}`)
    await runCommand(page, `exit`)
    await page.waitFor(`Boolean(document.querySelector('.terminal-notice:not([hidden])'))`, 15_000)
    await closeTerminal(page)
  } finally {
    await page.close()
  }
}

before(async () => {
  mkdirSync(SHOTS, { recursive: true })
  const llm = await startFakeLlm()
  const sshd = await startSshdFixture()
  if (sshd === undefined) throw new Error("sshd fixture is unavailable")
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-web-terminal-e2e-root-"))
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-web-terminal-e2e-work-"))
  const profile = mkdtempSync(path.join(tmpdir(), "ctrl-web-terminal-e2e-chrome-"))
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-web-terminal-e2e-home-"))
  seedFakePiAuth(root, llm.url)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CTRL_ONBOARDING: "0",
    HOME: home,
    PI_DURABLE_BASE_URL: llm.url,
    PI_DURABLE_API_KEY: "test-key",
    CTRL_TERMINAL_MAX_SESSIONS: "4",
  }
  delete env.CTRL_CONTAINER
  const running = await startServer({
    root,
    agent: "web-terminal-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env,
  })
  await running.ctx.focusActors?.reattachActive()
  const devtoolsPort = await freePort()
  const chrome = spawnChrome(profile, devtoolsPort)
  const devtools = await connect(await waitForSocket(devtoolsPort))
  fixture = {
    running,
    root,
    workspace,
    profile,
    home,
    sshd,
    llm,
    chrome,
    devtools,
    url: `http://127.0.0.1:${running.port}/`,
    sshMachineId: "",
  }
  fixture.sshMachineId = await seedSshMachine()
})

after(async () => {
  fixture.devtools.close()
  await closeChrome(fixture.chrome)
  await fixture.running.close()
  fixture.sshd.dispose()
  await fixture.llm.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.profile)
  await rmTree(fixture.home)
})

test("local terminal works across desktop/mobile, light/dark and locales with resize, ctrl-c, copy/paste and exit", async () => {
  for (const variant of VARIANTS) await verifyLocalVariant(variant)
})

test("ssh terminal fixture opens interactive shell, runs readonly commands and exits cleanly", async () => {
  for (const variant of VARIANTS) await verifySshVariant(variant)
})

import assert from "node:assert/strict"
import { mkdir, mkdtemp } from "node:fs/promises"
import { networkInterfaces, tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { openSession } from "../../src/engine/durable.ts"
import { makeAssistantMessage, makeUserMessage } from "../../src/engine/log.ts"
import { seedFakePiAuth } from "../support/fake-pi-auth.ts"
import { rmTree } from "../support/scratch.ts"
import {
  closeChrome,
  connect,
  consoleErrors,
  freePort,
  openPage,
  sleep,
  spawnChrome,
  waitForSocket,
  type Devtools,
  type PageContext,
  type Viewport,
} from "../support/cdp-page.ts"

const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false, dpr: 1 }
const SHOTS = "/tmp/ctrl-codeblock-copy-mobile-shots"
const AUTH = "copy-http-e2e-token"
const END = "END-COPY-END"
const IUI_TEXT = "iui-http-copy-token"
const TOKEN64 = "T".repeat(64)
const CODE_LINES = [
  "COPY-FALLBACK-ANCHOR",
  "  leading  ",
  TOKEN64,
  "",
  `+const long = "${"x".repeat(120)}";`,
  "tail  ",
]
const CODE = CODE_LINES.join("\n")
const MESSAGE = [
  "## 手机 HTTP 复制回退",
  "",
  "```text",
  CODE,
  "```",
  "",
  "```intelligent-ui",
  `<button onClick={() => GenUI.copy("${IUI_TEXT}")}>复制我</button>`,
  "```",
  "",
  END,
].join("\n")

interface Fixture {
  running: RunningServer
  scratch: string[]
  port: number
  ip: string
  close: () => Promise<void>
}

function lanIp(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) {
      if (entry && entry.family === "IPv4" && !entry.internal) return entry.address
    }
  }
  return ""
}

async function tempDir(scratch: string[], prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

async function startFixture(): Promise<Fixture> {
  const scratch: string[] = []
  const root = await tempDir(scratch, "ctrl-copy-root-")
  const workspace = await tempDir(scratch, "ctrl-copy-work-")
  const running = await startServer({ root, workspace, port: 0, host: "0.0.0.0", agent: "copy-http", authToken: AUTH, dream: false, scheduler: { enabled: false } })
  seedFakePiAuth(running.ctx.root, "http://127.0.0.1:9/v1")
  const session = openSession("main", { home: running.ctx.agentHome })
  for (let index = 1; index <= 4; index += 1) {
    session.append(makeUserMessage(`历史消息 ${index}`))
    session.append(makeAssistantMessage({ text: `历史回复 ${index}：${"滚动锚点 ".repeat(8)}` }))
  }
  session.append(makeUserMessage("请复制这个文本块里的 64 位 token"))
  session.append(makeAssistantMessage({ text: MESSAGE }))
  const port = Number(new URL(running.url).port)
  return {
    running,
    scratch,
    port,
    ip: lanIp(),
    close: async () => {
      await running.close()
      for (const dir of scratch.splice(0)) await rmTree(dir)
    },
  }
}

async function bootBrowser(scratch: string[]): Promise<{ devtools: Devtools; close: () => Promise<void> }> {
  const profile = await tempDir(scratch, "ctrl-copy-chrome-")
  const cdpPort = await freePort()
  const chrome = spawnChrome(profile, cdpPort)
  const devtools = await connect(await waitForSocket(cdpPort))
  return {
    devtools,
    close: async () => {
      devtools.close()
      await closeChrome(chrome)
    },
  }
}

async function login(page: PageContext, devtools: Devtools): Promise<void> {
  await page.evaluate(`fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: ${JSON.stringify(AUTH)} }) }).then((response) => { if (!response.ok) throw new Error('login failed'); return true })`)
  await devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(
    `Boolean(document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting') && Array.from(document.querySelectorAll('#rows .row-agent')).some((row) => (row.textContent || '').includes(${JSON.stringify(END)})) && document.querySelector('#rows .fence .prose-copy') && document.querySelector('#rows .fence-iui .iui-button'))`,
    25_000,
  )
  await sleep(160)
}

async function pointOf(page: PageContext, selector: string): Promise<{ x: number; y: number }> {
  const point = await page.evaluate<{ x: number; y: number }>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) return { x: 0, y: 0 }
    const rect = node.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })()`)
  assert.ok(point.x > 0 && point.y > 0, `${selector} has a clickable box`)
  return point
}

async function tapPoint(devtools: Devtools, page: PageContext, mobile: boolean, point: { x: number; y: number }): Promise<void> {
  if (mobile) {
    await devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: point.x, y: point.y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] }, page.sessionId)
    await sleep(50)
    await devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  } else {
    await devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
    await devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  }
  await sleep(120)
}

async function scrollToFence(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    const fence = Array.from(document.querySelectorAll('#rows .fence')).find((node) => (node.querySelector('.fence-code')?.textContent || '').includes('COPY-FALLBACK-ANCHOR'))
    fence.scrollIntoView({ block: 'center' })
    return true
  })()`)
  await sleep(160)
}

async function scrollToIui(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    const btn = document.querySelector('#rows .fence-iui .iui-button')
    if (btn) btn.scrollIntoView({ block: 'center' })
    return true
  })()`)
  await sleep(120)
}

async function beforeFacts(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(`(() => {
    const timeline = document.getElementById('timeline')
    const fence = Array.from(document.querySelectorAll('#rows .fence')).find((node) => (node.querySelector('.fence-code')?.textContent || '').includes('COPY-FALLBACK-ANCHOR'))
    const pre = fence.querySelector('pre')
    const gutter = fence.querySelector('.fence-gutter')
    const button = fence.querySelector('.prose-copy')
    const head = fence.querySelector('.fence-head')
    const rect = button.getBoundingClientRect()
    const headRect = head.getBoundingClientRect()
    const preRect = pre.getBoundingClientRect()
    return {
      secure: window.isSecureContext,
      clipboard: typeof navigator.clipboard,
      execCommand: typeof document.execCommand,
      timelineTop: Math.round(timeline.scrollTop * 100) / 100,
      windowY: window.scrollY,
      button: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
      pre: { left: preRect.left, top: preRect.top, right: preRect.right, bottom: preRect.bottom },
      headInside: rect.left >= headRect.left - 0.5 && rect.right <= headRect.right + 0.5 && rect.top >= headRect.top - 0.5 && rect.bottom <= headRect.bottom + 0.5,
      buttonBeforeCode: rect.bottom <= preRect.top + 0.5,
      inHead: head.contains(button),
      inPre: pre.contains(button),
      label: button.textContent,
      aria: button.getAttribute('aria-label'),
      title: button.getAttribute('title'),
      live: button.getAttribute('aria-live'),
      code: fence.querySelector('.fence-code')?.textContent ?? '',
      gutter: gutter ? gutter.textContent : '',
      gutterAria: gutter ? gutter.getAttribute('aria-hidden') : null,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`)
}

async function afterFacts(page: PageContext, copiedLabel: string): Promise<Record<string, any>> {
  await page.waitFor(`(() => {
    const fence = Array.from(document.querySelectorAll('#rows .fence')).find((node) => (node.querySelector('.fence-code')?.textContent || '').includes('COPY-FALLBACK-ANCHOR'))
    return fence && fence.querySelector('.prose-copy')?.textContent === ${JSON.stringify(copiedLabel)}
  })()`, 5_000)
  return await page.evaluate<Record<string, any>>(`(() => {
    const timeline = document.getElementById('timeline')
    const fence = Array.from(document.querySelectorAll('#rows .fence')).find((node) => (node.querySelector('.fence-code')?.textContent || '').includes('COPY-FALLBACK-ANCHOR'))
    const button = fence.querySelector('.prose-copy')
    const rect = button.getBoundingClientRect()
    const preRect = fence.querySelector('pre').getBoundingClientRect()
    return {
      label: button.textContent,
      timelineTop: Math.round(timeline.scrollTop * 100) / 100,
      windowY: window.scrollY,
      button: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
      pre: { left: preRect.left, top: preRect.top, right: preRect.right, bottom: preRect.bottom },
      proxies: document.querySelectorAll('.copy-input').length,
      activeClass: document.activeElement && document.activeElement.className ? document.activeElement.className : '',
    }
  })()`)
}

async function readClipboard(devtools: Devtools, readPage: PageContext): Promise<string> {
  await devtools.send("Page.bringToFront", {}, readPage.sessionId)
  const value = await readPage.evaluate<string>(`navigator.clipboard.readText()`)
  return value
}

async function checkHttpScenario(devtools: Devtools, fixture: Fixture, readPage: PageContext, scheme: "light" | "dark"): Promise<void> {
  assert.ok(fixture.ip !== "", "a non-loopback IPv4 is available for the insecure HTTP origin")
  const page = await openPage(devtools, `http://${fixture.ip}:${fixture.port}/`, MOBILE, scheme)
  try {
    await login(page, devtools)
    const from = devtools.events.length
    const lang = await page.evaluate<string>(`document.documentElement.lang`)
    const copiedLabel = lang === "zh-CN" ? "已复制" : "Copied"
    await scrollToFence(page)
    const before = await beforeFacts(page)
    assert.equal(before.secure, false, `${scheme}: non-loopback HTTP is an insecure context`)
    assert.equal(before.clipboard, "undefined", `${scheme}: navigator.clipboard is unavailable on insecure HTTP`)
    assert.equal(before.execCommand, "function", `${scheme}: legacy copy is available`)
    assert.equal(before.code, CODE, `${scheme}: code block keeps the exact source`)
    assert.equal(before.gutter, CODE_LINES.map((_, index) => String(index + 1)).join("\n"), `${scheme}: line numbers match source lines`)
    assert.equal(before.gutterAria, "true", `${scheme}: line numbers stay aria-hidden`)
    assert.equal(before.inHead, true, `${scheme}: copy stays in header`)
    assert.equal(before.inPre, false, `${scheme}: copy stays out of scrolling pre`)
    assert.equal(before.headInside, true, `${scheme}: copy fits header`)
    assert.equal(before.buttonBeforeCode, true, `${scheme}: copy never covers code`)
    assert.equal(before.aria, lang === "zh-CN" ? "复制代码" : "Copy code")
    assert.equal(before.title, before.aria)
    assert.equal(before.live, "polite")
    await page.evaluate(`(() => { const fence = Array.from(document.querySelectorAll('#rows .fence')).find((node) => (node.querySelector('.fence-code')?.textContent || '').includes('COPY-FALLBACK-ANCHOR')); const pre = fence.querySelector('pre'); pre.scrollLeft = Math.min(140, pre.scrollWidth - pre.clientWidth); return true })()`)
    await sleep(100)
    const point = await pointOf(page, (await page.evaluate<string>(`(() => { const fence = Array.from(document.querySelectorAll('#rows .fence')).find((node) => (node.querySelector('.fence-code')?.textContent || '').includes('COPY-FALLBACK-ANCHOR')); fence.querySelector('.prose-copy').setAttribute('data-copy-probe', '1'); return '.prose-copy[data-copy-probe="1"]' })()`)))
    await devtools.send("Page.bringToFront", {}, page.sessionId)
    await tapPoint(devtools, page, true, point)
    const after = await afterFacts(page, copiedLabel)
    const clipboard = await readClipboard(devtools, readPage)
    assert.equal(clipboard, CODE, `${scheme}: insecure HTTP copy writes the exact code including 64-char token and whitespace`)
    assert.equal(clipboard.includes("1\nCOPY-FALLBACK-ANCHOR"), false, `${scheme}: line numbers never enter the clipboard`)
    assert.equal(after.label, copiedLabel, `${scheme}: success feedback is real`)
    assert.equal(after.proxies, 0, `${scheme}: fallback proxy is removed`)
    assert.ok(after.activeClass.includes("prose-copy"), `${scheme}: focus returns to the copy button`)
    assert.ok(Math.abs(Number(after.timelineTop) - Number(before.timelineTop)) <= 0.5, `${scheme}: copy never scrolls the timeline`)
    assert.ok(Math.abs(Number(after.windowY) - Number(before.windowY)) <= 0.5, `${scheme}: copy never scrolls the window`)
    assert.ok(Math.abs(Number(after.button.right) - Number(before.button.right)) <= 0.5 && Math.abs(Number(after.button.top) - Number(before.button.top)) <= 0.5, `${scheme}: copy button stays anchored`)
    assert.ok(Math.abs(Number(after.pre.left) - Number(before.pre.left)) <= 0.5 && Math.abs(Number(after.pre.top) - Number(before.pre.top)) <= 0.5 && Math.abs(Number(after.pre.bottom) - Number(before.pre.bottom)) <= 0.5, `${scheme}: code block never jumps during copy`)
    await scrollToIui(page)
    const iuiPoint = await pointOf(page, "#rows .fence-iui .iui-button")
    await devtools.send("Page.bringToFront", {}, page.sessionId)
    await tapPoint(devtools, page, true, iuiPoint)
    await page.waitFor(`document.querySelector('#rows .fence-iui .iui-status')?.textContent === ${JSON.stringify(copiedLabel)}`, 5_000)
    const iuiClip = await readClipboard(devtools, readPage)
    assert.equal(iuiClip, IUI_TEXT, `${scheme}: Intelligent UI copy uses the same fallback`)
    assert.equal(await page.evaluate<number>(`document.querySelectorAll('.copy-input').length`), 0)
    await mkdir(SHOTS, { recursive: true })
    await devtools.send("Page.bringToFront", {}, page.sessionId)
    await page.screenshot(path.join(SHOTS, `after-http-390x844-${scheme}.png`))
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${scheme}: console errors`)
  } finally {
    await page.close()
  }
}

async function checkSecureFallback(devtools: Devtools, fixture: Fixture, readPage: PageContext): Promise<void> {
  const url = `http://127.0.0.1:${fixture.port}/`
  const page = await openPage(devtools, url, DESKTOP, "light")
  try {
    await login(page, devtools)
    const from = devtools.events.length
    await scrollToFence(page)
    const lang = await page.evaluate<string>(`document.documentElement.lang`)
    const copiedLabel = lang === "zh-CN" ? "已复制" : "Copied"
    const probe = await page.evaluate(`(() => {
      window.__copyProbe = { calls: [], values: [] }
      const original = document.execCommand.bind(document)
      document.execCommand = (command) => {
        const area = document.querySelector('.copy-input')
        window.__copyProbe.calls.push(command)
        window.__copyProbe.values.push(area ? area.value : null)
        return original(command)
      }
      return true
    })()`)
    void probe
    const point = await pointOf(page, '.fence .prose-copy')
    await devtools.send("Page.bringToFront", {}, page.sessionId)
    await tapPoint(devtools, page, false, point)
    await afterFacts(page, copiedLabel)
    assert.equal(await readClipboard(devtools, readPage), CODE)
    assert.deepEqual(await page.evaluate<Record<string, any>>(`window.__copyProbe`), { calls: [], values: [] }, "secure context prefers Clipboard API")
    await page.evaluate(`(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('denied') } } })
      return true
    })()`)
    await devtools.send("Page.bringToFront", {}, page.sessionId)
    await scrollToFence(page)
    const point2 = await pointOf(page, '.fence .prose-copy')
    await tapPoint(devtools, page, false, point2)
    const after = await afterFacts(page, copiedLabel)
    await page.waitFor(`document.querySelectorAll('.copy-input').length === 0`, 5_000)
    const probeAfter = await page.evaluate<Record<string, any>>(`window.__copyProbe`)
    assert.deepEqual(probeAfter.calls, ["copy"], "rejected Clipboard API falls back to execCommand")
    assert.deepEqual(probeAfter.values, [CODE], "fallback textarea holds the exact code")
    await page.evaluate(`(() => { delete navigator.clipboard; return true })()`)
    assert.equal(await page.evaluate<string>(`navigator.clipboard.readText()`), CODE, "rejected clipboard path still writes exact code to the real clipboard")
    assert.equal(after.label, copiedLabel)
    assert.ok(after.activeClass.includes("prose-copy"))
    await mkdir(SHOTS, { recursive: true })
    await devtools.send("Page.bringToFront", {}, page.sessionId)
    await page.screenshot(path.join(SHOTS, "secure-1280x900-light-reject.png"))
    assert.deepEqual(consoleErrors(devtools.events, from), [], "secure fallback console errors")
  } finally {
    await page.close()
  }
}

async function openReadPage(devtools: Devtools, fixture: Fixture): Promise<PageContext> {
  const url = `http://127.0.0.1:${fixture.port}/`
  await devtools.send("Browser.grantPermissions", { origin: url, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] })
  const page = await openPage(devtools, url, DESKTOP, "light")
  await login(page, devtools)
  return page
}

test("mobile non-secure HTTP copy uses the execCommand fallback with exact text and no layout jump", { timeout: 180_000 }, async () => {
  const fixture = await startFixture()
  const browser = await bootBrowser(fixture.scratch)
  let readPage: PageContext | null = null
  try {
    const origin = `http://127.0.0.1:${fixture.port}`
    await browser.devtools.send("Browser.grantPermissions", { origin, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] })
    readPage = await openReadPage(browser.devtools, fixture)
    await checkHttpScenario(browser.devtools, fixture, readPage, "light")
    await checkHttpScenario(browser.devtools, fixture, readPage, "dark")
    await checkSecureFallback(browser.devtools, fixture, readPage)
  } finally {
    if (readPage) await readPage.close()
    await browser.close()
    await fixture.close()
  }
})

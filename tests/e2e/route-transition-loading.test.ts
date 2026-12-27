import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { CHROME_PATH } from "../../src/web/experience.ts"
import { createActorFocus, updateActorFocusState } from "../../src/memory/focus-actor-ledger.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const FOCUS_ID = "foc-route-loading-e2e"
const FOCUS_TITLE = "跳转 loading 骨架验证焦点"
const ROLE_NAME = "跳转骨架角色"
const DESKTOP_VIEWPORT: Viewport = { width: 1280, height: 900, mobile: false }
const MOBILE_VIEWPORT: Viewport = { width: 390, height: 844, mobile: true }

interface Viewport {
  width: number
  height: number
  mobile: boolean
}

interface DevtoolsEvent {
  method: string
  params: Record<string, unknown>
  sessionId?: string
}

interface Devtools {
  send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>
  on: (method: string, handler: (params: Record<string, unknown>, sessionId?: string) => void) => void
  close: () => void
  events: DevtoolsEvent[]
}

interface PageContext {
  devtools: Devtools
  sessionId: string
  targetId: string
  evaluate: <T>(expression: string) => Promise<T>
  waitFor: (expression: string, timeoutMs?: number) => Promise<void>
  close: () => Promise<void>
}

interface DelayRule {
  pattern: string
  ms: number
  method?: string
}

const delays: DelayRule[] = []

function resetDelays(): void {
  delays.length = 0
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("no free devtools port"))))
    })
  })
}

async function waitForSocket(port: number): Promise<string> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1_000) })
      if (response.ok) {
        const body = (await response.json()) as { webSocketDebuggerUrl?: string }
        if (typeof body.webSocketDebuggerUrl === "string" && body.webSocketDebuggerUrl !== "") return body.webSocketDebuggerUrl
      }
    } catch {}
    await sleep(100)
  }
  throw new Error("headless chrome devtools did not answer")
}

function connect(socketUrl: string): Promise<Devtools> {
  return new Promise((resolve, reject) => {
    const events: DevtoolsEvent[] = []
    const handlers = new Map<string, Array<(params: Record<string, unknown>, sessionId?: string) => void>>()
    let nextId = 0
    const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>()
    const socket = new WebSocket(socketUrl)
    socket.addEventListener("error", () => reject(new Error("devtools socket failed")), { once: true })
    socket.addEventListener("message", (event: MessageEvent) => {
      const raw = typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer).toString("utf8")
      const message = JSON.parse(raw) as {
        id?: number
        method?: string
        params?: Record<string, unknown>
        sessionId?: string
        result?: Record<string, unknown>
        error?: { message?: string }
      }
      if (message.id === undefined) {
        if (message.method !== undefined) {
          const params = message.params ?? {}
          events.push({ method: message.method, params, sessionId: message.sessionId })
          for (const handler of handlers.get(message.method) ?? []) handler(params, message.sessionId)
        }
        return
      }
      const entry = pending.get(message.id)
      if (entry === undefined) return
      pending.delete(message.id)
      if (message.error !== undefined) entry.reject(new Error(String(message.error.message ?? "devtools rejected")))
      else entry.resolve(message.result ?? {})
    })
    socket.addEventListener("open", () => {
      const send = async (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> => {
        const id = (nextId += 1)
        return await new Promise((resolveCommand, rejectCommand) => {
          pending.set(id, { resolve: resolveCommand, reject: rejectCommand })
          socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }))
          setTimeout(() => {
            if (!pending.has(id)) return
            pending.delete(id)
            rejectCommand(new Error(`devtools ${method} timed out`))
          }, 20_000).unref()
        })
      }
      const on = (method: string, handler: (params: Record<string, unknown>, sessionId?: string) => void): void => {
        const list = handlers.get(method) ?? []
        list.push(handler)
        handlers.set(method, list)
      }
      resolve({ send, on, events, close: () => socket.close() })
    })
  })
}

function consoleErrors(events: DevtoolsEvent[], from: number): string[] {
  const errors: string[] = []
  for (const event of events.slice(from)) {
    if (event.method === "Runtime.exceptionThrown") errors.push(`exception: ${JSON.stringify(event.params.exceptionDetails)}`)
    if (event.method === "Runtime.consoleAPICalled" && event.params.type === "error") errors.push(`console: ${JSON.stringify(event.params.args)}`)
    if (event.method === "Log.entryAdded") {
      const entry = event.params.entry as { level?: string; text?: string } | undefined
      if (entry?.level === "error") errors.push(`log: ${entry.text}`)
    }
  }
  return errors
}

async function openPage(devtools: Devtools, url: string, viewport: Viewport): Promise<PageContext> {
  const created = await devtools.send("Target.createTarget", { url: "about:blank" })
  const targetId = String(created.targetId ?? "")
  const attached = await devtools.send("Target.attachToTarget", { targetId, flatten: true })
  const sessionId = String(attached.sessionId ?? "")
  await devtools.send("Runtime.enable", {}, sessionId)
  await devtools.send("Page.enable", {}, sessionId)
  await devtools.send("Log.enable", {}, sessionId)
  await devtools.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, sessionId)
  await devtools.send(
    "Emulation.setDeviceMetricsOverride",
    { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.mobile },
    sessionId,
  )
  if (viewport.mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId)
  const features = viewport.mobile
    ? [{ name: "hover", value: "none" }, { name: "pointer", value: "coarse" }]
    : [{ name: "hover", value: "hover" }, { name: "pointer", value: "fine" }]
  await devtools.send("Emulation.setEmulatedMedia", { media: "", features }, sessionId)
  const evaluate = async <T>(expression: string): Promise<T> => {
    const reply = await devtools.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)
    if (reply.exceptionDetails !== undefined) throw new Error(`page evaluation failed: ${expression}`)
    return (reply.result as { value?: T } | undefined)?.value as T
  }
  const waitFor = async (expression: string, timeoutMs = 15_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await evaluate<boolean>(`Boolean(${expression})`)) return
      await sleep(40)
    }
    throw new Error(`page never satisfied ${expression}`)
  }
  const ready = `Boolean(document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting'))`
  await devtools.send("Page.navigate", { url }, sessionId)
  await waitFor(ready, 25_000)
  const context: PageContext = {
    devtools,
    sessionId,
    targetId,
    evaluate,
    waitFor,
    close: async () => {
      await devtools.send("Target.closeTarget", { targetId })
    },
  }
  return context
}

async function probeClick(
  page: PageContext,
  clickExpression: string,
  feedbackExpression: string,
  readyExpression: string,
  timeoutMs = 6_000,
): Promise<{ firstFeedback: number; ready: number }> {
  await page.evaluate(`(() => {
    const probe = window.__routeProbe = { t0: 0, firstFeedback: null, ready: null, done: false }
    const feedback = () => Boolean(${feedbackExpression})
    const ready = () => Boolean(${readyExpression})
    const tick = () => {
      if (probe.t0 > 0) {
        const dt = performance.now() - probe.t0
        if (probe.firstFeedback === null && feedback()) probe.firstFeedback = dt
        if (probe.ready === null && ready()) probe.ready = dt
        if ((probe.firstFeedback === null || probe.ready === null) && dt < ${timeoutMs}) {
          requestAnimationFrame(tick)
          return
        }
        probe.done = true
      } else {
        requestAnimationFrame(tick)
      }
    }
    requestAnimationFrame(tick)
    return true
  })()`)
  await page.evaluate(`(() => { window.__routeProbe.t0 = performance.now(); ${clickExpression}; return true })()`)
  const deadline = Date.now() + timeoutMs + 2_000
  while (Date.now() < deadline) {
    if (await page.evaluate<boolean>(`window.__routeProbe.done`)) break
    await sleep(20)
  }
  const result = await page.evaluate<{ firstFeedback: number | null; ready: number | null }>(`(() => ({
    firstFeedback: window.__routeProbe.firstFeedback === null ? null : Math.round(window.__routeProbe.firstFeedback),
    ready: window.__routeProbe.ready === null ? null : Math.round(window.__routeProbe.ready),
  }))()`)
  assert.notEqual(result.firstFeedback, null, `no visible feedback for ${clickExpression}`)
  assert.notEqual(result.ready, null, `no ready state for ${clickExpression}`)
  return { firstFeedback: result.firstFeedback as number, ready: result.ready as number }
}

async function noOverflow(page: PageContext): Promise<boolean> {
  return await page.evaluate<boolean>(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`)
}

async function openFocusList(page: PageContext, mobile: boolean): Promise<void> {
  if (mobile) {
    await page.evaluate(`(() => { document.getElementById('panel-toggle').click(); return true })()`)
    await page.waitFor(`document.body.classList.contains('panel-open')`)
  }
  await page.evaluate(`(() => { document.querySelector('[data-work-open="focus"]').click(); return true })()`)
  await page.waitFor(`Boolean(document.querySelector('li.focus-item[data-id="${FOCUS_ID}"]'))`)
}

function seedFocus(running: RunningServer, root: string, workspace: string): void {
  const db = running.ctx.memory.handle()
  assert.ok(db, "the memory database is open")
  createActorFocus(db, {
    id: FOCUS_ID,
    title: FOCUS_TITLE,
    goal: "验证跳转立即显示骨架",
    cwd: workspace,
    sessionDir: path.join(root, "focus", FOCUS_ID, "pi"),
    checks: [],
    deployRequired: false,
  })
  updateActorFocusState(db, FOCUS_ID, "active", { deliverable: "跳转骨架验证", evidence: ["mock evidence"] })
  for (let index = 1; index <= 5; index += 1) {
    const id = `foc-motion-row-${index}`
    createActorFocus(db, {
      id,
      title: `过渡动画列表行 ${index}`,
      goal: "验证列表行过渡",
      cwd: workspace,
      sessionDir: path.join(root, "focus", id, "pi"),
      checks: [],
      deployRequired: false,
    })
    updateActorFocusState(db, id, "active", { deliverable: "列表行过渡", evidence: ["mock evidence"] })
  }
}

interface Fixture {
  devtools: Devtools
  url: string
  close: () => Promise<void>
}

async function createScratch(): Promise<{ root: string; workspace: string; profile: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-route-loading-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-route-loading-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-route-loading-chrome-"))
  return { root, workspace, profile }
}

async function startFixture(): Promise<Fixture> {
  const scratch = await createScratch()
  const port = await freePort()
  const chrome = spawn(
    CHROME_PATH,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--accept-lang=zh-CN",
      `--user-data-dir=${scratch.profile}`,
      `--remote-debugging-port=${port}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  )
  let running: RunningServer | null = await startServer({
    root: scratch.root,
    agent: "route-loading-e2e",
    workspace: scratch.workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
  })
  seedFocus(running, scratch.root, scratch.workspace)
  const url = `http://127.0.0.1:${running.port}/`
  const roleReply = await fetch(url + "api/v1/roles", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: ROLE_NAME, description: "角色详情骨架验证" }),
  })
  assert.equal(roleReply.status, 201, "the role fixture is created")
  const devtools = await connect(await waitForSocket(port))
  devtools.on("Fetch.requestPaused", (params, sessionId) => {
    const request = params.request as { url?: string; method?: string } | undefined
    const requestUrl = String(request?.url ?? "")
    const requestMethod = String(request?.method ?? "")
    let delay = 0
    for (const rule of delays) {
      if (!requestUrl.includes(rule.pattern)) continue
      if (rule.method !== undefined && rule.method !== requestMethod) continue
      delay = Math.max(delay, rule.ms)
    }
    const requestId = String(params.requestId ?? "")
    const proceed = () => void devtools.send("Fetch.continueRequest", { requestId }, sessionId).catch(() => undefined)
    if (delay > 0) setTimeout(proceed, delay)
    else proceed()
  })
  const close = async (): Promise<void> => {
    devtools.close()
    chrome.kill("SIGTERM")
    await Promise.race([new Promise((resolve) => chrome.once("exit", () => resolve(true))), sleep(5_000)])
    if (chrome.exitCode === null) chrome.kill("SIGKILL")
    if (running !== null) await running.close()
    running = null
    await rmTree(scratch.root)
    await rmTree(scratch.workspace)
    await rmTree(scratch.profile)
  }
  return { devtools, url, close }
}

async function runFocusClickScenario(devtools: Devtools, url: string, viewport: Viewport, mobile: boolean): Promise<void> {
  resetDelays()
  const page = await openPage(devtools, url, viewport)
  try {
    await openFocusList(page, mobile)
    delays.push({ pattern: "focus-detail.js", ms: 400 })
    const time = await probeClick(
      page,
      `document.querySelector('li.focus-item[data-id="${FOCUS_ID}"]').click()`,
      `!document.getElementById('focus-detail').hidden && document.querySelector('#focus-detail .skeleton-line') !== null`,
      `!document.getElementById('focus-detail').hidden && document.getElementById('focus-detail-title').textContent.includes(${JSON.stringify(FOCUS_TITLE)}) && document.querySelector('#focus-detail .skeleton-line') === null`,
    )
    assert.equal(time.firstFeedback < 250, true, `focus detail skeleton shows in ${time.firstFeedback}ms`)
    assert.equal(time.ready >= time.firstFeedback, true, `detail resolves after feedback (${time.ready}ms)`)
    assert.equal(await page.evaluate<string>(`location.hash`), `#/focus/${FOCUS_ID}`)
    assert.equal(await page.evaluate<boolean>(`document.getElementById('focus-detail').getAttribute('aria-busy') === null`), true, "the loading mark leaves once the detail lands")
    assert.equal(await noOverflow(page), true, "the focus detail does not overflow horizontally")
    delays.length = 0
    await page.evaluate(`(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true })()`)
    await page.waitFor(`document.getElementById('focus-detail').hidden && !document.getElementById('focus-panel').classList.contains('is-hidden')`)
    const instant = await page.evaluate<{ detailHidden: boolean; skeletonLines: number; title: string }>(`(() => {
      document.querySelector('li.focus-item[data-id="${FOCUS_ID}"]').click()
      return {
        detailHidden: document.getElementById('focus-detail').hidden,
        skeletonLines: document.querySelectorAll('#focus-detail .skeleton-line').length,
        title: document.getElementById('focus-detail-title').textContent,
      }
    })()`)
    assert.equal(instant.detailHidden, false, "a warm module opens the detail in the same frame")
    assert.equal(instant.skeletonLines, 0, "a warm module never flashes the detail skeleton")
    assert.equal(instant.title.includes(FOCUS_TITLE), true)
  } finally {
    resetDelays()
    await page.close()
  }
}

async function runSettingsSaveScenario(devtools: Devtools, url: string): Promise<void> {
  const from = devtools.events.length
  resetDelays()
  const page = await openPage(devtools, url, DESKTOP_VIEWPORT)
  try {
    await page.evaluate(`(() => { document.querySelector('[data-work-open="settings"]').click(); return true })()`)
    await page.waitFor(`Boolean(document.querySelector('#settings-body .setting-row:not(.is-skeleton)'))`)
    await page.evaluate(`(() => {
      document.querySelector('.settings-advanced').click()
      const input = document.querySelector('.setting-row[data-key="focusMaxConcurrent"] .setting-input')
      input.value = '4'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await page.waitFor(`!document.querySelector('.setting-row[data-key="focusMaxConcurrent"] .btn-setting-save').hidden`)
    resetDelays()
    delays.push({ pattern: "/api/v1/settings", method: "PUT", ms: 350 })
    const busy = await page.evaluate<{ disabled: boolean; ariaBusy: string | null }>(`(() => {
      const button = document.querySelector('.setting-row[data-key="focusMaxConcurrent"] .btn-setting-save')
      button.click()
      return { disabled: button.disabled, ariaBusy: button.getAttribute('aria-busy') }
    })()`)
    assert.equal(busy.disabled, true, "the save button locks on the click frame")
    assert.equal(busy.ariaBusy, "true")
    await page.waitFor(`document.querySelector('.setting-row[data-key="focusMaxConcurrent"] .btn-setting-save').disabled === false`, 5_000)
    await page.waitFor(`document.querySelector('.setting-row[data-key="focusMaxConcurrent"] .btn-setting-save').hidden === true`, 5_000)
    assert.deepEqual(consoleErrors(devtools.events, from), [])
  } finally {
    resetDelays()
    await page.close()
  }
}

async function runDeepLinkScenario(devtools: Devtools, url: string): Promise<void> {
  const from = devtools.events.length
  resetDelays()
  delays.push({ pattern: "/api/v1/focus", ms: 1200 })
  const page = await openPage(devtools, url + "#/focus/" + FOCUS_ID, DESKTOP_VIEWPORT)
  try {
    const skeletonVisible = await page.evaluate<boolean>(
      `!document.getElementById('focus-detail').hidden && document.querySelector('#focus-detail .skeleton-line') !== null`,
    )
    assert.equal(skeletonVisible, true, "the deep link starts on a skeleton, not a blank column")
    assert.equal(await noOverflow(page), true)
    await page.waitFor(`!document.getElementById('focus-detail').hidden && document.getElementById('focus-detail-title').textContent.includes(${JSON.stringify(FOCUS_TITLE)}) && document.querySelector('#focus-detail .skeleton-line') === null`, 10_000)
    assert.equal(await page.evaluate<boolean>(`document.getElementById('focus-detail').getAttribute('aria-busy') === null`), true)
    assert.equal(await page.evaluate<string>(`location.hash`), `#/focus/${FOCUS_ID}`)
    assert.deepEqual(consoleErrors(devtools.events, from), [])
  } finally {
    resetDelays()
    await page.close()
  }
}

async function runSidebarPagesScenario(devtools: Devtools, url: string): Promise<void> {
  const from = devtools.events.length
  resetDelays()
  const page = await openPage(devtools, url, DESKTOP_VIEWPORT)
  try {
    const pages: Array<[string, string, string, string]> = [
      ["settings", "settings.js", `document.querySelectorAll('#settings-body .setting-row.is-skeleton').length > 0`, `document.querySelectorAll('#settings-body .setting-row:not(.is-skeleton)').length > 0 && document.getElementById('settings-body').getAttribute('aria-busy') !== 'true'`],
      ["roles", "roles.js", `document.querySelectorAll('#roles-list .role-card.is-skeleton').length > 0`, `document.getElementById('roles-panel').getAttribute('aria-busy') !== 'true' && (document.querySelectorAll('#roles-list .role-card:not(.is-skeleton)').length > 0 || !document.getElementById('roles-empty').hidden || !document.getElementById('roles-error').hidden)`],
      ["capabilities", "capabilities.js", `document.querySelectorAll('#capabilities-list .cap-card.is-skeleton').length > 0`, `document.getElementById('capabilities-panel').getAttribute('aria-busy') !== 'true' && (document.querySelectorAll('#capabilities-list .cap-card:not(.is-skeleton)').length > 0 || !document.getElementById('capabilities-empty').hidden || !document.getElementById('capabilities-error').hidden)`],
      ["memory", "memory-drawer.js", `document.getElementById('memory-panel').getAttribute('aria-busy') === 'true' && document.querySelectorAll('#memory-list .skeleton-line').length > 0`, `document.getElementById('memory-panel').getAttribute('aria-busy') !== 'true' && (document.querySelectorAll('#memory-list .memory-item:not(.memory-skeleton)').length > 0 || !document.getElementById('memory-empty').hidden)`],
      ["observe", "observe.js", `document.getElementById('observe-panel').getAttribute('aria-busy') === 'true' && document.querySelectorAll('#observe-panel .is-skeleton').length > 0`, `document.getElementById('observe-panel').getAttribute('aria-busy') !== 'true' && document.getElementById('observe-host-machine').dataset.state === 'ready' && document.querySelectorAll('#observe-panel .is-skeleton').length === 0`],
    ]
    for (const [name, moduleName, feedbackExpression, readyExpression] of pages) {
      resetDelays()
      delays.push({ pattern: moduleName, ms: 350 })
      const time = await probeClick(
        page,
        `document.querySelector('[data-work-open="${name}"]').click()`,
        feedbackExpression,
        readyExpression,
      )
      assert.equal(time.firstFeedback < 250, true, `${name} feedback shows in ${time.firstFeedback}ms`)
      assert.equal(time.ready >= time.firstFeedback, true, `${name} resolves after feedback (${time.ready}ms)`)
      assert.equal(await noOverflow(page), true, `${name} stays inside the viewport`)
    }
    resetDelays()
    delays.push({ pattern: "/api/v1/roles/options", ms: 350 })
    await page.evaluate(`(() => { document.querySelector('[data-work-open="roles"]').click(); return true })()`)
    await page.waitFor(`Boolean(document.querySelector('.role-card'))`)
    const roleTime = await probeClick(
      page,
      `document.querySelector('.role-card').click()`,
      `!document.getElementById('roles-detail').hidden && document.querySelector('#roles-detail .role-form-skeleton') !== null`,
      `!document.getElementById('roles-detail').hidden && document.querySelector('#roles-detail .role-form:not(.role-form-skeleton) .roles-input') !== null`,
    )
    assert.equal(roleTime.firstFeedback < 250, true, `role detail skeleton shows in ${roleTime.firstFeedback}ms`)
    assert.equal(roleTime.ready >= roleTime.firstFeedback, true, `role detail resolves after feedback (${roleTime.ready}ms)`)
    assert.deepEqual(consoleErrors(devtools.events, from), [])
  } finally {
    resetDelays()
    await page.close()
  }
}


async function readSingleMotion(page: PageContext, selector: string, action: string, match: string, extra: string): Promise<any> {
  return await page.evaluate<any>(`new Promise((resolve) => {
    const el = document.querySelector(${JSON.stringify(selector)})
    const start = performance.now()
    ${action}
    const tick = () => {
      if (el) {
        for (const anim of el.getAnimations()) {
          const frames = anim.effect ? anim.effect.getKeyframes().map((k) => ({ opacity: k.opacity, transform: k.transform, filter: k.filter })) : []
          if (${match}) return resolve({ frames, timing: anim.effect.getTiming(), extra: (${extra}) })
        }
      }
      if (performance.now() - start > 2500) return resolve(null)
      requestAnimationFrame(tick)
    }
    tick()
  })`)
}

function checkDetailMotion(motion: any): void {
  assert.ok(motion, "warm detail opens with the content enter motion")
  assert.equal(Number(motion.frames[0].opacity) <= 0.15, true, `detail first frame opacity is ${motion.frames[0].opacity}`)
  assert.equal(String(motion.frames[0].transform).replace(/\s+/gu, " "), "translate(8px, 0px)")
  assert.equal(motion.frames[0].filter, "blur(3px)")
  assert.equal(Number(motion.frames[1].opacity), 1)
  assert.equal(motion.frames[1].transform, "none")
  assert.equal(motion.frames[1].filter, "blur(0px)")
  assert.equal(motion.timing.duration, 220)
  assert.equal(motion.timing.fill, "backwards")
  assert.match(String(motion.timing.easing), /^cubic-bezier\(/u)
  assert.equal(motion.extra.listHidden, true, "the old list disappears immediately so nothing ghosts")
  assert.equal(motion.extra.detailHidden, false)
}

function checkBackMotion(motion: any, mobile: boolean): void {
  assert.ok(motion, "back to the list enters with the return motion")
  assert.equal(String(motion.frames[0].transform).replace(/\s+/gu, " "), "translate(-8px, 0px)")
  assert.equal(motion.frames[0].filter, "blur(3px)")
  assert.equal(Number(motion.frames[0].opacity) <= 0.15, true)
  assert.equal(motion.frames[1].transform, "none")
  assert.equal(motion.frames[1].filter, "blur(0px)")
  assert.equal(motion.timing.duration, 220)
  assert.equal(motion.extra.detailHidden, true, "the old detail disappears immediately")
  assert.equal(motion.extra.listHidden, false)
  assert.equal(motion.extra.workHidden, false)
  assert.equal(motion.extra.panelOpen, mobile, "phone back stays inside the open sheet")
}

function checkPageMotion(motion: any): void {
  assert.ok(motion, "work page switch enters with the page motion")
  assert.equal(String(motion.frames[0].transform).replace(/\s+/gu, " "), "translate(0px, 6px)")
  assert.equal(motion.frames[0].filter, "blur(3px)")
  assert.equal(motion.timing.duration, 220)
  assert.equal(motion.extra.focusHidden, true)
  assert.equal(motion.extra.settingsHidden, false)
}

async function readFilterExit(page: PageContext): Promise<any> {
  return await page.evaluate<any>(`new Promise((resolve) => {
    const input = document.getElementById('focus-search-input')
    const start = performance.now()
    input.focus()
    input.value = '跳转'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    const tick = () => {
      const row = document.querySelector('li.focus-item[data-exiting="1"]')
      if (row) {
        for (const anim of row.getAnimations()) {
          const frames = anim.effect ? anim.effect.getKeyframes().map((k) => ({ opacity: k.opacity, transform: k.transform, filter: k.filter })) : []
          if (frames.length > 1 && Number(frames[0].opacity) === 1 && Number(frames[1].opacity) === 0) {
            return resolve({ frames, timing: anim.effect.getTiming(), count: document.querySelectorAll('li.focus-item[data-id]').length })
          }
        }
      }
      if (performance.now() - start > 3000) return resolve(null)
      requestAnimationFrame(tick)
    }
    tick()
  })`)
}

async function readFilterEnter(page: PageContext): Promise<any> {
  return await page.evaluate<any>(`new Promise((resolve) => {
    const input = document.getElementById('focus-search-input')
    const start = performance.now()
    input.value = ''
    input.dispatchEvent(new Event('input', { bubbles: true }))
    const tick = () => {
      const rows = Array.from(document.querySelectorAll('li.focus-item[data-id]'))
      const anims = []
      for (const row of rows) {
        for (const anim of row.getAnimations()) {
          const frames = anim.effect ? anim.effect.getKeyframes().map((k) => ({ opacity: k.opacity, transform: k.transform, filter: k.filter })) : []
          if (frames.length > 1 && Number(frames[0].opacity) === 0 && Number(frames[1].opacity) === 1) {
            anims.push({ frames, timing: anim.effect.getTiming() })
          }
        }
      }
      if (anims.length >= 4) return resolve({ anims, count: rows.length })
      if (performance.now() - start > 3000) return resolve(null)
      requestAnimationFrame(tick)
    }
    tick()
  })`)
}

function checkFilterExit(exit: any): void {
  assert.ok(exit, "filtered-out rows play their exit motion before removal")
  assert.equal(exit.frames[0].filter, "blur(0px)")
  assert.equal(exit.frames[1].filter, "blur(2px)")
  assert.equal(String(exit.frames[1].transform).replace(/\s+/gu, " "), "translateY(-4px)")
  assert.equal(exit.timing.duration, 120)
  assert.equal(exit.timing.fill, "forwards")
  assert.equal(exit.count > 1, true, "the exiting rows stay in flow during the fade")
}

function checkFilterEnter(enter: any): void {
  assert.ok(enter, "rows returning after the filter clear enter with the row motion")
  assert.equal(enter.count, 6)
  assert.equal(enter.anims[0].timing.duration, 220)
  assert.equal(Number(enter.anims[0].frames[0].opacity), 0)
  assert.equal(String(enter.anims[0].frames[0].transform).replace(/\s+/gu, " "), "translateY(4px) scale(0.985)")
  assert.equal(enter.anims[0].frames[0].filter, "blur(2px)")
  assert.equal(Number(enter.anims[0].frames[1].opacity), 1)
  assert.equal(enter.anims[0].frames[1].transform, "none")
  assert.equal(enter.anims[0].frames[1].filter, "blur(0px)")
  const delays = enter.anims.map((entry: { timing: { delay: number } }) => Number(entry.timing.delay))
  for (const want of [0, 40, 80, 120]) assert.equal(delays.includes(want), true, `stagger delays include ${want}ms (${delays.join(",")})`)
  assert.equal(delays.every((delay: number) => [0, 40, 80, 120].includes(delay)), true)
}

async function runPageSwitchMotion(page: PageContext): Promise<void> {
  await page.evaluate(`(() => { document.querySelector('[data-work-open="settings"]').click(); return true })()`)
  await page.waitFor(`document.querySelectorAll('#settings-body .setting-row').length > 0`)
  await page.evaluate(`(() => { document.querySelector('[data-work-open="focus"]').click(); return true })()`)
  await page.waitFor(`!document.getElementById('focus-panel').hidden && document.querySelectorAll('li.focus-item[data-id]').length > 1`)
  await sleep(320)
  const motion = await readSingleMotion(
    page,
    '[data-work-page="settings"]',
    `document.querySelector('[data-work-open="settings"]').click()`,
    `frames.length > 1 && Number(frames[0].opacity) === 0.12`,
    `({ focusHidden: document.querySelector('[data-work-page="focus"]').hidden, settingsHidden: document.querySelector('[data-work-page="settings"]').hidden })`,
  )
  checkPageMotion(motion)
  await sleep(300)
  await page.evaluate(`(() => { document.querySelector('[data-work-open="focus"]').click(); return true })()`)
  await page.waitFor(`!document.getElementById('focus-panel').hidden && document.querySelectorAll('li.focus-item[data-id]').length > 1`)
  await sleep(320)
}

async function runMotionScenario(devtools: Devtools, url: string, viewport: Viewport, mobile: boolean): Promise<void> {
  const from = devtools.events.length
  resetDelays()
  const page = await openPage(devtools, url, viewport)
  try {
    await openFocusList(page, mobile)
    await page.evaluate(`(() => { document.querySelector('li.focus-item[data-id="${FOCUS_ID}"]').click(); return true })()`)
    await page.waitFor(`!document.getElementById('focus-detail').hidden && document.getElementById('focus-detail-title').textContent.includes(${JSON.stringify(FOCUS_TITLE)})`)
    await sleep(280)
    await page.evaluate(`(() => { document.getElementById('work-back').click(); return true })()`)
    await page.waitFor(`document.getElementById('focus-detail').hidden && !document.getElementById('focus-panel').hidden`)
    await sleep(320)
    const detail = await readSingleMotion(
      page,
      "#focus-detail",
      `document.querySelector('li.focus-item[data-id="${FOCUS_ID}"]').click()`,
      `frames.length > 1 && Number(frames[0].opacity) === 0.12`,
      `({ listHidden: document.getElementById('focus-panel').hidden, detailHidden: document.getElementById('focus-detail').hidden })`,
    )
    checkDetailMotion(detail)
    await sleep(300)
    const back = await readSingleMotion(
      page,
      "#focus-panel",
      `document.getElementById('work-back').click()`,
      `frames.length > 1 && Number(frames[0].opacity) === 0.12`,
      `({ detailHidden: document.getElementById('focus-detail').hidden, listHidden: document.getElementById('focus-panel').hidden, workHidden: document.getElementById('work').hidden, panelOpen: document.body.classList.contains('panel-open') })`,
    )
    checkBackMotion(back, mobile)
    await sleep(300)
    if (!mobile) await runPageSwitchMotion(page)
    checkFilterExit(await readFilterExit(page))
    await page.waitFor(`document.querySelectorAll('li.focus-item[data-id]').length === 1`, 3_000)
    assert.equal(await noOverflow(page), true)
    checkFilterEnter(await readFilterEnter(page))
    assert.equal(await noOverflow(page), true)
    assert.deepEqual(consoleErrors(devtools.events, from), [])
  } finally {
    resetDelays()
    await page.close()
  }
}

test("route transitions show immediate loading feedback across focus, deep links, drawer pages and role detail", { timeout: 180_000 }, async (t) => {
  const fixture = await startFixture()
  try {
    await t.test("desktop focus row shows the detail skeleton immediately while the lazy module is delayed", async () => {
      const from = fixture.devtools.events.length
      await runFocusClickScenario(fixture.devtools, fixture.url, DESKTOP_VIEWPORT, false)
      assert.deepEqual(consoleErrors(fixture.devtools.events, from), [])
    })

    await t.test("phone focus row shows the detail skeleton immediately while the lazy module is delayed", async () => {
      const from = fixture.devtools.events.length
      await runFocusClickScenario(fixture.devtools, fixture.url, MOBILE_VIEWPORT, true)
      assert.deepEqual(consoleErrors(fixture.devtools.events, from), [])
    })

    await t.test("a cold focus deep link paints a skeleton before the delayed focus list responds", async () => {
      await runDeepLinkScenario(fixture.devtools, fixture.url)
    })

    await t.test("desktop focus list, detail and work pages move with the approved enter and back motion", async () => {
      await runMotionScenario(fixture.devtools, fixture.url, DESKTOP_VIEWPORT, false)
    })

    await t.test("phone focus list, detail and row filter motion stay inside the open sheet", async () => {
      await runMotionScenario(fixture.devtools, fixture.url, MOBILE_VIEWPORT, true)
    })

    await t.test("every sidebar page shows immediate feedback when its lazy module is delayed", async () => {
      await runSidebarPagesScenario(fixture.devtools, fixture.url)
    })

    await t.test("saving a setting locks the button on the click frame while the request is in flight", async () => {
      await runSettingsSaveScenario(fixture.devtools, fixture.url)
    })
  } finally {
    resetDelays()
    await fixture.close()
  }
})

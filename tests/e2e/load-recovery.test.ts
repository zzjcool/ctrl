import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { openSession, makeUserMessage, makeAssistantMessage } from "../../src/engine/log.ts"
import { rmTree } from "../support/scratch.ts"
import {
  closeChrome,
  connect,
  consoleErrors,
  freePort,
  sleep,
  spawnChrome,
  waitForSocket,
  type Devtools,
  type Viewport,
} from "../support/cdp-page.ts"

const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const SHOTS = "/tmp/load-state-shots"
const EXPECTED_ROWS = 4

interface Config {
  label: string
  viewport: Viewport
  scheme: "light" | "dark"
  dpr: number
}

const CONFIGS: Config[] = [
  { label: "1280-light", viewport: DESKTOP, scheme: "light", dpr: 1 },
  { label: "1280-dark", viewport: DESKTOP, scheme: "dark", dpr: 1 },
  { label: "390-light", viewport: MOBILE, scheme: "light", dpr: 3 },
  { label: "390-dark", viewport: MOBILE, scheme: "dark", dpr: 3 },
]

type Action =
  | { type: "continue" }
  | { type: "fail"; reason?: string }
  | { type: "fulfill"; status: number; body?: unknown }
  | { type: "hold" }

interface RequestInfo {
  url: string
  path: string
  method: string
}

interface HeldRequest {
  requestId: string
  sessionId: string
  info: RequestInfo
}

interface PageContext {
  devtools: Devtools
  sessionId: string
  targetId: string
  evaluate: <T>(expression: string) => Promise<T>
  waitFor: (expression: string, timeoutMs?: number) => Promise<void>
  screenshot: (file: string) => Promise<void>
  close: () => Promise<void>
}

interface NetworkGate {
  onAgent: (handler: (info: RequestInfo) => Action) => void
  onEvents: (handler: (info: RequestInfo) => Action) => void
  onAuth: (handler: (info: RequestInfo) => Action) => void
  waitHeld: (timeoutMs?: number) => Promise<HeldRequest>
  release: (action: Action) => Promise<void>
  agentRequests: () => number
}

interface Fixture {
  running: RunningServer
  devtools: Devtools
  url: string
  close: () => Promise<void>
}

async function startFixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-load-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-load-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-load-chrome-"))
  const running = await startServer({ root, agent: "load-recovery-e2e", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false } })
  const session = openSession("main", { home: running.ctx.agentHome })
  for (let index = 1; index <= 2; index += 1) {
    session.append(makeUserMessage(`加载恢复测试消息 ${index}：这段历史必须保留。`, undefined, "history"))
    session.append(makeAssistantMessage({ text: `加载恢复测试回复 ${index}：恢复后不重复、不清空。` }))
  }
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools = await connect(await waitForSocket(port))
  const close = async (): Promise<void> => {
    devtools.close()
    await closeChrome(chrome)
    await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
  return { running, devtools, url: running.url, close }
}

interface GateCore {
  devtools: Devtools
  sessionId: string
  agentHandler: (info: RequestInfo) => Action
  eventsHandler: (info: RequestInfo) => Action
  authHandler: (info: RequestInfo) => Action
  agentCount: number
  held: HeldRequest[]
  waiters: Array<(request: HeldRequest) => void>
}

function gateSend(core: GateCore, method: string, params: Record<string, unknown>): Promise<unknown> {
  return core.devtools.send(method, params, core.sessionId).catch(() => undefined)
}

function gateFulfill(core: GateCore, requestId: string, status: number, body?: unknown): void {
  const payload = body === undefined ? "" : JSON.stringify(body)
  const headers = [{ name: "content-type", value: "application/json" }]
  if (payload === "") void gateSend(core, "Fetch.fulfillRequest", { requestId, responseCode: status, responseHeaders: headers })
  else void gateSend(core, "Fetch.fulfillRequest", { requestId, responseCode: status, responseHeaders: headers, body: Buffer.from(payload).toString("base64") })
}

function gateApply(core: GateCore, requestId: string, action: Action, info?: RequestInfo): void {
  if (action.type === "continue") void gateSend(core, "Fetch.continueRequest", { requestId })
  else if (action.type === "fail") void gateSend(core, "Fetch.failRequest", { requestId, errorReason: action.reason ?? "ConnectionReset" })
  else if (action.type === "fulfill") gateFulfill(core, requestId, action.status, action.body)
  else if (action.type === "hold") {
    const item: HeldRequest = { requestId, sessionId: core.sessionId, info: info ?? { url: "", path: "", method: "" } }
    core.held.push(item)
    const waiter = core.waiters.shift()
    if (waiter) waiter(item)
  }
}

function gatePaused(core: GateCore, params: Record<string, unknown>): void {
  const requestId = String(params.requestId ?? "")
  const request = params.request as { url?: string; method?: string } | undefined
  const url = String(request?.url ?? "")
  const method = String(request?.method ?? "")
  let pathname = ""
  try {
    pathname = new URL(url).pathname
  } catch {}
  const info: RequestInfo = { url, path: pathname, method }
  if (pathname === "/api/v1/agent") {
    core.agentCount += 1
    gateApply(core, requestId, core.agentHandler(info), info)
    return
  }
  if (pathname === "/api/v1/agent/events") {
    gateApply(core, requestId, core.eventsHandler(info), info)
    return
  }
  if (pathname === "/api/v1/auth/status") {
    gateApply(core, requestId, core.authHandler(info), info)
    return
  }
  gateApply(core, requestId, { type: "continue" }, info)
}

async function attachGate(devtools: Devtools, sessionId: string): Promise<NetworkGate> {
  const core: GateCore = {
    devtools,
    sessionId,
    agentHandler: () => ({ type: "continue" }),
    eventsHandler: () => ({ type: "continue" }),
    authHandler: () => ({ type: "continue" }),
    agentCount: 0,
    held: [],
    waiters: [],
  }
  devtools.on("Fetch.requestPaused", (params, eventSession) => {
    if (eventSession === sessionId) gatePaused(core, params)
  })
  await gateSend(core, "Fetch.enable", { patterns: [{ urlPattern: "*/api/v1/agent" }, { urlPattern: "*/api/v1/agent/events*" }, { urlPattern: "*/api/v1/auth/status" }] })
  return {
    onAgent: (handler) => {
      core.agentHandler = handler
    },
    onEvents: (handler) => {
      core.eventsHandler = handler
    },
    onAuth: (handler) => {
      core.authHandler = handler
    },
    waitHeld: (timeoutMs = 8000) => {
      const existing = core.held[0]
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no held request arrived")), timeoutMs)
        core.waiters.push((request) => {
          clearTimeout(timer)
          resolve(request)
        })
      })
    },
    release: async (action) => {
      const item = core.held.shift()
      if (!item) return
      if (action.type === "fulfill") await gateSend(core, "Fetch.fulfillRequest", {
        requestId: item.requestId,
        responseCode: action.status,
        responseHeaders: [{ name: "content-type", value: "application/json" }],
        ...(action.body === undefined ? {} : { body: Buffer.from(JSON.stringify(action.body)).toString("base64") }),
      })
      else if (action.type === "continue") await gateSend(core, "Fetch.continueRequest", { requestId: item.requestId })
      else await gateSend(core, "Fetch.failRequest", { requestId: item.requestId, errorReason: "ConnectionReset" })
    },
    agentRequests: () => core.agentCount,
  }
}

async function openPage(devtools: Devtools, url: string, config: Config, prepare?: (page: PageContext) => Promise<void>): Promise<PageContext> {
  const created = await devtools.send("Target.createTarget", { url: "about:blank" })
  const targetId = String(created.targetId ?? "")
  const attached = await devtools.send("Target.attachToTarget", { targetId, flatten: true })
  const sessionId = String(attached.sessionId ?? "")
  await devtools.send("Runtime.enable", {}, sessionId)
  await devtools.send("Page.enable", {}, sessionId)
  await devtools.send("Log.enable", {}, sessionId)
  await devtools.send("Network.enable", {}, sessionId)
  await devtools.send("Emulation.setDeviceMetricsOverride", { width: config.viewport.width, height: config.viewport.height, deviceScaleFactor: config.dpr, mobile: config.viewport.mobile }, sessionId)
  if (config.viewport.mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId)
  const features = [{ name: "prefers-color-scheme", value: config.scheme }, { name: "hover", value: config.viewport.mobile ? "none" : "hover" }, { name: "pointer", value: config.viewport.mobile ? "coarse" : "fine" }]
  await devtools.send("Emulation.setEmulatedMedia", { media: "", features }, sessionId)
  const evaluate = async <T>(expression: string): Promise<T> => {
    const reply = await devtools.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)
    if (reply.exceptionDetails !== undefined) throw new Error(`page evaluation failed: ${expression}`)
    return (reply.result as { value?: T } | undefined)?.value as T
  }
  const waitFor = async (expression: string, timeoutMs = 15_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        if (await evaluate<boolean>(`Boolean(${expression})`)) return
      } catch {}
      await sleep(40)
    }
    throw new Error(`page never satisfied ${expression}`)
  }
  const screenshot = async (file: string): Promise<void> => {
    const reply = await devtools.send("Page.captureScreenshot", { format: "png" }, sessionId)
    const data = String(reply.data ?? "")
    assert.ok(data.length > 1000, "screenshot renders")
    await mkdir(path.dirname(file), { recursive: true })
    await (await import("node:fs/promises")).writeFile(file, Buffer.from(data, "base64"))
  }
  const page: PageContext = { devtools, sessionId, targetId, evaluate, waitFor, screenshot, close: async () => {
    await devtools.send("Target.closeTarget", { targetId }).catch(() => undefined)
  } }
  if (prepare) await prepare(page)
  await devtools.send("Page.navigate", { url }, sessionId)
  return page
}

async function configureFastDelays(page: PageContext): Promise<void> {
  await page.evaluate(`(async () => { const mod = await import("/boot-skeleton.js"); return mod.configureRetryDelays([80, 120, 160, 200]) })()`)
}

async function setOnline(page: PageContext, online: boolean): Promise<void> {
  await page.devtools.send("Network.emulateNetworkConditions", {
    offline: !online,
    latency: 0,
    downloadThroughput: online ? -1 : 0,
    uploadThroughput: online ? -1 : 0,
  }, page.sessionId)
  await page.evaluate(`(() => { window.dispatchEvent(new Event(${JSON.stringify(online ? "online" : "offline")})); return true })()`)
}

async function pageFacts(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate(`(() => {
    const q = (id) => document.getElementById(id)
    const box = q("load-state")
    const timeline = q("timeline")
    const composer = q("composer")
    const rows = q("rows")
    const rect = (node) => { if (!node) return null; const r = node.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height } }
    const seqs = Array.from(document.querySelectorAll("#rows .row[data-seq]")).map((node) => node.getAttribute("data-seq"))
    const skeleton = document.querySelector(".boot-skeleton")
    const cs = skeleton ? getComputedStyle(skeleton) : null
    const details = q("load-state-detail")
    return {
      text: document.body.innerText || "",
      loadHidden: box ? box.hidden : true,
      loadPhase: box ? box.dataset.phase || "" : "",
      loadLayout: box ? box.dataset.layout || "" : "",
      loadText: q("load-state-text") ? q("load-state-text").textContent : "",
      loadRole: box ? box.getAttribute("role") : null,
      loadLive: box ? box.getAttribute("aria-live") : null,
      retryHidden: q("load-state-retry") ? q("load-state-retry").hidden : true,
      retryText: q("load-state-retry") ? q("load-state-retry").textContent : "",
      detailHidden: details ? details.hidden : true,
      detailOpen: details ? details.open : false,
      detailText: q("load-state-detail-text") ? q("load-state-detail-text").textContent : "",
      barConn: q("bar-conn") ? q("bar-conn").textContent : "",
      dataConn: document.body.getAttribute("data-conn"),
      dataLoad: document.body.getAttribute("data-load"),
      timelineBooting: timeline ? timeline.classList.contains("is-booting") : false,
      skeletonVisible: cs ? cs.visibility === "visible" && cs.display !== "none" : false,
      rows: rows ? rows.children.length : -1,
      seqs,
      uniqueSeqs: new Set(seqs).size,
      rowsText: rows ? rows.textContent : "",
      rowsHtmlBytes: rows ? rows.innerHTML.length : -1,
      timelineScrollTop: timeline ? timeline.scrollTop : -1,
      timelineScrollHeight: timeline ? timeline.scrollHeight : -1,
      timelineClientHeight: timeline ? timeline.clientHeight : -1,
      timelineRect: rect(timeline),
      loadRect: rect(box),
      stageRect: rect(document.querySelector(".stage")),
      stageCols: document.querySelector(".stage") ? getComputedStyle(document.querySelector(".stage")).gridTemplateColumns : "",
      boxJustify: box ? getComputedStyle(box).justifySelf : "",
      boxPosition: box ? getComputedStyle(box).position : "",
      boxParent: box && box.parentElement ? box.parentElement.className : "",
      composerRect: rect(composer),
      composerHidden: composer ? composer.hidden : true,
      inputDisabled: q("input") ? q("input").disabled : true,
      authHidden: q("auth-drawer") ? q("auth-drawer").hidden : true,
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      rowCount: document.querySelectorAll("#rows .row[data-seq]").length,
      viewport: { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio },
    }
  })()`)
}

async function waitLoaded(page: PageContext): Promise<void> {
  await page.waitFor(`document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length === ${EXPECTED_ROWS} && document.getElementById('load-state').hidden === true`, 20_000)
}

async function shot(page: PageContext, name: string): Promise<void> {
  await page.screenshot(path.join(SHOTS, `${name}.png`))
}

async function dropEventStreams(running: RunningServer): Promise<void> {
  const hub = running.ctx.streams as unknown as { connections?: Set<{ response?: { ended?: boolean; end?: () => void } }> }
  for (const connection of hub.connections ?? []) {
    if (connection.response?.ended === true) continue
    connection.response?.end?.()
  }
}

async function waitForStream(running: RunningServer, expected = 1): Promise<void> {
  const deadline = Date.now() + 15_000
  while ((running.ctx.streams?.stats()?.active ?? 0) < expected) {
    if (Date.now() > deadline) throw new Error("stream never opened")
    await sleep(40)
  }
}

function assertNoRawError(facts: Record<string, any>, label: string): void {
  assert.doesNotMatch(String(facts.loadText), /会话还没读出来|ctrl 没有回应|会话加载失败|HTTP 503|HTTP 401/, `${label}: friendly state text carries no raw error`)
  assert.equal(String(facts.text).includes("会话还没读出来"), false, `${label}: body carries no raw unreachable line`)
  assert.equal(String(facts.text).includes("ctrl 没有回应"), false, `${label}: body carries no raw timeout line`)
}


function assertPreserved(facts: Record<string, any>, expected: Record<string, any>, label: string): void {
  assert.equal(facts.rowCount, EXPECTED_ROWS, `${label}: all rows stay`)
  assert.equal(facts.uniqueSeqs, EXPECTED_ROWS, `${label}: no duplicate rows`)
  assert.match(String(facts.rowsText), /加载恢复测试消息 1/, `${label}: history stays readable`)
  assert.match(String(facts.rowsText), /加载恢复测试回复 2/, `${label}: last reply stays readable`)
  if (expected.seqs !== undefined) assert.deepEqual(facts.seqs, expected.seqs, `${label}: same event sequence`)
  if (expected.rowsHtmlBytes !== undefined) assert.equal(facts.rowsHtmlBytes, expected.rowsHtmlBytes, `${label}: rows DOM stayed untouched`)
  if (expected.timelineScrollTop !== undefined) assert.equal(facts.timelineScrollTop, expected.timelineScrollTop, `${label}: scroll position stays anchored`)
}

function appErrors(events: Parameters<typeof consoleErrors>[0], from: number): string[] {
  return consoleErrors(events, from).filter((line) => !/^log: Failed to load resource:/.test(line))
}

async function runHangAndTransientRetry(config: Config, fixture: Fixture): Promise<void> {
  const from = fixture.devtools.events.length
  let gate!: NetworkGate
  let calls = 0
  const page = await openPage(fixture.devtools, fixture.url, config, async (p) => {
    gate = await attachGate(fixture.devtools, p.sessionId)
    gate.onAgent(() => {
      calls += 1
      if (calls <= 2) return { type: "hold" }
      return { type: "continue" }
    })
  })
  try {
    const first = await gate.waitHeld()
    await page.waitFor(`Boolean(document.getElementById('load-state'))`, 8000)
    await configureFastDelays(page)
    await page.waitFor(`document.getElementById('load-state-text').textContent === '正在连接会话，请稍候…' && !document.getElementById('load-state').hidden`, 6000)
    const slow = await pageFacts(page)
    assert.equal(slow.loadLayout, "banner")
    assert.equal(slow.timelineBooting, true)
    assert.equal(slow.skeletonVisible, true, "the skeleton stays on screen while the first request hangs")
    assert.equal(slow.barConn, "连接中")
    assert.equal(slow.rows, 0)
    assertNoRawError(slow, `${config.label} slow`)
    assert.equal(slow.overflow, false)
    await shot(page, `after-hang-slow-${config.label}`)
    await gate.release({ type: "fulfill", status: 503, body: { error: "unavailable" } })
    const second = await gate.waitHeld(4000)
    assert.ok(second.requestId.length > 0, "the retry issued a second attempt")
    await page.waitFor(`document.getElementById('load-state').dataset.phase === 'retrying' && !document.getElementById('load-state').hidden`, 4000)
    const retrying = await pageFacts(page)
    assert.equal(retrying.loadText, "正在重新连接…")
    assert.equal(retrying.loadLayout, "banner")
    assert.equal(retrying.loadRole, "status")
    assert.equal(retrying.retryText, "立即重试")
    assert.equal(retrying.detailHidden, true)
    assert.equal(retrying.barConn, "重连中")
    assert.equal(retrying.dataConn, "polling")
    assert.equal(retrying.skeletonVisible, true)
    assert.equal(retrying.timelineBooting, true)
    assertNoRawError(retrying, `${config.label} retrying`)
    await shot(page, `after-retrying-${config.label}`)
    await gate.release({ type: "fulfill", status: 503, body: { error: "unavailable" } })
    await waitLoaded(page)
    const recovered = await pageFacts(page)
    assertPreserved(recovered, {}, `${config.label} recovered`)
    assert.equal(recovered.loadHidden, true)
    assert.equal(recovered.timelineBooting, false)
    assert.equal(recovered.skeletonVisible, false)
    assert.equal(recovered.dataLoad, null)
    assert.ok(!["重连中", "已断开", "已离线"].includes(recovered.barConn), `recovered connection label is ${recovered.barConn}`)
    assert.equal(recovered.composerHidden, false)
    assert.ok(recovered.composerRect.top < recovered.viewport.h, "composer stays on screen")
    assert.equal(recovered.overflow, false)
    assert.deepEqual(appErrors(fixture.devtools.events, from), [])
    await shot(page, `after-recovered-${config.label}`)
    assert.ok(first.requestId.length > 0)
  } finally {
    await page.close()
  }
}

test("a hanging first load becomes a friendly wait and transient retries recover without raw errors", { timeout: 90_000 }, async () => {
  const fixture = await startFixture()
  try {
    for (const config of CONFIGS) await runHangAndTransientRetry(config, fixture)
  } finally {
    await fixture.close()
  }
})

async function runExhaustedRetry(config: Config, fixture: Fixture): Promise<void> {
  const from = fixture.devtools.events.length
  let gate!: NetworkGate
  let calls = 0
  const page = await openPage(fixture.devtools, fixture.url, config, async (p) => {
    gate = await attachGate(fixture.devtools, p.sessionId)
    gate.onAgent(() => {
      calls += 1
      if (calls === 1) return { type: "hold" }
      return { type: "fulfill", status: 503, body: { error: "unavailable" } }
    })
  })
  try {
    const first = await gate.waitHeld()
    assert.ok(first.requestId.length > 0)
    await configureFastDelays(page)
    await page.waitFor(`Boolean(document.getElementById('load-state'))`, 5000)
    await gate.release({ type: "fulfill", status: 503, body: { error: "unavailable" } })
    await page.waitFor(`document.getElementById('load-state').dataset.phase === 'failed' && !document.getElementById('load-state').hidden`, 8000)
    const failed = await pageFacts(page)
    assert.equal(failed.loadText, "暂时无法连接到 ctrl，请稍后重试。")
    assert.equal(failed.loadLayout, "card")
    assert.equal(failed.loadPhase, "failed")
    assert.equal(failed.loadRole, "alert")
    assert.equal(failed.retryHidden, false)
    assert.equal(failed.retryText, "重试")
    assert.equal(failed.detailHidden, false)
    assert.equal(failed.detailOpen, false)
    assert.match(failed.detailText, /HTTP 503/)
    assert.match(failed.detailText, /已自动重试 4 次/)
    assert.equal(failed.skeletonVisible, false, "a persistent failure drops the skeleton")
    assert.equal(failed.dataLoad, "failed")
    assertNoRawError(failed, `${config.label} failed`)
    assert.equal(failed.text.includes("HTTP 503"), false, "the raw HTTP code stays folded until details is opened")
    await shot(page, `after-failed-${config.label}`)
    await page.evaluate(`(() => { document.querySelector('#load-state-detail summary').click(); return true })()`)
    await page.waitFor(`document.getElementById('load-state-detail').open === true`, 2000)
    assert.equal((await pageFacts(page)).detailOpen, true, "the details disclosure expands")
    gate.onAgent(() => ({ type: "continue" }))
    await page.evaluate(`(() => { const button = document.getElementById('load-state-retry'); button.focus(); return document.activeElement === button })()`)
    await page.devtools.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, page.sessionId)
    await page.devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, page.sessionId)
    await waitLoaded(page)
    const recovered = await pageFacts(page)
    assertPreserved(recovered, {}, `${config.label} recovered`)
    assert.equal(recovered.loadHidden, true)
    assert.equal(recovered.skeletonVisible, false)
    assert.equal(recovered.timelineBooting, false)
    assert.equal(recovered.overflow, false)
    assert.deepEqual(appErrors(fixture.devtools.events, from), [])
    await shot(page, `after-exhausted-recovered-${config.label}`)
  } finally {
    await page.close()
  }
}

test("exhausted retries show a friendly card with folded details and keyboard retry recovers", { timeout: 80_000 }, async () => {
  const fixture = await startFixture()
  try {
    for (const config of CONFIGS) await runExhaustedRetry(config, fixture)
  } finally {
    await fixture.close()
  }
})

async function runContentProtection(config: Config, fixture: Fixture): Promise<void> {
  const from = fixture.devtools.events.length
  let gate!: NetworkGate
  let failSince = false
  const page = await openPage(fixture.devtools, fixture.url, config, async (p) => {
    gate = await attachGate(fixture.devtools, p.sessionId)
    gate.onEvents((info) => {
      if (failSince && info.url.includes("since=")) return { type: "fulfill", status: 503, body: { error: "down" } }
      return { type: "continue" }
    })
  })
  try {
    await waitLoaded(page)
    const initial = await pageFacts(page)
    assertPreserved(initial, {}, `${config.label} initial`)
    await page.evaluate(`(async () => { const mod = await import("/boot-skeleton.js"); return mod.configureRetryDelays([700, 1400, 2800, 5600]) })()`)
    failSince = true
    await page.evaluate(`(() => { window.dispatchEvent(new Event("focus")); return true })()`)
    await page.waitFor(`!document.getElementById('load-state').hidden && document.getElementById('load-state').dataset.phase === 'retrying'`, 6000)
    const retrying = await pageFacts(page)
    assertPreserved(retrying, initial, `${config.label} retrying`)
    assert.equal(retrying.loadText, "正在重新连接…")
    assert.equal(retrying.loadLayout, "banner")
    assert.equal(retrying.retryText, "立即重试")
    assert.equal(retrying.barConn, "重连中")
    assert.equal(retrying.dataConn, "polling")
    assert.equal(retrying.detailHidden, true)
    assertNoRawError(retrying, `${config.label} content retrying`)
    assert.ok(retrying.loadRect.bottom <= retrying.composerRect.top + 1, "the banner stays above the composer")
    assert.equal(retrying.composerHidden, false)
    assert.equal(retrying.overflow, false)
    assert.ok(retrying.loadRect.width > retrying.viewport.w * 0.8, `${config.label}: banner fills the stage (${JSON.stringify({ load: retrying.loadRect, stage: retrying.stageRect, cols: retrying.stageCols, justify: retrying.boxJustify, position: retrying.boxPosition, parent: retrying.boxParent, timeline: retrying.timelineRect, viewport: retrying.viewport })})`)
    await shot(page, `after-content-retrying-${config.label}`)
    await setOnline(page, false)
    await page.waitFor(`!document.getElementById('load-state').hidden && document.getElementById('load-state').dataset.phase === 'offline'`, 3000)
    const offline = await pageFacts(page)
    assertPreserved(offline, initial, `${config.label} offline`)
    assert.equal(offline.loadText, "网络已断开，恢复网络后会自动重连")
    assert.equal(offline.loadLayout, "banner")
    assert.equal(offline.barConn, "已离线")
    assert.equal(offline.dataConn, "down")
    assertNoRawError(offline, `${config.label} offline`)
    assert.equal(offline.overflow, false)
    await shot(page, `after-content-offline-${config.label}`)
    failSince = false
    await setOnline(page, true)
    await page.waitFor(`document.getElementById('load-state').hidden === true && document.getElementById('bar-conn').textContent === '已连接'`, 8000)
    const recovered = await pageFacts(page)
    assertPreserved(recovered, initial, `${config.label} content recovered`)
    assert.equal(recovered.loadHidden, true)
    assert.equal(recovered.dataLoad, null)
    assert.equal(recovered.composerHidden, false)
    assert.equal(recovered.overflow, false)
    await shot(page, `after-content-recovered-${config.label}`)
    await dropEventStreams(fixture.running)
    await page.waitFor(`document.getElementById('bar-conn').textContent === '轮询中'`, 4000)
    const polling = await pageFacts(page)
    assertPreserved(polling, initial, `${config.label} stream down polling`)
    assert.equal(polling.loadHidden, true, "poll-only is not a standing failure banner")
    await page.waitFor(`document.getElementById('bar-conn').textContent === '已连接'`, 6000)
    const live = await pageFacts(page)
    assertPreserved(live, initial, `${config.label} stream back`)
    assert.equal(live.loadHidden, true)
    assert.deepEqual(appErrors(fixture.devtools.events, from), [])
  } finally {
    await page.close()
  }
}

test("existing content is preserved through disconnect, offline, SSE recovery and scroll anchoring", { timeout: 100_000 }, async () => {
  const fixture = await startFixture()
  try {
    for (const config of CONFIGS) await runContentProtection(config, fixture)
  } finally {
    await fixture.close()
  }
})

async function runAuthLock(config: Config, fixture: Fixture, mode: "agent" | "status"): Promise<void> {
  const from = fixture.devtools.events.length
  let gate!: NetworkGate
  const page = await openPage(fixture.devtools, fixture.url, config, async (p) => {
    gate = await attachGate(fixture.devtools, p.sessionId)
    if (mode === "agent") gate.onAgent(() => ({ type: "fulfill", status: 401, body: { error: "unauthorized" } }))
    else gate.onAuth(() => ({ type: "fulfill", status: 401, body: { error: "unauthorized" } }))
  })
  try {
    await page.waitFor(`document.getElementById('auth-drawer').hidden === false`, 8000)
    await sleep(500)
    const facts = await pageFacts(page)
    assert.equal(facts.authHidden, false, "401 opens the existing unlock gate")
    assert.equal(facts.loadHidden, true, "the unlock gate owns the state, not a connection error")
    assert.equal(facts.dataLoad, "unauthorized")
    assert.equal(facts.barConn, "需要解锁")
    assert.equal(facts.skeletonVisible, false)
    assert.equal(facts.timelineBooting, false)
    assertNoRawError(facts, `${config.label} auth ${mode}`)
    assert.equal(facts.overflow, false)
    if (mode === "agent") assert.equal(gate.agentRequests(), 1, "a 401 is not retried in a loop")
    else assert.equal(gate.agentRequests(), 0, "auth status 401 never fetches the conversation")
    assert.deepEqual(appErrors(fixture.devtools.events, from), [])
    await shot(page, `after-auth-${mode}-${config.label}`)
  } finally {
    await page.close()
  }
}

test("401 opens auth on every viewport without raw errors or retrying", { timeout: 60_000 }, async () => {
  const fixture = await startFixture()
  try {
    await runAuthLock(CONFIGS[0] as Config, fixture, "agent")
    await runAuthLock(CONFIGS[1] as Config, fixture, "agent")
    await runAuthLock(CONFIGS[2] as Config, fixture, "status")
    await runAuthLock(CONFIGS[3] as Config, fixture, "status")
  } finally {
    await fixture.close()
  }
})

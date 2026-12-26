import assert from "node:assert/strict"
import { mkdir, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { openSession } from "../../src/engine/durable.ts"
import { makeAssistantMessage, makeFocusNotice, makeToolCall, makeToolResult, makeUserMessage } from "../../src/engine/log.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { __resetAgentSessionCacheForTests } from "../../src/server/agent-routes.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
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

interface Config {
  label: string
  viewport: Viewport
  scheme: "light" | "dark"
  dpr: number
}

interface Browser {
  devtools: Devtools
  close: () => Promise<void>
}

interface Fixture {
  running: RunningServer
  devtools: Devtools
  scratch: string[]
  close: () => Promise<void>
}

const DESKTOP_LIGHT: Config = { label: "desktop-light", viewport: { width: 1280, height: 900, mobile: false }, scheme: "light", dpr: 1 }
const DESKTOP_DARK: Config = { label: "desktop-dark", viewport: { width: 1280, height: 900, mobile: false }, scheme: "dark", dpr: 1 }
const MOBILE_LIGHT: Config = { label: "mobile-light", viewport: { width: 390, height: 844, mobile: true }, scheme: "light", dpr: 3 }
const MOBILE_DARK: Config = { label: "mobile-dark", viewport: { width: 390, height: 844, mobile: true }, scheme: "dark", dpr: 3 }
const SHOT_DIR = "/tmp/scroll-owner-shots"

function visibleScript(marker: string): string {
  return `(() => {
  const timeline = document.getElementById('timeline')
  const rows = document.getElementById('rows')
  if (!timeline || !rows) return null
  const box = timeline.getBoundingClientRect()
  const nodes = Array.from(rows.querySelectorAll('.row[data-seq]'))
  let anchor = null
  let maxSeq = 0
  let visibleNew = 0
  const visibleNewSeq = []
  let newRect = null
  let anchorRect = null
  for (const node of nodes) {
    if (node.classList.contains('row-pending') || node.classList.contains('row-optimistic') || node.classList.contains('row-partial')) continue
    const seq = Number(node.dataset.seq)
    if (seq > maxSeq) maxSeq = seq
    const rect = node.getBoundingClientRect()
    if (rect.height <= 0.5 || rect.bottom <= box.top + 0.5 || rect.top >= box.bottom - 0.5) continue
    if (!anchor) { anchor = { seq, offsetRatio: Math.max(0, Math.min(1, (box.top - rect.top) / rect.height)) }; anchorRect = { top: rect.top, height: rect.height } }
    if (rect.top < box.bottom - 4 && (node.textContent || '').includes(${JSON.stringify(marker)})) { visibleNew += 1; visibleNewSeq.push(seq); newRect = { top: rect.top, height: rect.height } }
  }
  const pill = document.getElementById('jump-pill')
  const count = document.getElementById('jump-pill-count')
  return {
    anchor,
    maxSeq,
    visibleNew,
    visibleNewSeq,
    newRect,
    anchorRect,
    boxTop: box.top,
    boxBottom: box.bottom,
    clientHeight: timeline.clientHeight,
    scrollHeight: timeline.scrollHeight,
    scrollTop: Math.round(timeline.scrollTop * 100) / 100,
    gap: Math.round((timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop) * 100) / 100,
    rows: nodes.length,
    booting: timeline.classList.contains('is-booting'),
    jumpPillHidden: Boolean(pill && pill.hidden),
    jumpPillCount: count ? String(count.textContent || '') : '',
  }
})()`
}

function idleLlm(): LlmClient {
  return {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      return { text: "(nothing to do)", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, finishReason: "stop" }
    },
  }
}

async function tempDir(scratch: string[], prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

async function bootBrowser(scratch: string[], label: string): Promise<Browser> {
  const profile = await tempDir(scratch, `ctrl-unread-${label}-profile-`)
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools = await connect(await waitForSocket(port))
  return {
    devtools,
    close: async () => {
      devtools.close()
      await closeChrome(chrome)
    },
  }
}

async function startFixture(): Promise<Fixture> {
  const scratch: string[] = []
  const root = await tempDir(scratch, "ctrl-unread-root-")
  const workspace = await tempDir(scratch, "ctrl-unread-work-")
  const running = await startServer({ root, workspace, port: 0, host: "127.0.0.1", agent: "unreadpos", model: "fake-model", dream: false, closeTimeoutMs: 2_000, createLlm: () => idleLlm() })
  const session = openSession("main", { home: running.ctx.agentHome })
  for (let index = 1; index <= 70; index += 1) {
    session.append(makeUserMessage(`历史问题 ${index}`, undefined, "history"))
    session.append(makeAssistantMessage({ text: `历史回答 ${index}：${"已读位置内容 ".repeat(4)}` }))
  }
  session.close()
  const browser = await bootBrowser(scratch, "main")
  return {
    running,
    devtools: browser.devtools,
    scratch,
    close: async () => {
      await browser.close()
      await running.close()
      for (const dir of scratch.splice(0)) await rmTree(dir)
    },
  }
}

async function getPosition(running: RunningServer): Promise<Record<string, any>> {
  const response = await fetch(`${running.url}/api/v1/agent/reading-position`, { signal: AbortSignal.timeout(5_000) })
  assert.equal(response.status, 200)
  return (await response.json()) as Record<string, any>
}

async function postAction(running: RunningServer, body: Record<string, unknown>): Promise<Record<string, any>> {
  const response = await fetch(`${running.url}/api/v1/agent/reading-position`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  })
  const text = await response.text()
  assert.equal(response.status, 200, text)
  return JSON.parse(text) as Record<string, any>
}

async function resetPosition(running: RunningServer): Promise<Record<string, any>> {
  const tab = `reset-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const ownerId = `e2e-unread-reset:${tab}`
  const origin = { deviceId: "e2e-unread-reset", tabId: tab }
  const claimed = await postAction(running, { action: "claim", ownerId, anchor: null, atBottom: true, scrollRatio: null, origin })
  return await postAction(running, { action: "release", ownerId, ownerEpoch: claimed.ownerEpoch })
}

async function releaseIfOwner(running: RunningServer, position: Record<string, any>): Promise<void> {
  if (!position.ownerId || position.ownerActive !== true) return
  const response = await fetch(`${running.url}/api/v1/agent/reading-position`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "release", ownerId: position.ownerId, ownerEpoch: position.ownerEpoch }),
    signal: AbortSignal.timeout(5_000),
  })
  if (response.status === 409) return
  assert.equal(response.status, 200, await response.text())
}

async function waitPosition(running: RunningServer, predicate: (position: Record<string, any>) => boolean, timeoutMs = 8_000): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs
  let last: Record<string, any> = {}
  while (Date.now() < deadline) {
    last = await getPosition(running)
    if (predicate(last)) return last
    await sleep(80)
  }
  throw new Error(`reading position never matched: ${JSON.stringify(last)}`)
}

async function openTimeline(devtools: Devtools, running: RunningServer, config: Config, minRows = 80): Promise<PageContext> {
  const page = await openPage(devtools, running.url, { ...config.viewport, dpr: config.dpr }, config.scheme)
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= ${minRows}`, 25_000)
  await sleep(320)
  return page
}

async function sendEndKey(page: PageContext): Promise<void> {
  await page.devtools.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "End",
    code: "End",
    windowsVirtualKeyCode: 35,
  }, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "End",
    code: "End",
    windowsVirtualKeyCode: 35,
  }, page.sessionId)
}

async function visibleOf(page: PageContext, marker = "未读新消息标记"): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(visibleScript(marker))
}

async function shot(page: PageContext, name: string): Promise<void> {
  await mkdir(SHOT_DIR, { recursive: true })
  await page.screenshot(path.join(SHOT_DIR, name))
}

async function readAtBottomAndLeave(fixture: Fixture, config: Config, devtools: Devtools = fixture.devtools): Promise<{ saved: Record<string, any>; before: Record<string, any>; lastSeq: number }> {
  await resetPosition(fixture.running)
  const base = await getPosition(fixture.running)
  const page = await openTimeline(devtools, fixture.running, config)
  try {
    await sendEndKey(page)
    const saved = await waitPosition(fixture.running, (position) => position.revision > base.revision && position.atBottom === true, 6_000)
    const before = await visibleOf(page)
    assert.ok(before && before.anchor, `bottom visible anchor ${JSON.stringify(before)}`)
    assert.ok(Number(before.gap) <= 1, `initially at bottom gap=${before.gap}`)
    return { saved, before, lastSeq: Number(before.maxSeq) }
  } finally {
    await page.close()
    await sleep(250)
    await releaseIfOwner(fixture.running, await getPosition(fixture.running))
  }
}

function injectUnread(running: RunningServer, count: number): number {
  const session = openSession("main", { home: running.ctx.agentHome })
  try {
    let last = 0
    for (let index = 1; index <= count; index += 1) {
      last = session.append(makeUserMessage(`未读新消息标记 用户 ${index}`, undefined, "history")).seq
      last = session.append(makeAssistantMessage({ text: `未读新消息标记 回答 ${index}：${"新内容 ".repeat(8)}` })).seq
    }
    return last
  } finally {
    session.close()
  }
}

async function timelineRect(page: PageContext): Promise<{ x: number; y: number; top: number; height: number }> {
  const rect = await page.evaluate<{ left: number; top: number; width: number; height: number }>(`(() => {
    const box = document.getElementById('timeline').getBoundingClientRect()
    return { left: box.left, top: box.top, width: box.width, height: box.height }
  })()`)
  return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), top: rect.top, height: rect.height }
}

async function wheelBy(page: PageContext, deltaY: number, times = 1): Promise<void> {
  const rect = await timelineRect(page)
  for (let index = 0; index < times; index += 1) {
    await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: rect.x, y: rect.y, deltaX: 0, deltaY, buttons: 0 }, page.sessionId)
    await sleep(50)
  }
}

async function touchDrag(page: PageContext, fromFraction: number, toFraction: number, steps = 12): Promise<void> {
  const rect = await timelineRect(page)
  const startY = Math.round(rect.top + rect.height * fromFraction)
  const endY = Math.round(rect.top + rect.height * toFraction)
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: rect.x, y: startY, id: 1, radiusX: 4, radiusY: 4, force: 1 }] }, page.sessionId)
  for (let step = 1; step <= steps; step += 1) {
    const y = Math.round(startY + ((endY - startY) * step) / steps)
    await page.devtools.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: rect.x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] }, page.sessionId)
    await sleep(14)
  }
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
}

async function scrollDownToBottom(page: PageContext, config: Config): Promise<void> {
  if (config.viewport.mobile) {
    for (let index = 0; index < 8; index += 1) {
      await touchDrag(page, 0.82, 0.18)
      await sleep(90)
    }
  } else {
    await wheelBy(page, 900, 12)
  }
  await sleep(150)
}

async function scrollUpTrusted(page: PageContext, config: Config): Promise<void> {
  if (config.viewport.mobile) {
    for (let index = 0; index < 2; index += 1) {
      await touchDrag(page, 0.18, 0.82)
      await sleep(120)
    }
  } else {
    await wheelBy(page, -520, 4)
  }
  await sleep(120)
}

async function originOf(page: PageContext): Promise<string> {
  return await page.evaluate<string>(`(() => {
    const device = localStorage.getItem('ctrl.deviceId.v1') || ''
    const tab = sessionStorage.getItem('ctrl.tabId.v1') || ''
    return device + ':' + tab
  })()`)
}

async function hidePage(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
    return true
  })()`)
}

async function showPage(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    delete document.hidden
    delete document.visibilityState
    document.dispatchEvent(new Event('visibilitychange'))
    return true
  })()`)
}

async function installProbe(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    window.__unreadProbe = { puts: [], posts: [] }
    const original = window.fetch.bind(window)
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input && input.url ? input.url : String(input)
      const method = init && init.method ? String(init.method).toUpperCase() : 'GET'
      if (url.includes('/reading-position')) {
        try {
          if (method === 'PUT') window.__unreadProbe.puts.push(JSON.parse(init.body))
          if (method === 'POST') window.__unreadProbe.posts.push(JSON.parse(init.body))
        } catch {}
      }
      return original(input, init)
    }
    return true
  })()`)
}

async function probeOf(page: PageContext): Promise<{ puts: any[]; posts: any[] }> {
  return await page.evaluate<{ puts: any[]; posts: any[] }>(`JSON.parse(JSON.stringify(window.__unreadProbe))`)
}

function appendUnread(running: RunningServer, label: string, pairs: number): number {
  const session = openSession("main", { home: running.ctx.agentHome })
  try {
    let last = 0
    for (let index = 1; index <= pairs; index += 1) {
      last = session.append(makeUserMessage(`未读新消息标记 ${label} 用户 ${index}`, undefined, "history")).seq
      last = session.append(makeAssistantMessage({ text: `未读新消息标记 ${label} 回答 ${index}：${"新内容 ".repeat(8)}` })).seq
    }
    running.ctx.eventBus?.publish("events.append", { seq: last })
    return last
  } finally {
    session.close()
    __resetAgentSessionCacheForTests()
  }
}

test("offline new messages restore the last read anchor instead of jumping to the newest bottom", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let page: PageContext | undefined
  try {
    const left = await readAtBottomAndLeave(fixture, DESKTOP_LIGHT)
    const newest = injectUnread(fixture.running, 4)
    const serverBefore = await getPosition(fixture.running)
    page = await openTimeline(fixture.devtools, fixture.running, DESKTOP_LIGHT)
    await sleep(500)
    const restored = await visibleOf(page)
    await shot(page, "r2-01-offline-unread-restored.png")
    assert.ok(restored && restored.anchor, `restored visible anchor ${JSON.stringify(restored)}`)
    assert.ok(Number(restored.gap) > 60, `restored away from newest bottom gap=${restored.gap} scrollTop=${restored.scrollTop}`)
    assert.ok(Number(restored.visibleNew) === 0, `new messages stay below the fold unread ${JSON.stringify(restored)} left=${JSON.stringify(left.before)}`)
    assert.ok(Math.abs(Number(restored.anchor.seq) - Number(left.before.anchor.seq)) <= 2, `restored anchor seq ${restored.anchor.seq} matches left anchor ${left.before.anchor.seq}`)
    assert.equal(restored.jumpPillHidden, false, `unread jump pill is visible count=${restored.jumpPillCount}`)
    assert.match(restored.jumpPillCount, /\d+ 条新消息/)
    const serverAfter = await getPosition(fixture.running)
    assert.equal(serverAfter.revision, serverBefore.revision, "reopening does not write a new cursor")
    assert.equal(serverAfter.ownerId, "", "reopening does not auto claim ownership")
    assert.equal(serverAfter.seenThroughSeq, left.lastSeq, `saved seenThroughSeq stays at the last read message ${left.lastSeq}`)
    assert.ok(serverBefore.anchor !== null, "bottom position persists a concrete anchor")
    assert.ok(Number(serverBefore.seenThroughSeq) < newest, "offline new messages never advance seenThroughSeq")
    const liveNewest = appendUnread(fixture.running, "live", 1)
    await page.waitFor(`Array.from(document.querySelectorAll('#rows .row')).some((row) => (row.textContent || '').includes('未读新消息标记 live 回答 1'))`, 10_000)
    await sleep(420)
    const live = await visibleOf(page)
    assert.ok(Number(live.gap) > 60, `live append behind a restored old anchor does not pull bottom gap=${live.gap}`)
    assert.ok(Math.abs(Number(live.scrollTop) - Number(restored.scrollTop)) <= 2, `live append keeps viewport top ${restored.scrollTop} -> ${live.scrollTop}`)
    assert.ok(Number(live.visibleNew) === 0, `live unread stays below fold ${JSON.stringify(live)}`)
    const afterLive = await getPosition(fixture.running)
    assert.equal(afterLive.revision, serverBefore.revision, "live append behind detached view does not write")
    assert.equal(afterLive.seenThroughSeq, left.lastSeq, "live unread does not advance seenThroughSeq")
    assert.ok(liveNewest > newest)
    await shot(page, "r2-02-offline-unread-live-append.png")
    for (let round = 1; round <= 10; round += 1) {
      await page.devtools.send("Page.reload", {}, page.sessionId)
      await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= 80`, 25_000)
      await sleep(260)
      const again = await visibleOf(page)
      assert.ok(Number(again.gap) > 60, `reload ${round} stays away from bottom gap=${again.gap}`)
      assert.ok(Number(again.visibleNew) === 0, `reload ${round} keeps new messages below fold`)
      assert.ok(Math.abs(Number(again.anchor.seq) - Number(left.before.anchor.seq)) <= 2, `reload ${round} anchor ${again.anchor.seq} near ${left.before.anchor.seq}`)
      assert.equal(again.jumpPillHidden, false, `reload ${round} shows unread pill`)
      const serverReload = await getPosition(fixture.running)
      assert.equal(serverReload.revision, serverBefore.revision, `reload ${round} does not write`)
      assert.equal(serverReload.ownerId, "", `reload ${round} does not auto claim`)
    }
    await shot(page, "r2-03-offline-unread-after-reloads.png")
  } finally {
    if (page) await page.close()
    await fixture.close()
  }
})

test("online owner bottom follow advances seenThroughSeq while hidden freezes it until manual resume", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let page: PageContext | undefined
  try {
    const left = await readAtBottomAndLeave(fixture, DESKTOP_LIGHT)
    page = await openTimeline(fixture.devtools, fixture.running, DESKTOP_LIGHT)
    await page.waitFor(`document.body.dataset.conn === "live"`, 10_000)
    await sendEndKey(page)
    const claimed = await waitPosition(fixture.running, (position) => position.ownerId !== "" && position.ownerActive === true && position.atBottom === true && position.seenThroughSeq === left.lastSeq, 6_000)
    const onlineNewest = appendUnread(fixture.running, "online", 2)
    await page.waitFor(`Array.from(document.querySelectorAll('#rows .row')).some((row) => (row.textContent || '').includes('未读新消息标记 online 回答 2'))`, 10_000)
    const advanced = await waitPosition(fixture.running, (position) => position.revision > claimed.revision && position.atBottom === true && position.seenThroughSeq === onlineNewest && Boolean(position.anchor), 10_000)
    await page.waitFor(`document.getElementById('timeline').scrollHeight - document.getElementById('timeline').clientHeight - document.getElementById('timeline').scrollTop <= 1`, 6_000)
    assert.ok(Number(advanced.anchor.seq) > Number(left.before.anchor.seq), "online bottom follow persisted a newer concrete anchor")
    await shot(page, "r2-04-owner-online-bottom-follow.png")
    await hidePage(page)
    const hiddenNewest = appendUnread(fixture.running, "hidden", 2)
    await sleep(1_300)
    const frozen = await getPosition(fixture.running)
    assert.equal(frozen.revision, advanced.revision, "hidden owner never writes while new messages arrive")
    assert.equal(frozen.seenThroughSeq, onlineNewest, "hidden owner freezes seenThroughSeq")
    assert.ok(hiddenNewest > onlineNewest)
    const expired = await waitPosition(fixture.running, (position) => position.ownerActive === false, 16_000)
    assert.equal(expired.revision, advanced.revision, "lease expiry keeps the frozen cursor")
    await showPage(page)
    await page.waitFor(`Array.from(document.querySelectorAll('#rows .row')).some((row) => (row.textContent || '').includes('未读新消息标记 hidden 回答 2'))`, 10_000)
    await sleep(500)
    const returned = await visibleOf(page, "未读新消息标记 hidden")
    await shot(page, "r2-05-owner-hidden-return-unread.png")
    assert.ok(Number(returned.gap) > 60, `returning hidden owner stops at old anchor gap=${returned.gap}`)
    assert.ok(Number(returned.visibleNew) === 0, `hidden new messages stay unread below fold ${JSON.stringify(returned)}`)
    assert.ok(Math.abs(Number(returned.anchor.seq) - Number(advanced.anchor.seq)) <= 3, `returned anchor ${returned.anchor.seq} near saved ${advanced.anchor.seq}`)
    assert.equal(returned.jumpPillHidden, false, "returning hidden owner shows unread pill")
    const afterReturn = await getPosition(fixture.running)
    assert.equal(afterReturn.revision, advanced.revision, "returning from hidden does not write")
    assert.equal(afterReturn.seenThroughSeq, onlineNewest, "returning from hidden does not advance seenThroughSeq")
    assert.equal(afterReturn.ownerActive, false, "returning from hidden does not auto claim")
    await scrollDownToBottom(page, DESKTOP_LIGHT)
    const resumed = await waitPosition(fixture.running, (position) => position.revision > advanced.revision && position.atBottom === true && position.ownerActive === true && position.seenThroughSeq === hiddenNewest, 10_000)
    assert.ok(Boolean(resumed.anchor), "manual return to bottom persists anchor")
    await page.waitFor(`document.getElementById('timeline').scrollHeight - document.getElementById('timeline').clientHeight - document.getElementById('timeline').scrollTop <= 1`, 5_000)
    await shot(page, "r2-06-owner-manual-bottom-resumed.png")
  } finally {
    if (page) await page.close()
    await fixture.close()
  }
})

test("two offline returns stay on the shared read anchor until one manually scrolls to bottom and the other follows read-only", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let browserA: Browser | undefined
  let browserB: Browser | undefined
  let pageA: PageContext | undefined
  let pageB: PageContext | undefined
  try {
    browserA = await bootBrowser(fixture.scratch, "a")
    browserB = await bootBrowser(fixture.scratch, "b")
    const left = await readAtBottomAndLeave(fixture, DESKTOP_LIGHT, browserA.devtools)
    const newest = injectUnread(fixture.running, 3)
    const serverBefore = await getPosition(fixture.running)
    pageA = await openTimeline(browserA.devtools, fixture.running, DESKTOP_LIGHT)
    pageB = await openTimeline(browserB.devtools, fixture.running, MOBILE_DARK)
    await installProbe(pageB)
    await sleep(500)
    const va = await visibleOf(pageA)
    const vb = await visibleOf(pageB)
    await shot(pageA, "r2-07-double-return-a.png")
    await shot(pageB, "r2-08-double-return-b.png")
    for (const [label, view] of [["A", va], ["B", vb]] as Array<[string, Record<string, any>]>) {
      assert.ok(view && view.anchor, `${label} restored anchor`)
      assert.ok(Number(view.gap) > 60, `${label} stays away from bottom gap=${view.gap}`)
      assert.ok(Number(view.visibleNew) === 0, `${label} keeps new messages below fold`)
      assert.ok(Math.abs(Number(view.anchor.seq) - Number(left.before.anchor.seq)) <= 3, `${label} anchor ${view.anchor.seq} near ${left.before.anchor.seq}`)
      assert.equal(view.jumpPillHidden, false, `${label} shows unread pill ${view.jumpPillCount}`)
    }
    await sleep(700)
    const still = await getPosition(fixture.running)
    assert.equal(still.revision, serverBefore.revision, "both returns leave cursor revision untouched")
    assert.equal(still.ownerId, "", "both returns leave ownership unclaimed")
    assert.equal(still.seenThroughSeq, left.lastSeq, "both returns keep seenThroughSeq frozen")
    const aId = await originOf(pageA)
    await scrollDownToBottom(pageA, DESKTOP_LIGHT)
    const advanced = await waitPosition(fixture.running, (position) => position.ownerId === aId && position.ownerActive === true && position.revision > serverBefore.revision && position.atBottom === true && position.seenThroughSeq === newest, 10_000)
    await pageB.waitFor(`document.getElementById('timeline').scrollHeight - document.getElementById('timeline').clientHeight - document.getElementById('timeline').scrollTop <= 1`, 8_000)
    const vbAfter = await visibleOf(pageB)
    assert.ok(Number(vbAfter.gap) <= 1, `reader B followed A to bottom gap=${vbAfter.gap}`)
    assert.equal(vbAfter.jumpPillHidden, true, "reader B hides unread pill after follow")
    await sleep(450)
    const probeB = await probeOf(pageB)
    assert.equal(probeB.puts.length, 0, "reader B performed zero PUT writes")
    assert.equal(probeB.posts.length, 0, "reader B did not auto claim ownership")
    assert.ok(Math.abs(Number(advanced.anchor.seq)) > 0)
    await shot(pageA, "r2-09-double-a-owner-bottom.png")
    await shot(pageB, "r2-10-double-b-follower-bottom.png")
  } finally {
    if (pageA) await pageA.close()
    if (pageB) await pageB.close()
    if (browserA) await browserA.close()
    if (browserB) await browserB.close()
    await fixture.close()
  }
})

test("legacy anchorless bottom cursor restores above newest messages with an unread pill and no write", { timeout: 180_000 }, async () => {
  const fixture = await startFixture()
  let page: PageContext | undefined
  try {
    const current = await getPosition(fixture.running)
    const response = await fetch(`${fixture.running.url}/api/v1/agent/reading-position`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision: current.revision, anchor: null, atBottom: true, scrollRatio: null, origin: { deviceId: "legacy-device", tabId: "legacy-tab" } }),
      signal: AbortSignal.timeout(5_000),
    })
    const legacyText = await response.text()
    assert.equal(response.status, 200, legacyText)
    const legacy = JSON.parse(legacyText) as Record<string, any>
    await postAction(fixture.running, { action: "release", ownerId: legacy.ownerId, ownerEpoch: legacy.ownerEpoch })
    await sleep(40)
    const newest = injectUnread(fixture.running, 3)
    const beforeOpen = await getPosition(fixture.running)
    assert.equal(beforeOpen.anchor, null)
    assert.equal(beforeOpen.seenThroughSeq, null)
    assert.equal(beforeOpen.atBottom, true)
    assert.equal(beforeOpen.latestSeq, newest)
    page = await openTimeline(fixture.devtools, fixture.running, DESKTOP_LIGHT)
    await sleep(500)
    const restored = await visibleOf(page)
    await shot(page, "r2-13-legacy-anchorless-unread.png")
    assert.ok(Number(restored.gap) > 60, `legacy row does not jump newest bottom gap=${restored.gap}`)
    assert.ok(Number(restored.visibleNew) === 0, `legacy restore keeps new messages below fold ${JSON.stringify(restored)}`)
    assert.equal(restored.jumpPillHidden, false, `legacy restore shows unread pill ${restored.jumpPillCount}`)
    assert.match(restored.jumpPillCount, /\d+ 条新消息/)
    const afterOpen = await getPosition(fixture.running)
    assert.equal(afterOpen.revision, beforeOpen.revision, "legacy reopen does not write")
    assert.equal(afterOpen.ownerId, "", "legacy reopen does not auto claim")
    assert.equal(afterOpen.seenThroughSeq, null, "legacy reopen never advances seenThroughSeq")
  } finally {
    if (page) await page.close()
    await fixture.close()
  }
})

test("mid-thread mobile position restores its exact read anchor with newer messages unread below", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let page: PageContext | undefined
  try {
    await resetPosition(fixture.running)
    page = await openTimeline(fixture.devtools, fixture.running, MOBILE_DARK)
    await sendEndKey(page)
    const bottom = await waitPosition(fixture.running, (position) => position.atBottom === true && position.seenThroughSeq !== null, 6_000)
    await scrollUpTrusted(page, MOBILE_DARK)
    const mid = await waitPosition(fixture.running, (position) => position.revision > bottom.revision && position.atBottom === false && Boolean(position.anchor), 8_000)
    assert.equal(mid.seenThroughSeq, bottom.seenThroughSeq, "scrolling up keeps the seen-through high-water mark")
    const before = await visibleOf(page)
    assert.ok(Number(before.gap) > 60)
    await shot(page, "r2-11-mid-mobile-before-leave.png")
    await page.close()
    page = undefined
    await releaseIfOwner(fixture.running, await getPosition(fixture.running))
    const newest = injectUnread(fixture.running, 3)
    const beforeOpen = await getPosition(fixture.running)
    page = await openTimeline(fixture.devtools, fixture.running, MOBILE_DARK)
    await sleep(500)
    const restored = await visibleOf(page)
    await shot(page, "r2-12-mid-mobile-offline-unread.png")
    assert.ok(Number(restored.gap) > 60, `mid restore stays away from newest bottom gap=${restored.gap}`)
    assert.ok(Number(restored.visibleNew) === 0, "mid restore keeps new messages below fold")
    assert.ok(Math.abs(Number(restored.anchor.seq) - Number(mid.anchor.seq)) <= 2, `mid restore anchor ${restored.anchor.seq} near ${mid.anchor.seq}`)
    assert.ok(Math.abs(Number(restored.anchor.offsetRatio) - Number(mid.anchor.offsetRatio)) <= 0.2, "mid restore keeps inline ratio")
    assert.equal(restored.jumpPillHidden, false, `mid restore shows unread pill ${restored.jumpPillCount}`)
    assert.match(restored.jumpPillCount, /\d+ 条新消息/)
    const afterOpen = await getPosition(fixture.running)
    assert.equal(afterOpen.revision, beforeOpen.revision, "mid restore does not write")
    assert.equal(afterOpen.ownerId, "", "mid restore does not auto claim")
    assert.equal(afterOpen.seenThroughSeq, bottom.seenThroughSeq, "mid restore keeps frozen seenThroughSeq")
    assert.ok(newest > bottom.seenThroughSeq)
  } finally {
    if (page) await page.close()
    await fixture.close()
  }
})

const PROGRESS_SHOT_DIR = "/tmp/unread-count-shots"

async function progressShot(page: PageContext, name: string): Promise<void> {
  await mkdir(PROGRESS_SHOT_DIR, { recursive: true })
  await page.screenshot(path.join(PROGRESS_SHOT_DIR, name))
}

async function rowMetricsOf(page: PageContext, seq: number): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(`(() => {
    const timeline = document.getElementById('timeline')
    const box = timeline.getBoundingClientRect()
    const row = document.querySelector('#rows .row[data-seq="${seq}"]')
    const rect = row ? row.getBoundingClientRect() : null
    return {
      boxTop: box.top, boxBottom: box.bottom, boxHeight: box.bottom - box.top,
      top: rect ? rect.top : null, bottom: rect ? rect.bottom : null, height: rect ? rect.height : null,
      scrollTop: timeline.scrollTop, scrollHeight: timeline.scrollHeight, clientHeight: timeline.clientHeight,
      gap: timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop,
    }
  })()`)
}

async function bringRowReadableNearBottom(page: PageContext, seq: number): Promise<void> {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const metrics = await rowMetricsOf(page, seq)
    if (metrics.top === null || metrics.height === null) throw new Error(`row ${seq} missing`)
    const required = Math.min(metrics.height * 0.5, Math.max(48, metrics.boxHeight * 0.5))
    const targetTop = metrics.boxBottom - required - 10
    const delta = metrics.top - targetTop
    if (Math.abs(delta) <= 5) return
    const step = Math.max(-420, Math.min(420, delta))
    await wheelBy(page, Math.round(step))
    await sleep(85)
  }
}

function appendProgressUnread(running: RunningServer): { lastSeq: number; specs: Array<{ seq: number; kind: string }> } {
  const session = openSession("main", { home: running.ctx.agentHome })
  try {
    const specs = [
      { kind: "user", text: "未读进度标记 1 用户短消息" },
      { kind: "assistant", text: "未读进度标记 2 简短回答" },
      { kind: "user", text: "未读进度标记 3 用户继续追问一个稍微长一点的问题" },
      { kind: "assistant", text: `未读进度标记 4 中段回答：${"这一段用于制造不同高度。".repeat(9)}` },
      { kind: "user", text: "未读进度标记 5 用户再问" },
      { kind: "assistant", text: "未读进度标记 6 短回答" },
      { kind: "user", text: "未读进度标记 7 用户追问" },
      { kind: "assistant", text: `未读进度标记 8 长回答：${"长内容段落用于撑高消息行。".repeat(24)}` },
      { kind: "user", text: "未读进度标记 9 用户消息" },
      { kind: "assistant", text: "未读进度标记 10 收尾短回答" },
      { kind: "user", text: "未读进度标记 11 最后追问" },
      { kind: "assistant", text: `未读进度标记 12 最后长回答：${"最后一条消息故意很高，便于在不到底时读满一半。".repeat(90)}` },
    ]
    let lastSeq = 0
    const out: Array<{ seq: number; kind: string }> = []
    for (const spec of specs) {
      const event = spec.kind === "user" ? session.append(makeUserMessage(spec.text, undefined, "history")) : session.append(makeAssistantMessage({ text: spec.text }))
      lastSeq = event.seq
      out.push({ seq: event.seq, kind: spec.kind })
    }
    running.ctx.eventBus?.publish("events.append", { seq: lastSeq })
    return { lastSeq, specs: out }
  } finally {
    session.close()
    __resetAgentSessionCacheForTests()
  }
}

test("reading new messages down from the divider decrements the pill one by one without reaching bottom", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  try {
    const bottom = await readAtBottomAndLeave(fixture, DESKTOP_LIGHT)
    const { lastSeq, specs } = appendProgressUnread(fixture.running)
    const page = await openTimeline(fixture.devtools, fixture.running, DESKTOP_LIGHT, 80)
    try {
      await page.waitFor(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).some((row) => row.dataset.seq === '${lastSeq}')`, 15_000)
      await sleep(650)
      const initial = await visibleOf(page, "未读进度标记")
      assert.ok(initial, "initial unread state")
      assert.equal(initial.jumpPillHidden, false, `initial unread pill ${JSON.stringify(initial)}`)
      assert.equal(initial.jumpPillCount, "12 条新消息 · ", "initial unread pill counts 12 messages")
      const initialPosition = await getPosition(fixture.running)
      assert.equal(initialPosition.seenThroughSeq, bottom.saved.seenThroughSeq, "opening does not advance seenThroughSeq")
      assert.equal(initialPosition.ownerId, "", "opening unread restore does not auto claim")
      await progressShot(page, "before-initial-12.png")
      const startedAt = Date.now()
      const observations: Array<Record<string, any>> = []
      for (let index = 0; index < specs.length - 1; index += 1) {
        const target = specs[index]!
        const expected = specs.length - 1 - index
        await bringRowReadableNearBottom(page, target.seq)
        const beforeWait = await rowMetricsOf(page, target.seq)
        let pillMatched = true
        try {
          await page.waitFor(`document.getElementById('jump-pill-count').textContent === '${expected} 条新消息 · '`, 1_250)
        } catch {
          pillMatched = false
        }
        await sleep(180)
        const after = await visibleOf(page, "未读进度标记")
        const row = await rowMetricsOf(page, target.seq)
        const server = await getPosition(fixture.running)
        observations.push({
          readSeq: target.seq,
          expected,
          pillMatched,
          pillHidden: after?.jumpPillHidden,
          pillCount: after?.jumpPillCount,
          scrollTopBefore: Math.round(beforeWait.scrollTop * 100) / 100,
          scrollTopAfter: Math.round(row.scrollTop * 100) / 100,
          rowTop: Math.round(row.top * 10) / 10,
          boxBottom: Math.round(row.boxBottom * 10) / 10,
          gap: Math.round(row.gap * 10) / 10,
          serverSeen: server.seenThroughSeq,
          serverAnchor: server.anchor,
          ownerActive: server.ownerActive,
          elapsedMs: Date.now() - startedAt,
        })
        if (index === specs.length - 3) await progressShot(page, "before-pill-stuck-near-one-left.png")
      }
      console.log("UNREAD_PROGRESS_STEPS", JSON.stringify(observations))
      await progressShot(page, "before-read-11-of-12.png")
      assert.deepEqual(
        observations.map((item) => item.pillCount),
        specs.slice(0, -1).map((_, index) => `${specs.length - 1 - index} 条新消息 · `),
        `pill count did not decrement per read message ${JSON.stringify(observations)}`,
      )
      for (const item of observations) {
        assert.ok(Math.abs(item.scrollTopAfter - item.scrollTopBefore) <= 1, `count update moved scroll at seq ${item.readSeq}: ${JSON.stringify(item)}`)
        assert.ok(item.gap > 40, `reading updates must not jump to bottom: ${JSON.stringify(item)}`)
      }
      const last = specs[specs.length - 1]!
      await bringRowReadableNearBottom(page, last.seq)
      await sleep(900)
      const final = await visibleOf(page, "未读进度标记")
      const finalPosition = await getPosition(fixture.running)
      assert.equal(final?.jumpPillHidden, true, `pill hides after last unread is read ${JSON.stringify(final)}`)
      assert.equal(finalPosition.seenThroughSeq, last.seq, "server seenThroughSeq advances through the last read row")
      assert.ok(Number(final?.gap) > 40, `last message was read without jumping to bottom gap=${final?.gap}`)
      await progressShot(page, "before-final-after-read-last.png")
    } finally {
      await page.close()
    }
  } finally {
    await fixture.close()
  }
})

async function sendHomeKey(page: PageContext): Promise<void> {
  await page.devtools.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Home", code: "Home", windowsVirtualKeyCode: 36 }, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Home", code: "Home", windowsVirtualKeyCode: 36 }, page.sessionId)
}

async function bringRowFraction(page: PageContext, seq: number, fraction: number): Promise<void> {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const metrics = await rowMetricsOf(page, seq)
    if (metrics.top === null || metrics.height === null) throw new Error(`row ${seq} missing`)
    const targetTop = metrics.boxBottom - metrics.height * fraction
    const delta = metrics.top - targetTop
    if (Math.abs(delta) <= 5) return
    await wheelBy(page, Math.round(Math.max(-420, Math.min(420, delta))))
    await sleep(85)
  }
}

async function waitPillCount(page: PageContext, expected: number, timeoutMs = 3000): Promise<void> {
  await page.waitFor(`document.getElementById('jump-pill-count').textContent === '${expected} 条新消息 · '`, timeoutMs)
}

test("unread count ignores slivers, tops and fast skips, then tracks reads and live arrivals", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let page: PageContext | undefined
  try {
    const bottom = await readAtBottomAndLeave(fixture, DESKTOP_LIGHT)
    const { lastSeq, specs } = appendProgressUnread(fixture.running)
    page = await openTimeline(fixture.devtools, fixture.running, DESKTOP_LIGHT, 80)
    try {
      await page.waitFor(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).some((row) => row.dataset.seq === '${lastSeq}')`, 15_000)
      await sleep(650)
      assert.equal((await visibleOf(page, "未读进度标记"))?.jumpPillCount, "12 条新消息 · ", "initial count starts at 12")
      await sendHomeKey(page)
      await sleep(750)
      const atTop = await visibleOf(page, "未读进度标记")
      assert.equal(atTop?.jumpPillCount, "12 条新消息 · ", "scrolling to the top does not decrement unread messages")
      assert.equal((await getPosition(fixture.running)).seenThroughSeq, bottom.saved.seenThroughSeq, "top scroll keeps seen frozen")
      const first = specs[0]!.seq
      await bringRowFraction(page, first, 0.18)
      const sliver = await rowMetricsOf(page, first)
      assert.ok(Number(sliver.top) < Number(sliver.boxBottom) && Number(sliver.top) > Number(sliver.boxBottom) - Number(sliver.height) * 0.35, `row is a sliver ${JSON.stringify(sliver)}`)
      await sleep(520)
      assert.equal((await visibleOf(page, "未读进度标记"))?.jumpPillCount, "12 条新消息 · ", "a <50% sliver never counts as read")
      assert.equal((await getPosition(fixture.running)).seenThroughSeq, bottom.saved.seenThroughSeq, "sliver does not advance seenThroughSeq")
      await bringRowReadableNearBottom(page, first)
      const beforeWait = await rowMetricsOf(page, first)
      await waitPillCount(page, 11)
      const afterWait = await rowMetricsOf(page, first)
      assert.ok(Math.abs(Number(afterWait.scrollTop) - Number(beforeWait.scrollTop)) <= 1, "count update never scrolls the reader")
      await waitPosition(fixture.running, (position) => position.seenThroughSeq === first, 6_000)
      for (let index = 0; index < 4; index += 1) {
        await wheelBy(page, 280)
        await sleep(24)
      }
      await sleep(450)
      const afterBurst = await visibleOf(page, "未读进度标记")
      const burstServer = await getPosition(fixture.running)
      assert.equal(afterBurst?.jumpPillCount, "11 条新消息 · ", `fast skip does not drain skipped messages ${JSON.stringify(afterBurst)}`)
      assert.equal(burstServer.seenThroughSeq, first, "fast skip keeps the contiguous read boundary")
      assert.ok(Number(afterBurst?.gap) > 40, "fast skip did not hit bottom")
      const extraSession = openSession("main", { home: fixture.running.ctx.agentHome })
      const extraEvent = extraSession.append(makeAssistantMessage({ text: "未读进度标记 新增单条消息" }))
      const extra = extraEvent.seq
      extraSession.close()
      __resetAgentSessionCacheForTests()
      fixture.running.ctx.eventBus?.publish("events.append", { seq: extra })
      await page.waitFor(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).some((row) => row.dataset.seq === '${extra}')`, 10_000)
      await waitPillCount(page, 12)
      assert.equal((await getPosition(fixture.running)).seenThroughSeq, first, "live arrival does not advance seenThroughSeq")
      const next = specs[1]!.seq
      await bringRowReadableNearBottom(page, next)
      await waitPillCount(page, 11)
      await waitPosition(fixture.running, (position) => position.seenThroughSeq === next, 6_000)
      const readSecond = await rowMetricsOf(page, next)
      assert.ok(Number(readSecond.gap) > 40, `reading second row stays off bottom gap=${readSecond.gap}`)
      await progressShot(page, "after-threshold-read.png")
      await releaseIfOwner(fixture.running, await getPosition(fixture.running))
      await page.close()
      page = await openTimeline(fixture.devtools, fixture.running, DESKTOP_LIGHT, 80)
      await page.waitFor(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).some((row) => row.dataset.seq === '${extra}')`, 15_000)
      await sleep(650)
      const refreshed = await visibleOf(page, "未读进度标记")
      assert.equal(refreshed?.jumpPillCount, "11 条新消息 · ", "reload shows actual unread rows beyond seenThroughSeq")
      assert.equal(refreshed?.jumpPillHidden, false, "reload keeps unread pill")
      assert.equal((await getPosition(fixture.running)).seenThroughSeq, next, "reload does not advance seenThroughSeq")
      await progressShot(page, "after-reload-count.png")
    } finally {
      if (page) await page.close()
    }
  } finally {
    await fixture.close()
  }
})

test("hidden and offline views freeze unread count and resume decrementing only after active online reading", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let page: PageContext | undefined
  try {
    const bottom = await readAtBottomAndLeave(fixture, DESKTOP_LIGHT)
    const { lastSeq, specs } = appendProgressUnread(fixture.running)
    page = await openTimeline(fixture.devtools, fixture.running, DESKTOP_LIGHT, 80)
    try {
      await page.waitFor(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).some((row) => row.dataset.seq === '${lastSeq}')`, 15_000)
      await sleep(650)
      const first = specs[0]!.seq
      await hidePage(page)
      await bringRowReadableNearBottom(page, first)
      await sleep(650)
      const hiddenView = await visibleOf(page, "未读进度标记")
      assert.equal(hiddenView?.jumpPillCount, "12 条新消息 · ", "hidden reading never decrements unread")
      assert.equal((await getPosition(fixture.running)).seenThroughSeq, bottom.saved.seenThroughSeq, "hidden view keeps seen frozen")
      await showPage(page)
      await sleep(800)
      const returned = await visibleOf(page, "未读进度标记")
      assert.ok(Number(returned?.gap) > 60, `return restores last seen anchor gap=${returned?.gap}`)
      assert.equal(returned?.visibleNew, 0, "return keeps unread rows below fold")
      assert.equal(returned?.jumpPillCount, "12 条新消息 · ", "return restores full unread count")
      const afterReturn = await getPosition(fixture.running)
      assert.equal(afterReturn.revision, bottom.saved.revision, "return does not write")
      assert.equal(afterReturn.ownerActive, false, "return does not auto claim")
      await page.devtools.send("Network.enable", {}, page.sessionId)
      await page.devtools.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }, page.sessionId)
      await sleep(180)
      assert.equal(await page.evaluate<boolean>(`navigator.onLine`), false, "browser is offline")
      await bringRowReadableNearBottom(page, first)
      await sleep(650)
      const offlineView = await visibleOf(page, "未读进度标记")
      assert.equal(offlineView?.jumpPillCount, "12 条新消息 · ", "offline reading never decrements unread")
      assert.equal((await getPosition(fixture.running)).seenThroughSeq, bottom.saved.seenThroughSeq, "offline view keeps seen frozen")
      await progressShot(page, "after-offline-frozen.png")
      await page.devtools.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, page.sessionId)
      await page.waitFor(`navigator.onLine === true`, 4_000)
      await sleep(800)
      await bringRowReadableNearBottom(page, first)
      await waitPillCount(page, 11, 6_000)
      await waitPosition(fixture.running, (position) => position.seenThroughSeq === first && position.ownerActive === true, 8_000)
      const read = await rowMetricsOf(page, first)
      assert.ok(Number(read.gap) > 40, `online reading after offline stays off bottom gap=${read.gap}`)
      await progressShot(page, "after-online-read-first.png")
    } finally {
      if (page) await page.close()
    }
  } finally {
    await fixture.close()
  }
})

async function waitSeqRow(page: PageContext, seq: number, timeoutMs = 12_000): Promise<void> {
  await page.waitFor(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).some((row) => row.dataset.seq === '${seq}')`, timeoutMs)
}

async function visibleUnreadCount(page: PageContext, aboveSeq: number): Promise<number> {
  return await page.evaluate<number>(`(() => {
    const box = document.getElementById('timeline').getBoundingClientRect()
    return Array.from(document.querySelectorAll('#rows .row[data-seq]')).filter((row) => {
      const seq = Number(row.dataset.seq)
      if (seq <= ${aboveSeq}) return false
      const rect = row.getBoundingClientRect()
      return rect.height > 0.5 && rect.bottom > box.top + 0.5 && rect.top < box.bottom - 0.5
    }).length
  })()`)
}

test("owner reads sync count to a read-only follower and hand over ownership without overwriting", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let browserA: Browser | undefined
  let browserB: Browser | undefined
  let pageA: PageContext | undefined
  let pageB: PageContext | undefined
  try {
    browserA = await bootBrowser(fixture.scratch, "sync-a")
    browserB = await bootBrowser(fixture.scratch, "sync-b")
    const bottom = await readAtBottomAndLeave(fixture, DESKTOP_LIGHT, browserA.devtools)
    const six = appendUnread(fixture.running, "multi", 3)
    pageA = await openTimeline(browserA.devtools, fixture.running, DESKTOP_LIGHT)
    pageB = await openTimeline(browserB.devtools, fixture.running, MOBILE_DARK)
    await installProbe(pageB)
    await waitSeqRow(pageA, six, 15_000)
    await waitSeqRow(pageB, six, 15_000)
    await sleep(650)
    assert.equal((await visibleOf(pageA))?.jumpPillCount, "6 条新消息 · ", "A starts with 6 unread")
    assert.equal((await visibleOf(pageB, "未读新消息标记"))?.jumpPillCount, "6 条新消息 · ", "B starts with 6 unread")
    const extra = appendUnread(fixture.running, "multi-extra", 1)
    await waitSeqRow(pageA, extra)
    await waitSeqRow(pageB, extra)
    await waitPillCount(pageA, 8)
    await waitPillCount(pageB, 8)
    assert.equal((await getPosition(fixture.running)).seenThroughSeq, bottom.saved.seenThroughSeq, "rendering arrivals never advances seen")
    const probeBefore = await probeOf(pageB)
    assert.equal(probeBefore.puts.length + probeBefore.posts.length, 0, "follower renders without claiming or writing")
    const unreadSeqs = await pageA.evaluate<number[]>(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).map((row) => Number(row.dataset.seq)).filter((seq) => seq > ${bottom.saved.seenThroughSeq}).sort((a, b) => a - b)`)
    assert.ok(unreadSeqs.length >= 8, `unread sequence list ${JSON.stringify(unreadSeqs)}`)
    const firstSeq = unreadSeqs[0]!
    await bringRowReadableNearBottom(pageA, firstSeq)
    await waitPillCount(pageA, 7)
    await waitPosition(fixture.running, (position) => position.seenThroughSeq === firstSeq && position.ownerActive === true, 8_000)
    await waitPillCount(pageB, 7, 6_000)
    const viewB = await visibleOf(pageB, "未读新消息标记")
    assert.ok(Number(viewB?.gap) > 60, `follower count sync keeps its anchor gap=${viewB?.gap}`)
    assert.equal(viewB?.visibleNew, 0, "follower never shows unread rows prematurely")
    const probeAfterA = await probeOf(pageB)
    assert.equal(probeAfterA.puts.length + probeAfterA.posts.length, 0, "follower performs zero writes while following owner reads")
    await installProbe(pageA)
    const bOrigin = await originOf(pageB)
    const secondSeq = unreadSeqs[1]!
    await bringRowReadableNearBottom(pageB, secondSeq)
    await waitPillCount(pageB, 6)
    await waitPosition(fixture.running, (position) => position.seenThroughSeq === secondSeq && position.ownerId === bOrigin && position.ownerActive === true, 10_000)
    await waitPillCount(pageA, 6, 6_000)
    const probeA = await probeOf(pageA)
    assert.equal(probeA.puts.length + probeA.posts.length, 0, "demoted reader A writes nothing while B owns the scroll")
    const viewA = await visibleOf(pageA)
    assert.ok(Number(viewA?.gap) > 60, `A follows the shared count without jumping to bottom gap=${viewA?.gap}`)
    assert.equal(await visibleUnreadCount(pageA, secondSeq), 0, "A keeps remaining unread rows below fold")
    await progressShot(pageA, "after-multidevice-b-owner.png")
    await pageA.close()
    pageA = undefined
    const revision = (await getPosition(fixture.running)).revision
    pageA = await openTimeline(browserA.devtools, fixture.running, DESKTOP_DARK)
    await waitSeqRow(pageA, extra, 15_000)
    await sleep(700)
    const fresh = await visibleOf(pageA)
    assert.equal(fresh?.jumpPillCount, "6 条新消息 · ", "fresh reader tab restores the shared unread count")
    const afterFresh = await getPosition(fixture.running)
    assert.equal(afterFresh.revision, revision, "fresh reader tab does not write")
    assert.equal(afterFresh.seenThroughSeq, secondSeq, "fresh reader tab keeps shared seenThroughSeq")
    assert.equal(afterFresh.ownerId, bOrigin, "fresh reader tab does not steal ownership")
    await progressShot(pageA, "after-multidevice-fresh-reader.png")
  } finally {
    if (pageA) await pageA.close()
    if (pageB) await pageB.close()
    if (browserA) await browserA.close()
    if (browserB) await browserB.close()
    await fixture.close()
  }
})

test("mixed tool, focus, pending and partial rows count actual unread cards without drift", { timeout: 200_000 }, async () => {
  const fixture = await startFixture()
  let page: PageContext | undefined
  try {
    const bottom = await readAtBottomAndLeave(fixture, DESKTOP_LIGHT)
    const session = openSession("main", { home: fixture.running.ctx.agentHome })
    let last = 0
    try {
      last = session.append(makeUserMessage("混合未读标记 1 用户消息", undefined, "history")).seq
      last = session.append(makeToolCall({ callId: "mix-call-1", name: "read_file", args: { path: "/tmp/mixed.ts" } })).seq
      last = session.append(makeUserMessage("混合未读标记 hidden job", undefined, "job")).seq
      last = session.append(makeToolResult({ callId: "mix-call-1", name: "read_file", ok: true, output: "混合未读标记 工具输出" })).seq
      last = session.append(makeAssistantMessage({ text: "混合未读标记 3 普通回答" })).seq
      last = session.append(makeFocusNotice({ focusId: "foc-mix-1", kind: "done", title: "混合未读标记 4 Focus 更新", summary: "混合批处理摘要" })).seq
      last = session.append(makeUserMessage("混合未读标记 5 用户消息", undefined, "history")).seq
      last = session.append(makeAssistantMessage({ text: "混合未读标记 6 收尾回答" })).seq
    } finally {
      session.close()
    }
    fixture.running.ctx.eventBus?.publish("events.append", { seq: last })
    __resetAgentSessionCacheForTests()
    page = await openTimeline(fixture.devtools, fixture.running, DESKTOP_LIGHT, 80)
    try {
      await page.waitFor(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).some((row) => row.dataset.seq === '${last}')`, 15_000)
      await sleep(650)
      const rowsInfo = await page.evaluate<Array<{ seq: number; type: string; text: string }>>(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).map((row) => ({ seq: Number(row.dataset.seq), type: row.dataset.type || '', text: (row.textContent || '').slice(0, 120) })).filter((row) => row.seq > ${bottom.saved.seenThroughSeq}).sort((a, b) => a.seq - b.seq)`)
      const expected = rowsInfo.length
      assert.ok(expected >= 5, `mixed batch renders actual unread rows ${JSON.stringify(rowsInfo)}`)
      assert.ok(rowsInfo.some((row) => row.text.includes("工具输出")), "tool card is rendered")
      assert.ok(rowsInfo.some((row) => row.text.includes("Focus 更新")), "focus notice is rendered")
      const initial = await visibleOf(page, "混合未读标记")
      assert.equal(initial?.jumpPillCount, `${expected} 条新消息 · `, `mixed pill matches actual rendered unread rows ${JSON.stringify(rowsInfo)}`)
      assert.equal((await getPosition(fixture.running)).seenThroughSeq, bottom.saved.seenThroughSeq, "mixed batch does not advance seen")
      await page.evaluate(`(() => {
        const rows = document.getElementById('rows')
        const partial = document.createElement('div')
        partial.className = 'row row-agent row-partial'
        partial.dataset.seq = '900001'
        partial.textContent = '混合未读标记 partial 未落定'
        partial.id = 'mixed-partial'
        rows.appendChild(partial)
        const optimistic = document.createElement('div')
        optimistic.className = 'row row-user row-optimistic'
        optimistic.textContent = '混合未读标记 optimistic 待确认'
        optimistic.id = 'mixed-optimistic'
        rows.appendChild(optimistic)
        window.__ctrlReadingClampUnread()
        return true
      })()`)
      await sleep(160)
      assert.equal((await visibleOf(page, "混合未读标记"))?.jumpPillCount, `${expected + 1} 条新消息 · `, "partial is excluded while the optimistic pending row counts once")
      await page.evaluate(`(() => {
        const rows = document.getElementById('rows')
        const unread = Array.from(rows.querySelectorAll('.row[data-seq]')).filter((row) => Number(row.dataset.seq) > ${bottom.saved.seenThroughSeq})
        if (unread.length >= 2) rows.insertBefore(unread[1], unread[0])
        document.getElementById('mixed-partial').classList.remove('row-partial')
        return true
      })()`)
      await waitPillCount(page, expected + 2)
      await page.evaluate(`(() => {
        document.getElementById('mixed-partial')?.remove()
        document.getElementById('mixed-optimistic')?.remove()
        window.__ctrlReadingClampUnread()
        return true
      })()`)
      await waitPillCount(page, expected)
      assert.equal((await getPosition(fixture.running)).seenThroughSeq, bottom.saved.seenThroughSeq, "reorder, settle and removal never advance seen")
      const firstSeq = rowsInfo[0]!.seq
      await bringRowReadableNearBottom(page, firstSeq)
      await waitPillCount(page, expected - 1)
      await waitPosition(fixture.running, (position) => position.seenThroughSeq >= firstSeq, 6_000)
      assert.ok(Number((await rowMetricsOf(page, firstSeq)).gap) > 40, "mixed reading stays off bottom")
      await progressShot(page, "after-mixed-tool-focus-count.png")
    } finally {
      if (page) await page.close()
    }
  } finally {
    await fixture.close()
  }
})

test("unread decrement works across all four viewport and theme configs without overflow or errors", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let page: PageContext | undefined
  try {
    const errorsFrom = fixture.devtools.events.length
    for (const config of [DESKTOP_LIGHT, DESKTOP_DARK, MOBILE_LIGHT, MOBILE_DARK]) {
      const bottom = await readAtBottomAndLeave(fixture, config)
      const newest = appendUnread(fixture.running, `matrix-${config.label}`, 3)
      page = await openTimeline(fixture.devtools, fixture.running, config, 80)
      try {
        await waitSeqRow(page, newest, 15_000)
        await sleep(650)
        assert.equal((await visibleOf(page))?.jumpPillCount, "6 条新消息 · ", `${config.label} starts at 6`)
        const seqs = await page.evaluate<number[]>(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).map((row) => Number(row.dataset.seq)).filter((seq) => seq > ${bottom.saved.seenThroughSeq}).sort((a, b) => a - b)`)
        const firstSeq = seqs[0]!
        await bringRowReadableNearBottom(page, firstSeq)
        const before = await rowMetricsOf(page, firstSeq)
        await waitPillCount(page, 5)
        const after = await rowMetricsOf(page, firstSeq)
        assert.ok(Math.abs(Number(after.scrollTop) - Number(before.scrollTop)) <= 1, `${config.label} count update leaves scrollTop stable`)
        await waitPosition(fixture.running, (position) => position.seenThroughSeq === firstSeq && position.ownerActive === true, 8_000)
        const view = await visibleOf(page, "未读新消息标记")
        assert.ok(Number(view?.gap) > 40, `${config.label} reads without hitting bottom gap=${view?.gap}`)
        assert.equal(await page.evaluate<boolean>(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`), true, `${config.label} has no overflow`)
        await progressShot(page, `matrix-${config.label}-read5.png`)
      } finally {
        await page.close()
        page = undefined
        await sleep(200)
        await releaseIfOwner(fixture.running, await getPosition(fixture.running))
      }
    }
    assert.deepEqual(consoleErrors(fixture.devtools.events, errorsFrom), [], "all four configs stay console-clean")
  } finally {
    if (page) await page.close()
    await fixture.close()
  }
})

import assert from "node:assert/strict"
import { mkdir, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { openSession } from "../../src/engine/durable.ts"
import { makeAssistantMessage, makeUserMessage } from "../../src/engine/log.ts"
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

import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { openSession } from "../../src/engine/durable.ts"
import { makeAssistantMessage, makeUserMessage } from "../../src/engine/log.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"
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

interface Config {
  label: string
  viewport: Viewport
  scheme: "light" | "dark"
  dpr: number
}

interface Fixture {
  running: RunningServer
  devtools: Devtools
  scratch: string[]
  close: () => Promise<void>
}

interface Browser {
  devtools: Devtools
  close: () => Promise<void>
}

const DESKTOP_LIGHT: Config = { label: "desktop-light", viewport: { width: 1280, height: 900, mobile: false }, scheme: "light", dpr: 1 }
const DESKTOP_DARK: Config = { label: "desktop-dark", viewport: { width: 1280, height: 900, mobile: false }, scheme: "dark", dpr: 1 }
const MOBILE_LIGHT: Config = { label: "mobile-light", viewport: { width: 390, height: 844, mobile: true }, scheme: "light", dpr: 3 }
const MOBILE_DARK: Config = { label: "mobile-dark", viewport: { width: 390, height: 844, mobile: true }, scheme: "dark", dpr: 3 }
const SHOT_DIR = "/tmp/scroll-owner-shots"
const VISIBLE = `(() => {
  const timeline = document.getElementById('timeline')
  const rows = document.getElementById('rows')
  if (!timeline || !rows) return null
  const box = timeline.getBoundingClientRect()
  const nodes = Array.from(rows.querySelectorAll('.row[data-seq]'))
  let anchor = null
  let maxSeq = 0
  for (const node of nodes) {
    if (node.classList.contains('row-pending') || node.classList.contains('row-optimistic') || node.classList.contains('row-partial')) continue
    const seq = Number(node.dataset.seq)
    if (seq > maxSeq) maxSeq = seq
    const rect = node.getBoundingClientRect()
    if (rect.height <= 0.5 || rect.bottom <= box.top + 0.5 || rect.top >= box.bottom - 0.5) continue
    if (!anchor) anchor = { seq, offsetRatio: Math.max(0, Math.min(1, (box.top - rect.top) / rect.height)) }
  }
  const pill = document.getElementById('jump-pill')
  return {
    anchor,
    maxSeq,
    scrollTop: Math.round(timeline.scrollTop * 100) / 100,
    gap: Math.round((timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop) * 100) / 100,
    rows: nodes.length,
    booting: timeline.classList.contains('is-booting'),
    jumpPillHidden: Boolean(pill && pill.hidden),
  }
})()`
const PROBE_INSTALL = `(() => {
  window.__ownerProbe = { puts: [], posts: [] }
  const original = window.fetch.bind(window)
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input && input.url ? input.url : String(input)
    const method = init && init.method ? String(init.method).toUpperCase() : 'GET'
    if (url.includes('/reading-position')) {
      try {
        if (method === 'PUT') window.__ownerProbe.puts.push(JSON.parse(init.body))
        if (method === 'POST') window.__ownerProbe.posts.push(JSON.parse(init.body))
      } catch {}
    }
    return original(input, init)
  }
  return true
})()`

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
  const profile = await tempDir(scratch, `ctrl-owner-${label}-profile-`)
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
  const root = await tempDir(scratch, "ctrl-owner-root-")
  const workspace = await tempDir(scratch, "ctrl-owner-work-")
  const running = await startServer({ root, agent: "ownerpos", workspace, port: 0, host: "127.0.0.1", model: "fake-model", dream: false, closeTimeoutMs: 2_000, createLlm: () => idleLlm() })
  const session = openSession("main", { home: running.ctx.agentHome })
  for (let index = 1; index <= 70; index += 1) {
    session.append(makeUserMessage(`历史问题 ${index}`, undefined, "history"))
    session.append(makeAssistantMessage({ text: `历史回答 ${index}：${"锚点位置内容 ".repeat(4)}` }))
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

async function postAction(running: RunningServer, body: Record<string, unknown>, expect = 200): Promise<Record<string, any>> {
  const response = await fetch(`${running.url}/api/v1/agent/reading-position`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  })
  const text = await response.text()
  assert.equal(response.status, expect, text)
  return JSON.parse(text) as Record<string, any>
}

async function putPosition(running: RunningServer, body: Record<string, unknown>): Promise<Record<string, any>> {
  const response = await fetch(`${running.url}/api/v1/agent/reading-position`, {
    method: "PUT",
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
  const ownerId = `e2e-owner-reset:${tab}`
  const origin = { deviceId: "e2e-owner-reset", tabId: tab }
  const claimed = await postAction(running, { action: "claim", ownerId, anchor: null, atBottom: true, scrollRatio: null, origin })
  return await postAction(running, { action: "release", ownerId, ownerEpoch: claimed.ownerEpoch })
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

async function openBlockedTimeline(devtools: Devtools, running: RunningServer, config: Config, minRows = 80): Promise<PageContext> {
  const page = await openPage(devtools, running.url, { ...config.viewport, dpr: config.dpr }, config.scheme)
  await devtools.send("Network.enable", {}, page.sessionId)
  await devtools.send("Network.setBlockedURLs", { urls: ["*api/v1/stream*", "*stream?lastEventId*"] }, page.sessionId)
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= ${minRows}`, 25_000)
  await sleep(300)
  await page.waitFor(`document.body.dataset.conn === "polling"`, 10_000)
  return page
}

async function visibleOf(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(VISIBLE)
}

async function waitVisible(page: PageContext, predicate: (visible: Record<string, any>) => boolean, timeoutMs: number, label: string): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs
  let last: Record<string, any> | null = null
  while (Date.now() < deadline) {
    last = await visibleOf(page)
    if (last && predicate(last)) return last
    await sleep(70)
  }
  throw new Error(`${label} visible never matched: ${JSON.stringify(last)}`)
}

function anchorMatches(left: Record<string, any> | null | undefined, right: Record<string, any> | null | undefined, seqTol = 2, ratioTol = 0.2): boolean {
  if (!left || !right || !left.anchor || !right.anchor) return false
  const seqDelta = Math.abs(Number(left.anchor.seq) - Number(right.anchor.seq))
  const ratioDelta = Math.abs(Number(left.anchor.offsetRatio) - Number(right.anchor.offsetRatio))
  return Number.isFinite(seqDelta) && Number.isFinite(ratioDelta) && seqDelta <= seqTol && ratioDelta <= ratioTol
}

async function waitFollow(page: PageContext, running: RunningServer, predicate: (position: Record<string, any>) => boolean, timeoutMs = 8_000): Promise<{ saved: Record<string, any>; visible: Record<string, any> }> {
  const deadline = Date.now() + timeoutMs
  let saved: Record<string, any> | null = null
  let visible: Record<string, any> | null = null
  while (Date.now() < deadline) {
    saved = await getPosition(running)
    visible = await visibleOf(page)
    if (predicate(saved) && visible && !visible.booting && Number(visible.gap) > 30 && anchorMatches(saved, visible, 2, 0.2)) return { saved, visible }
    await sleep(70)
  }
  throw new Error(`follow never matched: saved=${JSON.stringify(saved)} visible=${JSON.stringify(visible)}`)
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
    await sleep(60)
  }
}

async function touchDrag(page: PageContext, fromFraction: number, toFraction: number, steps = 12, stepMs = 14): Promise<void> {
  const rect = await timelineRect(page)
  const startY = Math.round(rect.top + rect.height * fromFraction)
  const endY = Math.round(rect.top + rect.height * toFraction)
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: rect.x, y: startY, id: 1, radiusX: 4, radiusY: 4, force: 1 }] }, page.sessionId)
  for (let step = 1; step <= steps; step += 1) {
    const y = Math.round(startY + ((endY - startY) * step) / steps)
    await page.devtools.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: rect.x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] }, page.sessionId)
    await sleep(stepMs)
  }
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
}

async function scrollUpTrusted(page: PageContext, config: Config, fast = false): Promise<void> {
  if (config.viewport.mobile) {
    if (fast) await touchDrag(page, 0.2, 0.75, 5, 8)
    else {
      await touchDrag(page, 0.18, 0.82)
      await sleep(140)
    }
  } else if (fast) await wheelBy(page, -360, 2)
  else await wheelBy(page, -520, 4)
  await sleep(fast ? 40 : 120)
}

async function sendEndKey(page: PageContext): Promise<void> {
  await page.devtools.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "End", code: "End", windowsVirtualKeyCode: 35 }, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: "End", code: "End", windowsVirtualKeyCode: 35 }, page.sessionId)
}

async function originOf(page: PageContext): Promise<string> {
  return await page.evaluate<string>(`(() => {
    const device = localStorage.getItem('ctrl.deviceId.v1') || ''
    const tab = sessionStorage.getItem('ctrl.tabId.v1') || ''
    return device + ':' + tab
  })()`)
}

async function installProbe(page: PageContext): Promise<void> {
  await page.evaluate(PROBE_INSTALL)
}

async function probeOf(page: PageContext): Promise<{ puts: any[]; posts: any[] }> {
  return await page.evaluate<{ puts: any[]; posts: any[] }>(`JSON.parse(JSON.stringify(window.__ownerProbe))`)
}

async function clearProbe(page: PageContext): Promise<void> {
  await page.evaluate(`(() => { window.__ownerProbe.puts.length = 0; window.__ownerProbe.posts.length = 0; return true })()`)
}

async function shot(page: PageContext, name: string): Promise<void> {
  await page.screenshot(path.join(SHOT_DIR, name))
}

async function forceVisible(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    return true
  })()`)
}

async function activate(page: PageContext): Promise<void> {
  await page.devtools.send("Target.activateTarget", { targetId: page.targetId })
}

async function assertClean(page: PageContext, devtools: Devtools, from: number, label: string): Promise<void> {
  const overflow = await page.evaluate<number>(`document.documentElement.scrollWidth - document.documentElement.clientWidth`)
  assert.ok(overflow <= 0, `${label} horizontal overflow ${overflow}`)
  assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console errors`)
}

async function staleEpochPut(running: RunningServer, position: Record<string, any>, anchorSeq: number): Promise<{ status: number; json: any }> {
  const body = {
    ownerId: position.ownerId,
    ownerEpoch: position.ownerEpoch,
    anchor: { seq: anchorSeq, offsetRatio: 0.4 },
    atBottom: false,
    scrollRatio: 0.3,
    origin: { deviceId: position.origin.deviceId, tabId: position.origin.tabId },
  }
  const response = await fetch(`${running.url}/api/v1/agent/reading-position`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(5_000) })
  return { status: response.status, json: await response.json() }
}

async function writeStalePending(page: PageContext, anchorSeq: number, revision: number): Promise<void> {
  await page.evaluate(`(() => {
    const stale = {
      sessionId: 'main',
      revision: ${revision},
      anchor: { seq: ${anchorSeq}, offsetRatio: 0.5 },
      atBottom: false,
      scrollRatio: 0.2,
      updatedAt: new Date(Date.now() - 3600000).toISOString(),
      origin: { deviceId: localStorage.getItem('ctrl.deviceId.v1') || '', tabId: sessionStorage.getItem('ctrl.tabId.v1') || '' },
      pending: true,
    }
    localStorage.setItem('ctrl.readingPosition.v1', JSON.stringify(stale))
    return true
  })()`)
}

async function reloadAndWait(page: PageContext, minRows = 60): Promise<void> {
  await page.devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= ${minRows}`, 25_000)
  await sleep(2_600)
}

async function staleCacheReloadCase(fixture: Fixture, config: Config): Promise<void> {
  const base = await resetPosition(fixture.running)
  const page = await openTimeline(fixture.devtools, fixture.running, config)
  try {
    await page.waitFor(`document.body.dataset.conn === "live"`, 10_000)
    const id = await originOf(page)
    await waitPosition(fixture.running, (position) => position.ownerId === id && position.ownerActive === true, 5_000)
    for (let round = 0; round < 3; round += 1) {
      const before = await visibleOf(page)
      assert.ok(Number(before.gap) <= 1, `${config.label} starts at bottom round ${round}`)
      await writeStalePending(page, 20, 0)
      await reloadAndWait(page)
      const after = await visibleOf(page)
      const server = await getPosition(fixture.running)
      assert.ok(Number(after.gap) <= 1, `${config.label} reload ${round} stayed at bottom gap=${after.gap}`)
      assert.ok(Number(after.maxSeq) - Number(after.anchor?.seq || 0) <= 15, `${config.label} reload ${round} stayed on newest messages seq=${after.anchor?.seq} max=${after.maxSeq}`)
      assert.equal(server.revision, base.revision, `${config.label} reload ${round} never overwrote shared position`)
      assert.equal(server.atBottom, true, `${config.label} reload ${round} kept atBottom`)
      await shot(page, `01-stale-reload-${config.label}-${round}.png`)
    }
  } finally {
    await page.close()
  }
}

test("stale pending local cache never reloads old messages or overwrites a newer server cursor", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  try {
    await staleCacheReloadCase(fixture, DESKTOP_LIGHT)
    await staleCacheReloadCase(fixture, MOBILE_DARK)
  } finally {
    await fixture.close()
  }
})

async function firstOwnerCase(a: PageContext, b: PageContext, fixture: Fixture, configA: Config): Promise<Record<string, any>> {
  const base = await getPosition(fixture.running)
  const aId = await originOf(a)
  const bId = await originOf(b)
  await installProbe(a)
  await installProbe(b)
  await scrollUpTrusted(a, configA)
  const savedA = await waitFollow(a, fixture.running, (position) => position.revision > base.revision && position.ownerId === aId && position.atBottom === false && Boolean(position.anchor))
  await waitFollow(b, fixture.running, (position) => position.revision >= savedA.saved.revision && position.ownerId === aId)
  const bProbe = await probeOf(b)
  assert.equal(bProbe.puts.length, 0, "reader B never PUT while following A")
  assert.equal(bProbe.posts.length, 0, "reader B never claimed while following A")
  await shot(a, "02-a-owner-scrolled.png")
  await shot(b, "03-b-reader-followed.png")
  return { savedA: savedA.saved, aId, bId }
}

async function switchOwnerCase(a: PageContext, b: PageContext, fixture: Fixture, configB: Config, savedA: Record<string, any>): Promise<Record<string, any>> {
  const epochA = savedA.ownerEpoch
  await clearProbe(a)
  await clearProbe(b)
  await scrollUpTrusted(b, configB)
  const savedB = await waitFollow(b, fixture.running, (position) => position.ownerId !== savedA.ownerId && position.ownerEpoch > epochA && position.atBottom === false && Boolean(position.anchor))
  await waitFollow(a, fixture.running, (position) => position.ownerId === savedB.saved.ownerId && position.revision >= savedB.saved.revision)
  await sleep(1_200)
  const aProbe = await probeOf(a)
  assert.equal(aProbe.puts.length, 0, "demoted A stopped writing after B took ownership")
  const bProbe = await probeOf(b)
  assert.ok(bProbe.puts.length >= 1, "new owner B wrote its own position")
  const stale = await staleEpochPut(fixture.running, savedA, Math.max(1, Number(savedA.anchor.seq) - 6))
  assert.equal(stale.status, 409, `stale A epoch write rejected: ${JSON.stringify(stale.json)}`)
  assert.equal(stale.json.reason, "stale-owner")
  const after = await getPosition(fixture.running)
  assert.equal(after.ownerId, savedB.saved.ownerId, "server owner stayed with B")
  assert.ok(after.revision >= savedB.saved.revision, "stale A write did not move server cursor backwards")
  assert.ok(anchorMatches(savedB.visible, after, 2, 0.2), "server cursor stayed at B anchor after stale write")
  await shot(b, "04-b-owner-scrolled.png")
  await shot(a, "05-a-demoted-followed.png")
  return savedB.saved
}

async function debounceRaceCase(a: PageContext, b: PageContext, fixture: Fixture, configA: Config, configB: Config, prior: Record<string, any>): Promise<void> {
  const bId = prior.ownerId
  const bEpoch = prior.ownerEpoch
  const raceBase = prior.revision
  await scrollUpTrusted(a, configA, true)
  await waitPosition(fixture.running, (position) => position.ownerId !== bId && position.ownerEpoch > bEpoch, 5_000)
  await scrollUpTrusted(b, configB, true)
  const raced = await waitPosition(fixture.running, (position) => position.ownerId === bId && position.ownerEpoch > bEpoch && position.revision > raceBase, 8_000)
  await sleep(1_500)
  const final = await getPosition(fixture.running)
  assert.equal(final.ownerId, bId, "fast B claim kept ownership over A pending debounce")
  assert.ok(final.ownerEpoch >= raced.ownerEpoch, "owner epoch stayed monotonic")
  assert.ok(anchorMatches(final, await visibleOf(b), 2, 0.2), "B visible anchor matches final shared cursor")
  const aVisible = await waitVisible(a, (visible) => anchorMatches(final, visible, 2, 0.2), 5_000, "A follow after B race")
  assert.ok(anchorMatches(final, aVisible, 2, 0.2), "A followed B after losing debounce race")
}

test("A owner scroll, B reader follows without writing, then B human scroll atomically preempts and stale epoch is rejected", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let aBrowser: Browser | undefined
  let bBrowser: Browser | undefined
  let a: PageContext | undefined
  let b: PageContext | undefined
  try {
    await resetPosition(fixture.running)
    aBrowser = await bootBrowser(fixture.scratch, "a")
    bBrowser = await bootBrowser(fixture.scratch, "b")
    const fromA = aBrowser.devtools.events.length
    const fromB = bBrowser.devtools.events.length
    a = await openTimeline(aBrowser.devtools, fixture.running, DESKTOP_LIGHT)
    await a.waitFor(`document.body.dataset.conn === "live"`, 10_000)
    const aId = await originOf(a)
    await waitPosition(fixture.running, (position) => position.ownerId === aId && position.ownerActive === true, 5_000)
    b = await openTimeline(bBrowser.devtools, fixture.running, MOBILE_DARK)
    await b.waitFor(`document.body.dataset.conn === "live"`, 10_000)
    const first = await firstOwnerCase(a, b, fixture, DESKTOP_LIGHT)
    const savedB = await switchOwnerCase(a, b, fixture, MOBILE_DARK, first.savedA)
    await debounceRaceCase(a, b, fixture, DESKTOP_LIGHT, MOBILE_DARK, savedB)
    await assertClean(a, aBrowser.devtools, fromA, "desktop A")
    await assertClean(b, bBrowser.devtools, fromB, "mobile B")
  } finally {
    if (a) await a.close().catch(() => {})
    if (b) await b.close().catch(() => {})
    if (aBrowser) await aBrowser.close().catch(() => {})
    if (bBrowser) await bBrowser.close().catch(() => {})
    await fixture.close()
  }
})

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

async function leaseTakeoverCase(a: PageContext, b: PageContext, fixture: Fixture, configB: Config, aId: string, bId: string): Promise<Record<string, any>> {
  const base = await getPosition(fixture.running)
  await scrollUpTrusted(a, DESKTOP_DARK)
  const owned = await waitFollow(a, fixture.running, (position) => position.ownerId === aId && position.revision > base.revision && position.atBottom === false && Boolean(position.anchor))
  await waitFollow(b, fixture.running, (position) => position.ownerId === aId && position.revision >= owned.saved.revision)
  await hidePage(a)
  const taken = await waitPosition(fixture.running, (position) => position.ownerId === bId && position.ownerEpoch > owned.saved.ownerEpoch && position.ownerActive === true, 18_000)
  await showPage(a)
  await sleep(400)
  await clearProbe(a)
  await scrollUpTrusted(b, configB, true)
  const moved = await waitFollow(b, fixture.running, (position) => position.ownerId === bId && position.ownerEpoch >= taken.ownerEpoch && position.atBottom === false && Boolean(position.anchor) && (position.origin.deviceId !== owned.saved.origin.deviceId || position.revision > taken.revision))
  await waitFollow(a, fixture.running, (position) => position.ownerId === bId && position.revision >= moved.saved.revision)
  assert.equal((await probeOf(a)).puts.length, 0, "returned hidden A stayed read-only after lease takeover")
  return { owned: owned.saved, taken, moved: moved.saved }
}

test("hidden owner stops heartbeating until lease expiry, visible B takes over, returning A becomes reader", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let aBrowser: Browser | undefined
  let bBrowser: Browser | undefined
  let a: PageContext | undefined
  let b: PageContext | undefined
  try {
    await resetPosition(fixture.running)
    aBrowser = await bootBrowser(fixture.scratch, "a")
    bBrowser = await bootBrowser(fixture.scratch, "b")
    const fromA = aBrowser.devtools.events.length
    const fromB = bBrowser.devtools.events.length
    a = await openTimeline(aBrowser.devtools, fixture.running, DESKTOP_DARK)
    await a.waitFor(`document.body.dataset.conn === "live"`, 10_000)
    const aId = await originOf(a)
    await waitPosition(fixture.running, (position) => position.ownerId === aId && position.ownerActive === true, 5_000)
    b = await openTimeline(bBrowser.devtools, fixture.running, MOBILE_LIGHT)
    await b.waitFor(`document.body.dataset.conn === "live"`, 10_000)
    const bId = await originOf(b)
    await installProbe(a)
    const result = await leaseTakeoverCase(a, b, fixture, MOBILE_LIGHT, aId, bId)
    await shot(a, "06-a-returned-reader.png")
    await shot(b, "07-b-lease-takeover.png")
    assert.ok(result.taken.ownerEpoch > result.owned.ownerEpoch, "B takeover incremented epoch")
    await assertClean(a, aBrowser.devtools, fromA, "desktop dark A")
    await assertClean(b, bBrowser.devtools, fromB, "mobile light B")
  } finally {
    if (a) await a.close().catch(() => {})
    if (b) await b.close().catch(() => {})
    if (aBrowser) await aBrowser.close().catch(() => {})
    if (bBrowser) await bBrowser.close().catch(() => {})
    await fixture.close()
  }
})

async function appendEvent(running: RunningServer, marker: string): Promise<void> {
  const session = openSession("main", { home: running.ctx.agentHome })
  const appended = session.append(makeAssistantMessage({ text: marker }))
  session.close()
  running.ctx.eventBus?.publish("events.append", { seq: appended.seq })
}

async function detachedBottomCase(a: PageContext, b: PageContext, fixture: Fixture): Promise<Record<string, any>> {
  const base = await getPosition(fixture.running)
  const aId = await originOf(a)
  await scrollUpTrusted(a, DESKTOP_LIGHT)
  const saved = await waitFollow(a, fixture.running, (position) => position.revision > base.revision && position.ownerId === aId && position.atBottom === false && Boolean(position.anchor))
  await waitFollow(b, fixture.running, (position) => position.revision >= saved.saved.revision && position.ownerId === aId)
  const marker1 = `owner-detached-append-${Date.now()}`
  await appendEvent(fixture.running, marker1)
  const text1 = `Array.from(document.querySelectorAll('#rows .row')).some((row) => row.textContent.includes(${JSON.stringify(marker1)}))`
  await Promise.all([a.waitFor(text1, 8_000), b.waitFor(text1, 8_000)])
  await sleep(700)
  const detachedA = await visibleOf(a)
  const detachedB = await visibleOf(b)
  assert.ok(Number(detachedA.gap) > 60 && Number(detachedB.gap) > 60, "detached owner append did not pull either end to bottom")
  assert.ok(anchorMatches(saved.saved, detachedA, 2, 0.2) && anchorMatches(saved.saved, detachedB, 2, 0.2), "both ends stayed on detached anchor")
  const stayed = await getPosition(fixture.running)
  assert.equal(stayed.atBottom, false, "detached owner did not auto-write bottom")
  await sendEndKey(a)
  const bottom = await waitPosition(fixture.running, (position) => position.ownerId === aId && position.atBottom === true, 6_000)
  await waitVisible(a, (visible) => Number(visible.gap) <= 1, 4_000, "A back at bottom")
  await waitVisible(b, (visible) => Number(visible.gap) <= 1, 4_000, "B bottom follow")
  const marker2 = `owner-bottom-append-${Date.now()}`
  await appendEvent(fixture.running, marker2)
  const text2 = `Array.from(document.querySelectorAll('#rows .row')).some((row) => row.textContent.includes(${JSON.stringify(marker2)}))`
  await Promise.all([a.waitFor(text2, 8_000), b.waitFor(text2, 8_000)])
  await sleep(600)
  const bottomA = await visibleOf(a)
  const bottomB = await visibleOf(b)
  assert.ok(Number(bottomA.gap) <= 1 && Number(bottomB.gap) <= 1, "owner atBottom append followed on both ends")
  await shot(a, "08-owner-bottom-follow-a.png")
  await shot(b, "09-owner-bottom-follow-b.png")
  return { saved: saved.saved, bottom, marker1, marker2 }
}

test("owner detached does not pull anyone on new messages while owner atBottom append follows on both ends", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let aBrowser: Browser | undefined
  let bBrowser: Browser | undefined
  let a: PageContext | undefined
  let b: PageContext | undefined
  try {
    await resetPosition(fixture.running)
    aBrowser = await bootBrowser(fixture.scratch, "a")
    bBrowser = await bootBrowser(fixture.scratch, "b")
    const fromA = aBrowser.devtools.events.length
    const fromB = bBrowser.devtools.events.length
    a = await openTimeline(aBrowser.devtools, fixture.running, DESKTOP_LIGHT)
    await a.waitFor(`document.body.dataset.conn === "live"`, 10_000)
    const aId = await originOf(a)
    await waitPosition(fixture.running, (position) => position.ownerId === aId && position.ownerActive === true, 5_000)
    b = await openTimeline(bBrowser.devtools, fixture.running, MOBILE_DARK)
    await b.waitFor(`document.body.dataset.conn === "live"`, 10_000)
    await detachedBottomCase(a, b, fixture)
    await assertClean(a, aBrowser.devtools, fromA, "desktop A")
    await assertClean(b, bBrowser.devtools, fromB, "mobile B")
  } finally {
    if (a) await a.close().catch(() => {})
    if (b) await b.close().catch(() => {})
    if (aBrowser) await aBrowser.close().catch(() => {})
    if (bBrowser) await bBrowser.close().catch(() => {})
    await fixture.close()
  }
})

async function staleBroadcastCase(a: PageContext, b: PageContext, fixture: Fixture, oldPos: Record<string, any>): Promise<void> {
  const beforeB = await visibleOf(b)
  const beforeServer = await getPosition(fixture.running)
  const fake = {
    sessionId: "main",
    revision: beforeServer.revision,
    anchor: { seq: 12, offsetRatio: 0.25 },
    atBottom: false,
    scrollRatio: 0.1,
    updatedAt: new Date().toISOString(),
    origin: oldPos.origin,
    ownerId: oldPos.ownerId,
    ownerEpoch: oldPos.ownerEpoch,
    ownerSince: new Date().toISOString(),
    ownerHeartbeatAt: new Date().toISOString(),
    ownerLeaseExpiresAt: new Date(Date.now() + 60000).toISOString(),
    ownerActive: true,
  }
  await a.evaluate(`(() => {
    const channel = new BroadcastChannel('ctrl.reading.position')
    channel.postMessage({ type: 'reading.position', position: ${JSON.stringify(fake)}, broadcastAt: Date.now() })
    channel.close()
    return true
  })()`)
  await sleep(700)
  const afterB = await visibleOf(b)
  assert.ok(Math.abs(Number(afterB.scrollTop) - Number(beforeB.scrollTop)) <= 1, "stale epoch broadcast did not move B")
  const afterServer = await getPosition(fixture.running)
  assert.equal(afterServer.ownerId, beforeServer.ownerId, "stale epoch broadcast did not change owner")
  assert.equal(afterServer.revision, beforeServer.revision, "stale epoch broadcast did not change revision")
}

test("same-profile tabs switch ownership through BroadcastChannel with SSE blocked and ignore stale epoch frames", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let browser: Browser | undefined
  let a: PageContext | undefined
  let b: PageContext | undefined
  try {
    await resetPosition(fixture.running)
    browser = await bootBrowser(fixture.scratch, "shared")
    const from = browser.devtools.events.length
    a = await openTimeline(browser.devtools, fixture.running, DESKTOP_LIGHT)
    await a.waitFor(`document.body.dataset.conn === "live"`, 10_000)
    const aId = await originOf(a)
    await waitPosition(fixture.running, (position) => position.ownerId === aId && position.ownerActive === true, 5_000)
    b = await openBlockedTimeline(browser.devtools, fixture.running, DESKTOP_DARK)
    const bId = await originOf(b)
    await forceVisible(a)
    await forceVisible(b)
    await installProbe(b)
    const base = await getPosition(fixture.running)
    await activate(a)
    await scrollUpTrusted(a, DESKTOP_LIGHT)
    const savedA = await waitFollow(a, fixture.running, (position) => position.revision > base.revision && position.ownerId === aId && position.atBottom === false)
    await waitVisible(b, (visible) => anchorMatches(savedA.saved, visible, 2, 0.2), 5_000, "blocked B Broadcast follow")
    assert.equal((await probeOf(b)).puts.length, 0, "blocked reader B wrote nothing while following A")
    await clearProbe(b)
    await activate(b)
    await scrollUpTrusted(b, DESKTOP_DARK)
    const savedB = await waitFollow(b, fixture.running, (position) => position.ownerId === bId && position.ownerEpoch > savedA.saved.ownerEpoch && position.atBottom === false)
    await waitFollow(a, fixture.running, (position) => position.ownerId === bId && position.revision >= savedB.saved.revision)
    assert.ok((await probeOf(b)).puts.length >= 1, "B wrote as new owner")
    await staleBroadcastCase(a, b, fixture, savedA.saved)
    await shot(b, "10-same-profile-b-owner.png")
    await shot(a, "11-same-profile-a-follower.png")
    await assertClean(b, browser.devtools, from, "shared browser")
  } finally {
    if (a) await a.close().catch(() => {})
    if (b) await b.close().catch(() => {})
    if (browser) await browser.close().catch(() => {})
    await fixture.close()
  }
})

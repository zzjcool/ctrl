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
  scratch: string[]
  close: () => Promise<void>
}

const DESKTOP_LIGHT: Config = { label: "desktop-light", viewport: { width: 1280, height: 900, mobile: false }, scheme: "light", dpr: 1 }
const DESKTOP_DARK: Config = { label: "desktop-dark", viewport: { width: 1280, height: 900, mobile: false }, scheme: "dark", dpr: 1 }
const MOBILE_DARK: Config = { label: "mobile-dark", viewport: { width: 390, height: 844, mobile: true }, scheme: "dark", dpr: 3 }

const SHOT_DIR = "/tmp/scroll-sync-live-shots"

const VISIBLE = `(() => {
  const timeline = document.getElementById('timeline')
  const rows = document.getElementById('rows')
  if (!timeline || !rows) return null
  const box = timeline.getBoundingClientRect()
  const nodes = Array.from(rows.querySelectorAll('.row[data-seq]'))
  let anchor = null
  for (const node of nodes) {
    if (node.classList.contains('row-pending') || node.classList.contains('row-optimistic') || node.classList.contains('row-partial')) continue
    const rect = node.getBoundingClientRect()
    if (rect.height <= 0.5 || rect.bottom <= box.top + 0.5 || rect.top >= box.bottom - 0.5) continue
    anchor = { seq: Number(node.dataset.seq), offsetRatio: Math.max(0, Math.min(1, (box.top - rect.top) / rect.height)) }
    break
  }
  const pill = document.getElementById('jump-pill')
  return {
    anchor,
    scrollTop: timeline.scrollTop,
    gap: timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop,
    rows: nodes.length,
    booting: timeline.classList.contains('is-booting'),
    jumpPillHidden: Boolean(pill && pill.hidden),
  }
})()`

const PROBE_INSTALL = `(() => {
  window.__liveProbe = { eventPolls: [], readingPuts: [], readingGets: [] }
  const original = window.fetch.bind(window)
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input && input.url ? input.url : String(input)
    const method = init && init.method ? String(init.method).toUpperCase() : 'GET'
    const stamp = Date.now()
    if (url.includes('/api/v1/agent/events?') && method === 'GET') window.__liveProbe.eventPolls.push(stamp)
    if (url.includes('/api/v1/agent/reading-position') && method === 'PUT') window.__liveProbe.readingPuts.push(stamp)
    if (url.includes('/api/v1/agent/reading-position') && method === 'GET') window.__liveProbe.readingGets.push(stamp)
    return original(input, init)
  }
  return true
})()`

const HIDE_DOCUMENT = `(() => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
  document.dispatchEvent(new Event('visibilitychange'))
  return true
})()`

const SHOW_DOCUMENT = `(() => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  document.dispatchEvent(new Event('visibilitychange'))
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
  const profile = await tempDir(scratch, `ctrl-readpos-live-${label}-profile-`)
  const port = await freePort()
  const chrome = spawnChrome(profile, port, [
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
  ])
  const devtools = await connect(await waitForSocket(port))
  return {
    devtools,
    close: async () => {
      devtools.close()
      await closeChrome(chrome)
    },
  }
}

async function seedFixture(running: RunningServer, pairs: number): Promise<void> {
  const session = openSession("main", { home: running.ctx.agentHome })
  for (let index = 1; index <= pairs; index += 1) {
    session.append(makeUserMessage(`历史问题 ${index}`, undefined, "history"))
    session.append(makeAssistantMessage({ text: `历史回答 ${index}：${"锚点位置内容 ".repeat(5)}` }))
    if (index === 5) session.append(makeUserMessage("后台任务隐藏事件", undefined, "job"))
  }
}

async function startFixture(): Promise<Fixture> {
  const scratch: string[] = []
  const root = await tempDir(scratch, "ctrl-readpos-live-root-")
  const workspace = await tempDir(scratch, "ctrl-readpos-live-work-")
  const running = await startServer({
    root,
    workspace,
    port: 0,
    host: "127.0.0.1",
    agent: "readposlive",
    model: "fake-model",
    dream: false,
    closeTimeoutMs: 2_000,
    createLlm: () => idleLlm(),
  })
  await seedFixture(running, 90)
  return {
    running,
    scratch,
    close: async () => {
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
  return await putPosition(running, {
    anchor: null,
    atBottom: true,
    scrollRatio: null,
    origin: { deviceId: "e2e-live-reset", tabId: `reset-${Date.now()}-${Math.random().toString(36).slice(2)}` },
  })
}

async function waitPosition(
  running: RunningServer,
  predicate: (position: Record<string, any>) => boolean,
  timeoutMs = 8_000,
): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs
  let last: Record<string, any> = {}
  while (Date.now() < deadline) {
    last = await getPosition(running)
    if (predicate(last)) return last
    await sleep(80)
  }
  throw new Error(`reading position never matched: ${JSON.stringify(last)}`)
}

async function visibleOf(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(VISIBLE)
}

async function waitVisible(
  page: PageContext,
  predicate: (visible: Record<string, any>) => boolean,
  timeoutMs: number,
  label: string,
): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs
  let last: Record<string, any> | null = null
  while (Date.now() < deadline) {
    last = await visibleOf(page)
    if (last && predicate(last)) return last
    await sleep(70)
  }
  throw new Error(`${label} visible never matched: ${JSON.stringify(last)}`)
}

async function openTimeline(devtools: Devtools, running: RunningServer, config: Config, minRows = 80): Promise<PageContext> {
  const page = await openPage(devtools, running.url, config.viewport, config.scheme)
  if (config.dpr !== 1) {
    await devtools.send("Emulation.setDeviceMetricsOverride", {
      width: config.viewport.width,
      height: config.viewport.height,
      deviceScaleFactor: config.dpr,
      mobile: config.viewport.mobile,
    }, page.sessionId)
  }
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= ${minRows}`, 25_000)
  await sleep(220)
  return page
}

async function openBlockedTimeline(devtools: Devtools, running: RunningServer, config: Config, minRows = 80): Promise<PageContext> {
  const page = await openPage(devtools, running.url, config.viewport, config.scheme)
  await devtools.send("Network.enable", {}, page.sessionId)
  await devtools.send("Network.setBlockedURLs", { urls: ["*api/v1/stream*"] }, page.sessionId)
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= ${minRows}`, 25_000)
  await sleep(220)
  await page.waitFor(`document.body.dataset.conn === "polling"`, 8_000)
  return page
}

async function reloadTimeline(page: PageContext, minRows = 80): Promise<void> {
  await page.devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= ${minRows}`, 25_000)
  await sleep(360)
}

async function waitStreamLive(page: PageContext, timeoutMs = 10_000): Promise<void> {
  await page.waitFor(`document.body.dataset.conn === "live"`, timeoutMs)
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
    await page.devtools.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: rect.x,
      y: rect.y,
      deltaX: 0,
      deltaY,
      buttons: 0,
    }, page.sessionId)
    await sleep(60)
  }
}

async function touchDrag(page: PageContext, fromFraction: number, toFraction: number, steps = 14): Promise<void> {
  const rect = await timelineRect(page)
  const startY = Math.round(rect.top + rect.height * fromFraction)
  const endY = Math.round(rect.top + rect.height * toFraction)
  await page.devtools.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: rect.x, y: startY, id: 1, radiusX: 4, radiusY: 4, force: 1 }],
  }, page.sessionId)
  for (let step = 1; step <= steps; step += 1) {
    const y = Math.round(startY + ((endY - startY) * step) / steps)
    await page.devtools.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: rect.x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }],
    }, page.sessionId)
    await sleep(16)
  }
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
}

async function scrollUpTrusted(page: PageContext, config: Config): Promise<void> {
  if (config.viewport.mobile) {
    for (let index = 0; index < 2; index += 1) {
      await touchDrag(page, 0.18, 0.82)
      await sleep(140)
    }
  } else {
    await wheelBy(page, -520, 4)
  }
  await sleep(120)
}

async function scrollUpSmall(page: PageContext, config: Config): Promise<void> {
  if (config.viewport.mobile) {
    await touchDrag(page, 0.25, 0.65)
    await sleep(140)
  } else {
    await wheelBy(page, -320, 2)
  }
  await sleep(120)
}

async function sendEndKey(page: PageContext): Promise<void> {
  await page.devtools.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "End", code: "End", windowsVirtualKeyCode: 35 }, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: "End", code: "End", windowsVirtualKeyCode: 35 }, page.sessionId)
}

async function shot(page: PageContext, name: string): Promise<void> {
  await page.screenshot(path.join(SHOT_DIR, name))
}

async function scrollAndSave(page: PageContext, running: RunningServer, config: Config, baseRevision: number, timeoutMs = 9_000, small = false): Promise<Record<string, any>> {
  if (small) await scrollUpSmall(page, config)
  else await scrollUpTrusted(page, config)
  const deadline = Date.now() + timeoutMs
  let saved: Record<string, any> = {}
  let visible: Record<string, any> | null = null
  while (Date.now() < deadline) {
    saved = await getPosition(running)
    visible = await visibleOf(page)
    if (saved.revision > baseRevision && saved.atBottom === false && saved.anchor && visible && visible.anchor && Number(visible.gap) > 60) {
      const seqDelta = Math.abs(Number(visible.anchor.seq) - Number(saved.anchor.seq))
      const ratioDelta = Math.abs(Number(visible.anchor.offsetRatio) - Number(saved.anchor.offsetRatio))
      if (seqDelta <= 1 && ratioDelta <= 0.1) return saved
    }
    await sleep(80)
  }
  throw new Error(`${config.label} saved ${JSON.stringify(saved)} never matched visible ${JSON.stringify(visible)}`)
}

function anchorMatches(left: Record<string, any> | null | undefined, right: Record<string, any> | null | undefined, seqTol: number, ratioTol: number): boolean {
  if (!left || !right || !left.anchor || !right.anchor) return false
  const seqDelta = Math.abs(Number(left.anchor.seq) - Number(right.anchor.seq))
  const ratioDelta = Math.abs(Number(left.anchor.offsetRatio) - Number(right.anchor.offsetRatio))
  return Number.isFinite(seqDelta) && Number.isFinite(ratioDelta) && seqDelta <= seqTol && ratioDelta <= ratioTol
}

async function waitFollow(
  page: PageContext,
  running: RunningServer,
  minRevision: number,
  options: { seqTol?: number; ratioTol?: number; timeoutMs?: number } = {},
): Promise<{ saved: Record<string, any>; visible: Record<string, any>; elapsed: number }> {
  const seqTol = options.seqTol ?? 2
  const ratioTol = options.ratioTol ?? 0.15
  const timeoutMs = options.timeoutMs ?? 5_000
  const start = Date.now()
  let lastSaved: Record<string, any> | null = null
  let lastVisible: Record<string, any> | null = null
  while (Date.now() - start < timeoutMs) {
    lastSaved = await getPosition(running)
    lastVisible = await visibleOf(page)
    if (
      lastSaved.revision > minRevision &&
      lastSaved.atBottom === false &&
      lastSaved.anchor &&
      lastVisible &&
      !lastVisible.booting &&
      Number(lastVisible.gap) > 60 &&
      anchorMatches(lastSaved, lastVisible, seqTol, ratioTol)
    ) {
      await sleep(50)
      const stable = await visibleOf(page)
      if (Math.abs(Number(stable.scrollTop) - Number(lastVisible.scrollTop)) <= 0.5 && anchorMatches(lastSaved, stable, seqTol, ratioTol)) {
        return { saved: lastSaved, visible: stable, elapsed: Date.now() - start }
      }
    }
    await sleep(70)
  }
  throw new Error(`follow never matched after ${timeoutMs}ms: saved=${JSON.stringify(lastSaved)} visible=${JSON.stringify(lastVisible)}`)
}

function installProbe(page: PageContext): Promise<boolean> {
  return page.evaluate<boolean>(PROBE_INSTALL)
}

function watchSseFrames(devtools: Devtools, page: PageContext, frames: number[]): void {
  devtools.on("Network.eventSourceMessageReceived", (params, sessionId) => {
    if (sessionId !== page.sessionId) return
    if (String(params.eventName ?? "") !== "reading.position") return
    frames.push(Date.now())
  })
}

async function waitForIdlePoll(page: PageContext, previousCount: number, timeoutMs = 6_000): Promise<number> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const count = await page.evaluate<number>(`window.__liveProbe.eventPolls.length`)
    if (count > previousCount) {
      await sleep(120)
      return count
    }
    await sleep(40)
  }
  throw new Error("no events poll observed inside probe window")
}

async function forceVisible(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    return true
  })()`)
}

async function findHiddenJobSeq(running: RunningServer): Promise<number> {
  const session = openSession("main", { home: running.ctx.agentHome })
  const events = session.events() as unknown as Array<Record<string, any>>
  for (const event of events) {
    if (event?.type === "user_message" && event?.data?.kind === "job") return Number(event.seq)
  }
  throw new Error("hidden job event was not found")
}

async function assertNoOverflow(page: PageContext, label: string): Promise<void> {
  const overflow = await page.evaluate<number>(`document.documentElement.scrollWidth - document.documentElement.clientWidth`)
  assert.ok(overflow <= 0, `${label} horizontal overflow ${overflow}`)
}

function assertConsoleClean(devtools: Devtools, from: number, label: string): void {
  assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console errors`)
}

async function closeQuietly(run: () => Promise<unknown>): Promise<void> {
  try {
    await run()
  } catch {}
}

async function run1DesktopSource(
  a: PageContext,
  b: PageContext,
  running: RunningServer,
  baseRevision: number,
  frames: number[],
): Promise<Record<string, any>> {
  const pollsBefore = await b.evaluate<number>(`window.__liveProbe.eventPolls.length`)
  await waitForIdlePoll(b, pollsBefore)
  const putsBefore = await b.evaluate<number>(`window.__liveProbe.readingPuts.length`)
  await shot(a, "01-desktop-a-before.png")
  const started = Date.now()
  const savedA = await scrollAndSave(a, running, DESKTOP_LIGHT, baseRevision)
  const follow = await waitFollow(b, running, baseRevision, { seqTol: 2, ratioTol: 0.15, timeoutMs: 5_000 })
  const followMs = Date.now() - started
  await shot(a, "02-desktop-a-scrolled.png")
  await shot(b, "03-mobile-b-followed.png")
  assert.ok(anchorMatches(savedA, follow.visible, 2, 0.15), `mobile B followed desktop A ${JSON.stringify(follow.visible.anchor)} vs ${JSON.stringify(savedA.anchor)}`)
  const putsAfter = await b.evaluate<number>(`window.__liveProbe.readingPuts.length`)
  assert.equal(putsAfter, putsBefore, "follower B must not PUT reading-position while following A")
  const frameStamp = frames.find((stamp) => stamp >= started - 1_500) ?? frames[frames.length - 1]
  assert.ok(frameStamp, `B received reading.position via SSE, frames=${JSON.stringify(frames)}`)
  await sleep(900)
  const eventPolls = await b.evaluate<number[]>(`window.__liveProbe.eventPolls.slice()`)
  const fallbackPolls = eventPolls.filter((stamp) => stamp >= frameStamp && stamp <= frameStamp + 800)
  assert.equal(fallbackPolls.length, 0, `no /agent/events poll within 800ms of reading.position: ${JSON.stringify(fallbackPolls)}`)
  console.log("READPOS_LIVE_1A", JSON.stringify({
    savedSeq: savedA.anchor.seq,
    savedRatio: Number(Number(savedA.anchor.offsetRatio).toFixed(4)),
    bSeq: follow.visible.anchor.seq,
    bRatio: Number(Number(follow.visible.anchor.offsetRatio).toFixed(4)),
    seqDelta: Math.abs(Number(follow.visible.anchor.seq) - Number(savedA.anchor.seq)),
    ratioDelta: Number(Math.abs(Number(follow.visible.anchor.offsetRatio) - Number(savedA.anchor.offsetRatio)).toFixed(4)),
    followMs,
    frames: frames.length,
    fallbackPolls: fallbackPolls.length,
  }))
  return follow.saved
}

async function run1MobileSource(
  b: PageContext,
  a: PageContext,
  running: RunningServer,
  prevRevision: number,
): Promise<Record<string, any>> {
  const started = Date.now()
  await scrollUpTrusted(b, MOBILE_DARK)
  const savedB = await waitPosition(running, (position) => position.revision > prevRevision && position.atBottom === false && Boolean(position.anchor), 8_000)
  const follow = await waitFollow(a, running, prevRevision, { seqTol: 2, ratioTol: 0.15, timeoutMs: 5_000 })
  await shot(b, "04-mobile-b-scrolled.png")
  await shot(a, "05-desktop-a-followed-mobile.png")
  assert.ok(anchorMatches(savedB, follow.visible, 2, 0.15), `desktop A followed mobile B ${JSON.stringify(follow.visible.anchor)} vs ${JSON.stringify(savedB.anchor)}`)
  assert.ok(anchorMatches(savedB, follow.saved, 1, 0.1), "server cursor matches mobile B capture")
  console.log("READPOS_LIVE_1B", JSON.stringify({
    savedSeq: savedB.anchor.seq,
    savedRatio: Number(Number(savedB.anchor.offsetRatio).toFixed(4)),
    aSeq: follow.visible.anchor.seq,
    aRatio: Number(Number(follow.visible.anchor.offsetRatio).toFixed(4)),
    seqDelta: Math.abs(Number(follow.visible.anchor.seq) - Number(savedB.anchor.seq)),
    ratioDelta: Number(Math.abs(Number(follow.visible.anchor.offsetRatio) - Number(savedB.anchor.offsetRatio)).toFixed(4)),
    followMs: Date.now() - started,
  }))
  return follow.saved
}

test("dual-browser desktop and mobile live follow shares anchors over SSE without fallback polling", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let aBrowser: Browser | undefined
  let bBrowser: Browser | undefined
  let a: PageContext | undefined
  let b: PageContext | undefined
  try {
    aBrowser = await bootBrowser(fixture.scratch, "a")
    bBrowser = await bootBrowser(fixture.scratch, "b")
    const fromA = aBrowser.devtools.events.length
    const fromB = bBrowser.devtools.events.length
    const base = await resetPosition(fixture.running)
    a = await openTimeline(aBrowser.devtools, fixture.running, DESKTOP_LIGHT)
    b = await openTimeline(bBrowser.devtools, fixture.running, MOBILE_DARK)
    const frames: number[] = []
    await b.devtools.send("Network.enable", {}, b.sessionId)
    watchSseFrames(b.devtools, b, frames)
    await waitStreamLive(a)
    await waitStreamLive(b)
    await installProbe(b)
    const first = await run1DesktopSource(a, b, fixture.running, base.revision, frames)
    await run1MobileSource(b, a, fixture.running, first.revision)
    await assertNoOverflow(a, "desktop A")
    await assertNoOverflow(b, "mobile B")
    assertConsoleClean(aBrowser.devtools, fromA, "desktop A")
    assertConsoleClean(bBrowser.devtools, fromB, "mobile B")
  } finally {
    if (a) await closeQuietly(() => a!.close())
    if (b) await closeQuietly(() => b!.close())
    if (aBrowser) await closeQuietly(() => aBrowser!.close())
    if (bBrowser) await closeQuietly(() => bBrowser!.close())
    await fixture.close()
  }
})

async function focusPauseCase(a: PageContext, b: PageContext, running: RunningServer, prevRevision: number): Promise<Record<string, any>> {
  const before = await visibleOf(b)
  await b.evaluate(`document.getElementById('input').focus(); true`)
  await sleep(80)
  const saved = await scrollAndSave(a, running, DESKTOP_LIGHT, prevRevision, 9_000, true)
  await sleep(1_200)
  const held = await visibleOf(b)
  assert.ok(Math.abs(Number(held.scrollTop) - Number(before.scrollTop)) <= 1, `focused B scrollTop changed ${before.scrollTop} -> ${held.scrollTop}`)
  assert.ok(!anchorMatches(saved, held, 2, 0.15), "focused B did not follow yet")
  await shot(b, "06-focus-paused.png")
  const blurAt = Date.now()
  await b.evaluate(`document.getElementById('input').blur(); true`)
  const follow = await waitFollow(b, running, prevRevision, { seqTol: 2, ratioTol: 0.15, timeoutMs: 2_500 })
  const elapsed = Date.now() - blurAt
  assert.ok(elapsed <= 2_000, `focused B resumed follow in ${elapsed}ms`)
  console.log("READPOS_LIVE_2_FOCUS", JSON.stringify({ heldTop: Number(held.scrollTop), savedSeq: saved.anchor.seq, resumedSeq: follow.visible.anchor.seq, resumedMs: elapsed }))
  return follow.saved
}

async function selectionPauseCase(a: PageContext, b: PageContext, running: RunningServer, prevRevision: number): Promise<Record<string, any>> {
  const before = await visibleOf(b)
  const selected = await b.evaluate<boolean>(`(() => {
    const node = document.querySelector('#rows .row[data-seq] .row-body') || document.querySelector('#rows .row[data-seq]')
    const range = document.createRange()
    range.selectNodeContents(node)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    return String(selection).length > 0
  })()`)
  assert.equal(selected, true, "selection created in B")
  const saved = await scrollAndSave(a, running, DESKTOP_LIGHT, prevRevision, 9_000, true)
  await sleep(1_200)
  const held = await visibleOf(b)
  assert.ok(Math.abs(Number(held.scrollTop) - Number(before.scrollTop)) <= 1, `selecting B scrollTop changed ${before.scrollTop} -> ${held.scrollTop}`)
  assert.ok(!anchorMatches(saved, held, 2, 0.15), "selecting B did not follow yet")
  await shot(b, "07-selection-paused.png")
  const clearAt = Date.now()
  await b.evaluate(`window.getSelection().removeAllRanges(); true`)
  const follow = await waitFollow(b, running, prevRevision, { seqTol: 2, ratioTol: 0.15, timeoutMs: 2_500 })
  const elapsed = Date.now() - clearAt
  assert.ok(elapsed <= 2_000, `selection cleared B resumed follow in ${elapsed}ms`)
  console.log("READPOS_LIVE_2_SELECTION", JSON.stringify({ heldTop: Number(held.scrollTop), savedSeq: saved.anchor.seq, resumedSeq: follow.visible.anchor.seq, resumedMs: elapsed }))
  return follow.saved
}

async function pointerPauseCase(a: PageContext, b: PageContext, running: RunningServer, prevRevision: number): Promise<Record<string, any>> {
  const before = await visibleOf(b)
  const rect = await timelineRect(b)
  await b.devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y, button: "none", buttons: 0 }, b.sessionId)
  await b.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", buttons: 1, clickCount: 1 }, b.sessionId)
  await sleep(60)
  const saved = await scrollAndSave(a, running, DESKTOP_LIGHT, prevRevision, 9_000, true)
  await sleep(1_200)
  const held = await visibleOf(b)
  assert.ok(Math.abs(Number(held.scrollTop) - Number(before.scrollTop)) <= 1, `pointing B scrollTop changed ${before.scrollTop} -> ${held.scrollTop}`)
  assert.ok(!anchorMatches(saved, held, 2, 0.15), "pointing B did not follow yet")
  await shot(b, "08-pointer-held.png")
  const releaseAt = Date.now()
  await b.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", buttons: 0, clickCount: 1 }, b.sessionId)
  const follow = await waitFollow(b, running, prevRevision, { seqTol: 2, ratioTol: 0.15, timeoutMs: 3_000 })
  const elapsed = Date.now() - releaseAt
  assert.ok(elapsed <= 2_000, `pointer released B resumed follow in ${elapsed}ms`)
  console.log("READPOS_LIVE_2_POINTER", JSON.stringify({ heldTop: Number(held.scrollTop), savedSeq: saved.anchor.seq, resumedSeq: follow.visible.anchor.seq, resumedMs: elapsed }))
  return follow.saved
}

async function reverseActiveCase(a: PageContext, b: PageContext, running: RunningServer, prevRevision: number): Promise<Record<string, any>> {
  const started = Date.now()
  const savedB = await scrollAndSave(b, running, DESKTOP_DARK, prevRevision, 9_000, true)
  const follow = await waitFollow(a, running, prevRevision, { seqTol: 2, ratioTol: 0.15, timeoutMs: 3_000 })
  await shot(b, "09-reverse-b-scrolled.png")
  await shot(a, "10-reverse-a-followed.png")
  assert.ok(anchorMatches(savedB, follow.visible, 2, 0.15), `A followed active B ${JSON.stringify(follow.visible.anchor)} vs ${JSON.stringify(savedB.anchor)}`)
  console.log("READPOS_LIVE_2_REVERSE", JSON.stringify({
    savedSeq: savedB.anchor.seq,
    aSeq: follow.visible.anchor.seq,
    seqDelta: Math.abs(Number(follow.visible.anchor.seq) - Number(savedB.anchor.seq)),
    ratioDelta: Number(Math.abs(Number(follow.visible.anchor.offsetRatio) - Number(savedB.anchor.offsetRatio)).toFixed(4)),
    followMs: Date.now() - started,
  }))
  return follow.saved
}

async function simultaneousCase(a: PageContext, b: PageContext, running: RunningServer, prevRevision: number): Promise<Record<string, any>> {
  const started = Date.now()
  await Promise.all([wheelBy(a, -320, 2), wheelBy(b, -320, 2)])
  await sleep(2_500)
  const saved = await waitPosition(running, (position) => position.revision > prevRevision && position.atBottom === false && Boolean(position.anchor), 3_000)
  const va = await visibleOf(a)
  const vb = await visibleOf(b)
  assert.ok(va.anchor && vb.anchor, `both endpoints visible anchors ${JSON.stringify({ va, vb })}`)
  const seqDelta = Math.abs(Number(va.anchor.seq) - Number(vb.anchor.seq))
  const ratioDelta = Math.abs(Number(va.anchor.offsetRatio) - Number(vb.anchor.offsetRatio))
  assert.ok(seqDelta <= 2, `simultaneous endpoints seq delta ${seqDelta}`)
  assert.ok(ratioDelta <= 0.2, `simultaneous endpoints ratio delta ${ratioDelta}`)
  assert.ok(anchorMatches(saved, va, 2, 0.2), `A matches server cursor ${JSON.stringify(va.anchor)} vs ${JSON.stringify(saved.anchor)}`)
  assert.ok(anchorMatches(saved, vb, 2, 0.2), `B matches server cursor ${JSON.stringify(vb.anchor)} vs ${JSON.stringify(saved.anchor)}`)
  await shot(a, "11-simultaneous-a.png")
  await shot(b, "11-simultaneous-b.png")
  console.log("READPOS_LIVE_2_SIMULTANEOUS", JSON.stringify({
    savedSeq: saved.anchor.seq,
    aSeq: va.anchor.seq,
    bSeq: vb.anchor.seq,
    seqDelta: Number(seqDelta.toFixed(2)),
    ratioDelta: Number(ratioDelta.toFixed(4)),
    savedRatio: Number(Number(saved.anchor.offsetRatio).toFixed(4)),
    waitedMs: Date.now() - started,
  }))
  return saved
}

test("focus, selection and pointer hold suppress B follow while active tabs lead and simultaneous scrolls converge", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let aBrowser: Browser | undefined
  let bBrowser: Browser | undefined
  let a: PageContext | undefined
  let b: PageContext | undefined
  try {
    aBrowser = await bootBrowser(fixture.scratch, "a")
    bBrowser = await bootBrowser(fixture.scratch, "b")
    const fromA = aBrowser.devtools.events.length
    const fromB = bBrowser.devtools.events.length
    const base = await resetPosition(fixture.running)
    a = await openTimeline(aBrowser.devtools, fixture.running, DESKTOP_LIGHT)
    b = await openTimeline(bBrowser.devtools, fixture.running, DESKTOP_DARK)
    await waitStreamLive(a)
    await waitStreamLive(b)
    const initial = await scrollAndSave(a, fixture.running, DESKTOP_LIGHT, base.revision)
    await waitFollow(b, fixture.running, base.revision, { seqTol: 2, ratioTol: 0.15, timeoutMs: 5_000 })
    const focused = await focusPauseCase(a, b, fixture.running, initial.revision)
    const selected = await selectionPauseCase(a, b, fixture.running, focused.revision)
    const pointed = await pointerPauseCase(a, b, fixture.running, selected.revision)
    const reversed = await reverseActiveCase(a, b, fixture.running, pointed.revision)
    await simultaneousCase(a, b, fixture.running, reversed.revision)
    await assertNoOverflow(a, "desktop A")
    await assertNoOverflow(b, "desktop B")
    assertConsoleClean(aBrowser.devtools, fromA, "desktop A")
    assertConsoleClean(bBrowser.devtools, fromB, "desktop B")
  } finally {
    if (a) await closeQuietly(() => a!.close())
    if (b) await closeQuietly(() => b!.close())
    if (aBrowser) await closeQuietly(() => aBrowser!.close())
    if (bBrowser) await closeQuietly(() => bBrowser!.close())
    await fixture.close()
  }
})

async function run3BottomAndAppend(a: PageContext, b: PageContext, running: RunningServer, prevRevision: number): Promise<Record<string, any>> {
  await sendEndKey(a)
  const bottomPos = await waitPosition(running, (position) => position.revision > prevRevision && position.atBottom === true, 5_000)
  const aBottom = await waitVisible(a, (visible) => Number(visible.gap) <= 1 && visible.jumpPillHidden === true, 4_000, "A at bottom")
  const bStarted = Date.now()
  const bBottom = await waitVisible(b, (visible) => Number(visible.gap) <= 1 && visible.jumpPillHidden === true, 4_000, "B at bottom")
  const bBottomMs = Date.now() - bStarted
  await shot(a, "12-bottom-a.png")
  await shot(b, "13-bottom-b.png")
  const session = openSession("main", { home: running.ctx.agentHome })
  const marker = `实时底部追加消息 ${Date.now()}`
  const appended = session.append(makeAssistantMessage({ text: marker }))
  running.ctx.eventBus?.publish("events.append", { seq: appended.seq })
  const textExpr = `Array.from(document.querySelectorAll('#rows .row')).some((row) => row.textContent.includes(${JSON.stringify(marker)}))`
  await Promise.all([a.waitFor(textExpr, 8_000), b.waitFor(textExpr, 8_000)])
  await sleep(350)
  const aAfter = await visibleOf(a)
  const bAfter = await visibleOf(b)
  assert.ok(Number(aAfter.gap) <= 1, `A keeps bottom gap after append, got ${aAfter.gap}`)
  assert.ok(Number(bAfter.gap) <= 1, `B keeps bottom gap after append, got ${bAfter.gap}`)
  assert.equal(aAfter.jumpPillHidden, true, "A jump pill hidden at bottom")
  assert.equal(bAfter.jumpPillHidden, true, "B jump pill hidden at bottom")
  const position = await getPosition(running)
  assert.equal(position.atBottom, true)
  await shot(a, "14-bottom-append-a.png")
  await shot(b, "15-bottom-append-b.png")
  console.log("READPOS_LIVE_3_BOTTOM", JSON.stringify({
    revision: bottomPos.revision,
    aGap: Number(Number(aBottom.gap).toFixed(2)),
    bGapBefore: Number(Number(bBottom.gap).toFixed(2)),
    bFollowMs: bBottomMs,
    aGapAfter: Number(Number(aAfter.gap).toFixed(2)),
    bGapAfter: Number(Number(bAfter.gap).toFixed(2)),
    appendedSeq: appended.seq,
  }))
  return bottomPos
}

async function run3ReloadFollow(a: PageContext, b: PageContext, running: RunningServer, prevRevision: number): Promise<Record<string, any>> {
  await reloadTimeline(b)
  await waitStreamLive(b)
  await sleep(300)
  const started = Date.now()
  const saved = await scrollAndSave(a, running, DESKTOP_LIGHT, prevRevision, 9_000, true)
  const follow = await waitFollow(b, running, prevRevision, { seqTol: 2, ratioTol: 0.15, timeoutMs: 5_000 })
  await shot(b, "16-reload-b-followed.png")
  console.log("READPOS_LIVE_3_RELOAD", JSON.stringify({
    savedSeq: saved.anchor.seq,
    bSeq: follow.visible.anchor.seq,
    seqDelta: Math.abs(Number(follow.visible.anchor.seq) - Number(saved.anchor.seq)),
    ratioDelta: Number(Math.abs(Number(follow.visible.anchor.offsetRatio) - Number(saved.anchor.offsetRatio)).toFixed(4)),
    followMs: Date.now() - started,
  }))
  return follow.saved
}

async function run3HiddenAnchor(a: PageContext, b: PageContext, running: RunningServer, prevRevision: number, hiddenSeq: number): Promise<Record<string, any>> {
  const saved = await putPosition(running, {
    revision: prevRevision,
    anchor: { seq: hiddenSeq, offsetRatio: 0.5 },
    atBottom: false,
    scrollRatio: 0.4,
    origin: { deviceId: "e2e-live-fallback", tabId: "hidden-anchor" },
  })
  const predicate = (visible: Record<string, any>): boolean =>
    Boolean(visible.anchor) &&
    Number.isFinite(Number(visible.anchor.seq)) &&
    Number(visible.gap) > 60 &&
    visible.booting === false
  const [va, vb] = await Promise.all([
    waitVisible(a, predicate, 3_000, "A hidden anchor fallback"),
    waitVisible(b, predicate, 3_000, "B hidden anchor fallback"),
  ])
  console.log("READPOS_LIVE_3_HIDDEN_ANCHOR", JSON.stringify({
    hiddenSeq,
    revision: saved.revision,
    aSeq: va.anchor.seq,
    bSeq: vb.anchor.seq,
    aGap: Number(Number(va.gap).toFixed(2)),
    bGap: Number(Number(vb.gap).toFixed(2)),
  }))
  return saved
}

async function run3RatioFallback(a: PageContext, b: PageContext, running: RunningServer, prevRevision: number): Promise<Record<string, any>> {
  const saved = await putPosition(running, {
    revision: prevRevision,
    anchor: null,
    atBottom: false,
    scrollRatio: 0.5,
    origin: { deviceId: "e2e-live-fallback", tabId: "ratio-middle" },
  })
  const predicate = (visible: Record<string, any>): boolean => Number(visible.scrollTop) >= 100 && Number(visible.gap) > 60 && visible.booting === false
  const [va, vb] = await Promise.all([
    waitVisible(a, predicate, 3_000, "A ratio fallback"),
    waitVisible(b, predicate, 3_000, "B ratio fallback"),
  ])
  console.log("READPOS_LIVE_3_RATIO", JSON.stringify({
    revision: saved.revision,
    aScrollTop: Number(Number(va.scrollTop).toFixed(2)),
    bScrollTop: Number(Number(vb.scrollTop).toFixed(2)),
    aGap: Number(Number(va.gap).toFixed(2)),
    bGap: Number(Number(vb.gap).toFixed(2)),
  }))
  return saved
}

async function run3HiddenGet(b: PageContext, a: PageContext, running: RunningServer, prevRevision: number): Promise<void> {
  await b.devtools.send("Network.enable", {}, b.sessionId)
  await b.devtools.send("Network.setBlockedURLs", { urls: ["*api/v1/stream*"] }, b.sessionId)
  await installProbe(b)
  await sleep(120)
  const getsBefore = await b.evaluate<number>(`window.__liveProbe.readingGets.length`)
  await b.evaluate(HIDE_DOCUMENT)
  await sleep(400)
  const hiddenBefore = await visibleOf(b)
  await shot(b, "17-hidden-b.png")
  const saved = await scrollAndSave(a, running, DESKTOP_LIGHT, prevRevision, 9_000, true)
  await sleep(1_400)
  const stillHidden = await visibleOf(b)
  assert.ok(Math.abs(Number(stillHidden.scrollTop) - Number(hiddenBefore.scrollTop)) <= 1, `hidden B stayed put ${hiddenBefore.scrollTop} -> ${stillHidden.scrollTop}`)
  assert.ok(!anchorMatches(saved, stillHidden, 2, 0.2), "hidden B did not follow A")
  const getsWhileHidden = await b.evaluate<number>(`window.__liveProbe.readingGets.length`)
  assert.equal(getsWhileHidden, getsBefore, "hidden B issued no reading-position GET")
  await shot(b, "18-hidden-still.png")
  const visibleAt = Date.now()
  await b.evaluate(SHOW_DOCUMENT)
  const follow = await waitFollow(b, running, prevRevision, { seqTol: 2, ratioTol: 0.2, timeoutMs: 2_500 })
  const elapsed = Date.now() - visibleAt
  assert.ok(elapsed <= 2_000, `visible B caught up via GET in ${elapsed}ms`)
  const getsAfter = await b.evaluate<number>(`window.__liveProbe.readingGets.length`)
  assert.ok(getsAfter > getsBefore, `visible B performed GET reading-position ${getsBefore} -> ${getsAfter}`)
  await shot(b, "19-visible-b-resynced.png")
  console.log("READPOS_LIVE_3_HIDDEN_GET", JSON.stringify({
    savedSeq: saved.anchor.seq,
    resumedSeq: follow.visible.anchor.seq,
    seqDelta: Math.abs(Number(follow.visible.anchor.seq) - Number(saved.anchor.seq)),
    ratioDelta: Number(Math.abs(Number(follow.visible.anchor.offsetRatio) - Number(saved.anchor.offsetRatio)).toFixed(4)),
    hiddenTop: Number(hiddenBefore.scrollTop),
    caughtUpMs: elapsed,
    getsBefore,
    getsAfter,
  }))
}

test("bottom semantics survive appends while reload, hidden visibility GET catch-up and anchor fallbacks stay live", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let aBrowser: Browser | undefined
  let bBrowser: Browser | undefined
  let a: PageContext | undefined
  let b: PageContext | undefined
  try {
    aBrowser = await bootBrowser(fixture.scratch, "a")
    bBrowser = await bootBrowser(fixture.scratch, "b")
    const fromA = aBrowser.devtools.events.length
    const fromB = bBrowser.devtools.events.length
    const hiddenSeq = await findHiddenJobSeq(fixture.running)
    const base = await resetPosition(fixture.running)
    a = await openTimeline(aBrowser.devtools, fixture.running, DESKTOP_LIGHT)
    b = await openTimeline(bBrowser.devtools, fixture.running, DESKTOP_DARK)
    await waitStreamLive(a)
    await waitStreamLive(b)
    const initial = await scrollAndSave(a, fixture.running, DESKTOP_LIGHT, base.revision)
    await waitFollow(b, fixture.running, base.revision, { seqTol: 2, ratioTol: 0.15, timeoutMs: 5_000 })
    const bottom = await run3BottomAndAppend(a, b, fixture.running, initial.revision)
    const reloaded = await run3ReloadFollow(a, b, fixture.running, bottom.revision)
    const hiddenAnchor = await run3HiddenAnchor(a, b, fixture.running, reloaded.revision, hiddenSeq)
    const ratio = await run3RatioFallback(a, b, fixture.running, hiddenAnchor.revision)
    await run3HiddenGet(b, a, fixture.running, ratio.revision)
    await assertNoOverflow(a, "desktop A")
    await assertNoOverflow(b, "desktop B")
    assertConsoleClean(aBrowser.devtools, fromA, "desktop A")
    assertConsoleClean(bBrowser.devtools, fromB, "desktop B")
  } finally {
    if (a) await closeQuietly(() => a!.close())
    if (b) await closeQuietly(() => b!.close())
    if (aBrowser) await closeQuietly(() => aBrowser!.close())
    if (bBrowser) await closeQuietly(() => bBrowser!.close())
    await fixture.close()
  }
})

function reducedMotionFeatures(scheme: "light" | "dark"): Array<{ name: string; value: string }> {
  return [
    { name: "prefers-color-scheme", value: scheme },
    { name: "hover", value: "hover" },
    { name: "pointer", value: "fine" },
    { name: "prefers-reduced-motion", value: "reduce" },
  ]
}

async function bcFollowCase(
  a: PageContext,
  b: PageContext,
  running: RunningServer,
  prevRevision: number,
  timeoutMs: number,
): Promise<{ saved: Record<string, any>; visibleA: Record<string, any>; visibleB: Record<string, any>; elapsed: number }> {
  const started = Date.now()
  await a.devtools.send("Target.activateTarget", { targetId: a.targetId })
  await forceVisible(b)
  await sleep(40)
  await scrollUpTrusted(a, DESKTOP_LIGHT)
  await waitPosition(running, (position) => position.revision > prevRevision && position.atBottom === false && Boolean(position.anchor), 1_500)
  await b.devtools.send("Target.activateTarget", { targetId: b.targetId })
  await forceVisible(b)
  await sleep(40)
  let last: Record<string, any> = {}
  while (Date.now() - started < timeoutMs) {
    const va = await visibleOf(a)
    const vb = await visibleOf(b)
    last = { va, vb }
    if (anchorMatches(va, vb, 2, 0.2) && Number(va.gap) > 60 && Number(vb.gap) > 60) {
      const saved = await waitPosition(running, (position) => position.revision > prevRevision && position.atBottom === false && Boolean(position.anchor), 1_500)
      if (anchorMatches(saved, va, 2, 0.2) && anchorMatches(saved, vb, 2, 0.2)) {
        await sleep(50)
        const stable = await visibleOf(b)
        if (Math.abs(Number(stable.scrollTop) - Number(vb.scrollTop)) <= 0.5 && anchorMatches(saved, stable, 2, 0.2)) {
          const elapsed = Date.now() - started
          assert.ok(elapsed < timeoutMs, `same-profile follower took ${elapsed}ms`)
          return { saved, visibleA: va, visibleB: stable, elapsed }
        }
      }
    }
    await sleep(30)
  }
  throw new Error(`same-profile follow never converged in ${timeoutMs}ms: ${JSON.stringify(last)}`)
}

test("same-profile tabs follow through BroadcastChannel and storage with SSE blocked while reduced motion stays instant", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let browser: Browser | undefined
  let a: PageContext | undefined
  let b: PageContext | undefined
  try {
    browser = await bootBrowser(fixture.scratch, "shared")
    const from = browser.devtools.events.length
    const base = await resetPosition(fixture.running)
    a = await openTimeline(browser.devtools, fixture.running, DESKTOP_LIGHT)
    const frames: number[] = []
    b = await openBlockedTimeline(browser.devtools, fixture.running, DESKTOP_DARK)
    watchSseFrames(browser.devtools, b, frames)
    await waitStreamLive(a)
    assert.equal(await b.evaluate<string>(`document.body.dataset.conn`), "polling")
    await installProbe(b)
    const bc = await bcFollowCase(a, b, fixture.running, base.revision, 5_000)
    await sleep(120)
    assert.equal(frames.length, 0, `SSE frame leaked into blocked B: ${JSON.stringify(frames)}`)
    const bPuts = await b.evaluate<number>(`window.__liveProbe.readingPuts.length`)
    assert.equal(bPuts, 0, "same-profile follower B performed no reading-position PUT")
    await shot(a, "20-bc-a-scrolled.png")
    await shot(b, "21-bc-b-followed.png")
    console.log("READPOS_LIVE_4_BC", JSON.stringify({
      savedSeq: bc.saved.anchor.seq,
      aSeq: bc.visibleA.anchor.seq,
      bSeq: bc.visibleB.anchor.seq,
      seqDelta: Math.abs(Number(bc.visibleB.anchor.seq) - Number(bc.saved.anchor.seq)),
      ratioDelta: Number(Math.abs(Number(bc.visibleB.anchor.offsetRatio) - Number(bc.saved.anchor.offsetRatio)).toFixed(4)),
      elapsedMs: bc.elapsed,
      sseFrames: frames.length,
    }))
    await b.devtools.send("Emulation.setEmulatedMedia", { media: "", features: reducedMotionFeatures("dark") }, b.sessionId)
    await b.waitFor(`window.matchMedia('(prefers-reduced-motion: reduce)').matches === true`, 2_000)
    assert.equal(await b.evaluate<string>(`getComputedStyle(document.documentElement).scrollBehavior`), "auto")
    const reduced = await bcFollowCase(a, b, fixture.running, bc.saved.revision, 5_000)
    await sleep(120)
    const stable = await visibleOf(b)
    assert.ok(Math.abs(Number(stable.scrollTop) - Number(reduced.visibleB.scrollTop)) <= 1, `reduced-motion B settled without long animation ${reduced.visibleB.scrollTop} -> ${stable.scrollTop}`)
    await shot(b, "22-reduced-motion-b.png")
    console.log("READPOS_LIVE_4_REDUCED", JSON.stringify({
      savedSeq: reduced.saved.anchor.seq,
      bSeq: reduced.visibleB.anchor.seq,
      seqDelta: Math.abs(Number(reduced.visibleB.anchor.seq) - Number(reduced.saved.anchor.seq)),
      ratioDelta: Number(Math.abs(Number(reduced.visibleB.anchor.offsetRatio) - Number(reduced.saved.anchor.offsetRatio)).toFixed(4)),
      elapsedMs: reduced.elapsed,
      scrollBehavior: "auto",
    }))
    await assertNoOverflow(a, "shared tab A")
    await assertNoOverflow(b, "shared tab B")
    assertConsoleClean(browser.devtools, from, "shared browser")
  } finally {
    if (a) await closeQuietly(() => a!.close())
    if (b) await closeQuietly(() => b!.close())
    if (browser) await closeQuietly(() => browser!.close())
    await fixture.close()
  }
})

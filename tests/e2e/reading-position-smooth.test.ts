import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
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

const SHOT_DIR = "/tmp/ctrl-scroll-smooth-shots"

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
  return {
    anchor,
    scrollTop: Number(timeline.scrollTop.toFixed(2)),
    gap: Number((timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop).toFixed(2)),
    rows: nodes.length,
    booting: timeline.classList.contains('is-booting'),
    hidden: document.hidden === true,
    reduced: window.matchMedia('(prefers-reduced-motion: reduce)').matches === true,
  }
})()`

const PROBE_INSTALL = `(() => {
  window.__liveProbe = { readingPuts: [], readingGets: [] }
  const original = window.fetch.bind(window)
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input && input.url ? input.url : String(input)
    const method = init && init.method ? String(init.method).toUpperCase() : 'GET'
    if (url.includes('/api/v1/agent/reading-position') && method === 'PUT') window.__liveProbe.readingPuts.push(Date.now())
    if (url.includes('/api/v1/agent/reading-position') && method === 'GET') window.__liveProbe.readingGets.push(Date.now())
    return original(input, init)
  }
  return true
})()`

const SAMPLE_INSTALL = `(() => {
  window.__smoothProbe = { frames: [], active: false, started: false }
  const tick = (stamp) => {
    const probe = window.__smoothProbe
    if (!probe.active) {
      probe.started = false
      return
    }
    const timeline = document.getElementById('timeline')
    if (timeline) probe.frames.push({ t: stamp, top: Number(timeline.scrollTop.toFixed(2)) })
    requestAnimationFrame(tick)
  }
  window.__smoothReset = () => {
    const timeline = document.getElementById('timeline')
    const top = timeline ? Number(timeline.scrollTop.toFixed(2)) : 0
    window.__smoothProbe = { frames: [{ t: performance.now(), top }], active: true, started: true }
    requestAnimationFrame(tick)
    return top
  }
  window.__smoothRead = (stop) => {
    const probe = window.__smoothProbe
    if (stop) probe.active = false
    return { frames: probe.frames.slice(), active: probe.active }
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

const FORCE_VISIBLE = `(() => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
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
  const profile = await tempDir(scratch, `ctrl-smooth-${label}-profile-`)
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
  const root = await tempDir(scratch, "ctrl-smooth-root-")
  const workspace = await tempDir(scratch, "ctrl-smooth-work-")
  const running = await startServer({
    root,
    workspace,
    port: 0,
    host: "127.0.0.1",
    agent: "readpossmooth",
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
    origin: { deviceId: "e2e-smooth-reset", tabId: `reset-${Date.now()}-${Math.random().toString(36).slice(2)}` },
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
    await sleep(50)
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
    await sleep(40)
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
    if (config.viewport.mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, page.sessionId)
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

async function waitStreamLive(page: PageContext, timeoutMs = 10_000): Promise<void> {
  await page.waitFor(`document.body.dataset.conn === "live"`, timeoutMs)
}

async function timelineRect(page: PageContext): Promise<{ x: number; y: number; width: number; height: number }> {
  const rect = await page.evaluate<{ left: number; top: number; width: number; height: number }>(`(() => {
    const box = document.getElementById('timeline').getBoundingClientRect()
    return { left: box.left, top: box.top, width: box.width, height: box.height }
  })()`)
  return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), width: rect.width, height: rect.height }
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
    await sleep(55)
  }
}

async function touchDrag(page: PageContext, fromFraction: number, toFraction: number, steps = 14): Promise<void> {
  const rect = await timelineRect(page)
  const startY = Math.round(rect.y - rect.height / 2 + rect.height * fromFraction)
  const endY = Math.round(rect.y - rect.height / 2 + rect.height * toFraction)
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
  await sleep(100)
}

async function sendEndKey(page: PageContext): Promise<void> {
  await page.devtools.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "End", code: "End", windowsVirtualKeyCode: 35 }, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: "End", code: "End", windowsVirtualKeyCode: 35 }, page.sessionId)
}

async function waitSettled(page: PageContext, saved: Record<string, any>, timeoutMs: number, label: string): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs
  let last: Record<string, any> | null = null
  while (Date.now() < deadline) {
    const visible = await visibleOf(page)
    last = visible
    if (anchorMatches(saved, visible, 1, 0.08) && Number(visible.gap) > 60) {
      await sleep(90)
      const again = await visibleOf(page)
      if (Math.abs(Number(again.scrollTop) - Number(visible.scrollTop)) <= 0.5) return again
    }
    await sleep(40)
  }
  throw new Error(`${label} never settled: ${JSON.stringify(last)}`)
}

async function shot(page: PageContext, name: string): Promise<void> {
  mkdirSync(SHOT_DIR, { recursive: true })
  await page.screenshot(path.join(SHOT_DIR, name))
}

function anchorMatches(left: Record<string, any> | null | undefined, right: Record<string, any> | null | undefined, seqTol = 1, ratioTol = 0.08): boolean {
  if (!left || !right || !left.anchor || !right.anchor) return false
  const seqDelta = Math.abs(Number(left.anchor.seq) - Number(right.anchor.seq))
  const ratioDelta = Math.abs(Number(left.anchor.offsetRatio) - Number(right.anchor.offsetRatio))
  return Number.isFinite(seqDelta) && Number.isFinite(ratioDelta) && seqDelta <= seqTol && ratioDelta <= ratioTol
}

async function targetAlignError(page: PageContext, saved: Record<string, any>): Promise<number> {
  return await page.evaluate<number>(`(() => {
    const timeline = document.getElementById('timeline')
    const rows = document.getElementById('rows')
    if (!timeline || !rows) return 9999
    const box = timeline.getBoundingClientRect()
    const node = rows.querySelector('.row[data-seq="${Number(saved.anchor.seq)}"]')
    if (!node) return 9999
    const rect = node.getBoundingClientRect()
    return Math.abs(rect.top - box.top + ${Number(saved.anchor.offsetRatio)} * rect.height)
  })()`)
}

async function installProbe(page: PageContext): Promise<void> {
  await page.evaluate(PROBE_INSTALL)
  await page.evaluate(SAMPLE_INSTALL)
}

async function resetSamples(page: PageContext): Promise<number> {
  return await page.evaluate<number>(`window.__smoothReset()`)
}

async function readSamples(page: PageContext, stop = true): Promise<Array<{ t: number; top: number }>> {
  const result = await page.evaluate<{ frames: Array<{ t: number; top: number }> }>(`window.__smoothRead(${stop ? "true" : "false"})`)
  return result.frames
}

function frameMetrics(frames: Array<{ t: number; top: number }>): {
  changes: number
  intermediate: number
  durationMs: number
  maxStep: number
  monotonic: boolean
  direction: number
  firstTop: number
  lastTop: number
} {
  const changed: Array<{ t: number; top: number }> = []
  for (const frame of frames) {
    if (changed.length === 0 || Math.abs(frame.top - changed[changed.length - 1].top) > 0.01) changed.push(frame)
  }
  const firstTop = changed[0]?.top ?? 0
  const lastTop = changed[changed.length - 1]?.top ?? firstTop
  let maxStep = 0
  let direction = 0
  let monotonic = true
  for (let index = 1; index < changed.length; index += 1) {
    const delta = changed[index].top - changed[index - 1].top
    maxStep = Math.max(maxStep, Math.abs(delta))
    if (Math.abs(delta) > 0.01) {
      const sign = Math.sign(delta)
      if (direction === 0) direction = sign
      else if (sign !== direction) monotonic = false
    }
  }
  const moves = changed.length > 1 ? changed.slice(1) : []
  const durationMs = moves.length > 0 ? Number((moves[moves.length - 1].t - moves[0].t + 16).toFixed(1)) : 0
  return { changes: Math.max(0, changed.length - 1), intermediate: Math.max(0, changed.length - 2), durationMs, maxStep, monotonic, direction, firstTop, lastTop }
}

async function watchSseFrames(devtools: Devtools, page: PageContext, frames: number[]): Promise<void> {
  devtools.on("Network.eventSourceMessageReceived", (params, sessionId) => {
    if (sessionId !== page.sessionId) return
    if (String(params.eventName ?? "") !== "reading.position") return
    frames.push(Date.now())
  })
}

async function scrollAndSave(page: PageContext, running: RunningServer, config: Config, baseRevision: number, timeoutMs = 9_000): Promise<Record<string, any>> {
  await scrollUpTrusted(page, config)
  const deadline = Date.now() + timeoutMs
  let saved: Record<string, any> = {}
  let visible: Record<string, any> | null = null
  while (Date.now() < deadline) {
    saved = await getPosition(running)
    visible = await visibleOf(page)
    if (saved.revision > baseRevision && saved.atBottom === false && saved.anchor && visible && visible.anchor && Number(visible.gap) > 60) {
      if (anchorMatches(saved, visible, 1, 0.08)) return saved
    }
    await sleep(60)
  }
  throw new Error(`${config.label} saved never matched visible: saved=${JSON.stringify(saved)} visible=${JSON.stringify(visible)}`)
}

async function assertConsoleClean(devtools: Devtools, from: number, label: string): Promise<void> {
  assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console errors`)
}

async function assertNoOverflow(page: PageContext, label: string): Promise<void> {
  const overflow = await page.evaluate<number>(`document.documentElement.scrollWidth - document.documentElement.clientWidth`)
  assert.ok(overflow <= 0, `${label} horizontal overflow ${overflow}`)
}

async function closeQuietly(run: () => Promise<unknown>): Promise<void> {
  try {
    await run()
  } catch {}
}

async function forceVisible(page: PageContext): Promise<void> {
  await page.evaluate(FORCE_VISIBLE)
}

async function setReducedMotion(devtools: Devtools, page: PageContext, scheme: "light" | "dark"): Promise<void> {
  await devtools.send("Emulation.setEmulatedMedia", {
    media: "",
    features: [
      { name: "prefers-color-scheme", value: scheme },
      { name: "prefers-reduced-motion", value: "reduce" },
    ],
  }, page.sessionId)
  await page.waitFor(`window.matchMedia('(prefers-reduced-motion: reduce)').matches === true`, 2_000)
}

test("dual-browser SSE follower glides through intermediate frames with exact landing and no writes", { timeout: 240_000 }, async () => {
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
    await bBrowser.devtools.send("Network.enable", {}, b.sessionId)
    await waitStreamLive(a)
    await waitStreamLive(b)
    await installProbe(b)
    await sleep(160)
    const start = await resetSamples(b)
    const getsBefore = await b.evaluate<number>(`window.__liveProbe.readingGets.length`)
    const putsBefore = await b.evaluate<number>(`window.__liveProbe.readingPuts.length`)
    const saved = await scrollAndSave(a, fixture.running, DESKTOP_LIGHT, base.revision)
    const bBefore = await visibleOf(b)
    const follow = await waitSettled(b, saved, 6_000, "mobile B settled")
    const samples = await readSamples(b, true)
    const metrics = frameMetrics(samples)
    const alignError = await targetAlignError(b, saved)
    const getsAfter = await b.evaluate<number>(`window.__liveProbe.readingGets.length`)
    const putsAfter = await b.evaluate<number>(`window.__liveProbe.readingPuts.length`)
    const current = await getPosition(fixture.running)
    await sleep(160)
    const after = await visibleOf(b)
    await shot(a, "01-sse-a-scrolled.png")
    await shot(b, "02-sse-b-settled.png")
    console.log("SMOOTH_SSE", JSON.stringify({
      startTop: start,
      bBeforeTop: bBefore.scrollTop,
      firstTop: metrics.firstTop,
      lastTop: metrics.lastTop,
      changes: metrics.changes,
      intermediate: metrics.intermediate,
      durationMs: metrics.durationMs,
      maxStep: Number(metrics.maxStep.toFixed(2)),
      monotonic: metrics.monotonic,
      alignError: Number(alignError.toFixed(3)),
      savedSeq: saved.anchor.seq,
      bSeq: follow.anchor.seq,
      putsBefore,
      putsAfter,
      getsBefore,
      getsAfter,
    }))
    assert.ok(getsAfter - getsBefore <= 1, `live SSE follower did not fall back into repeated GETs ${getsBefore} -> ${getsAfter}`)
    assert.ok(metrics.changes >= 4 && metrics.intermediate >= 3, `expected continuous intermediate frames, got ${JSON.stringify(metrics)} frames=${JSON.stringify(samples.slice(0, 12))}`)
    assert.ok(metrics.monotonic, `B follow was not monotonic: ${JSON.stringify(metrics)}`)
    assert.ok(metrics.maxStep <= 190, `single frame jumped ${metrics.maxStep}px`)
    assert.ok(metrics.durationMs >= 180 && metrics.durationMs <= 1900, `follow duration ${metrics.durationMs}ms outside natural range`)
    assert.ok(alignError <= 1, `B landed ${alignError}px off target anchor`)
    assert.equal(putsBefore, putsAfter, "follower B did not write reading-position during smooth follow")
    assert.equal(current.ownerId, saved.ownerId, "follower B did not steal ownership")
    assert.ok(Math.abs(Number(after.scrollTop) - Number(follow.scrollTop)) <= 1, "B stayed settled after animation")
    await assertNoOverflow(a, "desktop A")
    await assertNoOverflow(b, "mobile B")
    await assertConsoleClean(aBrowser.devtools, fromA, "desktop A")
    await assertConsoleClean(bBrowser.devtools, fromB, "mobile B")
  } finally {
    if (a) await closeQuietly(() => a!.close())
    if (b) await closeQuietly(() => b!.close())
    if (aBrowser) await closeQuietly(() => aBrowser!.close())
    if (bBrowser) await closeQuietly(() => bBrowser!.close())
    await fixture.close()
  }
})

async function bottomBoth(fixture: Fixture, a: PageContext, b: PageContext): Promise<void> {
  const before = await getPosition(fixture.running)
  await sendEndKey(a)
  await waitPosition(fixture.running, (position) => position.revision > before.revision && position.atBottom === true, 5_000)
  await waitVisible(a, (visible) => Number(visible.gap) <= 1, 4_000, "A at bottom")
  await waitVisible(b, (visible) => Number(visible.gap) <= 1, 5_000, "B at bottom")
}

async function retargetCycle(fixture: Fixture, a: PageContext, b: PageContext, baseRevision: number): Promise<void> {
  await scrollAndSave(a, fixture.running, DESKTOP_LIGHT, baseRevision)
  await waitVisible(b, (visible) => Number(visible.gap) > 60 && Boolean(visible.anchor), 6_000, "B first settle")
  await bottomBoth(fixture, a, b)
  const revBefore = (await getPosition(fixture.running)).revision
  const startRetarget = await resetSamples(b)
  await scrollUpTrusted(a, DESKTOP_LIGHT)
  const moved = await waitVisible(b, (visible) => Math.abs(Number(visible.scrollTop) - startRetarget) > 20, 3_000, "B started moving")
  const firstSaved = await waitPosition(fixture.running, (position) => position.revision > revBefore && position.atBottom === false && Boolean(position.anchor), 4_000)
  assert.ok(moved && firstSaved)
  await wheelBy(a, -520, 2)
  const secondSaved = await waitPosition(fixture.running, (position) => position.revision > firstSaved.revision && position.atBottom === false && Boolean(position.anchor), 4_000)
  assert.ok(Number(secondSaved.anchor.seq) !== Number(firstSaved.anchor.seq) || Number(secondSaved.scrollRatio) !== Number(firstSaved.scrollRatio), "second scroll produced a new target")
  const settled = await waitSettled(b, secondSaved, 6_000, "B retargeted settle")
  const samples = await readSamples(b, true)
  const metrics = frameMetrics(samples)
  const alignError = await targetAlignError(b, secondSaved)
  await sleep(160)
  const after = await visibleOf(b)
  await shot(b, "03-retarget-b-settled.png")
  console.log("SMOOTH_RETARGET", JSON.stringify({
    firstSeq: firstSaved.anchor.seq,
    secondSeq: secondSaved.anchor.seq,
    bSeq: settled.anchor.seq,
    changes: metrics.changes,
    intermediate: metrics.intermediate,
    durationMs: metrics.durationMs,
    maxStep: Number(metrics.maxStep.toFixed(2)),
    monotonic: metrics.monotonic,
    alignError: Number(alignError.toFixed(3)),
  }))
  assert.ok(metrics.changes >= 4 && metrics.intermediate >= 3, `retarget did not animate continuously: ${JSON.stringify(metrics)}`)
  assert.ok(metrics.monotonic, `retarget jumped back and forth: ${JSON.stringify(metrics)}`)
  assert.ok(metrics.maxStep <= 190, `retarget single frame jumped ${metrics.maxStep}px`)
  assert.ok(metrics.durationMs >= 180 && metrics.durationMs <= 2100, `retarget duration ${metrics.durationMs}ms outside range`)
  assert.ok(alignError <= 1, `retarget landed ${alignError}px off target`)
  assert.ok(Math.abs(Number(after.scrollTop) - Number(settled.scrollTop)) <= 1, "retarget stayed settled")
}

async function hideCycle(fixture: Fixture, a: PageContext, b: PageContext): Promise<void> {
  await bottomBoth(fixture, a, b)
  const revBefore = (await getPosition(fixture.running)).revision
  const hideStart = await resetSamples(b)
  await scrollUpTrusted(a, DESKTOP_LIGHT)
  const saved = await waitPosition(fixture.running, (position) => position.revision > revBefore && position.atBottom === false && Boolean(position.anchor), 4_000)
  await waitVisible(b, (visible) => Math.abs(Number(visible.scrollTop) - hideStart) > 20, 3_000, "B moving before hide")
  await b.evaluate(HIDE_DOCUMENT)
  await sleep(80)
  const finished = await visibleOf(b)
  const alignError = await targetAlignError(b, saved)
  await b.evaluate(SHOW_DOCUMENT)
  await shot(b, "04-hidden-b-finished.png")
  console.log("SMOOTH_HIDE", JSON.stringify({
    hidden: finished.hidden,
    bSeq: finished.anchor?.seq ?? null,
    savedSeq: saved.anchor.seq,
    alignError: Number(alignError.toFixed(3)),
    gap: finished.gap,
  }))
  assert.equal(finished.hidden, true)
  assert.ok(alignError <= 1, `hidden tab did not finish immediately, align=${alignError}`)
  assert.ok(anchorMatches(saved, finished, 1, 0.08), "hidden tab finished on target anchor")
}

async function cancelCycle(fixture: Fixture, a: PageContext, b: PageContext): Promise<void> {
  await bottomBoth(fixture, a, b)
  const revBefore = (await getPosition(fixture.running)).revision
  const start = await resetSamples(b)
  await scrollUpTrusted(a, DESKTOP_LIGHT)
  const saved = await waitPosition(fixture.running, (position) => position.revision > revBefore && position.atBottom === false && Boolean(position.anchor), 4_000)
  const mid = await waitVisible(b, (visible) => Math.abs(Number(visible.scrollTop) - start) > 30, 3_000, "B moving before wheel")
  await wheelBy(b, 360, 2)
  const taken = await waitPosition(fixture.running, (position) => position.origin.deviceId !== saved.origin.deviceId && position.ownerId !== saved.ownerId, 6_000)
  await sleep(1_000)
  const after = await visibleOf(b)
  const samples = await readSamples(b, true)
  const metrics = frameMetrics(samples)
  const position = await getPosition(fixture.running)
  await shot(b, "05-wheel-cancelled-b.png")
  console.log("SMOOTH_CANCEL", JSON.stringify({
    midTop: mid.scrollTop,
    cancelTop: after.scrollTop,
    targetSeq: saved.anchor.seq,
    bSeq: after.anchor?.seq ?? null,
    ownerBefore: saved.ownerId,
    ownerAfter: position.ownerId,
    originAfter: position.origin.deviceId,
    originBefore: saved.origin.deviceId,
    changesAfterWheel: metrics.changes,
    lastStep: Number((Number(after.scrollTop) - Number(mid.scrollTop)).toFixed(2)),
  }))
  assert.ok(Number(after.scrollTop) > Number(mid.scrollTop) + 20, "trusted wheel moved B instead of being pulled back")
  assert.ok(!anchorMatches(saved, after, 0, 0.02), "cancelled B did not land on remote target")
  assert.notEqual(position.ownerId, saved.ownerId, "B wheel took single-writer ownership")
  assert.equal(taken.origin.deviceId, position.origin.deviceId, "ownership moved to the wheel device")
  assert.ok(!metrics.monotonic || metrics.direction >= 0 || metrics.changes <= 2, `cancelled animation kept driving toward old target: ${JSON.stringify(metrics)}`)
}

test("in-flight retarget and hide finish smoothly while a trusted wheel cancels and takes ownership", { timeout: 240_000 }, async () => {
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
    await installProbe(b)
    await retargetCycle(fixture, a, b, base.revision)
    await hideCycle(fixture, a, b)
    await cancelCycle(fixture, a, b)
    await assertNoOverflow(a, "desktop A")
    await assertNoOverflow(b, "desktop B")
    await assertConsoleClean(aBrowser.devtools, fromA, "desktop A")
    await assertConsoleClean(bBrowser.devtools, fromB, "desktop B")
  } finally {
    if (a) await closeQuietly(() => a!.close())
    if (b) await closeQuietly(() => b!.close())
    if (aBrowser) await closeQuietly(() => aBrowser!.close())
    if (bBrowser) await closeQuietly(() => bBrowser!.close())
    await fixture.close()
  }
})

async function bcSmoothCase(browser: Browser, fixture: Fixture, a: PageContext, b: PageContext, baseRevision: number): Promise<Record<string, any>> {
  await waitStreamLive(a)
  await browser.devtools.send("Target.activateTarget", { targetId: a.targetId })
  await forceVisible(b)
  await sleep(60)
  await installProbe(b)
  assert.equal(await b.evaluate<string>(`document.body.dataset.conn`), "polling")
  const frames: number[] = []
  await watchSseFrames(browser.devtools, b, frames)
  const bcStart = await resetSamples(b)
  await scrollUpTrusted(a, DESKTOP_LIGHT)
  const saved = await waitPosition(fixture.running, (position) => position.revision > baseRevision && position.atBottom === false && Boolean(position.anchor), 5_000)
  await browser.devtools.send("Target.activateTarget", { targetId: b.targetId })
  await forceVisible(b)
  await sleep(40)
  const follow = await waitSettled(b, saved, 4_000, "BC B settled")
  const samples = await readSamples(b, true)
  const metrics = frameMetrics(samples)
  const alignError = await targetAlignError(b, saved)
  const bPuts = await b.evaluate<number>(`window.__liveProbe.readingPuts.length`)
  await shot(b, "06-bc-b-settled.png")
  console.log("SMOOTH_BC", JSON.stringify({
    startTop: bcStart,
    bSeq: follow.anchor.seq,
    savedSeq: saved.anchor.seq,
    changes: metrics.changes,
    intermediate: metrics.intermediate,
    durationMs: metrics.durationMs,
    maxStep: Number(metrics.maxStep.toFixed(2)),
    monotonic: metrics.monotonic,
    alignError: Number(alignError.toFixed(3)),
    sseFrames: frames.length,
    bPuts,
  }))
  assert.equal(frames.length, 0, "blocked B received no SSE frames")
  assert.ok(metrics.changes >= 4 && metrics.intermediate >= 3, `BC follow did not animate through intermediate frames: ${JSON.stringify(metrics)}`)
  assert.ok(metrics.monotonic, `BC follow was not monotonic: ${JSON.stringify(metrics)}`)
  assert.ok(metrics.maxStep <= 190, `BC single frame jumped ${metrics.maxStep}px`)
  assert.ok(metrics.durationMs >= 180 && metrics.durationMs <= 1900, `BC duration ${metrics.durationMs}ms outside natural range`)
  assert.ok(alignError <= 1, `BC landed ${alignError}px off target`)
  assert.equal(bPuts, 0, "BC follower wrote no reading-position")
  return saved
}

async function reducedCase(browser: Browser, fixture: Fixture, a: PageContext, b: PageContext, prevRevision: number): Promise<void> {
  await setReducedMotion(browser.devtools, b, "dark")
  assert.equal(await b.evaluate<string>(`getComputedStyle(document.documentElement).scrollBehavior`), "auto")
  await browser.devtools.send("Target.activateTarget", { targetId: a.targetId })
  await forceVisible(a)
  await sleep(40)
  const reducedStart = await resetSamples(b)
  await wheelBy(a, -520, 2)
  const saved = await waitPosition(fixture.running, (position) => position.revision > prevRevision && position.atBottom === false && Boolean(position.anchor), 5_000)
  await browser.devtools.send("Target.activateTarget", { targetId: b.targetId })
  await forceVisible(b)
  await sleep(40)
  const settled = await waitSettled(b, saved, 2_000, "reduced B settled")
  const samples = await readSamples(b, true)
  const metrics = frameMetrics(samples)
  const alignError = await targetAlignError(b, saved)
  const after = await visibleOf(b)
  await shot(b, "07-reduced-b-settled.png")
  console.log("SMOOTH_REDUCED", JSON.stringify({
    startTop: reducedStart,
    bSeq: settled.anchor.seq,
    savedSeq: saved.anchor.seq,
    changes: metrics.changes,
    intermediate: metrics.intermediate,
    durationMs: metrics.durationMs,
    maxStep: Number(metrics.maxStep.toFixed(2)),
    alignError: Number(alignError.toFixed(3)),
    reduced: after.reduced,
  }))
  assert.equal(after.reduced, true)
  assert.ok(metrics.changes >= 1, "reduced-motion scroll still reached target")
  assert.ok(metrics.changes <= 2, `reduced-motion animated through ${metrics.changes} changes`)
  assert.ok(alignError <= 1, `reduced-motion landed ${alignError}px off target`)
}

test("same-profile BroadcastChannel glides smoothly while reduced motion jumps immediately", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let browser: Browser | undefined
  let a: PageContext | undefined
  let b: PageContext | undefined
  try {
    browser = await bootBrowser(fixture.scratch, "shared")
    const from = browser.devtools.events.length
    const base = await resetPosition(fixture.running)
    a = await openTimeline(browser.devtools, fixture.running, DESKTOP_LIGHT)
    b = await openBlockedTimeline(browser.devtools, fixture.running, DESKTOP_DARK)
    const saved = await bcSmoothCase(browser, fixture, a, b, base.revision)
    await reducedCase(browser, fixture, a, b, saved.revision)
    await assertNoOverflow(a, "shared tab A")
    await assertNoOverflow(b, "shared tab B")
    await assertConsoleClean(browser.devtools, from, "shared browser")
  } finally {
    if (a) await closeQuietly(() => a!.close())
    if (b) await closeQuietly(() => b!.close())
    if (browser) await closeQuietly(() => browser!.close())
    await fixture.close()
  }
})

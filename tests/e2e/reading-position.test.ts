import assert from "node:assert/strict"
import { mkdir, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { openSession } from "../../src/engine/durable.ts"
import { makeAssistantMessage, makeUserMessage } from "../../src/engine/log.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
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

interface Fixture {
  running: RunningServer
  devtools: Devtools
  scratch: string[]
  close: () => Promise<void>
}

interface Browser {
  devtools: Devtools
  scratch: string[]
  close: () => Promise<void>
}

const CONFIGS: Config[] = [
  { label: "desktop-light", viewport: { width: 1280, height: 900, mobile: false }, scheme: "light", dpr: 1 },
  { label: "desktop-dark", viewport: { width: 1280, height: 900, mobile: false }, scheme: "dark", dpr: 1 },
  { label: "mobile-light", viewport: { width: 390, height: 844, mobile: true }, scheme: "light", dpr: 3 },
  { label: "mobile-dark", viewport: { width: 390, height: 844, mobile: true }, scheme: "dark", dpr: 3 },
]

const SHOT_DIR = "/tmp/scroll-sync-mvp-shots"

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
    scrollTop: timeline.scrollTop,
    gap: timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop,
    rows: nodes.length,
    booting: timeline.classList.contains('is-booting'),
  }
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
  const profile = await tempDir(scratch, `ctrl-readpos-${label}-profile-`)
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  scratch.push(profile)
  const devtools = await connect(await waitForSocket(port))
  return {
    devtools,
    scratch,
    close: async () => {
      devtools.close()
      await closeChrome(chrome)
    },
  }
}

async function seedFixture(running: RunningServer, pairs: number, hiddenJob: boolean): Promise<number | null> {
  const session = openSession("main", { home: running.ctx.agentHome })
  let hiddenSeq: number | null = null
  for (let index = 1; index <= pairs; index += 1) {
    session.append(makeUserMessage(`历史问题 ${index}`, undefined, "history"))
    session.append(makeAssistantMessage({ text: `历史回答 ${index}：${"锚点位置内容 ".repeat(4)}` }))
    if (hiddenJob && index === 5) hiddenSeq = session.append(makeUserMessage("后台任务隐藏事件", undefined, "job")).seq
  }
  return hiddenSeq
}

async function startFixture(hiddenJob = false): Promise<Fixture> {
  const scratch: string[] = []
  const root = await tempDir(scratch, "ctrl-readpos-root-")
  const workspace = await tempDir(scratch, "ctrl-readpos-work-")
  const running = await startServer({
    root,
    agent: "readpos",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    closeTimeoutMs: 2_000,
    createLlm: () => idleLlm(),
  })
  const hiddenSeq = await seedFixture(running, 70, hiddenJob)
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
  const response = await fetch(`${running.url}/api/v1/agent/reading-position`)
  assert.equal(response.status, 200)
  return (await response.json()) as Record<string, any>
}

async function putPosition(running: RunningServer, body: Record<string, unknown>): Promise<Record<string, any>> {
  const response = await fetch(`${running.url}/api/v1/agent/reading-position`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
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
    origin: { deviceId: "e2e-reset-device", tabId: `reset-${Date.now()}-${Math.random().toString(36).slice(2)}` },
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

async function openTimeline(devtools: Devtools, running: RunningServer, config: Config, minRows = 100): Promise<PageContext> {
  const page = await openPage(devtools, running.url, config.viewport, config.scheme)
  if (config.dpr !== 1 || config.viewport.mobile) {
    await devtools.send("Emulation.setDeviceMetricsOverride", {
      width: config.viewport.width,
      height: config.viewport.height,
      deviceScaleFactor: config.dpr,
      mobile: config.viewport.mobile,
    }, page.sessionId)
    if (config.viewport.mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, page.sessionId)
  }
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= ${minRows}`, 25_000)
  await sleep(200)
  return page
}

async function reloadTimeline(page: PageContext, minRows = 100): Promise<void> {
  await page.devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= ${minRows}`, 25_000)
  await sleep(420)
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

async function shot(page: PageContext, name: string): Promise<void> {
  await mkdir(SHOT_DIR, { recursive: true })
  await page.screenshot(path.join(SHOT_DIR, name))
}

async function scrollAndWaitSaved(page: PageContext, running: RunningServer, config: Config, baseRevision: number): Promise<Record<string, any>> {
  await scrollUpTrusted(page, config)
  const deadline = Date.now() + 8_000
  let saved: Record<string, any> = {}
  let visible: Record<string, any> = {}
  while (Date.now() < deadline) {
    saved = await getPosition(running)
    visible = await page.evaluate<Record<string, any>>(VISIBLE)
    const savedAnchor = saved.anchor
    const visibleAnchor = visible && visible.anchor
    if (saved.revision > baseRevision && saved.atBottom === false && savedAnchor && visibleAnchor) {
      const seqDelta = Math.abs(Number(visibleAnchor.seq) - Number(savedAnchor.seq))
      const ratioDelta = Math.abs(Number(visibleAnchor.offsetRatio) - Number(savedAnchor.offsetRatio))
      if (seqDelta <= 1 && ratioDelta <= 0.08) {
        assert.ok(Number(visible.gap) > 60, `${config.label} scrolled away from bottom`)
        return saved
      }
    }
    await sleep(100)
  }
  throw new Error(`${config.label} saved ${JSON.stringify(saved.anchor)} never matched visible ${JSON.stringify(visible.anchor)}`)
}

function measureOf(saved: Record<string, any>, visible: Record<string, any>): Record<string, number> {
  const savedSeq = Number(saved.anchor.seq)
  const restoredSeq = Number(visible.anchor.seq)
  const savedRatio = Number(saved.anchor.offsetRatio)
  const restoredRatio = Number(visible.anchor.offsetRatio)
  return {
    savedSeq,
    restoredSeq,
    seqDelta: Math.abs(restoredSeq - savedSeq),
    savedRatio: Number(savedRatio.toFixed(4)),
    restoredRatio: Number(restoredRatio.toFixed(4)),
    ratioError: Number(Math.abs(restoredRatio - savedRatio).toFixed(4)),
    gap: Number(Number(visible.gap).toFixed(2)),
    rows: Number(visible.rows),
  }
}

function assertRestored(visible: Record<string, any> | null, saved: Record<string, any>, label: string): void {
  assert.ok(visible, `${label} rendered`)
  assert.ok(visible.anchor, `${label} restored to a visible row`)
  assert.ok(Math.abs(Number(visible.anchor.seq) - Number(saved.anchor.seq)) <= 2, `${label} restored seq ${visible.anchor.seq} near saved ${saved.anchor.seq}`)
  assert.ok(Math.abs(Number(visible.anchor.offsetRatio) - Number(saved.anchor.offsetRatio)) <= 0.2, `${label} restored inline ratio near saved`)
  assert.ok(Number(visible.gap) > 60, `${label} restored away from bottom`)
}

async function runScrollReloadCase(fixture: Fixture, config: Config): Promise<Record<string, any>> {
  const base = await resetPosition(fixture.running)
  const page = await openTimeline(fixture.devtools, fixture.running, config)
  try {
    const saved = await scrollAndWaitSaved(page, fixture.running, config, base.revision)
    await shot(page, `${config.label}-scrolled.png`)
    await reloadTimeline(page)
    const restored = await page.evaluate<Record<string, any>>(VISIBLE)
    assertRestored(restored, saved, config.label)
    const overflow = await page.evaluate<number>(`document.documentElement.scrollWidth - document.documentElement.clientWidth`)
    assert.ok(overflow <= 0, `${config.label} has no horizontal overflow`)
    console.log("READPOS_RELOAD", config.label, JSON.stringify(measureOf(saved, restored)))
    await shot(page, `${config.label}-reloaded.png`)
    await sendEndKey(page)
    await waitPosition(fixture.running, (position) => position.revision > saved.revision && position.atBottom === true)
    await page.waitFor(`document.getElementById('timeline').scrollHeight - document.getElementById('timeline').clientHeight - document.getElementById('timeline').scrollTop <= 0.5`, 4_000)
    await shot(page, `${config.label}-at-bottom.png`)
    return saved
  } finally {
    await page.close()
  }
}

test("scroll, reload restore and atBottom hold across four viewport and theme configs", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  try {
    const from = fixture.devtools.events.length
    let worst = 0
    for (const config of CONFIGS) {
      const saved = await runScrollReloadCase(fixture, config)
      worst = Math.max(worst, Math.abs(Number(saved.anchor.offsetRatio)))
    }
    assert.ok(worst >= 0)
    assert.deepEqual(consoleErrors(fixture.devtools.events, from), [])
  } finally {
    await fixture.close()
  }
})

async function crossDeviceCase(main: Fixture, target: Browser, config: Config): Promise<void> {
  const base = await resetPosition(main.running)
  const source = await openTimeline(main.devtools, main.running, config)
  let saved: Record<string, any>
  try {
    saved = await scrollAndWaitSaved(source, main.running, config, base.revision)
  } finally {
    await source.close()
  }
  const fresh = await openTimeline(target.devtools, main.running, config)
  try {
    const restored = await fresh.evaluate<Record<string, any>>(VISIBLE)
    assertRestored(restored, saved, `${config.label} fresh-profile`)
    console.log("READPOS_CROSS", config.label, JSON.stringify(measureOf(saved, restored)))
    await shot(fresh, `${config.label}-cross-device.png`)
  } finally {
    await fresh.close()
  }
}

test("cross-device restore lands on the same anchor from a fresh browser profile in every config", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  const target = await bootBrowser(fixture.scratch, "target")
  try {
    const from = target.devtools.events.length
    for (const config of CONFIGS) await crossDeviceCase(fixture, target, config)
    assert.deepEqual(consoleErrors(target.devtools.events, from), [])
  } finally {
    await target.close()
    await fixture.close()
  }
})

test("atBottom follows new messages and the jump pill returns to atBottom", { timeout: 120_000 }, async () => {
  const fixture = await startFixture()
  try {
    const base = await resetPosition(fixture.running)
    const config = CONFIGS[0]!
    const page = await openTimeline(fixture.devtools, fixture.running, config)
    try {
      const saved = await scrollAndWaitSaved(page, fixture.running, config, base.revision)
      await page.waitFor(`!document.getElementById('jump-pill').hidden`, 3_000)
      const point = await page.evaluate<{ x: number; y: number }>(`(() => {
        const box = document.getElementById('jump-pill').getBoundingClientRect()
        return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) }
      })()`)
      await page.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", buttons: 1, clickCount: 1 }, page.sessionId)
      await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", buttons: 0, clickCount: 1 }, page.sessionId)
      await waitPosition(fixture.running, (position) => position.revision > saved.revision && position.atBottom === true)
      const session = openSession("main", { home: fixture.running.ctx.agentHome })
      const appended = session.append(makeAssistantMessage({ text: "底部新消息稳定跟随标记" }))
      fixture.running.ctx.eventBus?.publish("events.append", { seq: appended.seq })
      await page.waitFor(`Array.from(document.querySelectorAll('#rows .row')).some((row) => row.textContent.includes('底部新消息稳定跟随标记'))`, 8_000)
      await sleep(350)
      const visible = await page.evaluate<Record<string, any>>(VISIBLE)
      assert.ok(Number(visible.gap) <= 0.5, `new message stays at bottom, gap ${visible.gap}`)
      console.log("READPOS_AT_BOTTOM", JSON.stringify({ gap: Number(Number(visible.gap).toFixed(2)), rows: Number(visible.rows) }))
      const position = await getPosition(fixture.running)
      assert.equal(position.atBottom, true)
      assert.equal(await page.evaluate<boolean>(`document.getElementById('jump-pill').hidden`), true)
    } finally {
      await page.close()
    }
  } finally {
    await fixture.close()
  }
})

const PROBE_INSTALL = `(() => {
  window.__readingWrites = []
  const original = window.fetch.bind(window)
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input && input.url ? input.url : String(input)
    const method = init && init.method ? String(init.method).toUpperCase() : 'GET'
    if (url.includes('/reading-position') && method === 'PUT') window.__readingWrites.push(Date.now())
    return original(input, init)
  }
  return true
})()`

const LOCAL_CACHE = `(() => {
  const keys = Object.keys(localStorage)
  for (const key of keys) {
    const raw = localStorage.getItem(key)
    if (!raw || !raw.includes('"anchor"') || !raw.includes('"revision"')) continue
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed.revision === 'number') return { key, position: parsed, pending: parsed.pending === true }
    } catch {}
  }
  return null
})()`

async function blockedBySelectionAndFocus(page: PageContext, running: RunningServer, baseRevision: number): Promise<void> {
  await page.evaluate(`(() => {
    const timeline = document.getElementById('timeline')
    timeline.scrollTop = Math.max(0, timeline.scrollHeight - timeline.clientHeight - 700)
    return true
  })()`)
  await sleep(700)
  assert.equal((await getPosition(running)).revision, baseRevision, "programmatic scroll never writes")
  await page.evaluate(`(() => {
    const node = document.querySelector('#rows .row[data-seq] .row-body') || document.querySelector('#rows .row[data-seq]')
    const range = document.createRange()
    range.selectNodeContents(node)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    return true
  })()`)
  await wheelBy(page, -360, 2)
  await sleep(750)
  assert.equal((await getPosition(running)).revision, baseRevision, "text selection suppresses reporting")
  await page.evaluate(`(() => { window.getSelection().removeAllRanges(); document.getElementById('input').focus(); return true })()`)
  await wheelBy(page, -360, 2)
  await sleep(750)
  assert.equal((await getPosition(running)).revision, baseRevision, "focused editor suppresses reporting")
  await page.evaluate(`document.getElementById('input').blur(); true`)
}

async function debounceAndOffline(page: PageContext, running: RunningServer, baseRevision: number): Promise<void> {
  await page.evaluate(PROBE_INSTALL)
  await wheelBy(page, -420, 4)
  const saved = await waitPosition(running, (position) => position.revision > baseRevision && position.atBottom === false)
  await sleep(650)
  const writes = await page.evaluate<number[]>(`window.__readingWrites.slice()`)
  assert.equal(writes.length, 1, `four wheel events coalesced into one PUT, got ${writes.length}`)
  await page.devtools.send("Network.enable", {}, page.sessionId)
  await page.devtools.send("Network.setBlockedURLs", { urls: ["*reading-position*"] }, page.sessionId)
  await touchDrag(page, 0.8, 0.25)
  await sleep(950)
  const offline = await page.evaluate<Record<string, any>>(LOCAL_CACHE)
  assert.ok(offline && offline.pending === true, "failed PUT keeps a pending local cache record")
  assert.equal((await getPosition(running)).revision, saved.revision, "blocked PUT leaves server revision unchanged")
  await page.devtools.send("Network.setBlockedURLs", { urls: [] }, page.sessionId)
  await reloadTimeline(page)
  const synced = await waitPosition(running, (position) => position.revision > saved.revision && position.atBottom === false, 10_000)
  const visible = await page.evaluate<Record<string, any>>(VISIBLE)
  assertRestored(visible, synced, "offline cache reload")
  const after = await page.evaluate<Record<string, any>>(LOCAL_CACHE)
  assert.ok(after && after.pending === false, "synced cache clears pending after reload")
}

test("programmatic scroll, selection and focus are suppressed while input debounces and offline cache recovers", { timeout: 180_000 }, async () => {
  const fixture = await startFixture()
  try {
    const config = CONFIGS[0]!
    const base = await resetPosition(fixture.running)
    const page = await openTimeline(fixture.devtools, fixture.running, config)
    try {
      await blockedBySelectionAndFocus(page, fixture.running, base.revision)
      await debounceAndOffline(page, fixture.running, base.revision)
    } finally {
      await page.close()
    }
  } finally {
    await fixture.close()
  }
})

async function seedServerPosition(running: RunningServer, position: Record<string, any>): Promise<void> {
  const db = openMemoryDb(memoryDbPath(running.ctx.agentHome))
  try {
    db.prepare("UPDATE session_read_position SET anchor_seq = ?, offset_ratio = ?, at_bottom = ?, scroll_ratio = ?, revision = revision + 1, updated_at = ? WHERE session_id = ?")
      .run(position.anchor_seq, position.offset_ratio, position.at_bottom, position.scroll_ratio, new Date().toISOString(), "main")
  } finally {
    db.close()
  }
}

async function findHiddenJobSeq(running: RunningServer): Promise<number> {
  const session = openSession("main", { home: running.ctx.agentHome })
  const events = session.events() as unknown as Array<Record<string, any>>
  for (const event of events) {
    if (event?.type === "user_message" && event?.data?.kind === "job") return Number(event.seq)
  }
  throw new Error("hidden job event was not found")
}

async function hiddenAnchorCase(fixture: Fixture, config: Config): Promise<void> {
  const hiddenSeq = await findHiddenJobSeq(fixture.running)
  const base = await resetPosition(fixture.running)
  await putPosition(fixture.running, {
    revision: base.revision,
    anchor: { seq: hiddenSeq, offsetRatio: 0.5 },
    atBottom: false,
    scrollRatio: 0.4,
    origin: { deviceId: "e2e-hidden", tabId: "hidden-tab" },
  })
  const page = await openTimeline(fixture.devtools, fixture.running, config, 90)
  try {
    const visible = await page.evaluate<Record<string, any>>(VISIBLE)
    assert.ok(Number(visible.gap) > 60, "hidden anchor falls back away from bottom")
    assert.ok(Number.isFinite(Number(visible.anchor?.seq)), "hidden anchor resolves to nearest visible row")
  } finally {
    await page.close()
  }
}

async function staleAnchorCase(fixture: Fixture, config: Config): Promise<void> {
  await resetPosition(fixture.running)
  const db = openMemoryDb(memoryDbPath(fixture.running.ctx.agentHome))
  try {
    db.prepare("UPDATE session_read_position SET anchor_seq = ?, offset_ratio = ?, at_bottom = ?, scroll_ratio = ?, updated_at = ? WHERE session_id = ?")
      .run(999999, 0, 0, 0.5, new Date().toISOString(), "main")
  } finally {
    db.close()
  }
  const page = await openTimeline(fixture.devtools, fixture.running, config, 90)
  try {
    const stale = await page.evaluate<Record<string, any>>(VISIBLE)
    assert.ok(Number(stale.gap) <= 0.5, "stale anchor beyond tail falls back to bottom")
  } finally {
    await page.close()
  }
}

async function ratioAnchorCase(fixture: Fixture, config: Config): Promise<void> {
  const base = await resetPosition(fixture.running)
  await putPosition(fixture.running, {
    revision: base.revision,
    anchor: null,
    atBottom: false,
    scrollRatio: 0.5,
    origin: { deviceId: "e2e-ratio", tabId: "ratio-tab" },
  })
  const page = await openTimeline(fixture.devtools, fixture.running, config, 90)
  try {
    const ratio = await page.evaluate<Record<string, any>>(VISIBLE)
    assert.ok(Number(ratio.gap) > 60, "ratio fallback lands away from bottom")
    assert.ok(Number(ratio.scrollTop) > 100, "ratio fallback scrolls to the middle")
  } finally {
    await page.close()
  }
}

test("missing, hidden and stale anchors fall back to nearest row, scroll ratio or bottom", { timeout: 180_000 }, async () => {
  const fixture = await startFixture(true)
  try {
    const config = CONFIGS[0]!
    await hiddenAnchorCase(fixture, config)
    await staleAnchorCase(fixture, config)
    await ratioAnchorCase(fixture, config)
  } finally {
    await fixture.close()
  }
})

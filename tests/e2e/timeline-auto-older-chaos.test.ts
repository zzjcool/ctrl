import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { makeAssistantMessage, makeToolCall, makeToolResult, makeUserMessage, openSession } from "../../src/engine/log.ts"
import { startFakeLlm, type FakeLlm } from "../support/fake-gateway.ts"
import { seedFakePiAuth } from "../support/fake-pi-auth.ts"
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

const PAIRS = 250
const TOTAL_ROWS = PAIRS * 2 + 1
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const CASES: Array<{ label: string; viewport: Viewport; scheme: "light" | "dark"; dpr: number }> = [
  { label: "1280-light", viewport: DESKTOP, scheme: "light", dpr: 1 },
  { label: "1280-dark", viewport: DESKTOP, scheme: "dark", dpr: 1 },
  { label: "390-light", viewport: MOBILE, scheme: "light", dpr: 3 },
  { label: "390-dark", viewport: MOBILE, scheme: "dark", dpr: 3 },
]

interface Fixture {
  root: string
  workspace: string
  profile: string
  running: RunningServer
  llm: FakeLlm
  devtools: Devtools
  chrome: ReturnType<typeof spawnChrome>
}

const PROBE = `(() => {
  const abortError = () => new DOMException('aborted', 'AbortError')
  const waitWithAbort = (ms, signal) => new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(abortError()); return }
    const timer = setTimeout(() => { if (signal) signal.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(timer); reject(abortError()) }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
  const hangUntilAbort = (signal) => new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(abortError()); return }
    if (!signal) { resolve(); return }
    signal.addEventListener('abort', () => reject(abortError()), { once: true })
  })
  window.__chaos = {
    fetches: [], times: [], aborts: [], script: [], delayMs: 0,
    anchorNode: null, anchorY: 0, anchorSeq: '', scrollTopBefore: 0, heightBefore: 0,
    existing: [], mutations: [], observer: null, frames: [], frameId: 0, recording: false,
  }
  const original = window.fetch.bind(window)
  window.fetch = async (...args) => {
    const input = args[0]
    const init = args[1] || {}
    const url = typeof input === 'string' ? input : String(input && input.url || '')
    if (!url.includes('/events?before=')) return original(...args)
    const probe = window.__chaos
    const signal = init && init.signal
    const at = performance.now()
    probe.fetches.push(url)
    probe.times.push(at)
    if (signal) signal.addEventListener('abort', () => probe.aborts.push(url), { once: true })
    const mode = probe.script.shift() || null
    const delay = mode && typeof mode.delayMs === 'number' ? mode.delayMs : probe.delayMs
    if (delay > 0) await waitWithAbort(delay, signal)
    if (mode && mode.kind === 'fail') throw new TypeError('probe offline')
    if (mode && mode.kind === 'hang') await hangUntilAbort(signal)
    const response = await original(...args)
    if (!mode || !mode.kind || mode.kind === 'pass') return response
    const data = await response.clone().json()
    let events = Array.isArray(data.events) ? data.events.slice() : []
    if (mode.kind === 'reverse') events.reverse()
    if (mode.kind === 'duplicate') events = events.concat(events.slice(0, Math.min(4, events.length)))
    const body = { ...data, events }
    if (mode.kind === 'hasMore') body.hasMore = false
    return new Response(JSON.stringify(body), { status: response.status, headers: response.headers })
  }
  return true
})()`

const TRIGGER = (scrollTop: number) => `(() => {
  const timeline = document.getElementById('timeline')
  const rows = document.getElementById('rows')
  const probe = window.__chaos
  const previous = timeline.style.scrollBehavior
  timeline.style.scrollBehavior = 'auto'
  timeline.scrollTop = ${scrollTop}
  timeline.style.scrollBehavior = previous
  probe.existing = Array.from(rows.children)
  probe.anchorNode = Array.from(rows.querySelectorAll('.row[data-seq]')).find((node) => {
    const rect = node.getBoundingClientRect()
    const box = timeline.getBoundingClientRect()
    return rect.bottom > box.top + 0.5 && rect.top < box.bottom
  }) || null
  probe.anchorSeq = probe.anchorNode ? String(probe.anchorNode.dataset.seq || '') : ''
  probe.anchorY = probe.anchorNode ? probe.anchorNode.getBoundingClientRect().top : 0
  probe.scrollTopBefore = timeline.scrollTop
  probe.heightBefore = timeline.scrollHeight
  probe.mutations = []
  if (probe.observer) probe.observer.disconnect()
  probe.observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'childList') probe.mutations.push({ type: record.type, added: record.addedNodes.length, removed: record.removedNodes.length })
      else probe.mutations.push({ type: record.type })
    }
  })
  probe.observer.observe(rows, { childList: true, subtree: false })
  timeline.dispatchEvent(new Event('scroll'))
  return { seq: probe.anchorSeq, y: probe.anchorY, scrollTop: probe.scrollTopBefore, count: rows.querySelectorAll('.row[data-seq]').length, firstSeq: Number(rows.querySelector('.row[data-seq]')?.dataset.seq || 0) }
})()`

const START_FRAMES = `(() => {
  const probe = window.__chaos
  probe.frames = []
  probe.recording = true
  let last = performance.now()
  const tick = () => {
    if (!probe.recording) return
    const timeline = document.getElementById('timeline')
    const rows = document.getElementById('rows')
    const node = probe.anchorNode
    const y = node && node.isConnected ? node.getBoundingClientRect().top : null
    const now = performance.now()
    probe.frames.push({
      dt: Math.round((now - last) * 10) / 10,
      y,
      drift: y === null ? null : y - probe.anchorY,
      scrollTop: timeline.scrollTop,
      rows: rows.querySelectorAll('.row[data-seq]').length,
      pending: Boolean(timeline.querySelector('.load-earlier-pending, .btn-load, .skeleton-line')),
    })
    probe.frameId = requestAnimationFrame(tick)
  }
  probe.frameId = requestAnimationFrame(tick)
  return true
})()`

const STOP_FRAMES = `(() => {
  const probe = window.__chaos
  probe.recording = false
  if (probe.frameId) cancelAnimationFrame(probe.frameId)
  probe.frameId = 0
  return true
})()`

const FACTS = `(() => {
  const timeline = document.getElementById('timeline')
  const rows = document.getElementById('rows')
  const probe = window.__chaos
  const nodes = Array.from(rows.querySelectorAll('.row[data-seq]'))
  const seqs = nodes.map((node) => Number(node.dataset.seq))
  const anchorConnected = Boolean(probe.anchorNode && probe.anchorNode.isConnected)
  const anchorYNow = anchorConnected ? probe.anchorNode.getBoundingClientRect().top : null
  const removed = probe.mutations.reduce((sum, item) => sum + (item.removed || 0), 0)
  const added = probe.mutations.reduce((sum, item) => sum + (item.added || 0), 0)
  const drifts = probe.frames.map((frame) => frame.drift).filter((value) => value !== null)
  const partialRows = rows.querySelectorAll('.row-partial')
  return {
    anchorConnected,
    anchorSeq: probe.anchorSeq,
    anchorDelta: anchorYNow === null ? null : anchorYNow - probe.anchorY,
    scrollTopBefore: probe.scrollTopBefore,
    scrollTopAfter: timeline.scrollTop,
    heightBefore: probe.heightBefore,
    heightAfter: timeline.scrollHeight,
    existingPreserved: probe.existing.every((node) => node.isConnected && node.parentElement === rows),
    removed,
    added,
    mutationTypes: Array.from(new Set(probe.mutations.map((item) => item.type))),
    rowCount: seqs.length,
    unique: new Set(seqs).size === seqs.length,
    contiguous: seqs.every((seq, index) => index === 0 || seq === seqs[index - 1] + 1),
    ordered: seqs.every((seq, index) => index === 0 || seq > seqs[index - 1]),
    firstSeq: seqs[0],
    lastSeq: seqs[seqs.length - 1],
    hasButton: Boolean(document.getElementById('load-earlier') || Array.from(timeline.querySelectorAll('button')).some((node) => node.textContent.includes('加载更早'))),
    hasPending: Boolean(timeline.querySelector('.load-earlier-pending, .btn-load, .skeleton-line')),
    pendingFrames: probe.frames.filter((frame) => frame.pending).length,
    maxFrameDrift: drifts.length ? Math.max(...drifts.map((value) => Math.abs(value))) : 0,
    frameCount: probe.frames.length,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    overflowAnchor: getComputedStyle(timeline).overflowAnchor,
    fetches: probe.fetches.slice(),
    times: probe.times.slice(),
    aborts: probe.aborts.slice(),
    toastEntries: document.querySelectorAll('#toast .toast-entry').length,
    partialAlive: Boolean(probe.partialNode && probe.partialNode.isConnected),
    partialCount: partialRows.length,
    partialText: partialRows[0] ? partialRows[0].textContent.length : 0,
  }
})()`

const CAPTURE_CURRENT = `(() => {
  const timeline = document.getElementById('timeline')
  const rows = document.getElementById('rows')
  const probe = window.__chaos
  probe.existing = Array.from(rows.children)
  probe.anchorNode = Array.from(rows.querySelectorAll('.row[data-seq]')).find((node) => {
    const rect = node.getBoundingClientRect()
    const box = timeline.getBoundingClientRect()
    return rect.bottom > box.top + 0.5 && rect.top < box.bottom
  }) || null
  probe.anchorSeq = probe.anchorNode ? String(probe.anchorNode.dataset.seq || '') : ''
  probe.anchorY = probe.anchorNode ? probe.anchorNode.getBoundingClientRect().top : 0
  probe.scrollTopBefore = timeline.scrollTop
  probe.heightBefore = timeline.scrollHeight
  probe.mutations = []
  if (probe.observer) probe.observer.disconnect()
  probe.observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'childList') probe.mutations.push({ type: record.type, added: record.addedNodes.length, removed: record.removedNodes.length })
      else probe.mutations.push({ type: record.type })
    }
  })
  probe.observer.observe(rows, { childList: true, subtree: false })
  return { seq: probe.anchorSeq, top: probe.anchorY, scrollTop: probe.scrollTopBefore, rows: rows.querySelectorAll('.row[data-seq]').length, firstSeq: Number(rows.querySelector('.row[data-seq]')?.dataset.seq || 0) }
})()`

async function seedHistory(running: RunningServer): Promise<void> {
  const session = openSession("main", { home: running.ctx.agentHome })
  for (let index = 0; index < PAIRS; index += 1) {
    const tag = String(index).padStart(3, "0")
    session.append(makeUserMessage(`历史消息 ${tag}：这是一段用于顶部自动加载的混沌测试较早对话内容。`, undefined, "history"))
    if (index === 30) session.append(makeAssistantMessage({ text: `超长历史回复 ${"长文本段落。".repeat(400)}` }))
    else session.append(makeAssistantMessage({ text: `历史回复 ${tag}：这是较早对话的答复内容。` }))
    if (index === 40) {
      session.append(makeToolCall({ callId: "hist-call-40", name: "read_file", args: { path: "/tmp/example.ts" } }))
      session.append(makeToolResult({ callId: "hist-call-40", name: "read_file", ok: true, output: "历史工具输出" }))
    }
  }
}

async function startFixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-auto-chaos-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-auto-chaos-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-auto-chaos-chrome-"))
  const llm = await startFakeLlm()
  const running = await startServer({
    root,
    agent: "auto-chaos",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model" },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  await seedHistory(running)
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools = await connect(await waitForSocket(port))
  return { root, workspace, profile, running, llm, devtools, chrome }
}

async function closeFixture(fixture: Fixture): Promise<void> {
  fixture.devtools.close()
  await closeChrome(fixture.chrome)
  await fixture.llm.close()
  await fixture.running.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.profile)
}

let sharedFixture: Fixture | null = null

before(async () => {
  sharedFixture = await startFixture()
})

after(async () => {
  if (sharedFixture !== null) await closeFixture(sharedFixture)
  sharedFixture = null
})

function fixtureOf(): Fixture {
  if (sharedFixture === null) throw new Error("test fixture is not running")
  return sharedFixture
}

async function resetReadingPosition(running: RunningServer): Promise<void> {
  await fetch(`${running.url}/api/v1/agent/reading-position`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ anchor: null, atBottom: true, scrollRatio: null, origin: { deviceId: "e2e-fixture", tabId: `reset-${Date.now()}-${Math.random().toString(36).slice(2)}` } }),
  }).then((response) => response.text())
}

async function openConfig(fixture: Fixture, config: { viewport: Viewport; scheme: "light" | "dark"; dpr: number }): Promise<PageContext> {
  await resetReadingPosition(fixture.running)
  const page = await openPage(fixture.devtools, fixture.running.url, config.viewport, config.scheme)
  if (config.dpr !== 1) {
    await fixture.devtools.send(
      "Emulation.setDeviceMetricsOverride",
      { width: config.viewport.width, height: config.viewport.height, deviceScaleFactor: config.dpr, mobile: config.viewport.mobile },
      page.sessionId,
    )
  }
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= 100 && document.getElementById('timeline').clientHeight > 200 && (() => { const timeline = document.getElementById('timeline'); return timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop <= 0.5 })()`, 25_000)
  await sleep(200)
  await page.evaluate(PROBE)
  return page
}

async function pushScript(page: PageContext, mode: Record<string, unknown>): Promise<void> {
  await page.evaluate(`window.__chaos.script.push(${JSON.stringify(mode)}); true`)
}

async function waitFetch(page: PageContext, expected: number, timeout = 10_000): Promise<void> {
  await page.waitFor(`window.__chaos.fetches.length === ${expected}`, timeout)
}

async function waitRows(page: PageContext, expected: number, timeout = 15_000): Promise<void> {
  await page.waitFor(`document.querySelectorAll('#rows .row[data-seq]').length >= ${expected}`, timeout)
}

async function settle(page: PageContext, stableMs = 180): Promise<void> {
  await sleep(stableMs)
}

function assertStable(facts: Record<string, any>, before: { count: number; firstSeq: number }): void {
  assert.equal(facts.anchorConnected, true, "the anchored row keeps its node")
  assert.ok(Math.abs(Number(facts.anchorDelta)) <= 0.5, `the anchored row moved ${facts.anchorDelta}px from ${facts.anchorSeq}`)
  assert.equal(facts.existingPreserved, true, "every existing row and separator keeps its identity and parent")
  assert.equal(facts.removed, 0, "no existing node is removed or replaced")
  assert.ok(facts.added > 0, "older nodes were inserted before the existing list")
  assert.deepEqual(facts.mutationTypes, ["childList"], "prepending only adds child nodes")
  assert.equal(facts.ordered, true, "the timeline stays in increasing seq order")
  assert.equal(facts.unique, true, "no duplicate row is painted")
  assert.equal(facts.hasButton, false, "no load-earlier button exists")
  assert.equal(facts.hasPending, false, "no skeleton or pending placeholder is mounted")
  assert.equal(facts.overflow, 0, "the page has no horizontal overflow")
  assert.equal(facts.overflowAnchor, "none")
  assert.ok(facts.rowCount > before.count, "older rows were prepended")
  assert.ok(facts.firstSeq < before.firstSeq, "new rows sit before the old oldest row")
  const scrollDelta = facts.scrollTopAfter - facts.scrollTopBefore
  const heightDelta = facts.heightAfter - facts.heightBefore
  assert.ok(Math.abs(scrollDelta - heightDelta) <= 1.5, `scrollTop delta ${scrollDelta} matches inserted height ${heightDelta}`)
}

async function loadWithMode(page: PageContext, initialRows: number, mode: Record<string, unknown> | null): Promise<Record<string, any>> {
  if (mode !== null) await pushScript(page, mode)
  const before = await page.evaluate<Record<string, any>>(TRIGGER(240))
  await page.waitFor(`document.querySelectorAll('#rows .row[data-seq]').length > ${initialRows}`, 15_000)
  await settle(page)
  const facts = await page.evaluate<Record<string, any>>(FACTS)
  assertStable(facts, { count: initialRows, firstSeq: before.firstSeq })
  return facts
}

test("slow reordered and duplicated pages keep nodes, order and anchor across four viewport and theme configs", { timeout: 180_000 }, async () => {
  const fixture = fixtureOf()
  const from = fixture.devtools.events.length
  let worstDelta = 0
  let worstFrame = 0
  for (const config of CASES) {
    const page = await openConfig(fixture, config)
    const initial = await page.evaluate<Record<string, any>>(FACTS)
    await pushScript(page, { kind: "pass", delayMs: 700 })
    const before = await page.evaluate<Record<string, any>>(TRIGGER(240))
    await page.evaluate(START_FRAMES)
    await waitFetch(page, 1)
    await page.evaluate(`(() => { const t = document.getElementById('timeline'); for (let i = 0; i < 10; i += 1) t.dispatchEvent(new Event('scroll')); return true })()`)
    await sleep(200)
    const flying = await page.evaluate<Record<string, any>>(FACTS)
    assert.equal(flying.rowCount, initial.rowCount, "in-flight rows never change")
    assert.equal(flying.added, 0)
    assert.equal(flying.removed, 0)
    assert.equal(flying.hasPending, false)
    assert.equal(flying.fetches.length, 1, "repeated triggers share one in-flight request")
    await waitRows(page, initial.rowCount + 100)
    await page.evaluate(STOP_FRAMES)
    await settle(page)
    const slow = await page.evaluate<Record<string, any>>(FACTS)
    assertStable(slow, { count: initial.rowCount, firstSeq: before.firstSeq })
    assert.equal(slow.fetches.length, 1)
    assert.equal(slow.anchorSeq, before.seq, "the same visible row remains the anchor")
    assert.ok(Number(slow.maxFrameDrift) <= 0.5, `per-frame anchor drift ${slow.maxFrameDrift}px during slow load`)
    assert.equal(slow.pendingFrames, 0, "no frame paints a pending placeholder")
    worstFrame = Math.max(worstFrame, Number(slow.maxFrameDrift))
    worstDelta = Math.max(worstDelta, Math.abs(Number(slow.anchorDelta)))
    const reversed = await loadWithMode(page, slow.rowCount, { kind: "reverse", delayMs: 320 })
    assert.equal(reversed.rowCount, slow.rowCount + 100, "out-of-order responses paint exactly one page")
    const duplicated = await loadWithMode(page, reversed.rowCount, { kind: "duplicate", delayMs: 240 })
    assert.equal(duplicated.rowCount, reversed.rowCount + 100, "duplicate events are deduplicated before insert")
    assert.equal(duplicated.fetches.length, 3)
    assert.equal(duplicated.contiguous, true, "the window stays contiguous after reordered pages")
    assert.equal(duplicated.toastEntries, 0)
    worstDelta = Math.max(worstDelta, Math.abs(Number(reversed.anchorDelta)), Math.abs(Number(duplicated.anchorDelta)))
    await page.close()
  }
  assert.ok(worstDelta <= 0.5, `worst four-config anchor delta ${worstDelta}px`)
  assert.ok(worstFrame <= 0.5, `worst four-config frame drift ${worstFrame}px`)
  assert.deepEqual(consoleErrors(fixture.devtools.events, from), [], "no console errors across all chaos configs")
})

test("silent failures, backoff and timeouts never storm or disturb the viewport", { timeout: 60_000 }, async () => {
  const fixture = fixtureOf()
  const from = fixture.devtools.events.length
  const page = await openConfig(fixture, CASES[3])
  const initial = await page.evaluate<Record<string, any>>(FACTS)
  await pushScript(page, { kind: "fail", delayMs: 400 })
  const before = await page.evaluate<Record<string, any>>(TRIGGER(120))
  await waitFetch(page, 1)
  await sleep(620)
  const failed = await page.evaluate<Record<string, any>>(FACTS)
  assert.equal(failed.rowCount, initial.rowCount)
  assert.equal(failed.added, 0)
  assert.equal(failed.removed, 0)
  assert.equal(failed.scrollTopAfter, failed.scrollTopBefore)
  assert.equal(failed.toastEntries, 0, "failure stays silent")
  assert.equal(failed.hasPending, false)
  await page.evaluate(`(() => { const t = document.getElementById('timeline'); for (let i = 0; i < 6; i += 1) t.dispatchEvent(new Event('scroll')); return true })()`)
  await sleep(250)
  const duringBackoff = await page.evaluate<Record<string, any>>(FACTS)
  assert.equal(duringBackoff.fetches.length, 1, "scrolls during backoff never bypass the wait")
  await waitFetch(page, 2, 5_000)
  const retryTimes = await page.evaluate<number[]>(`window.__chaos.times.slice()`)
  assert.ok(retryTimes[1]! - retryTimes[0]! >= 650, "retry waits for the backoff")
  await waitRows(page, initial.rowCount + 100)
  await settle(page)
  const retried = await page.evaluate<Record<string, any>>(FACTS)
  assertStable(retried, { count: initial.rowCount, firstSeq: before.firstSeq })
  assert.equal(retried.toastEntries, 0)
  await pushScript(page, { kind: "hang" })
  const beforeTimeout = await page.evaluate<Record<string, any>>(TRIGGER(240))
  await waitFetch(page, 3)
  await sleep(900)
  const hanging = await page.evaluate<Record<string, any>>(FACTS)
  assert.equal(hanging.rowCount, retried.rowCount, "a hanging request paints nothing")
  assert.equal(hanging.hasPending, false)
  assert.equal(hanging.toastEntries, 0)
  await waitFetch(page, 4, 9_000)
  const times = await page.evaluate<number[]>(`window.__chaos.times.slice()`)
  assert.ok(times[3]! - times[2]! >= 6000, "the hanging request times out on the api deadline")
  await waitRows(page, retried.rowCount + 100)
  await settle(page)
  const timedOut = await page.evaluate<Record<string, any>>(FACTS)
  assertStable(timedOut, { count: retried.rowCount, firstSeq: beforeTimeout.firstSeq })
  const aborts = await page.evaluate<string[]>(`window.__chaos.aborts.slice()`)
  assert.ok(aborts.length >= 1, "timeout aborts the underlying fetch")
  assert.equal(timedOut.toastEntries, 0)
  assert.deepEqual(consoleErrors(fixture.devtools.events, from), [])
  await page.close()
})

test("reverse scrolling drops stale pages and five-plus pages walk to the oldest without trimming or reordering", { timeout: 90_000 }, async () => {
  const fixture = fixtureOf()
  const from = fixture.devtools.events.length
  const page = await openConfig(fixture, CASES[2])
  const initial = await page.evaluate<Record<string, any>>(FACTS)
  await pushScript(page, { kind: "pass", delayMs: 600 })
  await page.evaluate(TRIGGER(240))
  await waitFetch(page, 1)
  await sleep(100)
  await page.evaluate(`(() => { const t = document.getElementById('timeline'); t.style.scrollBehavior = 'auto'; t.scrollTop = 3000; t.dispatchEvent(new Event('scroll')); return true })()`)
  const away = await page.evaluate<Record<string, any>>(CAPTURE_CURRENT)
  await sleep(700)
  const discarded = await page.evaluate<Record<string, any>>(FACTS)
  assert.equal(discarded.rowCount, initial.rowCount, "a page that lands after scrolling away is dropped")
  assert.equal(discarded.added, 0)
  assert.equal(discarded.removed, 0)
  assert.equal(discarded.anchorDelta, 0)
  assert.ok(Math.abs(Number(discarded.scrollTopAfter) - Number(away.scrollTop)) <= 1)
  let rows = initial.rowCount
  for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
    const before = await page.evaluate<Record<string, any>>(TRIGGER(200))
    await waitFetch(page, 2 + pageIndex)
    await page.waitFor(`document.querySelectorAll('#rows .row[data-seq]').length > ${rows}`, 15_000)
    await settle(page, 200)
    const facts = await page.evaluate<Record<string, any>>(FACTS)
    assertStable(facts, { count: rows, firstSeq: before.firstSeq })
    assert.equal(facts.unique, true)
    rows = facts.rowCount
  }
  assert.equal(rows, TOTAL_ROWS, "all historical rows from five older pages are painted")
  assert.equal(await page.evaluate<number>(`Number(document.querySelector('#rows .row[data-seq]').dataset.seq)`), 1)
  assert.equal(await page.evaluate<number>(`window.__chaos.fetches.length`), 6)
  await page.evaluate(TRIGGER(120))
  await sleep(500)
  const exhausted = await page.evaluate<Record<string, any>>(FACTS)
  assert.equal(exhausted.rowCount, TOTAL_ROWS, "the oldest boundary never inserts anything else")
  assert.equal(exhausted.fetches.length, 6, "reaching the first event stops the walk without another request")
  assert.equal(exhausted.removed, 0)
  assert.equal(exhausted.ordered, true)
  assert.equal(exhausted.overflow, 0)
  await page.evaluate(`(() => { const t = document.getElementById('timeline'); t.style.scrollBehavior = 'auto'; t.scrollTop = 0; t.dispatchEvent(new Event('scroll')); return true })()`)
  await sleep(500)
  const stopped = await page.evaluate<Record<string, any>>(FACTS)
  assert.equal(stopped.fetches.length, 6, "an exhausted walk never requests again from the top")
  assert.equal(stopped.rowCount, TOTAL_ROWS)
  assert.equal(stopped.toastEntries, 0)
  assert.deepEqual(consoleErrors(fixture.devtools.events, from), [])
  await page.close()
})

const ARM_VIEW = `(() => {
  const timeline = document.getElementById('timeline')
  const rows = document.getElementById('rows')
  const probe = window.__chaos
  probe.existing = Array.from(rows.children)
  probe.mutations = []
  if (probe.observer) probe.observer.disconnect()
  probe.observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'childList') probe.mutations.push({ type: record.type, added: record.addedNodes.length, removed: record.removedNodes.length })
      else probe.mutations.push({ type: record.type })
    }
  })
  probe.observer.observe(rows, { childList: true, subtree: false })
  return { scrollTop: timeline.scrollTop, rows: rows.querySelectorAll('.row[data-seq]').length }
})()`

async function touchDrag(fixture: Fixture, page: PageContext, fromY: number, toY: number, steps = 18): Promise<void> {
  const x = 195
  await fixture.devtools.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x, y: fromY, id: 1, radiusX: 4, radiusY: 4, force: 1 }],
  }, page.sessionId)
  for (let step = 1; step <= steps; step += 1) {
    const y = fromY + ((toY - fromY) * step) / steps
    await fixture.devtools.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }],
    }, page.sessionId)
    await sleep(14)
  }
  await fixture.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
}

async function waitScrollSettled(page: PageContext): Promise<number> {
  let last = Number.NaN
  let stable = 0
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const top = await page.evaluate<number>(`document.getElementById('timeline').scrollTop`)
    if (top === last) stable += 1
    else {
      last = top
      stable = 0
    }
    if (stable >= 3) return top
    await sleep(40)
  }
  return last
}

async function setViewport(fixture: Fixture, page: PageContext, width: number, height: number, mobile: boolean, dpr: number): Promise<void> {
  await fixture.devtools.send("Emulation.setDeviceMetricsOverride", {
    width, height, deviceScaleFactor: dpr, mobile,
  }, page.sessionId)
  await sleep(450)
}

async function expandAboveAnchor(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    const rows = document.getElementById('rows')
    const timeline = document.getElementById('timeline')
    const box = timeline.getBoundingClientRect()
    const nodes = Array.from(rows.querySelectorAll('.row[data-seq]'))
    const above = nodes.find((node) => node.getBoundingClientRect().bottom <= box.top + 1) || nodes.find((node) => node.getBoundingClientRect().top < box.top)
    if (!above) throw new Error('no row above the anchor')
    const block = document.createElement('div')
    block.className = 'chaos-expander'
    const image = document.createElement('img')
    image.alt = ''
    image.style.display = 'block'
    image.style.width = '320px'
    image.style.height = '180px'
    image.src = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='320' height='180'%3E%3Crect width='320' height='180' fill='%23888'/%3E%3C/svg%3E"
    const copy = document.createElement('div')
    copy.style.height = '220px'
    copy.textContent = '展开后的长内容'
    block.appendChild(image)
    block.appendChild(copy)
    above.appendChild(block)
    window.__chaos.img = image
  })()`)
  await page.waitFor(`window.__chaos.img && window.__chaos.img.complete && window.__chaos.img.naturalWidth > 0`, 5_000)
  await sleep(350)
}

async function openPair(fixture: Fixture): Promise<{ mobile: PageContext; desktop: PageContext }> {
  const mobile = await openConfig(fixture, CASES[2])
  const desktop = await openConfig(fixture, CASES[0])
  return { mobile, desktop }
}

test("touch momentum, concurrent tabs, height shifts, resize, visibility and hasMore stopping stay anchored", { timeout: 120_000 }, async () => {
  const fixture = fixtureOf()
  const from = fixture.devtools.events.length
  const { mobile, desktop } = await openPair(fixture)
  const mobileInitial = await mobile.evaluate<Record<string, any>>(FACTS)
  const desktopInitial = await desktop.evaluate<Record<string, any>>(FACTS)
  await pushScript(desktop, { kind: "pass", delayMs: 900 })
  const desktopBefore = await desktop.evaluate<Record<string, any>>(TRIGGER(240))
  await mobile.evaluate(`(() => { const t = document.getElementById('timeline'); t.style.scrollBehavior = 'auto'; t.scrollTop = 700; return true })()`)
  await pushScript(mobile, { kind: "pass", delayMs: 900 })
  await fixture.devtools.send("Page.bringToFront", {}, mobile.sessionId)
  await touchDrag(fixture, mobile, 300, 800)
  await waitFetch(mobile, 1)
  await waitFetch(desktop, 1)
  await waitScrollSettled(mobile)
  const mobileAtTop = await mobile.evaluate<Record<string, any>>(CAPTURE_CURRENT)
  assert.ok(Number(mobileAtTop.scrollTop) < 700, "the touch drag moved toward the top")
  assert.equal(Number(mobileAtTop.rows), Number(mobileInitial.rowCount), "the page stays in flight while momentum settles")
  await waitRows(mobile, mobileInitial.rowCount + 100)
  await waitRows(desktop, desktopInitial.rowCount + 100)
  await settle(mobile, 220)
  await settle(desktop, 220)
  const mobileLanded = await mobile.evaluate<Record<string, any>>(FACTS)
  const desktopLanded = await desktop.evaluate<Record<string, any>>(FACTS)
  assertStable(mobileLanded, { count: mobileInitial.rowCount, firstSeq: mobileAtTop.firstSeq })
  assertStable(desktopLanded, { count: desktopInitial.rowCount, firstSeq: desktopBefore.firstSeq })
  assert.equal(mobileLanded.fetches.length, 1, "touch momentum triggers one page only")
  assert.equal(desktopLanded.fetches.length, 1)
  await expandAboveAnchor(mobile)
  const grownMobile = await mobile.evaluate<Record<string, any>>(FACTS)
  assert.equal(grownMobile.anchorConnected, true, "height growth keeps the anchor row connected")
  assert.ok(Math.abs(Number(grownMobile.anchorDelta)) <= 0.5, `image and expansion height kept the anchor within 0.5px, got ${grownMobile.anchorDelta}`)
  assert.equal(grownMobile.overflow, 0)
  await fixture.devtools.send("Page.bringToFront", {}, desktop.sessionId)
  await expandAboveAnchor(desktop)
  const grownDesktop = await desktop.evaluate<Record<string, any>>(FACTS)
  assert.equal(grownDesktop.anchorConnected, true)
  assert.ok(Math.abs(Number(grownDesktop.anchorDelta)) <= 0.5, `desktop height growth drift ${grownDesktop.anchorDelta}`)
  await fixture.devtools.send("Page.bringToFront", {}, mobile.sessionId)
  await setViewport(fixture, mobile, 844, 390, true, 3)
  const landscape = await mobile.evaluate<Record<string, any>>(FACTS)
  assert.equal(landscape.anchorConnected, true, "rotation keeps the anchor row")
  assert.ok(Math.abs(Number(landscape.anchorDelta)) <= 0.5, `landscape rotation drift ${landscape.anchorDelta}`)
  assert.equal(landscape.overflow, 0)
  await setViewport(fixture, mobile, 390, 844, true, 3)
  await mobile.evaluate(`(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }); document.dispatchEvent(new Event('visibilitychange')); return true })()`)
  await sleep(350)
  const restored = await mobile.evaluate<Record<string, any>>(FACTS)
  assert.equal(restored.anchorConnected, true)
  assert.ok(Math.abs(Number(restored.anchorDelta)) <= 0.5, `visibility and rotate-back drift ${restored.anchorDelta}`)
  await pushScript(mobile, { kind: "pass", delayMs: 180 })
  const nextMobile = await loadWithMode(mobile, restored.rowCount, null)
  assert.equal(nextMobile.fetches.length, 2)
  await fixture.devtools.send("Page.bringToFront", {}, desktop.sessionId)
  await pushScript(desktop, { kind: "hasMore", delayMs: 140 })
  const hasMore = await loadWithMode(desktop, desktopLanded.rowCount, null)
  assert.equal(hasMore.fetches.length, 2)
  await desktop.evaluate(TRIGGER(200))
  await sleep(450)
  const stopped = await desktop.evaluate<Record<string, any>>(FACTS)
  assert.equal(stopped.fetches.length, 2, "hasMore false ends the walk even with older events on the server")
  assert.equal(stopped.rowCount, hasMore.rowCount)
  assert.equal(stopped.hasButton, false)
  assert.equal(stopped.hasPending, false)
  assert.deepEqual(consoleErrors(fixture.devtools.events, from), [])
  await mobile.close()
  await desktop.close()
})

async function waitForLiveStream(fixture: Fixture): Promise<void> {
  const deadline = Date.now() + 12_000
  while ((fixture.running.ctx.streams?.stats()?.active ?? 0) < 1) {
    if (Date.now() > deadline) throw new Error("page never opened the SSE stream")
    await sleep(50)
  }
}

async function waitForStreamTurn(running: RunningServer, text: string): Promise<void> {
  const response = await fetch(`${running.url}/api/agent/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  })
  assert.equal(response.status, 202, await response.text())
}

const LIVE_LANDING = `(() => {
  const timeline = document.getElementById('timeline')
  const rows = document.getElementById('rows')
  const probe = window.__chaos
  const seqs = Array.from(rows.querySelectorAll('.row[data-seq]')).map((node) => Number(node.dataset.seq))
  const partial = window.__livePartial
  const thinking = window.__liveThinking
  const tool = window.__liveTool
  const liveMsg = window.__liveMsg
  const removed = probe.mutations.reduce((sum, item) => sum + (item.removed || 0), 0)
  const added = probe.mutations.reduce((sum, item) => sum + (item.added || 0), 0)
  return {
    anchorConnected: Boolean(probe.anchorNode && probe.anchorNode.isConnected),
    anchorDelta: probe.anchorNode ? probe.anchorNode.getBoundingClientRect().top - probe.anchorY : null,
    existingPreserved: probe.existing.every((node) => node.isConnected && node.parentElement === rows),
    removed,
    added,
    ordered: seqs.every((seq, index) => index === 0 || seq > seqs[index - 1]),
    partialAlive: Boolean(partial && partial.isConnected),
    partialCount: rows.querySelectorAll('.row-partial').length,
    thinkingAlive: Boolean(thinking && thinking.isConnected),
    toolAlive: Boolean(tool && tool.isConnected),
    liveMsgAlive: Boolean(liveMsg && liveMsg.isConnected),
    hasPending: Boolean(timeline.querySelector('.load-earlier-pending, .btn-load, .skeleton-line')),
  }
})()`

const LIVE_FINAL = `(() => {
  const timeline = document.getElementById('timeline')
  const rows = document.getElementById('rows')
  const probe = window.__chaos
  const seqs = Array.from(rows.querySelectorAll('.row[data-seq]')).map((node) => Number(node.dataset.seq))
  const tool = window.__liveTool
  const liveMsg = window.__liveMsg
  const marker = Array.from(rows.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes('流式完成标记'))
  return {
    anchorConnected: Boolean(probe.anchorNode && probe.anchorNode.isConnected),
    anchorDelta: probe.anchorNode ? probe.anchorNode.getBoundingClientRect().top - probe.anchorY : null,
    ordered: seqs.every((seq, index) => index === 0 || seq > seqs[index - 1]),
    unique: new Set(seqs).size === seqs.length,
    partialCount: rows.querySelectorAll('.row-partial').length,
    marker,
    toolAlive: Boolean(tool && tool.isConnected),
    liveMsgAlive: Boolean(liveMsg && liveMsg.isConnected),
    toolCount: Array.from(rows.querySelectorAll('.row-tool')).filter((row) => row.textContent.includes('实时工具结果')).length,
    hasPending: Boolean(timeline.querySelector('.load-earlier-pending, .btn-load, .skeleton-line')),
    hasButton: Boolean(document.getElementById('load-earlier')),
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }
})()`

test("streaming text and thinking plus live tool cards and new messages stay ordered while older history lands", { timeout: 90_000 }, async () => {
  const fixture = fixtureOf()
  const from = fixture.devtools.events.length
  const page = await openConfig(fixture, CASES[0])
  const initial = await page.evaluate<Record<string, any>>(FACTS)
  await waitForLiveStream(fixture)
  const reasoning = Array.from({ length: 8 }, (_, index) => `思考${index + 1}`).join(" ")
  const words = Array.from({ length: 74 }, (_, index) => `流式片段${index + 1}`).join(" ")
  fixture.llm.push({ reasoning, content: `流式回复开头 ${words} 流式完成标记`, stream: true })
  await waitForStreamTurn(fixture.running, "顶部加载更早历史时流式文本思考工具卡与新消息都要稳定")
  await page.waitFor(`document.querySelector('.row-partial') && document.querySelector('.row-partial').textContent.includes('流式回复开头')`, 15_000)
  await page.waitFor(`document.querySelector('.row.row-thinking')`, 10_000)
  await page.evaluate(`(() => { window.__livePartial = document.querySelector('.row-partial'); window.__liveThinking = document.querySelector('.row.row-thinking'); return true })()`)
  await pushScript(page, { kind: "pass", delayMs: 5000 })
  const before = await page.evaluate<Record<string, any>>(TRIGGER(240))
  await waitFetch(page, 1)
  const liveSession = openSession("main", { home: fixture.running.ctx.agentHome })
  liveSession.append(makeToolCall({ callId: "live-call-1", name: "read_file", args: { path: "/tmp/live.ts" } }))
  liveSession.append(makeToolResult({ callId: "live-call-1", name: "read_file", ok: true, output: "实时工具结果" }))
  const liveMessage = liveSession.append(makeUserMessage("实时追加的新消息", undefined, "history"))
  fixture.running.ctx.eventBus?.publish("events.append", { seq: liveMessage.seq })
  await page.waitFor(`Array.from(document.querySelectorAll('#rows .row')).some((row) => row.textContent.includes('实时追加的新消息'))`, 8_000)
  await page.waitFor(`Array.from(document.querySelectorAll('#rows .row-tool')).some((row) => row.textContent.includes('实时工具结果'))`, 8_000)
  await page.evaluate(`(() => {
    window.__liveTool = Array.from(document.querySelectorAll('#rows .row-tool')).find((row) => row.textContent.includes('实时工具结果'))
    window.__liveMsg = Array.from(document.querySelectorAll('#rows .row')).find((row) => row.textContent.includes('实时追加的新消息'))
    return true
  })()`)
  await page.evaluate(ARM_VIEW)
  await page.waitFor(`Number(document.querySelector('#rows .row[data-seq]')?.dataset.seq) < ${before.firstSeq}`, 15_000)
  await sleep(160)
  const landing = await page.evaluate<Record<string, any>>(LIVE_LANDING)
  assert.equal(landing.existingPreserved, true, "older prepend leaves live tool, message and partial nodes intact")
  assert.equal(landing.removed, 0, "no node is removed while older rows are inserted")
  assert.ok(landing.added > 0)
  assert.equal(landing.partialAlive, true, "the streaming partial node keeps its identity")
  assert.equal(landing.partialCount, 1, "the stream never duplicates its partial row")
  assert.equal(landing.thinkingAlive, true, "the live thinking row keeps its identity")
  assert.equal(landing.toolAlive, true, "the live tool card keeps its identity")
  assert.equal(landing.liveMsgAlive, true, "the live message keeps its identity")
  assert.equal(landing.ordered, true)
  assert.ok(Math.abs(Number(landing.anchorDelta)) <= 0.5, `streaming concurrent prepend drift ${landing.anchorDelta}`)
  assert.equal(landing.hasPending, false)
  await page.waitFor(`!document.querySelector('.row-partial') && document.getElementById('run-panel').hidden === true`, 25_000)
  await page.waitFor(`Array.from(document.querySelectorAll('#rows .row-agent:not(.row-partial)')).some((row) => row.textContent.includes('流式完成标记'))`, 15_000)
  await sleep(200)
  const final = await page.evaluate<Record<string, any>>(LIVE_FINAL)
  assert.equal(final.anchorConnected, true, "finishing the stream keeps the anchored history row")
  assert.ok(Math.abs(Number(final.anchorDelta)) <= 0.5, `finishing the stream drift ${final.anchorDelta}`)
  assert.equal(final.ordered, true, "all live and older rows stay in seq order")
  assert.equal(final.unique, true)
  assert.equal(final.partialCount, 0)
  assert.equal(final.marker, true, "the streaming reply settles with its full marker")
  assert.equal(final.toolAlive, true, "the live tool card survives stream settlement")
  assert.equal(final.liveMsgAlive, true, "the live message survives stream settlement")
  assert.equal(final.toolCount, 1, "the live tool card is never duplicated")
  assert.equal(final.hasPending, false)
  assert.equal(final.hasButton, false)
  assert.equal(final.overflow, 0)
  assert.equal(await noOverflow(page), true)
  assert.deepEqual(consoleErrors(fixture.devtools.events, from), [])
  await page.close()
})

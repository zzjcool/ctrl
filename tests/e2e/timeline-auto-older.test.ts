import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { makeUserMessage, openSession } from "../../src/engine/log.ts"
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

const PAIRS = 120
const TOTAL_ROWS = PAIRS * 2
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
  window.__autoOlder = { fetches: [], times: [], delayMs: 0, failNext: 0, anchorNode: null, partialNode: null, anchorY: 0, anchorSeq: '', scrollTopBefore: 0, heightBefore: 0, existing: [], mutations: [], observer: null }
  const original = window.fetch.bind(window)
  window.fetch = async (...args) => {
    const input = args[0]
    const url = typeof input === 'string' ? input : String(input && input.url || '')
    if (!url.includes('/events?before=')) return original(...args)
    const probe = window.__autoOlder
    probe.fetches.push(url)
    probe.times.push(performance.now())
    if (probe.failNext > 0) {
      probe.failNext -= 1
      throw new Error('probe offline')
    }
    if (probe.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, probe.delayMs))
    return original(...args)
  }
  return true
})()`

function triggerScript(scrollTop: number): string {
  return `(() => {
  const timeline = document.getElementById('timeline')
  const rows = document.getElementById('rows')
  const probe = window.__autoOlder
  const previousBehavior = timeline.style.scrollBehavior
  timeline.style.scrollBehavior = 'auto'
  timeline.scrollTop = ${scrollTop}
  timeline.style.scrollBehavior = previousBehavior
  probe.existing = Array.from(rows.children)
  probe.partialNode = document.querySelector('.row-partial')
  probe.anchorNode = Array.from(rows.querySelectorAll('.row')).find((node) => {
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
      if (record.type === 'childList') {
        probe.mutations.push({ type: record.type, added: record.addedNodes.length, removed: record.removedNodes.length })
      } else {
        probe.mutations.push({ type: record.type })
      }
    }
  })
  probe.observer.observe(rows, { childList: true, subtree: false })
  timeline.dispatchEvent(new Event('scroll'))
  return { seq: probe.anchorSeq, y: probe.anchorY, scrollTop: probe.scrollTopBefore, count: rows.querySelectorAll('.row[data-seq]').length, firstSeq: Number(rows.querySelector('.row[data-seq]')?.dataset.seq || 0) }
})()`
}

const FACTS = `(() => {
  const timeline = document.getElementById('timeline')
  const rows = document.getElementById('rows')
  const probe = window.__autoOlder
  const seqs = Array.from(rows.querySelectorAll('.row[data-seq]')).map((node) => Number(node.dataset.seq))
  const anchorConnected = Boolean(probe.anchorNode && probe.anchorNode.isConnected)
  const anchorYNow = anchorConnected ? probe.anchorNode.getBoundingClientRect().top : null
  const removed = probe.mutations.reduce((sum, item) => sum + (item.removed || 0), 0)
  const added = probe.mutations.reduce((sum, item) => sum + (item.added || 0), 0)
  const main = document.getElementById('timeline')
  const hasButton = Boolean(document.getElementById('load-earlier') || document.getElementById('load-earlier-wrap') || Array.from(main.querySelectorAll('button')).some((node) => node.textContent.includes('加载更早')))
  const hasPending = Boolean(main.querySelector('.load-earlier-pending, .btn-load, .skeleton-line'))
  const partialRows = rows.querySelectorAll('.row-partial')
  const partialAlive = Boolean(probe.partialNode && probe.partialNode.isConnected)
  return {
    anchorConnected,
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
    ordered: seqs.every((seq, index) => index === 0 || seq > seqs[index - 1]),
    firstSeq: seqs[0],
    lastSeq: seqs[seqs.length - 1],
    hasButton,
    hasPending,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    overflowAnchor: getComputedStyle(timeline).overflowAnchor,
    fetches: probe.fetches.slice(),
    times: probe.times.slice(),
    partialAlive,
    partialCount: partialRows.length,
    partialText: partialRows[0] ? partialRows[0].textContent.length : 0,
    toastEntries: document.querySelectorAll('#toast .toast-entry').length,
  }
})()`

async function seedHistory(running: RunningServer): Promise<void> {
  const session = openSession("main", { home: running.ctx.agentHome })
  for (let index = 0; index < PAIRS; index += 1) {
    const tag = String(index).padStart(3, "0")
    session.append(makeUserMessage(`历史消息 ${tag}：这是一段用于顶部自动加载的较早对话内容。`, undefined, "history"))
    session.appendAssistantMessage({ text: `历史回复 ${tag}：这是较早对话的答复内容。` })
  }
}

async function startFixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-auto-older-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-auto-older-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-auto-older-chrome-"))
  const llm = await startFakeLlm()
  const running = await startServer({
    root,
    agent: "auto-older",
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
  await sleep(250)
  await page.evaluate(PROBE)
  return page
}

function runPageLine(facts: Record<string, any>): void {
  assert.equal(facts.hasButton, false, "the old load-earlier button never exists")
  assert.equal(facts.overflow, 0, "the page has no horizontal overflow")
  assert.equal(facts.overflowAnchor, "none", "the scroller disables browser anchoring for deterministic compensation")
  assert.ok(facts.rowCount >= 100, "the tail window is painted")
  assert.ok(Number.isFinite(facts.firstSeq) && facts.lastSeq >= facts.firstSeq)
}

function assertSettled(facts: Record<string, any>, before: { count: number; firstSeq: number }): void {
  assert.equal(facts.anchorConnected, true, "the anchored row keeps its node")
  assert.ok(Math.abs(Number(facts.anchorDelta)) <= 0.5, `the anchored row moved ${facts.anchorDelta}px`)
  assert.equal(facts.existingPreserved, true, "every existing row and separator keeps its identity and parent")
  assert.equal(facts.removed, 0, "no existing node is removed or replaced")
  assert.equal(facts.added > 0, true, "new older nodes are inserted before the existing list")
  assert.deepEqual(facts.mutationTypes, ["childList"], "prepending only adds child nodes")
  assert.equal(facts.ordered, true, "the timeline stays in increasing seq order")
  assert.equal(facts.hasButton, false, "no button appears while or after loading")
  assert.equal(facts.hasPending, false, "no skeleton or pending placeholder is mounted")
  assert.equal(facts.overflow, 0)
  assert.ok(facts.rowCount > before.count, "older rows were prepended")
  assert.ok(facts.firstSeq < before.firstSeq, "new rows sit before the old oldest row")
  const scrollDelta = facts.scrollTopAfter - facts.scrollTopBefore
  const heightDelta = facts.heightAfter - facts.heightBefore
  assert.ok(Math.abs(scrollDelta - heightDelta) <= 1.5, `scrollTop delta ${scrollDelta} matches inserted height ${heightDelta}`)
}

async function runConfigCase(fixture: Fixture, config: { label: string; viewport: Viewport; scheme: "light" | "dark"; dpr: number }): Promise<void> {
  const page = await openConfig(fixture, config)
  const initial = await page.evaluate<Record<string, any>>(FACTS)
  runPageLine(initial)
  await page.evaluate(`window.__autoOlder.delayMs = 180; true`)
  const before = await page.evaluate<Record<string, any>>(triggerScript(240))
  await page.waitFor(`window.__autoOlder.fetches.length === 1`, 5_000)
  await sleep(60)
  const flying = await page.evaluate<Record<string, any>>(FACTS)
  assert.equal(flying.rowCount, initial.rowCount, "no rows change while the older page is in flight")
  assert.equal(flying.added, 0)
  assert.equal(flying.removed, 0)
  assert.equal(flying.anchorConnected, true)
  assert.ok(Math.abs(Number(flying.anchorDelta)) <= 0.5)
  assert.equal(flying.scrollTopAfter, flying.scrollTopBefore, "the viewport stays put while loading")
  assert.equal(flying.hasButton, false)
  assert.equal(flying.hasPending, false)
  assert.match(String(flying.fetches[0]), new RegExp(`/events\\?before=${before.firstSeq}&tail=100&view=conversation$`))
  await page.waitFor(`document.querySelectorAll('#rows .row[data-seq]').length > ${initial.rowCount}`, 15_000)
  await page.evaluate(`window.__autoOlder.delayMs = 0; true`)
  await sleep(180)
  const landed = await page.evaluate<Record<string, any>>(FACTS)
  assertSettled(landed, { count: initial.rowCount, firstSeq: initial.firstSeq })
  assert.equal(landed.fetches.length, 1, "one page in flight stays one request")
  assert.equal(await noOverflow(page), true)
  await page.close()
}

async function waitFetch(page: PageContext, expected: number): Promise<void> {
  await page.waitFor(`window.__autoOlder.fetches.length === ${expected}`, 8_000)
}

function sendHome(page: PageContext): Promise<void> {
  return (async () => {
    await page.devtools.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Home", code: "Home", windowsVirtualKeyCode: 36 }, page.sessionId)
    await page.devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Home", code: "Home", windowsVirtualKeyCode: 36 }, page.sessionId)
  })()
}

async function sendTurn(running: RunningServer, text: string): Promise<void> {
  const response = await fetch(`${running.url}/api/agent/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  })
  assert.equal(response.status, 202, await response.text())
}

async function waitForActiveStream(running: RunningServer, expected: number): Promise<void> {
  const deadline = Date.now() + 12_000
  while ((running.ctx.streams?.stats()?.active ?? 0) < expected) {
    if (Date.now() > deadline) throw new Error("page never opened the SSE stream")
    await sleep(50)
  }
}

test("older history loads silently on approach with stable nodes and zero anchor movement across both viewports and themes", { timeout: 240_000 }, async () => {
  const fixture = fixtureOf()
    const from = fixture.devtools.events.length
    for (const config of CASES) await runConfigCase(fixture, config)
    assert.deepEqual(consoleErrors(fixture.devtools.events, from), [], "no console errors on any viewport or theme")
})

test("repeated scroll and keyboard triggers walk to the oldest history and then stop", { timeout: 120_000 }, async () => {
  const fixture = fixtureOf()
    const page = await openConfig(fixture, CASES[0])
    let rows = 100
    let fetches = 0
    for (let pageIndex = 0; pageIndex < 6 && rows < TOTAL_ROWS; pageIndex += 1) {
      const before = await page.evaluate<Record<string, any>>(triggerScript(200))
      if (pageIndex === 1) await sendHome(page)
      fetches += 1
      await waitFetch(page, fetches)
      await page.waitFor(`document.querySelectorAll('#rows .row[data-seq]').length > ${rows}`, 15_000)
      await sleep(500)
      const facts = await page.evaluate<Record<string, any>>(FACTS)
      assertSettled(facts, { count: rows, firstSeq: before.firstSeq })
      rows = facts.rowCount
    }
    assert.equal(rows, TOTAL_ROWS, "every seeded historical row landed")
    const latest = await page.evaluate<Record<string, any>>(FACTS)
    assert.equal(latest.firstSeq, 1)
    assert.equal(latest.lastSeq, TOTAL_ROWS)
    const emptyBefore = latest.fetches.length
    await page.evaluate(triggerScript(160))
    await sleep(400)
    const afterEmpty = await page.evaluate<Record<string, any>>(FACTS)
    assert.equal(afterEmpty.rowCount, TOTAL_ROWS, "the oldest page inserts nothing new")
    assert.equal(afterEmpty.fetches.length, emptyBefore, "the oldest boundary request stops")
    assert.equal(afterEmpty.hasButton, false)
    await page.evaluate(`(() => { const timeline = document.getElementById('timeline'); timeline.scrollTop = 0; timeline.dispatchEvent(new Event('scroll')); return true })()`)
    await sleep(600)
    const repeated = await page.evaluate<Record<string, any>>(FACTS)
    assert.equal(repeated.fetches.length, emptyBefore, "the exhausted top never requests again")
    assert.equal(await page.evaluate<number>(`document.getElementById('timeline').scrollTop`), 0)
    assert.equal(await noOverflow(page), true)
    assert.deepEqual(consoleErrors(fixture.devtools.events, 0), [])
    await page.close()
})

test("a silent failure keeps the viewport still and retries with backoff", { timeout: 60_000 }, async () => {
  const fixture = fixtureOf()
    const page = await openConfig(fixture, CASES[1])
    const before = await page.evaluate<Record<string, any>>(FACTS)
    await page.evaluate(`window.__autoOlder.failNext = 1; true`)
    await page.evaluate(triggerScript(100))
    await waitFetch(page, 1)
    await sleep(250)
    const failed = await page.evaluate<Record<string, any>>(FACTS)
    assert.equal(failed.rowCount, before.rowCount, "a failed page inserts no rows")
    assert.equal(failed.added, 0)
    assert.equal(failed.removed, 0)
    assert.equal(failed.scrollTopAfter, failed.scrollTopBefore, "a failure leaves the scrollbar untouched")
    assert.equal(failed.anchorConnected, true)
    assert.ok(Math.abs(Number(failed.anchorDelta)) <= 0.5)
    assert.equal(failed.toastEntries, 0, "the failure stays silent")
    assert.equal(failed.hasButton, false)
    await page.waitFor(`window.__autoOlder.fetches.length === 2`, 6_000)
    const retried = await page.evaluate<Record<string, any>>(FACTS)
    assert.ok(Number(retried.times[1]) - Number(retried.times[0]) >= 650, "the retry waits for the backoff")
    await page.waitFor(`document.querySelectorAll('#rows .row[data-seq]').length > ${before.rowCount}`, 10_000)
    await sleep(180)
    const landed = await page.evaluate<Record<string, any>>(FACTS)
    assertSettled(landed, { count: before.rowCount, firstSeq: before.firstSeq })
    assert.equal(landed.toastEntries, 0)
    assert.deepEqual(consoleErrors(fixture.devtools.events, 0), [])
    await page.close()
})

test("a streaming live reply keeps running while an older page is prepended above it", { timeout: 90_000 }, async () => {
  const fixture = fixtureOf()
    const page = await openConfig(fixture, CASES[0])
    await waitForActiveStream(fixture.running, 1)
    const before = await page.evaluate<Record<string, any>>(FACTS)
    const words = Array.from({ length: 35 }, (_, index) => `流式片段${index + 1}`).join(" ")
    fixture.llm.push({ content: `流式回复开头 ${words} 流式完成标记`, stream: true })
    await sendTurn(fixture.running, "流式输出时也要能静默加载更早历史")
    await page.waitFor(`document.querySelector('.row-partial') && document.querySelector('.row-partial').textContent.includes('流式回复开头')`, 15_000)
    await page.evaluate(triggerScript(240))
    await waitFetch(page, 1)
    await page.waitFor(`document.querySelectorAll('#rows .row[data-seq]').length > ${before.rowCount}`, 15_000)
    await sleep(160)
    const landed = await page.evaluate<Record<string, any>>(FACTS)
    assertSettled(landed, { count: before.rowCount, firstSeq: before.firstSeq })
    assert.equal(landed.partialAlive, true, "the streaming row keeps its node while older rows are inserted")
    assert.equal(landed.partialCount, 1, "the stream never paints a duplicate partial row")
    assert.ok(landed.partialText > 0, "the stream keeps painting text")
    await page.waitFor(`document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes('流式完成标记'))`, 25_000)
    await sleep(150)
    const final = await page.evaluate<Record<string, any>>(FACTS)
    assert.equal(final.ordered, true, "the live reply remains in seq order after older rows land")
    assert.equal(final.partialCount, 0)
    assert.equal(final.anchorConnected, true)
    assert.ok(Math.abs(Number(final.anchorDelta)) <= 0.5, "finishing the stream does not shift the anchored history row")
    assert.equal(final.overflow, 0)
    assert.deepEqual(consoleErrors(fixture.devtools.events, 0), [])
    await page.close()
})

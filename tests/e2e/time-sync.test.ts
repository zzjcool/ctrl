import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { startFakeLlm, type FakeLlm } from "../support/fake-llm.ts"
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

const SHOTS = "/tmp/time-sync-shots"
const TICKS = "/tmp/time-sync-shots/ticks.json"

const CASES: Array<{ viewport: Viewport; dpr: number; theme: "light" | "dark"; label: string }> = [
  { viewport: { width: 390, height: 844, mobile: true }, dpr: 3, theme: "light", label: "390 light" },
  { viewport: { width: 390, height: 844, mobile: true }, dpr: 3, theme: "dark", label: "390 dark" },
  { viewport: { width: 1280, height: 900, mobile: false }, dpr: 1, theme: "light", label: "1280 light" },
  { viewport: { width: 1280, height: 900, mobile: false }, dpr: 1, theme: "dark", label: "1280 dark" },
]

function parseDurationMs(text: string): number {
  const raw = String(text ?? "").trim()
  let match = /^(\d+)ms$/.exec(raw)
  if (match) return Number(match[1])
  match = /^(\d+(?:\.\d+)?)s$/.exec(raw)
  if (match) return Math.round(Number(match[1]) * 1000)
  match = /^(\d+)m(\d{2})s$/.exec(raw)
  if (match) return (Number(match[1]) * 60 + Number(match[2])) * 1000
  return Number.NaN
}

function parseTimerSeconds(text: string): number {
  const raw = String(text ?? "").trim()
  if (raw === "") return Number.NaN
  if (/^\d+s$/.test(raw)) return Number(raw.slice(0, -1))
  const parts = raw.split(":").map(Number)
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  return Number.NaN
}

async function isolateLocalTurn(page: PageContext): Promise<void> {
  await page.evaluate(`(async () => {
    const stream = await import('/stream.js')
    const store = await import('/store.js')
    stream.stopStream()
    window.EventSource = undefined
    const realFetch = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : (input && input.url) || ''
      if (url.includes('/api/v1/time')) return realFetch(input, init)
      if (url.startsWith('/api/v1/agent/events') || url === '/api/v1/agent' || url.includes('/api/stream')) {
        const turn = store.state.turn && store.state.turn.running ? store.state.turn : { running: false }
        const body = { events: [], total: Number(store.state.eventCount) || 0, turn }
        return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }))
      }
      return realFetch(input, init)
    }
    return true
  })()`)
}

const TIME_PROBE = `(async () => {
  const response = await fetch('/api/v1/time', { cache: 'no-store' })
  const body = await response.json()
  const time = await import('/time-sync.js')
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (time.timeState().synced && time.timeState().syncCount > 0) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  const state = time.timeState()
  return {
    status: response.status,
    cache: response.headers.get('cache-control'),
    etag: response.headers.get('etag'),
    nowMs: body.nowMs,
    serverNow: body.serverNow,
    synced: state.synced,
    rttMs: state.rttMs,
    uncertaintyMs: state.uncertaintyMs,
    offsetMs: state.offsetMs,
    delta: time.syncedNow() - Date.now(),
  }
})()`

const FIRST_PAINT = `(async () => {
  const store = await import('/store.js')
  const pending = await import('/pending.js')
  const started = new Date(Date.now() - 2000).toISOString()
  store.state.turn = { running: true, startedAt: started, phase: 'writing' }
  pending.syncRunPanel()
  return {
    timer: document.getElementById('timer').textContent,
    hidden: document.getElementById('status-clock').hidden,
    started,
  }
})()`

const TIMER_STATE = `(() => ({
  timer: document.getElementById('timer').textContent,
  hidden: document.getElementById('status-clock').hidden,
  panelHidden: document.getElementById('run-panel').hidden,
}))()`

async function setRunningTurn(page: PageContext, startedAt: string): Promise<void> {
  await page.evaluate(`(async () => {
    const store = await import('/store.js')
    const pending = await import('/pending.js')
    store.state.turn = { running: true, startedAt: ${JSON.stringify(startedAt)}, phase: 'writing' }
    pending.syncRunPanel()
    return true
  })()`)
}

async function stopTurn(page: PageContext): Promise<void> {
  await page.evaluate(`(async () => {
    const store = await import('/store.js')
    const pending = await import('/pending.js')
    store.state.turn = { running: false }
    pending.syncRunPanel()
    return true
  })()`)
}

async function timeProbe(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(TIME_PROBE)
}

async function verifyCalibration(page: PageContext): Promise<Array<Record<string, any>>> {
  const frames = await page.evaluate<Record<string, any>>(`(async () => {
    const time = await import('/time-sync.js')
    const store = await import('/store.js')
    const pending = await import('/pending.js')
    const realFetch = window.fetch.bind(window)
    let probes = 0
    let skew = 500
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : (input && input.url) || ''
      if (url.includes('/api/v1/time')) {
        probes += 1
        const now = Date.now()
        return Promise.resolve(new Response(JSON.stringify({ serverNow: new Date(now + skew).toISOString(), nowMs: now + skew }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }))
      }
      return realFetch(input, init)
    }
    time.resetTimeSync()
    time.startTimeSync()
    for (let attempt = 0; attempt < 120; attempt += 1) {
      if (time.timeState().synced && time.timeState().syncCount > 0) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const first = time.timeState()
    const firstSnap = { offset: first.offsetMs, rampRemaining: first.ramp ? first.ramp.remainingMs : 0 }
    skew = 1000
    const started = new Date(Date.now() + 1000 - 2000).toISOString()
    store.state.turn = { running: true, startedAt: started, phase: 'writing' }
    pending.syncRunPanel()
    const samples = []
    const begin = performance.now()
    void time.syncTimeNow({ force: true })
    await new Promise((resolve) => {
      const tick = () => {
        const state = time.timeState()
        samples.push({
          t: performance.now() - begin,
          offset: state.offsetMs,
          rampRemaining: state.ramp ? state.ramp.remainingMs : 0,
          timer: document.getElementById('timer').textContent,
          now: time.syncedNow(),
          started: Date.parse(started),
        })
        if (performance.now() - begin < 1600) requestAnimationFrame(tick)
        else resolve(null)
      }
      requestAnimationFrame(tick)
    })
    store.state.turn = { running: false }
    pending.syncRunPanel()
    window.fetch = realFetch
    return { probes, samples, firstSnap }
  })()`)
  assert.ok(frames.probes >= 2, "calibration begins with time requests")
  assert.ok(Math.abs(frames.firstSnap.offset - 500) <= 5, `the first sync snaps to the server offset immediately, got ${frames.firstSnap.offset}`)
  assert.equal(frames.firstSnap.rampRemaining, 0, "the first sync never ramps the clock while timers already need it")
  const samples = frames.samples as Array<Record<string, any>>
  assert.ok(samples.length >= 12, `frame sampling captured ${samples.length} frames`)
  let lastOffset = samples[0].offset
  let lastSeconds = parseTimerSeconds(samples[0].timer)
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index]
    if (index > 0) {
      assert.ok(sample.offset >= lastOffset - 0.01, "offset never moves backwards during calibration")
      assert.ok(sample.offset - lastOffset <= 80, `offset step ${sample.offset - lastOffset} stays smooth`)
      const seconds = parseTimerSeconds(sample.timer)
      assert.ok(Number.isFinite(seconds), `timer text is readable: ${sample.timer}`)
      assert.ok(seconds >= lastSeconds, "displayed elapsed never moves backwards")
      assert.ok(seconds - lastSeconds <= 1, "displayed elapsed never jumps by more than one second")
      lastSeconds = seconds
    }
    lastOffset = sample.offset
  }
  assert.ok(Math.abs(samples.at(-1)!.offset - 1000) <= 5, `offset converges to 1000ms, got ${samples.at(-1)!.offset}`)
  const final = samples.at(-1)!
  const expectedSeconds = (final.now - final.started) / 1000
  assert.ok(Math.abs(parseTimerSeconds(final.timer) - expectedSeconds) <= 1.2, "final run panel time matches calibrated server elapsed")
  assert.ok(samples.some((sample) => sample.rampRemaining > 0), "later calibration uses a visible ramp window rather than an instant jump")
  return samples
}

async function verifyToolCard(page: PageContext, running: RunningServer, fake: FakeLlm): Promise<void> {
  fake.push({ toolCalls: [{ name: "timed_probe", arguments: { ms: 420 } }] })
  fake.push({ content: "timed probe complete" })
  const response = await fetch(`${running.url}/api/agent/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "run the timed probe" }),
  })
  assert.equal(response.status, 202, await response.text())
  await page.waitFor(`Array.from(document.querySelectorAll('.row-tool .tool')).some((card) => {
    const dur = card.querySelector('.tool-dur')
    return card.dataset.state === 'ok' && card.querySelector('.tool-state')?.textContent === '已完成' && Boolean(dur) && dur.textContent === dur.getAttribute('data-text') && card.querySelectorAll('.tool-dur-wheel').length === 0
  })`, 20_000)
  const card = await page.evaluate<Record<string, any>>(`(() => {
    const cards = Array.from(document.querySelectorAll('.row-tool .tool')).filter((node) => node.querySelector('.tool-name')?.textContent === 'timed_probe')
    const node = cards.at(-1)
    if (!node) return { found: false }
    const dur = node.querySelector('.tool-dur')
    return {
      found: true,
      text: dur ? dur.textContent : '',
      attr: dur ? dur.getAttribute('data-text') : '',
      aria: dur ? dur.getAttribute('aria-label') : '',
      rolling: node.querySelectorAll('.tool-dur-wheel').length,
      state: node.dataset.state,
      height: node.getBoundingClientRect().height,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`)
  assert.equal(card.found, true, "timed tool card landed")
  assert.equal(card.state, "ok")
  assert.equal(card.text, card.attr)
  assert.equal(card.text, card.aria)
  assert.equal(card.rolling, 0)
  assert.ok(card.height <= 121 && card.height >= 119, `tool card height stays 120px, got ${card.height}`)
  assert.equal(card.overflow, 0)
  const eventsReply = await fetch(`${running.url}/api/v1/agent/events?view=cards&tail=30`)
  assert.equal(eventsReply.status, 200)
  const payload = (await eventsReply.json()) as { cards?: Array<Record<string, any>> }
  const serverCard = (payload.cards ?? []).find((entry) => entry.kind === "tool" && entry.name === "timed_probe" && entry.status === "ok")
  assert.ok(serverCard, "server card projection carries the timed tool")
  assert.ok(typeof serverCard.durationMs === "number" && serverCard.durationMs >= 400, `server duration is real: ${serverCard.durationMs}`)
  assert.equal(parseDurationMs(String(card.text)), serverCard.durationMs, "finished tool duration matches server durationMs exactly")
  assert.equal(typeof serverCard.startedAt, "string")
  assert.equal(typeof serverCard.endedAt, "string")
  await page.waitFor(`document.getElementById('run-panel').hidden === true`, 15_000)
  await sleep(250)
}

async function verifyRunPanelClock(page: PageContext): Promise<void> {
  await isolateLocalTurn(page)
  await sleep(350)
  const first = await page.evaluate<Record<string, any>>(FIRST_PAINT)
  assert.equal(first.hidden, false, "run panel clock renders on the first frame")
  assert.ok(/^\d+s$/.test(String(first.timer)), `first frame timer is immediate: ${first.timer}`)
  const firstSeconds = parseTimerSeconds(String(first.timer))
  assert.ok(firstSeconds >= 1 && firstSeconds <= 3, `first frame counts from server startedAt: ${first.timer}`)
  await sleep(2300)
  const afterTick = await page.evaluate<Record<string, any>>(TIMER_STATE)
  const ticked = parseTimerSeconds(String(afterTick.timer))
  assert.ok(ticked >= firstSeconds + 1, `run panel clock advances by a second: ${first.timer} -> ${afterTick.timer}`)
  await page.evaluate(`(async () => {
    window.__hiddenProbe = false
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__hiddenProbe })
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (window.__hiddenProbe ? 'hidden' : 'visible') })
    window.__hiddenProbe = true
    document.dispatchEvent(new Event('visibilitychange'))
    return true
  })()`)
  const hiddenBefore = await page.evaluate<Record<string, any>>(TIMER_STATE)
  const hiddenStateBefore = await page.evaluate<any>("(async () => (await import('/time-sync.js')).timeState())()")
  await sleep(1250)
  const hiddenAfter = await page.evaluate<Record<string, any>>(TIMER_STATE)
  const hiddenStateAfter = await page.evaluate<any>("(async () => (await import('/time-sync.js')).timeState())()")
  assert.ok(hiddenAfter.timer !== "", "hidden page still shows the elapsed clock")
  assert.ok(hiddenStateAfter.tickCount > hiddenStateBefore.tickCount, "shared ticker keeps ticking while hidden")
  assert.equal(hiddenStateAfter.syncCount, hiddenStateBefore.syncCount, "hidden page pauses network sync")
  await page.evaluate(`(async () => {
    window.__hiddenProbe = false
    document.dispatchEvent(new Event('visibilitychange'))
    return true
  })()`)
  await sleep(900)
  const resumeState = await page.evaluate<any>("(async () => (await import('/time-sync.js')).timeState())()")
  assert.ok(resumeState.syncCount > hiddenStateBefore.syncCount, "visible page resyncs the clock")
  const resumed = await page.evaluate<Record<string, any>>(TIMER_STATE)
  assert.ok(parseTimerSeconds(String(resumed.timer)) >= parseTimerSeconds(String(hiddenAfter.timer)) + 1, "visible page catches up")
  await page.evaluate(`(async () => {
    delete document.hidden
    delete document.visibilityState
    return true
  })()`)
  await stopTurn(page)
}

async function verifyMainCase(page: PageContext, running: RunningServer, fake: FakeLlm): Promise<void> {
  const probe = await timeProbe(page)
  assert.equal(probe.status, 200)
  assert.equal(probe.cache, "no-store")
  assert.equal(probe.etag, null)
  assert.equal(Date.parse(String(probe.serverNow)), Number(probe.nowMs))
  assert.equal(probe.synced, true)
  assert.ok(Number.isFinite(probe.rttMs) && probe.rttMs >= 0)
  assert.ok(Math.abs(probe.uncertaintyMs - probe.rttMs / 2) < 0.001)
  assert.ok(Math.abs(probe.delta) < 300, `calibrated clock stays close to server, delta ${probe.delta}ms`)
  await verifyToolCard(page, running, fake)
  await verifyRunPanelClock(page)
}

async function verifyCalibrationCase(page: PageContext): Promise<void> {
  const samples = await verifyCalibration(page)
  await mkdir(SHOTS, { recursive: true })
  await writeFile(TICKS, JSON.stringify(samples, null, 2))
}

async function verifyBootCase(page: PageContext): Promise<void> {
  const probe = await timeProbe(page)
  assert.equal(probe.status, 200)
  assert.equal(probe.cache, "no-store")
  assert.equal(probe.synced, true)
  assert.ok(Math.abs(probe.delta) < 300, `clock delta stays small: ${probe.delta}`)
  await isolateLocalTurn(page)
  await sleep(350)
  const first = await page.evaluate<Record<string, any>>(FIRST_PAINT)
  assert.equal(first.hidden, false)
  assert.ok(/^\d+s$/.test(String(first.timer)), `immediate timer on ${first.timer}`)
  await sleep(2300)
  const next = await page.evaluate<Record<string, any>>(TIMER_STATE)
  assert.ok(parseTimerSeconds(String(next.timer)) >= parseTimerSeconds(String(first.timer)) + 1, `timer advances ${first.timer} -> ${next.timer}`)
  await stopTurn(page)
}

test("unified clock calibrates smoothly, stays consistent across tool cards and run panel and pauses network sync while hidden", { timeout: 240_000 }, async () => {
  const fake = await startFakeLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-time-sync-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-time-sync-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-time-sync-chrome-"))
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  let running: RunningServer | null = null
  try {
    running = await startServer({
      root,
      agent: "time-sync-e2e",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
      focusRuntime: new FakeFocusActorRuntime(),
      env: {
        ...process.env,
        PI_DURABLE_API_KEY: "test-key",
        PI_DURABLE_BASE_URL: fake.url,
        PI_DURABLE_MODEL: "fake-model",
      },
    })
    seedFakePiAuth(running.ctx.root, fake.url)
    const originalToolsForTurn = running.ctx.toolsForTurn
    const timedTool = {
      name: "timed_probe",
      description: "Run a deterministic delayed probe for time sync tests.",
      parameters: {
        type: "object",
        properties: { ms: { type: "number" } },
        required: ["ms"],
        additionalProperties: false,
      },
      async execute(args: Record<string, unknown>) {
        const ms = Math.max(0, Math.min(5000, Number(args.ms) || 0))
        await sleep(ms)
        return { ok: true, output: `timed probe finished after ${ms}ms` }
      },
    }
    const server = running
    server.ctx.toolsForTurn = () => [...(originalToolsForTurn ? originalToolsForTurn() : server.ctx.tools), timedTool]
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${server.port}/`
    await mkdir(SHOTS, { recursive: true })
    for (const entry of CASES) {
      const from = devtools.events.length
      const page = await openPage(devtools, url, entry.viewport, entry.theme)
      try {
        await devtools.send(
          "Emulation.setDeviceMetricsOverride",
          { width: entry.viewport.width, height: entry.viewport.height, deviceScaleFactor: entry.dpr, mobile: entry.viewport.mobile },
          page.sessionId,
        )
        if (entry.viewport.mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, page.sessionId)
        await devtools.send("Page.bringToFront", {}, page.sessionId)
        await page.waitFor(`Boolean(document.getElementById('composer')) && !document.getElementById('timeline').classList.contains('is-booting')`, 25_000)
        if (entry.label === "1280 light") await verifyMainCase(page, server, fake)
        else await verifyBootCase(page)
        if (entry.label === "1280 light") await verifyCalibrationCase(page)
        assert.equal(await noOverflow(page), true, `${entry.label}: no horizontal overflow`)
        assert.deepEqual(consoleErrors(devtools.events, from), [], `${entry.label}: no console errors`)
        await page.screenshot(path.join(SHOTS, `time-sync-${entry.label.replace(" ", "-")}.png`))
      } finally {
        await page.close()
      }
    }
    devtools.close()
  } finally {
    await closeChrome(chrome)
    if (running !== null) await running.close()
    await fake.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})

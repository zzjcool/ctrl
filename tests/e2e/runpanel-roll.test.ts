import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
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

const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false, dpr: 1 }
const MARKER = "ROLL-TEST-END"

interface WheelFrame {
  h: number
  ty: number
  topIndex: number
  topDigit: string | null
  nextDigit: string | null
  frac: number
  dir: string | null
  animations: number
}

interface LayerFrame {
  kind: string
  text: string
  y: number
}

interface FooterLayout {
  bodyLen: number
  hasMeta: boolean
  timeText: string
  timeOpacity: number
  buttonOpacity: number
  metaWidth: number
  quoteWidth: number
  animations: number
}

interface RollSample {
  t: number
  text: string
  aria: string[]
  words: string[]
  wheels: WheelFrame[]
  layers: LayerFrame[]
  stage: boolean
  rollingCells: number
  phase: string
  panelHidden: boolean
  box: { w: number; h: number } | null
  layout: FooterLayout | null
}

interface RollConfig {
  viewport: Viewport
  scheme: "light" | "dark"
  label: string
  skewMs: number
}

function probeSource(): string {
  return `(() => {
  const nice = (v) => Math.round(v * 1000) / 1000
  const tyOf = (value) => {
    const m = /translateY\\((-?[\\d.]+)px\\)/.exec(String(value || ''))
    if (m) return Number(m[1])
    const matrix = /matrix\\(([^)]+)\\)/.exec(String(value || ''))
    if (matrix) { const parts = matrix[1].split(','); return parts.length === 6 ? Number(parts[5]) : 0 }
    return 0
  }
  const wheelsOf = (timer) => Array.from(timer ? timer.querySelectorAll('.num-wheel') : []).map((wheel) => {
    const cell = wheel.closest ? wheel.closest('.num-cell') : wheel.parentElement
    const h = cell ? cell.getBoundingClientRect().height : 0
    const glyphs = Array.from(wheel.querySelectorAll('.num-digit')).map((node) => node.textContent)
    const ty = tyOf(getComputedStyle(wheel).transform)
    const topIndex = h > 0 ? -ty / h : 0
    const first = Math.floor(topIndex + 1e-4)
    const animations = typeof wheel.getAnimations === 'function' ? wheel.getAnimations().length : 0
    return { h: nice(h), ty: nice(ty), topIndex: nice(topIndex), topDigit: glyphs[first] ?? null, nextDigit: glyphs[first + 1] ?? null, frac: nice(topIndex - first), dir: cell ? cell.getAttribute('data-dir') : null, animations }
  })
  const layersOf = (timer) => Array.from(timer ? timer.querySelectorAll('.num-roll-layer') : []).map((layer) => ({
    kind: layer.classList.contains('is-roll-old') ? 'old' : layer.classList.contains('is-roll-new') ? 'new' : 'plain',
    text: Array.from(layer.querySelectorAll('.num-glyph, .num-roll-lit')).map((node) => node.textContent).join(''),
    y: nice(tyOf(getComputedStyle(layer).transform)),
  }))
  const layoutOf = () => {
    const partial = document.querySelector('#rows > .row-partial')
    if (!partial) return null
    const body = partial.querySelector(':scope > .row-body')
    const meta = partial.querySelector(':scope > .row-meta')
    const time = meta ? meta.querySelector(':scope > .row-time') : null
    const button = meta ? meta.querySelector(':scope > .row-quote-btn') : null
    const metaRect = meta ? meta.getBoundingClientRect() : null
    const buttonRect = button ? button.getBoundingClientRect() : null
    return {
      bodyLen: body ? (body.textContent || '').trim().length : 0,
      hasMeta: Boolean(meta),
      timeText: time ? time.textContent : '',
      timeOpacity: time ? Number(getComputedStyle(time).opacity) : 0,
      buttonOpacity: button ? Number(getComputedStyle(button).opacity) : 0,
      metaWidth: metaRect ? nice(metaRect.width) : 0,
      quoteWidth: buttonRect ? nice(buttonRect.width) : 0,
      animations: [meta, time, button].filter(Boolean).reduce((count, node) => count + node.getAnimations().length, 0),
    }
  }
  const sampleNow = (withLayout = false) => {
    const timer = document.getElementById('timer')
    const panel = document.getElementById('run-panel')
    const box = timer ? timer.getBoundingClientRect() : null
    const tokens = timer ? Array.from(timer.querySelectorAll('.num-token')) : []
    return {
      t: performance.now(),
      text: timer ? timer.textContent : '',
      aria: tokens.map((node) => node.getAttribute('aria-label') || ''),
      words: tokens.map((node) => node.textContent || ''),
      wheels: wheelsOf(timer),
      layers: layersOf(timer),
      stage: Boolean(timer && timer.querySelector('.num-roll-stage')),
      rollingCells: timer ? timer.querySelectorAll('.num-cell.is-rolling').length : 0,
      phase: panel && panel.dataset ? panel.dataset.phase || '' : '',
      panelHidden: panel ? panel.hidden : true,
      box: box ? { w: nice(box.width), h: nice(box.height) } : null,
      layout: withLayout ? layoutOf() : null,
    }
  }
  const state = { active: false, samples: [], t0: 0 }
  const tick = () => {
    if (!state.active) return
    state.samples.push(sampleNow(state.samples.length % 4 === 0))
    requestAnimationFrame(tick)
  }
  window.__rollProbe = {
    start() { state.samples = []; state.t0 = performance.now(); state.active = true; requestAnimationFrame(tick); return true },
    stop() { state.active = false; return state.samples },
    now: sampleNow,
  }
  return true
})()`
}

async function waitReady(page: PageContext): Promise<void> {
  await page.waitFor(
    `Boolean(document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting') && document.getElementById('composer') && document.getElementById('input'))`,
    20_000,
  )
  await page.waitFor(`document.body.dataset.conn === 'live'`, 10_000).catch(() => {})
  await page.waitFor(`import('/time-sync.js').then((module) => module.timeState().synced === true)`, 10_000).catch(() => {})
  await sleep(220)
}

async function applySkew(devtools: Devtools, page: PageContext, skewMs: number): Promise<void> {
  if (skewMs === 0) return
  await devtools.send(
    "Page.addScriptToEvaluateOnNewDocument",
    { source: `(() => { const original = Date.now.bind(Date); Date.now = () => original() + (${skewMs}) })()` },
    page.sessionId,
  )
  await devtools.send("Page.reload", {}, page.sessionId)
  await waitReady(page)
}

async function waitForStream(running: RunningServer, expected: number): Promise<void> {
  const deadline = Date.now() + 12_000
  while ((running.ctx.streams?.stats()?.active ?? 0) < expected) {
    if (Date.now() > deadline) throw new Error("page never opened the SSE stream")
    await sleep(50)
  }
}

async function sendTurn(running: RunningServer, text: string): Promise<void> {
  const response = await fetch(`${running.url}/api/agent/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  })
  assert.equal(response.status, 202, await response.text())
}

function assertSingleRoll(samples: RollSample[], target: number, label: string): void {
  const targetText = `${target}s`
  const oldDigit = String(target - 1)
  const newDigit = String(target)
  const oldBase = (target - 1) + 10
  const newBase = target + 10
  const frames = samples.filter((sample) => sample.text === targetText && sample.wheels.length === 1)
  assert.ok(frames.length >= 2, `${label}: ${targetText} produced wheel frames`)
  let mid = 0
  let maxIndex = Number.NEGATIVE_INFINITY
  for (const sample of frames) {
    const wheel = sample.wheels[0]
    assert.equal(wheel.dir, "up", `${label}: ${targetText} rolls upward as time grows`)
    assert.ok(wheel.animations >= 1, `${label}: ${targetText} wheel runs as a compositor animation`)
    assert.ok(wheel.topDigit === oldDigit || wheel.topDigit === newDigit, `${label}: ${targetText} top glyph is old/new, got ${wheel.topDigit}`)
    assert.ok([newDigit, String(target + 1)].includes(String(wheel.nextDigit)), `${label}: ${targetText} next glyph is the incoming value, got ${wheel.nextDigit}`)
    assert.ok(wheel.topIndex >= oldBase - 0.02 && wheel.topIndex <= newBase + 0.02, `${label}: ${targetText} pitch spans ${oldBase}..${newBase}, got ${wheel.topIndex}`)
    if (wheel.topDigit === oldDigit && wheel.nextDigit === newDigit && wheel.frac > 0.05 && wheel.frac < 0.95) mid += 1
    maxIndex = Math.max(maxIndex, wheel.topIndex)
  }
  assert.ok(mid >= 1, `${label}: ${targetText} visibly rolls old→new mid-flight`)
  assert.ok(maxIndex >= newBase - 0.05, `${label}: ${targetText} wheel reaches the next digit, got ${maxIndex}`)
}

function assertStatic(samples: RollSample[], text: string, aria: string[], words: string[], label: string): void {
  const last = [...samples].reverse().find((sample) => sample.text === text && sample.wheels.length === 0 && !sample.stage)
  assert.ok(last, `${label}: ${text} settles to a static frame`)
  assert.deepEqual(last.aria, aria, `${label}: ${text} aria matches the final value`)
  assert.deepEqual(last.words, words, `${label}: ${text} visible tokens match the final value`)
  assert.equal(last.rollingCells, 0, `${label}: ${text} clears rolling cells after settle`)
}

async function runLiveTurn(devtools: Devtools, running: RunningServer, llm: FakeLlm, errorsFrom: number, config: RollConfig): Promise<void> {
  const page = await openPage(devtools, running.url, config.viewport, config.scheme)
  try {
    await waitReady(page)
    await applySkew(devtools, page, config.skewMs)
    await waitForStream(running, 1)
    await page.evaluate(probeSource())
    await page.evaluate(`window.__rollProbe.start()`)
    llm.push({ delayMs: 1_200, toolCalls: [{ name: "roll_probe", arguments: { ms: 2_600 } }] })
    llm.push({ delayMs: 1_000, content: `完成 ${MARKER}` })
    await sendTurn(running, "检查 run panel 计时滚动")
    await page.waitFor(`document.getElementById('run-panel') && document.getElementById('run-panel').hidden === false`, 8_000)
    await page.waitFor(`document.getElementById('run-panel').hidden === true`, 20_000)
    await sleep(160)
    const samples = await page.evaluate<RollSample[]>(`window.__rollProbe.stop()`)
    const phases = new Set(samples.filter((sample) => !sample.panelHidden).map((sample) => sample.phase))
    assert.ok(phases.has("waiting"), `${config.label}: waiting phase was sampled`)
    assert.ok(phases.has("tool"), `${config.label}: tool phase was sampled`)
    for (const target of [1, 2, 3, 4]) assertSingleRoll(samples, target, config.label)
    assertStatic(samples, "4s", ["4"], ["4"], config.label)
    const rollBoxes = samples.filter((sample) => sample.wheels.length > 0 && sample.box !== null)
    assert.ok(rollBoxes.length > 0 && rollBoxes.every((sample) => sample.box?.h === 20), `${config.label}: timer row height stays 20px while rolling`)
    assert.equal(await noOverflow(page), true, `${config.label}: no horizontal overflow`)
    assert.deepEqual(consoleErrors(devtools.events, errorsFrom), [], `${config.label}: no console errors`)
  } finally {
    await page.close()
    await waitForStream(running, 0).catch(() => {})
  }
}

async function showVirtualTimer(page: PageContext, elapsedMs: number): Promise<void> {
  await page.evaluate(`(async () => {
    const store = await import('/store.js')
    const pending = await import('/pending.js')
    const time = await import('/time-sync.js')
    store.state.turn = { running: true, startedAt: new Date(time.syncedNow() - ${elapsedMs}).toISOString(), phase: 'waiting' }
    pending.syncRunPanel()
    return true
  })()`)
}

async function runSpecialTicks(devtools: Devtools, running: RunningServer, config: RollConfig): Promise<void> {
  const page = await openPage(devtools, running.url, config.viewport, config.scheme)
  try {
    await waitReady(page)
    await applySkew(devtools, page, config.skewMs)
    await page.evaluate(probeSource())
    await page.evaluate(`(async () => {
      const stream = await import('/stream.js')
      stream.stopStream()
      window.EventSource = undefined
      const store = await import('/store.js')
      const realFetch = window.fetch.bind(window)
      window.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : (input && input.url) || ''
        if (url.includes('/api/v1/time')) return realFetch(input, init)
        if (url.startsWith('/api/v1/agent/events') || url === '/api/v1/agent' || url.includes('/api/stream')) {
          const turn = store.state.turn && store.state.turn.running ? store.state.turn : { running: false }
          return Promise.resolve(new Response(JSON.stringify({ events: [], total: Number(store.state.eventCount) || 0, turn }), { status: 200, headers: { 'content-type': 'application/json' } }))
        }
        return realFetch(input, init)
      }
      return true
    })()`)
    await page.evaluate(`window.__rollProbe.start()`)
    await showVirtualTimer(page, 9_150)
    await page.waitFor(`document.getElementById('timer').textContent === '10s' && document.querySelectorAll('#timer .num-wheel').length === 2`, 4_000)
    await sleep(520)
    const tenSamples = await page.evaluate<RollSample[]>(`window.__rollProbe.stop()`)
    const tenFrames = tenSamples.filter((sample) => sample.text === "10s" && sample.wheels.length === 2)
    assert.ok(tenFrames.length >= 2, `${config.label}: 9→10 produced two wheels`)
    for (const sample of tenFrames) {
      const [tens, ones] = sample.wheels
      assert.ok(["0", "1"].includes(String(tens.topDigit)) && ["1", "2"].includes(String(tens.nextDigit)), `${config.label}: tens wheel rolls 0→1, got ${tens.topDigit}/${tens.nextDigit}`)
      assert.ok(["9", "0"].includes(String(ones.topDigit)), `${config.label}: ones wheel stays in 9/0, got ${ones.topDigit}`)
      assert.ok(tens.topIndex >= 9.98 && tens.topIndex <= 11.02, `${config.label}: tens pitch is 20px, got ${tens.topIndex}`)
      assert.ok(ones.topIndex >= 9.98 && ones.topIndex <= 20.02, `${config.label}: ones pitch never drifts to fallback, got ${ones.topIndex}`)
    }
    assertStatic(tenSamples, "10s", ["10"], ["10"], config.label)
    await page.evaluate(`window.__rollProbe.start()`)
    await showVirtualTimer(page, 59_150)
    await page.waitFor(`document.getElementById('timer').textContent === '1:00' && Boolean(document.querySelector('#timer .num-roll-stage'))`, 4_000)
    await sleep(420)
    const minuteSamples = await page.evaluate<RollSample[]>(`window.__rollProbe.stop()`)
    const stageFrames = minuteSamples.filter((sample) => sample.text === "1:00" && sample.stage && sample.layers.length === 2)
    assert.ok(stageFrames.length >= 2, `${config.label}: 59s→1:00 rolls old and new layers ${JSON.stringify({ total: minuteSamples.length, sequences: minuteSamples.map((sample) => `${sample.text}|stage=${sample.stage}|layers=${sample.layers.map((layer) => `${layer.kind}:${layer.text}:${layer.y}`).join(",")}`).slice(0, 12) })}`)
    const oldLayer = stageFrames[0].layers.find((layer) => layer.kind === "old")
    const newLayer = stageFrames[0].layers.find((layer) => layer.kind === "new")
    assert.equal(oldLayer?.text, "59s", `${config.label}: old layer carries 59s`)
    assert.equal(newLayer?.text, "1:00", `${config.label}: new layer carries 1:00`)
    const upward = stageFrames.some((sample) => {
      const old = sample.layers.find((layer) => layer.kind === "old")
      const next = sample.layers.find((layer) => layer.kind === "new")
      return Boolean(old && next && old.y < 0 && next.y > 0 && next.y < 20)
    })
    assert.ok(upward, `${config.label}: increasing time rolls upward into 1:00`)
    assertStatic(minuteSamples, "1:00", ["1", "00"], ["1", "00"], config.label)
    await page.evaluate(`(async () => {
      const store = await import('/store.js')
      const pending = await import('/pending.js')
      store.state.turn = { running: false }
      pending.syncRunPanel()
      return true
    })()`)
  } finally {
    await page.close()
    await waitForStream(running, 0).catch(() => {})
  }
}

interface ChunkLlm {
  url: string
  push(chunks: string[], delayMs: number): void
  close(): Promise<void>
}

function streamChunkFrame(delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({ id: "chatcmpl-roll-stream", object: "chat.completion.chunk", created: 1_700_000_000, model: "fake-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
}

function startChunkLlm(): Promise<ChunkLlm> {
  const queue: Array<{ chunks: string[]; delayMs: number }> = []
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return }
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
    request.on("end", () => {
      const plan = queue.shift()
      if (!plan) { response.writeHead(500).end(); return }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      response.flushHeaders?.()
      let index = 0
      const later = (ms: number, run: () => void): void => {
        const timer = setTimeout(() => { timers.delete(timer); run() }, ms)
        timers.add(timer)
      }
      const next = (): void => {
        if (response.destroyed || response.writableEnded) return
        const chunk = plan.chunks[index]
        if (chunk === undefined) {
          response.write(streamChunkFrame({}, "stop"))
          response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`)
          response.write("data: [DONE]\n\n")
          response.end()
          return
        }
        response.write(streamChunkFrame(index === 0 ? { role: "assistant", content: chunk } : { content: chunk }))
        index += 1
        later(plan.delayMs, next)
      }
      next()
    })
  })
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo
      resolve({
        url: `http://127.0.0.1:${address.port}/v1`,
        push(chunks, delayMs) { queue.push({ chunks, delayMs }) },
        close: async () => {
          for (const timer of timers) clearTimeout(timer)
          timers.clear()
          server.closeAllConnections()
          await new Promise<void>((done) => server.close(() => done()))
        },
      })
    })
  })
}

function streamReplyChunks(marker: string): string[] {
  const paragraph = "流式输出包含 **粗体**、*斜体* 与 `inline_code()`，时间数字应连续滚动到下一秒。\n\n"
  let text = ""
  while (text.length < 3_200) text += paragraph
  text += `收尾 ${marker}`
  const chunks: string[] = []
  for (let index = 0; index < text.length; index += 28) chunks.push(text.slice(index, index + 28))
  return chunks
}

function assertStreamFooter(samples: RollSample[], label: string): void {
  const layouts = samples.map((sample) => sample.layout).filter((layout): layout is FooterLayout => Boolean(layout && layout.bodyLen > 0))
  assert.ok(layouts.length >= 2, `${label}: streaming footer was sampled`)
  for (const layout of layouts) {
    assert.equal(layout.hasMeta, true, `${label}: streaming footer meta is mounted immediately`)
    assert.match(layout.timeText, /^\d{1,2}:\d{2}$/u, `${label}: streaming footer carries a clock`)
    assert.equal(layout.timeOpacity, 1, `${label}: streaming clock is fully opaque`)
    assert.equal(layout.buttonOpacity, 1, `${label}: streaming quote button is fully opaque`)
    assert.equal(layout.animations, 0, `${label}: streaming footer has no entrance animation`)
    assert.ok(layout.quoteWidth >= 20, `${label}: streaming quote target stays tappable`)
  }
  const widths = layouts.map((layout) => layout.metaWidth)
  assert.ok(Math.max(...widths) - Math.min(...widths) <= 0.5, `${label}: streaming footer width stays stable`)
}

async function runStreamingTurn(devtools: Devtools, running: RunningServer, llm: ChunkLlm, errorsFrom: number, config: RollConfig): Promise<void> {
  const page = await openPage(devtools, running.url, config.viewport, config.scheme)
  try {
    await waitReady(page)
    await waitForStream(running, 1)
    await page.evaluate(probeSource())
    await page.evaluate(`window.__rollProbe.start()`)
    const marker = `${MARKER}-${config.label}`
    llm.push(streamReplyChunks(marker), 30)
    await sendTurn(running, `以三百 tok 每秒流式输出并检查计时滚动 ${config.label}`)
    await page.waitFor(`Array.from(document.querySelectorAll('#rows > .row-agent:not(.row-partial):not(.row-thinking)')).some((row) => (row.textContent || '').includes(${JSON.stringify(marker)})) && !document.querySelector('#rows > .row-partial')`, 20_000)
    await sleep(160)
    const samples = await page.evaluate<RollSample[]>(`window.__rollProbe.stop()`)
    const visible = samples.filter((sample) => !sample.panelHidden && /^\d+s$/u.test(sample.text)).map((sample) => Number(sample.text.slice(0, -1)))
    assert.ok(visible.length > 20, `${config.label}: streaming run panel was sampled continuously`)
    assert.ok(visible.every((value, index) => index === 0 || value >= visible[index - 1]), `${config.label}: streaming timer never goes backwards`)
    const unique = Array.from(new Set(visible)).sort((left, right) => left - right)
    assert.ok(unique[0] === 0 && unique.includes(1) && unique.includes(2), `${config.label}: streaming timer ticks 0→1→2, got ${JSON.stringify(unique)}`)
    const maxTick = Math.min(3, unique[unique.length - 1])
    for (let target = 1; target <= maxTick; target += 1) assertSingleRoll(samples, target, config.label)
    assertStatic(samples, `${maxTick}s`, [String(maxTick)], [String(maxTick)], config.label)
    assertStreamFooter(samples, config.label)
    assert.equal(await noOverflow(page), true, `${config.label}: no horizontal overflow during streaming`)
    assert.deepEqual(consoleErrors(devtools.events, errorsFrom), [], `${config.label}: no console errors during streaming`)
  } finally {
    await page.close()
    await waitForStream(running, 0).catch(() => {})
  }
}

test("300 tok/s streaming keeps run-panel time rolls on the compositor with stable footer across phone and desktop light and dark", { timeout: 120_000 }, async () => {
  const llm = await startChunkLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-roll-stream-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-roll-stream-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-roll-stream-chrome-"))
  const running = await startServer({
    root,
    agent: "roll-stream-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model", CTRL_LLM_FIRST_TOKEN_TIMEOUT_MS: "600000", CTRL_LLM_STREAM_IDLE_TIMEOUT_MS: "600000" },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools = await connect(await waitForSocket(port))
  try {
    const errorsFrom = devtools.events.length
    const cases: RollConfig[] = [
      { viewport: MOBILE, scheme: "light", label: "390 light", skewMs: 0 },
      { viewport: MOBILE, scheme: "dark", label: "390 dark", skewMs: 0 },
      { viewport: DESKTOP, scheme: "light", label: "1280 light", skewMs: 0 },
      { viewport: DESKTOP, scheme: "dark", label: "1280 dark", skewMs: 0 },
    ]
    for (const entry of cases) await runStreamingTurn(devtools, running, llm, errorsFrom, entry)
  } finally {
    devtools.close()
    await closeChrome(chrome)
    await llm.close()
    await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})

test("run panel roll reaches the next second with live 20px pitch across phone and desktop light and dark", { timeout: 180_000 }, async () => {
  const llm = await startFakeLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-roll-test-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-roll-test-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-roll-test-chrome-"))
  const running = await startServer({
    root,
    agent: "roll-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model", CTRL_LLM_FIRST_TOKEN_TIMEOUT_MS: "600000", CTRL_LLM_STREAM_IDLE_TIMEOUT_MS: "600000" },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  const originalTools = running.ctx.toolsForTurn
  const rollTool = {
    name: "roll_probe",
    description: "Delay the turn so the run panel ticks through a tool phase.",
    parameters: { type: "object", properties: { ms: { type: "number" } }, required: ["ms"], additionalProperties: false },
    async execute(args: Record<string, unknown>) {
      await sleep(Math.max(0, Math.min(6000, Number(args.ms) || 0)))
      return { ok: true, output: "roll probe done" }
    },
  }
  running.ctx.toolsForTurn = () => [...(originalTools ? originalTools() : running.ctx.tools), rollTool]
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools = await connect(await waitForSocket(port))
  try {
    const errorsFrom = devtools.events.length
    const cases: RollConfig[] = [
      { viewport: MOBILE, scheme: "light", label: "390 light", skewMs: 0 },
      { viewport: MOBILE, scheme: "dark", label: "390 dark", skewMs: -5_000 },
      { viewport: DESKTOP, scheme: "light", label: "1280 light", skewMs: 3_000 },
      { viewport: DESKTOP, scheme: "dark", label: "1280 dark", skewMs: -2_000 },
    ]
    for (const entry of cases) {
      await runLiveTurn(devtools, running, llm, errorsFrom, entry)
    }
    for (const entry of cases) {
      await runSpecialTicks(devtools, running, entry)
    }
  } finally {
    devtools.close()
    await closeChrome(chrome)
    await llm.close()
    await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})

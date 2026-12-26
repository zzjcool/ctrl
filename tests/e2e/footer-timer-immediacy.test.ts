import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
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
const MARKER = "FOOTER-TIMER-END"
const TRIGGER = "检查页脚和运行计时"

interface Step {
  kind: "thinking" | "text"
  text: string
  afterMs?: number
}

interface Plan {
  steps: Step[]
  initialDelayMs?: number
}

interface PlanLlm {
  url: string
  push(plan: Plan): void
  close(): Promise<void>
}

function frame(id: number, delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({
    id: `chatcmpl-${id}`,
    object: "chat.completion.chunk",
    created: 1_700_000_000,
    model: "fake-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`
}

function writePlan(response: ServerResponse, plan: Plan, id: number, timers: Set<ReturnType<typeof setTimeout>>): void {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  response.flushHeaders?.()
  let index = 0
  const later = (ms: number, run: () => void): void => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      run()
    }, ms)
    timers.add(timer)
  }
  const finish = (): void => {
    response.write(frame(id, {}, "stop"))
    response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } })}\n\n`)
    response.write("data: [DONE]\n\n")
    response.end()
  }
  const next = (): void => {
    if (response.destroyed || response.writableEnded) return
    const step = plan.steps[index]
    if (!step) {
      finish()
      return
    }
    const delta: Record<string, unknown> = index === 0 ? { role: "assistant" } : {}
    if (step.kind === "thinking") delta.reasoning_content = step.text
    else delta.content = step.text
    response.write(frame(id, delta))
    index += 1
    later(step.afterMs ?? 240, next)
  }
  later(plan.initialDelayMs ?? 0, next)
}

function startPlanLlm(): Promise<PlanLlm> {
  const queue: Plan[] = []
  const timers = new Set<ReturnType<typeof setTimeout>>()
  let requests = 0
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
    request.on("end", () => {
      requests += 1
      const plan = queue.shift()
      if (!plan) {
        response.writeHead(500, { "content-type": "application/json" })
        response.end(JSON.stringify({ error: { message: "plan llm queue drained" } }))
        return
      }
      writePlan(response, plan, requests, timers)
    })
  })
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo
      resolve({
        url: `http://127.0.0.1:${address.port}/v1`,
        push: (plan) => {
          queue.push(plan)
        },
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

function planForRun(): Plan {
  return {
    initialDelayMs: 3_600,
    steps: [
      { kind: "thinking", text: "先确认统一时钟和页脚状态。", afterMs: 320 },
      { kind: "thinking", text: "再检查运行面板计时是否递增。", afterMs: 320 },
      { kind: "text", text: "不辛苦，这一轮把体验项收口了。", afterMs: 560 },
      { kind: "text", text: "正文完整显示时页脚应立刻可见。", afterMs: 280 },
      { kind: "text", text: "时间与引用图标在同一行。", afterMs: 280 },
      { kind: "text", text: `收尾 ${MARKER}`, afterMs: 0 },
    ],
  }
}

function probeSource(marker: string): string {
  return `(() => {
  const parseTimer = (text) => {
    const raw = String(text || '').trim()
    if (/^\\d+s$/.test(raw)) return Number(raw.slice(0, -1))
    const parts = raw.split(':').map(Number)
    if (parts.some((value) => !Number.isFinite(value))) return null
    if (parts.length === 2) return parts[0] * 60 + parts[1]
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
    return null
  }
  const box = (node) => {
    if (!node) return null
    const rect = node.getBoundingClientRect()
    return { x: +rect.x.toFixed(2), y: +rect.y.toFixed(2), w: +rect.width.toFixed(2), h: +rect.height.toFixed(2) }
  }
  const metaOf = (row) => {
    if (!row) return null
    const meta = row.querySelector(':scope > .row-meta')
    const time = meta ? meta.querySelector(':scope > .row-time') : null
    const button = meta ? meta.querySelector(':scope > .row-quote-btn') : null
    const metaStyle = meta ? getComputedStyle(meta) : null
    const timeStyle = time ? getComputedStyle(time) : null
    const buttonStyle = button ? getComputedStyle(button) : null
    return {
      hasMeta: Boolean(meta),
      children: meta ? Array.from(meta.children).map((child) => child.className) : [],
      timeText: time ? time.textContent : '',
      timeOpacity: timeStyle ? Number(timeStyle.opacity) : 0,
      buttonOpacity: buttonStyle ? Number(buttonStyle.opacity) : 0,
      display: metaStyle ? metaStyle.display : '',
      metaBox: box(meta),
      timeBox: box(time),
      buttonBox: box(button),
      animations: [meta, time, button].filter(Boolean).reduce((count, node) => count + node.getAnimations().length, 0),
      transition: buttonStyle ? buttonStyle.transitionProperty : '',
    }
  }
  const sample = () => {
    const partial = document.querySelector('#rows > .row-partial')
    const agentRows = Array.from(document.querySelectorAll('#rows > .row-agent:not(.row-partial):not(.row-thinking)'))
    const agent = agentRows.length ? agentRows[agentRows.length - 1] : null
    const bodyOf = (row) => row ? (row.querySelector(':scope > .row-body')?.textContent || '') : ''
    const panel = document.getElementById('run-panel')
    const timer = document.getElementById('timer')
    const timerText = timer ? timer.textContent : ''
    return {
      t: performance.now(),
      partial: partial ? { bodyLen: bodyOf(partial).length, hasEnd: bodyOf(partial).includes(${JSON.stringify(marker)}), meta: metaOf(partial), anim: getComputedStyle(partial).animationName } : null,
      agent: agent ? { seq: agent.dataset.seq || '', bodyLen: bodyOf(agent).length, hasEnd: bodyOf(agent).includes(${JSON.stringify(marker)}), meta: metaOf(agent), anim: getComputedStyle(agent).animationName, overflow: getComputedStyle(agent).overflowY } : null,
      panel: panel ? { hidden: panel.hidden, phase: panel.dataset.phase || '' } : null,
      timerText,
      timerValue: parseTimer(timerText),
      quoteRow: partial ? partial.dataset.quoteRow || '' : (agent ? agent.dataset.quoteRow || '' : ''),
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  }
  window.__ftProbe = {
    samples: [], active: false,
    start() {
      this.samples = []
      this.active = true
      const tick = () => {
        if (!this.active) return
        this.samples.push(sample())
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
      return true
    },
    stop() {
      const result = { samples: this.samples, last: sample() }
      this.active = false
      return result
    },
    now: sample,
  }
  return true
})()`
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

async function clickQuote(devtools: Devtools, page: PageContext, selector: string, mobile: boolean): Promise<void> {
  const point = await page.evaluate<{ x: number; y: number } | null>(`(() => {
    const button = document.querySelector(${JSON.stringify(selector)})
    if (!button) return null
    const rect = button.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })()`)
  assert.ok(point, `${selector} exists for the quote action`)
  if (mobile) {
    await devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: point.x, y: point.y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] }, page.sessionId)
    await sleep(50)
    await devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  } else {
    await devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
    await devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  }
  await sleep(160)
}

interface FooterMeta {
  hasMeta: boolean
  children: string[]
  timeText: string
  timeOpacity: number
  buttonOpacity: number
  display: string
  metaBox: { x: number; y: number; w: number; h: number } | null
  timeBox: { x: number; y: number; w: number; h: number } | null
  buttonBox: { x: number; y: number; w: number; h: number } | null
  animations: number
  transition: string
}

interface ProbeSample {
  t: number
  partial: { bodyLen: number; hasEnd: boolean; meta: FooterMeta; anim: string } | null
  agent: { seq: string; bodyLen: number; hasEnd: boolean; meta: FooterMeta; anim: string; overflow: string } | null
  panel: { hidden: boolean; phase: string } | null
  timerText: string
  timerValue: number | null
  quoteRow: string
  docOverflow: number
}

interface CaseOptions {
  viewport: Viewport
  scheme: "light" | "dark"
  label: string
  skewMs: number
}

async function assertLiveFooter(devtools: Devtools, page: PageContext, options: CaseOptions): Promise<void> {
  await page.waitFor(`(() => { const body = document.querySelector('#rows > .row-partial .row-body'); return Boolean(body && (body.textContent || '').trim().length > 0) })()`, 12_000)
  const partialFacts = await page.evaluate<{ meta: FooterMeta; bodyLen: number; anim: string; quoteRow: string }>(`(() => {
    const row = document.querySelector('#rows > .row-partial')
    return { meta: window.__ftProbe.now().partial.meta, bodyLen: row.querySelector(':scope > .row-body').textContent.length, anim: getComputedStyle(row).animationName, quoteRow: row.dataset.quoteRow || '' }
  })()`)
  assert.ok(partialFacts.bodyLen > 0, `${options.label}: the streaming body renders`)
  assert.equal(partialFacts.anim, "none", `${options.label}: the live row never replays rv-rise`)
  assert.equal(partialFacts.quoteRow, "true", `${options.label}: the live row is quotable while streaming`)
  assert.equal(partialFacts.meta.hasMeta, true, `${options.label}: the live row mounts its meta immediately`)
  assert.deepEqual(partialFacts.meta.children, ["row-time", "row-quote-btn"], `${options.label}: clock then quote share one line`)
  assert.match(partialFacts.meta.timeText, /^\d{1,2}:\d{2}$/u, `${options.label}: the footer clock is filled on the first streaming frame`)
  assert.equal(partialFacts.meta.display, "flex", `${options.label}: the footer line is visible without hover`)
  assert.equal(partialFacts.meta.timeOpacity, 1, `${options.label}: the clock is fully opaque immediately`)
  assert.equal(partialFacts.meta.buttonOpacity, 1, `${options.label}: the quote icon is fully opaque immediately`)
  assert.ok(partialFacts.meta.timeBox && partialFacts.meta.timeBox.w > 10 && partialFacts.meta.timeBox.h > 6, `${options.label}: the clock has a measurable box`)
  assert.ok(partialFacts.meta.buttonBox && partialFacts.meta.buttonBox.w >= 20 && partialFacts.meta.buttonBox.h >= 20, `${options.label}: the quote icon has a tappable box`)
  assert.equal(partialFacts.meta.animations, 0, `${options.label}: meta, clock and quote carry no entrance animation`)
  await clickQuote(devtools, page, "#rows > .row-partial .row-quote-btn", options.viewport.mobile)
  const composer = await page.evaluate<{ value: string; chips: string[] }>(`(() => {
    const input = document.getElementById('input')
    return { value: input.value, chips: Array.from(document.querySelectorAll('#composer-mirror .composer-ref-bg')).map((node) => node.textContent || '') }
  })()`)
  assert.match(composer.value, /@message 【/u, `${options.label}: tapping the live quote button inserts a quote`)
  assert.ok(composer.chips.some((chip) => chip.includes("@message")), `${options.label}: the quote chip renders in the composer`)
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    input.value = ''
    input.dispatchEvent(new Event('input', { bubbles: true }))
    if (typeof document.activeElement.blur === 'function') document.activeElement.blur()
    return true
  })()`)
}

function assertTraceFooter(samples: ProbeSample[], options: CaseOptions): void {
  const firstPartial = samples.find((sample) => sample.partial && sample.partial.bodyLen > 0)
  assert.ok(firstPartial, `${options.label}: the frame probe saw the first streaming frame`)
  assert.ok(firstPartial.partial && firstPartial.partial.meta.hasMeta, `${options.label}: the footer is in the DOM on the first streaming frame`)
  assert.match(firstPartial.partial.meta.timeText, /^\d{1,2}:\d{2}$/u, `${options.label}: the first frame carries a timestamp`)
  assert.equal(firstPartial.partial.meta.timeOpacity, 1, `${options.label}: the first frame shows the clock at full opacity`)
  assert.equal(firstPartial.partial.meta.buttonOpacity, 1, `${options.label}: the first frame shows the quote icon at full opacity`)
  assert.equal(firstPartial.partial.meta.animations, 0, `${options.label}: the first frame starts no footer animation`)
  const firstFinal = samples.find((sample) => sample.agent && sample.agent.hasEnd && !sample.partial)
  assert.ok(firstFinal && firstFinal.agent, `${options.label}: the settled assistant row appears`)
  assert.equal(firstFinal.agent.meta.hasMeta, true, `${options.label}: the settled row mounts its footer synchronously`)
  assert.deepEqual(firstFinal.agent.meta.children, ["row-time", "row-quote-btn"], `${options.label}: settled meta order stays clock then quote`)
  assert.match(firstFinal.agent.meta.timeText, /^\d{1,2}:\d{2}$/u, `${options.label}: the settled clock is authoritative and non-empty`)
  assert.equal(firstFinal.agent.meta.timeOpacity, 1, `${options.label}: settled clock is immediately opaque`)
  assert.equal(firstFinal.agent.meta.buttonOpacity, 1, `${options.label}: settled quote control is immediately opaque`)
  assert.equal(firstFinal.agent.meta.animations, 0, `${options.label}: settled footer never animates in`)
  assert.equal(firstFinal.agent.anim, "none", `${options.label}: settled row suppresses rv-rise`)
  assert.equal(firstFinal.agent.meta.transition.includes("opacity"), false, `${options.label}: quote control has no opacity transition delay`)
}

function assertTraceTimers(samples: ProbeSample[], options: CaseOptions): void {
  const seenPhases = new Set(samples.map((sample) => sample.panel?.phase).filter((phase): phase is string => Boolean(phase)))
  for (const phase of ["waiting", "thinking", "writing"]) assert.ok(seenPhases.has(phase), `${options.label}: phase ${phase} was sampled`)
  const visibleTimers = samples.filter((sample) => sample.panel && !sample.panel.hidden && Number.isFinite(sample.timerValue)).map((sample) => sample.timerValue as number)
  assert.ok(visibleTimers.length > 20, `${options.label}: the run panel was sampled for the whole turn`)
  assert.ok(visibleTimers.every((value, index) => index === 0 || value >= visibleTimers[index - 1]), `${options.label}: the run clock never moves backwards`)
  const unique = Array.from(new Set(visibleTimers)).sort((left, right) => left - right)
  assert.ok(unique[0] === 0, `${options.label}: the run clock starts at 0s, got ${JSON.stringify(unique)}`)
  assert.ok((unique.at(-1) ?? 0) >= 3, `${options.label}: the run clock reaches at least 3s, got ${JSON.stringify(unique)}`)
  assert.deepEqual(unique, Array.from({ length: (unique.at(-1) ?? 0) + 1 }, (_, index) => index), `${options.label}: the clock ticks every second without skips or resets, got ${JSON.stringify(unique)}`)
}

async function assertHistoryFooter(devtools: Devtools, page: PageContext, options: CaseOptions): Promise<void> {
  await devtools.send("Page.reload", {}, page.sessionId)
  await waitReady(page)
  await page.waitFor(`Array.from(document.querySelectorAll('#rows > .row-agent:not(.row-partial):not(.row-thinking)')).some((row) => (row.textContent || '').includes(${JSON.stringify(MARKER)}))`, 15_000)
  const history = await page.evaluate<{ time: string; quoteRow: string; anim: string; meta: FooterMeta }>(`(() => {
    const rows = Array.from(document.querySelectorAll('#rows > .row-agent:not(.row-partial):not(.row-thinking)'))
    const row = rows.reverse().find((item) => (item.textContent || '').includes(${JSON.stringify(MARKER)}))
    const meta = row.querySelector(':scope > .row-meta')
    const time = meta && meta.querySelector(':scope > .row-time')
    const button = meta && meta.querySelector(':scope > .row-quote-btn')
    const style = button ? getComputedStyle(button) : null
    return {
      time: time ? time.textContent : '',
      quoteRow: row.dataset.quoteRow || '',
      anim: getComputedStyle(row).animationName,
      meta: {
        hasMeta: Boolean(meta),
        children: meta ? Array.from(meta.children).map((child) => child.className) : [],
        timeText: time ? time.textContent : '',
        timeOpacity: time ? Number(getComputedStyle(time).opacity) : 0,
        buttonOpacity: style ? Number(style.opacity) : 0,
        display: meta ? getComputedStyle(meta).display : '',
        metaBox: null,
        timeBox: null,
        buttonBox: null,
        animations: [meta, time, button].filter(Boolean).reduce((count, node) => count + node.getAnimations().length, 0),
        transition: style ? style.transitionProperty : '',
      },
    }
  })()`)
  assert.match(history.time, /^\d{1,2}:\d{2}$/u, `${options.label}: reloaded history keeps its header clock`)
  assert.equal(history.meta.hasMeta, true, `${options.label}: reloaded history mounts footer meta synchronously`)
  assert.equal(history.meta.timeOpacity, 1, `${options.label}: reloaded history clock is fully opaque`)
  assert.equal(history.meta.buttonOpacity, 1, `${options.label}: reloaded history quote icon is fully opaque`)
  assert.equal(history.meta.animations, 0, `${options.label}: reloaded history footer runs no entrance animation`)
  assert.equal(history.anim, "none", `${options.label}: historical rows skip rv-rise`)
  assert.equal(history.quoteRow, "true", `${options.label}: reloaded history remains quotable`)
}

async function checkConfig(devtools: Devtools, running: RunningServer, llm: PlanLlm, errorsFrom: number, options: CaseOptions): Promise<void> {
  const page = await openPage(devtools, running.url, options.viewport, options.scheme)
  try {
    await waitReady(page)
    await applySkew(devtools, page, options.skewMs)
    await waitForStream(running, 1)
    await page.evaluate(probeSource(MARKER))
    await page.evaluate(`window.__ftProbe.start()`)
    llm.push(planForRun())
    await sendTurn(running, `${TRIGGER} ${options.label}`)
    await assertLiveFooter(devtools, page, options)
    await page.waitFor(`Boolean(document.querySelector('#rows > .row-agent:not(.row-partial):not(.row-thinking)') && Array.from(document.querySelectorAll('#rows > .row-agent:not(.row-partial):not(.row-thinking)')).some((row) => (row.textContent || '').includes(${JSON.stringify(MARKER)}))) && !document.querySelector('#rows > .row-partial')`, 15_000)
    await sleep(180)
    const trace = await page.evaluate<{ samples: ProbeSample[]; last: ProbeSample }>(`window.__ftProbe.stop()`)
    assertTraceFooter(trace.samples, options)
    assertTraceTimers(trace.samples, options)
    assert.equal(trace.last.docOverflow, 0, `${options.label}: the page never overflows horizontally`)
    assert.equal(await noOverflow(page), true, `${options.label}: no element overflows the viewport`)
    await assertHistoryFooter(devtools, page, options)
    assert.deepEqual(consoleErrors(devtools.events, errorsFrom), [], `${options.label}: the page logs no console errors`)
  } finally {
    await page.close()
    await waitForStream(running, 0).catch(() => {})
  }
}

test("live footers and run-panel clocks stay immediate and monotonic on phone and desktop light and dark", { timeout: 120_000 }, async () => {
  const llm = await startPlanLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-footer-timer-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-footer-timer-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-footer-timer-chrome-"))
  const running = await startServer({
    root,
    agent: "footer-timer",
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
    const from = devtools.events.length
    const cases = [
      { viewport: MOBILE, scheme: "light" as const, label: "390 light", skewMs: 0 },
      { viewport: MOBILE, scheme: "dark" as const, label: "390 dark", skewMs: -5_000 },
      { viewport: DESKTOP, scheme: "light" as const, label: "1280 light", skewMs: 3_000 },
      { viewport: DESKTOP, scheme: "dark" as const, label: "1280 dark", skewMs: -2_000 },
    ]
    for (const entry of cases) await checkConfig(devtools, running, llm, from, entry)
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

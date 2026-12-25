import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { openSession } from "../../src/engine/durable.ts"
import { makeAssistantMessage, makeUserMessage } from "../../src/engine/log.ts"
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

interface Plan {
  content: string[]
  delayMs: number
}

interface PlanLlm {
  url: string
  push(plan: Plan): void
  close(): Promise<void>
}

interface Fixture {
  running: RunningServer
  llm: PlanLlm
  scratch: string[]
  close: () => Promise<void>
}

const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const END = "INK-STREAM-E2E-END"

function frame(id: number, delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({ id: `chatcmpl-ink-${id}`, object: "chat.completion.chunk", created: 1_700_000_000, model: "fake-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
}

function writePlan(response: ServerResponse, plan: Plan, id: number, timers: Set<ReturnType<typeof setTimeout>>): void {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  response.flushHeaders?.()
  let index = 0
  const next = (): void => {
    if (response.destroyed || response.writableEnded) return
    if (index >= plan.content.length) {
      response.write(frame(id, {}, "stop"))
      response.write("data: [DONE]\n\n")
      response.end()
      return
    }
    const text = plan.content[index]!
    const delta = index === 0 ? { role: "assistant", content: text } : { content: text }
    response.write(frame(id, delta))
    index += 1
    const timer = setTimeout(() => {
      timers.delete(timer)
      next()
    }, plan.delayMs)
    timers.add(timer)
  }
  next()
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
        response.end(JSON.stringify({ error: { message: "ink plan llm queue drained" } }))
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
        push: (plan) => queue.push(plan),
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

async function tempDir(scratch: string[], prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

async function startFixture(): Promise<Fixture> {
  const scratch: string[] = []
  const root = await tempDir(scratch, "ctrl-ink-root-")
  const workspace = await tempDir(scratch, "ctrl-ink-work-")
  const llm = await startPlanLlm()
  const running = await startServer({
    root,
    workspace,
    port: 0,
    host: "127.0.0.1",
    agent: "inksmooth",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model" },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  const session = openSession("main", { home: running.ctx.agentHome })
  for (let index = 1; index <= 30; index += 1) {
    session.append(makeUserMessage(`历史问题 ${index}`, undefined, "history"))
    session.append(makeAssistantMessage({ text: `历史回答 ${index}：${"时间线锚点内容 ".repeat(6)}` }))
  }
  return {
    running,
    llm,
    scratch,
    close: async () => {
      await llm.close()
      await running.close()
      for (const dir of scratch.splice(0)) await rmTree(dir)
    },
  }
}

async function bootBrowser(scratch: string[]): Promise<{ devtools: Devtools; close: () => Promise<void> }> {
  const profile = await tempDir(scratch, "ctrl-ink-profile-")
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

async function openTimeline(devtools: Devtools, running: RunningServer, viewport: Viewport, scheme: "light" | "dark"): Promise<PageContext> {
  const page = await openPage(devtools, running.url, viewport, scheme)
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= 40 && document.getElementById('timeline').clientHeight > 200`, 25_000)
  await sleep(260)
  await page.waitFor(`document.body.dataset.conn === "live"`, 10_000)
  return page
}

async function sendFromUi(page: PageContext, text: string): Promise<void> {
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    input.focus()
    input.value = ${JSON.stringify(text)}
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await sleep(70)
  const point = await page.evaluate<{ x: number; y: number }>(`(() => {
    const rect = document.getElementById('send').getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
  })()`)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", buttons: 1, clickCount: 1 }, page.sessionId)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", buttons: 0, clickCount: 1 }, page.sessionId)
}

const INSTALL_PROBE = `(() => {
  const parse = (value) => {
    if (!value || value === 'none') return 0
    const matrix = new DOMMatrixReadOnly(value)
    return Number.isFinite(matrix.m42) ? matrix.m42 : 0
  }
  const probe = { active: false, frames: [] }
  const tick = (now) => {
    if (!probe.active) return
    const timeline = document.getElementById('timeline')
    const rows = document.getElementById('rows')
    const partial = document.querySelector('.row-partial')
    if (timeline && rows) {
      const translateY = parse(getComputedStyle(rows).transform)
      probe.frames.push({
        t: now,
        scrollTop: timeline.scrollTop,
        translateY,
        F: timeline.scrollTop - translateY,
        gap: timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop,
        partial: Boolean(partial),
        partialLen: partial ? (partial.textContent || '').length : 0,
        batches: document.querySelectorAll('.ink-batch').length,
        animations: document.getAnimations().length,
      })
    }
    requestAnimationFrame(tick)
  }
  window.__inkProbe = {
    start() {
      probe.active = true
      probe.frames = []
      requestAnimationFrame(tick)
      return true
    },
    stop() {
      probe.active = false
      return probe.frames
    },
  }
  return true
})()`

function analyzeFrames(frames: Array<Record<string, number>>): { normalCount: number; maxDelta: number; jumps: number; translateMin: number } {
  let normalCount = 0
  let maxDelta = 0
  let jumps = 0
  let translateMin = 0
  for (let index = 1; index < frames.length; index += 1) {
    const previous = frames[index - 1]!
    const current = frames[index]!
    if (!previous.partial || !current.partial) continue
    const dt = current.t - previous.t
    const delta = Math.abs(current.F - previous.F)
    if (current.translateY < translateMin) translateMin = current.translateY
    if (delta >= 28) jumps += 1
    if (dt >= 10 && dt <= 25) {
      normalCount += 1
      if (delta > maxDelta) maxDelta = delta
    }
  }
  return { normalCount, maxDelta, jumps, translateMin }
}

async function readPosition(running: RunningServer): Promise<Record<string, unknown>> {
  const response = await fetch(`${running.url}/api/v1/agent/reading-position`, { signal: AbortSignal.timeout(5_000) })
  assert.equal(response.status, 200)
  return (await response.json()) as Record<string, unknown>
}

const RICH_CONTENT = [
  "## 流式标题\n\n",
  "第一段中文流式正文，",
  "包含**粗体文本**与[文档链接](https://example.com/ink)。\n\n",
  "### 执行列表\n\n",
  "- 第一条：透明度渐入。\n",
  "- 第二条：旧内容保持不透明。\n\n",
  "```js\n",
  "const ink = 1\n",
  "const smooth = 2\n",
  "```\n\n",
  "| 指标 | 数值 |\n",
  "| --- | --- |\n",
  "| 平滑跟随 | 19px |\n",
  "| 渐入时长 | 520ms |\n\n",
  "收尾段落标记-",
  END,
]

const REDUCED_CONTENT = ["## 减弱动画\n\n", "减弱动画模式下不应出现墨迹包裹。\n", "第二段直接静态渲染。\n", END]

const FIRST_STYLE_JS = `(() => {
  const span = document.querySelector('.row-partial .ink-batch')
  window.__inkFirstBatch = span
  const style = getComputedStyle(span)
  const rules = []
  for (const sheet of Array.from(document.styleSheets)) {
    let list = []
    try { list = Array.from(sheet.cssRules) } catch { list = [] }
    for (const rule of list) if (rule.type === 7 && rule.name === 'ink-in') rules.push(Array.from(rule.cssRules).map((item) => item.keyText + ':' + item.style.opacity).join(','))
  }
  const partial = document.querySelector('.row-partial')
  return {
    name: style.animationName,
    duration: style.animationDuration,
    timing: style.animationTimingFunction,
    fill: style.animationFillMode,
    filter: style.filter,
    clipPath: style.clipPath,
    backdropFilter: style.backdropFilter,
    rules,
    startLen: partial ? (partial.textContent || '').length : 0,
  }
})()`

const INCREMENTAL_JS = `(() => {
  const firstSpan = window.__inkFirstBatch
  const partial = document.querySelector('.row-partial')
  const batches = partial ? Array.from(partial.querySelectorAll('.ink-batch')) : []
  return {
    connected: Boolean(firstSpan && firstSpan.isConnected),
    batchCount: batches.length,
  }
})()`

const SETTLED_JS = `(() => {
  const marker = ${JSON.stringify(END)}
  const row = Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).find((node) => (node.textContent || '').includes(marker))
  const timeline = document.getElementById('timeline')
  const rows = document.getElementById('rows')
  const link = row ? row.querySelector('a') : null
  const range = document.createRange()
  if (row) range.selectNodeContents(row)
  const selection = window.getSelection()
  if (selection) { selection.removeAllRanges(); selection.addRange(range) }
  const selected = selection ? String(selection) : ''
  if (selection) selection.removeAllRanges()
  return {
    found: Boolean(row),
    headings: row ? row.querySelectorAll('h2, h3').length : 0,
    lists: row ? row.querySelectorAll('ul li').length : 0,
    fence: row ? Boolean(row.querySelector('.fence .fence-lang')) : false,
    copy: row ? Boolean(row.querySelector('.prose-copy')) : false,
    table: row ? row.querySelectorAll('.table-wrap table tbody tr').length : 0,
    strong: row ? (row.querySelector('strong')?.textContent || '') : '',
    href: link ? link.getAttribute('href') : null,
    batches: document.querySelectorAll('.ink-batch').length,
    gap: timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop,
    transform: rows.style.transform,
    willChange: rows.style.willChange,
    selected,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }
})()`

const REDUCED_JS = `(() => ({
  partial: Boolean(document.querySelector('.row-partial')),
  batches: document.querySelectorAll('.ink-batch').length,
  inkAnimations: document.getAnimations().filter((item) => item.animationName === 'ink-in').length,
  transform: document.getElementById('rows').style.transform,
}))()`

async function assertInkStyle(page: PageContext): Promise<number> {
  await page.waitFor(`Boolean(document.querySelector('.row-partial .ink-batch'))`, 10_000)
  const first = await page.evaluate<Record<string, unknown>>(FIRST_STYLE_JS)
  assert.equal(first.name, "ink-in", "new batches use the ink-in animation")
  assert.equal(first.duration, "0.52s", "ink animation is 520ms")
  assert.equal(first.timing, "cubic-bezier(0.35, 0, 0.25, 1)", "ink timing matches prototype")
  assert.equal(first.fill, "both")
  assert.equal(first.filter, "none", "ink is pure opacity without filter")
  assert.equal(first.clipPath, "none")
  assert.equal(first.backdropFilter, "none")
  const rules = first.rules as string[]
  assert.ok(Array.isArray(rules) && rules.some((rule) => rule.includes("0.08") && rule.includes("1")), "keyframes fade 0.08 to 1")
  return Number(first.startLen)
}

async function assertIncremental(page: PageContext, startLen: number): Promise<void> {
  await page.waitFor(`(() => {
    const partial = document.querySelector('.row-partial')
    return Boolean(partial && (partial.textContent || '').length > ${startLen + 8})
  })()`, 8_000)
  const incremental = await page.evaluate<Record<string, unknown>>(INCREMENTAL_JS)
  assert.equal(incremental.connected, true, "earlier batch nodes survive incremental appends")
  assert.ok(Number(incremental.batchCount) >= 1, "new batches keep arriving")
}

async function waitStreamSettled(page: PageContext): Promise<void> {
  await page.waitFor(`document.getElementById('run-panel').hidden === true && !document.querySelector('.row-partial') && Array.from(document.querySelectorAll('.row-agent')).some((row) => (row.textContent || '').includes(${JSON.stringify(END)}))`, 25_000)
}

async function assertSettledMarkup(page: PageContext, running: RunningServer): Promise<void> {
  await waitStreamSettled(page)
  await sleep(900)
  const settled = await page.evaluate<Record<string, unknown>>(SETTLED_JS)
  assert.equal(settled.found, true, "final settled row exists")
  assert.ok(Number(settled.headings) >= 2, "markdown headings preserved")
  assert.ok(Number(settled.lists) >= 2, "markdown list preserved")
  assert.equal(settled.fence, true, "code fence preserves language label")
  assert.equal(settled.copy, true, "final static code block has copy control")
  assert.equal(settled.table, 2, "streamed table finalizes with rows")
  assert.equal(settled.strong, "粗体文本")
  assert.equal(settled.href, "https://example.com/ink")
  assert.equal(settled.batches, 0, "all ink spans cleaned up after settling")
  assert.ok((settled.selected as string).includes(END), "selection across final prose still works")
  assert.ok(Math.abs(Number(settled.gap)) <= 0.5, `settled bottom gap is ${settled.gap}`)
  assert.equal(settled.transform, "", "transform compensation cleared at settle")
  assert.equal(settled.willChange, "", "will-change cleared at settle")
  assert.equal(settled.overflow, 0)
  assert.equal(await noOverflow(page), true)
  const position = await readPosition(running)
  assert.equal(position.atBottom, true, "docked stream keeps shared cursor at bottom")
}

async function assertSmoothFrames(page: PageContext): Promise<void> {
  const frames = await page.evaluate<Array<Record<string, number>>>(`window.__inkProbe.stop()`)
  const stats = analyzeFrames(frames)
  assert.ok(stats.normalCount >= 15, `captured ${stats.normalCount} normal frames`)
  assert.ok(stats.maxDelta <= 19.5, `smooth frame delta stayed bounded at ${stats.maxDelta}px`)
  assert.equal(stats.jumps, 0, "no full-line jumps during ink streaming")
  assert.ok(stats.translateMin < -0.05, `subpixel transform was used, min ${stats.translateMin}`)
}

async function waitBootedHistory(page: PageContext): Promise<void> {
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= 40 && document.body.dataset.conn === 'live'`, 25_000)
  await sleep(300)
}

async function assertStaticReload(page: PageContext): Promise<void> {
  await page.devtools.send("Page.reload", {}, page.sessionId)
  await waitBootedHistory(page)
  assert.equal(await page.evaluate<number>(`document.querySelectorAll('.ink-batch').length`), 0, "reloaded history renders statically")
}

async function assertReducedMotion(page: PageContext, fixture: Fixture): Promise<void> {
  await page.devtools.send("Emulation.setEmulatedMedia", { media: "", features: [{ name: "prefers-reduced-motion", value: "reduce" }] }, page.sessionId)
  await page.devtools.send("Page.reload", {}, page.sessionId)
  await waitBootedHistory(page)
  fixture.llm.push({ content: REDUCED_CONTENT, delayMs: 130 })
  await sendFromUi(page, "请验证减弱动画模式")
  await page.waitFor(`Boolean(document.querySelector('.row-partial'))`, 8_000)
  await sleep(180)
  const reduced = await page.evaluate<Record<string, unknown>>(REDUCED_JS)
  assert.equal(reduced.partial, true)
  assert.equal(reduced.batches, 0, "reduced motion avoids ink spans")
  assert.equal(reduced.inkAnimations, 0, "reduced motion runs no ink animations")
  assert.equal(reduced.transform, "")
  await waitStreamSettled(page)
  await sleep(300)
  assert.equal(await page.evaluate<number>(`document.querySelectorAll('.ink-batch').length`), 0)
}

test("ink streaming animates only new batches, cleans up, and keeps final markdown static", { timeout: 120_000 }, async () => {
  const fixture = await startFixture()
  const browser = await bootBrowser(fixture.scratch)
  try {
    const from = browser.devtools.events.length
    const page = await openTimeline(browser.devtools, fixture.running, MOBILE, "light")
    try {
      assert.equal(await page.evaluate<number>(`document.querySelectorAll('.ink-batch').length`), 0, "boot history renders statically")
      await page.evaluate(INSTALL_PROBE)
      await page.evaluate(`window.__inkProbe.start()`)
      fixture.llm.push({ content: RICH_CONTENT, delayMs: 140 })
      await sendFromUi(page, "请流式输出墨迹显影测试内容")
      const startLen = await assertInkStyle(page)
      await assertIncremental(page, startLen)
      await assertSettledMarkup(page, fixture.running)
      await assertSmoothFrames(page)
      await assertStaticReload(page)
      await assertReducedMotion(page, fixture)
      assert.deepEqual(consoleErrors(browser.devtools.events, from), [], "no console errors during ink streaming")
    } finally {
      await page.close()
    }
  } finally {
    await browser.close()
    await fixture.close()
  }
})

async function wheelUpDetached(page: PageContext): Promise<Record<string, unknown>> {
  await page.waitFor(`Boolean(document.querySelector('.row-partial .ink-batch'))`, 10_000)
  await sleep(260)
  const framesBefore = await page.evaluate<Array<Record<string, number>>>(`window.__inkProbe.stop()`)
  const statsBefore = analyzeFrames(framesBefore)
  assert.ok(statsBefore.normalCount >= 5, `captured ${statsBefore.normalCount} normal frames before interrupt`)
  assert.ok(statsBefore.maxDelta <= 19.5, `smooth frame delta stayed bounded at ${statsBefore.maxDelta}px`)
  assert.equal(statsBefore.jumps, 0, "smooth follow avoided full-line jumps before interrupt")
  const rect = await page.evaluate<{ x: number; y: number }>(`(() => {
    const box = document.getElementById('timeline').getBoundingClientRect()
    return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) }
  })()`)
  for (let index = 0; index < 2; index += 1) {
    await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: rect.x, y: rect.y, deltaX: 0, deltaY: -320, buttons: 0 }, page.sessionId)
    await sleep(70)
  }
  await sleep(160)
  return await page.evaluate<Record<string, unknown>>(`(() => {
    const timeline = document.getElementById('timeline')
    const rows = document.getElementById('rows')
    const pill = document.getElementById('jump-pill')
    return {
      scrollTop: timeline.scrollTop,
      gap: timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop,
      transform: rows.style.transform,
      pillHidden: pill.hidden,
      partial: Boolean(document.querySelector('.row-partial')),
    }
  })()`)
}

async function assertDetachedHoldAndRestore(page: PageContext, fixture: Fixture, detached: Record<string, unknown>): Promise<void> {
  assert.equal(detached.partial, true, "still streaming after manual interrupt")
  assert.equal(detached.pillHidden, false, "jump pill appears after manual scroll up")
  assert.ok(Number(detached.gap) > 12, `scroll detached from bottom, gap ${detached.gap}`)
  assert.equal(detached.transform, "", "transform compensation cleared on detach")
  await sleep(320)
  const held = await page.evaluate<Record<string, number>>(`(() => ({
    scrollTop: document.getElementById('timeline').scrollTop,
  }))()`)
  assert.ok(Math.abs(held.scrollTop - Number(detached.scrollTop)) <= 1.5, "reader scroll stays put while reply continues")
  await waitStreamSettled(page)
  await sleep(500)
  const after = await page.evaluate<Record<string, unknown>>(`(() => {
    const pill = document.getElementById('jump-pill')
    const timeline = document.getElementById('timeline')
    return { hidden: pill.hidden, gap: timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop }
  })()`)
  assert.equal(after.hidden, false, "pill remains after detached stream settles")
  assert.ok(Number(after.gap) > 12, "detached reader is not pulled back")
  const position = await readPosition(fixture.running)
  assert.equal(position.atBottom, false, "shared reading cursor records detached reader")
}

async function clickJumpPill(page: PageContext): Promise<void> {
  const pillPoint = await page.evaluate<{ x: number; y: number }>(`(() => {
    const pill = document.getElementById('jump-pill')
    const rect = pill.getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
  })()`)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pillPoint.x, y: pillPoint.y, button: "left", buttons: 1, clickCount: 1 }, page.sessionId)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pillPoint.x, y: pillPoint.y, button: "left", buttons: 0, clickCount: 1 }, page.sessionId)
  await page.waitFor(`document.getElementById('timeline').scrollHeight - document.getElementById('timeline').clientHeight - document.getElementById('timeline').scrollTop <= 0.5 && document.getElementById('jump-pill').hidden === true`, 8_000)
}

test("manual wheel up detaches smooth follow mid-stream and jump pill restores the dock", { timeout: 120_000 }, async () => {
  const fixture = await startFixture()
  const browser = await bootBrowser(fixture.scratch)
  try {
    const from = browser.devtools.events.length
    const page = await openTimeline(browser.devtools, fixture.running, DESKTOP, "dark")
    try {
      await page.evaluate(INSTALL_PROBE)
      const chunks: string[] = []
      for (let index = 1; index <= 22; index += 1) {
        chunks.push(`第 ${index} 段持续流式输出，用来验证用户上滑后自动跟随会立即松开。\n\n`)
      }
      chunks.push(END)
      await page.evaluate(`window.__inkProbe.start()`)
      fixture.llm.push({ content: chunks, delayMs: 75 })
      await sendFromUi(page, "请持续流式输出以测试上滑中断")
      const detached = await wheelUpDetached(page)
      await assertDetachedHoldAndRestore(page, fixture, detached)
      await clickJumpPill(page)
      assert.deepEqual(consoleErrors(browser.devtools.events, from), [], "no console errors during manual interrupt")
    } finally {
      await page.close()
    }
  } finally {
    await browser.close()
    await fixture.close()
  }
})

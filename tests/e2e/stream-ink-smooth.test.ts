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
  slowIndex?: number
  slowMs?: number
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
    const wait = index - 1 === plan.slowIndex ? (plan.slowMs ?? plan.delayMs) : plan.delayMs
    const timer = setTimeout(() => {
      timers.delete(timer)
      next()
    }, wait)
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
        strongs: partial ? partial.querySelectorAll('strong').length : 0,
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

interface FrameStats {
  normalCount: number
  maxDelta: number
  jumps: number
  translateMin: number
  strongFrames: number
  partialDrops: number
  maxGap: number
}

function analyzeFrames(frames: Array<Record<string, number>>): FrameStats {
  let normalCount = 0
  let maxDelta = 0
  let jumps = 0
  let translateMin = 0
  let strongFrames = 0
  let partialDrops = 0
  let maxGap = 0
  let lastLen = 0
  let previousPartial = false
  for (let index = 1; index < frames.length; index += 1) {
    const previous = frames[index - 1]!
    const current = frames[index]!
    if (!previous.partial || !current.partial) {
      previousPartial = false
      continue
    }
    const dt = current.t - previous.t
    const delta = Math.abs(current.F - previous.F)
    if (current.translateY < translateMin) translateMin = current.translateY
    if (Number(current.strongs) > 0) strongFrames += 1
    if (previousPartial && Number(current.partialLen) < lastLen - 1) partialDrops += 1
    lastLen = Number(current.partialLen)
    previousPartial = true
    if (dt > maxGap) maxGap = dt
    if (delta >= 28) jumps += 1
    if (dt >= 10 && dt <= 25) {
      normalCount += 1
      if (delta > maxDelta) maxDelta = delta
    }
  }
  return { normalCount, maxDelta, jumps, translateMin, strongFrames, partialDrops, maxGap }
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

const BOLD_CHUNKS = [
  "列表说明：\n\n- **持久化",
  "具体已读锚点**：记录每行的读取位置。\n",
  "- __粗体下划线__ 与 **中文标点：**，后接普通文字。\n",
  "- **粗体 *斜体*** 与 `行内代码` 以及 [**链接**](https://example.com/bold)。\n",
  "- **a**和**b** 两个相邻粗体。\n",
  "\n| 表头 | 值 |\n",
  "| --- | --- |\n",
  "| **表格粗体** | 普通 |\n\n",
  "- 未闭合 **暂存",
  "文本** 闭合后加粗。\n\n",
  "尾声 " + END,
]

const BOLD_SCENARIOS: Array<{ label: string; viewport: Viewport; scheme: "light" | "dark" }> = [
  { label: "mobile-dpr3-light", viewport: { ...MOBILE, dpr: 3 }, scheme: "light" },
  { label: "mobile-dpr3-dark", viewport: { ...MOBILE, dpr: 3 }, scheme: "dark" },
  { label: "desktop-light", viewport: DESKTOP, scheme: "light" },
  { label: "desktop-dark", viewport: DESKTOP, scheme: "dark" },
]

const BOLD_MID_STRONGS = ["持久化具体已读锚点", "粗体下划线", "中文标点：", "粗体 斜体", "链接", "a", "b"]

const BOLD_SNAPSHOT_JS = `(() => {
  const row = document.querySelector('.row-partial')
  if (!row) return { partial: false }
  const clone = row.cloneNode(true)
  for (const code of Array.from(clone.querySelectorAll('code'))) code.remove()
  const plain = clone.textContent || ''
  const strongs = Array.from(row.querySelectorAll('strong')).map((node) => ({
    text: node.textContent || '',
    weight: Number(getComputedStyle(node).fontWeight),
    inCode: Boolean(node.closest('code')),
    inLink: Boolean(node.closest('a')),
  }))
  const ems = Array.from(row.querySelectorAll('em')).map((node) => node.textContent || '')
  const code = Array.from(row.querySelectorAll('code')).map((node) => node.textContent || '')
  const links = Array.from(row.querySelectorAll('a')).map((node) => ({
    href: node.getAttribute('href'),
    text: node.textContent || '',
  }))
  const lis = Array.from(row.querySelectorAll('li')).map((node) => node.textContent || '')
  const range = document.createRange()
  range.selectNodeContents(row)
  const selection = window.getSelection()
  selection.removeAllRanges()
  selection.addRange(range)
  const selected = String(selection)
  selection.removeAllRanges()
  return {
    partial: true,
    text: row.textContent || '',
    plain,
    strongs,
    ems,
    code,
    links,
    lis,
    selected,
    batches: document.querySelectorAll('.ink-batch').length,
    tableRows: row.querySelectorAll('table tbody tr').length,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }
})()`

interface BoldSnapshot {
  partial: boolean
  text?: string
  plain?: string
  strongs?: Array<{ text: string; weight: number; inCode: boolean; inLink: boolean }>
  ems?: string[]
  code?: string[]
  links?: Array<{ href: string | null; text: string }>
  lis?: string[]
  selected?: string
  batches?: number
  tableRows?: number
  overflow?: number
}

async function boldSnapshot(page: PageContext): Promise<BoldSnapshot> {
  return await page.evaluate<BoldSnapshot>(BOLD_SNAPSHOT_JS)
}

async function captureBold(page: PageContext, label: string, phase: string): Promise<void> {
  const dir = process.env.STREAM_BOLD_SHOTS
  if (!dir) return
  const prefix = process.env.STREAM_BOLD_PREFIX || "after"
  await page.screenshot(path.join(dir, `${prefix}-${label}-${phase}.png`))
}

function assertBoldStrongs(snapshot: BoldSnapshot, expected: string[]): void {
  const strongs = snapshot.strongs || []
  for (const text of expected) {
    const hits = strongs.filter((entry) => entry.text === text)
    assert.equal(hits.length, 1, `exactly one strong for ${text}, saw ${JSON.stringify(strongs)}`)
    assert.ok(hits[0]!.weight >= 600, `strong ${text} computed weight is ${hits[0]!.weight}`)
    assert.equal(hits[0]!.inCode, false, `strong ${text} is not inside code`)
  }
}

function assertBoldInline(snapshot: BoldSnapshot, expected: string[]): void {
  assert.equal(snapshot.partial, true, "stream is still partial before done")
  assert.equal(/\*\*|__/.test(snapshot.plain || ""), false, `raw delimiters leaked: ${snapshot.plain}`)
  assert.equal(/\*\*|__/.test(snapshot.selected || ""), false, "copied text contains no markdown delimiters")
  assertBoldStrongs(snapshot, expected)
  assert.ok((snapshot.ems || []).includes("斜体"), "nested italic rendered during streaming")
  assert.ok((snapshot.code || []).includes("行内代码"), "inline code rendered during streaming")
  assert.deepEqual(snapshot.links, [{ href: "https://example.com/bold", text: "链接" }])
  assert.ok((snapshot.lis || []).some((item) => item.includes("持久化具体已读锚点：")), "list item keeps rendered bold prefix")
  assert.ok((snapshot.lis || []).some((item) => item.includes("__") === false && item.includes("粗体下划线")), "underscore bold rendered in list")
  assert.equal(snapshot.overflow, 0, "no horizontal overflow during bold streaming")
}

const BOLD_SETTLED_JS = `(() => {
  const marker = ${JSON.stringify(END)}
  const row = Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).find((item) => (item.textContent || '').includes(marker))
  if (!row) return { partial: false }
  const clone = row.cloneNode(true)
  for (const code of Array.from(clone.querySelectorAll('code'))) code.remove()
  const plain = clone.textContent || ''
  const strongs = Array.from(row.querySelectorAll('strong')).map((node) => ({
    text: node.textContent || '',
    weight: Number(getComputedStyle(node).fontWeight),
    inCode: Boolean(node.closest('code')),
    inLink: Boolean(node.closest('a')),
  }))
  const range = document.createRange()
  range.selectNodeContents(row)
  const selection = window.getSelection()
  selection.removeAllRanges()
  selection.addRange(range)
  const selected = String(selection)
  selection.removeAllRanges()
  return {
    partial: false,
    text: row.textContent || '',
    plain,
    strongs,
    ems: Array.from(row.querySelectorAll('em')).map((node) => node.textContent || ''),
    code: Array.from(row.querySelectorAll('code')).map((node) => node.textContent || ''),
    links: Array.from(row.querySelectorAll('a')).map((node) => ({ href: node.getAttribute('href'), text: node.textContent || '' })),
    lis: Array.from(row.querySelectorAll('li')).map((node) => node.textContent || ''),
    selected,
    batches: document.querySelectorAll('.ink-batch').length,
    tableRows: row.querySelectorAll('table tbody tr').length,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }
})()`

async function assertBoldMid(page: PageContext, label: string, captureOnly: boolean): Promise<void> {
  await captureBold(page, label, "mid")
  if (captureOnly) return
  const mid = await boldSnapshot(page)
  assertBoldInline(mid, BOLD_MID_STRONGS)
}

async function assertBoldUnclosed(page: PageContext): Promise<void> {
  await page.waitFor(`(() => { const p = document.querySelector('.row-partial'); const t = p ? p.textContent || '' : ''; return Boolean(p && t.includes('暂存') && !t.includes('暂存文本')) })()`, 8_000)
  const open = await boldSnapshot(page)
  assert.equal(open.partial, true)
  assert.equal(/\*\*|__/.test(open.plain || ""), false, "unclosed opening marker stays hidden")
  assert.equal((open.strongs || []).some((entry) => entry.text === "暂存文本"), false, "unclosed bold is not strong yet")
  assert.ok((open.plain || "").includes("暂存"), "unclosed bold text remains visible")
  assertBoldStrongs(open, ["表格粗体"])
  assert.equal(open.tableRows, 1, "streamed table row keeps bold cell")
  await page.waitFor(`(() => { const p = document.querySelector('.row-partial'); return Boolean(p && Array.from(p.querySelectorAll('strong')).some((node) => node.textContent === '暂存文本')) })()`, 8_000)
  const closed = await boldSnapshot(page)
  assertBoldStrongs(closed, ["暂存文本"])
}

async function assertBoldDone(page: PageContext, label: string): Promise<void> {
  await captureBold(page, label, "done")
  const done = await page.evaluate<BoldSnapshot>(BOLD_SETTLED_JS)
  assert.equal(done.partial, false, "settled row found")
  assert.equal(/\*\*|__/.test(done.plain || ""), false, "final prose has no raw delimiters")
  assert.equal(/\*\*|__/.test(done.selected || ""), false, "final copy has no raw delimiters")
  assertBoldStrongs(done, [...BOLD_MID_STRONGS, "暂存文本", "表格粗体"])
  assert.equal(done.tableRows, 1, "settled table keeps its row")
  assert.ok((done.ems || []).includes("斜体"))
  assert.ok((done.code || []).includes("行内代码"))
  assert.deepEqual(done.links, [{ href: "https://example.com/bold", text: "链接" }])
  assert.equal(done.batches, 0)
  assert.equal(done.overflow, 0)
}

async function assertInkNoReplay(page: PageContext): Promise<void> {
  const result = await page.evaluate<Record<string, unknown>>(`(async () => {
    const host = document.createElement('div')
    host.className = 'row-body row-agent'
    const mount = document.createElement('div')
    host.appendChild(mount)
    document.body.appendChild(host)
    const ink = await import('/ink-prose.js')
    ink.paintInkProse(mount, '前缀**粗体', { animate: true, final: false })
    const openBold = mount.querySelector('.ink-strong')
    const openBoldWeight = openBold ? Number(getComputedStyle(openBold).fontWeight) : null
    await new Promise((resolve) => setTimeout(resolve, 120))
    const before = Array.from(mount.querySelectorAll('.ink-batch')).pop()
    const animBefore = before && before.getAnimations()[0]
    const timeBefore = animBefore ? animBefore.currentTime : null
    const opacityBefore = before ? Number(getComputedStyle(before).opacity) : null
    ink.paintInkProse(mount, '前缀**粗体**', { animate: true, final: false })
    const strong = mount.querySelector('strong')
    const after = strong && strong.querySelector('.ink-batch')
    const animAfter = after && after.getAnimations()[0]
    const timeAfter = animAfter ? animAfter.currentTime : null
    const opacityAfter = after ? Number(getComputedStyle(after).opacity) : null
    const closedBoldWeight = strong ? Number(getComputedStyle(strong).fontWeight) : null
    ink.resetInkProse(mount)
    ink.paintInkProse(mount, '前缀\`inline_co', { animate: true, final: false })
    const openCode = mount.querySelector('.ink-code')
    const openCodeStyle = openCode ? getComputedStyle(openCode) : null
    const openCodeBox = openCode ? openCode.getBoundingClientRect() : null
    await new Promise((resolve) => setTimeout(resolve, 120))
    ink.paintInkProse(mount, '前缀\`inline_co\`', { animate: true, final: false })
    const code = mount.querySelector('code')
    const closedCodeStyle = code ? getComputedStyle(code) : null
    const closedCodeBox = code ? code.getBoundingClientRect() : null
    const stalePending = mount.querySelectorAll('code .ink-code, code .ink-code-start, code .ink-code-end').length
    ink.resetInkProse(mount)
    host.remove()
    return {
      strong: Boolean(strong),
      text: strong ? strong.textContent : null,
      retained: Boolean(before && after && before === after),
      timeBefore,
      timeAfter,
      opacityBefore,
      opacityAfter,
      openBoldClass: Boolean(openBold && openBold.classList.contains('ink-strong')),
      openBoldWeight,
      closedBoldWeight,
      openCodeClass: Boolean(openCode),
      openCodeFamily: openCodeStyle ? openCodeStyle.fontFamily : null,
      closedCodeFamily: closedCodeStyle ? closedCodeStyle.fontFamily : null,
      openCodeSize: openCodeStyle ? openCodeStyle.fontSize : null,
      closedCodeSize: closedCodeStyle ? closedCodeStyle.fontSize : null,
      openCodePad: openCodeStyle ? openCodeStyle.padding : null,
      closedCodePad: closedCodeStyle ? closedCodeStyle.padding : null,
      openCodeW: openCodeBox ? openCodeBox.width : null,
      closedCodeW: closedCodeBox ? closedCodeBox.width : null,
      stalePending,
    }
  })()`)
  assert.equal(result.strong, true, "closing delimiter wraps existing content into strong")
  assert.equal(result.text, "粗体")
  assert.equal(result.retained, true, "existing ink span is moved into strong, not recreated")
  assert.ok(Number(result.timeAfter) >= Number(result.timeBefore), "animation time did not restart on wrap")
  assert.ok(Number(result.opacityAfter) >= Number(result.opacityBefore) - 0.03, "opacity did not dip on wrap")
  assert.equal(result.openBoldClass, true, "unclosed bold carries its pending ink-strong class")
  assert.equal(result.openBoldWeight, result.closedBoldWeight, "unclosed bold has the same weight as the wrapped strong, so closing cannot reflow")
  assert.equal(result.openCodeClass, true, "unclosed inline code carries its pending ink-code class")
  assert.equal(result.openCodeFamily, result.closedCodeFamily, "pending code uses the final monospace family")
  assert.equal(result.openCodeSize, result.closedCodeSize, "pending code uses the final small font size")
  assert.equal(result.openCodePad, result.closedCodePad, "pending code carries the final padding")
  assert.ok(Math.abs(Number(result.openCodeW) - Number(result.closedCodeW)) <= 0.5, `closing code keeps its width, got ${result.openCodeW} to ${result.closedCodeW}`)
  assert.equal(result.stalePending, 0, "closing code removes the pending class inside the code element")
}

async function assertSplitPendingCode(page: PageContext): Promise<void> {
  const result = await page.evaluate<any>(`(async () => {
    const host = document.createElement('div')
    host.className = 'row-body row-agent'
    const mount = document.createElement('div')
    host.appendChild(mount)
    document.body.appendChild(host)
    const ink = await import('/ink-prose.js')
    ink.paintInkProse(mount, '前缀\`内', { animate: true, final: false })
    await new Promise((resolve) => setTimeout(resolve, 120))
    ink.paintInkProse(mount, '前缀\`内代', { animate: true, final: false })
    await new Promise((resolve) => setTimeout(resolve, 120))
    const spans = Array.from(mount.querySelectorAll('.ink-code'))
    const boxes = spans.map((node) => node.getBoundingClientRect())
    const start = boxes.length ? Math.min(...boxes.map((box) => box.left)) : 0
    const right = boxes.length ? Math.max(...boxes.map((box) => box.right)) : 0
    const classes = spans.map((node) => ({ start: node.classList.contains('ink-code-start'), end: node.classList.contains('ink-code-end') }))
    ink.paintInkProse(mount, '前缀\`内代\`', { animate: true, final: false })
    const code = mount.querySelector('code')
    const codeBox = code ? code.getBoundingClientRect() : null
    const stale = mount.querySelectorAll('code .ink-code, code .ink-code-start, code .ink-code-end').length
    ink.resetInkProse(mount)
    host.remove()
    return { count: spans.length, start, right, classes, closedW: codeBox ? codeBox.width : null, stale }
  })()`)
  assert.ok(Number(result.count) >= 2, "pending code split across batches stays in separate ink spans")
  assert.deepEqual(result.classes, [{ start: true, end: false }, { start: false, end: true }], "split pending code marks only the outer edges of the run")
  assert.equal(result.stale, 0, "closing split code strips the edge classes from the wrapped spans")
  assert.ok(Math.abs((Number(result.right) - Number(result.start)) - Number(result.closedW)) <= 0.75, `split pending code matches the final code box width, got ${Number(result.right) - Number(result.start)} to ${Number(result.closedW)}`)
}

async function runBoldScenario(devtools: Devtools, fixture: Fixture, scenario: { label: string; viewport: Viewport; scheme: "light" | "dark" }): Promise<void> {
  const page = await openTimeline(devtools, fixture.running, scenario.viewport, scenario.scheme)
  const captureOnly = process.env.STREAM_BOLD_CAPTURE_ONLY === "1"
  try {
    fixture.llm.push({ content: BOLD_CHUNKS, delayMs: 160, slowIndex: 8, slowMs: 1200 })
    await sendFromUi(page, "请流式输出内联加粗测试")
    await page.waitFor(`(() => { const p = document.querySelector('.row-partial'); return Boolean(p && (p.textContent || '').includes('相邻粗体')) })()`, 12_000)
    await assertBoldMid(page, scenario.label, captureOnly)
    if (captureOnly) {
      await waitStreamSettled(page)
      await sleep(900)
      await captureBold(page, scenario.label, "done")
      return
    }
    await assertBoldUnclosed(page)
    await waitStreamSettled(page)
    await sleep(900)
    await assertBoldDone(page, scenario.label)
    if (scenario.label === "mobile-dpr3-light") {
      await assertInkNoReplay(page)
      await assertSplitPendingCode(page)
    }
  } finally {
    await page.close()
  }
}

test("streaming inline bold renders before completion across viewports and themes", { timeout: 180_000 }, async () => {
  const fixture = await startFixture()
  const browser = await bootBrowser(fixture.scratch)
  try {
    const from = browser.devtools.events.length
    const only = process.env.BOLD_SCENARIO
    const scenarios = only ? BOLD_SCENARIOS.filter((item) => item.label === only) : BOLD_SCENARIOS
    for (const scenario of scenarios) await runBoldScenario(browser.devtools, fixture, scenario)
    assert.deepEqual(consoleErrors(browser.devtools.events, from), [], "no console errors during bold streaming")
  } finally {
    await browser.close()
    await fixture.close()
  }
})

function richFrameChunks(): string[] {
  const chunks: string[] = [
    "# 样式性能\n\n",
    "> 引用 ~~删除~~ 与 https://example.com/auto 及 www.example.com\n\n",
    "- [ ] 待办\n- [x] 完成\n\n",
    "| 左 | 中 | 右 |\n| :--- | :---: | ---: |\n| A | B | C |\n\n",
  ]
  for (let index = 0; index < 48; index += 1) {
    chunks.push(`第${index}段 **跨块粗`)
    chunks.push(`体${index}** 与普通流式文字继续输出。`)
  }
  chunks.push(END)
  return chunks
}

async function richFrameState(page: PageContext, partial: boolean): Promise<Record<string, unknown>> {
  return page.evaluate(`(() => {
    const row = ${partial ? 'document.querySelector(\'.row-partial\')' : `Array.from(document.querySelectorAll('.row-agent')).find((item) => (item.textContent || '').includes(${JSON.stringify(END)}))`}
    if (!row) return { found: false }
    const table = row.querySelector('table')
    const cells = table ? Array.from(table.querySelectorAll('tbody td')) : []
    const tasks = Array.from(row.querySelectorAll('input[type="checkbox"]')).map((item) => ({ checked: item.checked, disabled: item.disabled }))
    const links = Array.from(row.querySelectorAll('a')).map((item) => item.getAttribute('href'))
    return {
      found: true,
      plain: row.textContent || '',
      del: row.querySelectorAll('del').length,
      quotes: row.querySelectorAll('blockquote').length,
      tasks,
      links,
      rows: table ? table.querySelectorAll('tbody tr').length : 0,
      align: cells.length === 3 ? getComputedStyle(cells[2]).textAlign : '',
      raw: /\\*\\*|~~|__|!\\[|\\]\\(|<https?:|\\[[ xX]\\]/.test(row.textContent || ''),
    }
  })()`)
}

function assertRichFrameState(state: Record<string, unknown>, partial: boolean): void {
  const where = partial ? "mid" : "done"
  assert.equal(state.found, true, `${where}: rich row missing`)
  assert.equal(state.del, 1, `${where}: strikethrough missing`)
  assert.equal(state.quotes, 1, `${where}: blockquote missing`)
  assert.deepEqual(state.tasks, [{ checked: false, disabled: true }, { checked: true, disabled: true }], `${where}: task state`)
  assert.deepEqual(state.links, ["https://example.com/auto", "http://www.example.com"], `${where}: autolinks`)
  assert.equal(state.rows, 1, `${where}: table rows`)
  assert.equal(state.align, "right", `${where}: table right align`)
  assert.equal(state.raw, false, `${where}: raw markdown leaked`)
}

async function installBoldFrameProbe(page: PageContext): Promise<void> {
  await page.evaluate(INSTALL_PROBE)
  await page.evaluate(`(() => {
    window.__inkLongTasks = []
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) window.__inkLongTasks.push(entry.duration)
      })
      observer.observe({ entryTypes: ['longtask'] })
    } catch {}
    return true
  })()`)
  await page.evaluate(`window.__inkProbe.start()`)
}

async function assertBoldFrameMid(page: PageContext): Promise<void> {
  await page.waitFor(`(() => {
    const partial = document.querySelector('.row-partial')
    if (!partial) return false
    return partial.querySelectorAll('strong').length >= 2 && (partial.textContent || '').includes('跨块粗体0')
  })()`, 12_000)
  const mid = await boldSnapshot(page)
  assert.equal(mid.partial, true, "bold frames sampled before done")
  assert.equal(/\*\*|__/.test(mid.plain || ""), false, `frame mid leaked delimiters: ${mid.plain}`)
  const strongs = mid.strongs || []
  assert.ok(strongs.length >= 2, "streamed strong nodes present mid-flight")
  assert.ok(strongs.every((entry) => entry.weight >= 600 && entry.inCode === false), "streamed strongs are bold")
  assert.ok(strongs.some((entry) => entry.text.startsWith("跨块粗体")), "cross-chunk bold rendered")
}

async function assertBoldFrameDone(page: PageContext): Promise<void> {
  const done = await page.evaluate<BoldSnapshot>(BOLD_SETTLED_JS)
  assert.equal(done.partial, false, "settled row found after bold frames")
  assert.equal(/\*\*|__/.test(done.plain || ""), false, "settled bold frames have no raw delimiters")
  const strongs = done.strongs || []
  assert.equal(strongs.length, 48, `all 48 cross-chunk strongs survived, saw ${strongs.length}`)
  assert.ok(strongs.every((entry) => entry.weight >= 600), "all settled strongs keep bold weight")
  assert.equal(done.batches, 0)
  assert.equal(done.overflow, 0)
}

async function collectBoldFrameStats(page: PageContext): Promise<{ stats: FrameStats; longTasks: number[] }> {
  const frames = await page.evaluate<Array<Record<string, number>>>(`window.__inkProbe.stop()`)
  const longTasks = await page.evaluate<number[]>(`window.__inkLongTasks || []`)
  return { stats: analyzeFrames(frames), longTasks }
}

function assertBoldFrameStats(result: { stats: FrameStats; longTasks: number[] }): void {
  const { stats, longTasks } = result
  assert.ok(stats.normalCount >= 60, `captured ${stats.normalCount} normal frames at 300 tok/s`)
  assert.ok(stats.maxDelta <= 19.5, `bold stream frame delta stayed bounded at ${stats.maxDelta}px`)
  assert.equal(stats.jumps, 0, "no full-line jumps while bold paragraphs stream")
  assert.ok(stats.strongFrames >= 20, `strong frames sampled midstream: ${stats.strongFrames}`)
  assert.equal(stats.partialDrops, 0, "partial text length never dropped during bold streaming")
  assert.ok(stats.maxGap <= 120, `max frame gap ${stats.maxGap}ms stayed reasonable`)
  assert.equal(longTasks.filter((duration) => duration >= 100).length, 0, `long tasks: ${JSON.stringify(longTasks)}`)
}

test("300 tok/s cross-chunk bold keeps smooth subpixel follow without flicker or long tasks", { timeout: 120_000 }, async () => {
  const fixture = await startFixture()
  const browser = await bootBrowser(fixture.scratch)
  try {
    const from = browser.devtools.events.length
    const page = await openTimeline(browser.devtools, fixture.running, { ...MOBILE, dpr: 3 }, "light")
    try {
      await installBoldFrameProbe(page)
      fixture.llm.push({ content: richFrameChunks(), delayMs: 45 })
      await sendFromUi(page, "请以三百 tok 每秒流式输出富样式跨块加粗段落")
      await assertBoldFrameMid(page)
      assertRichFrameState(await richFrameState(page, true), true)
      await waitStreamSettled(page)
      await sleep(900)
      await assertBoldFrameDone(page)
      assertRichFrameState(await richFrameState(page, false), false)
      assertBoldFrameStats(await collectBoldFrameStats(page))
      assert.deepEqual(consoleErrors(browser.devtools.events, from), [], "no console errors during bold frame sampling")
    } finally {
      await page.close()
    }
  } finally {
    await browser.close()
    await fixture.close()
  }
})

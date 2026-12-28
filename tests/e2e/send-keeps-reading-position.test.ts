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

interface Config {
  label: string
  viewport: Viewport
  scheme: "light" | "dark"
  dpr: number
}

const DESKTOP_LIGHT: Config = { label: "desktop-light", viewport: { width: 1280, height: 900, mobile: false }, scheme: "light", dpr: 1 }
const DESKTOP_DARK: Config = { label: "desktop-dark", viewport: { width: 1280, height: 900, mobile: false }, scheme: "dark", dpr: 1 }
const MOBILE_LIGHT: Config = { label: "mobile-light", viewport: { width: 390, height: 844, mobile: true }, scheme: "light", dpr: 3 }
const MOBILE_DARK: Config = { label: "mobile-dark", viewport: { width: 390, height: 844, mobile: true }, scheme: "dark", dpr: 3 }
const SEND_CONFIGS: Config[] = [DESKTOP_LIGHT, DESKTOP_DARK, MOBILE_LIGHT, MOBILE_DARK]
const SHOT_DIR = "/tmp/send-no-scroll-shots"

interface Plan {
  reasoning: string[]
  content: string[]
  delayMs: number
  toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>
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

interface Browser {
  devtools: Devtools
  close: () => Promise<void>
}

const VISIBLE = `(() => {
  const timeline = document.getElementById('timeline')
  const rows = document.getElementById('rows')
  if (!timeline || !rows) return null
  const box = timeline.getBoundingClientRect()
  const nodes = Array.from(rows.querySelectorAll('.row[data-seq]'))
  let anchor = null
  let pixelTop = null
  for (const node of nodes) {
    if (node.classList.contains('row-pending') || node.classList.contains('row-optimistic') || node.classList.contains('row-partial')) continue
    const rect = node.getBoundingClientRect()
    if (rect.height <= 0.5 || rect.bottom <= box.top + 0.5 || rect.top >= box.bottom - 0.5) continue
    anchor = { seq: Number(node.dataset.seq), offsetRatio: Math.max(0, Math.min(1, (box.top - rect.top) / rect.height)) }
    pixelTop = Math.round(rect.top * 100) / 100
    break
  }
  const pill = document.getElementById('jump-pill')
  return {
    anchor,
    pixelTop,
    scrollTop: Math.round(timeline.scrollTop * 100) / 100,
    gap: Math.round((timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop) * 100) / 100,
    rows: nodes.length,
    booting: timeline.classList.contains('is-booting'),
    jumpPillHidden: Boolean(pill && pill.hidden),
    jumpPillText: pill ? String(pill.textContent || '').replace(/\\s+/g, ' ').trim() : '',
    jumpPillHeight: pill ? pill.getBoundingClientRect().height : 0,
  }
})()`

function frame(id: number, delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({ id: `chatcmpl-${id}`, object: "chat.completion.chunk", created: 1_700_000_000, model: "fake-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
}

function writePlan(response: ServerResponse, plan: Plan, id: number, timers: Set<ReturnType<typeof setTimeout>>): void {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  response.flushHeaders?.()
  const steps: Array<{ kind: "thinking" | "text" | "tool"; text: string; calls?: Array<Record<string, unknown>> }> = [
    ...plan.reasoning.map((text) => ({ kind: "thinking" as const, text })),
    ...plan.content.map((text) => ({ kind: "text" as const, text })),
  ]
  if (plan.toolCalls && plan.toolCalls.length > 0) {
    steps.push({
      kind: "tool",
      text: "",
      calls: plan.toolCalls.map((call, toolIndex) => ({
        index: toolIndex,
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      })),
    })
  }
  let index = 0
  const next = (): void => {
    if (response.destroyed || response.writableEnded) return
    if (index >= steps.length) {
      const last = steps[steps.length - 1]
      response.write(frame(id, {}, last?.kind === "tool" ? "tool_calls" : "stop"))
      response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`)
      response.write("data: [DONE]\n\n")
      response.end()
      return
    }
    const step = steps[index]!
    const delta = index === 0 ? { role: "assistant" } : {}
    if (step.kind === "thinking") Object.assign(delta, { reasoning_content: step.text })
    else if (step.kind === "text") Object.assign(delta, { content: step.text })
    else Object.assign(delta, { tool_calls: step.calls })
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
        response.end(JSON.stringify({ error: { message: "send keep plan llm queue drained" } }))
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
  const root = await tempDir(scratch, "ctrl-sendkeep-root-")
  const workspace = await tempDir(scratch, "ctrl-sendkeep-work-")
  const llm = await startPlanLlm()
  const running = await startServer({
    root,
    workspace,
    port: 0,
    host: "127.0.0.1",
    agent: "sendkeep",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model" },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  const session = openSession("main", { home: running.ctx.agentHome })
  for (let index = 1; index <= 70; index += 1) {
    session.append(makeUserMessage(`历史问题 ${index}`, undefined, "history"))
    session.append(makeAssistantMessage({ text: `历史回答 ${index}：${"锚点位置内容 ".repeat(5)}` }))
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

async function bootBrowser(scratch: string[], label: string): Promise<Browser> {
  const profile = await tempDir(scratch, `ctrl-sendkeep-${label}-profile-`)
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
    origin: { deviceId: "e2e-sendkeep-reset", tabId: `reset-${Date.now()}-${Math.random().toString(36).slice(2)}` },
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

async function openTimeline(devtools: Devtools, running: RunningServer, config: Config, minRows = 80): Promise<PageContext> {
  const page = await openPage(devtools, running.url, config.viewport, config.scheme)
  if (config.dpr !== 1) {
    await devtools.send("Emulation.setDeviceMetricsOverride", {
      width: config.viewport.width,
      height: config.viewport.height,
      deviceScaleFactor: config.dpr,
      mobile: config.viewport.mobile,
    }, page.sessionId)
    await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, page.sessionId)
  }
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= ${minRows} && document.getElementById('timeline').clientHeight > 200`, 25_000)
  await sleep(260)
  await page.waitFor(`document.body.dataset.conn === "live"`, 10_000)
  return page
}

async function reloadTimeline(page: PageContext, minRows = 80): Promise<void> {
  await page.devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= ${minRows} && document.getElementById('timeline').clientHeight > 200`, 25_000)
  await sleep(360)
  await page.waitFor(`document.body.dataset.conn === "live"`, 10_000)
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
    await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: rect.x, y: rect.y, deltaX: 0, deltaY, buttons: 0 }, page.sessionId)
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

async function tap(page: PageContext, selector: string, mobile: boolean): Promise<void> {
  const point = await page.evaluate<{ x: number; y: number }>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    const rect = node.getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
  })()`)
  if (mobile) {
    await page.devtools.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: point.x, y: point.y, id: 1, radiusX: 4, radiusY: 4, force: 1 }],
    }, page.sessionId)
    await sleep(35)
    await page.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  } else {
    await page.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", buttons: 1, clickCount: 1 }, page.sessionId)
    await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", buttons: 0, clickCount: 1 }, page.sessionId)
  }
  await sleep(80)
}

async function shot(page: PageContext, name: string): Promise<void> {
  await page.screenshot(path.join(SHOT_DIR, name))
}

function anchorMatches(left: Record<string, any> | null | undefined, right: Record<string, any> | null | undefined, seqTol: number, ratioTol: number): boolean {
  if (!left || !right || !left.anchor || !right.anchor) return false
  const seqDelta = Math.abs(Number(left.anchor.seq) - Number(right.anchor.seq))
  const ratioDelta = Math.abs(Number(left.anchor.offsetRatio) - Number(right.anchor.offsetRatio))
  return Number.isFinite(seqDelta) && Number.isFinite(ratioDelta) && seqDelta <= seqTol && ratioDelta <= ratioTol
}

async function scrollAndWaitSaved(page: PageContext, running: RunningServer, config: Config, baseRevision: number): Promise<Record<string, any>> {
  await scrollUpTrusted(page, config)
  const deadline = Date.now() + 9_000
  let saved: Record<string, any> = {}
  let visible: Record<string, any> | null = null
  while (Date.now() < deadline) {
    saved = await getPosition(running)
    visible = await page.evaluate<Record<string, any>>(VISIBLE)
    if (saved.revision > baseRevision && saved.atBottom === false && saved.anchor && visible && visible.anchor && Number(visible.gap) > 60) {
      const seqDelta = Math.abs(Number(visible.anchor.seq) - Number(saved.anchor.seq))
      const ratioDelta = Math.abs(Number(visible.anchor.offsetRatio) - Number(saved.anchor.offsetRatio))
      if (seqDelta <= 1 && ratioDelta <= 0.1) return saved
    }
    await sleep(80)
  }
  throw new Error(`${config.label} saved ${JSON.stringify(saved)} never matched visible ${JSON.stringify(visible)}`)
}

const SAMPLE_INSTALL = (label: string): string => `(() => {
  const marker = ${JSON.stringify(`watch-${label}`)}
  const timeline = document.getElementById('timeline')
  const box = timeline.getBoundingClientRect()
  const nodes = Array.from(document.querySelectorAll('#rows .row[data-seq]'))
  const node = nodes.find((candidate) => {
    if (candidate.classList.contains('row-pending') || candidate.classList.contains('row-optimistic') || candidate.classList.contains('row-partial')) return false
    const rect = candidate.getBoundingClientRect()
    return rect.height > 20 && rect.top >= box.top && rect.bottom <= box.bottom
  })
  if (!node) return null
  const top0 = node.getBoundingClientRect().top
  const scrollTop0 = timeline.scrollTop
  window.__sendWatch = { marker, node, frames: [], active: true, top0, scrollTop0, seq: Number(node.dataset.seq) }
  const tick = () => {
    const watch = window.__sendWatch
    if (!watch || !watch.active) return
    const rect = watch.node.isConnected ? watch.node.getBoundingClientRect() : null
    watch.frames.push({
      at: Math.round(performance.now()),
      scrollTop: Math.round(timeline.scrollTop * 100) / 100,
      top: rect ? Math.round((rect.top - watch.top0) * 100) / 100 : null,
      gap: Math.round((timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop) * 100) / 100,
      partial: document.querySelectorAll('.row-partial, .row-partial-frozen').length,
      thinking: document.querySelectorAll('.row-thinking').length,
      tool: document.querySelectorAll('.row-tool, .row-tool-stream').length,
      notice: document.querySelectorAll('.row-notice').length,
    })
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  return { seq: Number(node.dataset.seq), top0, scrollTop0 }
})()`

const SAMPLE_STOP = `(() => {
  const watch = window.__sendWatch
  if (!watch) return null
  watch.active = false
  return { marker: watch.marker, top0: watch.top0, scrollTop0: watch.scrollTop0, frames: watch.frames }
})()`

function assertStill(sample: Record<string, any>, label: string): void {
  const frames = sample.frames as Array<Record<string, any>>
  assert.ok(frames.length > 12, `${label}: sampler captured ${frames.length} frames`)
  let maxScrollDelta = 0
  let maxTopDelta = 0
  let maxPartial = 0
  let maxThinking = 0
  let maxTool = 0
  let maxNotice = 0
  for (const frame of frames) {
    maxScrollDelta = Math.max(maxScrollDelta, Math.abs(Number(frame.scrollTop) - Number(sample.scrollTop0)))
    assert.notEqual(frame.top, null, `${label}: anchor node stays connected through the send`)
    maxTopDelta = Math.max(maxTopDelta, Math.abs(Number(frame.top)))
    maxPartial = Math.max(maxPartial, Number(frame.partial))
    maxThinking = Math.max(maxThinking, Number(frame.thinking))
    maxTool = Math.max(maxTool, Number(frame.tool))
    maxNotice = Math.max(maxNotice, Number(frame.notice))
  }
  assert.ok(maxScrollDelta <= 0.5, `${label}: scrollTop moved ${maxScrollDelta}px during the detached send`)
  assert.ok(maxTopDelta <= 0.5, `${label}: the reading anchor moved ${maxTopDelta}px during the detached send`)
  assert.ok(maxPartial > 0, `${label}: the recorder saw the streaming partial row`)
  assert.ok(maxThinking > 0, `${label}: the recorder saw a live thinking row`)
  assert.ok(maxTool > 0, `${label}: the recorder saw a tool card`)
  assert.ok(maxNotice > 0, `${label}: the recorder saw the focus update row`)
}

async function sendFromUi(page: PageContext, config: Config, text: string): Promise<void> {
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    input.focus()
    input.value = ${JSON.stringify(text)}
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await sleep(80)
  await tap(page, '#send', config.viewport.mobile)
}

async function expectedUnreadCount(page: PageContext, seenSeq: number): Promise<number> {
  return await page.evaluate<number>(`(() => {
    let count = 0
    for (const row of document.querySelectorAll('#rows .row[data-seq]')) {
      const seq = Number(row.dataset.seq)
      if (!Number.isFinite(seq) || seq <= ${Number(seenSeq)}) continue
      if (row.classList.contains('row-pending') || row.classList.contains('row-optimistic') || row.classList.contains('row-partial')) continue
      if (row.dataset.localSend === 'true' || row.dataset.localSend === '1') continue
      count += 1
    }
    if (document.querySelector('.row-partial, .row-partial-frozen, .row-thinking')) count += 1
    return count
  })()`)
}

async function waitOwnRow(page: PageContext, text: string): Promise<void> {
  await page.waitFor(`Array.from(document.querySelectorAll('#rows .row-user')).some((row) => (row.textContent || '').includes(${JSON.stringify(text)}))`, 8_000)
}

async function runDetachedSend(
  fixture: Fixture,
  config: Config,
  page: PageContext,
  label: string,
  sendText: string,
  replyMarker: string,
  focusTitle: string,
  saved: Record<string, any>,
  before: Record<string, any>,
): Promise<void> {
  const watch = await page.evaluate<Record<string, any> | null>(SAMPLE_INSTALL(label))
  assert.ok(watch && Number(watch.seq) > 0, `${label}: sampler anchored to a visible row`)
  fixture.llm.push({
    reasoning: ["先看清问题，", "再查一下历史记录，", "确认阅读位置保持不动。"],
    content: [],
    delayMs: 120,
    toolCalls: [{ id: `call_send_keep_${label}`, name: "search_context", args: { query: "历史问题" } }],
  })
  fixture.llm.push({ reasoning: [], content: ["流式回复第一段，", "第二段继续安静追加，", `最终回复完成-${label}。`], delayMs: 120 })
  await sendFromUi(page, config, sendText)
  await waitOwnRow(page, sendText)
  await sleep(140)
  const afterSend = await page.evaluate<Record<string, any>>(VISIBLE)
  assert.ok(afterSend && afterSend.anchor, `${label}: anchor remains visible right after send`)
  assert.ok(Math.abs(Number(afterSend.pixelTop) - Number(before.pixelTop)) <= 0.5, `${label}: anchor moved ${Number(afterSend.pixelTop) - Number(before.pixelTop)}px right after send`)
  assert.equal(afterSend.jumpPillHidden, false, `${label}: pill remains after the optimistic row lands`)
  assert.equal(await page.evaluate<boolean>(`Array.from(document.querySelectorAll('#rows .row-user')).some((row) => row.dataset.localSend === 'true' && (row.textContent || '').includes(${JSON.stringify(sendText)}))`), true, `${label}: the sent row carries the local-send marker`)
  const expectedAfterSend = await expectedUnreadCount(page, Number(saved.seenThroughSeq))
  if (expectedAfterSend === 0) assert.doesNotMatch(String(afterSend.jumpPillText), /条新消息/, `${label}: the reader's own sent message alone prints no unread count`)
  else assert.match(String(afterSend.jumpPillText), new RegExp(`${expectedAfterSend} 条新消息`), `${label}: unread count matches other-party rows only, never the local send`)
  await shot(page, `${label}-2-after-send.png`)
  await page.waitFor(`Boolean(document.querySelector('.row-tool, .row-tool-stream'))`, 10_000)
  await sleep(60)
  await shot(page, `${label}-3-streaming.png`)
  const session = openSession("main", { home: fixture.running.ctx.agentHome })
  const notice = session.appendFocusNotice({ focusId: `foc-sendkeep-${label}`, kind: "done", title: focusTitle, summary: "阅读旧消息时到达的 Focus 进度更新" })
  fixture.running.ctx.eventBus?.publish("events.append", { seq: notice.seq })
  await page.waitFor(`Array.from(document.querySelectorAll('.row-notice')).some((row) => (row.textContent || '').includes(${JSON.stringify(focusTitle)}))`, 8_000)
  await page.waitFor(`document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => (row.textContent || '').includes(${JSON.stringify(replyMarker)}))`, 25_000)
  await sleep(520)
  const settled = await page.evaluate<Record<string, any>>(VISIBLE)
  assert.ok(settled && settled.anchor, `${label}: anchor still visible after settlement`)
  assert.ok(Math.abs(Number(settled.pixelTop) - Number(before.pixelTop)) <= 0.5, `${label}: anchor drifted ${Number(settled.pixelTop) - Number(before.pixelTop)}px after settlement`)
  assert.equal(settled.scrollTop, before.scrollTop, `${label}: scrollTop stayed at ${before.scrollTop} after settlement`)
  assert.equal(settled.jumpPillHidden, false, `${label}: jump pill stays available after the reply settles`)
  const expectedUnread = await expectedUnreadCount(page, Number(saved.seenThroughSeq))
  assert.ok(expectedUnread >= 2, `${label}: settled turn lands durable cards besides the local send, got ${expectedUnread}`)
  assert.match(String(settled.jumpPillText), new RegExp(`${expectedUnread} 条新消息 · 回到最新`), `${label}: unread counts only durable other-party rows, never the local send`)
  assert.equal(await noOverflow(page), true, `${label}: no horizontal overflow while reading`)
  const facts = await page.evaluate<Record<string, any>>(`(() => ({
    own: Array.from(document.querySelectorAll('#rows .row-user')).filter((row) => (row.textContent || '').includes(${JSON.stringify(sendText)})).length,
    replies: Array.from(document.querySelectorAll('#rows .row-agent:not(.row-partial)')).filter((row) => (row.textContent || '').includes(${JSON.stringify(replyMarker)})).length,
    thinking: document.querySelectorAll('.row-thinking').length,
    partial: document.querySelectorAll('.row-partial, .row-partial-frozen').length,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }))()`)
  assert.equal(facts.own, 1, `${label}: own sent message exists once below the fold`)
  assert.equal(facts.replies, 1, `${label}: streamed reply settled into one row`)
  assert.equal(facts.thinking, 0, `${label}: live thinking settled`)
  assert.equal(facts.partial, 0, `${label}: partial settled`)
  assert.equal(facts.overflow, 0)
  const sample = await page.evaluate<Record<string, any> | null>(SAMPLE_STOP)
  assert.ok(sample, `${label}: sampler returned frames`)
  assertStill(sample, label)
  await shot(page, `${label}-4-settled.png`)
  const untouched = await getPosition(fixture.running)
  assert.equal(untouched.revision, saved.revision, `${label}: sending never wrote a new shared reading cursor`)
  assert.equal(untouched.atBottom, false, `${label}: shared cursor stays detached`)
  assert.ok(anchorMatches(untouched, saved, 0, 0.001), `${label}: shared anchor stayed ${JSON.stringify(saved.anchor)}, got ${JSON.stringify(untouched.anchor)}`)
}

async function dockedSendCase(fixture: Fixture, config: Config, page: PageContext, label: string): Promise<void> {
  const dockedText = `底部发送-${label}`
  const dockedMarker = `底部回复完成-${label}`
  fixture.llm.push({ reasoning: [], content: ["底部发送后的回复，", `底部回复完成-${label}`], delayMs: 110 })
  await sendFromUi(page, config, dockedText)
  await waitOwnRow(page, dockedText)
  await page.waitFor(`document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => (row.textContent || '').includes(${JSON.stringify(dockedMarker)}))`, 20_000)
  await sleep(360)
  const docked = await page.evaluate<Record<string, any>>(VISIBLE)
  assert.ok(docked, `${label}: docked probe rendered`)
  assert.ok(Math.abs(Number(docked.gap)) <= 0.5, `${label}: docked send stays at the bottom, gap ${docked.gap}px`)
  assert.equal(docked.jumpPillHidden, true, `${label}: docked send keeps the pill hidden`)
  const dockedOwn = await page.evaluate<number>(`Array.from(document.querySelectorAll('#rows .row-user')).filter((row) => (row.textContent || '').includes(${JSON.stringify(dockedText)})).length`)
  assert.equal(dockedOwn, 1, `${label}: docked sent message is visible at the bottom`)
  const position = await waitPosition(fixture.running, (candidate) => candidate.atBottom === true)
  assert.equal(position.atBottom, true, `${label}: docked send keeps the shared cursor atBottom`)
  await shot(page, `${label}-6-docked-send.png`)
}

async function detachedCase(devtools: Devtools, fixture: Fixture, config: Config): Promise<void> {
  const base = await resetPosition(fixture.running)
  const page = await openTimeline(devtools, fixture.running, config)
  const label = config.label
  const focusTitle = `Focus 进度更新 ${label}`
  try {
    const saved = await scrollAndWaitSaved(page, fixture.running, config, base.revision)
    const before = await page.evaluate<Record<string, any>>(VISIBLE)
    assert.ok(before && before.anchor, `${label}: detached reader has a visible anchor`)
    assert.equal(before.jumpPillHidden, false, `${label}: jump pill is reachable while reading up`)
    if (config.viewport.mobile) assert.ok(Number(before.jumpPillHeight) >= 43.5, `${label}: jump pill keeps a 44px touch target, got ${before.jumpPillHeight}`)
    await shot(page, `${label}-1-before.png`)
    await runDetachedSend(fixture, config, page, label, `发送保持阅读-${label}`, `最终回复完成-${label}`, focusTitle, saved, before)
    await tap(page, '#jump-pill', config.viewport.mobile)
    await waitPosition(fixture.running, (position) => position.revision > saved.revision && position.atBottom === true)
    await page.waitFor(`document.getElementById('timeline').scrollHeight - document.getElementById('timeline').clientHeight - document.getElementById('timeline').scrollTop <= 0.5`, 5_000)
    assert.equal(await page.evaluate<boolean>(`document.getElementById('jump-pill').hidden`), true, `${label}: jumping to latest hides the pill`)
    await shot(page, `${label}-5-at-bottom.png`)
    await dockedSendCase(fixture, config, page, label)
  } finally {
    await page.close()
  }
}

test("detached sends keep scrollTop and anchor at 0px through streaming, tools, thinking and focus updates on four configs", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  const browser = await bootBrowser(fixture.scratch, "main")
  try {
    const from = browser.devtools.events.length
    for (const config of SEND_CONFIGS) await detachedCase(browser.devtools, fixture, config)
    assert.deepEqual(consoleErrors(browser.devtools.events, from), [], "no console errors during detached send cases")
  } finally {
    await browser.close()
    await fixture.close()
  }
})

const PUT_PROBE = `(() => {
  window.__sendReadingPuts = 0
  const original = window.fetch.bind(window)
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input && input.url ? input.url : String(input)
    const method = init && init.method ? String(init.method).toUpperCase() : 'GET'
    if (url.includes('/reading-position') && method === 'PUT') window.__sendReadingPuts += 1
    return original(input, init)
  }
  return true
})()`

async function waitFollow(page: PageContext, running: RunningServer, minRevision: number): Promise<Record<string, any>> {
  const deadline = Date.now() + 8_000
  let lastSaved: Record<string, any> = {}
  let lastVisible: Record<string, any> | null = null
  while (Date.now() < deadline) {
    lastSaved = await getPosition(running)
    lastVisible = await page.evaluate<Record<string, any>>(VISIBLE)
    if (lastSaved.revision >= minRevision && lastSaved.atBottom === false && lastVisible && lastVisible.anchor && Number(lastVisible.gap) > 60 && anchorMatches(lastSaved, lastVisible, 2, 0.15)) return lastSaved
    await sleep(80)
  }
  throw new Error(`follower never matched: ${JSON.stringify(lastSaved)} ${JSON.stringify(lastVisible)}`)
}

function maxFrameDelta(sample: Record<string, any>, key: "top" | "scrollTop"): number {
  return Math.max(...(sample.frames as Array<Record<string, any>>).map((frame) => Math.abs(Number(frame[key]) - (key === "top" ? 0 : Number(sample.scrollTop0)))))
}

async function dualSendCase(
  fixture: Fixture,
  pageA: PageContext,
  pageB: PageContext,
  beforeA: Record<string, any>,
  beforeB: Record<string, any>,
  saved: Record<string, any>,
  labelA: string,
  labelB: string,
): Promise<void> {
  const watchA = await pageA.evaluate<Record<string, any> | null>(SAMPLE_INSTALL("multi-a"))
  const watchB = await pageB.evaluate<Record<string, any> | null>(SAMPLE_INSTALL("multi-b"))
  assert.ok(watchA && watchB, "both samplers anchored")
  await pageA.evaluate(PUT_PROBE)
  const sendText = "双端发送不移动阅读位置"
  const replyMarker = "双端流式回复最终标记"
  fixture.llm.push({ reasoning: ["双端思考先走一遍。"], content: ["双端流式回复第一段，", `双端流式回复最终标记`], delayMs: 120 })
  await sendFromUi(pageA, DESKTOP_LIGHT, sendText)
  await waitOwnRow(pageA, sendText)
  await sleep(160)
  await shot(pageA, `${labelA}-2-after-send.png`)
  await pageA.waitFor(`document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => (row.textContent || '').includes(${JSON.stringify(replyMarker)}))`, 25_000)
  await sleep(650)
  await shot(pageA, `${labelA}-3-after-settle.png`)
  await shot(pageB, `${labelB}-2-after-send.png`)
  const sampleA = await pageA.evaluate<Record<string, any> | null>(SAMPLE_STOP)
  const sampleB = await pageB.evaluate<Record<string, any> | null>(SAMPLE_STOP)
  assert.ok(sampleA && sampleB)
  assert.ok(maxFrameDelta(sampleA, "top") <= 0.5 && maxFrameDelta(sampleA, "scrollTop") <= 0.5, "A moved while sending from a detached view")
  assert.ok(maxFrameDelta(sampleB, "top") <= 0.5 && maxFrameDelta(sampleB, "scrollTop") <= 0.5, "B moved while A sent from a detached view")
  assert.equal(await pageA.evaluate<number>(`window.__sendReadingPuts`), 0, "sending while detached performs no reading-position PUT")
  const afterA = await pageA.evaluate<Record<string, any>>(VISIBLE)
  const afterB = await pageB.evaluate<Record<string, any>>(VISIBLE)
  assert.ok(afterA && afterB && afterA.anchor && afterB.anchor)
  assert.ok(Math.abs(Number(afterA.pixelTop) - Number(beforeA.pixelTop)) <= 0.5, `A anchor drifted ${Number(afterA.pixelTop) - Number(beforeA.pixelTop)}px`)
  assert.ok(Math.abs(Number(afterB.pixelTop) - Number(beforeB.pixelTop)) <= 0.5, `B anchor drifted ${Number(afterB.pixelTop) - Number(beforeB.pixelTop)}px`)
  const shared = await getPosition(fixture.running)
  assert.equal(shared.revision, saved.revision, "A's detached send leaves the shared cursor revision untouched")
  assert.equal(shared.atBottom, false, "the shared cursor stays detached")
  assert.ok(anchorMatches(shared, saved, 0, 0.001), `shared anchor changed from ${JSON.stringify(saved.anchor)} to ${JSON.stringify(shared.anchor)}`)
}

async function dualReloadAndJump(
  fixture: Fixture,
  pageA: PageContext,
  pageB: PageContext,
  beforeB: Record<string, any>,
  saved: Record<string, any>,
  labelA: string,
  labelB: string,
): Promise<void> {
  await reloadTimeline(pageA)
  await sleep(300)
  const restoredA = await pageA.evaluate<Record<string, any>>(VISIBLE)
  assert.ok(restoredA && restoredA.anchor, "A restored a visible anchor after reload")
  assert.ok(Number(restoredA.gap) > 60, `A restored away from bottom, gap ${restoredA.gap}`)
  assert.ok(anchorMatches(restoredA, saved, 2, 0.2), `A reload restored ${JSON.stringify(restoredA.anchor)} near ${JSON.stringify(saved.anchor)}`)
  assert.equal(restoredA.jumpPillHidden, false, "A reload keeps the jump pill reachable")
  const reloadShared = await getPosition(fixture.running)
  assert.equal(reloadShared.revision, saved.revision, "reload does not rewrite the shared cursor")
  const stillB = await pageB.evaluate<Record<string, any>>(VISIBLE)
  assert.ok(stillB && stillB.anchor && Math.abs(Number(stillB.pixelTop) - Number(beforeB.pixelTop)) <= 0.5, "B stays put across A's reload")
  await shot(pageA, `${labelA}-4-reloaded.png`)
  await tap(pageA, '#jump-pill', DESKTOP_LIGHT.viewport.mobile)
  await waitPosition(fixture.running, (position) => position.revision > saved.revision && position.atBottom === true)
  await pageA.waitFor(`document.getElementById('timeline').scrollHeight - document.getElementById('timeline').clientHeight - document.getElementById('timeline').scrollTop <= 0.5`, 5_000)
  await pageB.waitFor(`document.getElementById('timeline').scrollHeight - document.getElementById('timeline').clientHeight - document.getElementById('timeline').scrollTop <= 0.5`, 8_000)
  await sleep(220)
  assert.equal(await pageA.evaluate<boolean>(`document.getElementById('jump-pill').hidden`), true, "A hides the pill at the bottom")
  assert.equal(await pageB.evaluate<boolean>(`document.getElementById('jump-pill').hidden`), true, "B hides the pill after following A to the bottom")
  await shot(pageA, `${labelA}-5-at-bottom.png`)
  await shot(pageB, `${labelB}-3-at-bottom.png`)
}

async function dualBottomFollow(fixture: Fixture, pageA: PageContext, pageB: PageContext): Promise<void> {
  const session = openSession("main", { home: fixture.running.ctx.agentHome })
  const appended = session.append(makeAssistantMessage({ text: "底部新消息双端跟随标记" }))
  fixture.running.ctx.eventBus?.publish("events.append", { seq: appended.seq })
  for (const page of [pageA, pageB]) {
    await page.waitFor(`Array.from(document.querySelectorAll('#rows .row')).some((row) => (row.textContent || '').includes('底部新消息双端跟随标记'))`, 10_000)
  }
  await sleep(320)
  for (const [page, name] of [[pageA, "A"], [pageB, "B"]] as Array<[PageContext, string]>) {
    const visible = await page.evaluate<Record<string, any>>(VISIBLE)
    assert.ok(visible && Math.abs(Number(visible.gap)) <= 0.5, `${name} stays pinned after the new message, gap ${visible && visible.gap}`)
    assert.equal(visible.jumpPillHidden, true)
    assert.equal(await noOverflow(page), true, `${name} has no horizontal overflow`)
  }
  const finalPosition = await getPosition(fixture.running)
  assert.equal(finalPosition.atBottom, true, "bottom follow keeps the shared cursor atBottom")
}

test("dual-browser reading keeps the shared cursor through send, reload and jump-to-latest follow", { timeout: 180_000 }, async () => {
  const fixture = await startFixture()
  let browserA: Browser | undefined
  let browserB: Browser | undefined
  let pageA: PageContext | undefined
  let pageB: PageContext | undefined
  const labelA = "multi-A-desktop-light"
  const labelB = "multi-B-mobile-dark"
  try {
    browserA = await bootBrowser(fixture.scratch, "a")
    browserB = await bootBrowser(fixture.scratch, "b")
    const fromA = browserA.devtools.events.length
    const fromB = browserB.devtools.events.length
    const base = await resetPosition(fixture.running)
    pageA = await openTimeline(browserA.devtools, fixture.running, DESKTOP_LIGHT)
    pageB = await openTimeline(browserB.devtools, fixture.running, MOBILE_DARK)
    const saved = await scrollAndWaitSaved(pageA, fixture.running, DESKTOP_LIGHT, base.revision)
    await waitFollow(pageB, fixture.running, saved.revision)
    await sleep(220)
    const beforeA = await pageA.evaluate<Record<string, any>>(VISIBLE)
    const beforeB = await pageB.evaluate<Record<string, any>>(VISIBLE)
    assert.ok(beforeA && beforeB && beforeA.anchor && beforeB.anchor, "both pages render a detached anchor")
    await shot(pageA, `${labelA}-1-before.png`)
    await shot(pageB, `${labelB}-1-before.png`)
    await dualSendCase(fixture, pageA, pageB, beforeA, beforeB, saved, labelA, labelB)
    await dualReloadAndJump(fixture, pageA, pageB, beforeB, saved, labelA, labelB)
    await dualBottomFollow(fixture, pageA, pageB)
    assert.deepEqual(consoleErrors(browserA.devtools.events, fromA), [], "no console errors on browser A")
    assert.deepEqual(consoleErrors(browserB.devtools.events, fromB), [], "no console errors on browser B")
  } finally {
    if (pageA) await pageA.close()
    if (pageB) await pageB.close()
    if (browserA) await browserA.close()
    if (browserB) await browserB.close()
    await fixture.close()
  }
})

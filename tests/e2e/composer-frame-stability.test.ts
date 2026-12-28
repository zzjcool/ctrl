import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdir, mkdtemp } from "node:fs/promises"
import { writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { openSession } from "../../src/engine/durable.ts"
import { makeAssistantMessage, makeUserMessage } from "../../src/engine/log.ts"
import { PENDING_TURNS_FILE } from "../../src/server/pending-turns.ts"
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

interface Plan {
  initialDelayMs?: number
  chunks?: string[]
  intervalMs?: number
  status?: number
  errorMessage?: string
}

interface PlanLlm {
  url: string
  push: (plan: Plan) => void
  close: () => Promise<void>
}

interface Case {
  label: string
  viewport: Viewport
  scheme: "light" | "dark"
  lang: "zh" | "en"
}

interface Fixture {
  running: RunningServer
  llm: PlanLlm
  scratch: string[]
  close: () => Promise<void>
}

const CASES: Case[] = [
  { label: "1280-light-zh", viewport: { width: 1280, height: 900, mobile: false, dpr: 1 }, scheme: "light", lang: "zh" },
  { label: "1280-dark-en", viewport: { width: 1280, height: 900, mobile: false, dpr: 1 }, scheme: "dark", lang: "en" },
  { label: "390-light-zh", viewport: { width: 390, height: 844, mobile: true, dpr: 3 }, scheme: "light", lang: "zh" },
  { label: "390-dark-en", viewport: { width: 390, height: 844, mobile: true, dpr: 3 }, scheme: "dark", lang: "en" },
]

const SHOT_DIR = "/tmp/ctrl-composer-stability"

function chunkFrame(id: number, delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({ id: `chatcmpl-frame-${id}`, object: "chat.completion.chunk", created: 1_700_000_000, model: "fake-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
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
        response.end(JSON.stringify({ error: { message: "frame plan drained" } }))
        return
      }
      const id = requests
      const start = () => {
        if (response.destroyed || response.writableEnded) return
        if ((plan.status || 200) >= 400) {
          response.writeHead(plan.status || 500, { "content-type": "application/json" })
          response.end(JSON.stringify({ error: { message: plan.errorMessage || "frame upstream error" } }))
          return
        }
        const list = plan.chunks || ["ok"]
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
        response.flushHeaders?.()
        let index = 0
        const next = () => {
          if (response.destroyed || response.writableEnded) return
          if (index >= list.length) {
            response.write(chunkFrame(id, {}, "stop"))
            response.write("data: [DONE]\n\n")
            response.end()
            return
          }
          const text = list[index]!
          response.write(chunkFrame(id, index === 0 ? { role: "assistant", content: text } : { content: text }))
          index += 1
          const timer = setTimeout(() => {
            timers.delete(timer)
            next()
          }, plan.intervalMs || 45)
          timers.add(timer)
        }
        next()
      }
      const timer = setTimeout(() => {
        timers.delete(timer)
        start()
      }, plan.initialDelayMs || 0)
      timers.add(timer)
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
  const root = await tempDir(scratch, "ctrl-frame-root-")
  const workspace = await tempDir(scratch, "ctrl-frame-work-")
  const llm = await startPlanLlm()
  const running = await startServer({
    root,
    workspace,
    port: 0,
    host: "127.0.0.1",
    agent: "framecheck",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model" },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  const session = openSession("main", { home: running.ctx.agentHome })
  for (let index = 1; index <= 34; index += 1) {
    session.append(makeUserMessage(`历史问题 ${index}：${"用来撑开长对话的内容。".repeat(3)}`, undefined, "history"))
    session.append(makeAssistantMessage({ text: `历史回答 ${index}：${"锚点稳定性验证正文。".repeat(6)}\n\n- 第一点\n- 第二点` }))
  }
  session.close()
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

const PROBE_INSTALL = `(() => {
  if (window.__frameProbe) return true
  const round = (value) => Math.round(value * 100) / 100
  const probe = { active: false, frames: [], errors: [], raf: 0, anchorSeq: null, anchorEl: null }
  window.__frameProbe = probe
  window.addEventListener('error', (event) => probe.errors.push({ t: round(performance.now()), msg: String(event.message || event.error) }))
  window.addEventListener('unhandledrejection', (event) => probe.errors.push({ t: round(performance.now()), msg: String(event.reason) }))
  const rect = (node) => {
    if (!node) return null
    const r = node.getBoundingClientRect()
    return { x: round(r.left), y: round(r.top), w: round(r.width), h: round(r.height), b: round(r.bottom), r: round(r.right) }
  }
  const sample = (stamp) => {
    if (!probe.active) { probe.raf = 0; return }
    const timeline = document.getElementById('timeline')
    const rows = document.getElementById('rows')
    const box = document.getElementById('composer-box')
    const input = document.getElementById('input')
    const composer = document.getElementById('composer')
    const panel = document.getElementById('run-panel')
    const panelTitle = document.getElementById('status-title')
    const pill = document.getElementById('jump-pill')
    const pillCount = document.getElementById('jump-pill-count')
    if (!timeline || !rows || !box || !input || !composer) { probe.raf = requestAnimationFrame(sample); return }
    const cs = getComputedStyle(input)
    if (!probe.anchorEl || !probe.anchorEl.isConnected) {
      probe.anchorEl = probe.anchorSeq === null ? null : rows.querySelector('.row[data-seq="' + probe.anchorSeq + '"]')
    }
    const store = window.__frameStore
    const progress = window.__frameProgress
    const seqRows = Array.from(rows.querySelectorAll('.row[data-seq]')).filter((node) => Number(node.dataset.seq) > 0)
    probe.frames.push({
      t: round(stamp),
      st: round(timeline.scrollTop),
      sh: timeline.scrollHeight,
      ch: timeline.clientHeight,
      gap: round(timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop),
      inputH: round(input.getBoundingClientRect().height),
      inputScrollH: input.scrollHeight,
      inputClientH: input.clientHeight,
      inputOffsetH: input.offsetHeight,
      inputOffsetW: input.offsetWidth,
      inputClientW: input.clientWidth,
      inputSB: input.offsetWidth - input.clientWidth,
      inputOverflow: cs.overflowY,
      maxH: round(Number.parseFloat(cs.maxHeight)),
      box: rect(box),
      input: rect(input),
      pill: rect(pill),
      pillHidden: Boolean(pill && pill.hidden),
      pillCount: pillCount ? String(pillCount.textContent || '') : '',
      panelHidden: panel ? Boolean(panel.hidden) : null,
      panelTitle: panelTitle ? String(panelTitle.textContent || '') : '',
      panelH: panel ? round(panel.getBoundingClientRect().height) : 0,
      partial: Boolean(document.querySelector('.row-partial, .row-partial-frozen')),
      optimistic: rows.querySelectorAll('.row-optimistic').length,
      localRows: seqRows.filter((node) => node.dataset.localSend === 'true' || node.dataset.localSend === '1').length,
      maxSeq: seqRows.reduce((max, node) => Math.max(max, Number(node.dataset.seq) || 0), 0),
      pending: store ? Number(store.state.pendingNewCount) || 0 : -1,
      seen: progress && typeof progress.readingProgressSeen === 'function' ? progress.readingProgressSeen() : null,
      stick: store ? store.state.stickToBottom === true : null,
      expanded: composer.classList.contains('is-expanded'),
      focused: composer.classList.contains('is-focused'),
      anchor: probe.anchorEl ? { seq: Number(probe.anchorEl.dataset.seq), y: round(probe.anchorEl.getBoundingClientRect().top) } : null,
      active: document.activeElement ? document.activeElement.id || document.activeElement.tagName : '',
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    })
    probe.raf = requestAnimationFrame(sample)
  }
  probe.start = (anchorSeq) => {
    probe.anchorSeq = anchorSeq === undefined ? null : anchorSeq
    probe.anchorEl = null
    probe.frames.length = 0
    probe.errors.length = 0
    if (probe.active) return
    probe.active = true
    if (!probe.raf) probe.raf = requestAnimationFrame(sample)
  }
  probe.stop = () => {
    probe.active = false
    return { frames: probe.frames, errors: probe.errors }
  }
  return true
})()`

async function waitBoot(page: PageContext): Promise<void> {
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= 60 && document.body.dataset.conn === 'live'`, 25_000)
  await sleep(320)
}

async function click(page: PageContext, selector: string): Promise<void> {
  const point = await page.evaluate<{ x: number; y: number }>(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", buttons: 1, clickCount: 1 }, page.sessionId)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", buttons: 0, clickCount: 1 }, page.sessionId)
}

async function insert(page: PageContext, text: string): Promise<void> {
  await page.devtools.send("Input.insertText", { text }, page.sessionId)
}

async function key(page: PageContext, keyName: string, code: string, keyCode: number, modifiers = 0): Promise<void> {
  await page.devtools.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: keyName, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers }, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: keyName, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers }, page.sessionId)
}

async function setBottom(page: PageContext): Promise<void> {
  await page.evaluate(`(() => { const timeline = document.getElementById('timeline'); timeline.scrollTop = timeline.scrollHeight; return true })()`)
  await sleep(140)
}

async function sendUi(page: PageContext, text: string): Promise<void> {
  await page.evaluate(`(() => { const input = document.getElementById('input'); input.focus(); input.value = ${JSON.stringify(text)}; input.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await sleep(140)
  await click(page, "#send")
}

async function snapshot(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(`(() => {
    const timeline = document.getElementById('timeline')
    const rows = document.getElementById('rows')
    const box = document.getElementById('composer-box')
    const input = document.getElementById('input')
    const pill = document.getElementById('jump-pill')
    const count = document.getElementById('jump-pill-count')
    const panel = document.getElementById('run-panel')
    const title = document.getElementById('status-title')
    const store = window.__frameStore
    const progress = window.__frameProgress
    const pr = pill.getBoundingClientRect()
    const br = box.getBoundingClientRect()
    const seqRows = Array.from(rows.querySelectorAll('.row[data-seq]')).filter((node) => Number(node.dataset.seq) > 0)
    return {
      pillHidden: Boolean(pill.hidden),
      pillCount: count ? String(count.textContent || '') : '',
      pillText: String(pill.textContent || '').replace(/\\s+/g, ' ').trim(),
      pillRect: { x: Math.round(pr.left), y: Math.round(pr.top), w: Math.round(pr.width), h: Math.round(pr.height), b: Math.round(pr.bottom) },
      boxRect: { x: Math.round(br.left), y: Math.round(br.top), w: Math.round(br.width), h: Math.round(br.height) },
      panelHidden: Boolean(panel.hidden),
      panelTitle: title ? String(title.textContent || '') : '',
      panelH: Math.round(panel.getBoundingClientRect().height * 100) / 100,
      gap: Math.round((timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop) * 100) / 100,
      scrollTop: Math.round(timeline.scrollTop * 100) / 100,
      expanded: document.getElementById('composer').classList.contains('is-expanded'),
      focused: document.getElementById('composer').classList.contains('is-focused'),
      inputH: Math.round(input.getBoundingClientRect().height * 100) / 100,
      inputScrollH: input.scrollHeight,
      inputClientH: input.clientHeight,
      inputOffsetW: input.offsetWidth,
      inputClientW: input.clientWidth,
      inputSB: input.offsetWidth - input.clientWidth,
      inputOverflow: getComputedStyle(input).overflowY,
      partial: Boolean(document.querySelector('.row-partial, .row-partial-frozen')),
      optimistic: rows.querySelectorAll('.row-optimistic').length,
      localRows: seqRows.filter((node) => node.dataset.localSend === 'true' || node.dataset.localSend === '1').length,
      maxSeq: seqRows.reduce((max, node) => Math.max(max, Number(node.dataset.seq) || 0), 0),
      pending: store ? Number(store.state.pendingNewCount) || 0 : -1,
      seen: progress && typeof progress.readingProgressSeen === 'function' ? progress.readingProgressSeen() : null,
      stick: store ? store.state.stickToBottom === true : null,
      active: document.activeElement ? document.activeElement.id || document.activeElement.tagName : '',
      noOverflow: document.documentElement.scrollWidth === document.documentElement.clientWidth,
    }
  })()`)
}

function maxStep(frames: Array<Record<string, any>>, pick: (frame: Record<string, any>) => number, maxDt = 40): number {
  let max = 0
  for (let index = 1; index < frames.length; index += 1) {
    const previous = frames[index - 1]!
    const current = frames[index]!
    const dt = Number(current.t) - Number(previous.t)
    if (!(dt > 0) || dt > maxDt) continue
    const delta = Math.abs(pick(current) - pick(previous))
    if (Number.isFinite(delta) && delta > max) max = delta
  }
  return max
}

function maxDrift(frames: Array<Record<string, any>>, pick: (frame: Record<string, any>) => number | null): number {
  const base = frames[0]
  if (!base) return 0
  const start = pick(base)
  if (start === null) return 0
  let max = 0
  for (const frame of frames) {
    const value = pick(frame)
    if (value === null) continue
    max = Math.max(max, Math.abs(value - start))
  }
  return max
}

function valueRange(frames: Array<Record<string, any>>, pick: (frame: Record<string, any>) => number): number {
  let min = Infinity
  let max = -Infinity
  for (const frame of frames) {
    const value = pick(frame)
    if (!Number.isFinite(value)) continue
    if (value < min) min = value
    if (value > max) max = value
  }
  return max - min
}

async function openCasePage(devtools: Devtools, fixture: Fixture, entry: Case): Promise<PageContext> {
  const page = await openPage(devtools, fixture.running.url, entry.viewport, entry.scheme)
  const locale = entry.lang === "zh" ? "zh-CN" : "en-US"
  const settingsReply = await fetch(new URL("/api/v1/settings", fixture.running.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ values: { language: locale } }),
  })
  assert.equal(settingsReply.status, 200, `${entry.label}: language setting accepted`)
  await page.evaluate(`(() => { localStorage.setItem('ctrl-locale', ${JSON.stringify(locale)}); return true })()`)
  await page.devtools.send("Page.reload", {}, page.sessionId)
  await sleep(220)
  await waitBoot(page)
  await page.waitFor(`document.documentElement.lang === ${JSON.stringify(locale)}`, 10_000)
  await page.evaluate(PROBE_INSTALL)
  await page.evaluate(`Promise.all([import('/store.js'), import('/reading-progress.js')]).then(([store, progress]) => { window.__frameStore = store; window.__frameProgress = progress; return true })`)
  await mkdir(SHOT_DIR, { recursive: true })
  return page
}

async function checkThresholdGrowth(page: PageContext, entry: Case, geometry: Record<string, any>): Promise<void> {
  const expandedBoxH = Number(geometry.expandedBoxH)
  const cap = Number(geometry.cap)
  const perLine = Number(geometry.perLine)
  const boxWidth = Number(geometry.width)
  await page.evaluate(`window.__frameProbe.start(null)`)
  await sleep(80)
  const target = perLine * 2
  for (let index = 0; index < target; index += 1) {
    await insert(page, "栏")
    await sleep(22)
  }
  await sleep(320)
  const twoLineState = await snapshot(page)
  assert.ok(twoLineState.inputH >= cap - 0.8 && twoLineState.inputH <= cap + 0.8, `${entry.label}: two full lines settle at the cap, got ${twoLineState.inputH}`)
  assert.ok(twoLineState.inputScrollH <= cap + 1, `${entry.label}: two lines fit without scrollHeight overflow, got ${twoLineState.inputScrollH}`)
  assert.equal(twoLineState.inputOverflow, "hidden", `${entry.label}: settled two-line state has no scrollbar`)
  assert.ok(twoLineState.inputSB <= 0 && twoLineState.inputClientW === twoLineState.inputOffsetW, `${entry.label}: settled two-line field keeps its full content width`)
  for (let index = 0; index < 6; index += 1) {
    await insert(page, "栏")
    await sleep(22)
  }
  let extra = 0
  while (extra < 16) {
    const three = await page.evaluate<boolean>(`(() => { const input = document.getElementById('input'); return input.scrollHeight > parseFloat(getComputedStyle(input).maxHeight) + 1 })()`)
    if (three) break
    await insert(page, "栏")
    await sleep(24)
    extra += 1
  }
  await sleep(320)
  const typedTrace = await page.evaluate<Record<string, any>>(`window.__frameProbe.stop()`)
  const typedFrames = typedTrace.frames as Array<Record<string, any>>
  assert.ok(typedFrames.length > target, `${entry.label}: captured ${typedFrames.length} frames while crossing line thresholds`)
  assert.ok(maxStep(typedFrames, (frame) => frame.inputH) <= 15, `${entry.label}: input height stepped ${maxStep(typedFrames, (frame) => frame.inputH)}px in one frame`)
  assert.ok(maxStep(typedFrames, (frame) => frame.box.h) <= 15, `${entry.label}: composer box stepped ${maxStep(typedFrames, (frame) => frame.box.h)}px in one frame`)
  assert.ok(maxStep(typedFrames, (frame) => frame.st) <= 15, `${entry.label}: scrollTop stepped ${maxStep(typedFrames, (frame) => frame.st)}px in one frame`)
  assert.ok(maxStep(typedFrames, (frame) => frame.gap) <= 15, `${entry.label}: bottom gap stepped ${maxStep(typedFrames, (frame) => frame.gap)}px in one frame`)
  assert.ok(maxStep(typedFrames, (frame) => frame.anchor ? frame.anchor.y : null) <= 15, `${entry.label}: anchored message stepped while typing`)
  assert.ok(valueRange(typedFrames, (frame) => frame.box.w) <= 0.5, `${entry.label}: composer width changed while crossing line thresholds`)
  assert.ok(valueRange(typedFrames, (frame) => frame.inputOffsetW) <= 0.5, `${entry.label}: field width changed while crossing line thresholds`)
  const twoLine = typedFrames.filter((frame) => frame.inputH >= cap - 0.8 && frame.inputH <= cap + 0.8 && frame.inputScrollH <= cap + 1)
  assert.ok(twoLine.length > 0, `${entry.label}: captured frames at the two-line boundary`)
  for (const frame of twoLine) {
    assert.equal(frame.inputOverflow, "hidden", `${entry.label}: two-line content must not switch to a scrollbar: ${JSON.stringify(frame)}`)
    assert.ok(Number(frame.inputSB) <= 0, `${entry.label}: two-line field must not reserve scrollbar width`)
  }
  const threeLine = typedFrames.filter((frame) => frame.inputScrollH > cap + 1)
  assert.ok(threeLine.length > 0, `${entry.label}: third line arrived`)
  assert.ok(threeLine.some((frame) => frame.inputOverflow === "auto"), `${entry.label}: third line turns the field into a scrolling cap`)
  assert.ok(Math.max(...typedFrames.map((frame) => frame.inputH)) <= cap + 0.8, `${entry.label}: field never grew past the two-line cap`)
  assert.ok(Math.max(...typedFrames.map((frame) => frame.box.w)) - Math.min(...typedFrames.map((frame) => frame.box.w)) <= 0.5, `${entry.label}: composer box width stayed fixed at ${boxWidth}`)
  assert.deepEqual(typedTrace.errors, [], `${entry.label}: typing across line thresholds raised no page errors`)
  await page.screenshot(path.join(SHOT_DIR, `e2e-${entry.label}-two-line.png`))
  assert.ok(expandedBoxH > 80, `${entry.label}: expanded composer measured`)
}

async function checkFieldTransitions(page: PageContext, entry: Case, cap: number, expandedBoxH: number): Promise<void> {
  await key(page, "a", "KeyA", 65, 2)
  await key(page, "Backspace", "Backspace", 8)
  await sleep(520)
  const cleared = await snapshot(page)
  assert.ok(cleared.inputH <= 40, `${entry.label}: cleared focused field returns to one line, got ${cleared.inputH}`)
  assert.equal(cleared.inputOverflow, "hidden", `${entry.label}: cleared field has no scrollbar`)
  await page.evaluate(`document.getElementById('input').blur(); true`)
  await sleep(900)
  const blurred = await snapshot(page)
  assert.equal(blurred.expanded, false, `${entry.label}: empty blurred composer folds`)
  assert.ok(blurred.boxRect.h <= expandedBoxH - 20, `${entry.label}: folded box ${blurred.boxRect.h} is shorter than expanded ${expandedBoxH}`)
  assert.ok(blurred.inputH <= 40, `${entry.label}: folded field stays single-line`)
  await page.evaluate(`document.getElementById('input').focus(); true`)
  await sleep(360)
  await insert(page, "粘贴一\n粘贴二\n粘贴三\n粘贴四")
  await sleep(380)
  const pasted = await snapshot(page)
  assert.ok(pasted.inputH >= cap - 0.8 && pasted.inputH <= cap + 0.8, `${entry.label}: multiline paste caps at two lines, got ${pasted.inputH}`)
  assert.equal(pasted.inputOverflow, "auto", `${entry.label}: multiline paste past the cap scrolls`)
  await key(page, "z", "KeyZ", 90, 2)
  await sleep(380)
  await page.evaluate(`(() => { const input = document.getElementById('input'); input.focus(); input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' })); return true })()`)
  await insert(page, "组合输入换行验证")
  await page.evaluate(`(() => { const input = document.getElementById('input'); input.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: '组合输入换行验证' })); input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: input.value })); return true })()`)
  await sleep(360)
  const composed = await snapshot(page)
  assert.ok(composed.inputH <= cap + 0.8, `${entry.label}: IME composition respects the cap, got ${composed.inputH}`)
  await key(page, "a", "KeyA", 65, 2)
  await key(page, "Backspace", "Backspace", 8)
  await page.evaluate(`document.getElementById('input').blur(); true`)
  await sleep(800)
}

async function checkDetachedSendStream(fixture: Fixture, page: PageContext, entry: Case, chunks: string[]): Promise<void> {
  await setBottom(page)
  await key(page, "End", "End", 35)
  await sleep(900)
  await page.evaluate(`(() => { const timeline = document.getElementById('timeline'); timeline.scrollTop = Math.max(0, timeline.scrollTop - 1500); return true })()`)
  await sleep(650)
  const base = await snapshot(page)
  assert.equal(base.pillHidden, false, `${entry.label}: detached reader sees the jump pill`)
  assert.equal(base.pending, 0, `${entry.label}: read history starts with zero unread`)
  assert.equal(base.seen, base.maxSeq, `${entry.label}: baseline seen cursor is the newest durable row`)
  const anchorSeq = await page.evaluate<number>(`(() => { const box = document.getElementById('timeline').getBoundingClientRect(); for (const node of document.querySelectorAll('#rows .row[data-seq]')) { const rect = node.getBoundingClientRect(); if (rect.height > 0.5 && rect.top > box.top + 60) return Number(node.dataset.seq) } return Number(document.querySelector('#rows .row[data-seq]').dataset.seq) })()`)
  await page.evaluate(`window.__frameProbe.start(${anchorSeq})`)
  await sleep(70)
  fixture.llm.push({ initialDelayMs: 800, chunks, intervalMs: 45 })
  await sendUi(page, "detached-send-unread")
  await page.waitFor(`!document.getElementById('run-panel').hidden`, 5000)
  await sleep(220)
  const waiting = await snapshot(page)
  assert.equal(waiting.panelHidden, false, `${entry.label}: waiting block appears while the model is awaited`)
  assert.equal(waiting.pending, 0, `${entry.label}: the reader's own sent message adds zero unread`)
  assert.equal(waiting.pillCount, "", `${entry.label}: no unread count is printed for the local send`)
  assert.equal(waiting.localRows, 1, `${entry.label}: the local send row carries the exclusion marker`)
  await page.screenshot(path.join(SHOT_DIR, `e2e-${entry.label}-waiting.png`))
  await page.waitFor(`Boolean(document.querySelector('.row-partial'))`, 5000)
  await sleep(220)
  const partial = await snapshot(page)
  assert.equal(partial.partial, true, `${entry.label}: streaming partial is visible`)
  assert.equal(partial.pending, 1, `${entry.label}: streaming reply counts as one unread message`)
  assert.match(partial.pillCount, /1/, `${entry.label}: pill shows one unread message during streaming`)
  await sleep(320)
  const midStream = await snapshot(page)
  assert.equal(midStream.pending, 1, `${entry.label}: streaming chunks do not increment the unread count`)
  await page.waitFor(`document.getElementById('run-panel').hidden === true`, 20_000)
  await sleep(700)
  const settled = await snapshot(page)
  assert.equal(settled.panelHidden, true, `${entry.label}: waiting block leaves after the reply`)
  assert.equal(settled.partial, false, `${entry.label}: partial settles into the durable reply`)
  assert.equal(settled.pending, 1, `${entry.label}: settled reply stays one unread message, never counting own send`)
  assert.match(settled.pillCount, /1/, `${entry.label}: pill shows one unread message after settling`)
  assert.doesNotMatch(settled.pillCount, /2/, `${entry.label}: local send and reply are not double counted`)
  assert.equal(settled.localRows, 1, `${entry.label}: claimed local send row stays marked`)
  const detachedTrace = await page.evaluate<Record<string, any>>(`window.__frameProbe.stop()`)
  const detachedFrames = detachedTrace.frames as Array<Record<string, any>>
  assert.ok(detachedFrames.length > 30, `${entry.label}: captured ${detachedFrames.length} detached frames`)
  assert.ok(maxDrift(detachedFrames, (frame) => frame.st) <= 0.5, `${entry.label}: detached send/stream moved scrollTop by ${maxDrift(detachedFrames, (frame) => frame.st)}px`)
  assert.ok(maxDrift(detachedFrames, (frame) => frame.anchor ? frame.anchor.y : null) <= 0.5, `${entry.label}: detached send/stream moved the reading anchor`)
  assert.deepEqual(detachedTrace.errors, [], `${entry.label}: detached send/stream raised no page errors`)
}

async function checkJumpAndExternal(fixture: Fixture, page: PageContext, entry: Case): Promise<void> {
  await click(page, "#jump-pill")
  await page.waitFor(`document.getElementById('jump-pill').hidden === true`, 5000)
  await sleep(140)
  const afterJump = await snapshot(page)
  assert.equal(afterJump.pending, 0, `${entry.label}: clicking the pill clears unread`)
  assert.equal(afterJump.pillHidden, true, `${entry.label}: clicking the pill hides it`)
  assert.equal(afterJump.active, "timeline", `${entry.label}: clicking the pill focuses the timeline`)
  assert.ok(afterJump.gap <= 0.5, `${entry.label}: clicking the pill lands on the newest message`)
  await page.waitFor(`window.__frameProgress.readingProgressSeen() >= ${afterJump.maxSeq}`, 3500)
  await sleep(420)
  assert.equal((await snapshot(page)).pillHidden, true, `${entry.label}: pill stays hidden after the jump settles`)
  await page.evaluate(`(() => { const timeline = document.getElementById('timeline'); timeline.scrollTop = Math.max(0, timeline.scrollTop - 1500); return true })()`)
  await sleep(650)
  const afterJumpUp = await snapshot(page)
  assert.equal(afterJumpUp.pending, 0, `${entry.label}: scrolling back up after the jump does not resurrect read messages`)
  assert.equal(afterJumpUp.pillHidden, false, `${entry.label}: pill returns when leaving the bottom`)
  assert.equal(afterJumpUp.pillCount, "", `${entry.label}: no stale count after the jump`)
  const session = openSession("main", { home: fixture.running.ctx.agentHome })
  let externalSeq = afterJumpUp.maxSeq
  for (let count = 1; count <= 2; count += 1) {
    const event = session.append(makeAssistantMessage({ text: `外部未读消息 ${count} ${"正文内容。".repeat(12)}` }))
    externalSeq = event.seq
    fixture.running.ctx.eventBus?.publish("events.append", { seq: event.seq })
    await page.waitFor(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).some((row) => Number(row.dataset.seq) >= ${externalSeq})`, 10_000)
    await sleep(620)
    const arrived = await snapshot(page)
    assert.equal(arrived.pending, count, `${entry.label}: ${count} external message(s) count accurately`)
    assert.match(arrived.pillCount, new RegExp(String(count)), `${entry.label}: pill count matches ${count} external message(s)`)
    assert.equal(arrived.pillHidden, false, `${entry.label}: pill stays visible while reading history`)
  }
  session.close()
  await sleep(100)
}

async function checkHistoryTyping(page: PageContext, entry: Case): Promise<void> {
  const anchorUpSeq = await page.evaluate<number>(`(() => { const box = document.getElementById('timeline').getBoundingClientRect(); for (const node of document.querySelectorAll('#rows .row[data-seq]')) { const rect = node.getBoundingClientRect(); if (rect.height > 0.5 && rect.top > box.top + 60) return Number(node.dataset.seq) } return Number(document.querySelector('#rows .row[data-seq]').dataset.seq) })()`)
  const beforeTyping = await snapshot(page)
  const anchorBefore = await page.evaluate<number>(`Number(document.querySelector('#rows .row[data-seq="${anchorUpSeq}"]').getBoundingClientRect().top)`)
  await page.evaluate(`window.__frameProbe.start(${anchorUpSeq})`)
  await sleep(60)
  await page.evaluate(`(() => { const input = document.getElementById('input'); input.focus(); return true })()`)
  await sleep(260)
  await insert(page, "第一行输入\n第二行输入继续验证")
  await sleep(520)
  const afterTyping = await snapshot(page)
  assert.equal(afterTyping.pending, 2, `${entry.label}: typing lines while reading history leaves unread count intact`)
  assert.equal(afterTyping.pillHidden, false, `${entry.label}: pill stays visible while typing`)
  assert.equal(afterTyping.pillCount, beforeTyping.pillCount, `${entry.label}: pill text does not change with line growth`)
  assert.ok(Math.abs(afterTyping.pillRect.x - beforeTyping.pillRect.x) <= 0.5, `${entry.label}: pill keeps its horizontal center while typing`)
  assert.ok(Math.abs((afterTyping.boxRect.y - afterTyping.pillRect.b) - (beforeTyping.boxRect.y - beforeTyping.pillRect.b)) <= 1, `${entry.label}: pill stays docked above the composer while the field grows`)
  const anchorAfter = await page.evaluate<number>(`Number(document.querySelector('#rows .row[data-seq="${anchorUpSeq}"]').getBoundingClientRect().top)`)
  assert.ok(Math.abs(anchorAfter - anchorBefore) <= 0.5, `${entry.label}: reading anchor moved ${anchorAfter - anchorBefore}px while typing lines`)
  await page.screenshot(path.join(SHOT_DIR, `e2e-${entry.label}-unread-typing.png`))
  await page.evaluate(`(() => { const input = document.getElementById('input'); input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); input.blur(); return true })()`)
  await sleep(900)
  const typingTrace = await page.evaluate<Record<string, any>>(`window.__frameProbe.stop()`)
  const typingFrames = typingTrace.frames as Array<Record<string, any>>
  assert.ok(maxDrift(typingFrames, (frame) => frame.st) <= 0.5, `${entry.label}: scrollTop stayed fixed while typing in history`)
  assert.ok(maxDrift(typingFrames, (frame) => frame.anchor ? frame.anchor.y : null) <= 0.5, `${entry.label}: anchor stayed fixed while typing in history`)
  assert.equal((await snapshot(page)).pending, 2, `${entry.label}: clearing the draft leaves unread at two`)
  assert.deepEqual(typingTrace.errors, [], `${entry.label}: typing in history raised no page errors`)
}

async function checkBottomSettle(fixture: Fixture, page: PageContext, entry: Case, chunks: string[]): Promise<void> {
  await page.evaluate(`(() => { const timeline = document.getElementById('timeline'); timeline.scrollTop = timeline.scrollHeight; return true })()`)
  await sleep(600)
  const manualBottom = await snapshot(page)
  assert.equal(manualBottom.pending, 0, `${entry.label}: manual scroll to bottom clears unread`)
  assert.equal(manualBottom.pillHidden, true, `${entry.label}: reaching the bottom hides the pill`)
  await page.evaluate(`window.__frameProbe.start(null)`)
  await sleep(60)
  fixture.llm.push({ initialDelayMs: 1000, chunks, intervalMs: 45 })
  await sendUi(page, "bottom-cancel-check")
  await page.waitFor(`!document.getElementById('run-panel').hidden`, 5000)
  await sleep(220)
  await click(page, "#stop-button")
  await page.waitFor(`document.getElementById('run-panel').hidden === true`, 6000)
  await sleep(900)
  const cancelTrace = await page.evaluate<Record<string, any>>(`window.__frameProbe.stop()`)
  const cancelFrames = cancelTrace.frames as Array<Record<string, any>>
  assert.ok(maxStep(cancelFrames, (frame) => frame.st) <= 22, `${entry.label}: cancel follow stepped ${maxStep(cancelFrames, (frame) => frame.st)}px in one frame`)
  await page.waitFor(`document.getElementById('timeline').scrollHeight - document.getElementById('timeline').clientHeight - document.getElementById('timeline').scrollTop <= 1`, 4000)
  assert.equal((await snapshot(page)).pillHidden, true, `${entry.label}: cancel at bottom leaves the pill hidden`)
  await page.evaluate(`window.__frameProbe.start(null)`)
  await sleep(60)
  fixture.llm.push({ initialDelayMs: 500, status: 400, errorMessage: "frame upstream error" })
  await sendUi(page, "bottom-error-check")
  await page.waitFor(`!document.getElementById('run-panel').hidden`, 5000)
  await sleep(160)
  await page.waitFor(`document.getElementById('run-panel').hidden === true`, 8000)
  await sleep(900)
  const errorTrace = await page.evaluate<Record<string, any>>(`window.__frameProbe.stop()`)
  const errorFrames = errorTrace.frames as Array<Record<string, any>>
  assert.ok(maxStep(errorFrames, (frame) => frame.st) <= 22, `${entry.label}: error settlement follow stepped ${maxStep(errorFrames, (frame) => frame.st)}px in one frame`)
  await page.waitFor(`document.getElementById('timeline').scrollHeight - document.getElementById('timeline').clientHeight - document.getElementById('timeline').scrollTop <= 1`, 4000)
  const final = await snapshot(page)
  assert.equal(final.pillHidden, true, `${entry.label}: error at bottom leaves the pill hidden`)
  assert.equal(final.noOverflow, true, `${entry.label}: no horizontal overflow after the matrix`)
  assert.equal(await noOverflow(page), true, `${entry.label}: page has no horizontal overflow`)
  writeFileSync(path.join(fixture.running.ctx.agentHome, PENDING_TURNS_FILE), "[]")
}

async function runCase(devtools: Devtools, fixture: Fixture, entry: Case): Promise<void> {
  const from = devtools.events.length
  const page = await openCasePage(devtools, fixture, entry)
  try {
    await setBottom(page)
    await key(page, "End", "End", 35)
    await sleep(900)
    await page.evaluate(`(() => { const input = document.getElementById('input'); input.focus(); return true })()`)
    await sleep(650)
    const geometry = await page.evaluate<Record<string, any>>(`(() => {
      const input = document.getElementById('input')
      const box = document.getElementById('composer-box')
      const cs = getComputedStyle(input)
      const canvas = document.createElement('canvas')
      const context = canvas.getContext('2d')
      context.font = cs.fontSize + ' ' + cs.fontFamily
      const charWidth = context.measureText('栏').width || parseFloat(cs.fontSize)
      const padLeft = parseFloat(cs.paddingLeft) || 0
      const padRight = parseFloat(cs.paddingRight) || 0
      const perLine = Math.max(4, Math.floor((input.clientWidth - padLeft - padRight) / charWidth))
      return { perLine, cap: parseFloat(cs.maxHeight), expandedBoxH: box.getBoundingClientRect().height, width: box.getBoundingClientRect().width, dpr: window.devicePixelRatio }
    })()`)
    const chunks = Array.from({ length: 14 }, (_, index) => `流式回复片段${index + 1}，未读计数按消息一次。`)
    await checkThresholdGrowth(page, entry, geometry)
    await checkFieldTransitions(page, entry, Number(geometry.cap), Number(geometry.expandedBoxH))
    await checkDetachedSendStream(fixture, page, entry, chunks)
    await checkJumpAndExternal(fixture, page, entry)
    await checkHistoryTyping(page, entry)
    await checkBottomSettle(fixture, page, entry, chunks)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${entry.label}: no console errors during the composer matrix`)
  } finally {
    await page.close()
  }
}

test("composer two-line growth, waiting block and unread badge stay frame-stable across viewports themes locales", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  const profile = await tempDir(fixture.scratch, "ctrl-frame-profile-")
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools = await connect(await waitForSocket(port))
  try {
    for (const entry of CASES) await runCase(devtools, fixture, entry)
  } finally {
    devtools.close()
    await closeChrome(chrome)
    await fixture.close()
  }
})

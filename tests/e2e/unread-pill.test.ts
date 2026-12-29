import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdir, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { openSession } from "../../src/engine/durable.ts"
import { makeAssistantMessage, makeUserMessage } from "../../src/engine/log.ts"
import { __resetAgentSessionCacheForTests } from "../../src/server/agent-routes.ts"
import { seedFakePiAuth } from "../support/fake-pi-auth.ts"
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
import {
  MOBILE_DARK,
  MOBILE_LIGHT,
  appendUnread,
  getPosition,
  hidePage,
  postAction,
  showPage,
  touchDrag,
  waitPosition,
  wheelBy,
} from "../support/reading-unread.ts"

interface Case {
  label: string
  viewport: Viewport
  scheme: "light" | "dark"
  dpr: number
  locale: "zh-CN" | "en-US"
}

const CASES: Case[] = [
  { label: "mobile-light-zh", viewport: { ...MOBILE_LIGHT.viewport }, scheme: "light", dpr: 3, locale: "zh-CN" },
  { label: "mobile-dark-en", viewport: { ...MOBILE_DARK.viewport }, scheme: "dark", dpr: 3, locale: "en-US" },
  { label: "desktop-light-en", viewport: { width: 1280, height: 900, mobile: false }, scheme: "light", dpr: 1, locale: "en-US" },
  { label: "desktop-dark-zh", viewport: { width: 1280, height: 900, mobile: false }, scheme: "dark", dpr: 1, locale: "zh-CN" },
]

const SHOT_DIR = "/tmp/ctrl-unread-pill"

interface Plan {
  reasoning: string[]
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
  devtools: Devtools
  llm: PlanLlm
  scratch: string[]
  close: () => Promise<void>
}

const STATE = `(() => {
  const timeline = document.getElementById('timeline')
  const rows = document.getElementById('rows')
  const pill = document.getElementById('jump-pill')
  const count = document.getElementById('jump-pill-count')
  const label = document.querySelector('#jump-pill .jump-pill-label')
  const composer = document.getElementById('composer-box')
  const box = timeline.getBoundingClientRect()
  const pr = pill.getBoundingClientRect()
  const cr = composer ? composer.getBoundingClientRect() : null
  let maxSeq = 0
  let visibleNewest = null
  let visibleMarker = 0
  for (const node of rows.querySelectorAll('.row[data-seq]')) {
    const seq = Number(node.dataset.seq)
    if (Number.isFinite(seq) && seq > maxSeq) maxSeq = seq
    const rect = node.getBoundingClientRect()
    if (rect.height <= 0.5 || rect.bottom <= box.top + 0.5 || rect.top >= box.bottom - 0.5) continue
    if (visibleNewest === null || seq > visibleNewest) visibleNewest = seq
    if ((node.textContent || '').includes('未读新消息标记 long')) visibleMarker += 1
  }
  return {
    gap: Math.round((timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop) * 100) / 100,
    scrollTop: Math.round(timeline.scrollTop * 100) / 100,
    rows: rows.querySelectorAll('.row[data-seq]').length,
    maxSeq,
    visibleNewest,
    visibleMarker,
    pillHidden: Boolean(pill && pill.hidden),
    pillCount: count ? String(count.textContent || '') : '',
    pillLabel: label ? String(label.textContent || '') : '',
    pillVisible: Boolean(pill && !pill.hidden && pr.width > 0 && pr.height > 0),
    pillRect: { left: pr.left, right: pr.right, top: pr.top, bottom: pr.bottom, width: pr.width, height: pr.height },
    composerTop: cr ? cr.top : null,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    active: document.activeElement ? document.activeElement.id || document.activeElement.tagName : '',
    partial: Boolean(document.querySelector('.row-partial, .row-partial-frozen, .row-thinking')),
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    lang: document.documentElement.lang,
  }
})()`

function frame(id: number, delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({ id: `chatcmpl-${id}`, object: "chat.completion.chunk", created: 1_700_000_000, model: "fake-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
}

function writePlan(response: ServerResponse, plan: Plan, id: number, timers: Set<ReturnType<typeof setTimeout>>): void {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  response.flushHeaders?.()
  const steps: Array<{ kind: "thinking" | "text"; text: string }> = [
    ...plan.reasoning.map((text) => ({ kind: "thinking" as const, text })),
    ...plan.content.map((text) => ({ kind: "text" as const, text })),
  ]
  let index = 0
  const next = (): void => {
    if (response.destroyed || response.writableEnded) return
    if (index >= steps.length) {
      response.write(frame(id, {}, "stop"))
      response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`)
      response.write("data: [DONE]\n\n")
      response.end()
      return
    }
    const step = steps[index]!
    const delta = index === 0 ? { role: "assistant" } : {}
    if (step.kind === "thinking") Object.assign(delta, { reasoning_content: step.text })
    else Object.assign(delta, { content: step.text })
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
    request.resume()
    request.on("end", () => {
      requests += 1
      const plan = queue.shift()
      if (!plan) {
        response.writeHead(500, { "content-type": "application/json" })
        response.end(JSON.stringify({ error: { message: "unread pill plan queue drained" } }))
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
  const root = await tempDir(scratch, "ctrl-unread-pill-root-")
  const workspace = await tempDir(scratch, "ctrl-unread-pill-work-")
  const llm = await startPlanLlm()
  const running = await startServer({
    root,
    workspace,
    port: 0,
    host: "127.0.0.1",
    agent: "unreadpill",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model" },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  const session = openSession("main", { home: running.ctx.agentHome })
  for (let index = 1; index <= 70; index += 1) {
    session.append(makeUserMessage(`历史问题 ${index}`, undefined, "history"))
    session.append(makeAssistantMessage({ text: `历史回答 ${index}：${"历史阅读内容 ".repeat(4)}` }))
  }
  for (let index = 1; index <= 57; index += 1) {
    if (index % 2 === 1) session.append(makeUserMessage(`未读新消息标记 long ${index}`, undefined, "history"))
    else session.append(makeAssistantMessage({ text: `未读新消息标记 long ${index}：${"未读正文内容 ".repeat(5)}` }))
  }
  session.close()
  __resetAgentSessionCacheForTests()
  const profile = await tempDir(scratch, "ctrl-unread-pill-profile-")
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools = await connect(await waitForSocket(port))
  return {
    running,
    devtools,
    llm,
    scratch,
    close: async () => {
      devtools.close()
      await closeChrome(chrome)
      await llm.close()
      await running.close()
      for (const dir of scratch.splice(0)) await rmTree(dir)
    },
  }
}

async function useLanguage(baseUrl: string, locale: "zh-CN" | "en-US"): Promise<void> {
  const response = await fetch(`${baseUrl}/api/v1/settings`, {
    method: "POST",
    headers: { "content-type": "application/json", "accept-language": locale },
    body: JSON.stringify({ values: { language: locale } }),
    signal: AbortSignal.timeout(5_000),
  })
  assert.equal(response.ok, true, `server language set to ${locale}`)
}

async function openConfigured(devtools: Devtools, running: RunningServer, config: Case): Promise<PageContext> {
  await useLanguage(running.url, config.locale)
  const page = await openPage(devtools, running.url, { ...config.viewport, dpr: config.dpr }, config.scheme)
  await page.evaluate(`(() => { localStorage.setItem('ctrl-locale', ${JSON.stringify(config.locale)}); return true })()`)
  await devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(
    `Boolean(document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting') && document.documentElement.lang === ${JSON.stringify(config.locale)} && document.querySelectorAll('#rows .row[data-seq]').length >= 80)`,
    25_000,
  )
  await sleep(520)
  return page
}

async function seedPosition(running: RunningServer, anchorSeq: number, seenThroughSeq: number): Promise<void> {
  const tab = `seed-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const origin = { deviceId: "e2e-unread-pill-seed", tabId: tab }
  const ownerId = `e2e-unread-pill-seed:${tab}`
  const claimed = await postAction(running, {
    action: "claim",
    ownerId,
    anchor: { seq: anchorSeq, offsetRatio: 0.35 },
    atBottom: false,
    scrollRatio: null,
    seenThroughSeq,
    origin,
  })
  await postAction(running, { action: "release", ownerId, ownerEpoch: claimed.ownerEpoch })
}

async function stateOf(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(STATE)
}

async function waitState(page: PageContext, predicate: (state: Record<string, any>) => boolean, timeoutMs = 6_000, label = "state"): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs
  let last: Record<string, any> = {}
  while (Date.now() < deadline) {
    last = await stateOf(page)
    if (predicate(last)) return last
    await sleep(60)
  }
  throw new Error(`${label} never matched: ${JSON.stringify(last)}`)
}

async function scrollToBottom(page: PageContext, config: Case): Promise<Record<string, any>> {
  for (let step = 0; step < 40; step += 1) {
    const current = await stateOf(page)
    if (Number(current.gap) <= 1) return current
    if (config.viewport.mobile) await touchDrag(page, 0.82, 0.18)
    else await wheelBy(page, 1400, 1)
    await sleep(80)
  }
  return await stateOf(page)
}

async function scrollUpHistory(page: PageContext, config: Case): Promise<void> {
  if (config.viewport.mobile) {
    for (let step = 0; step < 2; step += 1) {
      await touchDrag(page, 0.18, 0.82)
      await sleep(100)
    }
  } else {
    await wheelBy(page, -560, 4)
  }
  await sleep(110)
}

async function tap(page: PageContext, selector: string, mobile: boolean): Promise<void> {
  const point = await page.evaluate<{ x: number; y: number }>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    const rect = node.getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
  })()`)
  if (mobile) {
    await page.devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: point.x, y: point.y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] }, page.sessionId)
    await sleep(35)
    await page.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  } else {
    await page.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", buttons: 1, clickCount: 1 }, page.sessionId)
    await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", buttons: 0, clickCount: 1 }, page.sessionId)
  }
  await sleep(90)
}

async function sendFromUi(page: PageContext, config: Case, text: string): Promise<void> {
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    input.focus()
    input.value = ${JSON.stringify(text)}
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await sleep(90)
  await tap(page, "#send", config.viewport.mobile)
}

async function shot(page: PageContext, name: string): Promise<void> {
  await mkdir(SHOT_DIR, { recursive: true })
  await page.screenshot(path.join(SHOT_DIR, name))
}

function localizedCount(count: number, locale: "zh-CN" | "en-US"): string {
  return locale === "zh-CN" ? `${count} 条新消息 · ` : `${count} new messages · `
}

function jumpLabel(locale: "zh-CN" | "en-US"): string {
  return locale === "zh-CN" ? "回到最新 ↓" : "Jump to latest ↓"
}

async function verifyFocusedClear(fixture: Fixture, page: PageContext, config: Case, latestStart: number): Promise<Record<string, any>> {
  const opened = await waitState(page, (state) => state.pillHidden === false && state.pillCount === localizedCount(57, config.locale), 6_000, `${config.label} restored unread`)
  assert.equal(opened.lang, config.locale)
  assert.ok(Number(opened.gap) > 200, `${config.label}: restored away from bottom gap=${opened.gap}`)
  assert.ok(Number(opened.visibleNewest) <= 140, `${config.label}: visible newest ${opened.visibleNewest} stays before unread rows`)
  assert.equal(opened.visibleMarker, 0, `${config.label}: restored viewport shows no unread marker rows`)
  assert.equal(opened.pillLabel, jumpLabel(config.locale))
  assert.equal(opened.overflow, 0, `${config.label}: no horizontal overflow with restored pill`)
  await page.evaluate(`document.getElementById('input').focus(); true`)
  await sleep(80)
  assert.equal((await stateOf(page)).active, "input", `${config.label}: composer keeps focus like a mobile send`)
  await shot(page, `${config.label}-1-unread-57.png`)
  const bottom = await scrollToBottom(page, config)
  assert.ok(Number(bottom.gap) <= 1, `${config.label}: drag reached latest gap=${bottom.gap}`)
  assert.equal(bottom.pillHidden, true, `${config.label}: pill hidden exactly at latest`)
  assert.equal(bottom.pillCount, "", `${config.label}: no count at latest`)
  assert.equal(bottom.active, "input", `${config.label}: focused composer survived the drag to latest`)
  await scrollUpHistory(page, config)
  const up = await waitState(page, (state) => Number(state.gap) > 120, 4_000, `${config.label} scrolled up`)
  assert.equal(up.pillHidden, false, `${config.label}: jump pill appears when leaving latest`)
  assert.equal(up.pillLabel, jumpLabel(config.locale))
  assert.equal(up.pillCount, "", `${config.label}: no stale 57 count after reaching latest with focused composer`)
  assert.equal(up.overflow, 0)
  await waitPosition(fixture.running, (position) => Number(position.seenThroughSeq) >= latestStart && position.atBottom === false && Boolean(position.anchor), 8_000)
  await page.evaluate(`(() => { window.dispatchEvent(new Event('popstate')); return true })()`)
  await sleep(260)
  await hidePage(page)
  await sleep(180)
  await showPage(page)
  await sleep(620)
  const returned = await stateOf(page)
  assert.equal(returned.pillCount, "", `${config.label}: stale remote resync and hidden return keep the cleared pill empty`)
  assert.ok(Number(returned.gap) > 120, `${config.label}: hidden return stays on the history anchor gap=${returned.gap}`)
  await tap(page, "#jump-pill", config.viewport.mobile)
  const clicked = await waitState(page, (state) => Number(state.gap) <= 1 && state.pillHidden === true, 6_000, `${config.label} pill click`)
  assert.equal(clicked.pillCount, "", `${config.label}: clicked pill clears count`)
  await waitPosition(fixture.running, (position) => position.atBottom === true && Number(position.seenThroughSeq) >= latestStart, 8_000)
  await sleep(520)
  await scrollUpHistory(page, config)
  const upAgain = await waitState(page, (state) => Number(state.gap) > 120, 4_000, `${config.label} up again`)
  assert.equal(upAgain.pillHidden, false)
  assert.equal(upAgain.pillCount, "", `${config.label}: scrolling up after jump never resurrects old messages`)
  await waitPosition(fixture.running, (position) => position.atBottom === false && Number(position.seenThroughSeq) >= latestStart, 8_000)
  return upAgain
}

async function verifyLiveAndHandBottom(fixture: Fixture, page: PageContext, config: Case): Promise<number> {
  const liveLabel = `live-${config.label}`
  const appended = appendUnread(fixture.running, liveLabel, 1)
  await page.waitFor(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).some((row) => Number(row.dataset.seq) >= ${appended})`, 10_000)
  const two = await waitState(page, (state) => state.pillCount === localizedCount(2, config.locale), 4_000, `${config.label} two live messages`)
  assert.equal(two.pillHidden, false)
  assert.equal(two.pillVisible, true)
  assert.ok(Number(two.pillRect.left) >= 0 && Number(two.pillRect.right) <= Number(two.innerWidth) + 1, `${config.label}: pill stays inside the viewport`)
  assert.ok(two.composerTop === null || Number(two.pillRect.bottom) <= Number(two.composerTop) + 1, `${config.label}: pill does not cover the composer`)
  assert.equal(two.overflow, 0, `${config.label}: no overflow with live pill`)
  await sleep(650)
  assert.equal((await stateOf(page)).pillCount, localizedCount(2, config.locale), `${config.label}: polling keeps the same two-message count`)
  await shot(page, `${config.label}-2-live-2.png`)
  const handBottom = await scrollToBottom(page, config)
  assert.ok(Number(handBottom.gap) <= 1)
  assert.equal(handBottom.pillHidden, true)
  assert.equal(handBottom.pillCount, "")
  await waitPosition(fixture.running, (position) => position.atBottom === true && Number(position.seenThroughSeq) >= appended, 8_000)
  await sleep(420)
  await scrollUpHistory(page, config)
  const upAfterHand = await waitState(page, (state) => Number(state.gap) > 120, 4_000, `${config.label} up after hand bottom`)
  assert.equal(upAfterHand.pillCount, "", `${config.label}: hand scrolling to bottom clears old live messages`)
  await waitPosition(fixture.running, (position) => position.atBottom === false && Number(position.seenThroughSeq) >= appended, 8_000)
  return appended
}

async function verifyStreamingReload(fixture: Fixture, page: PageContext, config: Case, from: number): Promise<void> {
  const sendText = `流式发送-${config.label}`
  const replyMarker = `流式回复完成-${config.label}`
  fixture.llm.push({ reasoning: ["思考中，先确认当前历史位置。", "继续检查未读计数。", "等待回复完成并保持底部跟随。"], content: ["流式回复第一段，", replyMarker], delayMs: 150 })
  await sendFromUi(page, config, sendText)
  await page.waitFor(`Boolean(document.querySelector('.row-thinking, .row-partial, .row-partial-frozen'))`, 12_000)
  const streaming = await waitState(page, (state) => state.pillCount === localizedCount(1, config.locale), 5_000, `${config.label} streaming unread one`)
  assert.equal(streaming.pillHidden, false)
  assert.equal(streaming.partial, true)
  assert.equal(streaming.overflow, 0)
  await page.waitFor(`Boolean(document.querySelector('.row-thinking'))`, 6_000)
  await tap(page, "#jump-pill", config.viewport.mobile)
  const streamingBottom = await waitState(page, (state) => Number(state.gap) <= 1 && state.pillHidden === true, 6_000, `${config.label} streaming jump`)
  assert.equal(streamingBottom.pillCount, "")
  await page.waitFor(`document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('#rows .row-agent:not(.row-partial)')).some((row) => (row.textContent || '').includes(${JSON.stringify(replyMarker)}))`, 25_000)
  await sleep(720)
  const settledBottom = await stateOf(page)
  assert.ok(Number(settledBottom.gap) <= 1, `${config.label}: settled streaming stays at bottom gap=${settledBottom.gap}`)
  assert.equal(settledBottom.pillHidden, true, `${config.label}: streaming at bottom never shows the pill`)
  await waitPosition(fixture.running, (position) => position.atBottom === true && Number(position.seenThroughSeq) >= Number(settledBottom.maxSeq), 10_000)
  await scrollUpHistory(page, config)
  const upAfterStream = await waitState(page, (state) => Number(state.gap) > 120, 4_000, `${config.label} up after stream`)
  assert.equal(upAfterStream.pillCount, "", `${config.label}: settled streaming leaves no stale count`)
  await waitPosition(fixture.running, (position) => position.atBottom === false && Number(position.seenThroughSeq) >= Number(settledBottom.maxSeq), 8_000)
  await sleep(420)
  await fixture.devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(`Boolean(document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting') && document.documentElement.lang === ${JSON.stringify(config.locale)} && document.querySelectorAll('#rows .row[data-seq]').length >= 80)`, 25_000)
  await sleep(720)
  const reloaded = await stateOf(page)
  assert.equal(reloaded.pillCount, "", `${config.label}: reload keeps the cleared pill without old counts`)
  assert.equal(reloaded.pillHidden, false, `${config.label}: reload at history keeps the jump pill`)
  assert.ok(Number(reloaded.gap) > 120, `${config.label}: reload restores the history anchor gap=${reloaded.gap}`)
  assert.equal(reloaded.overflow, 0)
  assert.ok(reloaded.pillVisible)
  await shot(page, `${config.label}-3-reloaded.png`)
  assert.deepEqual(consoleErrors(fixture.devtools.events, from), [], `${config.label}: console clean`)
}

async function runCase(fixture: Fixture, config: Case): Promise<void> {
  const from = fixture.devtools.events.length
  const latestStart = Number((await getPosition(fixture.running)).latestSeq)
  await seedPosition(fixture.running, 132, latestStart - 57)
  const page = await openConfigured(fixture.devtools, fixture.running, config)
  try {
    await verifyFocusedClear(fixture, page, config, latestStart)
    await verifyLiveAndHandBottom(fixture, page, config)
    await verifyStreamingReload(fixture, page, config, from)
  } finally {
    await page.close()
    await sleep(200)
  }
}

test("unread jump pill clears at latest and stays accurate across focus, live streams, resync and reload", { timeout: 360_000 }, async () => {
  for (const config of CASES) {
    const fixture = await startFixture()
    try {
      await runCase(fixture, config)
    } finally {
      await fixture.close()
    }
  }
})

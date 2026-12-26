import assert from "node:assert/strict"
import { mkdir, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { openSession } from "../../src/engine/durable.ts"
import { makeAssistantMessage, makeFocusNotice, makeToolCall, makeToolResult, makeUserMessage } from "../../src/engine/log.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { __resetAgentSessionCacheForTests } from "../../src/server/agent-routes.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "./scratch.ts"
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
} from "./cdp-page.ts"

export interface Config {
  label: string
  viewport: Viewport
  scheme: "light" | "dark"
  dpr: number
}

export interface Browser {
  devtools: Devtools
  close: () => Promise<void>
}

export interface Fixture {
  running: RunningServer
  devtools: Devtools
  scratch: string[]
  close: () => Promise<void>
}

export const DESKTOP_LIGHT: Config = { label: "desktop-light", viewport: { width: 1280, height: 900, mobile: false }, scheme: "light", dpr: 1 }
export const DESKTOP_DARK: Config = { label: "desktop-dark", viewport: { width: 1280, height: 900, mobile: false }, scheme: "dark", dpr: 1 }
export const MOBILE_LIGHT: Config = { label: "mobile-light", viewport: { width: 390, height: 844, mobile: true }, scheme: "light", dpr: 3 }
export const MOBILE_DARK: Config = { label: "mobile-dark", viewport: { width: 390, height: 844, mobile: true }, scheme: "dark", dpr: 3 }
export const SHOT_DIR = "/tmp/scroll-owner-shots"

export function visibleScript(marker: string): string {
  return `(() => {
  const timeline = document.getElementById('timeline')
  const rows = document.getElementById('rows')
  if (!timeline || !rows) return null
  const box = timeline.getBoundingClientRect()
  const nodes = Array.from(rows.querySelectorAll('.row[data-seq]'))
  let anchor = null
  let maxSeq = 0
  let visibleNew = 0
  const visibleNewSeq = []
  let newRect = null
  let anchorRect = null
  for (const node of nodes) {
    if (node.classList.contains('row-pending') || node.classList.contains('row-optimistic') || node.classList.contains('row-partial')) continue
    const seq = Number(node.dataset.seq)
    if (seq > maxSeq) maxSeq = seq
    const rect = node.getBoundingClientRect()
    if (rect.height <= 0.5 || rect.bottom <= box.top + 0.5 || rect.top >= box.bottom - 0.5) continue
    if (!anchor) { anchor = { seq, offsetRatio: Math.max(0, Math.min(1, (box.top - rect.top) / rect.height)) }; anchorRect = { top: rect.top, height: rect.height } }
    if (rect.top < box.bottom - 4 && (node.textContent || '').includes(${JSON.stringify(marker)})) { visibleNew += 1; visibleNewSeq.push(seq); newRect = { top: rect.top, height: rect.height } }
  }
  const pill = document.getElementById('jump-pill')
  const count = document.getElementById('jump-pill-count')
  return {
    anchor,
    maxSeq,
    visibleNew,
    visibleNewSeq,
    newRect,
    anchorRect,
    boxTop: box.top,
    boxBottom: box.bottom,
    clientHeight: timeline.clientHeight,
    scrollHeight: timeline.scrollHeight,
    scrollTop: Math.round(timeline.scrollTop * 100) / 100,
    gap: Math.round((timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop) * 100) / 100,
    rows: nodes.length,
    booting: timeline.classList.contains('is-booting'),
    jumpPillHidden: Boolean(pill && pill.hidden),
    jumpPillCount: count ? String(count.textContent || '') : '',
  }
})()`
}

export function idleLlm(): LlmClient {
  return {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      return { text: "(nothing to do)", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, finishReason: "stop" }
    },
  }
}

export async function tempDir(scratch: string[], prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

export async function bootBrowser(scratch: string[], label: string): Promise<Browser> {
  const profile = await tempDir(scratch, `ctrl-unread-${label}-profile-`)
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

export async function startFixture(): Promise<Fixture> {
  const scratch: string[] = []
  const root = await tempDir(scratch, "ctrl-unread-root-")
  const workspace = await tempDir(scratch, "ctrl-unread-work-")
  const running = await startServer({ root, workspace, port: 0, host: "127.0.0.1", agent: "unreadpos", model: "fake-model", dream: false, closeTimeoutMs: 2_000, createLlm: () => idleLlm() })
  const session = openSession("main", { home: running.ctx.agentHome })
  for (let index = 1; index <= 70; index += 1) {
    session.append(makeUserMessage(`历史问题 ${index}`, undefined, "history"))
    session.append(makeAssistantMessage({ text: `历史回答 ${index}：${"已读位置内容 ".repeat(4)}` }))
  }
  session.close()
  const browser = await bootBrowser(scratch, "main")
  return {
    running,
    devtools: browser.devtools,
    scratch,
    close: async () => {
      await browser.close()
      await running.close()
      for (const dir of scratch.splice(0)) await rmTree(dir)
    },
  }
}

export async function getPosition(running: RunningServer): Promise<Record<string, any>> {
  const response = await fetch(`${running.url}/api/v1/agent/reading-position`, { signal: AbortSignal.timeout(5_000) })
  assert.equal(response.status, 200)
  return (await response.json()) as Record<string, any>
}

export async function postAction(running: RunningServer, body: Record<string, unknown>): Promise<Record<string, any>> {
  const response = await fetch(`${running.url}/api/v1/agent/reading-position`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  })
  const text = await response.text()
  assert.equal(response.status, 200, text)
  return JSON.parse(text) as Record<string, any>
}

export async function resetPosition(running: RunningServer): Promise<Record<string, any>> {
  const tab = `reset-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const ownerId = `e2e-unread-reset:${tab}`
  const origin = { deviceId: "e2e-unread-reset", tabId: tab }
  const claimed = await postAction(running, { action: "claim", ownerId, anchor: null, atBottom: true, scrollRatio: null, origin })
  return await postAction(running, { action: "release", ownerId, ownerEpoch: claimed.ownerEpoch })
}

export async function releaseIfOwner(running: RunningServer, position: Record<string, any>): Promise<void> {
  if (!position.ownerId || position.ownerActive !== true) return
  const response = await fetch(`${running.url}/api/v1/agent/reading-position`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "release", ownerId: position.ownerId, ownerEpoch: position.ownerEpoch }),
    signal: AbortSignal.timeout(5_000),
  })
  if (response.status === 409) return
  assert.equal(response.status, 200, await response.text())
}

export async function waitPosition(running: RunningServer, predicate: (position: Record<string, any>) => boolean, timeoutMs = 8_000): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs
  let last: Record<string, any> = {}
  while (Date.now() < deadline) {
    last = await getPosition(running)
    if (predicate(last)) return last
    await sleep(80)
  }
  throw new Error(`reading position never matched: ${JSON.stringify(last)}`)
}

export async function openTimeline(devtools: Devtools, running: RunningServer, config: Config, minRows = 80): Promise<PageContext> {
  const page = await openPage(devtools, running.url, { ...config.viewport, dpr: config.dpr }, config.scheme)
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= ${minRows}`, 25_000)
  await sleep(320)
  return page
}

export async function sendEndKey(page: PageContext): Promise<void> {
  await page.devtools.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "End",
    code: "End",
    windowsVirtualKeyCode: 35,
  }, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "End",
    code: "End",
    windowsVirtualKeyCode: 35,
  }, page.sessionId)
}

export async function visibleOf(page: PageContext, marker = "未读新消息标记"): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(visibleScript(marker))
}

export async function shot(page: PageContext, name: string): Promise<void> {
  await mkdir(SHOT_DIR, { recursive: true })
  await page.screenshot(path.join(SHOT_DIR, name))
}

export async function readAtBottomAndLeave(fixture: Fixture, config: Config, devtools: Devtools = fixture.devtools): Promise<{ saved: Record<string, any>; before: Record<string, any>; lastSeq: number }> {
  await resetPosition(fixture.running)
  const base = await getPosition(fixture.running)
  const page = await openTimeline(devtools, fixture.running, config)
  try {
    await sendEndKey(page)
    const saved = await waitPosition(fixture.running, (position) => position.revision > base.revision && position.atBottom === true, 6_000)
    const before = await visibleOf(page)
    assert.ok(before && before.anchor, `bottom visible anchor ${JSON.stringify(before)}`)
    assert.ok(Number(before.gap) <= 1, `initially at bottom gap=${before.gap}`)
    return { saved, before, lastSeq: Number(before.maxSeq) }
  } finally {
    await page.close()
    await sleep(250)
    await releaseIfOwner(fixture.running, await getPosition(fixture.running))
  }
}

export function injectUnread(running: RunningServer, count: number): number {
  const session = openSession("main", { home: running.ctx.agentHome })
  try {
    let last = 0
    for (let index = 1; index <= count; index += 1) {
      last = session.append(makeUserMessage(`未读新消息标记 用户 ${index}`, undefined, "history")).seq
      last = session.append(makeAssistantMessage({ text: `未读新消息标记 回答 ${index}：${"新内容 ".repeat(8)}` })).seq
    }
    return last
  } finally {
    session.close()
  }
}

export async function timelineRect(page: PageContext): Promise<{ x: number; y: number; top: number; height: number }> {
  const rect = await page.evaluate<{ left: number; top: number; width: number; height: number }>(`(() => {
    const box = document.getElementById('timeline').getBoundingClientRect()
    return { left: box.left, top: box.top, width: box.width, height: box.height }
  })()`)
  return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), top: rect.top, height: rect.height }
}

export async function wheelBy(page: PageContext, deltaY: number, times = 1): Promise<void> {
  const rect = await timelineRect(page)
  for (let index = 0; index < times; index += 1) {
    await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: rect.x, y: rect.y, deltaX: 0, deltaY, buttons: 0 }, page.sessionId)
    await sleep(50)
  }
}

export async function touchDrag(page: PageContext, fromFraction: number, toFraction: number, steps = 12): Promise<void> {
  const rect = await timelineRect(page)
  const startY = Math.round(rect.top + rect.height * fromFraction)
  const endY = Math.round(rect.top + rect.height * toFraction)
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: rect.x, y: startY, id: 1, radiusX: 4, radiusY: 4, force: 1 }] }, page.sessionId)
  for (let step = 1; step <= steps; step += 1) {
    const y = Math.round(startY + ((endY - startY) * step) / steps)
    await page.devtools.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: rect.x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] }, page.sessionId)
    await sleep(14)
  }
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
}

export async function scrollDownToBottom(page: PageContext, config: Config): Promise<void> {
  if (config.viewport.mobile) {
    for (let index = 0; index < 8; index += 1) {
      await touchDrag(page, 0.82, 0.18)
      await sleep(90)
    }
  } else {
    await wheelBy(page, 900, 12)
  }
  await sleep(150)
}

export async function scrollUpTrusted(page: PageContext, config: Config): Promise<void> {
  if (config.viewport.mobile) {
    for (let index = 0; index < 2; index += 1) {
      await touchDrag(page, 0.18, 0.82)
      await sleep(120)
    }
  } else {
    await wheelBy(page, -520, 4)
  }
  await sleep(120)
}

export async function originOf(page: PageContext): Promise<string> {
  return await page.evaluate<string>(`(() => {
    const device = localStorage.getItem('ctrl.deviceId.v1') || ''
    const tab = sessionStorage.getItem('ctrl.tabId.v1') || ''
    return device + ':' + tab
  })()`)
}

export async function hidePage(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
    return true
  })()`)
}

export async function showPage(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    delete document.hidden
    delete document.visibilityState
    document.dispatchEvent(new Event('visibilitychange'))
    return true
  })()`)
}

export async function installProbe(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    window.__unreadProbe = { puts: [], posts: [] }
    const original = window.fetch.bind(window)
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input && input.url ? input.url : String(input)
      const method = init && init.method ? String(init.method).toUpperCase() : 'GET'
      if (url.includes('/reading-position')) {
        try {
          if (method === 'PUT') window.__unreadProbe.puts.push(JSON.parse(init.body))
          if (method === 'POST') window.__unreadProbe.posts.push(JSON.parse(init.body))
        } catch {}
      }
      return original(input, init)
    }
    return true
  })()`)
}

export async function probeOf(page: PageContext): Promise<{ puts: any[]; posts: any[] }> {
  return await page.evaluate<{ puts: any[]; posts: any[] }>(`JSON.parse(JSON.stringify(window.__unreadProbe))`)
}

export function appendUnread(running: RunningServer, label: string, pairs: number): number {
  const session = openSession("main", { home: running.ctx.agentHome })
  try {
    let last = 0
    for (let index = 1; index <= pairs; index += 1) {
      last = session.append(makeUserMessage(`未读新消息标记 ${label} 用户 ${index}`, undefined, "history")).seq
      last = session.append(makeAssistantMessage({ text: `未读新消息标记 ${label} 回答 ${index}：${"新内容 ".repeat(8)}` })).seq
    }
    running.ctx.eventBus?.publish("events.append", { seq: last })
    return last
  } finally {
    session.close()
    __resetAgentSessionCacheForTests()
  }
}

export const PROGRESS_SHOT_DIR = "/tmp/unread-count-shots"

export async function progressShot(page: PageContext, name: string): Promise<void> {
  await mkdir(PROGRESS_SHOT_DIR, { recursive: true })
  await page.screenshot(path.join(PROGRESS_SHOT_DIR, name))
}

export async function rowMetricsOf(page: PageContext, seq: number): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(`(() => {
    const timeline = document.getElementById('timeline')
    const box = timeline.getBoundingClientRect()
    const row = document.querySelector('#rows .row[data-seq="${seq}"]')
    const rect = row ? row.getBoundingClientRect() : null
    return {
      boxTop: box.top, boxBottom: box.bottom, boxHeight: box.bottom - box.top,
      top: rect ? rect.top : null, bottom: rect ? rect.bottom : null, height: rect ? rect.height : null,
      scrollTop: timeline.scrollTop, scrollHeight: timeline.scrollHeight, clientHeight: timeline.clientHeight,
      gap: timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop,
    }
  })()`)
}

export async function bringRowReadableNearBottom(page: PageContext, seq: number): Promise<void> {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const metrics = await rowMetricsOf(page, seq)
    if (metrics.top === null || metrics.height === null) throw new Error(`row ${seq} missing`)
    const required = Math.min(metrics.height * 0.5, Math.max(48, metrics.boxHeight * 0.5))
    const targetTop = metrics.boxBottom - required - 10
    const delta = metrics.top - targetTop
    if (Math.abs(delta) <= 5) return
    const step = Math.max(-420, Math.min(420, delta))
    await wheelBy(page, Math.round(step))
    await sleep(85)
  }
}

export function appendProgressUnread(running: RunningServer): { lastSeq: number; specs: Array<{ seq: number; kind: string }> } {
  const session = openSession("main", { home: running.ctx.agentHome })
  try {
    const specs = [
      { kind: "user", text: "未读进度标记 1 用户短消息" },
      { kind: "assistant", text: "未读进度标记 2 简短回答" },
      { kind: "user", text: "未读进度标记 3 用户继续追问一个稍微长一点的问题" },
      { kind: "assistant", text: `未读进度标记 4 中段回答：${"这一段用于制造不同高度。".repeat(9)}` },
      { kind: "user", text: "未读进度标记 5 用户再问" },
      { kind: "assistant", text: "未读进度标记 6 短回答" },
      { kind: "user", text: "未读进度标记 7 用户追问" },
      { kind: "assistant", text: `未读进度标记 8 长回答：${"长内容段落用于撑高消息行。".repeat(24)}` },
      { kind: "user", text: "未读进度标记 9 用户消息" },
      { kind: "assistant", text: "未读进度标记 10 收尾短回答" },
      { kind: "user", text: "未读进度标记 11 最后追问" },
      { kind: "assistant", text: `未读进度标记 12 最后长回答：${"最后一条消息故意很高，便于在不到底时读满一半。".repeat(90)}` },
    ]
    let lastSeq = 0
    const out: Array<{ seq: number; kind: string }> = []
    for (const spec of specs) {
      const event = spec.kind === "user" ? session.append(makeUserMessage(spec.text, undefined, "history")) : session.append(makeAssistantMessage({ text: spec.text }))
      lastSeq = event.seq
      out.push({ seq: event.seq, kind: spec.kind })
    }
    running.ctx.eventBus?.publish("events.append", { seq: lastSeq })
    return { lastSeq, specs: out }
  } finally {
    session.close()
    __resetAgentSessionCacheForTests()
  }
}

export async function sendHomeKey(page: PageContext): Promise<void> {
  await page.devtools.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Home", code: "Home", windowsVirtualKeyCode: 36 }, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Home", code: "Home", windowsVirtualKeyCode: 36 }, page.sessionId)
}

export async function bringRowFraction(page: PageContext, seq: number, fraction: number): Promise<void> {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const metrics = await rowMetricsOf(page, seq)
    if (metrics.top === null || metrics.height === null) throw new Error(`row ${seq} missing`)
    const targetTop = metrics.boxBottom - metrics.height * fraction
    const delta = metrics.top - targetTop
    if (Math.abs(delta) <= 5) return
    await wheelBy(page, Math.round(Math.max(-420, Math.min(420, delta))))
    await sleep(85)
  }
}

export async function waitPillCount(page: PageContext, expected: number, timeoutMs = 3000): Promise<void> {
  await page.waitFor(`document.getElementById('jump-pill-count').textContent === '${expected} 条新消息 · '`, timeoutMs)
}

export async function waitSeqRow(page: PageContext, seq: number, timeoutMs = 12_000): Promise<void> {
  await page.waitFor(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).some((row) => row.dataset.seq === '${seq}')`, timeoutMs)
}

export async function visibleUnreadCount(page: PageContext, aboveSeq: number): Promise<number> {
  return await page.evaluate<number>(`(() => {
    const box = document.getElementById('timeline').getBoundingClientRect()
    return Array.from(document.querySelectorAll('#rows .row[data-seq]')).filter((row) => {
      const seq = Number(row.dataset.seq)
      if (seq <= ${aboveSeq}) return false
      const rect = row.getBoundingClientRect()
      return rect.height > 0.5 && rect.bottom > box.top + 0.5 && rect.top < box.bottom - 0.5
    }).length
  })()`)
}


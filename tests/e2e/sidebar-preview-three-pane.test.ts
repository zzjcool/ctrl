import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { CHROME_PATH } from "../../src/web/experience.ts"
import { createActorFocus, updateActorFocusState } from "../../src/memory/focus-actor-ledger.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"
import { clickAt, collapseRail, expandRail, pressKey, sampleOverlayFrames, waitRailState } from "../support/sidebar-overlay-page.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const FOCUS_ID = "foc-three-pane-e2e"
const FOCUS_TITLE = "三栏预览验证 focus"
const DESKTOP_VIEWPORT: Viewport = { width: 1280, height: 900, mobile: false }
const MOBILE_VIEWPORT: Viewport = { width: 390, height: 844, mobile: true }

interface Viewport {
  width: number
  height: number
  mobile: boolean
}

interface DevtoolsEvent {
  method: string
  params: Record<string, unknown>
  sessionId?: string
}

interface Devtools {
  send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>
  close: () => void
  events: DevtoolsEvent[]
}

interface PageContext {
  devtools: Devtools
  sessionId: string
  targetId: string
  evaluate: <T>(expression: string) => Promise<T>
  waitFor: (expression: string, timeoutMs?: number) => Promise<void>
  close: () => Promise<void>
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("no free devtools port"))))
    })
  })
}

async function waitForSocket(port: number): Promise<string> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1_000) })
      if (response.ok) {
        const body = (await response.json()) as { webSocketDebuggerUrl?: string }
        if (typeof body.webSocketDebuggerUrl === "string" && body.webSocketDebuggerUrl !== "") return body.webSocketDebuggerUrl
      }
    } catch {}
    await sleep(150)
  }
  throw new Error("headless chrome devtools did not answer")
}

function connect(socketUrl: string): Promise<Devtools> {
  return new Promise((resolve, reject) => {
    const events: DevtoolsEvent[] = []
    let nextId = 0
    const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>()
    const socket = new WebSocket(socketUrl)
    socket.addEventListener("error", () => reject(new Error("devtools socket failed")), { once: true })
    socket.addEventListener("message", (event: MessageEvent) => {
      const raw = typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer).toString("utf8")
      const message = JSON.parse(raw) as {
        id?: number
        method?: string
        params?: Record<string, unknown>
        sessionId?: string
        result?: Record<string, unknown>
        error?: { message?: string }
      }
      if (message.id === undefined) {
        if (message.method !== undefined) events.push({ method: message.method, params: message.params ?? {}, sessionId: message.sessionId })
        return
      }
      const entry = pending.get(message.id)
      if (entry === undefined) return
      pending.delete(message.id)
      if (message.error !== undefined) entry.reject(new Error(String(message.error.message ?? "devtools rejected")))
      else entry.resolve(message.result ?? {})
    })
    socket.addEventListener("open", () => {
      const send = async (
        method: string,
        params: Record<string, unknown> = {},
        sessionId?: string,
      ): Promise<Record<string, unknown>> => {
        const id = (nextId += 1)
        return await new Promise((resolveCommand, rejectCommand) => {
          pending.set(id, { resolve: resolveCommand, reject: rejectCommand })
          socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }))
          setTimeout(() => {
            if (!pending.has(id)) return
            pending.delete(id)
            rejectCommand(new Error(`devtools ${method} timed out`))
          }, 20_000).unref()
        })
      }
      resolve({ send, events, close: () => socket.close() })
    })
  })
}

function consoleErrors(events: DevtoolsEvent[], from: number): string[] {
  const errors: string[] = []
  for (const event of events.slice(from)) {
    if (event.method === "Runtime.exceptionThrown") errors.push(`exception: ${JSON.stringify(event.params.exceptionDetails)}`)
    if (event.method === "Runtime.consoleAPICalled" && event.params.type === "error") errors.push(`console: ${JSON.stringify(event.params.args)}`)
    if (event.method === "Log.entryAdded") {
      const entry = event.params.entry as { level?: string; text?: string } | undefined
      if (entry?.level === "error") errors.push(`log: ${entry.text}`)
    }
  }
  return errors
}

async function openPage(devtools: Devtools, url: string, viewport: Viewport, clearStorage: boolean): Promise<PageContext> {
  const created = await devtools.send("Target.createTarget", { url: "about:blank" })
  const targetId = String(created.targetId ?? "")
  const attached = await devtools.send("Target.attachToTarget", { targetId, flatten: true })
  const sessionId = String(attached.sessionId ?? "")
  await devtools.send("Runtime.enable", {}, sessionId)
  await devtools.send("Page.enable", {}, sessionId)
  await devtools.send("Log.enable", {}, sessionId)
  await devtools.send(
    "Emulation.setDeviceMetricsOverride",
    { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.mobile },
    sessionId,
  )
  if (viewport.mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId)
  const features = viewport.mobile
    ? [{ name: "hover", value: "none" }, { name: "pointer", value: "coarse" }]
    : [{ name: "hover", value: "hover" }, { name: "pointer", value: "fine" }]
  await devtools.send("Emulation.setEmulatedMedia", { media: "", features }, sessionId)
  const evaluate = async <T>(expression: string): Promise<T> => {
    const reply = await devtools.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)
    if (reply.exceptionDetails !== undefined) throw new Error(`page evaluation failed: ${expression} ${JSON.stringify(reply.exceptionDetails)}`)
    return (reply.result as { value?: T } | undefined)?.value as T
  }
  const waitFor = async (expression: string, timeoutMs = 15_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await evaluate<boolean>(`Boolean(${expression})`)) return
      await sleep(80)
    }
    throw new Error(`page never satisfied ${expression}`)
  }
  const ready = `Boolean(document.getElementById('preview-panel') && document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting'))`
  await devtools.send("Page.navigate", { url }, sessionId)
  await waitFor(ready)
  if (clearStorage) {
    await evaluate(`(() => { localStorage.clear(); window.__ctrlReloadMark = true; return true })()`)
    await devtools.send("Page.reload", {}, sessionId)
    await waitFor(`typeof window.__ctrlReloadMark === "undefined" && ${ready}`)
  }
  const context: PageContext = {
    devtools,
    sessionId,
    targetId,
    evaluate,
    waitFor,
    close: async () => {
      await devtools.send("Target.closeTarget", { targetId })
    },
  }
  return context
}

function reportPage(title: string, accent: string, lines: number): string {
  const sections = Array.from({ length: lines }, (_, index) => {
    const number = index + 1
    return `<section class="block" id="block-${number}"><h2>Section ${number}</h2><p>${title} line ${number} with enough text to scroll the preview body.</p></section>`
  }).join("\n")
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<style>
html, body { margin: 0; padding: 0; }
body { padding: 16px; font-family: sans-serif; color: #172033; }
h1 { color: ${accent}; }
.block { box-sizing: border-box; height: 88px; border-bottom: 1px solid #ccd4e0; padding: 8px 0; }
</style>
</head>
<body>
<h1>${title}</h1>
${sections}
</body>
</html>`
}

async function waitPreviewOpen(context: PageContext, name: string): Promise<void> {
  await context.waitFor(`(() => {
    const panel = document.getElementById('preview-panel')
    const frame = panel && panel.querySelector('iframe.html-frame')
    return Boolean(panel && !panel.hidden && panel.classList.contains('is-open') && getComputedStyle(panel).transform === 'none' && panel.querySelector('#preview-panel-name')?.textContent?.includes(${JSON.stringify(name)}) && frame && frame.getAttribute('data-html-measured') === 'true')
  })()`)
}

async function samplePreviewFrames(page: PageContext, action: "open" | "switch" | "close", fileName = ""): Promise<Array<Record<string, any>>> {
  return await page.evaluate<Array<Record<string, any>>>(`new Promise((resolve) => {
    const frames = []
    const panel = document.getElementById('preview-panel')
    const pageEl = document.getElementById('page')
    const work = document.getElementById('work')
    const body = document.getElementById('preview-panel-body')
    const start = performance.now()
    const take = () => {
      const pr = panel.getBoundingClientRect()
      const wr = work.getBoundingClientRect()
      const child = body.firstElementChild
      const cs = child ? getComputedStyle(child) : null
      frames.push({
        t: Math.round(performance.now() - start),
        hidden: panel.hidden,
        open: panel.classList.contains('is-open'),
        closing: panel.classList.contains('is-closing'),
        panelX: Math.round(pr.x * 10) / 10,
        panelW: Math.round(pr.width),
        panelOpacity: Number(getComputedStyle(panel).opacity),
        workW: Math.round(wr.width * 10) / 10,
        pageCols: getComputedStyle(pageEl).gridTemplateColumns,
        childClass: child ? String(child.className) : '',
        childOpacity: cs ? Number(cs.opacity) : 0,
        childTransform: cs ? cs.transform : 'none',
      })
    }
    take()
    const actionName = ${JSON.stringify(action)}
    const target = document.querySelector(${JSON.stringify('.preview-card[data-preview-path="' + fileName + '"]')})
    if (actionName === 'open' || actionName === 'switch') target.click()
    else document.getElementById('preview-back').click()
    const tick = () => {
      take()
      if (performance.now() - start < 700) requestAnimationFrame(tick)
      else resolve(frames)
    }
    requestAnimationFrame(tick)
  })`)
}

function distinctMid(values: number[], low: number, high: number): number[] {
  const seen = new Set<number>()
  for (const value of values) {
    if (value > low && value < high) seen.add(Math.round(value))
  }
  return [...seen]
}

function assertOpenMotion(frames: Array<Record<string, any>>): void {
  const live = frames.filter((frame) => !frame.hidden)
  assert.ok(live.length >= 6, `open keeps enough live frames, got ${live.length}`)
  const panelXMid = distinctMid(live.map((frame) => frame.panelX), 880, 1280)
  assert.ok(panelXMid.length >= 3, `open slides the panel through intermediate x positions, got ${panelXMid.join(",")}`)
  const panelOpacities = live.map((frame) => frame.panelOpacity)
  assert.ok(panelOpacities.some((value) => value > 0.05 && value < 0.95), "open fades the panel through a mid opacity")
  for (const frame of live) assert.equal(frame.panelW, 400, "open keeps the preview width fixed while sliding")
  const workMid = distinctMid(frames.map((frame) => frame.workW), 336, 440)
  assert.ok(workMid.length >= 3, `open interpolates the work column width, got ${workMid.join(",")}`)
  const last = frames[frames.length - 1]
  assert.equal(last.hidden, false)
  assert.equal(last.open, true)
  assert.equal(last.panelX, 880)
  assert.equal(last.panelW, 400)
  assert.equal(last.workW, 336)
}

function assertCloseMotion(frames: Array<Record<string, any>>): void {
  const live = frames.filter((frame) => !frame.hidden)
  assert.ok(live.length >= 5, `close keeps enough visible slide frames, got ${live.length}`)
  const panelXMid = distinctMid(live.map((frame) => frame.panelX), 880, 1280)
  assert.ok(panelXMid.length >= 2, `close slides the panel through intermediate x positions, got ${panelXMid.join(",")}`)
  const panelOpacities = live.map((frame) => frame.panelOpacity)
  assert.ok(panelOpacities.some((value) => value > 0.05 && value < 0.95), "close fades the panel through a mid opacity")
  for (const frame of live) {
    assert.equal(frame.panelW, 400, "close keeps the preview width fixed while sliding")
    assert.notEqual(frame.childClass, "", "close keeps the preview content mounted while the panel is visible")
  }
  const hidden = frames.filter((frame) => frame.hidden)
  const workMid = distinctMid(hidden.map((frame) => frame.workW), 336, 440)
  assert.ok(workMid.length >= 3, `close restores the work column width smoothly, got ${workMid.join(",")}`)
  const last = frames[frames.length - 1]
  assert.equal(last.hidden, true)
  assert.equal(last.open, false)
  assert.equal(last.closing, false)
  assert.equal(last.workW, 440)
  assert.equal(last.childClass, "")
}

function assertSwitchMotion(frames: Array<Record<string, any>>): void {
  const leavingIndex = frames.findIndex((frame) => frame.childClass.includes("is-leaving"))
  assert.ok(leavingIndex !== -1, "switch fades the old preview out with a leaving state")
  const leavingFrames = frames.filter((frame) => frame.childClass.includes("is-leaving"))
  assert.ok(leavingFrames.some((frame) => frame.childOpacity > 0.05 && frame.childOpacity < 0.95), "old content leaves through a mid opacity")
  const after = frames.slice(leavingIndex + 1)
  assert.ok(after.some((frame) => !frame.childClass.includes("is-leaving") && frame.childOpacity > 0.05 && frame.childOpacity < 0.95), "new content enters through a mid opacity")
  assert.ok(after.some((frame) => !frame.childClass.includes("is-leaving") && frame.childTransform !== "none"), "new content enters with a small translate")
  for (const frame of frames.slice(leavingIndex)) assert.notEqual(frame.childClass, "", "switch never leaves the preview body empty")
  const last = frames[frames.length - 1]
  assert.equal(last.childOpacity, 1)
  assert.equal(last.childTransform, "none")
}

async function rawFactsOf(context: PageContext): Promise<Record<string, any>> {
  return await context.evaluate<Record<string, any>>(`(() => {
    const box = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right) } }
    const rect = (id) => box(document.getElementById(id))
    const style = (id) => getComputedStyle(document.getElementById(id))
    const panel = document.getElementById('preview-panel')
    const body = document.getElementById('preview-panel-body')
    const detail = document.getElementById('focus-detail')
    const frame = panel.querySelector('iframe.html-frame')
    const expand = document.getElementById('rail-expand').getBoundingClientRect()
    const hit = document.elementFromPoint(expand.left - 4, expand.top + expand.height / 2)
    return {
      pageClass: document.getElementById('page').className,
      rootOpen: document.documentElement.getAttribute('data-rail-open'),
      rail: getComputedStyle(document.documentElement).getPropertyValue('--rail').trim(),
      storage: localStorage.getItem('ctrl-rail'),
      aside: rect('aside'),
      work: rect('work'),
      stage: box(document.querySelector('.stage')),
      panel: rect('preview-panel'),
      timeline: rect('timeline'),
      timelineWidth: rect('timeline').w,
      composer: rect('composer'),
      expand: { w: Math.round(expand.width), h: Math.round(expand.height) },
      expandHit: Boolean(hit && hit.closest('#rail-expand')),
      expandDisplay: style('rail-expand').display,
      collapseDisplay: style('rail-collapse').display,
      workDisplay: style('work').display,
      workHidden: document.getElementById('work').hidden,
      detailHidden: detail.hidden,
      detailDisplay: getComputedStyle(detail).display,
      detailTitle: document.getElementById('focus-detail-title').textContent,
      detailScrollTop: detail.scrollTop,
      detailScrollHeight: detail.scrollHeight,
      detailClientHeight: detail.clientHeight,
      detailOverflow: getComputedStyle(detail).overflowY,
      timelineDisplay: style('timeline').display,
      composerDisplay: style('composer').display,
      workPages: [...document.querySelectorAll('[data-work-page]')].filter((node) => !node.hidden).map((node) => node.dataset.workPage),
      workName: document.getElementById('work-name').textContent,
      panelHidden: panel.hidden,
      panelPosition: getComputedStyle(panel).position,
      panelDisplay: getComputedStyle(panel).display,
      panelWidth: Math.round(panel.getBoundingClientRect().width),
      panelName: document.getElementById('preview-panel-name').textContent,
      bodyScrollTop: body.scrollTop,
      bodyScrollHeight: body.scrollHeight,
      bodyClientHeight: body.clientHeight,
      bodyOverflow: getComputedStyle(body).overflowY,
      frameMeasured: Boolean(frame && frame.getAttribute('data-html-measured') === 'true'),
      frameHeight: frame ? Math.round(frame.getBoundingClientRect().height) : 0,
      rootScrollWidth: document.documentElement.scrollWidth,
      rootClientWidth: document.documentElement.clientWidth,
      asideVisibility: style('aside').visibility,
      asidePosition: getComputedStyle(document.getElementById('aside')).position,
      asideZ: getComputedStyle(document.getElementById('aside')).zIndex,
      asideShadow: getComputedStyle(document.getElementById('aside')).boxShadow,
      asideRadius: getComputedStyle(document.getElementById('aside')).borderRadius,
      asideColor: getComputedStyle(document.getElementById('aside')).backgroundColor,
      detailScrollWidth: detail.scrollWidth,
      detailClientWidth: detail.clientWidth,
      activeId: document.activeElement ? document.activeElement.id : '',
      activeTag: document.activeElement ? document.activeElement.tagName : '',
      activeInsideAside: Boolean(document.activeElement && document.getElementById('aside').contains(document.activeElement)),
      panelToggleDisplay: style('panel-toggle').display,
      focusLabel: document.querySelector('[data-work-open="focus"]').getAttribute('aria-label'),
      focusTitle: document.querySelector('[data-work-open="focus"]').getAttribute('title'),
      focusBadge: (() => { const unread = document.getElementById('focus-unread-pill'); const dot = document.getElementById('focus-dot'); const marks = document.querySelector('[data-work-open="focus"] .side-marks'); return { countNode: document.getElementById('focus-count') !== null, marksDisplay: getComputedStyle(marks).display, unreadHidden: unread.hidden, unreadDisplay: getComputedStyle(unread).display, unread: unread.textContent, dotHidden: dot.hidden } })(),
      memoryBadge: (() => { const row = document.querySelector('[data-work-open="memory"]'); return row ? { text: row.textContent.replace(/\s+/g, ' ').trim(), badgeCount: row.querySelectorAll('.side-count, .side-unread').length } : null })(),
      splitters: [...document.querySelectorAll('.splitter')].map((el) => ({ kind: el.getAttribute('data-splitter'), hidden: Boolean(el.hidden), now: el.getAttribute('aria-valuenow'), min: el.getAttribute('aria-valuemin'), max: el.getAttribute('aria-valuemax') })),
      paneVar: getComputedStyle(document.documentElement).getPropertyValue('--pane').trim(),
      paneStored: localStorage.getItem('ctrl-pane-w'),
      isSplitting: document.body.classList.contains('is-splitting'),
      workParent: document.getElementById('work').parentElement?.id || document.getElementById('work').parentElement?.className || '',
      bodyClass: document.body.className,
    }
  })()`)
}

async function railRowsOf(context: PageContext): Promise<Record<string, any>> {
  return await context.evaluate<Record<string, any>>(`(() => {
    const asideBox = document.getElementById('aside').getBoundingClientRect()
    const rows = [...document.querySelectorAll('.side-entry')].map((row) => {
      const box = row.getBoundingClientRect()
      const glyph = row.querySelector('.icon').getBoundingClientRect()
      const computed = getComputedStyle(row)
      const before = getComputedStyle(row, '::before')
      const after = getComputedStyle(row, '::after')
      return {
        id: row.dataset.workOpen,
        aria: row.getAttribute('aria-current'),
        x: box.x,
        w: box.width,
        center: box.x + box.width / 2,
        iconCenter: glyph.x + glyph.width / 2,
        padding: computed.padding,
        justify: computed.justifyContent,
        background: computed.backgroundColor,
        borderLeft: computed.borderLeftWidth,
        beforeContent: before.content,
        beforeWidth: before.width,
        beforeBackground: before.backgroundColor,
        afterContent: after.content,
        afterWidth: after.width,
      }
    })
    return { asideCenter: asideBox.x + asideBox.width / 2, rows }
  })()`)
}

async function factsOf(context: PageContext): Promise<Record<string, any>> {
  const facts = await rawFactsOf(context)
  const rail = await railRowsOf(context)
  return { ...facts, ...rail }
}

function assertNoSelectedBar(facts: Record<string, any>, where: string): void {
  assert.equal(facts.rows.length, 8, `${where} keeps eight navigation rows`)
  for (const row of facts.rows) {
    assert.equal(row.borderLeft, "0px", `${where}: ${row.id} paints no left border`)
    assert.equal(row.beforeContent, "none", `${where}: ${row.id} paints no left pseudo bar`)
    assert.equal(row.afterContent, "none", `${where}: ${row.id} paints no left pseudo bar`)
    assert.notEqual(row.beforeWidth, "2px", `${where}: ${row.id} keeps no selected bar width`)
    assert.equal(row.beforeBackground, "rgba(0, 0, 0, 0)", `${where}: ${row.id} keeps no selected bar paint`)
  }
}

function assertCollapsedRail(facts: Record<string, any>, where: string): void {
  assertNoSelectedBar(facts, where)
  for (const row of facts.rows) {
    assert.ok(Math.abs(row.iconCenter - facts.asideCenter) <= 1, `${where}: ${row.id} icon center ${row.iconCenter} is within 1px of rail center ${facts.asideCenter}`)
    assert.ok(Math.abs(row.center - facts.asideCenter) <= 1, `${where}: ${row.id} button center ${row.center} is within 1px of rail center ${facts.asideCenter}`)
    assert.equal(row.padding, "8px 0px", `${where}: ${row.id} drops sideways padding so centering owns the axis`)
    assert.equal(row.justify, "center", `${where}: ${row.id} centers its icon`)
  }
}

async function openFocusPreview(context: PageContext): Promise<void> {
  await context.evaluate(`(() => { document.querySelector('[data-work-open="focus"]').click(); return true })()`)
  await context.waitFor(`Boolean(document.querySelector('li.focus-item[data-id="${FOCUS_ID}"]'))`)
  await context.evaluate(`(() => { document.querySelector('li.focus-item[data-id="${FOCUS_ID}"]').click(); return true })()`)
  await context.waitFor(`Boolean(document.querySelector('#focus-detail:not([hidden])'))`)
  await context.waitFor(`document.querySelectorAll('.preview-card').length >= 2`)
  await context.evaluate(`(() => { document.querySelector('.preview-card[data-preview-path="three-pane.html"]').click(); return true })()`)
  await waitPreviewOpen(context, "three-pane.html")
}

async function reloadReady(page: PageContext): Promise<void> {
  await page.evaluate(`(() => { window.__ctrlReloadMark = true; return true })()`)
  await page.devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(`typeof window.__ctrlReloadMark === "undefined" && Boolean(document.querySelector('[data-work-open="focus"]')) && Boolean(document.getElementById('preview-panel') && document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting'))`)
}

async function resizeViewport(page: PageContext, width: number, height: number, mobile: boolean): Promise<Record<string, any>> {
  await page.devtools.send(
    "Emulation.setDeviceMetricsOverride",
    { width, height, deviceScaleFactor: 1, mobile },
    page.sessionId,
  )
  await page.waitFor(`Math.abs(window.innerWidth - ${width}) < 1`)
  await sleep(350)
  return await factsOf(page)
}

async function paneHandleCenter(page: PageContext): Promise<{ x: number; y: number }> {
  return await page.evaluate<{ x: number; y: number }>(`(() => {
    const handle = document.querySelector('.splitter[data-splitter="pane"]')
    const box = handle.getBoundingClientRect()
    return { x: box.left + box.width / 2, y: 320 }
  })()`)
}

async function dragPane(page: PageContext, toX: number): Promise<void> {
  const from = await paneHandleCenter(page)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1 }, page.sessionId)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: (from.x + toX) / 2, y: from.y, button: "left", buttons: 1 }, page.sessionId)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: toX, y: from.y, button: "left", buttons: 1 }, page.sessionId)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: toX, y: from.y, button: "left", buttons: 0, clickCount: 1 }, page.sessionId)
  await sleep(160)
}

async function resetPane(page: PageContext): Promise<void> {
  await page.evaluate(`(() => { document.querySelector('.splitter[data-splitter="pane"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true })()`)
  await page.waitFor(`Math.abs(document.getElementById('preview-panel').getBoundingClientRect().width - 400) < 0.4 && Math.abs(document.getElementById('work').getBoundingClientRect().width - 336) < 0.4`)
}

async function runSidebarScenario(devtools: Devtools, url: string, viewport: Viewport): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, url, viewport, true)
  try {
    const collapsed = await factsOf(page)
    assert.equal(collapsed.aside.w, 64, "a fresh desktop opens with the 64px icon rail")
    assert.equal(collapsed.rail, "64px")
    assert.equal(collapsed.rootOpen, "false")
    assert.equal(collapsed.storage, null, "no stored preference defaults to collapsed")
    assert.equal(collapsed.expandDisplay !== "none", true, "the expand chevron is visible on the collapsed rail")
    assert.equal(collapsed.collapseDisplay, "none")
    assert.equal(collapsed.expand.w >= 32 && collapsed.expand.h >= 32, true)
    assert.equal(collapsed.expandHit, true, "the expand button press pad reaches 44px around its 32px box")
    assert.equal(collapsed.focusTitle, null, "no native title bubble covers the icon")
    assert.equal(collapsed.focusLabel, "Focus", "collapsed icons keep an accessible label")
    assert.equal(collapsed.focusBadge.countNode, false, "the active-focus counter is gone")
    assert.notEqual(collapsed.focusBadge.marksDisplay, "none", "the marks cluster stays available in the icon rail")
    assert.deepEqual(collapsed.memoryBadge, { text: "记忆", badgeCount: 0 }, "the memory row carries no number in the icon rail")
    assert.equal(collapsed.rootScrollWidth <= collapsed.rootClientWidth, true, "collapsed rail causes no horizontal overflow")
    assertCollapsedRail(collapsed, "collapsed rail")

    await page.evaluate(`(() => { document.getElementById('rail-expand').click(); return true })()`)
    await page.waitFor(`Math.abs(document.getElementById('aside').getBoundingClientRect().width - 260) < 1`)
    const expanded = await factsOf(page)
    assert.equal(expanded.aside.w, 260)
    assert.equal(expanded.rootOpen, "true")
    assert.equal(expanded.storage, "open")
    assert.equal(expanded.collapseDisplay !== "none", true)
    assert.equal(expanded.expandDisplay, "none")
    assert.equal(expanded.rootScrollWidth <= expanded.rootClientWidth, true)
    assert.deepEqual(expanded.memoryBadge, { text: "记忆", badgeCount: 0 }, "the memory row carries no number when expanded")
    assertNoSelectedBar(expanded, "expanded rail")

    await reloadReady(page)
    const reloaded = await factsOf(page)
    assert.equal(reloaded.aside.w, 260, "expanding persists across reload")
    assert.equal(reloaded.storage, "open")
    assert.equal(reloaded.rootOpen, "true")

    await page.evaluate(`(() => { document.getElementById('rail-collapse').click(); return true })()`)
    await page.waitFor(`Math.abs(document.getElementById('aside').getBoundingClientRect().width - 64) < 1`)
    const recollapsed = await factsOf(page)
    assert.equal(recollapsed.aside.w, 64)
    assert.equal(recollapsed.storage, null, "collapsing returns to the default preference")
    assert.equal(recollapsed.rootOpen, "false")

    await reloadReady(page)
    const keptCollapsed = await factsOf(page)
    assert.equal(keptCollapsed.aside.w, 64, "collapsed persists across reload")
    assert.deepEqual(consoleErrors(devtools.events, from), [], "sidebar flow logs no console errors")
  } finally {
    await page.close()
  }
}

function assertThreePaneLayout(open: Record<string, any>): void {
  assert.match(open.pageClass, /has-work/, "the work page stays marked open")
  assert.match(open.pageClass, /has-preview/, "the preview is open at the same time")
  assert.equal(open.aside.w, 64)
  assert.equal(open.workDisplay, "flex")
  assert.equal(open.workHidden, false)
  assert.equal(open.work.w, 336, `the work track clamps to 336px at 1280, got ${open.work.w}`)
  assert.equal(open.work.x, open.aside.x + open.aside.w, "the work column sits next to the rail")
  assert.equal(open.panelPosition, "static", "the preview is a docked grid column, not an overlay")
  assert.equal(open.panel.w, 400, `the default preview width is 400px, got ${open.panel.w}`)
  assert.equal(open.panel.x, 880, `the preview sits at x=880 beside the 480px chat column, got ${open.panel.x}`)
  assert.equal(open.panel.x, open.stage.x + open.stage.w - open.panel.w, "the preview is the stage's second column")
  assert.equal(open.panel.right <= 1280, true)
  assert.equal(open.timelineDisplay !== "none", true, "the timeline stays visible beside the work column and preview")
  assert.equal(open.composerDisplay !== "none", true, "the composer stays visible beside the work column and preview")
  assert.equal(open.timelineWidth, 480, `the chat column keeps 480px between work and preview, got ${open.timelineWidth}`)
  assert.equal(open.composer.w, 480, `the composer spans the 480px chat column, got ${open.composer.w}`)
  const pane = open.splitters.find((entry: Record<string, any>) => entry.kind === "pane")
  assert.ok(pane !== undefined, "the pane splitter ships with the page")
  assert.equal(pane.hidden, false, "the preview splitter is visible while three columns coexist")
  assert.equal(pane.min, "360")
  assert.equal(pane.max, "560")
  assert.equal(pane.now, "400")
  assert.equal(open.detailHidden, false, "Focus detail DOM remains open")
  assert.equal(open.detailDisplay !== "none", true, "Focus detail remains visible")
  assert.equal(open.detailTitle.includes(FOCUS_TITLE), true)
  assert.equal(open.frameMeasured, true, "the preview iframe is measured and rendered")
  assert.equal(open.frameHeight > 100, true)
  assert.equal(open.rootScrollWidth <= open.rootClientWidth, true, "three columns cause no horizontal overflow")
  assert.equal(open.detailScrollHeight > open.detailClientHeight, true, "the Focus middle column has its own scroll range")
  assert.equal(open.bodyScrollHeight > open.bodyClientHeight, true, "the preview right column has its own scroll range")
  assert.equal(open.detailOverflow, "auto")
  assert.equal(open.bodyOverflow, "auto")
}

async function assertIndependentScrolling(page: PageContext): Promise<{ detailTop: number; bodyTop: number }> {
  const scrolled = await page.evaluate<{ detailTop: number; bodyTop: number }>(`(() => {
    const detail = document.getElementById('focus-detail')
    const body = document.getElementById('preview-panel-body')
    detail.scrollTop = 180
    body.scrollTop = 260
    return { detailTop: detail.scrollTop, bodyTop: body.scrollTop }
  })()`)
  assert.equal(scrolled.detailTop > 0, true, "the middle Focus column scrolls")
  assert.equal(scrolled.bodyTop > 0, true, "the right preview column scrolls independently")
  return scrolled
}

async function assertPreviewSwitch(page: PageContext, scrolled: { detailTop: number; bodyTop: number }): Promise<void> {
  const frames = await samplePreviewFrames(page, "switch", "three-pane-b.html")
  await waitPreviewOpen(page, "three-pane-b.html")
  assertSwitchMotion(frames)
  const switched = await factsOf(page)
  assert.equal(switched.panelName.includes("three-pane-b.html"), true, "switching preview swaps the right column content")
  assert.equal(switched.workHidden, false, "switching preview keeps the Focus middle column")
  assert.equal(switched.detailHidden, false)
  assert.equal(switched.detailScrollTop, scrolled.detailTop, "switching preview keeps the Focus scroll position")
  assert.equal(switched.rootScrollWidth <= switched.rootClientWidth, true)
}

async function assertExpandedRailWithPreview(page: PageContext, open: Record<string, any>): Promise<void> {
  await expandRail(page)
  const expanded = await factsOf(page)
  assert.equal(expanded.aside.w, 260)
  assert.equal(expanded.aside.x, 0)
  assert.equal(expanded.aside.y, 0)
  assert.equal(expanded.aside.h, 900)
  assert.equal(expanded.asidePosition, "fixed", "the open rail floats over work on a narrow desktop")
  assert.equal(expanded.asideZ, "45", "the floating rail sits above work and below menus")
  assert.notEqual(expanded.asideShadow, "none", "the floating rail carries the overlay shadow")
  assert.equal(expanded.work.x, 64, "work keeps its collapsed rail track")
  assert.equal(expanded.work.w, open.work.w, "the work track keeps its 336px width while the rail floats")
  assert.equal(expanded.timelineWidth, open.timelineWidth, "the chat column keeps 480px while the rail floats")
  assert.equal(expanded.composer.w, open.composer.w, "the composer keeps its 480px width while the rail floats")
  assert.equal(expanded.panel.w, open.panel.w, "the preview keeps its 400px width while the rail floats")
  assert.equal(expanded.panel.x, 880, "the preview stays anchored at x=880 while the rail floats")
  assert.equal(expanded.panel.x, expanded.stage.x + expanded.stage.w - expanded.panel.w, "the preview remains the stage's second column")
  assert.equal(expanded.rootScrollWidth <= expanded.rootClientWidth, true, "the floating rail causes no horizontal overflow")
  assert.equal(expanded.detailScrollWidth <= expanded.detailClientWidth, true, "the Focus column no longer overflows horizontally")
  assertNoSelectedBar(expanded, "expanded rail with preview")
  const selectedExpanded = expanded.rows.find((row: Record<string, any>) => row.aria === "page")
  assert.ok(selectedExpanded !== undefined, "the open Focus row stays current in the expanded rail")
  assert.notEqual(selectedExpanded.background, "rgba(0, 0, 0, 0)", "the expanded selected row shares the accent tint fill")
  const covered = await page.evaluate(`(() => { const hit = document.elementFromPoint(120, 320); return Boolean(hit && hit.closest && hit.closest('#aside')) })()`)
  assert.equal(covered, true, "the floating rail paints on top of the work column")
  await collapseRail(page)
}

async function assertOverlayMotionAndEscape(page: PageContext): Promise<void> {
  const frames = await sampleOverlayFrames(page, "open")
  const mid = distinctMid(frames.map((frame) => frame.asideW), 64, 260)
  assert.ok(mid.length >= 3, `the floating rail expands through intermediate widths, got ${mid.join(",")}`)
  for (const frame of frames) {
    assert.equal(frame.workW, 336, "the work track stays 336px on every open frame")
    assert.equal(frame.workX, 64, "the work track stays at x=64 on every open frame")
    assert.equal(frame.cols, "64px 336px 880px", "the page grid columns never move while the rail floats")
    assert.ok(frame.overflow <= 0, "opening the floating rail never causes horizontal overflow")
  }
  const last = frames[frames.length - 1]
  assert.equal(last.asideW, 260)
  assert.equal(last.asideX, 0)
  assert.equal(last.open, "true")
  await waitRailState(page, true)
  assert.equal(await page.evaluate(`document.activeElement && document.activeElement.id`), "rail-collapse", "expanding hands focus to the collapse control")
  await pressKey(page, "Tab", "Tab", 9)
  const afterTab = await page.evaluate<Record<string, any>>(`({ id: document.activeElement ? document.activeElement.id : '', inside: Boolean(document.activeElement && document.getElementById('aside').contains(document.activeElement)) })`)
  assert.equal(afterTab.inside, true, "Tab moves into the floating navigation surface")
  const scroll = await page.evaluate<Record<string, any>>(`(() => {
    const detail = document.getElementById('focus-detail')
    const before = document.getElementById('aside').getBoundingClientRect()
    detail.scrollTop = 60
    const after = document.getElementById('aside').getBoundingClientRect()
    return {
      aside: { x: Math.round(after.x), y: Math.round(after.y), w: Math.round(after.width), h: Math.round(after.height) },
      workW: Math.round(document.getElementById('work').getBoundingClientRect().width),
      scrolled: detail.scrollTop,
    }
  })()`)
  assert.deepEqual(scroll.aside, { x: 0, y: 0, w: 260, h: 900 }, "scrolling work leaves the floating rail pinned to the viewport edge")
  assert.equal(scroll.workW, 336)
  await pressKey(page, "Escape", "Escape", 27)
  await waitRailState(page, false)
  const escaped = await factsOf(page)
  assert.equal(escaped.rootOpen, "false")
  assert.equal(escaped.aside.w, 64)
  assert.equal(escaped.work.w, 336)
  assert.equal(escaped.panelHidden, false, "Escape closes the floating rail before the preview")
  assert.equal(escaped.panel.x, 880)
  assert.equal(escaped.activeId, "rail-expand", "Escape returns focus to the expand trigger")

}

async function assertOverlayClosePaths(page: PageContext): Promise<void> {
  await expandRail(page)
  await clickAt(page, 1000, 24)
  await waitRailState(page, false)
  const previewOutside = await factsOf(page)
  assert.equal(previewOutside.work.w, 336)
  assert.equal(previewOutside.panelHidden, false)
  assert.equal(previewOutside.activeId, "rail-expand", "clicking outside returns focus to the trigger when the target is not focusable")

  await expandRail(page)
  await clickAt(page, 1050, 320)
  await waitRailState(page, false)
  const iframeOutside = await factsOf(page)
  assert.equal(iframeOutside.work.w, 336, "clicking inside the preview iframe also closes the floating rail")
  assert.equal(iframeOutside.panelHidden, false)
  assert.equal(iframeOutside.rootScrollWidth <= iframeOutside.rootClientWidth, true)

  await expandRail(page)
  await page.evaluate(`(() => { document.getElementById('timeline').click(); return true })()`)
  await waitRailState(page, false)
  const chatOutside = await factsOf(page)
  assert.equal(chatOutside.work.w, 336)
  assert.equal(chatOutside.panelHidden, false)

  await expandRail(page)
  await page.evaluate(`(() => { document.querySelector('[data-work-open="roles"]').click(); return true })()`)
  await page.waitFor(`Boolean(document.querySelector('.work-page[data-work-page="roles"]:not([hidden])'))`)
  await waitRailState(page, false)
  const roles = await factsOf(page)
  assert.equal(roles.work.w, 336, "choosing a navigation row keeps the three-column widths")
  assert.equal(roles.timelineWidth, 480)
  assert.equal(roles.panelHidden, false)
  assert.equal(roles.activeId, "rail-expand", "choosing a row closes the floating rail and returns focus")
  await page.evaluate(`(() => { document.querySelector('[data-work-open="focus"]').click(); return true })()`)
  await page.waitFor(`Boolean(document.querySelector('.work-page[data-work-page="focus"]:not([hidden])'))`)
  await sleep(180)
  await page.evaluate(`(() => { const row = document.querySelector('li.focus-item[data-id="${FOCUS_ID}"]'); if (row) row.click(); return true })()`)
  await page.waitFor(`Boolean(document.querySelector('#focus-detail:not([hidden])'))`)
  await sleep(180)

  await expandRail(page)
  const closing = await sampleOverlayFrames(page, "close")
  const closingMid = distinctMid(closing.map((frame) => frame.asideW), 64, 260)
  assert.ok(closingMid.length >= 3, `the floating rail closes through intermediate widths, got ${closingMid.join(",")}`)
  for (const frame of closing) {
    assert.equal(frame.workW, 336, "the work track stays 336px on every close frame")
    assert.equal(frame.workX, 64)
    assert.equal(frame.cols, "64px 336px 880px")
    assert.ok(frame.overflow <= 0)
  }
  const closingLast = closing[closing.length - 1]
  assert.equal(closingLast.asideW, 64)
  assert.equal(closingLast.open, "false")
  await waitRailState(page, false)

  await expandRail(page)
  await page.evaluate(`(() => { document.getElementById('rail-collapse').click(); return true })()`)
  await waitRailState(page, false)
  const recollapsed = await factsOf(page)
  assert.equal(recollapsed.aside.w, 64)
  assert.equal(recollapsed.work.w, 336)
  assert.equal(recollapsed.activeId, "rail-expand", "the collapse button returns focus to the expand trigger")
}

async function assertOverlayResizeAndDark(page: PageContext): Promise<void> {
  await expandRail(page)
  const wide = await resizeViewport(page, 1920, 1080, false)
  assert.equal(wide.rootOpen, "true", "resizing wide keeps the rail open")
  assert.equal(wide.asidePosition, "static", "at 1920 the open rail returns to an inline column")
  assert.equal(wide.aside.w, 260)
  assert.equal(wide.work.x, 260, "at 1920 the open rail pushes work right")
  assert.equal(wide.work.w, 440)
  assert.equal(wide.timelineWidth, 820)
  assert.equal(wide.panel.w, 400)
  assert.equal(wide.panel.x, 1520)
  assert.equal(wide.rootScrollWidth <= wide.rootClientWidth, true)
  const at1600 = await resizeViewport(page, 1600, 900, false)
  assert.equal(at1600.asidePosition, "static", "1600 stays on the inline side of the overlay breakpoint")
  assert.equal(at1600.work.x, 260)
  assert.equal(at1600.work.w, 440)
  assert.equal(at1600.timelineWidth, 500)
  assert.equal(at1600.panel.w, 400)
  const at1599 = await resizeViewport(page, 1599, 900, false)
  assert.equal(at1599.asidePosition, "fixed", "1599 flips to the floating rail while open")
  assert.equal(at1599.aside.x, 0)
  assert.equal(at1599.aside.w, 260)
  assert.equal(at1599.work.x, 64)
  assert.equal(at1599.work.w, 440)
  assert.equal(at1599.timelineWidth, 695)
  assert.equal(at1599.panel.x, 1199)
  const at1440 = await resizeViewport(page, 1440, 900, false)
  assert.equal(at1440.asidePosition, "fixed")
  assert.equal(at1440.work.x, 64)
  assert.equal(at1440.work.w, 440)
  assert.equal(at1440.timelineWidth, 536)
  assert.equal(at1440.panel.x, 1040)
  assert.equal(at1440.rootScrollWidth <= at1440.rootClientWidth, true)
  const at1024 = await resizeViewport(page, 1024, 900, false)
  assert.equal(at1024.asidePosition, "fixed")
  assert.equal(at1024.work.x, 64)
  assert.equal(at1024.work.w, 240)
  assert.equal(at1024.timelineWidth, 320)
  assert.equal(at1024.panel.w, 400)
  assert.equal(at1024.panel.x, 624)
  assert.equal(at1024.rootScrollWidth <= at1024.rootClientWidth, true)
  const restored = await resizeViewport(page, 1280, 900, false)
  assert.equal(restored.rootOpen, "true", "resizing back keeps the rail open")
  assert.equal(restored.asidePosition, "fixed", "the narrow desktop restores the floating rail with no residual state")
  assert.equal(restored.work.x, 64)
  assert.equal(restored.work.w, 336)
  assert.equal(restored.timelineWidth, 480)
  assert.equal(restored.panel.x, 880)
  assert.equal(restored.rootScrollWidth <= restored.rootClientWidth, true)
  await page.evaluate(`(() => { document.documentElement.setAttribute('data-theme', 'dark'); return true })()`)
  await sleep(120)
  const dark = await factsOf(page)
  assert.equal(dark.rootOpen, "true")
  assert.equal(dark.asidePosition, "fixed")
  assert.equal(dark.aside.w, 260)
  assert.equal(dark.work.w, 336)
  assert.equal(dark.timelineWidth, 480)
  assert.notEqual(dark.asideShadow, "none")
  assert.notEqual(dark.asideColor, "rgba(0, 0, 0, 0)")
  assert.equal(dark.rootScrollWidth <= dark.rootClientWidth, true, "dark theme keeps the floating rail inside the viewport")
  await page.evaluate(`(() => { document.documentElement.setAttribute('data-theme', 'light'); return true })()`)
  await collapseRail(page)
}

async function assertDarkThreePane(page: PageContext): Promise<void> {
  await page.evaluate(`(() => { document.documentElement.setAttribute('data-theme', 'dark'); return true })()`)
  const dark = await factsOf(page)
  assert.equal(dark.workHidden, false)
  assert.equal(dark.panelHidden, false)
  assert.equal(dark.rootScrollWidth <= dark.rootClientWidth, true, "dark theme keeps three columns inside the viewport")
  await page.evaluate(`(() => { document.documentElement.setAttribute('data-theme', 'light'); return true })()`)
}

async function assertClosePreview(page: PageContext): Promise<void> {
  const frames = await samplePreviewFrames(page, "close")
  await page.waitFor(`document.getElementById('preview-panel').hidden && !document.getElementById('page').classList.contains('has-preview')`)
  await page.waitFor(`Math.abs(document.getElementById('work').getBoundingClientRect().width - 440) < 0.4`)
  assertCloseMotion(frames)
  const closed = await factsOf(page)
  assert.equal(closed.workHidden, false, "closing the preview leaves the Focus middle column open")
  assert.equal(closed.detailHidden, false)
  assert.equal(closed.detailTitle.includes(FOCUS_TITLE), true)
  assert.equal(closed.work.w, 440, "closing the preview returns the work column to its two-column width")
  assert.equal(closed.timelineDisplay !== "none", true, "closing the preview keeps the timeline column visible")
  assert.equal(closed.composerDisplay !== "none", true, "closing the preview keeps the composer visible")
  assert.equal(closed.timelineWidth, 776, "closing the preview gives the chat column 776px beside the 440px work column")
  assert.equal(closed.composer.w, 776, "the composer spans the 776px chat column after close")
  assert.equal(closed.panelHidden, true)
  assert.equal(closed.rootScrollWidth <= closed.rootClientWidth, true)
}

async function assertWideViewports(page: PageContext): Promise<void> {
  const medium = await resizeViewport(page, 1440, 900, false)
  assert.equal(medium.panel.w, 400, "1440 keeps the 400px preview default")
  assert.equal(medium.work.w, 440, "1440 caps the work track at --work 440px")
  assert.equal(medium.timelineWidth, 536, "1440 gives the chat column 536px beside work and preview")
  assert.equal(medium.composer.w, 536, "the composer spans the 536px chat column at 1440")
  assert.equal(medium.panel.x, 1040, "the 400px preview starts at x=1040 at 1440")
  assert.equal(medium.timelineDisplay !== "none", true, "1440 keeps the chat timeline visible")
  assert.equal(medium.composerDisplay !== "none", true, "1440 keeps the composer visible")
  const large = await resizeViewport(page, 1920, 1080, false)
  assert.equal(large.panel.w, 400, "1920 keeps the 400px preview default")
  assert.equal(large.work.w, 440, "1920 keeps the work track at --work 440px")
  assert.equal(large.timelineWidth, 1016, "1920 gives the chat column 1016px beside work and preview")
  assert.equal(large.panel.x, 1520, "the 400px preview starts at x=1520 at 1920")
  assert.equal(large.timelineDisplay !== "none", true, "1920 keeps the chat timeline visible")
  assert.equal(large.composerDisplay !== "none", true, "1920 keeps the composer visible")
  const restored = await resizeViewport(page, 1280, 900, false)
  assertThreePaneLayout(restored)
}

async function assertSplitterDrag(page: PageContext): Promise<void> {
  const center = await paneHandleCenter(page)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: center.x, y: center.y, button: "left", buttons: 1, clickCount: 1 }, page.sessionId)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: center.x - 30, y: center.y, button: "left", buttons: 1 }, page.sessionId)
  await sleep(80)
  assert.equal(await page.evaluate(`document.body.classList.contains('is-splitting')`), true, "a drag marks the body so the preview frame ignores events")
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: center.x - 30, y: center.y, button: "left", buttons: 0, clickCount: 1 }, page.sessionId)
  await sleep(160)
  assert.equal(await page.evaluate(`document.body.classList.contains('is-splitting')`), false, "the drag clears its body mark on release")
  await resetPane(page)
  await dragPane(page, center.x - 60)
  await sleep(160)
  const dragged = await factsOf(page)
  assert.equal(dragged.panel.w, 460, "dragging left widens the preview")
  assert.equal(dragged.work.w, 276, "a 460px preview leaves the work track 276px at 1280")
  assert.equal(dragged.timelineWidth, 480, "the chat column holds 480px while the preview widens")
  assert.equal(dragged.composer.w, 480)
  assert.equal(dragged.panel.x, 820, "the 460px preview starts at x=820")
  assert.equal(dragged.paneStored, "460", "the dragged width is persisted")
  assert.equal(dragged.splitters.find((entry: Record<string, any>) => entry.kind === "pane").now, "460", "the pane splitter aria matches the dragged width")
  await reloadReady(page)
  await openFocusPreview(page)
  const persisted = await factsOf(page)
  assert.equal(persisted.panel.w, 460, "the stored preview width survives a reload")
  assert.equal(persisted.work.w, 276, "the stored preview width keeps the work track at 276px after reload")
  assert.equal(persisted.timelineWidth, 480, "the chat column stays 480px after reload")
  await page.evaluate(`(() => { const handle = document.querySelector('.splitter[data-splitter="pane"]'); handle.focus(); handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); return true })()`)
  await page.waitFor(`Math.abs(document.getElementById('preview-panel').getBoundingClientRect().width - 444) < 0.4 && Math.abs(document.getElementById('work').getBoundingClientRect().width - 292) < 0.4`)
  const keyed = await factsOf(page)
  assert.equal(keyed.panel.w, 444, "ArrowRight narrows the preview by 16px")
  assert.equal(keyed.work.w, 292, "the work track grows to 292px at a 444px preview")
  assert.equal(keyed.timelineWidth, 480, "the chat column holds 480px at a 444px preview")
  assert.equal(keyed.panel.x, 836, "the 444px preview starts at x=836")
  assert.equal(keyed.paneStored, "444")
  const keyedPane = keyed.splitters.find((entry: Record<string, any>) => entry.kind === "pane")
  assert.equal(keyedPane.now, "444", "the pane splitter aria follows keyboard resizing")
  assert.equal(keyedPane.min, "360")
  assert.equal(keyedPane.max, "560")
  await resetPane(page)
  const reset = await factsOf(page)
  assert.equal(reset.panel.w, 400, "double-click returns the preview to its 400px default")
  assert.equal(reset.work.w, 336, "the work track returns to 336px at the 400px default")
  assert.equal(reset.timelineWidth, 480)
  assert.equal(reset.panel.x, 880)
  assert.equal(reset.paneStored, null, "double-click forgets the stored width")
  assert.equal(reset.splitters.find((entry: Record<string, any>) => entry.kind === "pane").now, "400")
  await dragPane(page, 20)
  const widest = await factsOf(page)
  assert.equal(widest.isSplitting, false, "the drag settles its body mark on release")
  assert.equal(widest.panel.w, 560, "the preview stops at its 560px ceiling")
  assert.equal(widest.work.w, 240, "the work track clamps at 240px before the preview reaches 560px")
  assert.equal(widest.timelineWidth, 416, "the chat column keeps 416px at the 560px preview ceiling")
  assert.equal(widest.composer.w, 416)
  assert.equal(widest.panel.x, 720, "the 560px preview starts at x=720")
  assert.equal(widest.splitters.find((entry: Record<string, any>) => entry.kind === "pane").now, "560")
  await resetPane(page)
  await dragPane(page, 1260)
  const narrowest = await factsOf(page)
  assert.equal(narrowest.panel.w, 360, "the preview stops at its 360px floor")
  assert.equal(narrowest.work.w, 376, "the work track grows to 376px at a 360px preview")
  assert.equal(narrowest.timelineWidth, 480)
  assert.equal(narrowest.panel.x, 920, "the 360px preview starts at x=920")
  assert.equal(narrowest.splitters.find((entry: Record<string, any>) => entry.kind === "pane").now, "360")
  await resetPane(page)
}

async function assertNarrowDesktop(page: PageContext): Promise<void> {
  const compact = await resizeViewport(page, 1024, 900, false)
  assert.equal(compact.aside.w, 64)
  assert.equal(compact.work.w, 240, "at 1024 the work track clamps to its 240px floor")
  assert.equal(compact.timelineWidth, 320, "1024 leaves the chat column 320px beside work and preview")
  assert.equal(compact.composer.w, 320)
  assert.equal(compact.panel.w, 400, "at 1024 the preview keeps its 400px default")
  assert.equal(compact.panel.x, 624, "the 400px preview starts at x=624 at 1024")
  assert.equal(compact.timelineDisplay !== "none", true, "1024 keeps the chat timeline visible")
  assert.equal(compact.composerDisplay !== "none", true, "1024 keeps the composer visible")
  assert.equal(compact.panelPosition, "static", "1024 is the last three-column desktop width")
  const compactPane = compact.splitters.find((entry: Record<string, any>) => entry.kind === "pane")
  assert.equal(compactPane.hidden, false, "1024 keeps the pane splitter visible")
  assert.equal(compactPane.max, "400", "the pane splitter ceiling at 1024 is 400px")
  const narrowDesktop = await resizeViewport(page, 1023, 900, false)
  assert.equal(narrowDesktop.work.w, 440, "below 1024 the work column keeps its two-column width")
  assert.equal(narrowDesktop.panelPosition, "fixed", "below 1024 the preview overlays the full page instead of squeezing the work column")
  assert.equal(narrowDesktop.panel.w, 1023, "the narrow desktop preview spans the viewport")
  assert.equal(narrowDesktop.splitters.find((entry: Record<string, any>) => entry.kind === "pane").hidden, true, "the preview splitter is hidden below 1024")
  assert.equal(narrowDesktop.rootScrollWidth <= narrowDesktop.rootClientWidth, true)
  await resizeViewport(page, 1280, 900, false)
}

async function runThreePaneScenario(devtools: Devtools, url: string, viewport: Viewport): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, url, viewport, true)
  try {
    await openFocusPreview(page)
    const open = await factsOf(page)
    assertThreePaneLayout(open)
    assertCollapsedRail(open, "three-pane collapsed rail")
    const selectedRow = open.rows.find((row: Record<string, any>) => row.aria === "page")
    assert.ok(selectedRow !== undefined, "the open Focus row marks itself current")
    assert.notEqual(selectedRow.background, "rgba(0, 0, 0, 0)", "the selected row wears the accent tint in its centered fill")
    const firstClose = await samplePreviewFrames(page, "close")
    assertCloseMotion(firstClose)
    await page.waitFor(`document.getElementById('preview-panel').hidden && !document.getElementById('page').classList.contains('has-preview')`)
    await page.waitFor(`Math.abs(document.getElementById('work').getBoundingClientRect().width - 440) < 0.4`)
    const firstOpen = await samplePreviewFrames(page, "open", "three-pane.html")
    await waitPreviewOpen(page, "three-pane.html")
    assertOpenMotion(firstOpen)
    await assertWideViewports(page)
    await assertSplitterDrag(page)
    await assertNarrowDesktop(page)
    const scrolled = await assertIndependentScrolling(page)
    await assertPreviewSwitch(page, scrolled)
    await assertExpandedRailWithPreview(page, open)
    await assertOverlayMotionAndEscape(page)
    await assertOverlayClosePaths(page)
    await assertOverlayResizeAndDark(page)
    await assertDarkThreePane(page)
    await assertClosePreview(page)
    assert.deepEqual(consoleErrors(devtools.events, from), [], "three-pane flow logs no console errors")
  } finally {
    await page.close()
  }
}

async function runWorkPageSwitchScenario(devtools: Devtools, url: string, viewport: Viewport): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, url, viewport, true)
  try {
    await openFocusPreview(page)
    const focusOpen = await factsOf(page)
    assertThreePaneLayout(focusOpen)
    await page.evaluate(`(() => { document.querySelector('[data-work-open="roles"]').click(); return true })()`)
    await page.waitFor(`Boolean(document.querySelector('.work-page[data-work-page="roles"]:not([hidden])'))`)
    await sleep(160)
    const roles = await factsOf(page)
    assert.match(roles.pageClass, /has-work/, "the work column stays marked open after switching to roles")
    assert.match(roles.pageClass, /has-preview/, "the preview stays open after switching to roles")
    assert.deepEqual(roles.workPages, ["roles"], "the roles page is the page shown in the work column")
    assert.equal(roles.workName, "角色")
    assert.equal(roles.work.w, 336, "the work track keeps 336px on the roles page")
    assert.equal(roles.timelineWidth, 480, "the chat column keeps 480px on the roles page")
    assert.equal(roles.composer.w, 480)
    assert.equal(roles.panel.w, 400)
    assert.equal(roles.panel.x, 880)
    assert.equal(roles.panelHidden, false)
    assert.equal(roles.panelName.includes("three-pane.html"), true, "the preview stays on the open file while roles is shown")
    assert.equal(roles.timelineDisplay !== "none", true, "the timeline stays visible on the roles page with a preview open")
    assert.equal(roles.composerDisplay !== "none", true, "the composer stays visible on the roles page with a preview open")
    assert.equal(roles.rootScrollWidth <= roles.rootClientWidth, true, "switching work pages with preview causes no horizontal overflow")
    await page.evaluate(`(() => { document.querySelector('[data-work-open="focus"]').click(); return true })()`)
    await page.waitFor(`Boolean(document.querySelector('.work-page[data-work-page="focus"]:not([hidden])'))`)
    await sleep(160)
    const backToFocus = await factsOf(page)
    assert.match(backToFocus.pageClass, /has-work/, "the work column stays marked open after returning to focus")
    assert.match(backToFocus.pageClass, /has-preview/, "the preview stays open after returning to focus")
    assert.deepEqual(backToFocus.workPages, ["focus"], "the focus page returns to the work column")
    assert.equal(backToFocus.workName, "Focus")
    assert.equal(backToFocus.work.w, 336)
    assert.equal(backToFocus.timelineWidth, 480, "the middle conversation keeps 480px after returning to focus")
    assert.equal(backToFocus.composer.w, 480)
    assert.equal(backToFocus.panel.w, 400)
    assert.equal(backToFocus.panel.x, 880)
    assert.equal(backToFocus.timelineDisplay !== "none", true, "the middle conversation stays visible after returning to focus")
    assert.equal(backToFocus.composerDisplay !== "none", true, "the composer stays visible after returning to focus")
    assert.equal(backToFocus.rootScrollWidth <= backToFocus.rootClientWidth, true, "returning to focus with preview causes no horizontal overflow")
    assert.deepEqual(consoleErrors(devtools.events, from), [], "work page switching with preview logs no console errors")
  } finally {
    await page.close()
  }
}

async function runPhoneScenario(devtools: Devtools, url: string, viewport: Viewport): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, url, viewport, true)
  try {
    const initial = await factsOf(page)
    assert.equal(initial.rail, "0px")
    assert.equal(initial.asidePosition, "fixed")
    assert.equal(initial.asideVisibility, "hidden")
    assert.equal(initial.panelToggleDisplay !== "none", true)
    assert.equal(initial.rootScrollWidth <= initial.rootClientWidth, true)
    const narrow = await resizeViewport(page, 730, 1000, true)
    assert.equal(narrow.rail, "0px", "730 still uses the phone sheet rail")
    assert.equal(narrow.asidePosition, "fixed")
    assert.equal(narrow.asideVisibility, "hidden")
    assert.equal(narrow.rootScrollWidth <= narrow.rootClientWidth, true, "730 never squeezes into three columns")
    await resizeViewport(page, 390, 844, true)
    await page.evaluate(`(() => { document.getElementById('panel-toggle').click(); return true })()`)
    await page.waitFor(`document.body.classList.contains('panel-open')`)
    const menu = await factsOf(page)
    assert.equal(menu.rows.length, 8, "the phone drawer keeps all eight navigation rows")
    assert.deepEqual(menu.memoryBadge, { text: "记忆", badgeCount: 0 }, "the phone drawer memory row carries no number")
    for (const row of menu.rows) {
      assert.equal(row.w > 300, true, `phone row ${row.id} keeps its full drawer width`)
      assert.equal(row.padding, "8px 0px", `phone row ${row.id} keeps its leading layout`)
      assert.equal(row.justify, "flex-start", `phone row ${row.id} keeps its left-aligned label`)
    }
    await openFocusPreview(page)
    const open = await factsOf(page)
    assert.equal(open.pageClass.includes("has-work"), false, "a phone does not keep a separate work column")
    assert.equal(open.workParent, "aside-scroll", "the Focus page lives inside the rail sheet")
    assert.equal(open.panelPosition, "fixed", "the phone preview is a bottom sheet")
    assert.equal(open.panel.w, 390)
    assert.equal(open.panel.x, 0)
    assert.equal(open.frameMeasured, true)
    assert.equal(open.asideVisibility, "hidden", "only one sheet surface is visible while the preview is open")
    assert.equal(open.splitters.every((entry: Record<string, any>) => entry.hidden), true, "a phone paints no splitter handles")
    assert.equal(open.rootScrollWidth <= open.rootClientWidth, true, "phone preview does not overflow horizontally")
    await page.evaluate(`(() => { document.getElementById('preview-back').click(); return true })()`)
    await page.waitFor(`document.getElementById('preview-panel').hidden && !document.body.classList.contains('preview-sheet-open')`)
    const back = await factsOf(page)
    assert.equal(back.panelHidden, true)
    assert.equal(back.detailHidden, false, "closing the phone preview returns to the same Focus detail")
    assert.equal(back.detailTitle.includes(FOCUS_TITLE), true)
    assert.equal(back.workParent, "aside-scroll")
    assert.equal(back.rootScrollWidth <= back.rootClientWidth, true)
    assert.deepEqual(consoleErrors(devtools.events, from), [], "phone flow logs no console errors")
  } finally {
    await page.close()
  }
}

interface Fixture {
  devtools: Devtools
  url: string
  close: () => Promise<void>
}

async function createScratch(): Promise<{ root: string; workspace: string; profile: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-three-pane-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-three-pane-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-three-pane-chrome-"))
  await mkdir(path.join(workspace, ".previews"), { recursive: true })
  await writeFile(path.join(workspace, ".previews", "three-pane.html"), reportPage("Three pane report", "#0b5fff", 46))
  await writeFile(path.join(workspace, ".previews", "three-pane-b.html"), reportPage("Second report", "#b45309", 30))
  return { root, workspace, profile }
}

function seedFocus(running: RunningServer, root: string, workspace: string): void {
  const db = running.ctx.memory.handle()
  assert.ok(db, "the memory database is open")
  const deliverable = `产物：.previews/three-pane.html 与 .previews/three-pane-b.html\n\n${Array.from({ length: 34 }, (_, index) => `- 交付条目 ${index + 1}：保持 Focus 中栏滚动位置与预览右栏独立。`).join("\n")}`
  createActorFocus(db, {
    id: FOCUS_ID,
    title: FOCUS_TITLE,
    goal: "验证 Focus 页面与预览三栏共存",
    cwd: workspace,
    sessionDir: path.join(root, "focus", FOCUS_ID, "pi"),
    checks: [],
    deployRequired: false,
  })
  updateActorFocusState(db, FOCUS_ID, "active", { deliverable, evidence: ["mock evidence"] })
}

async function startFixture(): Promise<Fixture> {
  const scratch = await createScratch()
  const port = await freePort()
  const chrome = spawn(
    CHROME_PATH,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--accept-lang=zh-CN",
      `--user-data-dir=${scratch.profile}`,
      `--remote-debugging-port=${port}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  )
  let running: RunningServer | null = await startServer({
    root: scratch.root,
    agent: "sidebar-three-pane-e2e",
    workspace: scratch.workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
  })
  seedFocus(running, scratch.root, scratch.workspace)
  const devtools = await connect(await waitForSocket(port))
  const close = async (): Promise<void> => {
    await devtools.close()
    chrome.kill("SIGTERM")
    await Promise.race([new Promise((resolve) => chrome.once("exit", () => resolve(true))), sleep(5_000)])
    if (chrome.exitCode === null) chrome.kill("SIGKILL")
    if (running !== null) await running.close()
    running = null
    await rmTree(scratch.root)
    await rmTree(scratch.workspace)
    await rmTree(scratch.profile)
  }
  return { devtools, url: `http://127.0.0.1:${running.port}/`, close }
}

test("PC sidebar collapses by default and focus plus preview coexist as three columns while phone stays one sheet", { timeout: 180_000 }, async (t) => {
  const fixture = await startFixture()
  try {
    await t.test("PC 侧栏默认折叠并持久化：64px 图标栏展开为 260px", async () => { await runSidebarScenario(fixture.devtools, fixture.url, DESKTOP_VIEWPORT) })
    await t.test("PC Focus + 预览三栏共存，关闭预览后 Focus 中栏仍在", async () => { await runThreePaneScenario(fixture.devtools, fixture.url, DESKTOP_VIEWPORT) })
    await t.test("预览打开时切到角色页再回 focus，中间对话与三栏宽度保持", async () => { await runWorkPageSwitchScenario(fixture.devtools, fixture.url, DESKTOP_VIEWPORT) })
    await t.test("手机仍单导航面预览并返回原 Focus", async () => { await runPhoneScenario(fixture.devtools, fixture.url, MOBILE_VIEWPORT) })
  } finally {
    await fixture.close()
  }
})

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
    await evaluate(`(() => { localStorage.clear(); return true })()`)
    await devtools.send("Page.reload", {}, sessionId)
    await waitFor(ready)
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
  assert.ok(panelXMid.length >= 4, `open slides the panel through intermediate x positions, got ${panelXMid.join(",")}`)
  const panelOpacities = live.map((frame) => frame.panelOpacity)
  assert.ok(panelOpacities.some((value) => value > 0.05 && value < 0.95), "open fades the panel through a mid opacity")
  for (const frame of live) assert.equal(frame.panelW, 400, "open keeps the preview width fixed while sliding")
  const workMid = distinctMid(frames.map((frame) => frame.workW), 440, 816)
  assert.ok(workMid.length >= 4, `open interpolates the middle column width, got ${workMid.join(",")}`)
  const last = frames[frames.length - 1]
  assert.equal(last.hidden, false)
  assert.equal(last.open, true)
  assert.equal(last.panelX, 880)
  assert.equal(last.panelW, 400)
  assert.equal(last.workW, 816)
}

function assertCloseMotion(frames: Array<Record<string, any>>): void {
  const live = frames.filter((frame) => !frame.hidden)
  assert.ok(live.length >= 5, `close keeps enough visible slide frames, got ${live.length}`)
  const panelXMid = distinctMid(live.map((frame) => frame.panelX), 880, 1280)
  assert.ok(panelXMid.length >= 4, `close slides the panel through intermediate x positions, got ${panelXMid.join(",")}`)
  const panelOpacities = live.map((frame) => frame.panelOpacity)
  assert.ok(panelOpacities.some((value) => value > 0.05 && value < 0.95), "close fades the panel through a mid opacity")
  for (const frame of live) {
    assert.equal(frame.panelW, 400, "close keeps the preview width fixed while sliding")
    assert.notEqual(frame.childClass, "", "close keeps the preview content mounted while the panel is visible")
  }
  const hidden = frames.filter((frame) => frame.hidden)
  const workMid = distinctMid(hidden.map((frame) => frame.workW), 440, 816)
  assert.ok(workMid.length >= 4, `close restores the middle column width smoothly, got ${workMid.join(",")}`)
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
    const rect = (id) => { const el = document.getElementById(id); const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right) } }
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
      stage: document.querySelector('.stage').getBoundingClientRect().toJSON(),
      panel: rect('preview-panel'),
      timeline: rect('timeline'),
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
      panelToggleDisplay: style('panel-toggle').display,
      focusLabel: document.querySelector('[data-work-open="focus"]').getAttribute('aria-label'),
      focusTitle: document.querySelector('[data-work-open="focus"]').getAttribute('title'),
      focusBadge: (() => { const count = document.getElementById('focus-count'); const unread = document.getElementById('focus-unread-pill'); return { count: count.textContent, countDisplay: getComputedStyle(count).display, unreadHidden: unread.hidden, unreadDisplay: getComputedStyle(unread).display, unread: unread.textContent } })(),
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
  assert.equal(facts.rows.length, 6, `${where} keeps six navigation rows`)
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
  await page.devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(`Boolean(document.getElementById('preview-panel') && document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting'))`)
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
  await page.waitFor(`Math.abs(document.getElementById('preview-panel').getBoundingClientRect().width - 400) < 1`)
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
    assert.equal(collapsed.focusTitle, "focus")
    assert.equal(collapsed.focusLabel, "focus", "collapsed icons keep an accessible label")
    assert.equal(collapsed.focusBadge.countDisplay !== "none" || !collapsed.focusBadge.unreadHidden, true, "the focus badge stays visible in the icon rail")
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
  const main = 1280 - open.aside.w
  assert.equal(open.work.w >= 560, true, `the middle Focus column keeps at least 560px, got ${open.work.w}`)
  assert.equal(open.work.w >= Math.round(main * 0.6), true, `the middle Focus column keeps 60% of the main area, got ${open.work.w}/${main}`)
  assert.equal(open.work.x, open.aside.x + open.aside.w, "the Focus column sits next to the rail")
  assert.equal(open.panelPosition, "static", "the preview is a docked grid column, not an overlay")
  assert.equal(open.panel.w, 400, `the default preview width is 400px, got ${open.panel.w}`)
  assert.equal(open.panel.w <= open.work.w, true, `the preview never outgrows the middle column, got ${open.panel.w}/${open.work.w}`)
  assert.equal(open.panel.x, open.work.x + open.work.w, "the preview column sits to the right of the Focus column")
  assert.equal(open.panel.right <= 1280, true)
  const pane = open.splitters.find((entry: Record<string, any>) => entry.kind === "pane")
  assert.ok(pane !== undefined, "the pane splitter ships with the page")
  assert.equal(pane.hidden, false, "the preview splitter is visible while three columns coexist")
  assert.equal(pane.min, "360")
  assert.equal(pane.max, "560")
  assert.equal(pane.now, "400")
  assert.equal(open.detailHidden, false, "Focus detail DOM remains open")
  assert.equal(open.detailDisplay !== "none", true, "Focus detail remains visible")
  assert.equal(open.detailTitle.includes(FOCUS_TITLE), true)
  assert.equal(open.timelineDisplay, "none", "the stage shows only the docked preview while work and preview coexist")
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
  await page.evaluate(`(() => { document.getElementById('rail-expand').click(); return true })()`)
  await page.waitFor(`Math.abs(document.getElementById('aside').getBoundingClientRect().width - 260) < 1`)
  const expanded = await factsOf(page)
  assert.equal(expanded.aside.w, 260)
  assertNoSelectedBar(expanded, "expanded rail with preview")
  const selectedExpanded = expanded.rows.find((row: Record<string, any>) => row.aria === "page")
  assert.ok(selectedExpanded !== undefined, "the open Focus row stays current in the expanded rail")
  assert.notEqual(selectedExpanded.background, "rgba(0, 0, 0, 0)", "the expanded selected row shares the accent tint fill")
  assert.equal(expanded.work.w >= 560, true, "expanded rail leaves the middle Focus column at least 560px")
  assert.equal(expanded.panel.x, expanded.work.x + expanded.work.w, "columns stay adjacent when the rail expands")
  assert.equal(expanded.panel.w, open.panel.w, "the preview width is preserved while the Focus column flexes")
  assert.equal(expanded.rootScrollWidth <= expanded.rootClientWidth, true)
  await page.evaluate(`(() => { document.getElementById('rail-collapse').click(); return true })()`)
  await page.waitFor(`Math.abs(document.getElementById('aside').getBoundingClientRect().width - 64) < 1`)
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
  await page.waitFor(`Math.abs(document.getElementById('work').getBoundingClientRect().width - 440) < 1`)
  assertCloseMotion(frames)
  const closed = await factsOf(page)
  assert.equal(closed.workHidden, false, "closing the preview leaves the Focus middle column open")
  assert.equal(closed.detailHidden, false)
  assert.equal(closed.detailTitle.includes(FOCUS_TITLE), true)
  assert.equal(closed.work.w, 440, "closing the preview returns the work column to its two-column width")
  assert.equal(closed.timelineDisplay !== "none", true, "closing the preview restores the timeline column")
  assert.equal(closed.rootScrollWidth <= closed.rootClientWidth, true)
}

async function assertWideViewports(page: PageContext): Promise<void> {
  const medium = await resizeViewport(page, 1440, 900, false)
  assert.equal(medium.panel.w, 400, "1440 keeps the 400px preview default")
  assert.equal(medium.work.w, 1440 - 64 - 400, "1440 gives the rest to the middle Focus column")
  assert.equal(medium.work.w >= Math.round((1440 - 64) * 0.6), true, "1440 keeps the middle column beyond 60% of the main area")
  const large = await resizeViewport(page, 1920, 1080, false)
  assert.equal(large.panel.w, 400, "1920 keeps the 400px preview default")
  assert.equal(large.work.w, 1920 - 64 - 400)
  assert.equal(large.work.w >= Math.round((1920 - 64) * 0.6), true, "1920 keeps the middle column as the main reading area")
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
  assert.equal(dragged.work.w, 1280 - 64 - 460, "the middle column gives up exactly the preview's gain")
  assert.equal(dragged.work.w >= 560, true, "a dragged preview still keeps the middle column at 560px")
  assert.equal(dragged.paneStored, "460", "the dragged width is persisted")
  await reloadReady(page)
  await openFocusPreview(page)
  const persisted = await factsOf(page)
  assert.equal(persisted.panel.w, 460, "the stored preview width survives a reload")
  assert.equal(persisted.work.w, 1280 - 64 - 460)
  await page.evaluate(`(() => { const handle = document.querySelector('.splitter[data-splitter="pane"]'); handle.focus(); handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); return true })()`)
  await sleep(120)
  const keyed = await factsOf(page)
  assert.equal(keyed.panel.w, 444, "ArrowRight narrows the preview by 16px")
  assert.equal(keyed.paneStored, "444")
  assert.equal(keyed.splitters.find((entry: Record<string, any>) => entry.kind === "pane").now, "444")
  await resetPane(page)
  const reset = await factsOf(page)
  assert.equal(reset.panel.w, 400, "double-click returns the preview to its 400px default")
  assert.equal(reset.paneStored, null, "double-click forgets the stored width")
  await dragPane(page, 20)
  const widest = await factsOf(page)
  assert.equal(widest.isSplitting, false, "the drag settles its body mark on release")
  assert.equal(widest.panel.w, 560, "the preview stops at its 560px ceiling")
  assert.equal(widest.work.w, 656, "the middle column never drops below 560px at 1280")
  await resetPane(page)
  await dragPane(page, 1260)
  const narrowest = await factsOf(page)
  assert.equal(narrowest.panel.w, 360, "the preview stops at its 360px floor")
  assert.equal(narrowest.work.w, 856)
  await resetPane(page)
}

async function assertNarrowDesktop(page: PageContext): Promise<void> {
  const compact = await resizeViewport(page, 1024, 900, false)
  assert.equal(compact.aside.w, 64)
  assert.equal(compact.panel.w, 400, "at 1024 the preview gives up width to hold the 560px middle column")
  assert.equal(compact.work.w, 560, "1024 keeps the 560px Focus middle column")
  assert.equal(compact.panelPosition, "static", "1024 is the last three-column desktop width")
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
    await page.waitFor(`Math.abs(document.getElementById('work').getBoundingClientRect().width - 440) < 1`)
    const firstOpen = await samplePreviewFrames(page, "open", "three-pane.html")
    await waitPreviewOpen(page, "three-pane.html")
    assertOpenMotion(firstOpen)
    await assertWideViewports(page)
    await assertSplitterDrag(page)
    await assertNarrowDesktop(page)
    const scrolled = await assertIndependentScrolling(page)
    await assertPreviewSwitch(page, scrolled)
    await assertExpandedRailWithPreview(page, open)
    await assertDarkThreePane(page)
    await assertClosePreview(page)
    assert.deepEqual(consoleErrors(devtools.events, from), [], "three-pane flow logs no console errors")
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
    assert.equal(menu.rows.length, 6, "the phone drawer keeps all six navigation rows")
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
    await t.test("手机仍单导航面预览并返回原 Focus", async () => { await runPhoneScenario(fixture.devtools, fixture.url, MOBILE_VIEWPORT) })
  } finally {
    await fixture.close()
  }
})

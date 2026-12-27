import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { CHROME_PATH } from "../../src/web/experience.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

interface Viewport {
  label: string
  width: number
  height: number
  mobile: boolean
}

const VIEWPORTS: Viewport[] = [
  { label: "1280x900 desktop", width: 1280, height: 900, mobile: false },
  { label: "1440x900 desktop", width: 1440, height: 900, mobile: false },
  { label: "390x844 mobile", width: 390, height: 844, mobile: true },
]

const INNER_FACTS_EXPRESSION = `(() => {
  const root = document.documentElement
  const body = document.body
  const rootStyle = getComputedStyle(root)
  const bodyStyle = body ? getComputedStyle(body) : null
  return {
    scrollY: window.scrollY,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    rootClientWidth: root.clientWidth,
    rootClientHeight: root.clientHeight,
    rootScrollWidth: root.scrollWidth,
    rootScrollHeight: root.scrollHeight,
    rootOverflowX: rootStyle.overflowX,
    rootOverflowY: rootStyle.overflowY,
    bodyOverflowY: bodyStyle ? bodyStyle.overflowY : "",
    bodyScrollHeight: body ? body.scrollHeight : 0,
    ready: document.readyState,
  }
})()`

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
        if (typeof body.webSocketDebuggerUrl === "string" && body.webSocketDebuggerUrl !== "") {
          return body.webSocketDebuggerUrl
        }
      }
    } catch {}
    await sleep(150)
  }
  throw new Error("headless chrome devtools did not answer")
}

interface DevtoolsEvent {
  method: string
  params: Record<string, unknown>
  sessionId?: string
}

interface Devtools {
  send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>
  events: DevtoolsEvent[]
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
        if (message.method !== undefined) {
          events.push({ method: message.method, params: message.params ?? {}, sessionId: message.sessionId })
        }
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
      resolve({ send, events })
    })
  })
}

interface PageContext {
  devtools: Devtools
  sessionId: string
  evaluate: <T>(expression: string) => Promise<T>
  waitFor: (expression: string, timeoutMs?: number) => Promise<void>
}

async function evaluateSession<T>(devtools: Devtools, sessionId: string, expression: string): Promise<T> {
  const reply = await devtools.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)
  if (reply.exceptionDetails !== undefined) throw new Error(`page evaluation failed: ${expression}`)
  return (reply.result as { value?: T } | undefined)?.value as T
}

function pageContext(devtools: Devtools, sessionId: string): PageContext {
  const evaluate = <T>(expression: string): Promise<T> => evaluateSession<T>(devtools, sessionId, expression)
  const waitFor = async (expression: string, timeoutMs = 15_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await evaluate<boolean>(`Boolean(${expression})`)) return
      await sleep(100)
    }
    throw new Error(`page never satisfied ${expression}`)
  }
  return { devtools, sessionId, evaluate, waitFor }
}

function consoleErrors(events: DevtoolsEvent[], from: number): string[] {
  const errors: string[] = []
  for (const event of events.slice(from)) {
    if (event.method === "Runtime.exceptionThrown") {
      errors.push(`exception: ${JSON.stringify(event.params.exceptionDetails)}`)
    }
    if (event.method === "Runtime.consoleAPICalled" && event.params.type === "error") {
      errors.push(`console: ${JSON.stringify(event.params.args)}`)
    }
    if (event.method === "Log.entryAdded") {
      const entry = event.params.entry as { level?: string; text?: string } | undefined
      if (entry?.level === "error") errors.push(`log: ${entry.text}`)
    }
  }
  return errors
}

async function openPage(
  devtools: Devtools,
  url: string,
  viewport: Viewport,
): Promise<{ sessionId: string; targetId: string; context: PageContext }> {
  const created = await devtools.send("Target.createTarget", { url: "about:blank" })
  const targetId = String(created.targetId ?? "")
  const attached = await devtools.send("Target.attachToTarget", { targetId, flatten: true })
  const sessionId = String(attached.sessionId ?? "")
  await devtools.send("Runtime.enable", {}, sessionId)
  await devtools.send("Page.enable", {}, sessionId)
  await devtools.send("Log.enable", {}, sessionId)
  await devtools.send("Emulation.setScrollbarsHidden", { hidden: false }, sessionId)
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
  const context = pageContext(devtools, sessionId)
  await devtools.send("Page.navigate", { url }, sessionId)
  await context.waitFor(`!document.getElementById('timeline')?.classList.contains('is-booting')`)
  await context.waitFor(`document.getElementById('preview-panel')`)
  return { sessionId, targetId, context }
}

function longPage(): string {
  const token = "unbreakable-preview-token-".repeat(50) + "end"
  const blocks = Array.from({ length: 78 }, (_, index) => {
    const number = index + 1
    return `<section class="block" id="block-${number}"><h2>Section ${number}</h2><p>Line ${number} of the long preview page.</p></section>`
  }).join("\n")
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<style>
html { margin: 0; padding: 0; }
body { max-width: 760px; margin: 24px auto; padding: 0 16px; font-family: sans-serif; }
.block { box-sizing: border-box; height: 88px; border-bottom: 1px solid #ccc; padding: 8px 0; }
.code-token { font-family: monospace; }
#preview-footer { margin: 0; }
</style>
</head>
<body>
<h1>Long preview</h1>
<p><code class="code-token">${token}</code></p>
${blocks}
<p id="preview-footer">End of the long preview page.</p>
</body>
</html>`
}

function viewportPage(title: string, accent: string, rows: number): string {
  const items = Array.from({ length: rows }, (_, index) => {
    const number = index + 1
    return `<p class="row" id="row-${number}">Row ${number} of ${title} with enough text to overflow the locked viewport body.</p>`
  }).join("\n")
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<style>
html, body { height: 100%; margin: 0; overflow: hidden; }
body { display: flex; flex-direction: column; font-family: sans-serif; color: #172033; }
header { flex: 0 0 54px; height: 54px; padding: 0 16px; display: flex; align-items: center; font-weight: 700; color: ${accent}; border-bottom: 1px solid #ccd4e0; }
main { flex: 1; min-height: 0; overflow-y: auto; padding: 16px; }
.row { height: 96px; margin: 0; padding: 8px 0; border-bottom: 1px solid #ccd4e0; }
footer { flex: 0 0 34px; height: 34px; padding: 0 16px; display: flex; align-items: center; border-top: 1px solid #ccd4e0; }
</style>
</head>
<body>
<header id="shell-head">${title}</header>
<main id="shell-scroll">
${items}
<p id="shell-end">End of ${title}</p>
</main>
<footer id="shell-foot">Locked footer</footer>
<script>
document.getElementById('shell-scroll').setAttribute('data-ready', 'true')
var parentAccess = 'blocked'
try { void parent.document.title; parentAccess = 'leak' } catch (error) {}
document.getElementById('shell-head').setAttribute('data-parent', parentAccess)
try {
  localStorage.setItem('ctrl-preview-key', 'yes')
  sessionStorage.setItem('ctrl-preview-session', 'yes')
  document.getElementById('shell-head').setAttribute('data-storage', localStorage.getItem('ctrl-preview-key') + ':' + sessionStorage.getItem('ctrl-preview-session'))
} catch (error) {
  document.getElementById('shell-head').setAttribute('data-storage', 'error')
}
</script>
</body>
</html>`
}

async function startOuterProbe(context: PageContext): Promise<void> {
  await context.evaluate(`(() => {
    window.__scrollProbe = { active: true, samples: [] }
    const tick = () => {
      if (!window.__scrollProbe.active) return
      const body = document.getElementById('preview-panel-body')
      if (body && body.clientWidth > 0) {
        const frame = body.querySelector('iframe.html-frame')
        const host = body.querySelector('.preview-doc')
        const embed = body.querySelector('.html-embed')
        const frameRect = frame ? frame.getBoundingClientRect() : null
        const hostRect = host ? host.getBoundingClientRect() : null
        window.__scrollProbe.samples.push({
          bodyClientWidth: body.clientWidth,
          bodyOffsetWidth: body.offsetWidth,
          bodyScrollHeight: body.scrollHeight,
          bodyScrollTop: body.scrollTop,
          frameX: frameRect ? frameRect.x : null,
          frameWidth: frameRect ? frameRect.width : null,
          frameHeight: frameRect ? frameRect.height : null,
          hostX: hostRect ? hostRect.x : null,
          hostWidth: hostRect ? hostRect.width : null,
          embedScrollHeight: embed ? embed.scrollHeight : null,
          embedClientHeight: embed ? embed.clientHeight : null,
        })
      }
      window.requestAnimationFrame(tick)
    }
    window.requestAnimationFrame(tick)
    return true
  })()`)
}

async function openPreview(context: PageContext, name = "long-scroll.html"): Promise<void> {
  await context.evaluate(`(async () => {
    const trigger = document.createElement('button')
    trigger.hidden = true
    document.body.appendChild(trigger)
    window.__previewTrigger = trigger
    const mod = await import('/preview.js')
    await mod.openPreview(${JSON.stringify(name)}, trigger)
    return true
  })()`)
}

async function waitSettled(context: PageContext): Promise<void> {
  const deadline = Date.now() + 15_000
  let last = ""
  let stableSince = 0
  while (Date.now() < deadline) {
    const info = await context.evaluate<{ measured: boolean; height: number; scrollHeight: number }>(`(() => {
      const body = document.getElementById('preview-panel-body')
      const frame = body ? body.querySelector('iframe.html-frame') : null
      return {
        measured: Boolean(frame && frame.getAttribute('data-html-measured') === 'true'),
        height: frame ? frame.getBoundingClientRect().height : 0,
        scrollHeight: body ? body.scrollHeight : 0,
      }
    })()`)
    const key = `${info.height}:${info.scrollHeight}`
    if (info.measured) {
      if (key === last) {
        if (Date.now() - stableSince >= 250) return
      } else {
        last = key
        stableSince = Date.now()
      }
    }
    await sleep(40)
  }
  throw new Error("preview height never settled")
}

interface IframeContext {
  targetId: string
  sessionId: string
  evaluate: <T>(expression: string) => Promise<T>
}

async function attachIframe(devtools: Devtools, parentId: string): Promise<IframeContext> {
  const deadline = Date.now() + 10_000
  let targetId = ""
  while (Date.now() < deadline && targetId === "") {
    const reply = await devtools.send("Target.getTargets")
    const infos = (reply.targetInfos ?? []) as Array<{ targetId?: string; type?: string; parentId?: string; url?: string }>
    const candidates = infos.filter((info) => info.type === "iframe" && typeof info.targetId === "string" && info.targetId !== "")
    const match =
      candidates.find((info) => info.parentId === parentId) ??
      candidates.find((info) => String(info.url ?? "").includes("srcdoc")) ??
      candidates[0]
    if (match?.targetId) targetId = match.targetId
    else await sleep(50)
  }
  if (targetId === "") throw new Error("preview iframe target never appeared")
  const attached = await devtools.send("Target.attachToTarget", { targetId, flatten: true })
  const sessionId = String(attached.sessionId ?? "")
  await devtools.send("Runtime.enable", {}, sessionId)
  await devtools.send("Log.enable", {}, sessionId)
  const evaluate = <T>(expression: string): Promise<T> => evaluateSession<T>(devtools, sessionId, expression)
  return { targetId, sessionId, evaluate }
}

interface InnerFacts {
  scrollY: number
  innerWidth: number
  innerHeight: number
  rootClientWidth: number
  rootClientHeight: number
  rootScrollWidth: number
  rootScrollHeight: number
  rootOverflowX: string
  rootOverflowY: string
  bodyOverflowY: string
  bodyScrollHeight: number
  ready: string
}

async function startInnerProbe(iframe: IframeContext): Promise<void> {
  await iframe.evaluate(`(() => {
    window.__innerProbe = { active: true, ys: [], tops: [], bodyTops: [] }
    const tick = () => {
      if (!window.__innerProbe.active) return
      window.__innerProbe.ys.push(window.scrollY)
      window.__innerProbe.tops.push(document.documentElement.scrollTop)
      window.__innerProbe.bodyTops.push(document.body ? document.body.scrollTop : 0)
      window.requestAnimationFrame(tick)
    }
    window.requestAnimationFrame(tick)
    return true
  })()`)
}

async function stopInnerProbe(iframe: IframeContext): Promise<{ ys: number[]; tops: number[]; bodyTops: number[] }> {
  return await iframe.evaluate<{ ys: number[]; tops: number[]; bodyTops: number[] }>(`(() => {
    window.__innerProbe.active = false
    return {
      ys: window.__innerProbe.ys,
      tops: window.__innerProbe.tops,
      bodyTops: window.__innerProbe.bodyTops,
    }
  })()`)
}

async function panelPoint(context: PageContext): Promise<{ x: number; y: number }> {
  return await context.evaluate<{ x: number; y: number }>(`(() => {
    const rect = document.getElementById('preview-panel-body').getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + Math.min(rect.height / 2, 160) }
  })()`)
}

async function wheel(devtools: Devtools, sessionId: string, point: { x: number; y: number }, deltaY: number): Promise<void> {
  await devtools.send(
    "Input.dispatchMouseEvent",
    { type: "mouseWheel", x: point.x, y: point.y, deltaX: 0, deltaY, buttons: 0 },
    sessionId,
  )
  await sleep(35)
}

async function scrollDownUp(devtools: Devtools, sessionId: string, context: PageContext): Promise<void> {
  const point = await panelPoint(context)
  for (let step = 0; step < 8; step += 1) await wheel(devtools, sessionId, point, 500)
  for (let step = 0; step < 8; step += 1) await wheel(devtools, sessionId, point, -500)
}

interface OuterFacts {
  overflowY: string
  overflowX: string
  scrollbarGutter: string
  overscrollBehaviorY: string
  embedOverflowY: string
  embedScrollHeight: number
  embedClientHeight: number
  frameMeasured: boolean
  frameHeight: number
  frameWidth: number
  frameX: number
  hostWidth: number
  hostX: number
  bodyScrollHeight: number
  bodyScrollTop: number
  docScrollWidth: number
  docClientWidth: number
}

async function readOuter(context: PageContext): Promise<OuterFacts> {
  return await context.evaluate<OuterFacts>(`(() => {
    const body = document.getElementById('preview-panel-body')
    const frame = body.querySelector('iframe.html-frame')
    const host = body.querySelector('.preview-doc')
    const embed = body.querySelector('.html-embed')
    const bodyStyle = getComputedStyle(body)
    const embedStyle = getComputedStyle(embed)
    const frameRect = frame.getBoundingClientRect()
    const hostRect = host.getBoundingClientRect()
    return {
      overflowY: bodyStyle.overflowY,
      overflowX: bodyStyle.overflowX,
      scrollbarGutter: bodyStyle.scrollbarGutter,
      overscrollBehaviorY: bodyStyle.overscrollBehaviorY,
      embedOverflowY: embedStyle.overflowY,
      embedScrollHeight: embed.scrollHeight,
      embedClientHeight: embed.clientHeight,
      frameMeasured: frame.getAttribute('data-html-measured') === 'true',
      frameHeight: frameRect.height,
      frameWidth: frameRect.width,
      frameX: frameRect.x,
      hostWidth: hostRect.width,
      hostX: hostRect.x,
      bodyScrollHeight: body.scrollHeight,
      bodyScrollTop: body.scrollTop,
      docScrollWidth: document.documentElement.scrollWidth,
      docClientWidth: document.documentElement.clientWidth,
    }
  })()`)
}

interface Sample {
  bodyClientWidth: number
  bodyOffsetWidth: number
  bodyScrollHeight: number
  bodyScrollTop: number
  frameX: number | null
  frameWidth: number | null
  frameHeight: number | null
  hostX: number | null
  hostWidth: number | null
  embedScrollHeight: number | null
  embedClientHeight: number | null
}

async function stopOuterProbe(context: PageContext): Promise<Sample[]> {
  return await context.evaluate<Sample[]>(`(() => {
    window.__scrollProbe.active = false
    return window.__scrollProbe.samples
  })()`)
}

function uniqueCount(values: number[]): number {
  return new Set(values).size
}

function changeCount(values: number[]): number {
  let changes = 0
  for (let index = 1; index < values.length; index += 1) {
    if (values[index] !== values[index - 1]) changes += 1
  }
  return changes
}

function assertOuterLayout(outer: OuterFacts, viewport: Viewport): void {
  const label = viewport.label
  assert.equal(outer.overflowY, "auto", `${label} panel body is the vertical scroller`)
  assert.equal(outer.overflowX, "hidden", `${label} panel body clips horizontal overflow`)
  assert.equal(outer.scrollbarGutter, "stable", `${label} panel body reserves a stable scrollbar gutter`)
  assert.equal(outer.embedOverflowY, "hidden", `${label} html-embed opens no nested scroll box`)
  assert.ok(outer.embedScrollHeight <= outer.embedClientHeight, `${label} html-embed does not overflow`)
  assert.equal(outer.frameMeasured, true, `${label} frame reports measured height`)
  assert.ok(outer.frameHeight >= 6000, `${label} long preview measured ${outer.frameHeight}px tall`)
  assert.ok(outer.docScrollWidth <= outer.docClientWidth, `${label} document has no horizontal overflow`)
}

function assertInnerStable(
  before: InnerFacts,
  after: InnerFacts,
  probe: { ys: number[]; tops: number[]; bodyTops: number[] },
  viewport: Viewport,
): void {
  const label = viewport.label
  for (const [name, facts] of [["before", before], ["after", after]] as const) {
    assert.equal(facts.scrollY, 0, `${label} inner scrollY stays 0 ${name} scroll`)
    assert.equal(facts.rootOverflowY, "hidden", `${label} inner root hides vertical overflow`)
    assert.equal(facts.bodyOverflowY, "visible", `${label} inner body keeps vertical overflow visible`)
    assert.equal(facts.rootClientWidth, facts.innerWidth, `${label} inner root width matches viewport ${name} scroll`)
    assert.equal(facts.rootClientHeight, facts.innerHeight, `${label} inner root height matches viewport ${name} scroll`)
    assert.ok(facts.rootScrollWidth <= facts.rootClientWidth, `${label} inner root has no horizontal overflow ${name} scroll`)
  }
  if (viewport.mobile) {
    assert.equal(before.rootScrollWidth, before.rootClientWidth, `${label} break-word keeps the long token inside the frame`)
  }
  assert.ok(probe.ys.length > 0, `${label} inner sampler recorded frames`)
  assert.deepEqual(probe.ys.filter((value) => value !== 0), [], `${label} inner scrollY never moves during wheel scrolling`)
  assert.deepEqual(probe.tops.filter((value) => value !== 0), [], `${label} inner root scrollTop never moves`)
  assert.deepEqual(probe.bodyTops.filter((value) => value !== 0), [], `${label} inner body scrollTop never moves`)
}

function assertSamples(samples: Sample[], outer: OuterFacts, viewport: Viewport): void {
  const label = viewport.label
  assert.ok(samples.length > 5, `${label} probe recorded enough frames`)
  const widths = samples.map((sample) => sample.bodyClientWidth).filter((value) => value > 0)
  const offsets = samples.map((sample) => sample.bodyOffsetWidth).filter((value) => value > 0)
  assert.equal(uniqueCount(widths), 1, `${label} panel body clientWidth has one nonzero value: ${[...new Set(widths)].join(",")}`)
  assert.equal(uniqueCount(offsets), 1, `${label} panel body offsetWidth has one nonzero value: ${[...new Set(offsets)].join(",")}`)
  const frames = samples.filter((sample) => sample.frameWidth !== null && sample.hostWidth !== null && sample.frameWidth > 0)
  assert.ok(frames.length > 5, `${label} frames with a laid out iframe were sampled`)
  assert.equal(changeCount(frames.map((sample) => sample.frameWidth as number)), 0, `${label} iframe width never jumps`)
  assert.equal(changeCount(frames.map((sample) => sample.frameX as number)), 0, `${label} iframe x never jumps`)
  assert.equal(changeCount(frames.map((sample) => sample.hostWidth as number)), 0, `${label} content host width never jumps`)
  assert.equal(changeCount(frames.map((sample) => sample.hostX as number)), 0, `${label} content host x never jumps`)
  assert.ok(changeCount(samples.map((sample) => sample.bodyScrollHeight)) <= 2, `${label} scrollHeight changes at most twice`)
  const heights = frames.map((sample) => sample.frameHeight as number).filter((value) => value > 0)
  assert.ok(heights.length > 0, `${label} frame heights were sampled`)
  const maxHeight = Math.max(...heights)
  assert.ok(maxHeight <= outer.frameHeight + 1, `${label} frame height ${maxHeight} never overshoots final ${outer.frameHeight}px`)
  const scrollTops = samples.map((sample) => sample.bodyScrollTop)
  const maxScrollTop = Math.max(...scrollTops)
  const minScrollTop = Math.min(...scrollTops)
  assert.ok(maxScrollTop > 300, `${label} wheel down moved panel scrollTop to ${maxScrollTop}`)
  assert.ok(minScrollTop < maxScrollTop - 200, `${label} wheel up returned panel scrollTop toward the top`)
  assert.ok(outer.bodyScrollTop < maxScrollTop - 200, `${label} final scrollTop ${outer.bodyScrollTop} moved back up`)
}

async function assertPreviewBottomLands(devtools: Devtools, sessionId: string, context: PageContext, iframe: IframeContext, viewport: Viewport): Promise<void> {
  const label = viewport.label
  await context.evaluate(`(() => {
    const body = document.getElementById('preview-panel-body')
    body.scrollTop = body.scrollHeight
    return true
  })()`)
  await sleep(120)
  const outer = await context.evaluate<{ bodyScrollTop: number; maxScrollTop: number; frameBottom: number; bodyBottom: number; frameHeight: number; bodyScrollHeight: number }>(`(() => {
    const body = document.getElementById('preview-panel-body')
    const frame = body.querySelector('iframe.html-frame')
    const bodyRect = body.getBoundingClientRect()
    const frameRect = frame.getBoundingClientRect()
    return {
      bodyScrollTop: body.scrollTop,
      maxScrollTop: body.scrollHeight - body.clientHeight,
      frameBottom: frameRect.bottom,
      bodyBottom: bodyRect.bottom,
      frameHeight: frameRect.height,
      bodyScrollHeight: body.scrollHeight,
    }
  })()`)
  assert.ok(Math.abs(outer.bodyScrollTop - outer.maxScrollTop) <= 1, `${label} outer panel reaches its maximum scrollTop ${outer.maxScrollTop}`)
  assert.ok(Math.abs(outer.frameBottom - outer.bodyBottom) <= 1, `${label} the measured frame bottom lands on the panel body bottom`)
  const inner = await iframe.evaluate<{ innerHeight: number; rootClientHeight: number; footerBottom: number; bodyMarginBottom: number; bodyScrollHeight: number }>(`(() => {
    const footer = document.getElementById('preview-footer')
    const root = document.documentElement
    const body = document.body
    const rect = footer.getBoundingClientRect()
    return {
      innerHeight: window.innerHeight,
      rootClientHeight: root.clientHeight,
      footerBottom: rect.bottom,
      bodyMarginBottom: parseFloat(getComputedStyle(body).marginBottom) || 0,
      bodyScrollHeight: body.scrollHeight,
    }
  })()`)
  assert.ok(inner.footerBottom <= inner.rootClientHeight, `${label} preview footer bottom ${inner.footerBottom} stays inside the visible frame height ${inner.rootClientHeight}`)
  assert.ok(inner.footerBottom <= inner.innerHeight, `${label} preview footer bottom stays inside the frame viewport`)
  assert.ok(
    inner.rootClientHeight - inner.footerBottom >= inner.bodyMarginBottom - 1,
    `${label} the report keeps its ${inner.bodyMarginBottom}px bottom breathing room below the footer`,
  )
}

async function verifyViewport(devtools: Devtools, url: string, viewport: Viewport): Promise<void> {
  const from = devtools.events.length
  const session = await openPage(devtools, url, viewport)
  try {
    const context = session.context
    await openPreview(context)
    await waitSettled(context)
    await context.waitFor(`getComputedStyle(document.getElementById('preview-panel')).transform === 'none'`)
    await sleep(100)
    await startOuterProbe(context)
    const iframe = await attachIframe(devtools, session.targetId)
    const innerBefore = await iframe.evaluate<InnerFacts>(INNER_FACTS_EXPRESSION)
    await startInnerProbe(iframe)
    await scrollDownUp(devtools, session.sessionId, context)
    await sleep(120)
    const samples = await stopOuterProbe(context)
    const innerAfter = await iframe.evaluate<InnerFacts>(INNER_FACTS_EXPRESSION)
    const innerProbe = await stopInnerProbe(iframe)
    const outer = await readOuter(context)
    assertOuterLayout(outer, viewport)
    assertInnerStable(innerBefore, innerAfter, innerProbe, viewport)
    assertSamples(samples, outer, viewport)
    await assertPreviewBottomLands(devtools, session.sessionId, context, iframe, viewport)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${viewport.label} console has errors`)
  } finally {
    await devtools.send("Target.closeTarget", { targetId: session.targetId })
  }
}

test("preview long page scrolls in one stable surface and lands its footer at desktop and mobile widths", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-preview-scroll-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-preview-scroll-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-preview-scroll-chrome-"))
  let running: RunningServer | null = null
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
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  )
  try {
    await mkdir(path.join(workspace, ".previews"), { recursive: true })
    await writeFile(path.join(workspace, ".previews", "long-scroll.html"), longPage())
    await writeFile(path.join(workspace, ".previews", "viewport-shell.html"), viewportPage("Viewport shell A", "#0b5fff", 24))
    await writeFile(path.join(workspace, ".previews", "viewport-shell-b.html"), viewportPage("Viewport shell B", "#b45309", 16))
    running = await startServer({
      root,
      agent: "preview-scroll-e2e",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
    })
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${running.port}/`
    for (const viewport of VIEWPORTS) await verifyViewport(devtools, url, viewport)
    for (const viewport of [VIEWPORTS[0], VIEWPORTS[2]]) await verifyViewportLocked(devtools, url, viewport)
  } finally {
    chrome.kill("SIGTERM")
    await Promise.race([new Promise((resolve) => chrome.once("exit", () => resolve(true))), sleep(5_000)])
    if (chrome.exitCode === null) chrome.kill("SIGKILL")
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})

interface LockedFacts {
  frameHeight: number
  frameWidth: number
  frameSandbox: string | null
  frameMeasured: string | null
  bodyHeight: number
  innerHeight: number
  headHeight: number
  mainHeight: number
  footHeight: number
  footBottom: number
  mainClientHeight: number
  mainScrollHeight: number
  mainMaxScroll: number
  mainScrollTop: number
  endVisible: boolean
  ready: string | null
  parentAccess: string | null
  storage: string | null
  text: string
}

async function readLocked(devtools: Devtools, parentId: string, context: PageContext): Promise<LockedFacts> {
  const outer = await context.evaluate<{ frameHeight: number; frameWidth: number; frameSandbox: string | null; frameMeasured: string | null; bodyHeight: number }>(`(() => {
    const body = document.getElementById('preview-panel-body')
    const frame = body.querySelector('iframe.html-frame')
    const rect = frame.getBoundingClientRect()
    const bodyRect = body.getBoundingClientRect()
    return {
      frameHeight: rect.height,
      frameWidth: rect.width,
      frameSandbox: frame.getAttribute('sandbox'),
      frameMeasured: frame.getAttribute('data-html-measured'),
      bodyHeight: bodyRect.height,
    }
  })()`)
  const iframe = await attachIframe(devtools, parentId)
  const inner = await iframe.evaluate<{ innerHeight: number; headHeight: number; mainHeight: number; footHeight: number; footBottom: number; mainClientHeight: number; mainScrollHeight: number; mainMaxScroll: number; mainScrollTop: number; endVisible: boolean; ready: string | null; parentAccess: string | null; storage: string | null; text: string }>(`(() => {
    const head = document.getElementById('shell-head').getBoundingClientRect()
    const main = document.getElementById('shell-scroll')
    const foot = document.getElementById('shell-foot').getBoundingClientRect()
    const end = document.getElementById('shell-end')
    const mainRect = main.getBoundingClientRect()
    main.scrollTop = main.scrollHeight
    const endRect = end.getBoundingClientRect()
    const out = {
      innerHeight: window.innerHeight,
      headHeight: head.height,
      mainHeight: mainRect.height,
      footHeight: foot.height,
      footBottom: foot.bottom,
      mainClientHeight: main.clientHeight,
      mainScrollHeight: main.scrollHeight,
      mainMaxScroll: main.scrollHeight - main.clientHeight,
      mainScrollTop: main.scrollTop,
      endVisible: endRect.top >= mainRect.top - 1 && endRect.bottom <= mainRect.bottom + 1,
      ready: main.getAttribute('data-ready'),
      parentAccess: document.getElementById('shell-head').getAttribute('data-parent'),
      storage: document.getElementById('shell-head').getAttribute('data-storage'),
      text: document.body.innerText,
    }
    main.scrollTop = 0
    return out
  })()`)
  return { ...outer, ...inner }
}

async function verifyViewportLocked(devtools: Devtools, url: string, viewport: Viewport): Promise<void> {
  const from = devtools.events.length
  const session = await openPage(devtools, url, viewport)
  try {
    const context = session.context
    const verify = async (title: string): Promise<LockedFacts> => {
      await waitSettled(context)
      await context.waitFor(`getComputedStyle(document.getElementById('preview-panel')).transform === 'none'`)
      await sleep(100)
      const facts = await readLocked(devtools, session.targetId, context)
      const label = viewport.label
      assert.equal(facts.frameSandbox, "allow-scripts", `${label} locked preview keeps the exact sandbox`)
      assert.equal(facts.frameMeasured, "true", `${label} locked preview reveals its frame`)
      assert.ok(facts.frameWidth > 300, `${label} locked preview spans the panel width`)
      assert.ok(Math.abs(facts.frameHeight - facts.bodyHeight) <= 1, `${label} locked preview fills the panel viewport ${facts.frameHeight}/${facts.bodyHeight}`)
      assert.equal(facts.innerHeight, Math.round(facts.frameHeight), `${label} inner viewport matches the panel room`)
      assert.ok(facts.headHeight > 20 && facts.mainHeight > 100 && facts.footHeight > 20, `${label} header, body and footer all have real boxes`)
      assert.ok(facts.footBottom <= facts.innerHeight + 1, `${label} locked footer stays inside the frame`)
      assert.ok(facts.mainMaxScroll > 100, `${label} locked body owns its scroll range (${facts.mainMaxScroll}px)`)
      assert.equal(facts.mainScrollTop, facts.mainMaxScroll, `${label} locked body scrolls to the end`)
      assert.equal(facts.endVisible, true, `${label} the last row lands inside the locked body viewport`)
      assert.equal(facts.ready, "true", `${label} inline script ran inside the sandbox`)
      assert.equal(facts.parentAccess, "blocked", `${label} the opaque origin keeps parent access closed`)
      assert.equal(facts.storage, "yes:yes", `${label} sandboxed storage stays usable in memory`)
      assert.ok(facts.text.includes(title), `${label} title text is present`)
      assert.ok(facts.text.includes("End of " + title), `${label} end text is present`)
      return facts
    }
    await openPreview(context, "viewport-shell.html")
    const opened = await verify("Viewport shell A")
    if (viewport.mobile) {
      await context.evaluate(`(() => { document.getElementById('preview-max').click(); return true })()`)
      await context.waitFor(`document.getElementById('preview-panel').classList.contains('is-max')`)
      await sleep(150)
      const expanded = await verify("Viewport shell A")
      assert.ok(expanded.bodyHeight > opened.bodyHeight + 40, `${viewport.label} fullscreen grows the sheet room`)
      assert.ok(Math.abs(expanded.frameHeight - expanded.bodyHeight) <= 1, `${viewport.label} fullscreen frame follows the sheet room`)
      await context.evaluate(`(() => { document.getElementById('preview-max').click(); return true })()`)
      await context.waitFor(`!document.getElementById('preview-panel').classList.contains('is-max')`)
      await sleep(150)
      const restored = await verify("Viewport shell A")
      assert.ok(Math.abs(restored.frameHeight - restored.bodyHeight) <= 1, `${viewport.label} restored sheet frame follows the sheet room`)
    }
    await context.evaluate(`(() => { document.getElementById('preview-reload').click(); return true })()`)
    await context.waitFor(`Boolean(document.querySelector('#preview-panel-body iframe.html-frame'))`)
    await verify("Viewport shell A")
    await openPreview(context, "viewport-shell-b.html")
    await verify("Viewport shell B")
    await context.evaluate(`(() => { document.getElementById('preview-back').click(); return true })()`)
    await context.waitFor(`document.getElementById('preview-panel').hidden && !document.querySelector('.stage').classList.contains('has-preview')`)
    await openPreview(context, "viewport-shell.html")
    await verify("Viewport shell A")
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${viewport.label} locked preview logs no console, CSP or page errors`)
  } finally {
    await devtools.send("Target.closeTarget", { targetId: session.targetId })
  }
}

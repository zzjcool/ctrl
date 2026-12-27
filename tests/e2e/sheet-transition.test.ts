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

interface Devtools {
  send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>
  events: Array<{ method: string; params: Record<string, unknown> }>
  close: () => void
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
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
    await sleep(120)
  }
  throw new Error("headless chrome devtools did not answer")
}

function connect(socketUrl: string): Promise<Devtools> {
  return new Promise((resolve, reject) => {
    const events: Array<{ method: string; params: Record<string, unknown> }> = []
    let nextId = 0
    const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>()
    const socket = new WebSocket(socketUrl)
    socket.addEventListener("error", () => reject(new Error("devtools socket failed")), { once: true })
    socket.addEventListener("message", (event: MessageEvent) => {
      const raw = typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer).toString("utf8")
      const message = JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message?: string } }
      if (message.id === undefined) {
        if (message.method !== undefined) events.push({ method: message.method, params: message.params ?? {} })
        return
      }
      const entry = pending.get(message.id)
      if (entry === undefined) return
      pending.delete(message.id)
      if (message.error !== undefined) entry.reject(new Error(String(message.error.message ?? "devtools rejected")))
      else entry.resolve(message.result ?? {})
    })
    socket.addEventListener("open", () => {
      const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> => {
        const id = (nextId += 1)
        return new Promise((resolveCommand, rejectCommand) => {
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

interface Page {
  sessionId: string
  evaluate: <T>(expression: string) => Promise<T>
  waitFor: (expression: string, timeoutMs?: number) => Promise<void>
  close: () => Promise<void>
}

async function evaluateSession<T>(devtools: Devtools, sessionId: string, expression: string): Promise<T> {
  const reply = await devtools.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)
  if (reply.exceptionDetails !== undefined) throw new Error(`page evaluation failed: ${expression.slice(0, 120)}`)
  return (reply.result as { value?: T } | undefined)?.value as T
}

function errorsSince(devtools: Devtools, from: number): string[] {
  const errors: string[] = []
  for (const event of devtools.events.slice(from)) {
    if (event.method === "Runtime.exceptionThrown") errors.push(`exception: ${JSON.stringify(event.params.exceptionDetails)}`)
    if (event.method === "Runtime.consoleAPICalled" && event.params.type === "error") errors.push(`console: ${JSON.stringify(event.params.args)}`)
    if (event.method === "Log.entryAdded") {
      const entry = event.params.entry as { level?: string; text?: string } | undefined
      if (entry?.level === "error") errors.push(`log: ${entry.text}`)
    }
  }
  return errors
}

async function openPage(devtools: Devtools, url: string, width: number, height: number, mobile: boolean, reduced = false): Promise<Page> {
  const created = await devtools.send("Target.createTarget", { url: "about:blank" })
  const targetId = String(created.targetId ?? "")
  const attached = await devtools.send("Target.attachToTarget", { targetId, flatten: true })
  const sessionId = String(attached.sessionId ?? "")
  await devtools.send("Runtime.enable", {}, sessionId)
  await devtools.send("Page.enable", {}, sessionId)
  await devtools.send("Log.enable", {}, sessionId)
  await devtools.send(
    "Emulation.setDeviceMetricsOverride",
    { width, height, deviceScaleFactor: mobile ? 3 : 1, mobile },
    sessionId,
  )
  if (mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId)
  const features = [{ name: "prefers-reduced-motion", value: reduced ? "reduce" : "no-preference" }]
  if (mobile) features.push({ name: "hover", value: "none" }, { name: "pointer", value: "coarse" })
  else features.push({ name: "hover", value: "hover" }, { name: "pointer", value: "fine" })
  await devtools.send("Emulation.setEmulatedMedia", { media: "", features }, sessionId)
  const evaluate = <T>(expression: string): Promise<T> => evaluateSession<T>(devtools, sessionId, expression)
  const waitFor = async (expression: string, timeoutMs = 15_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await evaluate<boolean>(`Boolean(${expression})`)) return
      await sleep(80)
    }
    throw new Error(`page never satisfied ${expression}`)
  }
  await devtools.send("Page.navigate", { url }, sessionId)
  await waitFor(`!document.getElementById('timeline')?.classList.contains('is-booting')`)
  await sleep(350)
  return {
    sessionId,
    evaluate,
    waitFor,
    close: async () => {
      await devtools.send("Target.closeTarget", { targetId })
    },
  }
}

interface Frame {
  t: number
  panelOpen: boolean
  aside: { y: number; transform: string; visibility: string; transition: string }
  backdrop: { opacity: number; visibility: string; pointerEvents: string; display: string; transition: string }
  preview: { hidden: boolean; transform: string; visibility: string; pointerEvents: string; transition: string; y: number; h: number }
  hitTop: string
  overflow: number
  page: { x: number; y: number; w: number; h: number }
  scrollY: number
}

interface MeasuredFrame extends Frame {
  dt: number
}

const MEASURE = `(action, duration) => (async () => {
  const read = () => {
    const box = (id) => {
      const el = document.getElementById(id)
      const r = el.getBoundingClientRect()
      const cs = getComputedStyle(el)
      return { y: r.y, h: r.height, x: r.x, w: r.width, transform: cs.transform, visibility: cs.visibility, transition: cs.transition, opacity: Number(cs.opacity), pointerEvents: cs.pointerEvents, display: cs.display, hidden: el.hidden }
    }
    const a = box('aside')
    const b = box('panel-backdrop')
    const p = box('preview-panel')
    const el = document.elementFromPoint(195, 80)
    const page = document.querySelector('.page').getBoundingClientRect()
    return {
      t: performance.now(),
      panelOpen: document.body.classList.contains('panel-open'),
      aside: { y: a.y, transform: a.transform, visibility: a.visibility, transition: a.transition },
      backdrop: { opacity: b.opacity, visibility: b.visibility, pointerEvents: b.pointerEvents, display: b.display, transition: b.transition },
      preview: { hidden: p.hidden, transform: p.transform, visibility: p.visibility, pointerEvents: p.pointerEvents, transition: p.transition, y: p.y, h: p.h },
      hitTop: el ? (el.id || el.className || el.tagName) : '',
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      page: { x: page.x, y: page.y, w: page.width, h: page.height },
      scrollY: window.scrollY,
    }
  }
  const frames = []
  let stop = false
  const tick = () => {
    if (stop) return
    frames.push(read())
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  if (action === 'preview-open') {
    const trigger = document.createElement('button')
    trigger.hidden = true
    document.body.appendChild(trigger)
    window.__previewTrigger = trigger
    const mod = await import('/preview.js')
    window.__clickAt = performance.now()
    await mod.openPreview('sheet-demo.html', trigger)
  } else {
    window.__clickAt = performance.now()
    if (action === 'open') document.getElementById('panel-toggle').click()
    else if (action === 'close') document.getElementById('side-close').click()
    else if (action === 'preview-close') document.getElementById('preview-back').click()
  }
  await new Promise((resolve) => setTimeout(resolve, duration))
  stop = true
  const clickAt = window.__clickAt
  return { clickAt, frames: frames.map((f) => ({ ...f, dt: f.t - clickAt })) }
})()`

function parseTranslateY(transform: string): number {
  if (transform === "none" || transform === "") return 0
  const match = /^matrix\(([^)]+)\)$/.exec(transform)
  if (match === null) return Number.NaN
  const parts = match[1].split(",").map((part) => Number(part.trim()))
  return parts[5] ?? Number.NaN
}

function assertRailOpen(theme: string, initial: Frame, open: { clickAt: number; frames: MeasuredFrame[] }): number {
  const openFrames = open.frames.filter((frame) => frame.dt >= 0)
  const openMid = openFrames.filter((frame) => frame.aside.y > 170 && frame.aside.y < 849)
  const openFade = openFrames.filter((frame) => frame.backdrop.opacity > 0.04 && frame.backdrop.opacity < 0.96)
  assert.ok(openMid.length >= 4, `${theme}: rail sheet open has ${openMid.length} intermediate frames`)
  assert.ok(openFade.length >= 4, `${theme}: scrim open fades through ${openFade.length} frames`)
  const openEnd = openFrames[openFrames.length - 1]
  assert.ok(openEnd !== undefined)
  assert.equal(openEnd.panelOpen, true)
  assert.ok(Math.abs(openEnd.aside.y - 168.81) < 1, `${theme}: open sheet rests at ${openEnd.aside.y}`)
  assert.equal(openEnd.aside.visibility, "visible")
  assert.equal(openEnd.backdrop.opacity, 1)
  assert.equal(openEnd.backdrop.visibility, "visible")
  assert.equal(openEnd.backdrop.pointerEvents, "auto")
  assert.equal(openEnd.overflow, 0)
  assert.equal(openEnd.scrollY, initial.scrollY)
  assert.deepEqual(openEnd.page, initial.page, `${theme}: opening the fixed sheet shifts no layout`)
  const openDuration = openMid.map((frame) => frame.dt)
  const lastOpen = openDuration.at(-1)
  assert.ok(typeof lastOpen === "number" && lastOpen >= 80, `${theme}: the open slide spans real time`)
  return lastOpen
}

function assertRailClose(theme: string, initial: Frame, openDuration: number, close: { clickAt: number; frames: MeasuredFrame[] }): void {
  const closeFrames = close.frames.filter((frame) => frame.dt >= 0)
  const closeMid = closeFrames.filter((frame) => frame.aside.y > 170 && frame.aside.y < 849)
  const closeFade = closeFrames.filter((frame) => frame.backdrop.opacity > 0.04 && frame.backdrop.opacity < 0.96)
  assert.ok(closeMid.length >= 2, `${theme}: rail sheet close has ${closeMid.length} intermediate frames`)
  assert.ok(closeFade.length >= 2, `${theme}: scrim close fades through ${closeFade.length} frames`)
  const closeEnd = closeFrames[closeFrames.length - 1]
  assert.ok(closeEnd !== undefined)
  assert.equal(closeEnd.panelOpen, false)
  assert.equal(closeEnd.aside.visibility, "hidden")
  assert.equal(closeEnd.backdrop.visibility, "hidden")
  assert.equal(closeEnd.backdrop.opacity, 0)
  assert.equal(closeEnd.backdrop.pointerEvents, "none")
  assert.notEqual(closeEnd.hitTop, "panel-backdrop", `${theme}: the scrim is gone after the close`)
  assert.equal(closeEnd.overflow, 0)
  assert.equal(closeEnd.scrollY, initial.scrollY)
  const closeDurations = closeMid.map((frame) => frame.dt)
  const lastClose = closeDurations.at(-1)
  assert.ok(typeof lastClose === "number" && lastClose < openDuration, `${theme}: close finishes on the shorter clock`)
}

test("phone rail sheet and scrim transition on asymmetric clocks without layout shift", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-sheet-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-sheet-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-sheet-chrome-"))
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
  let running: RunningServer | null = null
  const devtools = await connect(await waitForSocket(port))
  try {
    await mkdir(path.join(workspace, ".previews"), { recursive: true })
    await writeFile(path.join(workspace, ".previews", "sheet-demo.html"), "<!doctype html><html><body><h1>Sheet demo</h1></body></html>")
    running = await startServer({
      root,
      agent: "sheet-transition-e2e",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
    })
    const url = `http://127.0.0.1:${running.port}/`
    for (const theme of ["light", "dark"]) {
      const page = await openPage(devtools, url, 390, 844, true)
      const from = devtools.events.length
      await page.evaluate(`(() => { document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)}); document.documentElement.setAttribute('data-theme-mode', ${JSON.stringify(theme)}); return true })()`)
      await sleep(120)
      const initial = await page.evaluate<Frame>(`(${MEASURE})('none', 0).then((r) => r.frames[0])`)
      assert.equal(initial.aside.visibility, "hidden")
      assert.equal(initial.backdrop.visibility, "hidden")
      assert.equal(initial.backdrop.opacity, 0)
      assert.equal(initial.backdrop.pointerEvents, "none")
      assert.notEqual(initial.hitTop, "panel-backdrop", `${theme}: the closed scrim does not take the pointer`)
      assert.equal(initial.overflow, 0)

      const open = await page.evaluate<{ clickAt: number; frames: MeasuredFrame[] }>(`(${MEASURE})('open', 520)`)
      const openDuration = assertRailOpen(theme, initial, open)
      const close = await page.evaluate<{ clickAt: number; frames: MeasuredFrame[] }>(`(${MEASURE})('close', 420)`)
      assertRailClose(theme, initial, openDuration, close)
      assert.equal(errorsSince(devtools, from).length, 0, errorsSince(devtools, from).join("\n"))
      await page.close()
    }
  } finally {
    devtools.close()
    chrome.kill("SIGTERM")
    await Promise.race([new Promise((resolve) => chrome.once("exit", () => resolve(true))), sleep(5_000)])
    if (chrome.exitCode === null) chrome.kill("SIGKILL")
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})

test("reduced motion opens and closes the sheet and scrim without intermediate frames", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-sheet-reduced-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-sheet-reduced-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-sheet-reduced-chrome-"))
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
  let running: RunningServer | null = null
  const devtools = await connect(await waitForSocket(port))
  try {
    const runningServer = await startServer({
      root,
      agent: "sheet-transition-reduced",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
    })
    running = runningServer
    const page = await openPage(devtools, `http://127.0.0.1:${runningServer.port}/`, 390, 844, true, true)
    const reduced = await page.evaluate<boolean>(`matchMedia('(prefers-reduced-motion: reduce)').matches`)
    assert.equal(reduced, true)
    const open = await page.evaluate<{ clickAt: number; frames: MeasuredFrame[] }>(`(${MEASURE})('open', 180)`)
    const openFrames = open.frames.filter((frame) => frame.dt >= 0)
    assert.equal(openFrames.filter((frame) => frame.aside.y > 171 && frame.aside.y < 849).length, 0, "reduced motion skips every slide frame")
    assert.equal(openFrames.filter((frame) => frame.backdrop.opacity > 0.02 && frame.backdrop.opacity < 0.98).length, 0, "reduced motion skips every scrim fade frame")
    const openEnd = openFrames[openFrames.length - 1]
    assert.ok(openEnd !== undefined)
    assert.equal(openEnd.panelOpen, true)
    assert.equal(openEnd.aside.visibility, "visible")
    assert.equal(openEnd.backdrop.opacity, 1)
    const openClock = await page.evaluate<{ aside: string; asideDelay: string; backdrop: string; backdropDelay: string }>(`(() => {
      const aside = getComputedStyle(document.getElementById('aside'))
      const backdrop = getComputedStyle(document.getElementById('panel-backdrop'))
      return { aside: aside.transitionDuration, asideDelay: aside.transitionDelay, backdrop: backdrop.transitionDuration, backdropDelay: backdrop.transitionDelay }
    })()`)
    for (const value of [openClock.aside, openClock.asideDelay, openClock.backdrop, openClock.backdropDelay]) {
      assert.ok(value.split(",").every((part) => part.trim() === "0s"), `reduced motion zeroes every clock and delay, got ${value}`)
    }
    const close = await page.evaluate<{ clickAt: number; frames: MeasuredFrame[] }>(`(${MEASURE})('close', 180)`)
    const closeFrames = close.frames.filter((frame) => frame.dt >= 0)
    assert.equal(closeFrames.filter((frame) => frame.aside.y > 171 && frame.aside.y < 849).length, 0, "reduced motion closes in one frame")
    assert.equal(closeFrames.filter((frame) => frame.backdrop.opacity > 0.02 && frame.backdrop.opacity < 0.98).length, 0, "reduced motion drops the scrim at once")
    const closeEnd = closeFrames[closeFrames.length - 1]
    assert.ok(closeEnd !== undefined)
    assert.equal(closeEnd.panelOpen, false)
    assert.equal(closeEnd.aside.visibility, "hidden")
    assert.equal(closeEnd.backdrop.visibility, "hidden")
    await page.close()
  } finally {
    devtools.close()
    chrome.kill("SIGTERM")
    await Promise.race([new Promise((resolve) => chrome.once("exit", () => resolve(true))), sleep(5_000)])
    if (chrome.exitCode === null) chrome.kill("SIGKILL")
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})

async function assertPhonePreview(devtools: Devtools, url: string): Promise<void> {
  const phone = await openPage(devtools, url, 390, 844, true)
  const open = await phone.evaluate<{ clickAt: number; frames: MeasuredFrame[] }>(`(${MEASURE})('preview-open', 520)`)
  const openFrames = open.frames.filter((frame) => frame.dt >= 0)
  const openMoving = openFrames.filter((frame) => !frame.preview.hidden && frame.preview.transform !== "none" && parseTranslateY(frame.preview.transform) > 0.5)
  assert.ok(openMoving.length >= 4, `preview sheet open has ${openMoving.length} translateY frames`)
  assert.ok(openMoving.every((frame) => Math.abs(frame.preview.transform.match(/matrix\(([^)]+)\)/)?.[1].split(",").map((part) => Number(part.trim()))[4] ?? 0) < 0.5), "preview sheet open never slides horizontally")
  const openEnd = openFrames[openFrames.length - 1]
  assert.ok(openEnd !== undefined)
  assert.equal(openEnd.preview.hidden, false)
  assert.equal(openEnd.preview.visibility, "visible")
  assert.equal(openEnd.preview.pointerEvents, "auto")
  assert.equal(openEnd.preview.transform, "none")
  assert.equal(openEnd.overflow, 0)
  const close = await phone.evaluate<{ clickAt: number; frames: MeasuredFrame[] }>(`(${MEASURE})('preview-close', 560)`)
  const closeFrames = close.frames.filter((frame) => frame.dt >= 0)
  const closeMoving = closeFrames.filter((frame) => !frame.preview.hidden && frame.preview.transform !== "none" && parseTranslateY(frame.preview.transform) > 0.5)
  assert.ok(closeMoving.length >= 2, `preview sheet close has ${closeMoving.length} translateY frames`)
  const closeEnd = closeFrames[closeFrames.length - 1]
  assert.ok(closeEnd !== undefined)
  assert.ok(closeEnd.preview.hidden, "preview sheet is hidden after the close finishes")
  assert.equal(closeEnd.preview.visibility, "hidden")
  assert.equal(closeEnd.preview.pointerEvents, "none")
  assert.equal(closeEnd.overflow, 0)
  assert.equal(await phone.evaluate<boolean>(`document.body.classList.contains('preview-sheet-open')`), false)
  await phone.close()
}

async function assertDesktopPreview(devtools: Devtools, url: string, theme: string): Promise<void> {
  const desktop = await openPage(devtools, url, 1280, 900, false)
  await desktop.evaluate(`(() => { document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)}); document.documentElement.setAttribute('data-theme-mode', ${JSON.stringify(theme)}); return true })()`)
  await sleep(80)
  const facts = await desktop.evaluate<{ backdrop: string; previewTransition: string; overflow: number; toggle: string; rail: string }>(`(() => {
    const backdrop = getComputedStyle(document.getElementById('panel-backdrop'))
    const panel = document.getElementById('preview-panel')
    const panelStyle = getComputedStyle(panel)
    return {
      backdrop: backdrop.display,
      previewTransition: panelStyle.transition,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      toggle: getComputedStyle(document.getElementById('panel-toggle')).display,
      rail: getComputedStyle(document.getElementById('aside')).position,
    }
  })()`)
  assert.equal(facts.backdrop, "none", `${theme}: desktop keeps the scrim off`)
  assert.match(facts.previewTransition, /transform 0\.22s/)
  assert.equal(facts.overflow, 0)
  assert.equal(facts.toggle, "none")
  assert.equal(facts.rail, "static")
  const opened = await desktop.evaluate<{ w: number; h: number; x: number; backdrop: string; transform: string; overflow: number }>(`(async () => {
    const trigger = document.createElement('button')
    trigger.hidden = true
    document.body.appendChild(trigger)
    const mod = await import('/preview.js')
    await mod.openPreview('sheet-demo.html', trigger)
    const panel = document.getElementById('preview-panel')
    const deadline = performance.now() + 1500
    while (performance.now() < deadline && getComputedStyle(panel).transform !== "none") await new Promise((resolve) => setTimeout(resolve, 20))
    const rect = panel.getBoundingClientRect()
    return {
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      x: Math.round(rect.x),
      backdrop: getComputedStyle(document.getElementById('panel-backdrop')).display,
      transform: getComputedStyle(panel).transform,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`)
  assert.equal(opened.w, 400, `${theme}: desktop preview keeps its 400px column`)
  assert.equal(opened.h, 900)
  assert.equal(opened.x, 880)
  assert.equal(opened.backdrop, "none")
  assert.equal(opened.transform, "none")
  assert.equal(opened.overflow, 0)
  await desktop.close()
}

test("phone preview sheet slides vertically both ways and desktop keeps its column and hidden scrim", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-sheet-preview-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-sheet-preview-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-sheet-preview-chrome-"))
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
  let running: RunningServer | null = null
  const devtools = await connect(await waitForSocket(port))
  try {
    await mkdir(path.join(workspace, ".previews"), { recursive: true })
    await writeFile(path.join(workspace, ".previews", "sheet-demo.html"), "<!doctype html><html><body><h1>Sheet demo</h1></body></html>")
    running = await startServer({
      root,
      agent: "sheet-transition-preview",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
    })
    const url = `http://127.0.0.1:${running.port}/`
    await assertPhonePreview(devtools, url)
    for (const theme of ["light", "dark"]) await assertDesktopPreview(devtools, url, theme)
  } finally {
    devtools.close()
    chrome.kill("SIGTERM")
    await Promise.race([new Promise((resolve) => chrome.once("exit", () => resolve(true))), sleep(5_000)])
    if (chrome.exitCode === null) chrome.kill("SIGKILL")
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})

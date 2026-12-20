import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { CHROME_PATH } from "../../src/web/experience.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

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

interface Devtools {
  send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>
  events: Array<{ method: string; params: Record<string, unknown> }>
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
      const send = async (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> => {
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

type Session = { sessionId: string; targetId: string; context: PageContext }

interface PageContext {
  devtools: Devtools
  sessionId: string
  evaluate: <T>(expression: string) => Promise<T>
  waitFor: (expression: string, timeoutMs?: number) => Promise<void>
  click: (x: number, y: number, touch: boolean) => Promise<void>
  hover: (x: number, y: number) => Promise<void>
}

function pageContext(devtools: Devtools, sessionId: string): PageContext {
  const evaluate = async <T>(expression: string): Promise<T> => {
    const reply = await devtools.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)
    if (reply.exceptionDetails !== undefined) throw new Error(`page evaluation failed: ${expression}`)
    return (reply.result as { value?: T } | undefined)?.value as T
  }
  const waitFor = async (expression: string, timeoutMs = 15_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await evaluate<boolean>(`Boolean(${expression})`)) return
      await sleep(100)
    }
    throw new Error(`page never satisfied ${expression}`)
  }
  const hover = async (x: number, y: number): Promise<void> => {
    await devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId)
    await sleep(120)
  }
  const click = async (x: number, y: number, touch: boolean): Promise<void> => {
    if (touch) {
      await devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }, sessionId)
      await devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, sessionId)
    } else {
      await devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, sessionId)
      await devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, sessionId)
    }
    await sleep(120)
  }
  return { devtools, sessionId, evaluate, waitFor, click, hover }
}

async function openPage(devtools: Devtools, url: string, width: number, height: number, mobile: boolean): Promise<Session> {
  const created = await devtools.send("Target.createTarget", { url: "about:blank" })
  const targetId = String(created.targetId ?? "")
  const attached = await devtools.send("Target.attachToTarget", { targetId, flatten: true })
  const sessionId = String(attached.sessionId ?? "")
  await devtools.send("Runtime.enable", {}, sessionId)
  await devtools.send("Page.enable", {}, sessionId)
  await devtools.send("Log.enable", {}, sessionId)
  await devtools.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile }, sessionId)
  if (mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId)
  const features = mobile
    ? [{ name: "hover", value: "none" }, { name: "pointer", value: "coarse" }]
    : [{ name: "hover", value: "hover" }, { name: "pointer", value: "fine" }]
  await devtools.send("Emulation.setEmulatedMedia", { media: "", features }, sessionId)
  const context = pageContext(devtools, sessionId)
  await devtools.send("Page.navigate", { url }, sessionId)
  await context.waitFor(`document.querySelector('[data-work-open="settings"]')`)
  await context.waitFor(`!document.getElementById('timeline').classList.contains('is-booting')`)
  await sleep(150)
  await context.evaluate(`(() => { const b = document.querySelector('[data-work-open="settings"]'); b.click(); return true })()`)
  await context.waitFor(`document.querySelectorAll('.setting-row:not(.is-skeleton)').length > 0`)
  await context.waitFor(`!document.querySelector('[data-work-page="settings"]').hidden`)
  await sleep(250)
  return { sessionId, targetId, context }
}

async function rectOf(context: PageContext, selector: string): Promise<{ left: number; top: number; right: number; bottom: number; width: number; height: number }> {
  return await context.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) throw new Error("missing settings node")
    const box = node.getBoundingClientRect()
    return { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height }
  })()`)
}

async function measureOverflow(context: PageContext): Promise<{ doc: number; body: number; rows: number; wide: number[] }> {
  return await context.evaluate(`(() => {
    const doc = document.documentElement.scrollWidth - document.documentElement.clientWidth
    const body = document.body.scrollWidth - document.body.clientWidth
    const rows = Math.max(0, ...Array.from(document.querySelectorAll('.setting-row')).map((row) => row.scrollWidth - row.clientWidth))
    const wide = []
    for (const node of document.querySelectorAll('.settings-panel, .settings-body, .work-body')) {
      if (node.scrollWidth - node.clientWidth > 1) wide.push(node.className)
    }
    return { doc, body, rows, wide }
  })()`)
}

function consoleErrors(events: Array<{ method: string; params: Record<string, unknown> }>): string[] {
  const errors: string[] = []
  for (const event of events) {
    if (event.method === "Runtime.exceptionThrown") errors.push(`exception: ${JSON.stringify(event.params.exceptionDetails)}`)
    if (event.method === "Runtime.consoleAPICalled" && event.params.type === "error") errors.push(`console: ${JSON.stringify(event.params.args)}`)
    if (event.method === "Log.entryAdded") {
      const entry = event.params.entry as { level?: string; text?: string } | undefined
      if (entry?.level === "error") errors.push(`log: ${entry.text}`)
    }
  }
  return errors
}

async function checkLayoutAndPlaceholder(context: PageContext, width: number): Promise<void> {
  await context.evaluate(`(() => {
    const group = document.querySelector('.settings-group[data-block="observe"]')
    if (group) group.scrollIntoView({ block: 'start' })
    return true
  })()`)
  await sleep(160)
  const overflow = await measureOverflow(context)
  assert.equal(overflow.doc, 0, `${width}px document overflows horizontally by ${overflow.doc}px`)
  assert.equal(overflow.body, 0, `${width}px body overflows horizontally by ${overflow.body}px`)
  assert.equal(overflow.rows, 0, `${width}px settings rows overflow horizontally by ${overflow.rows}px`)
  assert.deepEqual(overflow.wide, [], `${width}px settings containers overflow horizontally: ${overflow.wide.join(", ")}`)

  const facts = await context.evaluate<{
    meta: number
    tooltip: number
    bounds: string
    fallback: string
    placeholder: string
    value: string
    shown: boolean
  }>(`(() => {
    const row = document.querySelector('[data-key="observeMaxWorktrees"]')
    const input = row.querySelector('.setting-input')
    return {
      meta: document.querySelectorAll('.setting-meta').length,
      tooltip: document.querySelectorAll('.setting-notes-wrap[role="tooltip"]').length,
      bounds: row.querySelector('.setting-bounds')?.textContent ?? '',
      fallback: row.querySelector('.setting-default')?.textContent ?? '',
      placeholder: input.placeholder,
      value: input.value,
      shown: input.matches(':placeholder-shown')
    }
  })()`)
  assert.equal(facts.meta, 0, `${width}px keeps no standalone meta line`)
  assert.ok(facts.tooltip >= 5, `${width}px every observe row carries a tooltip layer`)
  assert.match(facts.bounds, /0 – 999 个/, `${width}px tooltip carries the range and unit`)
  assert.match(facts.fallback, /默认 \d+/, `${width}px tooltip carries the default`)
  assert.match(facts.placeholder, /^0 – 999 个 · 默认 \d+$/, `${width}px empty-input placeholder carries range and default`)
  assert.equal(facts.shown, false, `${width}px a filled input hides its placeholder`)
  const cleared = await context.evaluate<boolean>(`(() => {
    const input = document.querySelector('[data-key="observeMaxWorktrees"] .setting-input')
    const original = input.value
    input.value = ''
    input.dispatchEvent(new Event('input', { bubbles: true }))
    const shown = input.matches(':placeholder-shown')
    input.value = original
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return shown
  })()`)
  assert.equal(cleared, true, `${width}px an empty input shows its placeholder`)
}

async function checkTooltipTrigger(devtools: Devtools, session: Session, width: number, mobile: boolean): Promise<void> {
  const context = session.context
  const rowSelector = '[data-key="observeMaxWorktrees"]'
  const labelRect = await rectOf(context, `${rowSelector} .setting-label`)
  const inputRect = await rectOf(context, `${rowSelector} .setting-input`)
  const x = labelRect.left + labelRect.width / 2
  const y = labelRect.top + labelRect.height / 2
  if (mobile) await context.click(x, y, true)
  else await context.hover(x, y)
  const opened = await context.evaluate<{ hidden: boolean; text: string; rect: { left: number; top: number; right: number; bottom: number }; viewport: { w: number; h: number } }>(`(() => {
    const wrap = document.querySelector('[data-key="observeMaxWorktrees"] .setting-notes-wrap')
    const box = wrap.getBoundingClientRect()
    return {
      hidden: wrap.hidden,
      text: wrap.textContent,
      rect: { left: box.left, top: box.top, right: box.right, bottom: box.bottom },
      viewport: { w: window.innerWidth, h: window.innerHeight }
    }
  })()`)
  assert.equal(opened.hidden, false, `${width}px ${mobile ? "tapping" : "hovering"} the label opens the tooltip`)
  assert.match(opened.text, /0 – 999 个/, `${width}px opened tooltip shows the range`)
  assert.match(opened.text, /默认 \d+/, `${width}px opened tooltip shows the default`)
  assert.ok(opened.rect.left >= 0 && opened.rect.right <= opened.viewport.w + 0.5, `${width}px tooltip stays inside the horizontal viewport: ${JSON.stringify(opened.rect)}`)
  assert.ok(opened.rect.top >= 0 && opened.rect.bottom <= opened.viewport.h + 0.5, `${width}px tooltip stays inside the vertical viewport: ${JSON.stringify(opened.rect)}`)
  const overlap = !(opened.rect.right <= inputRect.left || opened.rect.left >= inputRect.right || opened.rect.bottom <= inputRect.top || opened.rect.top >= inputRect.bottom)
  assert.equal(overlap, false, `${width}px tooltip does not cover its input`)
  if (mobile) {
    await context.click(x, y, true)
    assert.equal(await context.evaluate<boolean>(`document.querySelector('[data-key="observeMaxWorktrees"] .setting-notes-wrap').hidden`), true, `${width}px a second tap closes the tooltip`)
    return
  }
  await context.evaluate(`(() => { document.querySelector('[data-key="observeMaxWorktrees"] .setting-label').focus(); return true })()`)
  await sleep(100)
  assert.equal(await context.evaluate<boolean>(`!document.querySelector('[data-key="observeMaxWorktrees"] .setting-notes-wrap').hidden`), true, `${width}px keyboard focus opens the tooltip`)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, session.sessionId)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, session.sessionId)
  await sleep(100)
  assert.equal(await context.evaluate<boolean>(`document.querySelector('[data-key="observeMaxWorktrees"] .setting-notes-wrap').hidden`), true, `${width}px Escape closes the tooltip`)
}

async function checkBottomTooltip(context: PageContext, width: number, mobile: boolean): Promise<void> {
  await context.evaluate(`(() => {
    const rows = Array.from(document.querySelectorAll('.settings-group[data-block="observe"] .setting-row'))
    rows[rows.length - 1].scrollIntoView({ block: 'end' })
    return true
  })()`)
  await sleep(180)
  const label = await rectOf(context, '.settings-group[data-block="observe"] .setting-row:last-child .setting-label')
  const x = label.left + label.width / 2
  const y = label.top + label.height / 2
  if (mobile) await context.click(x, y, true)
  else await context.hover(x, y)
  const flipped = await context.evaluate<{ hidden: boolean; bottom: number; top: number; viewport: number }>(`(() => {
    const wrap = document.querySelector('.settings-group[data-block="observe"] .setting-row:last-child .setting-notes-wrap')
    const box = wrap.getBoundingClientRect()
    return { hidden: wrap.hidden, top: box.top, bottom: box.bottom, viewport: window.innerHeight }
  })()`)
  assert.equal(flipped.hidden, false, `${width}px bottom-row tooltip opens`)
  assert.ok(flipped.top >= 0 && flipped.bottom <= flipped.viewport + 0.5, `${width}px bottom-row tooltip stays inside the viewport`)
}

async function verifyViewport(devtools: Devtools, url: string, width: number, height: number, mobile: boolean): Promise<void> {
  const session = await openPage(devtools, url, width, height, mobile)
  await checkLayoutAndPlaceholder(session.context, width)
  await checkTooltipTrigger(devtools, session, width, mobile)
  await checkBottomTooltip(session.context, width, mobile)
  assert.deepEqual(consoleErrors(devtools.events), [], `${width}px console has errors`)
  await devtools.send("Target.closeTarget", { targetId: session.targetId })
}

test("the settings hints stay inline, reachable and inside the viewport at 1280 and 390", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-settings-hints-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-settings-hints-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-settings-hints-chrome-"))
  let running: RunningServer | null = null
  const port = await freePort()
  const chrome = spawn(
    CHROME_PATH,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  )
  try {
    running = await startServer({
      root,
      agent: "settings-hints",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
    })
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${running.port}/`
    await verifyViewport(devtools, url, 1280, 900, false)
    await verifyViewport(devtools, url, 390, 844, true)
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

import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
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

const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false, dpr: 1 }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }

interface SlowLlm {
  url: string
  requests(): number
  active(): number
  close(): Promise<void>
}

interface CancelEntry {
  viewport: Viewport
  scheme: "light" | "dark"
  locale: "zh-CN" | "en-US"
  label: string
}

interface CancelFrame {
  t: number
  panelHidden: boolean
  stop: { x: number; y: number; w: number; h: number } | null
  hitInStop: boolean
  title: string
  busy: string | null
  composer: string
}

interface CancelLog {
  aborts: Array<{ t: number; url: string; method: string; status: number | null; forwardedAt?: number; doneAt?: number }>
  frames: CancelFrame[]
  records: Array<{ t: number; type: string; target: string; targetInStop: boolean; hit: string; hitInStop: boolean; x: number | null; y: number | null }>
  recording: boolean
  abortDelay: number
}

function frame(id: number, delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({
    id: `chatcmpl-${id}`,
    object: "chat.completion.chunk",
    created: 1_700_000_000,
    model: "fake-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`
}

function startSlowLlm(): Promise<SlowLlm> {
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const live = new Set<ServerResponse>()
  let requests = 0
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end()
      return
    }
    request.resume()
    request.on("end", () => {
      requests += 1
      const id = requests
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      response.flushHeaders?.()
      live.add(response)
      response.on("close", () => live.delete(response))
      let index = 0
      const next = (): void => {
        if (response.destroyed || response.writableEnded) return
        index += 1
        if (index > 240) {
          response.write(frame(id, {}, "stop"))
          response.write("data: [DONE]\n\n")
          response.end()
          return
        }
        response.write(frame(id, { content: `流式片段${index} ` }))
        const timer = setTimeout(() => {
          timers.delete(timer)
          next()
        }, 80)
        timers.add(timer)
      }
      next()
    })
  })
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        requests: () => requests,
        active: () => live.size,
        close: async () => {
          for (const timer of timers) clearTimeout(timer)
          timers.clear()
          for (const response of live) response.destroy()
          live.clear()
          server.closeAllConnections()
          await new Promise<void>((done) => server.close(() => done()))
        },
      })
    })
  })
}

async function withServer(tag: string, run: (running: RunningServer, llm: SlowLlm, devtools: Devtools) => Promise<void>): Promise<void> {
  const llm = await startSlowLlm()
  const root = await mkdtemp(path.join(tmpdir(), `ctrl-${tag}-root-`))
  const workspace = await mkdtemp(path.join(tmpdir(), `ctrl-${tag}-work-`))
  const profile = await mkdtemp(path.join(tmpdir(), `ctrl-${tag}-chrome-`))
  const running = await startServer({
    root,
    agent: "cancel",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: {
      ...process.env,
      PI_DURABLE_API_KEY: "test-key",
      PI_DURABLE_BASE_URL: llm.url,
      PI_DURABLE_MODEL: "fake-model",
      CTRL_LLM_FIRST_TOKEN_TIMEOUT_MS: "600000",
      CTRL_LLM_STREAM_IDLE_TIMEOUT_MS: "600000",
    },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools = await connect(await waitForSocket(port))
  try {
    await run(running, llm, devtools)
  } finally {
    devtools.close()
    await closeChrome(chrome)
    await llm.close()
    await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
}

async function openLocalePage(devtools: Devtools, url: string, entry: CancelEntry): Promise<PageContext> {
  const reply = await fetch(`${url}/api/v1/settings`, {
    method: "POST",
    headers: { "content-type": "application/json", "accept-language": entry.locale },
    body: JSON.stringify({ values: { language: entry.locale } }),
  })
  assert.equal(reply.ok, true, await reply.text())
  const page = await openPage(devtools, url, entry.viewport, entry.scheme)
  const title = entry.locale === "en-US" ? "Stop" : "停止"
  await page.waitFor(`document.getElementById('stop-button').title === ${JSON.stringify(title)}`, 8_000)
  return page
}

async function instrument(page: PageContext, abortDelay: number): Promise<void> {
  await page.evaluate(`(() => {
    window.__cancel = { aborts: [], frames: [], records: [], recording: false, abortDelay: ${abortDelay} }
    const desc = (node) => {
      if (!node) return ""
      if (node === document.documentElement) return "html"
      return node.id ? "#" + node.id : (typeof node.className === "string" && node.className !== "" ? node.tagName.toLowerCase() + "." + node.className.split(/\\s+/).join(".") : node.tagName.toLowerCase())
    }
    const rectOf = (stop) => {
      if (!stop) return null
      const r = stop.getBoundingClientRect()
      return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) }
    }
    const sample = () => {
      const stop = document.getElementById("stop-button")
      const r = rectOf(stop)
      const hit = r ? document.elementFromPoint(r.x + r.w / 2, r.y + r.h / 2) : null
      if (window.__cancel.recording) {
        window.__cancel.frames.push({
          t: +performance.now().toFixed(1),
          panelHidden: document.getElementById("run-panel").hidden,
          stop: r,
          hitInStop: Boolean(stop && hit && (hit === stop || stop.contains(hit))),
          title: document.getElementById("status-title").textContent,
          busy: stop ? stop.getAttribute("aria-busy") : null,
          composer: document.getElementById("composer").className,
        })
      }
      requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
    for (const type of ["pointerdown", "pointerup", "click", "touchstart", "touchend"]) {
      document.addEventListener(type, (event) => {
        const stop = document.getElementById("stop-button")
        const r = stop ? stop.getBoundingClientRect() : null
        const point = event.touches?.[0] ?? event.changedTouches?.[0]
        const x = event.clientX ?? point?.clientX ?? null
        const y = event.clientY ?? point?.clientY ?? null
        const hit = x !== null && y !== null ? document.elementFromPoint(x, y) : null
        window.__cancel.records.push({
          t: +performance.now().toFixed(1),
          type,
          target: desc(event.target),
          targetInStop: Boolean(stop && (event.target === stop || stop.contains(event.target))),
          hit: desc(hit),
          hitInStop: Boolean(stop && hit && (hit === stop || stop.contains(hit))),
          x: x === null ? null : +x.toFixed(1),
          y: y === null ? null : +y.toFixed(1),
        })
      }, true)
    }
    const orig = window.fetch.bind(window)
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : (input && input.url) || ""
      const method = (init && init.method) || (input && input.method) || "GET"
      if (!url.includes("/abort")) return orig(input, init)
      const entry = { t: +performance.now().toFixed(1), url, method, status: null }
      window.__cancel.aborts.push(entry)
      await new Promise((resolve) => setTimeout(resolve, window.__cancel.abortDelay))
      entry.forwardedAt = +performance.now().toFixed(1)
      const response = await orig(input, init)
      entry.status = response.status
      entry.doneAt = +performance.now().toFixed(1)
      return response
    }
  })()`)
}

async function composeAndSend(devtools: Devtools, page: PageContext, text: string): Promise<void> {
  await page.evaluate(`document.getElementById('input').focus()`)
  await page.waitFor(`document.getElementById('composer').classList.contains('is-expanded')`, 5_000)
  await devtools.send("Input.insertText", { text }, page.sessionId)
  await page.waitFor(`document.getElementById('input').value === ${JSON.stringify(text)}`, 5_000)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, page.sessionId)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, page.sessionId)
}

async function waitStreaming(page: PageContext, llm: SlowLlm, entry: CancelEntry): Promise<void> {
  const writing = entry.locale === "en-US" ? "Generating" : "生成中"
  const deadline = Date.now() + 12_000
  while (Date.now() < deadline) {
    if (llm.active() > 0) {
      const ready = await page.evaluate<boolean>(`(() => {
        const panel = document.getElementById('run-panel')
        const stop = document.getElementById('stop-button')
        const title = document.getElementById('status-title')
        return !panel.hidden && Boolean(stop) && document.getElementById('composer').classList.contains('is-expanded') && title.textContent === ${JSON.stringify(writing)} && document.querySelector('.row-partial') !== null
      })()`)
      if (ready) return
    }
    await sleep(50)
  }
  throw new Error(`${entry.label}: stream never showed writing with an expanded composer`)
}

async function stopCenter(page: PageContext): Promise<{ x: number; y: number; w: number; h: number }> {
  return await page.evaluate<{ x: number; y: number; w: number; h: number }>(`(() => {
    const r = document.getElementById('stop-button').getBoundingClientRect()
    return { x: +(r.x + r.width / 2).toFixed(2), y: +(r.y + r.height / 2).toFixed(2), w: r.width, h: r.height }
  })()`)
}

async function mouseClick(devtools: Devtools, page: PageContext, x: number, y: number, holdMs: number): Promise<void> {
  await devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, page.sessionId)
  await devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, page.sessionId)
  await sleep(holdMs)
  await devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, page.sessionId)
}

async function touchTap(devtools: Devtools, page: PageContext, x: number, y: number, holdMs: number): Promise<void> {
  await devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, radiusX: 4, radiusY: 4, force: 1, id: 1 }] }, page.sessionId)
  await sleep(holdMs)
  await devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
}

async function snapshot(page: PageContext): Promise<{ title: string; busy: string | null; stopClass: string; composer: string; hidden: boolean; aborts: number; stop: { x: number; y: number; w: number; h: number }; hitInStop: boolean; focusVisible: boolean }> {
  return await page.evaluate(`(() => {
    const stop = document.getElementById("stop-button")
    const r = stop.getBoundingClientRect()
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    return {
      title: document.getElementById("status-title").textContent,
      busy: stop.getAttribute("aria-busy"),
      stopClass: stop.className,
      composer: document.getElementById("composer").className,
      hidden: document.getElementById("run-panel").hidden,
      aborts: window.__cancel.aborts.length,
      stop: { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) },
      hitInStop: Boolean(hit && (hit === stop || stop.contains(hit))),
      focusVisible: stop.matches(":focus-visible"),
    }
  })()`)
}

function assertStable(log: CancelLog, label: string): void {
  const visible = log.frames.filter((entry) => entry.stop !== null && entry.panelHidden === false)
  assert.ok(visible.length >= 8, `${label}: recorded ${visible.length} visible frames`)
  const first = visible[0]
  assert.ok(first?.stop)
  for (const entry of visible) {
    assert.ok(entry.stop)
    for (const field of ["x", "y", "w", "h"] as const) {
      assert.ok(Math.abs(entry.stop[field] - first.stop[field]) <= 0.05, `${label}: stop ${field} drifted from ${first.stop[field]} to ${entry.stop[field]} while visible`)
    }
    assert.equal(entry.hitInStop, true, `${label}: stop center stays the top hit target in every frame`)
  }
  for (const entry of log.records) {
    assert.equal(entry.targetInStop, true, `${label}: ${entry.type} target stays inside stop, got ${entry.target}`)
    assert.equal(entry.hitInStop, true, `${label}: ${entry.type} hit test stays inside stop, got ${entry.hit} at ${entry.x},${entry.y}`)
  }
  assert.ok(log.records.some((entry) => entry.type === "click"), `${label}: the real press produced a click`)
}

async function verifyStopping(page: PageContext, entry: CancelEntry, initial: { x: number; y: number; w: number; h: number }): Promise<void> {
  const expected = entry.locale === "en-US" ? "Stopping" : "正在停止"
  const facts = await snapshot(page)
  assert.equal(facts.hidden, false, `${entry.label}: panel still visible while abort is pending`)
  assert.equal(facts.title, expected, `${entry.label}: title flips to the stopping copy immediately`)
  assert.equal(facts.busy, "true", `${entry.label}: stop reports aria-busy while aborting`)
  assert.match(facts.stopClass, /is-aborting/, `${entry.label}: stop takes the aborting class`)
  assert.match(facts.composer, /is-expanded/, `${entry.label}: composer stays expanded around the stop button`)
  assert.equal(facts.aborts, 1, `${entry.label}: the first click sent one abort request`)
  assert.equal(facts.hitInStop, true, `${entry.label}: the stop center still hits the button`)
  assert.equal(facts.focusVisible, false, `${entry.label}: a pointer press does not paint the keyboard focus ring on stop`)
  const before = { x: initial.x - initial.w / 2, y: initial.y - initial.h / 2, w: initial.w, h: initial.h }
  for (const field of ["x", "y", "w", "h"] as const) {
    assert.ok(Math.abs(facts.stop[field] - before[field]) <= 0.05, `${entry.label}: stop ${field} stays fixed while abort is pending`)
  }
}

async function waitStopped(page: PageContext, running: RunningServer, llm: SlowLlm, label: string, requestsBefore: number): Promise<void> {
  await page.waitFor(`document.getElementById('run-panel').hidden === true`, 8_000)
  await page.waitFor(`window.__cancel.aborts.length === 1 && window.__cancel.aborts.every((entry) => entry.status === 200)`, 5_000)
  await page.waitFor(`document.querySelector('.row-error') !== null`, 5_000)
  await page.waitFor(`document.querySelector('.row-partial') === null`, 5_000)
  const deadline = Date.now() + 5_000
  while (llm.active() > 0 && Date.now() < deadline) await sleep(50)
  assert.equal(llm.active(), 0, `${label}: upstream stream stopped`)
  assert.equal(llm.requests(), requestsBefore + 1, `${label}: cancel triggers no retry`)
  const data = (await (await fetch(`${running.url}/api/v1/agent/events?since=0&view=conversation`)).json()) as {
    turn?: { running?: boolean }
    events?: Array<{ type?: string; data?: { message?: string } }>
  }
  assert.equal(data.turn?.running, false, `${label}: backend turn is no longer running`)
  assert.ok((data.events ?? []).some((event) => event.type === "error" && /turn aborted by the user/i.test(String(event.data?.message ?? ""))), `${label}: backend persisted the abort error`)
  const final = await page.evaluate<{ inputDisabled: boolean; inputReadOnly: boolean; sendDisabled: boolean; errors: string[]; partial: boolean; text: string }>(`(() => {
    const input = document.getElementById('input')
    const send = document.getElementById('send')
    return {
      inputDisabled: input.disabled,
      inputReadOnly: input.readOnly,
      sendDisabled: send.disabled,
      errors: Array.from(document.querySelectorAll('.row-error')).map((node) => node.textContent || ''),
      partial: document.querySelector('.row-partial') !== null,
      text: document.getElementById('timeline').textContent || '',
    }
  })()`)
  assert.equal(final.inputDisabled, false, `${label}: input is editable after cancel`)
  assert.equal(final.inputReadOnly, false, `${label}: input is not read-only after cancel`)
  assert.equal(final.sendDisabled, false, `${label}: send is enabled after cancel`)
  assert.ok(final.errors.some((text) => /turn aborted by the user/i.test(text)), `${label}: timeline shows the abort error`)
  assert.equal(final.partial, false, `${label}: partial bubble is cleared after cancel`)
  await sleep(250)
  const later = await page.evaluate<string>(`document.getElementById('timeline').textContent || ''`)
  assert.equal(later, final.text, `${label}: no stream delta lands after cancel settles`)
  assert.equal(await noOverflow(page), true, `${label}: page still fits the viewport`)
}

async function runMobileCase(devtools: Devtools, running: RunningServer, llm: SlowLlm, entry: CancelEntry): Promise<void> {
  const page = await openLocalePage(devtools, running.url, entry)
  const errorsFrom = devtools.events.length
  try {
    await instrument(page, 900)
    const requestsBefore = llm.requests()
    await composeAndSend(devtools, page, `触摸取消 ${entry.label}`)
    await waitStreaming(page, llm, entry)
    const initial = await stopCenter(page)
    await page.evaluate(`window.__cancel.recording = true`)
    await touchTap(devtools, page, initial.x, initial.y, 80)
    await sleep(100)
    await verifyStopping(page, entry, initial)
    await sleep(520)
    const mid = await snapshot(page)
    assert.equal(mid.hitInStop, true, `${entry.label}: stop center remains hittable after the fold window`)
    assert.equal(mid.hidden, false, `${entry.label}: abort still pending for the repeat tap`)
    await touchTap(devtools, page, initial.x, initial.y, 80)
    await sleep(80)
    const repeated = await snapshot(page)
    assert.equal(repeated.aborts, 1, `${entry.label}: repeat touch tap sends no duplicate abort`)
    await page.evaluate(`window.__cancel.recording = false`)
    await waitStopped(page, running, llm, entry.label, requestsBefore)
    const log = await page.evaluate<CancelLog>(`window.__cancel`)
    assertStable(log, entry.label)
    assert.deepEqual(consoleErrors(devtools.events, errorsFrom), [])
  } finally {
    await page.close()
  }
}

async function runDesktopCase(devtools: Devtools, running: RunningServer, llm: SlowLlm, entry: CancelEntry): Promise<void> {
  const page = await openLocalePage(devtools, running.url, entry)
  const errorsFrom = devtools.events.length
  try {
    await instrument(page, 900)
    const requestsBefore = llm.requests()
    await composeAndSend(devtools, page, `鼠标取消 ${entry.label}`)
    await waitStreaming(page, llm, entry)
    const initial = await stopCenter(page)
    await page.evaluate(`window.__cancel.recording = true`)
    await mouseClick(devtools, page, initial.x, initial.y, 650)
    await sleep(80)
    await verifyStopping(page, entry, initial)
    await sleep(120)
    const mid = await snapshot(page)
    assert.equal(mid.hitInStop, true, `${entry.label}: stop center remains hittable during a long press and pending abort`)
    await mouseClick(devtools, page, initial.x, initial.y, 30)
    await sleep(80)
    const repeated = await snapshot(page)
    assert.equal(repeated.aborts, 1, `${entry.label}: repeat click sends no duplicate abort`)
    await page.evaluate(`window.__cancel.recording = false`)
    await waitStopped(page, running, llm, entry.label, requestsBefore)
    const log = await page.evaluate<CancelLog>(`window.__cancel`)
    assertStable(log, entry.label)
    assert.deepEqual(consoleErrors(devtools.events, errorsFrom), [])
  } finally {
    await page.close()
  }
}

async function keyPress(devtools: Devtools, page: PageContext, key: string, code: string, keyCode: number, text?: string): Promise<void> {
  const down: Record<string, unknown> = { type: "keyDown", key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }
  if (text !== undefined) {
    down.text = text
    down.unmodifiedText = text
  }
  await devtools.send("Input.dispatchKeyEvent", down, page.sessionId)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }, page.sessionId)
}

async function runKeyboardCase(devtools: Devtools, running: RunningServer, llm: SlowLlm): Promise<void> {
  const entry: CancelEntry = { viewport: DESKTOP, scheme: "light", locale: "zh-CN", label: "keyboard" }
  const page = await openLocalePage(devtools, running.url, entry)
  const errorsFrom = devtools.events.length
  const requestsBefore = llm.requests()
  try {
    await instrument(page, 900)
    await composeAndSend(devtools, page, "键盘取消慢流")
    await waitStreaming(page, llm, entry)
    await page.evaluate(`document.getElementById("stop-button").focus()`)
    await keyPress(devtools, page, "Enter", "Enter", 13, "\r")
    await sleep(100)
    const stopping = await snapshot(page)
    assert.equal(stopping.hidden, false, "keyboard cancel keeps the panel until the server settles")
    assert.equal(stopping.title, "正在停止", "Enter shows the stopping title immediately")
    assert.equal(stopping.busy, "true", "Enter marks stop busy")
    assert.match(stopping.stopClass, /is-aborting/, "Enter paints the aborting state")
    assert.equal(stopping.aborts, 1, "Enter sends one abort")
    await keyPress(devtools, page, " ", "Space", 32, " ")
    await sleep(80)
    const repeated = await snapshot(page)
    assert.equal(repeated.aborts, 1, "Space while aborting sends no duplicate abort")
    await waitStopped(page, running, llm, entry.label, requestsBefore)
    assert.deepEqual(consoleErrors(devtools.events, errorsFrom), [])
  } finally {
    await page.close()
  }
}

const MOBILE_CASES: CancelEntry[] = [
  { viewport: MOBILE, scheme: "light", locale: "zh-CN", label: "390 light zh" },
  { viewport: MOBILE, scheme: "dark", locale: "zh-CN", label: "390 dark zh" },
  { viewport: MOBILE, scheme: "light", locale: "en-US", label: "390 light en" },
  { viewport: MOBILE, scheme: "dark", locale: "en-US", label: "390 dark en" },
]

const DESKTOP_CASES: CancelEntry[] = [
  { viewport: DESKTOP, scheme: "light", locale: "zh-CN", label: "1280 light zh" },
  { viewport: DESKTOP, scheme: "dark", locale: "zh-CN", label: "1280 dark zh" },
  { viewport: DESKTOP, scheme: "light", locale: "en-US", label: "1280 light en" },
  { viewport: DESKTOP, scheme: "dark", locale: "en-US", label: "1280 dark en" },
]

test("one real phone tap cancels a slow stream with a fixed hit box across themes and locales", { timeout: 120_000 }, async () => {
  await withServer("cancel-phone", async (running, llm, devtools) => {
    for (const entry of MOBILE_CASES) await runMobileCase(devtools, running, llm, entry)
  })
})

test("one real desktop press cancels a slow stream even when held past the fold delay across themes and locales", { timeout: 120_000 }, async () => {
  await withServer("cancel-desktop", async (running, llm, devtools) => {
    for (const entry of DESKTOP_CASES) await runDesktopCase(devtools, running, llm, entry)
  })
})

test("keyboard Enter cancels a slow stream once and a repeat Space is idempotent", { timeout: 60_000 }, async () => {
  await withServer("cancel-keyboard", async (running, llm, devtools) => {
    await runKeyboardCase(devtools, running, llm)
  })
})

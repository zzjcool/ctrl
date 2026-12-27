import { spawn } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { CHROME_PATH } from "../../src/web/experience.ts"

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export interface Viewport {
  width: number
  height: number
  mobile: boolean
  dpr: number
}

export interface DevtoolsEvent {
  method: string
  params: Record<string, unknown>
  sessionId?: string
}

export interface Devtools {
  send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>
  close: () => void
  events: DevtoolsEvent[]
}

export interface PageContext {
  devtools: Devtools
  sessionId: string
  targetId: string
  evaluate: <T>(expression: string) => Promise<T>
  waitFor: (expression: string, timeoutMs?: number) => Promise<void>
  screenshot: (file: string) => Promise<void>
  reload: () => Promise<void>
  close: () => Promise<void>
}

export async function freePort(): Promise<number> {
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

export async function waitForSocket(port: number): Promise<string> {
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

export function connect(socketUrl: string): Promise<Devtools> {
  return new Promise((resolve, reject) => {
    const events: DevtoolsEvent[] = []
    let nextId = 0
    const pending = new Map<number, { method: string; resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>()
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
      if (message.error !== undefined) entry.reject(new Error(`${entry.method}: ${String(message.error.message ?? "devtools rejected")}`))
      else entry.resolve(message.result ?? {})
    })
    socket.addEventListener("open", () => {
      const send = async (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> => {
        const id = (nextId += 1)
        return await new Promise((resolveCommand, rejectCommand) => {
          pending.set(id, { method, resolve: resolveCommand, reject: rejectCommand })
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

export function consoleErrors(events: DevtoolsEvent[], from: number): string[] {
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

export async function openPage(
  devtools: Devtools,
  url: string,
  viewport: Viewport,
  theme: "light" | "dark",
  shots: string,
): Promise<PageContext> {
  const created = await devtools.send("Target.createTarget", { url: "about:blank" })
  const targetId = String(created.targetId ?? "")
  const attached = await devtools.send("Target.attachToTarget", { targetId, flatten: true })
  const sessionId = String(attached.sessionId ?? "")
  await devtools.send("Runtime.enable", {}, sessionId)
  await devtools.send("Page.enable", {}, sessionId)
  await devtools.send("Log.enable", {}, sessionId)
  await devtools.send("Network.enable", {}, sessionId)
  await devtools.send("DOM.enable", {}, sessionId)
  await devtools.send(
    "Emulation.setDeviceMetricsOverride",
    { width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.dpr, mobile: viewport.mobile, screenWidth: viewport.width, screenHeight: viewport.height },
    sessionId,
  )
  if (viewport.mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId)
  const features = viewport.mobile
    ? [{ name: "hover", value: "none" }, { name: "pointer", value: "coarse" }]
    : [{ name: "hover", value: "hover" }, { name: "pointer", value: "fine" }]
  await devtools.send("Emulation.setEmulatedMedia", { media: "", features }, sessionId)
  const evaluate = async <T>(expression: string): Promise<T> => {
    const reply = await devtools.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)
    if (reply.exceptionDetails !== undefined) throw new Error(`page evaluation failed: ${expression}`)
    return (reply.result as { value?: T } | undefined)?.value as T
  }
  const waitFor = async (expression: string, timeoutMs = 15_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        if (await evaluate<boolean>(`Boolean(${expression})`)) return
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!/Execution context was destroyed|Cannot find context|Inspected target navigated/.test(message)) throw error
      }
      await sleep(60)
    }
    throw new Error(`page never satisfied ${expression}`)
  }
  const ready = `Boolean(document.getElementById('preview-panel') && document.getElementById('timeline') && document.getElementById('composer') && document.getElementById('file') && !document.getElementById('timeline').classList.contains('is-booting'))`
  const reload = async (): Promise<void> => {
    await evaluate(`(() => { window.__ctrlReloadGuard = true; return true })()`)
    await devtools.send("Page.reload", {}, sessionId)
    await waitFor(`window.__ctrlReloadGuard !== true && ${ready}`, 25_000)
    await sleep(150)
  }
  await devtools.send("Page.navigate", { url }, sessionId)
  await waitFor(ready)
  await evaluate(`(() => { localStorage.setItem('ctrl-theme', ${JSON.stringify(theme)}); document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)}); return true })()`)
  await reload()
  mkdirSync(shots, { recursive: true })
  const screenshot = async (file: string): Promise<void> => {
    const shot = await devtools.send("Page.captureScreenshot", { format: "png", fromSurface: true }, sessionId)
    writeFileSync(`${shots}/${file}`, Buffer.from(String(shot.data ?? ""), "base64"))
  }
  return {
    devtools,
    sessionId,
    targetId,
    evaluate,
    waitFor,
    screenshot,
    reload,
    close: async () => {
      await devtools.send("Target.closeTarget", { targetId })
    },
  }
}

export async function setInputFiles(devtools: Devtools, page: PageContext, selector: string, files: string[]): Promise<void> {
  const doc = await devtools.send("DOM.getDocument", { depth: 1 }, page.sessionId)
  const root = doc.root as { nodeId?: number } | undefined
  const found = await devtools.send("DOM.querySelector", { nodeId: Number(root?.nodeId ?? 0), selector }, page.sessionId)
  const nodeId = Number(found.nodeId ?? 0)
  if (nodeId === 0) throw new Error(`no DOM node for ${selector}`)
  await devtools.send("DOM.setFileInputFiles", { files, nodeId }, page.sessionId)
  await sleep(120)
}

export async function mouseClick(devtools: Devtools, page: PageContext, point: { x: number; y: number }): Promise<void> {
  await devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  await devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  await sleep(160)
}

export async function tapPoint(devtools: Devtools, page: PageContext, point: { x: number; y: number }): Promise<void> {
  await devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: point.x, y: point.y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] }, page.sessionId)
  await sleep(60)
  await devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  await sleep(180)
}

export async function pressKey(devtools: Devtools, page: PageContext, key: string, code: string, vk: number): Promise<void> {
  const text = key === "Enter" ? "\r" : undefined
  const down: Record<string, unknown> = {
    type: "keyDown",
    key,
    code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    ...(text === undefined ? {} : { text, unmodifiedText: text }),
  }
  await devtools.send("Input.dispatchKeyEvent", down, page.sessionId)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, page.sessionId)
  await sleep(140)
}

export function pointOf(rect: { x: number; y: number; w: number; h: number }): { x: number; y: number } {
  return { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }
}

export function launchChrome(profile: string, port: number): ReturnType<typeof spawn> {
  return spawn(
    CHROME_PATH,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--accept-lang=zh-CN",
      "--autoplay-policy=no-user-gesture-required",
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  )
}

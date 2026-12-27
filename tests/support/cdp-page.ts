import { spawn } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import path from "node:path"
import { CHROME_PATH } from "../../src/web/experience.ts"

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export interface Viewport {
  width: number
  height: number
  mobile: boolean
  dpr?: number
}

export interface DevtoolsEvent {
  method: string
  params: Record<string, unknown>
  sessionId?: string
}

export interface Devtools {
  send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>
  on: (method: string, handler: (params: Record<string, unknown>, sessionId?: string) => void) => void
  close: () => void
  events: DevtoolsEvent[]
}

export interface PageContext {
  devtools: Devtools
  sessionId: string
  targetId: string
  evaluate: <T>(expression: string) => Promise<T>
  waitFor: (expression: string, timeoutMs?: number) => Promise<void>
  setColorScheme: (scheme: "light" | "dark") => Promise<void>
  screenshot: (file?: string) => Promise<string>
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
    await sleep(100)
  }
  throw new Error("headless chrome devtools did not answer")
}

export function spawnChrome(profile: string, port: number, extraFlags: string[] = []): ReturnType<typeof spawn> {
  const acceptLanguage = extraFlags.some((flag) => flag.startsWith("--accept-lang=")) ? [] : ["--accept-lang=zh-CN"]
  return spawn(
    CHROME_PATH,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      ...acceptLanguage,
      ...extraFlags,
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  )
}

export async function closeChrome(chrome: ReturnType<typeof spawn>): Promise<void> {
  chrome.kill("SIGTERM")
  await Promise.race([new Promise((resolve) => chrome.once("exit", () => resolve(true))), sleep(5_000)])
  if (chrome.exitCode === null) chrome.kill("SIGKILL")
}

export function connect(socketUrl: string): Promise<Devtools> {
  return new Promise((resolve, reject) => {
    const events: DevtoolsEvent[] = []
    const handlers = new Map<string, Array<(params: Record<string, unknown>, sessionId?: string) => void>>()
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
        if (message.method === undefined) return
        const params = message.params ?? {}
        events.push({ method: message.method, params, sessionId: message.sessionId })
        for (const handler of handlers.get(message.method) ?? []) handler(params, message.sessionId)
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
      const on = (method: string, handler: (params: Record<string, unknown>, sessionId?: string) => void): void => {
        const list = handlers.get(method) ?? []
        list.push(handler)
        handlers.set(method, list)
      }
      resolve({ send, on, events, close: () => socket.close() })
    })
  })
}

function consoleErrorsFrom(events: DevtoolsEvent[], from: number): string[] {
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

export { consoleErrorsFrom as consoleErrors }

export async function openPage(
  devtools: Devtools,
  url: string,
  viewport: Viewport,
  colorScheme: "light" | "dark" = "light",
): Promise<PageContext> {
  const created = await devtools.send("Target.createTarget", { url: "about:blank" })
  const targetId = String(created.targetId ?? "")
  const attached = await devtools.send("Target.attachToTarget", { targetId, flatten: true })
  const sessionId = String(attached.sessionId ?? "")
  await devtools.send("Runtime.enable", {}, sessionId)
  await devtools.send("Page.enable", {}, sessionId)
  await devtools.send("Log.enable", {}, sessionId)
  await devtools.send(
    "Emulation.setDeviceMetricsOverride",
    { width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.dpr ?? 1, mobile: viewport.mobile },
    sessionId,
  )
  if (viewport.mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId)
  const setColorScheme = async (scheme: "light" | "dark"): Promise<void> => {
    const features = [
      { name: "prefers-color-scheme", value: scheme },
      { name: "hover", value: viewport.mobile ? "none" : "hover" },
      { name: "pointer", value: viewport.mobile ? "coarse" : "fine" },
    ]
    await devtools.send("Emulation.setEmulatedMedia", { media: "", features }, sessionId)
  }
  await setColorScheme(colorScheme)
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
      } catch {}
      await sleep(40)
    }
    throw new Error(`page never satisfied ${expression}`)
  }
  const ready = `Boolean(document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting'))`
  await devtools.send("Page.navigate", { url }, sessionId)
  await waitFor(ready, 25_000)
  const screenshot = async (file?: string): Promise<string> => {
    const reply = await devtools.send("Page.captureScreenshot", { format: "png" }, sessionId)
    const data = String(reply.data ?? "")
    if (file && data !== "") {
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, Buffer.from(data, "base64"))
    }
    return data
  }
  return {
    devtools,
    sessionId,
    targetId,
    evaluate,
    waitFor,
    setColorScheme,
    screenshot,
    close: async () => {
      await devtools.send("Target.closeTarget", { targetId })
    },
  }
}

export async function noOverflow(page: PageContext): Promise<boolean> {
  return await page.evaluate<boolean>(`(() => {
    const doc = document.documentElement
    if (doc.scrollWidth > doc.clientWidth) return false
    const fences = Array.from(document.querySelectorAll('.fence-iui'))
    return fences.every((node) => {
      const rect = node.getBoundingClientRect()
      return rect.left >= -1 && rect.right <= window.innerWidth + 1
    })
  })()`)
}

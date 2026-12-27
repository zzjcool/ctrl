import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { CHROME_PATH } from "../../src/web/experience.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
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

class Model implements LlmClient {
  readonly model = "fake-model"
  readonly calls: unknown[] = []
  private holding = false
  private gate: (() => void) | undefined
  private enteredResolve: (() => void) | undefined
  entered = Promise.resolve()

  holdNext(): void {
    this.holding = true
    this.entered = new Promise((resolve) => {
      this.enteredResolve = resolve
    })
  }

  release(): void {
    this.gate?.()
    this.gate = undefined
  }

  async complete(request: LlmCompleteRequest): Promise<LlmResponse> {
    this.calls.push(request)
    if (this.holding) {
      this.holding = false
      this.enteredResolve?.()
      this.enteredResolve = undefined
      await new Promise<void>((resolve) => {
        this.gate = resolve
      })
    }
    return {
      text: `answer ${this.calls.length}`,
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: "stop",
    }
  }
}

interface Page {
  sessionId: string
  evaluate: <T>(expression: string) => Promise<T>
  waitFor: (expression: string, timeoutMs?: number) => Promise<void>
  send: (text: string) => Promise<void>
  facts: (markers: string[]) => Promise<Record<string, any>>
}

async function openPage(devtools: Devtools, url: string, width: number, height: number, mobile: boolean): Promise<Page> {
  const created = await devtools.send("Target.createTarget", { url: "about:blank" })
  const attached = await devtools.send("Target.attachToTarget", { targetId: String(created.targetId), flatten: true })
  const sessionId = String(attached.sessionId)
  await devtools.send("Runtime.enable", {}, sessionId)
  await devtools.send("Page.enable", {}, sessionId)
  await devtools.send("Log.enable", {}, sessionId)
  await devtools.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile }, sessionId)
  const evaluate = async <T>(expression: string): Promise<T> => {
    const reply = await devtools.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)
    if (reply.exceptionDetails !== undefined) throw new Error(`page evaluation failed: ${expression}`)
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
  const boot = async (): Promise<void> => {
    await waitFor(`Boolean(document.getElementById('input')) && !document.getElementById('timeline')?.classList.contains('is-booting')`)
  }
  const send = async (text: string): Promise<void> => {
    await evaluate(`(() => {
      const input = document.getElementById('input')
      input.value = ${JSON.stringify(text)}
      input.dispatchEvent(new Event('input', { bubbles: true }))
      document.getElementById('composer').requestSubmit()
      return true
    })()`)
  }
  const facts = async (markers: string[]): Promise<Record<string, any>> =>
    evaluate<Record<string, any>>(`(() => {
      const markers = ${JSON.stringify(markers)}
      const rows = Array.from(document.querySelectorAll('#rows .row')).map((node) => ({ cls: node.className, text: node.textContent || '' }))
      const count = (text) => rows.filter((row) => row.cls.includes('row-user') && row.text.includes(text)).length
      const queue = Array.from(document.querySelectorAll('#queue-text .queue-item-text')).map((node) => node.textContent || '')
      return {
        queueHidden: document.getElementById('queue-bar')?.hidden === true,
        queue,
        queueCount: document.getElementById('queue-count')?.textContent || '',
        markerCounts: Object.fromEntries(markers.map((text) => [text, count(text)])),
        rows,
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      }
    })()`)
  await devtools.send("Page.navigate", { url }, sessionId)
  await boot()
  return { sessionId, evaluate, waitFor, send, facts }
}

function consoleErrors(devtools: Devtools, from: number): string[] {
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

async function verifyQueuedFlow(devtools: Devtools, model: Model, url: string, spec: { width: number; height: number; mobile: boolean; theme: string; reload: boolean }): Promise<void> {
  const id = `${spec.width}-${spec.theme}`
  const page = await openPage(devtools, url, spec.width, spec.height, spec.mobile)
  const from = devtools.events.length
  await page.evaluate(`(() => { document.documentElement.dataset.theme = ${JSON.stringify(spec.theme)}; document.documentElement.dataset.themeMode = ${JSON.stringify(spec.theme)}; return true })()`)
  const base = `base ${id}`
  const queued = `queued ${id}`
  model.holdNext()
  await page.send(base)
  await model.entered
  await page.waitFor(`Array.from(document.querySelectorAll('#rows .row-user')).some((node) => (node.textContent || '').includes(${JSON.stringify(base)}))`)
  await page.send(queued)
  await page.waitFor(`!document.getElementById('queue-bar')?.hidden && Array.from(document.querySelectorAll('#queue-text .queue-item-text')).some((node) => (node.textContent || '').includes(${JSON.stringify(queued)}))`)
  await sleep(300)
  const held = await page.facts([base, queued])
  assert.equal(held.markerCounts[queued], 0, `${id} keeps a queued message out of the timeline`)
  assert.deepEqual(held.queue, [queued])
  assert.equal(held.queueCount, "排队 1 条")
  if (spec.reload) {
    await devtools.send("Page.reload", {}, page.sessionId)
    await page.waitFor(`Boolean(document.getElementById('input')) && !document.getElementById('timeline')?.classList.contains('is-booting')`)
    await page.waitFor(`!document.getElementById('queue-bar')?.hidden && Array.from(document.querySelectorAll('#queue-text .queue-item-text')).some((node) => (node.textContent || '').includes(${JSON.stringify(queued)}))`)
    await page.evaluate(`(() => { document.documentElement.dataset.theme = ${JSON.stringify(spec.theme)}; document.documentElement.dataset.themeMode = ${JSON.stringify(spec.theme)}; return true })()`)
    const reloaded = await page.facts([base, queued])
    assert.equal(reloaded.markerCounts[queued], 0, `${id} keeps the queue out of the timeline after reload`)
    assert.deepEqual(reloaded.queue, [queued])
  }
  model.release()
  await page.waitFor(`document.getElementById('queue-bar')?.hidden === true && Array.from(document.querySelectorAll('#rows .row-user')).filter((node) => (node.textContent || '').includes(${JSON.stringify(queued)})).length === 1`)
  await sleep(500)
  const settled = await page.facts([base, queued])
  assert.equal(settled.markerCounts[queued], 1, `${id} draws the dequeued message exactly once`)
  const rows = settled.rows as Array<{ cls: string; text: string }>
  const baseAt = rows.findIndex((row) => row.cls.includes("row-user") && row.text.includes(base))
  const answerAt = rows.findIndex((row, index) => index > baseAt && row.cls.includes("row-agent"))
  const queuedAt = rows.findIndex((row) => row.cls.includes("row-user") && row.text.includes(queued))
  assert.ok(baseAt >= 0 && answerAt > baseAt && queuedAt > answerAt, `${id} puts the queued message after the running turn's answer`)
  assert.equal(settled.docOverflow, 0, `${id} desktop/mobile document does not overflow`)
  assert.equal(settled.bodyOverflow, 0, `${id} body does not overflow`)
  assert.deepEqual(consoleErrors(devtools, from), [], `${id} logs no console errors`)
}

async function verifyMultipleAndCancel(devtools: Devtools, model: Model, url: string, spec: { width: number; height: number; mobile: boolean; theme: string }): Promise<void> {
  const id = `multi-${spec.width}-${spec.theme}`
  const page = await openPage(devtools, url, spec.width, spec.height, spec.mobile)
  const from = devtools.events.length
  await page.evaluate(`(() => { document.documentElement.dataset.theme = ${JSON.stringify(spec.theme)}; document.documentElement.dataset.themeMode = ${JSON.stringify(spec.theme)}; return true })()`)
  const base = `base ${id}`
  const first = `first ${id}`
  const second = `second ${id}`
  model.holdNext()
  await page.send(base)
  await model.entered
  await page.waitFor(`Array.from(document.querySelectorAll('#rows .row-user')).some((node) => (node.textContent || '').includes(${JSON.stringify(base)}))`)
  await page.send(first)
  await page.waitFor(`!document.getElementById('send')?.disabled`)
  await page.send(second)
  await page.waitFor(`Array.from(document.querySelectorAll('#queue-text .queue-item-text')).length === 2`)
  await page.evaluate(`(() => {
    const row = Array.from(document.querySelectorAll('#queue-text .queue-item')).find((node) => (node.textContent || '').includes(${JSON.stringify(first)}))
    row?.querySelector('.queue-item-drop')?.click()
    return true
  })()`)
  await page.waitFor(`Array.from(document.querySelectorAll('#queue-text .queue-item-text')).length === 1 && (document.querySelector('#queue-text .queue-item-text')?.textContent || '').includes(${JSON.stringify(second)})`)
  const held = await page.facts([first, second])
  assert.equal(held.markerCounts[first], 0, `${id} cancels a queued message without drawing it`)
  assert.equal(held.markerCounts[second], 0, `${id} keeps the remaining queued message out of the timeline`)
  assert.deepEqual(held.queue, [second])
  model.release()
  await page.waitFor(`document.getElementById('queue-bar')?.hidden === true && Array.from(document.querySelectorAll('#rows .row-user')).filter((node) => (node.textContent || '').includes(${JSON.stringify(second)})).length === 1`)
  await sleep(400)
  const settled = await page.facts([first, second])
  assert.equal(settled.markerCounts[first], 0, `${id} never shows the cancelled message`)
  assert.equal(settled.markerCounts[second], 1, `${id} shows the remaining queued message once`)
  assert.equal(settled.docOverflow, 0)
  assert.equal(settled.bodyOverflow, 0)
  assert.deepEqual(consoleErrors(devtools, from), [], `${id} logs no console errors`)
}

test("queued messages wait in the queue area, enter the timeline once on dequeue, and survive reload in every surface", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-queue-e2e-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-queue-e2e-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-queue-e2e-chrome-"))
  const model = new Model()
  let running: RunningServer | null = null
  const debugPort = await freePort()
  const chrome = spawn(
    CHROME_PATH,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--accept-lang=zh-CN",
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${debugPort}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  )
  try {
    running = await startServer({
      root,
      agent: "queue-message-e2e",
      workspace,
      port: 0,
      host: "127.0.0.1",
      model: "fake-model",
      dream: false,
      closeTimeoutMs: 2_000,
      scheduler: { enabled: false },
      createLlm: () => model,
    })
    const devtools = await connect(await waitForSocket(debugPort))
    const url = `http://127.0.0.1:${running.port}/`
    await verifyQueuedFlow(devtools, model, url, { width: 1280, height: 900, mobile: false, theme: "light", reload: true })
    await verifyQueuedFlow(devtools, model, url, { width: 390, height: 844, mobile: true, theme: "dark", reload: false })
    await verifyQueuedFlow(devtools, model, url, { width: 1280, height: 900, mobile: false, theme: "dark", reload: false })
    await verifyQueuedFlow(devtools, model, url, { width: 390, height: 844, mobile: true, theme: "light", reload: false })
    await verifyMultipleAndCancel(devtools, model, url, { width: 1280, height: 900, mobile: false, theme: "light" })
    await verifyMultipleAndCancel(devtools, model, url, { width: 390, height: 844, mobile: true, theme: "dark" })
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

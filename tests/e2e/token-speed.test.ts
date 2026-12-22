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

const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }

interface Plan {
  chunks: string[]
  delayMs: number
}

interface PlanLlm {
  url: string
  push(plan: Plan): void
  close(): Promise<void>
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

function startPlanLlm(): Promise<PlanLlm> {
  const queue: Plan[] = []
  const timers = new Set<ReturnType<typeof setTimeout>>()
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
      const plan = queue.shift()
      if (!plan) {
        response.writeHead(500, { "content-type": "application/json" })
        response.end(JSON.stringify({ error: { message: "plan llm queue drained" } }))
        return
      }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      response.flushHeaders?.()
      let index = 0
      const next = (): void => {
        if (response.destroyed || response.writableEnded) return
        if (index >= plan.chunks.length) {
          response.write(frame(id, {}, "stop"))
          response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 160, total_tokens: 161 } })}\n\n`)
          response.write("data: [DONE]\n\n")
          response.end()
          return
        }
        const chunk = plan.chunks[index] ?? ""
        const delta = index === 0 ? { role: "assistant", content: chunk } : { content: chunk }
        response.write(frame(id, delta))
        index += 1
        const timer = setTimeout(() => {
          timers.delete(timer)
          next()
        }, plan.delayMs)
        timers.add(timer)
      }
      next()
    })
  })
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo
      resolve({
        url: `http://127.0.0.1:${address.port}/v1`,
        push: (plan) => {
          queue.push(plan)
        },
        close: async () => {
          for (const timer of timers) clearTimeout(timer)
          timers.clear()
          server.closeAllConnections()
          await new Promise<void>((done) => server.close(() => done()))
        },
      })
    })
  })
}

function markerPlan(marker: string, delayMs = 80): Plan {
  const chunks = Array.from({ length: 24 }, (_, index) => (index === 23 ? marker : "x".repeat(27)))
  return { chunks, delayMs }
}

async function waitForStream(running: RunningServer, expected: number): Promise<void> {
  const deadline = Date.now() + 12_000
  while ((running.ctx.streams?.stats()?.active ?? 0) !== expected) {
    if (Date.now() > deadline) throw new Error(`page never reached ${expected} live stream(s)`)
    await sleep(40)
  }
}

async function sendTurn(running: RunningServer, text: string): Promise<void> {
  const response = await fetch(`${running.url}/api/agent/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  })
  assert.equal(response.status, 202, await response.text())
}

const READ_SPEED = `(() => {
  const value = document.getElementById('status-speed')
  const item = document.getElementById('status-speed-item')
  if (!value || !item) return null
  const animations = typeof item.getAnimations === 'function'
    ? item.getAnimations({ subtree: true }).filter((entry) => entry.playState === 'running').length
    : 0
  return {
    text: value.textContent,
    active: item.getAttribute('data-active'),
    animations,
    wide: (() => {
      const rect = item.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    })(),
  }
})()`

const WAIT_ACTIVE_SPEED = `(() => {
  const value = document.getElementById('status-speed')
  const item = document.getElementById('status-speed-item')
  return Boolean(value && item && item.getAttribute('data-active') === 'true' && value.textContent !== '0 tok/s')
})()`

const WAIT_IDLE_SPEED = `(() => {
  const value = document.getElementById('status-speed')
  const item = document.getElementById('status-speed-item')
  if (!value || !item) return false
  if (value.textContent !== '0 tok/s' || item.getAttribute('data-active') !== 'false') return false
  if (typeof item.getAnimations === 'function') {
    return item.getAnimations({ subtree: true }).every((entry) => entry.playState !== 'running')
  }
  return true
})()`

interface SpeedReading {
  text: string
  active: string | null
  animations: number
  wide: boolean
}

async function readSpeed(page: PageContext): Promise<SpeedReading> {
  const reading = await page.evaluate<SpeedReading | null>(READ_SPEED)
  assert.ok(reading)
  return reading
}

async function activeToIdleCase(
  devtools: Devtools,
  running: RunningServer,
  llm: PlanLlm,
  viewport: Viewport,
  scheme: "light" | "dark",
  marker: string,
): Promise<void> {
  const errorsFrom = devtools.events.length
  const page = await openPage(devtools, running.url, viewport, scheme)
  try {
    await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input'))`, 15_000)
    await waitForStream(running, 1)
    const initial = await readSpeed(page)
    assert.equal(initial.text, "0 tok/s")
    assert.equal(initial.active, "false")
    assert.equal(initial.animations, 0, "idle badge carries no running waveform animation")
    await page.evaluate(`(() => {
      window.__speedSamples = []
      window.__speedSampler = setInterval(() => {
        const value = document.getElementById('status-speed')
        const item = document.getElementById('status-speed-item')
        if (value && item) window.__speedSamples.push({ t: Date.now(), text: value.textContent, active: item.getAttribute('data-active') })
      }, 100)
      return true
    })()`)
    llm.push(markerPlan(marker))
    await sendTurn(running, "输出一段较长的内容")
    await page.waitFor(WAIT_ACTIVE_SPEED, 15_000)
    const activeReading = await readSpeed(page)
    assert.match(activeReading.text, /\d+ tok\/s$/, `expected a live rate, got ${activeReading.text}`)
    assert.notEqual(activeReading.text, "0 tok/s")
    assert.equal(activeReading.active, "true")
    if (viewport.mobile === false) assert.ok(activeReading.animations > 0, "active badge animates its pulse glyph")
    await page.waitFor(
      `document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes(${JSON.stringify(marker)}))`,
      25_000,
    )
    await page.waitFor(WAIT_IDLE_SPEED, 12_000)
    const idleReading = await readSpeed(page)
    assert.equal(idleReading.text, "0 tok/s")
    assert.equal(idleReading.active, "false")
    assert.equal(idleReading.animations, 0, "waveform animation stops once the stream is idle")
    await sleep(3200)
    const settled = await readSpeed(page)
    assert.equal(settled.text, "0 tok/s", "the idle reading never falls back to an old rate")
    assert.equal(settled.active, "false")
    assert.equal(settled.animations, 0)
    const samples = await page.evaluate<Array<{ text: string; active: string | null }>>(`(() => {
      clearInterval(window.__speedSampler)
      return window.__speedSamples
    })()`)
    assert.ok(samples.some((sample) => sample.active === "true" && sample.text !== "0 tok/s"), "sampler saw an active rate")
    const tail = samples.slice(-8)
    assert.ok(tail.every((sample) => sample.text === "0 tok/s" && sample.active === "false"), JSON.stringify(tail))
    assert.equal(await noOverflow(page), true)
    await page.evaluate(`location.reload()`)
    await page.waitFor(
      `Boolean(document.getElementById('composer') && document.getElementById('input')) && !document.getElementById('timeline').classList.contains('is-booting')`,
      20_000,
    )
    await page.waitFor(
      `Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes(${JSON.stringify(marker)}))`,
      15_000,
    )
    const reloaded = await readSpeed(page)
    assert.equal(reloaded.text, "0 tok/s", "history reload never paints a stale speed")
    assert.equal(reloaded.active, "false")
    assert.equal(reloaded.animations, 0)
    assert.deepEqual(consoleErrors(devtools.events, errorsFrom), [])
  } finally {
    await page.close()
    await waitForStream(running, 0)
  }
}

async function hideDuringActiveCase(devtools: Devtools, running: RunningServer, llm: PlanLlm, marker: string): Promise<void> {
  const errorsFrom = devtools.events.length
  const page = await openPage(devtools, running.url, DESKTOP, "light")
  try {
    await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input'))`, 15_000)
    await waitForStream(running, 1)
    llm.push(markerPlan(marker, 85))
    await sendTurn(running, "隐藏页面期间继续输出")
    await page.waitFor(WAIT_ACTIVE_SPEED, 15_000)
    await page.evaluate(`(() => {
      window.__fakeHidden = true
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (window.__fakeHidden ? 'hidden' : 'visible') })
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__fakeHidden === true })
      document.dispatchEvent(new Event('visibilitychange'))
      return true
    })()`)
    await waitForStream(running, 0)
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      const response = await fetch(`${running.url}/api/events?since=0&view=conversation`)
      const data = (await response.json()) as { turn?: { running?: boolean } }
      if (data.turn?.running !== true) break
      await sleep(120)
    }
    await page.waitFor(WAIT_IDLE_SPEED, 10_000)
    const hidden = await readSpeed(page)
    assert.equal(hidden.text, "0 tok/s")
    assert.equal(hidden.active, "false")
    assert.equal(hidden.animations, 0)
    await page.evaluate(`(() => {
      window.__fakeHidden = false
      document.dispatchEvent(new Event('visibilitychange'))
      return true
    })()`)
    await waitForStream(running, 1)
    const zeroDeadline = Date.now() + 6_000
    while ((running.ctx.speed?.currentTps() ?? 1) !== 0 && Date.now() < zeroDeadline) await sleep(50)
    await page.waitFor(WAIT_IDLE_SPEED, 6_000)
    const resumed = await readSpeed(page)
    assert.equal(resumed.text, "0 tok/s", "resuming after the stream ended must not resurrect the old rate")
    assert.equal(resumed.active, "false")
    assert.equal(resumed.animations, 0)
    assert.equal(await noOverflow(page), true)
    assert.deepEqual(consoleErrors(devtools.events, errorsFrom), [])
  } finally {
    await page.close()
    await waitForStream(running, 0)
  }
}

test("tok/s converges to idle zero, stops its waveform and survives hide, disconnect and reload", { timeout: 120_000 }, async () => {
  const llm = await startPlanLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-speed-e2e-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-speed-e2e-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-speed-e2e-chrome-"))
  const running = await startServer({
    root,
    agent: "speed",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model" },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools = await connect(await waitForSocket(port))
  try {
    await activeToIdleCase(devtools, running, llm, DESKTOP, "light", "桌面流式标记")
    await activeToIdleCase(devtools, running, llm, MOBILE, "dark", "手机流式标记")
    await hideDuringActiveCase(devtools, running, llm, "隐藏流式标记")
  } finally {
    devtools.close()
    await closeChrome(chrome)
    await llm.close()
    await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})

interface AccountWriter {
  write(delta: Record<string, unknown>, finish?: string | null): void
  end(phase?: string, usage?: { prompt_tokens: number; completion_tokens: number }): void
  later(ms: number, run: () => void): void
  mark(phase: string): void
}

interface AccountLlm {
  url: string
  marks: Array<{ phase: string; at: number }>
  push(handler: (writer: AccountWriter) => void): void
  close(): Promise<void>
}

function startAccountLlm(): Promise<AccountLlm> {
  const queue: Array<(writer: AccountWriter) => void> = []
  const marks: Array<{ phase: string; at: number }> = []
  const timers = new Set<ReturnType<typeof setTimeout>>()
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
      const handler = queue.shift()
      if (!handler) {
        response.writeHead(500, { "content-type": "application/json" })
        response.end(JSON.stringify({ error: { message: "account llm queue drained" } }))
        return
      }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      response.flushHeaders?.()
      const writer: AccountWriter = {
        write(delta, finish = null) {
          if (response.destroyed || response.writableEnded) return
          const line = frame(id, delta)
          response.write(finish === null ? line : line + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`)
        },
        end(phase, usage) {
          if (response.destroyed || response.writableEnded) return
          const finalUsage = usage ?? { prompt_tokens: 1, completion_tokens: 1 }
          response.write(`data: ${JSON.stringify({ choices: [], usage: { ...finalUsage, total_tokens: finalUsage.prompt_tokens + finalUsage.completion_tokens } })}\n\n`)
          response.write("data: [DONE]\n\n")
          response.end()
          if (phase) marks.push({ phase, at: Date.now() })
        },
        later(ms, run) {
          const timer = setTimeout(() => {
            timers.delete(timer)
            if (!response.destroyed && !response.writableEnded) run()
          }, ms)
          timers.add(timer)
        },
        mark(phase) {
          marks.push({ phase, at: Date.now() })
        },
      }
      handler(writer)
    })
  })
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo
      resolve({
        url: `http://127.0.0.1:${address.port}/v1`,
        marks,
        push: (handler) => {
          queue.push(handler)
        },
        close: async () => {
          for (const timer of timers) clearTimeout(timer)
          timers.clear()
          server.closeAllConnections()
          await new Promise<void>((done) => server.close(() => done()))
        },
      })
    })
  })
}

function hasMark(llm: AccountLlm, phase: string): boolean {
  return llm.marks.some((mark) => mark.phase === phase)
}

async function waitForMark(llm: AccountLlm, phase: string, timeoutMs = 12_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!hasMark(llm, phase)) {
    if (Date.now() > deadline) throw new Error(`llm mark ${phase} never arrived`)
    await sleep(20)
  }
}

function toolArgsAccountHandler(): (writer: AccountWriter) => void {
  return (writer) => {
    writer.mark("r1-start")
    writer.write({ role: "assistant", reasoning_content: "想".repeat(60) })
    writer.later(40, () => {
      writer.write({
        tool_calls: [{ index: 0, id: "call_speed", type: "function", function: { name: "search_context", arguments: "" } }],
      })
      const args = JSON.stringify({ query: "q".repeat(560) })
      const pieces: string[] = []
      for (let index = 0; index < args.length; index += 57) pieces.push(args.slice(index, index + 57))
      let index = 0
      const next = (): void => {
        if (index >= pieces.length) {
          writer.later(120, () => {
            writer.mark("r1-before-finish")
            writer.write({}, "tool_calls")
            writer.end("r1-done", { prompt_tokens: 50000, completion_tokens: 240 })
          })
          return
        }
        writer.write({ tool_calls: [{ index: 0, function: { arguments: pieces[index] } }] })
        if (index === Math.floor(pieces.length / 2)) writer.mark("r1-mid-args")
        index += 1
        writer.later(100, next)
      }
      writer.later(60, next)
    })
  }
}

function pausedAnswerHandler(): (writer: AccountWriter) => void {
  return (writer) => {
    writer.mark("r2-arrived")
    writer.later(2800, () => {
      writer.write({ role: "assistant", content: "完成标记" }, "stop")
      writer.end("r2-done", { prompt_tokens: 50000, completion_tokens: 4 })
    })
  }
}

test("tok/s counts reasoning and tool arguments live and decays during a no-output pause", { timeout: 120_000 }, async () => {
  const llm = await startAccountLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-speed-account-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-speed-account-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-speed-account-chrome-"))
  const running = await startServer({
    root,
    agent: "speed-account",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model" },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools = await connect(await waitForSocket(port))
  const errorsFrom = devtools.events.length
  const page = await openPage(devtools, running.url, DESKTOP, "light")
  try {
    await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input'))`, 15_000)
    await waitForStream(running, 1)
    llm.push(toolArgsAccountHandler())
    llm.push(pausedAnswerHandler())
    await sendTurn(running, "统计带思考和工具参数的输出速度")
    await waitForMark(llm, "r1-mid-args")
    let peakDuringToolArgs = 0
    const sampleDeadline = Date.now() + 6_000
    while (!hasMark(llm, "r1-before-finish") && Date.now() < sampleDeadline) {
      peakDuringToolArgs = Math.max(peakDuringToolArgs, running.ctx.speed?.currentTps() ?? 0)
      await sleep(20)
    }
    assert.ok(peakDuringToolArgs >= 40, `expected live tool-argument speed >= 40, got ${peakDuringToolArgs}`)
    assert.ok(peakDuringToolArgs < 1000, `prompt tokens must stay out of speed, got ${peakDuringToolArgs}`)
    await waitForMark(llm, "r2-arrived")
    const zeroDeadline = Date.now() + 4_000
    let decayed = false
    while (Date.now() < zeroDeadline) {
      if ((running.ctx.speed?.currentTps() ?? 1) === 0) {
        decayed = true
        break
      }
      await sleep(40)
    }
    assert.equal(decayed, true, "speed must decay to zero while the tool/no-output gap has no model output")
    await page.waitFor(`document.getElementById('status-speed')?.textContent === '0 tok/s'`, 4_000)
    await page.waitFor(
      `Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes('完成标记'))`,
      20_000,
    )
    await page.waitFor(WAIT_IDLE_SPEED, 12_000)
    const settled = await readSpeed(page)
    assert.equal(settled.text, "0 tok/s")
    assert.equal(settled.active, "false")
    assert.equal(await noOverflow(page), true)
    assert.deepEqual(consoleErrors(devtools.events, errorsFrom), [])
  } finally {
    await page.close().catch(() => undefined)
    devtools.close()
    await closeChrome(chrome)
    await llm.close()
    await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})

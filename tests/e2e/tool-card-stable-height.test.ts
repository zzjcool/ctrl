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
  sleep,
  spawnChrome,
  waitForSocket,
  type Devtools,
} from "../support/cdp-page.ts"

interface FrameWriter {
  id: number
  write(delta: Record<string, unknown>, finish?: string | null): void
  end(mark?: string): void
  later(ms: number, run: () => void): void
  mark(phase: string): void
}

type Handler = (writer: FrameWriter) => void

interface ScriptLlm {
  url: string
  marks: Array<{ phase: string; at: number }>
  push(handler: Handler): void
  requests(): number
  close(): Promise<void>
}

interface StablePage {
  evaluate: <T>(expression: string) => Promise<T>
  waitFor: (expression: string, timeoutMs?: number) => Promise<void>
  close: () => Promise<void>
  reload: () => Promise<void>
}

interface StableConfig {
  label: string
  width: number
  height: number
  mobile: boolean
  scheme: "light" | "dark"
  reduced: boolean
}

const CONFIGS: StableConfig[] = [
  { label: "desktop-light", width: 1280, height: 900, mobile: false, scheme: "light", reduced: false },
  { label: "desktop-dark", width: 1280, height: 900, mobile: false, scheme: "dark", reduced: false },
  { label: "mobile-light", width: 390, height: 844, mobile: true, scheme: "light", reduced: false },
  { label: "mobile-dark", width: 390, height: 844, mobile: true, scheme: "dark", reduced: true },
]

const MARKER = "稳定高度验证完成。"

function frame(id: number, delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({
    id: `chatcmpl-${id}`,
    object: "chat.completion.chunk",
    created: 1_700_000_000,
    model: "fake-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`
}

function writerFor(response: ServerResponse, id: number, marks: Array<{ phase: string; at: number }>, timers: Set<ReturnType<typeof setTimeout>>): FrameWriter {
  const mark = (phase: string): void => {
    marks.push({ phase, at: Date.now() })
  }
  const write = (delta: Record<string, unknown>, finish: string | null = null): void => {
    if (response.destroyed || response.writableEnded) return
    response.write(frame(id, delta, finish))
  }
  const end = (phase?: string): void => {
    if (response.destroyed || response.writableEnded) return
    response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`)
    response.write("data: [DONE]\n\n")
    response.end()
    if (phase) mark(phase)
  }
  const later = (ms: number, run: () => void): void => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      if (!response.destroyed && !response.writableEnded) run()
    }, ms)
    timers.add(timer)
  }
  return { id, write, end, later, mark }
}

function startScriptLlm(): Promise<ScriptLlm> {
  const queue: Handler[] = []
  const marks: Array<{ phase: string; at: number }> = []
  const timers = new Set<ReturnType<typeof setTimeout>>()
  let requestCount = 0
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
    request.on("end", () => {
      requestCount += 1
      const handler = queue.shift()
      if (!handler) {
        response.writeHead(500, { "content-type": "application/json" })
        response.end(JSON.stringify({ error: { message: "script llm queue drained" } }))
        return
      }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      response.flushHeaders?.()
      handler(writerFor(response, requestCount, marks, timers))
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
        requests: () => requestCount,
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

function waitForMark(llm: ScriptLlm, phase: string, timeoutMs = 12_000): Promise<number> {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const check = (): void => {
      const found = llm.marks.find((mark) => mark.phase === phase)
      if (found) {
        resolve(found.at)
        return
      }
      if (Date.now() > deadline) {
        reject(new Error(`llm mark ${phase} never arrived`))
        return
      }
      setTimeout(check, 30)
    }
    check()
  })
}

async function waitForStream(running: RunningServer, expected: number): Promise<void> {
  const deadline = Date.now() + 15_000
  while ((running.ctx.streams?.stats()?.active ?? 0) < expected) {
    if (Date.now() > deadline) throw new Error("page never opened the SSE stream")
    await sleep(50)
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

function longArgsHandler(): Handler {
  return (writer) => {
    const full = JSON.stringify({
      query: `稳定高度 long argument stream ${"alpha beta gamma delta ".repeat(12)}\nsecond line\nthird line`,
      limit: 5,
      offset: 0,
    })
    writer.write({
      role: "assistant",
      tool_calls: [{ index: 0, id: "call_stable_long", type: "function", function: { name: "search_context", arguments: full.slice(0, 18) } }],
    })
    writer.mark("stable:first")
    let cursor = 18
    const next = (): void => {
      if (cursor >= full.length) {
        writer.write({}, "tool_calls")
        writer.end("stable:long-done")
        return
      }
      const end = Math.min(full.length, cursor + 90)
      writer.write({ tool_calls: [{ index: 0, function: { arguments: full.slice(cursor, end) } }] })
      cursor = end
      writer.later(140, next)
    }
    writer.later(220, next)
  }
}

function parallelSearchHandler(): Handler {
  return (writer) => {
    const okArgs = JSON.stringify({ query: "固定高度", queries: ["固定高度", "search_context"], limit: 8 })
    const failArgs = JSON.stringify({ query: "", limit: 0 })
    writer.write({
      role: "assistant",
      tool_calls: [
        { index: 0, id: "call_stable_search", type: "function", function: { name: "search_context", arguments: okArgs.slice(0, 14) } },
        { index: 1, id: "call_stable_bad", type: "function", function: { name: "search_context", arguments: failArgs.slice(0, 14) } },
      ],
    })
    writer.mark("stable:parallel-first")
    writer.later(260, () => {
      writer.write({ tool_calls: [{ index: 0, function: { arguments: okArgs.slice(14) } }] })
      writer.later(180, () => {
        writer.write({ tool_calls: [{ index: 1, function: { arguments: failArgs.slice(14) } }] })
        writer.write({}, "tool_calls")
        writer.end("stable:parallel-done")
      })
    })
  }
}

function finalReplyHandler(): Handler {
  return (writer) => {
    writer.write({ role: "assistant", content: MARKER }, "stop")
    writer.end("stable:reply")
  }
}

function openStablePage(devtools: Devtools, url: string, config: StableConfig): Promise<StablePage> {
  return (async () => {
    const created = await devtools.send("Target.createTarget", { url: "about:blank" })
    const targetId = String(created.targetId ?? "")
    const attached = await devtools.send("Target.attachToTarget", { targetId, flatten: true })
    const sessionId = String(attached.sessionId ?? "")
    const send = (method: string, params: Record<string, unknown> = {}) => devtools.send(method, params, sessionId)
    await send("Runtime.enable")
    await send("Page.enable")
    await send("Log.enable")
    await send("Emulation.setDeviceMetricsOverride", {
      width: config.width,
      height: config.height,
      deviceScaleFactor: config.mobile ? 3 : 1,
      mobile: config.mobile,
      screenWidth: config.width,
      screenHeight: config.height,
    })
    if (config.mobile) await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 })
    await send("Emulation.setEmulatedMedia", {
      media: "",
      features: [
        { name: "prefers-color-scheme", value: config.scheme },
        { name: "hover", value: config.mobile ? "none" : "hover" },
        { name: "pointer", value: config.mobile ? "coarse" : "fine" },
        { name: "prefers-reduced-motion", value: config.reduced ? "reduce" : "no-preference" },
      ],
    })
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `try { localStorage.setItem("ctrl-theme", ${JSON.stringify(config.scheme)}); } catch (error) {}`,
    })
    const evaluate = async <T>(expression: string): Promise<T> => {
      const reply = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
      if (reply.exceptionDetails !== undefined) throw new Error(`page evaluation failed: ${expression.slice(0, 120)}`)
      return (reply.result as { value?: T } | undefined)?.value as T
    }
    const waitFor = async (expression: string, timeoutMs = 20_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        try {
          if (await evaluate<boolean>(`Boolean(${expression})`)) return
        } catch {}
        await sleep(40)
      }
      throw new Error(`page never satisfied ${expression}`)
    }
    const boot = `Boolean(document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting'))`
    await devtools.send("Page.navigate", { url }, sessionId)
    await waitFor(boot, 25_000)
    return {
      evaluate,
      waitFor,
      close: async () => {
        await devtools.send("Target.closeTarget", { targetId })
      },
      reload: async () => {
        await devtools.send("Page.reload", {}, sessionId)
        await waitFor(boot, 25_000)
      },
    }
  })()
}

const RECORDER = `(() => {
  window.__stableFrames = []
  window.__pageErrors = []
  window.addEventListener('error', (event) => window.__pageErrors.push(String(event.message || event.error)))
  window.addEventListener('unhandledrejection', (event) => window.__pageErrors.push(String(event.reason)))
  const rowsRoot = document.getElementById('rows')
  const composer = document.getElementById('composer')
  const layoutTop = (node) => {
    let total = 0
    let current = node
    while (current && current !== document.body) {
      total += current.offsetTop || 0
      current = current.offsetParent
    }
    return Math.round(total * 100) / 100
  }
  const sample = () => {
    const tools = Array.from(rowsRoot.querySelectorAll('.row-tool .tool')).filter((card) => !card.classList.contains('job') && !card.classList.contains('has-media'))
    const cards = tools.map((card) => {
      const rect = card.getBoundingClientRect()
      const row = card.closest('.row')
      const rowRect = row ? row.getBoundingClientRect() : null
      const next = row ? row.nextElementSibling : null
      const top = layoutTop(card)
      return {
        name: card.querySelector('.tool-name') ? card.querySelector('.tool-name').textContent : '',
        height: Math.round(rect.height * 100) / 100,
        top,
        bottom: Math.round((top + rect.height) * 100) / 100,
        rowTop: row ? layoutTop(row) : null,
        rowHeight: rowRect ? Math.round(rowRect.height * 100) / 100 : null,
        inRowTop: rowRect ? Math.round((rect.top - rowRect.top) * 100) / 100 : null,
        nextGap: next ? Math.round((layoutTop(next) - (top + rect.height)) * 100) / 100 : null,
        state: card.dataset.state || '',
        stream: card.dataset.streamState || '',
        cls: card.className,
        summary: card.querySelector('.tool-summary') ? card.querySelector('.tool-summary').textContent : '',
        outline: card.querySelector('.tool-out-line') ? card.querySelector('.tool-out-line').textContent : '',
        dots: card.querySelectorAll('.tool-stream-dot').length,
      }
    })
    const markerRow = Array.from(rowsRoot.querySelectorAll('.row-agent:not(.row-partial)')).find((row) => String(row.textContent || '').includes('${MARKER}'))
    window.__stableFrames.push({
      t: Math.round(performance.now()),
      cards,
      markerTop: markerRow ? layoutTop(markerRow) : null,
      composerTop: composer ? Math.round(composer.getBoundingClientRect().top * 100) / 100 : null,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      rowTimes: rowsRoot.querySelectorAll('.row-tool .row-time').length,
      reserveTimes: rowsRoot.querySelectorAll('.row-tool .row-time-reserve').length,
    })
    if (window.__stableFrames.length >= 1600) window.__stableFrames.shift()
    window.__stableRaf = requestAnimationFrame(sample)
  }
  window.__stableRaf = requestAnimationFrame(sample)
  const observer = new MutationObserver(() => sample())
  observer.observe(rowsRoot, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'data-state', 'data-stream-state'] })
  sample()
  window.__stableStop = () => {
    cancelAnimationFrame(window.__stableRaf)
    observer.disconnect()
    window.__stableStopped = true
    sample()
    cancelAnimationFrame(window.__stableRaf)
    return window.__stableFrames
  }
  window.__stableMeta = { installed: true }
  return true
})()`

const DOT_STYLE = `(() => {
  const dot = document.querySelector('.row-tool-stream .tool-stream-dot')
  if (!dot) return null
  const style = getComputedStyle(dot)
  return { animationName: style.animationName, transform: style.transform, cardHeight: document.querySelector('.row-tool-stream .tool').getBoundingClientRect().height }
})()`

function maxDelta(values: number[]): number {
  let best = 0
  for (let index = 1; index < values.length; index += 1) {
    const delta = Math.abs(values[index]! - values[index - 1]!)
    if (delta > best) best = delta
  }
  return best
}

function analyzeFrames(frames: Array<Record<string, any>>, label: string): { heights: number[]; states: string[] } {
  assert.ok(frames.length >= 8, `${label}: expected live frames, got ${frames.length}`)
  const maxCards = Math.max(...frames.map((entry) => entry.cards.length))
  assert.equal(maxCards, 3, `${label}: three tool cards landed`)
  const finalStates: string[] = []
  for (let index = 0; index < 3; index += 1) {
    const present = frames.filter((entry) => entry.cards.length > index)
    assert.ok(present.length >= 2, `${label}: card ${index} was sampled`)
    const heights = present.map((entry) => entry.cards[index].height as number)
    const inRowTops = present.map((entry) => entry.cards[index].inRowTop as number)
    const rowHeights = present.map((entry) => entry.cards[index].rowHeight as number)
    const streams = new Set(present.map((entry) => entry.cards[index].stream as string))
    assert.equal(heights.every((height) => Math.abs(height - 64) < 0.05), true, `${label}: card ${index} stays 64px, got ${[...new Set(heights)].join(",")}`)
    assert.ok(maxDelta(heights) < 0.05, `${label}: card ${index} height never moves`)
    assert.equal(inRowTops.every((value) => Math.abs(value - 8) < 0.05), true, `${label}: card ${index} keeps its row inset`)
    assert.ok(maxDelta(rowHeights) < 0.05, `${label}: card ${index} row height never moves, got ${maxDelta(rowHeights)}`)
    const rowSpans = new Set(rowHeights.map((value) => Math.round(value * 100) / 100))
    assert.equal(rowSpans.size, 1, `${label}: card ${index} row keeps one height across all states, got ${[...rowSpans].join(",")}`)
    const gaps = present.map((entry) => entry.cards[index].nextGap as number | null).filter((value): value is number => value !== null)
    if (gaps.length > 1) assert.ok(maxDelta(gaps) <= 1.5, `${label}: the row below card ${index} never moves, got ${maxDelta(gaps)}`)
    finalStates.push(present[present.length - 1]!.cards[index].state as string)
    assert.ok(streams.has("streaming") || index > 0, `${label}: card ${index} kept its streaming state while live`)
  }
  assert.deepEqual(finalStates, ["ok", "ok", "fail"], `${label}: ok and error states land on the fixed cards`)
  const withMarker = frames.filter((entry) => entry.markerTop !== null)
  assert.ok(withMarker.length >= 1, `${label}: the reply row below was sampled`)
  const markerGap = withMarker.map((entry) => (entry.markerTop as number) - (entry.cards[2].bottom as number))
  assert.ok(maxDelta(markerGap) <= 1.5, `${label}: the reply row keeps its distance from the last tool card`)
  const markerTop = withMarker.map((entry) => entry.markerTop as number)
  assert.ok(maxDelta(markerTop) <= 1.5, `${label}: the reply row never moves once it lands`)
  assert.equal(frames.every((entry) => entry.overflow === 0), true, `${label}: no horizontal overflow in any frame`)
  const last = frames[frames.length - 1]!
  assert.equal(last.reserveTimes, 0, `${label}: no reserved clock remains after upgrade`)
  assert.equal(last.rowTimes, 3, `${label}: every tool row carries its one real clock`)
  const summaries = frames.flatMap((entry) => entry.cards.map((card: Record<string, any>) => String(card.summary)))
  assert.equal(summaries.some((text) => text.includes("\n")), false, `${label}: every argument summary stays one line`)
  const withDots = frames.filter((entry) => entry.cards.some((card: Record<string, any>) => card.dots === 3))
  assert.ok(withDots.length > 0, `${label}: placeholder dots were painted`)
  return { heights: frames.flatMap((entry) => entry.cards.map((card: Record<string, any>) => Number(card.height))), states: finalStates }
}

async function assertFinalCards(page: StablePage, label: string): Promise<void> {
  await page.waitFor(`document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes(${JSON.stringify(MARKER)}))`, 25_000)
  const facts = await page.evaluate<Record<string, any>>(`(() => {
    const cards = Array.from(document.querySelectorAll('.row-tool .tool')).filter((card) => !card.classList.contains('job') && !card.classList.contains('has-media'))
    return {
      names: cards.map((card) => card.querySelector('.tool-name') ? card.querySelector('.tool-name').textContent : ''),
      heights: cards.map((card) => card.getBoundingClientRect().height),
      states: cards.map((card) => card.dataset.state || ''),
      outputs: cards.map((card) => card.querySelector('.tool-out-line') ? card.querySelector('.tool-out-line').textContent : ''),
      preLengths: cards.map((card) => card.querySelector('.tool-pre') ? card.querySelector('.tool-pre').textContent.length : 0),
      detailsOpen: cards.map((card) => card.dataset.detailOpen || ''),
      argsHidden: cards.map((card) => card.querySelector('.tool-args-wrap').hidden),
      detailsMounted: cards.map((card) => Boolean(card.querySelector('.tool-out'))),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      theme: document.documentElement.dataset.theme || '',
      visible: cards.every((card) => {
        const head = card.querySelector('.tool-head')
        const outHead = card.querySelector('.tool-out > .disclosure-head')
        return head && outHead && getComputedStyle(head).visibility === 'visible' && getComputedStyle(outHead).visibility === 'visible'
      }),
    }
  })()`)
  assert.deepEqual(facts.names, ["search_context", "search_context", "search_context"], `${label}: tool order`)
  assert.equal(facts.heights.every((height: number) => Math.abs(height - 64) < 0.05), true, `${label}: all cards stay 64px, got ${facts.heights.join(",")}`)
  assert.deepEqual(facts.states, ["ok", "ok", "fail"], `${label}: ok and error states`)
  assert.ok(facts.outputs[1].length > 0, `${label}: result summary lands in the fixed row`)
  assert.ok(facts.preLengths[1] > 100, `${label}: the long result stays readable inside the closed detail`)
  assert.ok(facts.outputs[2].length > 0, `${label}: error summary lands in the fixed row`)
  assert.deepEqual(facts.detailsOpen, ["", "", ""], `${label}: details start closed`)
  assert.equal(facts.argsHidden.every((hidden: boolean) => hidden === false), true, `${label}: long arguments were filled`)
  assert.equal(facts.detailsMounted.every((mounted: boolean) => mounted === true), true, `${label}: every output disclosure stays mounted`)
  assert.equal(facts.visible, true, `${label}: head and output summary stay visible`)
  assert.equal(facts.overflow, 0, `${label}: final page fits`)
  return
}

async function checkDetailToggle(page: StablePage, label: string): Promise<void> {
  const opened = await page.evaluate<Record<string, any>>(`(() => {
    const card = document.querySelectorAll('.row-tool .tool')[0]
    const head = card.querySelector('.tool-out > .disclosure-head')
    head.click()
    const rect = card.getBoundingClientRect()
    const pre = card.querySelector('.tool-pre')
    const args = card.querySelector('.tool-args')
    return {
      height: rect.height,
      detail: card.dataset.detailOpen || '',
      expanded: head.getAttribute('aria-expanded'),
      argsVisible: args.getBoundingClientRect().height > 0,
      preVisible: pre.getBoundingClientRect().height > 0,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`)
  assert.equal(opened.detail, "true", `${label}: the detail layer opens on request`)
  assert.equal(opened.expanded, "true", `${label}: the disclosure names its state`)
  assert.ok(opened.height > 64, `${label}: the opened detail is allowed to grow`)
  assert.equal(opened.argsVisible, true, `${label}: full arguments are visible inside the detail`)
  assert.equal(opened.preVisible, true, `${label}: full output is visible inside the detail`)
  assert.equal(opened.overflow, 0, `${label}: opened detail fits`)
  const closed = await page.evaluate<Record<string, any>>(`(() => {
    const card = document.querySelectorAll('.row-tool .tool')[0]
    card.querySelector('.tool-out > .disclosure-head').click()
    return { height: card.getBoundingClientRect().height, detail: card.dataset.detailOpen || '' }
  })()`)
  assert.equal(closed.height, 64, `${label}: closing returns to the fixed height`)
  assert.equal(closed.detail, "", `${label}: the detail layer closes again`)
}

async function reloadCheck(page: StablePage, label: string): Promise<void> {
  await page.reload()
  await page.waitFor(`Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes(${JSON.stringify(MARKER)}))`, 20_000)
  await assertFinalCards(page, `${label} reload`)
  assert.equal(await noOverflow(page as never), true, `${label}: reload page fits`)
}

test("tool cards hold one fixed height from placeholder through long arguments, ok, error and reload on four viewports", { timeout: 180_000 }, async () => {
  const llm = await startScriptLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-stable-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-stable-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-stable-chrome-"))
  const running = await startServer({
    root,
    agent: "stable",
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
    const from = devtools.events.length
    const pages: Array<{ page: StablePage; config: StableConfig }> = []
    for (const config of CONFIGS) pages.push({ page: await openStablePage(devtools, running.url, config), config })
    await waitForStream(running, pages.length)
    for (const { page } of pages) await page.evaluate(RECORDER)
    llm.push(longArgsHandler())
    llm.push(parallelSearchHandler())
    llm.push(finalReplyHandler())
    await sendTurn(running, "固定高度工具卡验证")
    for (const { page, config } of pages) {
      await page.waitFor(`document.querySelector('.row-tool-stream .tool-stream-label')?.textContent === '正在调用 search_context…'`, 10_000)
      const dot = await page.evaluate<Record<string, any> | null>(DOT_STYLE)
      assert.ok(dot, `${config.label}: placeholder dots sampled while streaming`)
      assert.ok(Math.abs(Number(dot.cardHeight) - 64) < 0.05, `${config.label}: placeholder is already 64px`)
      if (config.reduced) {
        assert.equal(dot.animationName, "none", `${config.label}: reduced motion stops the dots`)
        assert.equal(dot.transform, "none", `${config.label}: reduced motion keeps the dots still`)
      } else {
        assert.equal(dot.animationName, "tool-stream-pulse", `${config.label}: dots keep the pulse`)
      }
    }
    await waitForMark(llm, "stable:reply")
    for (const { page, config } of pages) {
      await assertFinalCards(page, config.label)
      const frames = await page.evaluate<Array<Record<string, any>>>("window.__stableStop()")
      analyzeFrames(frames, config.label)
      const errors = await page.evaluate<string[]>("window.__pageErrors")
      assert.deepEqual(errors, [], `${config.label}: no page errors`)
    }
    for (const { page, config } of pages) await reloadCheck(page, config.label)
    await checkDetailToggle(pages[0]!.page, CONFIGS[0]!.label)
    assert.deepEqual(consoleErrors(devtools.events, from), [])
    for (const { page } of pages) await page.close()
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

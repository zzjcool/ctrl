import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp, readFile } from "node:fs/promises"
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
const ORDER_CONFIGS: Array<{ viewport: Viewport; scheme: "light" | "dark"; label: string }> = [
  { viewport: DESKTOP, scheme: "light", label: "desktop-light" },
  { viewport: DESKTOP, scheme: "dark", label: "desktop-dark" },
  { viewport: MOBILE, scheme: "light", label: "mobile-light" },
  { viewport: MOBILE, scheme: "dark", label: "mobile-dark" },
]

interface LlmMark {
  phase: string
  at: number
}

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
  marks: LlmMark[]
  push(handler: Handler): void
  requests(): number
  active(): number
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

function writerFor(response: ServerResponse, id: number, marks: LlmMark[], timers: Set<ReturnType<typeof setTimeout>>): FrameWriter {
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
  const marks: LlmMark[] = []
  const timers = new Set<ReturnType<typeof setTimeout>>()
  let requestCount = 0
  let activeCount = 0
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
      activeCount += 1
      let done = false
      response.on("close", () => {
        if (done) return
        done = true
        activeCount -= 1
      })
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
        active: () => activeCount,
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

function splitPieces(text: string, count: number): string[] {
  const size = Math.ceil(text.length / count)
  const pieces: string[] = []
  for (let index = 0; index < text.length; index += size) pieces.push(text.slice(index, index + size))
  return pieces
}

function slowToolHandler(): Handler {
  return (writer) => {
    const full = JSON.stringify({ query: "streaming placeholder" })
    const pieces = splitPieces(full, 4)
    writer.write({
      role: "assistant",
      tool_calls: [{ index: 0, id: "call_slow", type: "function", function: { name: "", arguments: "" } }],
    })
    writer.mark("slow:first")
    writer.later(550, () => {
      writer.write({ tool_calls: [{ index: 0, function: { name: "search_context" } }] })
      writer.mark("slow:name")
      let index = 0
      const next = (): void => {
        if (index >= pieces.length) {
          writer.write({}, "tool_calls")
          writer.end("slow:done")
          return
        }
        writer.write({ tool_calls: [{ index: 0, function: { arguments: pieces[index] } }] })
        index += 1
        writer.later(280, next)
      }
      writer.later(260, next)
    })
  }
}

function finalReplyHandler(text: string, markName: string): Handler {
  return (writer) => {
    writer.write({ role: "assistant", content: text }, "stop")
    writer.end(markName)
  }
}

function parallelToolsHandler(): Handler {
  return (writer) => {
    const argsA = JSON.stringify({ query: "streaming placeholder" })
    const argsB = JSON.stringify({ mode: "ls" })
    writer.write({
      role: "assistant",
      tool_calls: [
        { index: 0, id: "call_par_a", type: "function", function: { name: "search_context", arguments: argsA.slice(0, 8) } },
        { index: 1, id: "call_par_b", type: "function", function: { name: "recall", arguments: argsB.slice(0, 8) } },
      ],
    })
    writer.mark("parallel:first")
    writer.later(360, () => {
      writer.write({ tool_calls: [{ index: 1, function: { arguments: argsB.slice(8) } }] })
      writer.mark("parallel:b-done")
      writer.later(360, () => {
        writer.write({ tool_calls: [{ index: 0, function: { arguments: argsA.slice(8) } }] })
        writer.mark("parallel:a-done")
        writer.later(360, () => {
          writer.write({}, "tool_calls")
          writer.end("parallel:done")
        })
      })
    })
  }
}

function abortHandler(): Handler {
  return (writer) => {
    const full = JSON.stringify({ query: "streaming placeholder" })
    writer.write({
      role: "assistant",
      tool_calls: [{ index: 0, id: "call_abort", type: "function", function: { name: "search_context", arguments: full.slice(0, 8) } }],
    })
    writer.mark("abort:first")
    writer.later(700, () => {
      writer.write({ tool_calls: [{ index: 0, function: { arguments: full.slice(8) } }] })
      writer.mark("abort:more")
    })
  }
}

function waitForMark(llm: ScriptLlm, phase: string, timeoutMs = 10_000): Promise<number> {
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

async function waitForStreamCount(running: RunningServer, expected: number): Promise<void> {
  const deadline = Date.now() + 8_000
  while ((running.ctx.streams?.stats()?.active ?? 0) !== expected) {
    if (Date.now() > deadline) throw new Error(`expected ${expected} active streams, got ${running.ctx.streams?.stats()?.active ?? 0}`)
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

const RECORDER = `(() => {
  window.__toolEvents = []
  window.__pageErrors = window.__pageErrors || []
  window.addEventListener('error', (event) => window.__pageErrors.push(String(event.message || event.error)))
  window.addEventListener('unhandledrejection', (event) => window.__pageErrors.push(String(event.reason)))
  const snap = (reason) => {
    const root = document.getElementById('rows')
    const placeholders = root ? Array.from(root.querySelectorAll('.row-tool-stream')) : []
    const placeholder = placeholders[0] || null
    const card = placeholder ? placeholder.querySelector('.tool') : null
    const official = root ? Array.from(root.querySelectorAll('.row-tool:not(.row-tool-stream) .tool')) : []
    window.__toolEvents.push({
      reason,
      at: Math.round(performance.now()),
      labels: placeholders.map((row) => row.querySelector('.tool-stream-label')?.textContent ?? ''),
      names: placeholders.map((row) => row.querySelector('.tool-name')?.textContent ?? ''),
      args: placeholders.map((row) => row.querySelector('.tool-stream-args')?.textContent ?? ''),
      notes: placeholders.map((row) => row.querySelector('.tool-stream-note')?.textContent ?? ''),
      dots: placeholder ? placeholder.querySelectorAll('.tool-stream-dot').length : 0,
      label: placeholder?.querySelector('.tool-stream-label')?.textContent ?? '',
      name: card?.querySelector('.tool-name')?.textContent ?? '',
      argText: placeholder?.querySelector('.tool-stream-args')?.textContent ?? '',
      note: placeholder?.querySelector('.tool-stream-note')?.textContent ?? '',
      placeholderCount: placeholders.length,
      officialCount: official.length,
      streaming: card ? card.classList.contains('is-streaming') : false,
    })
    if (window.__toolEvents.length > 240) window.__toolEvents.shift()
  }
  snap('init')
  const observer = new MutationObserver(() => snap('mutation'))
  observer.observe(document.getElementById('rows'), {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class', 'data-stream-state'],
  })
  window.__toolRecObserver?.disconnect()
  window.__toolRecObserver = observer
  return true
})()`

function sampleFramesScript(): string {
  return `new Promise((resolve) => {
    const frames = []
    const step = (stamp) => {
      const dots = Array.from(document.querySelectorAll('.row-tool-stream .tool-stream-dot'))
      frames.push({
        t: Math.round(stamp),
        dots: dots.map((dot) => {
          const style = getComputedStyle(dot)
          const rect = dot.getBoundingClientRect()
          return { opacity: style.opacity, transform: style.transform, top: Math.round(rect.top * 100) / 100, left: Math.round(rect.left * 100) / 100 }
        }),
      })
      if (frames.length >= 10) resolve(frames)
      else requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  })`
}

function placeholderScript(): string {
  return `(() => {
    const root = document.getElementById('rows')
    const rows = Array.from(root.querySelectorAll('.row-tool-stream'))
    const first = rows[0] || null
    const card = first ? first.querySelector('.tool') : null
    return {
      labels: rows.map((row) => row.querySelector('.tool-stream-label')?.textContent ?? ''),
      args: rows.map((row) => row.querySelector('.tool-stream-args')?.textContent ?? ''),
      notes: rows.map((row) => row.querySelector('.tool-stream-note')?.textContent ?? ''),
      dots: rows.map((row) => row.querySelectorAll('.tool-stream-dot').length),
      names: rows.map((row) => row.querySelector('.tool-name')?.textContent ?? ''),
      placeholderCount: rows.length,
      officialCount: root.querySelectorAll('.row-tool:not(.row-tool-stream) .tool').length,
      streaming: card ? card.classList.contains('is-streaming') : false,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`
}

interface PageEntry {
  page: PageContext
  label: string
}

async function waitForSlowPlaceholder(entries: PageEntry[]): Promise<void> {
  for (const { page } of entries) {
    await page.waitFor(
      `Array.from(document.querySelectorAll('.row-tool-stream')).some((row) => row.querySelector('.tool-stream-label')?.textContent === '正在调用 search_context…')`,
      8_000,
    )
  }
  for (const { page, label } of entries) {
    const facts = await page.evaluate<Record<string, any>>(placeholderScript())
    assert.equal(facts.placeholderCount, 1, `${label}: one placeholder`)
    assert.equal(facts.officialCount, 0, `${label}: no official card yet`)
    assert.deepEqual(facts.labels, ["正在调用 search_context…"], `${label}: known name label`)
    assert.deepEqual(facts.names, ["search_context"], `${label}: known tool name`)
    assert.deepEqual(facts.dots, [3], `${label}: three pulsing dots`)
    assert.equal(facts.streaming, true, `${label}: streaming class`)
    assert.equal(facts.notes[0], "正在生成参数…", `${label}: parameter note`)
    assert.equal(facts.overflow, 0, `${label}: no horizontal overflow`)
    assert.equal(await noOverflow(page), true, `${label}: page fits`)
    await page.evaluate(`(() => {
      const row = document.querySelector('.row-tool-stream')
      if (row) {
        row.__rowKept = 'kept'
        const card = row.querySelector('.tool')
        if (card) card.__cardKept = 'kept'
      }
      return true
    })()`)
  }
}

async function assertAnimationFrames(page: PageContext): Promise<void> {
  const frames = await page.evaluate<Array<{ t: number; dots: Array<Record<string, unknown>> }>>(sampleFramesScript())
  assert.ok(frames.length >= 6, `expected at least 6 sampled frames, got ${frames.length}`)
  for (const frame of frames) assert.equal(frame.dots.length, 3, "three dots in every frame")
  const styles = new Set(frames.map((frame) => JSON.stringify(frame.dots)))
  assert.ok(styles.size >= 4, `expected dot animation to move across frames, got ${styles.size} states`)
  const tops = new Set(frames.flatMap((frame) => frame.dots.map((dot) => String(dot.transform))))
  assert.ok(tops.size >= 2, `expected dot transform to change, got ${JSON.stringify([...tops])}`)
}

async function stampAndWaitOfficial(entries: PageEntry[], marker: string, expectedOfficial: number): Promise<void> {
  for (const { page, label } of entries) {
    await page.waitFor(
      `document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes(${JSON.stringify(marker)}))`,
      25_000,
    )
    const facts = await page.evaluate<Record<string, any>>(`(() => {
      const root = document.getElementById('rows')
      const toolRows = Array.from(root.querySelectorAll('.row-tool'))
      const cards = toolRows.map((row) => row.querySelector('.tool')).filter(Boolean)
      return {
        placeholderCount: root.querySelectorAll('.row-tool-stream').length,
        streamPanels: root.querySelectorAll('.tool-stream').length,
        toolRowCount: toolRows.length,
        toolCardCount: cards.length,
        keptRows: toolRows.filter((row) => row.__rowKept === 'kept').length,
        keptCards: cards.filter((card) => card.__cardKept === 'kept').length,
        streamingCards: cards.filter((card) => card.classList.contains('is-streaming')).length,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      }
    })()`)
    assert.equal(facts.placeholderCount, 0, `${label}: no placeholder after official card`)
    assert.equal(facts.streamPanels, 0, `${label}: no streaming panel after upgrade`)
    assert.equal(facts.toolRowCount, expectedOfficial, `${label}: one row per tool call`)
    assert.equal(facts.toolCardCount, expectedOfficial, `${label}: one card per tool call`)
    assert.equal(facts.keptRows, expectedOfficial, `${label}: placeholder row reused`)
    assert.equal(facts.keptCards, expectedOfficial, `${label}: placeholder card reused`)
    assert.equal(facts.streamingCards, 0, `${label}: streaming class cleared`)
    assert.equal(facts.overflow, 0, `${label}: still no overflow`)
  }
}

async function checkRecorderTimeline(page: PageContext): Promise<void> {
  const events = await page.evaluate<Array<Record<string, any>>>("window.__toolEvents")
  const labels = events.map((event) => String(event.label || "")).filter(Boolean)
  assert.ok(labels.includes("正在调用工具…"), "unknown tool placeholder was painted")
  assert.ok(labels.includes("正在调用 search_context…"), "known tool placeholder was painted")
  const args = Array.from(new Set(events.map((event) => String(event.argText || "")).filter((text) => text && text !== "…")))
  assert.ok(args.length >= 2, `expected partial argument previews to grow, got ${JSON.stringify(args)}`)
  assert.ok(events.some((event) => event.note === "参数已生成，等待执行…"), "done note painted before official event")
  assert.ok(events.some((event) => event.placeholderCount === 0 && event.officialCount === 1), "official card replaced placeholder")
}

async function runSlowBroadcast(devtools: Devtools, running: RunningServer, llm: ScriptLlm): Promise<PageEntry[]> {
  const entries: PageEntry[] = []
  const configs: Array<{ viewport: Viewport; scheme: "light" | "dark"; label: string }> = [
    { viewport: DESKTOP, scheme: "light", label: "desktop-light" },
    { viewport: DESKTOP, scheme: "dark", label: "desktop-dark" },
    { viewport: MOBILE, scheme: "light", label: "mobile-light" },
    { viewport: MOBILE, scheme: "dark", label: "mobile-dark" },
  ]
  for (const config of configs) {
    const page = await openPage(devtools, running.url, config.viewport, config.scheme)
    await page.evaluate(RECORDER)
    entries.push({ page, label: config.label })
  }
  await waitForStream(running, entries.length)
  llm.push(slowToolHandler())
  const marker = "慢速参数已完成，现在展示正式工具卡片。"
  llm.push(finalReplyHandler(marker, "slow:reply"))
  await sendTurn(running, "流式工具调用慢速验证")
  await waitForSlowPlaceholder(entries)
  const firstAt = await waitForMark(llm, "slow:first")
  const placeholderAt = Date.now()
  assert.ok(placeholderAt - firstAt < 6_000, "placeholder arrived promptly after the first stream chunk")
  await assertAnimationFrames(entries[3]!.page)
  const doneAt = await waitForMark(llm, "slow:done")
  assert.ok(placeholderAt < doneAt, "placeholder appeared before the tool stream finished")
  await stampAndWaitOfficial(entries, marker, 1)
  await checkRecorderTimeline(entries[0]!.page)
  return entries
}

async function runParallelCase(page: PageContext, running: RunningServer, llm: ScriptLlm): Promise<void> {
  await page.evaluate(RECORDER)
  llm.push(parallelToolsHandler())
  const marker = "两个正式工具卡片都已到位。"
  llm.push(finalReplyHandler(marker, "parallel:reply"))
  await sendTurn(running, "并行两个工具调用")
  await page.waitFor(`document.querySelectorAll('.row-tool-stream').length === 2`, 8_000)
  const during = await page.evaluate<Record<string, any>>(placeholderScript())
  assert.equal(during.placeholderCount, 2, "two independent placeholders")
  assert.deepEqual(during.names, ["search_context", "recall"], "both tool names arrive in index order")
  assert.deepEqual(during.dots, [3, 3], "each placeholder has its own dots")
  assert.equal(during.officialCount, 1, "only the previous turn's official card exists while streaming")
  await page.evaluate(`(() => {
    document.querySelectorAll('.row-tool-stream').forEach((row) => {
      row.__rowKept = 'parallel'
      const card = row.querySelector('.tool')
      if (card) card.__cardKept = 'parallel'
    })
  })()`)
  await page.waitFor(
    `document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes(${JSON.stringify(marker)}))`,
    25_000,
  )
  const after = await page.evaluate<Record<string, any>>(`(() => {
    const root = document.getElementById('rows')
    const toolRows = Array.from(root.querySelectorAll('.row-tool'))
    const keptRows = toolRows.filter((row) => row.__rowKept === 'parallel')
    const keptCards = keptRows.map((row) => row.querySelector('.tool')).filter((card) => card && card.__cardKept === 'parallel')
    const text = toolRows.map((row) => row.textContent || '').join('\\n')
    return {
      placeholderCount: root.querySelectorAll('.row-tool-stream').length,
      streamPanels: root.querySelectorAll('.tool-stream').length,
      toolRowCount: toolRows.length,
      keptRowCount: keptRows.length,
      keptCardCount: keptCards.length,
      streamingCards: toolRows.filter((row) => row.querySelector('.tool.is-streaming')).length,
      hasSearchName: text.includes("search_context"),
      hasRecallName: text.includes("recall"),
      hasOutput: root.querySelectorAll('.row-tool .tool-out').length >= 3,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`)
  assert.equal(after.placeholderCount, 0, "parallel placeholders cleared")
  assert.equal(after.streamPanels, 0, "parallel panels cleared")
  assert.equal(after.toolRowCount, 3, "previous plus two official tool rows")
  assert.equal(after.keptRowCount, 2, "both placeholder rows reused")
  assert.equal(after.keptCardCount, 2, "both placeholder cards reused")
  assert.equal(after.streamingCards, 0, "no streaming class remains")
  assert.equal(after.hasSearchName, true, "search_context card rendered")
  assert.equal(after.hasRecallName, true, "recall card rendered")
  assert.equal(after.hasOutput, true, "tool outputs rendered")
  assert.equal(after.overflow, 0, "no overflow after parallel tools")
}

async function runAbortCase(page: PageContext, running: RunningServer, llm: ScriptLlm): Promise<void> {
  llm.push(abortHandler())
  await sendTurn(running, "中止中的工具占位")
  await page.waitFor(`document.querySelector('.row-tool-stream .tool-stream-label')?.textContent === '正在调用 search_context…'`, 8_000)
  const before = await page.evaluate<Record<string, any>>(placeholderScript())
  assert.equal(before.placeholderCount, 1, "placeholder visible before abort")
  assert.equal(before.streaming, true, "placeholder streaming before abort")
  await page.evaluate(`document.getElementById('stop-button').click()`)
  await page.waitFor(`document.getElementById('run-panel').hidden === true`, 8_000)
  await page.waitFor(`document.querySelectorAll('.row-tool-stream').length === 0`, 8_000)
  await page.waitFor(`Array.from(document.querySelectorAll('.row-error')).some((row) => (row.textContent || '').includes('turn aborted by the user'))`, 6_000)
  const after = await page.evaluate<Record<string, any>>(`(() => ({
    placeholderCount: document.querySelectorAll('.row-tool-stream').length,
    streamPanels: document.querySelectorAll('.tool-stream').length,
    streamingCards: document.querySelectorAll('.tool.is-streaming').length,
    errors: Array.from(document.querySelectorAll('.row-error')).map((row) => row.textContent || ''),
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }))()`)
  assert.equal(after.placeholderCount, 0, "aborted placeholder removed")
  assert.equal(after.streamPanels, 0, "aborted panel removed")
  assert.equal(after.streamingCards, 0, "no streaming card remains")
  assert.match(after.errors.join(" "), /turn aborted by the user/)
  assert.equal(after.overflow, 0, "no overflow after abort")
  const deadline = Date.now() + 5_000
  while (llm.active() > 0 && Date.now() < deadline) await sleep(50)
  assert.equal(llm.active(), 0, "aborted upstream stream closed")
  assert.equal(llm.requests(), 5, "abort did not fetch another model response")
}

test("tool call streaming placeholder animates in place, survives viewports, parallel calls and abort", { timeout: 120_000 }, async () => {
  const llm = await startScriptLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-tool-stream-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-tool-stream-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-tool-stream-chrome-"))
  const running = await startServer({
    root,
    agent: "tools",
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
    const entries = await runSlowBroadcast(devtools, running, llm)
    for (const entry of entries.slice(1)) await entry.page.close()
    await waitForStreamCount(running, 1)
    const page = entries[0]!.page
    await page.devtools.send("Page.bringToFront", {}, page.sessionId)
    await runParallelCase(page, running, llm)
    await runAbortCase(page, running, llm)
    assert.deepEqual(consoleErrors(devtools.events, from), [])
    await page.close()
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

const HOLD_EVENT_POLLS = `(() => {
  if (window.__timelineFetchHeld !== undefined) return true
  const original = window.fetch.bind(window)
  window.__timelineFetchHeld = true
  window.__timelineFetchWaiters = []
  window.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input && input.url ? input.url : String(input)
    if (window.__timelineFetchHeld && /\\/api\\/v1\\/agent\\/events\\?since=/.test(url)) {
      return new Promise((resolve, reject) => {
        window.__timelineFetchWaiters.push(() => original(input, init).then(resolve, reject))
      })
    }
    return original(input, init)
  }
  return true
})()`

const RELEASE_EVENT_POLLS = `(() => {
  window.__timelineFetchHeld = false
  const waiters = window.__timelineFetchWaiters.splice(0)
  for (const run of waiters) run()
  return waiters.length
})()`

const ORDER_SNAPSHOT = `(() => {
  const rows = Array.from(document.querySelectorAll('#rows .row')).filter((row) => row.classList.contains('row-user') || row.classList.contains('row-tool') || (row.classList.contains('row-agent') && !row.classList.contains('row-partial') && !row.classList.contains('row-thinking')))
  return rows.map((row) => ({
    type: row.dataset.type,
    cls: row.className,
    seq: row.dataset.seq ? Number(row.dataset.seq) : null,
    text: (row.textContent || '').replace(/\\s+/g, ' ').trim(),
    toolName: row.querySelector('.tool-name')?.textContent || '',
    placeholder: row.classList.contains('row-tool-stream'),
  }))
})()`

async function waitForToolCallEvents(running: RunningServer, count: number): Promise<void> {
  const file = path.join(running.ctx.agentHome, "sessions", "main", "events.jsonl")
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    try {
      const raw = await readFile(file, "utf8")
      if ((raw.match(/"type":"tool_call"/g) ?? []).length >= count) return
    } catch {}
    await sleep(50)
  }
  throw new Error(`events log never carried ${count} tool_call events`)
}

function assertOrder(snapshot: Array<Record<string, any>>, marker: string, label: string): void {
  const userAt = snapshot.findIndex((row) => row.type === "user_message")
  const toolAt = snapshot.map((row) => row.type === "tool_call").indexOf(true)
  const lastToolAt = snapshot.map((row) => row.type === "tool_call").lastIndexOf(true)
  const replyAt = snapshot.findIndex((row) => row.type === "assistant_message" && String(row.text || "").includes(marker))
  assert.ok(userAt >= 0, `${label}: user row present`)
  assert.ok(toolAt >= 0, `${label}: tool card present`)
  assert.ok(replyAt >= 0, `${label}: final assistant row present`)
  assert.ok(userAt < toolAt, `${label}: user message must sit above tool cards, got ${JSON.stringify(snapshot.map((row) => row.type))}`)
  assert.ok(lastToolAt < replyAt, `${label}: tool cards must sit above the final assistant reply`)
  assert.equal(snapshot[toolAt]?.toolName, "search_context", `${label}: first tool stays first`)
  assert.equal(snapshot[lastToolAt]?.toolName, "recall", `${label}: second tool stays second`)
  assert.equal(snapshot.some((row) => row.placeholder), false, `${label}: no placeholder left behind`)
}

test("user message stays above streaming and official tool cards live and after reload on both viewports and themes", { timeout: 120_000 }, async () => {
  const llm = await startScriptLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-timeline-order-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-timeline-order-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-timeline-order-chrome-"))
  const running = await startServer({
    root,
    agent: "order",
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
    const pages: PageEntry[] = []
    for (const config of ORDER_CONFIGS) {
      const page = await openPage(devtools, running.url, config.viewport, config.scheme)
      pages.push({ page, label: config.label })
    }
    await waitForStream(running, pages.length)
    for (const { page } of pages) await page.evaluate(HOLD_EVENT_POLLS)
    const marker = "顺序修复验证完成。"
    llm.push(parallelToolsHandler())
    llm.push(finalReplyHandler(marker, "order:reply"))
    await sendTurn(running, "先发用户消息再调用工具")
    for (const { page } of pages) {
      await page.waitFor(`document.querySelectorAll('.row-tool-stream').length === 2`, 12_000)
      await page.waitFor(`Array.from(document.querySelectorAll('.row-tool-stream')).every((row) => row.querySelector('.tool-stream-label')?.textContent !== '')`, 8_000)
    }
    await waitForMark(llm, "parallel:done")
    await waitForToolCallEvents(running, 2)
    for (const { page } of pages) await page.evaluate(RELEASE_EVENT_POLLS)
    for (const { page, label } of pages) {
      await page.waitFor(
        `document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes(${JSON.stringify(marker)}))`,
        25_000,
      )
      const live = await page.evaluate<Array<Record<string, any>>>(ORDER_SNAPSHOT)
      assert.equal(live.length, 4, `${label}: one user, two tools and one reply live`)
      assertOrder(live, marker, `${label} live`)
      assert.equal(await noOverflow(page), true, `${label}: live page fits`)
    }
    for (const { page, label } of pages) {
      await page.evaluate(`location.reload()`)
      await page.waitFor(`Boolean(document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting'))`, 20_000)
      await page.waitFor(`Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes(${JSON.stringify(marker)}))`, 15_000)
      const history = await page.evaluate<Array<Record<string, any>>>(ORDER_SNAPSHOT)
      assert.equal(history.length, 4, `${label}: one user, two tools and one reply after reload`)
      assertOrder(history, marker, `${label} reload`)
      assert.equal(await noOverflow(page), true, `${label}: reload page fits`)
    }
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

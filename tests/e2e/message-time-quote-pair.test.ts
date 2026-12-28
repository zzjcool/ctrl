import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdir, mkdtemp } from "node:fs/promises"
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

const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false, dpr: 1 }
const SHOTS = "/tmp/ctrl-message-time-quote-shots"
const MARKER = "TIME-QUOTE-PAIR-END"

interface FrameWriter {
  write(delta: Record<string, unknown>, finish?: string | null): void
  end(): void
  later(ms: number, run: () => void): void
}

type Handler = (writer: FrameWriter) => void

interface ScriptLlm {
  url: string
  push(handler: Handler): void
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

function writerFor(response: ServerResponse, id: number, timers: Set<ReturnType<typeof setTimeout>>): FrameWriter {
  const write = (delta: Record<string, unknown>, finish: string | null = null): void => {
    if (response.destroyed || response.writableEnded) return
    response.write(frame(id, delta, finish))
  }
  const end = (): void => {
    if (response.destroyed || response.writableEnded) return
    response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`)
    response.write("data: [DONE]\n\n")
    response.end()
  }
  const later = (ms: number, run: () => void): void => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      if (!response.destroyed && !response.writableEnded) run()
    }, ms)
    timers.add(timer)
  }
  return { write, end, later }
}

function startScriptLlm(): Promise<ScriptLlm> {
  const queue: Handler[] = []
  const timers = new Set<ReturnType<typeof setTimeout>>()
  let requests = 0
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
    request.on("end", () => {
      requests += 1
      const handler = queue.shift()
      if (!handler) {
        response.writeHead(500, { "content-type": "application/json" })
        response.end(JSON.stringify({ error: { message: "script llm queue drained" } }))
        return
      }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      response.flushHeaders?.()
      handler(writerFor(response, requests, timers))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo
      resolve({
        url: `http://127.0.0.1:${address.port}/v1`,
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

function slowToolHandler(callId: string): Handler {
  return (writer) => {
    const full = JSON.stringify({ query: "message time quote pair" })
    writer.write({
      role: "assistant",
      tool_calls: [{ index: 0, id: callId, type: "function", function: { name: "", arguments: "" } }],
    })
    writer.later(180, () => {
      writer.write({ tool_calls: [{ index: 0, function: { name: "search_context" } }] })
      writer.later(180, () => {
        writer.write({ tool_calls: [{ index: 0, function: { arguments: full.slice(0, 16) } }] })
        writer.later(180, () => {
          writer.write({ tool_calls: [{ index: 0, function: { arguments: full.slice(16) } }] })
          writer.later(1600, () => {
            writer.write({}, "tool_calls")
            writer.end()
          })
        })
      })
    })
  }
}

function finalReplyHandler(marker: string): Handler {
  return (writer) => {
    writer.write({ role: "assistant", content: marker }, "stop")
    writer.end()
  }
}

async function waitForStream(running: RunningServer, expected: number): Promise<void> {
  const deadline = Date.now() + 12_000
  while ((running.ctx.streams?.stats()?.active ?? 0) !== expected) {
    if (Date.now() > deadline) throw new Error(`expected ${expected} active SSE streams, got ${running.ctx.streams?.stats()?.active ?? 0}`)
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

async function waitReady(page: PageContext): Promise<void> {
  await page.waitFor(
    `Boolean(document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting') && document.getElementById('composer') && document.getElementById('input'))`,
    20_000,
  )
  await page.waitFor(`document.body.dataset.conn === 'live'`, 10_000).catch(() => {})
  await page.waitFor(`import('/time-sync.js').then((module) => module.timeState().synced === true)`, 10_000).catch(() => {})
  await sleep(220)
}

function probeScript(): string {
  return `(() => {
    const visible = (node) => {
      if (!node) return false
      const style = getComputedStyle(node)
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false
      const rect = node.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }
    const metaFacts = (row) => {
      if (!row) return null
      const meta = row.querySelector(':scope > .row-meta')
      const time = meta ? meta.querySelector(':scope > .row-time') : null
      const button = meta ? meta.querySelector(':scope > .row-quote-btn') : null
      const timeText = time ? String(time.textContent || '').trim() : ''
      const timeVisible = visible(time) && timeText !== ''
      const buttonVisible = visible(button)
      const timeRect = time ? time.getBoundingClientRect() : null
      const buttonRect = button ? button.getBoundingClientRect() : null
      const aligned = Boolean(timeRect && buttonRect &&
        Math.abs((timeRect.top + timeRect.bottom) / 2 - (buttonRect.top + buttonRect.bottom) / 2) <= 2 &&
        buttonRect.left >= timeRect.right - 0.5 &&
        buttonRect.right <= row.getBoundingClientRect().right + 0.5)
      return {
        hasMeta: Boolean(meta),
        metaVisibility: meta ? getComputedStyle(meta).visibility : '',
        metaPending: meta ? meta.getAttribute('data-time-pending') : null,
        timeClass: time ? String(time.className) : '',
        timeText,
        timeVisible,
        buttonVisible,
        buttonVisibility: button ? getComputedStyle(button).visibility : '',
        buttonAriaHidden: button ? button.getAttribute('aria-hidden') : null,
        buttonTabIndex: button ? button.getAttribute('tabindex') : null,
        aligned,
      }
    }
    const rows = Array.from(document.querySelectorAll('#rows > .row'))
    const isolated = rows.filter((row) => {
      const facts = metaFacts(row)
      return Boolean(facts && facts.hasMeta && facts.buttonVisible && !facts.timeVisible)
    }).map((row) => String(row.className))
    const streamRow = document.querySelector('.row-tool-stream')
    const officialRows = Array.from(document.querySelectorAll('#rows .row-tool:not(.row-tool-stream)'))
    const agentRows = Array.from(document.querySelectorAll('#rows .row-agent:not(.row-partial):not(.row-thinking)'))
    const activeAgent = agentRows.length ? agentRows[agentRows.length - 1] : null
    const card = streamRow ? streamRow.querySelector('.tool') : officialRows.length ? officialRows[officialRows.length - 1].querySelector('.tool') : null
    return {
      isolated,
      streaming: metaFacts(streamRow),
      tool: metaFacts(officialRows.length ? officialRows[officialRows.length - 1] : null),
      agent: metaFacts(activeAgent),
      streamRows: document.querySelectorAll('.row-tool-stream').length,
      officialTools: officialRows.length,
      partialRows: document.querySelectorAll('#rows > .row-partial').length,
      quoteVisibleCount: rows.filter((row) => row.querySelector(':scope > .row-meta > .row-quote-btn')).filter((row) => visible(row.querySelector(':scope > .row-meta > .row-quote-btn'))).length,
      visibleTimeCount: rows.filter((row) => {
        const time = row.querySelector(':scope > .row-meta > .row-time')
        return visible(time) && String(time.textContent || '').trim() !== ''
      }).length,
      cardHasCopy: Boolean(card && card.querySelector('[data-tool-act="copy"]')),
      cardHasDetail: Boolean(card && card.querySelector('[data-tool-act="detail"]')),
      copyVisible: Boolean(card && visible(card.querySelector('[data-tool-act="copy"]'))),
      detailVisible: Boolean(card && visible(card.querySelector('[data-tool-act="detail"]'))),
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      lang: document.documentElement.lang,
    }
  })()`
}

interface MetaFacts {
  hasMeta: boolean
  metaVisibility: string
  metaPending: string | null
  timeClass: string
  timeText: string
  timeVisible: boolean
  buttonVisible: boolean
  buttonVisibility: string
  buttonAriaHidden: string | null
  buttonTabIndex: string | null
  aligned: boolean
}

interface ProbeFacts {
  isolated: string[]
  streaming: MetaFacts | null
  tool: MetaFacts | null
  agent: MetaFacts | null
  streamRows: number
  officialTools: number
  partialRows: number
  quoteVisibleCount: number
  visibleTimeCount: number
  cardHasCopy: boolean
  cardHasDetail: boolean
  copyVisible: boolean
  detailVisible: boolean
  docOverflow: number
  lang: string
}

async function setServerLanguage(origin: string, locale: string): Promise<void> {
  const response = await fetch(`${origin}/api/v1/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ values: { language: locale } }),
  })
  assert.equal(response.ok, true, `settings language ${locale} saved`)
}

interface CaseOptions {
  viewport: Viewport
  scheme: "light" | "dark"
  locale: "zh-CN" | "en-US"
  label: string
}

async function waitStreamingTool(page: PageContext): Promise<void> {
  await page.waitFor(
    `(() => {
      const row = document.querySelector('.row-tool-stream .tool.is-streaming')
      const label = row ? row.querySelector('.tool-stream-label')?.textContent || '' : ''
      return row && label.includes('search_context')
    })()`,
    10_000,
  )
  await sleep(220)
}

async function assertStreaming(page: PageContext, options: CaseOptions): Promise<void> {
  await page.screenshot(path.join(SHOTS, `${options.label}-streaming.png`))
  const streaming = await page.evaluate<ProbeFacts>(probeScript())
  assert.equal(streaming.lang, options.locale, `${options.label}: locale applied`)
  assert.ok(streaming.streaming, `${options.label}: streaming tool row exists`)
  assert.equal(streaming.streaming.timeVisible, false, `${options.label}: streaming time is not visible`)
  assert.equal(streaming.streaming.buttonVisible, false, `${options.label}: streaming quote button is not visible`)
  assert.equal(streaming.streaming.metaPending, "true", `${options.label}: streaming meta is marked pending`)
  assert.equal(streaming.streaming.buttonAriaHidden, "true", `${options.label}: streaming quote control is aria-hidden`)
  assert.equal(streaming.streaming.buttonTabIndex, "-1", `${options.label}: streaming quote control is out of the tab order`)
  assert.deepEqual(streaming.isolated, [], `${options.label}: no isolated quote icon while time is empty`)
  assert.equal(streaming.quoteVisibleCount, streaming.visibleTimeCount, `${options.label}: visible quote icons equal visible clocks`)
  assert.equal(streaming.docOverflow, 0, `${options.label}: no horizontal overflow while streaming`)
  assert.equal(await noOverflow(page), true, `${options.label}: page fits while streaming`)
}

async function waitSettled(page: PageContext, options: CaseOptions): Promise<void> {
  await page.waitFor(
    `document.getElementById('run-panel').hidden === true && !document.querySelector('#rows > .row-partial') && document.querySelectorAll('.row-tool-stream').length === 0 && Array.from(document.querySelectorAll('#rows .row-agent:not(.row-partial)')).some((row) => (row.textContent || '').includes(${JSON.stringify(`${MARKER} ${options.label}`)}))`,
    25_000,
  )
  await sleep(220)
}

function assertSettledMeta(facts: MetaFacts | null, kind: string, label: string): void {
  assert.ok(facts, `${label}: ${kind} meta exists`)
  assert.match(facts.timeText, /^\d{1,2}:\d{2}$/u, `${label}: ${kind} clock text is populated`)
  assert.equal(facts.timeVisible, true, `${label}: ${kind} clock is visible`)
  assert.equal(facts.buttonVisible, true, `${label}: ${kind} quote control is visible`)
  assert.equal(facts.metaVisibility, "visible", `${label}: ${kind} meta is visible`)
  assert.notEqual(facts.metaPending, "true", `${label}: ${kind} meta is settled`)
  assert.equal(facts.buttonAriaHidden, null, `${label}: ${kind} quote control is exposed`)
  assert.equal(facts.aligned, true, `${label}: ${kind} clock and quote control align`)
}

async function assertSettled(page: PageContext, options: CaseOptions): Promise<ProbeFacts> {
  await page.screenshot(path.join(SHOTS, `${options.label}-final.png`))
  const final = await page.evaluate<ProbeFacts>(probeScript())
  assertSettledMeta(final.tool, "tool", options.label)
  assertSettledMeta(final.agent, "assistant", options.label)
  assert.deepEqual(final.isolated, [], `${options.label}: settled rows keep no isolated quote icon`)
  assert.equal(final.quoteVisibleCount, final.visibleTimeCount, `${options.label}: settled quote icons pair with clocks`)
  assert.equal(final.partialRows, 0, `${options.label}: partial row cleared`)
  assert.equal(final.streamRows, 0, `${options.label}: streaming row cleared`)
  assert.equal(final.cardHasCopy, true, `${options.label}: tool copy button exists`)
  assert.equal(final.cardHasDetail, true, `${options.label}: tool detail button exists`)
  assert.equal(final.copyVisible, true, `${options.label}: tool copy button visible`)
  assert.equal(final.detailVisible, true, `${options.label}: tool detail button visible`)
  return final
}

async function exerciseToolControls(page: PageContext, options: CaseOptions): Promise<void> {
  await page.evaluate(`(() => {
    const rows = Array.from(document.querySelectorAll('#rows .row-tool:not(.row-tool-stream)'))
    const button = rows.length ? rows[rows.length - 1].querySelector('[data-tool-act="detail"]') : null
    if (!button) throw new Error('missing latest tool detail button')
    button.click()
    return true
  })()`)
  await page.waitFor(`Boolean(document.querySelector('.tool-detail-overlay'))`, 5_000)
  await page.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`)
  await sleep(140)
  await page.evaluate(`(() => {
    const rows = Array.from(document.querySelectorAll('#rows .row-agent:not(.row-partial):not(.row-thinking)'))
    const button = rows.length ? rows[rows.length - 1].querySelector('.row-quote-btn') : null
    if (!button) throw new Error('missing latest assistant quote button')
    button.click()
    return true
  })()`)
  await sleep(160)
  const quote = await page.evaluate<{ value: string; chips: number }>(`(() => {
    const input = document.getElementById('input')
    return { value: input ? input.value : '', chips: document.querySelectorAll('#composer-mirror .composer-ref-bg').length }
  })()`)
  assert.match(quote.value, /@message/u, `${options.label}: quote button still inserts a quote`)
  assert.ok(quote.chips >= 1, `${options.label}: quote chip renders`)
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    if (input) {
      input.value = ''
      input.dispatchEvent(new Event('input', { bubbles: true }))
      if (typeof input.blur === 'function') input.blur()
    }
    return true
  })()`)
  await sleep(100)
}

async function checkCase(devtools: Devtools, running: RunningServer, llm: ScriptLlm, options: CaseOptions, errorsFrom: number): Promise<void> {
  await setServerLanguage(running.url, options.locale)
  const page = await openPage(devtools, running.url, options.viewport, options.scheme)
  try {
    await waitReady(page)
    await page.waitFor(`document.documentElement.lang === ${JSON.stringify(options.locale)}`, 10_000)
    await waitForStream(running, 1)
    llm.push(slowToolHandler(`call_pair_${options.label}`))
    llm.push(finalReplyHandler(`${MARKER} ${options.label}`))
    await sendTurn(running, `message time quote ${options.label}`)
    await waitStreamingTool(page)
    await assertStreaming(page, options)
    await waitSettled(page, options)
    const final = await assertSettled(page, options)
    await exerciseToolControls(page, options)
    assert.equal(final.docOverflow, 0, `${options.label}: no horizontal overflow after completion`)
    assert.equal(await noOverflow(page), true, `${options.label}: page fits after completion`)
    assert.deepEqual(consoleErrors(devtools.events, errorsFrom), [], `${options.label}: no console errors`)
  } finally {
    await page.close()
    await waitForStream(running, 0).catch(() => {})
  }
}

test("time and quote control stay hidden together while streaming and appear together when settled", { timeout: 120_000 }, async () => {
  await mkdir(SHOTS, { recursive: true })
  const llm = await startScriptLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-message-time-quote-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-message-time-quote-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-message-time-quote-chrome-"))
  const running = await startServer({
    root,
    agent: "message-time-quote",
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
    const cases: Array<{ viewport: Viewport; scheme: "light" | "dark"; locale: "zh-CN" | "en-US"; label: string }> = [
      { viewport: MOBILE, scheme: "light", locale: "zh-CN", label: "390-light-zh" },
      { viewport: MOBILE, scheme: "dark", locale: "en-US", label: "390-dark-en" },
      { viewport: DESKTOP, scheme: "light", locale: "en-US", label: "1280-light-en" },
      { viewport: DESKTOP, scheme: "dark", locale: "zh-CN", label: "1280-dark-zh" },
    ]
    for (const entry of cases) await checkCase(devtools, running, llm, entry, from)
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

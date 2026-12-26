import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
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

interface PageEntry {
  page: PageContext
  label: string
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

function slowPreviewHandler(): Handler {
  return (writer) => {
    const full = JSON.stringify({ file: "stream-preview.md", name: "stream-preview" })
    writer.write({
      role: "assistant",
      tool_calls: [{ index: 0, id: "call_slow_preview", type: "function", function: { name: "preview", arguments: full.slice(0, 14) } }],
    })
    writer.mark("slow-preview:first")
    writer.later(280, () => {
      writer.write({ tool_calls: [{ index: 0, function: { arguments: full.slice(14) } }] })
      writer.write({}, "tool_calls")
      writer.end("slow-preview:done")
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
    const card = placeholder ? placeholder.querySelector('.tool') : root ? root.querySelector('.row-tool:not(.row-tool-stream) .tool') : null
    const official = root ? Array.from(root.querySelectorAll('.row-tool:not(.row-tool-stream) .tool')) : []
    const nameEl = card ? card.querySelector('.tool-name') : null
    const labelEl = card ? card.querySelector('.tool-stream-label') : null
    window.__toolEvents.push({
      reason,
      at: Math.round(performance.now()),
      labels: placeholders.map((row) => row.querySelector('.tool-stream-label')?.textContent ?? ''),
      names: placeholders.map((row) => row.querySelector('.tool-name')?.textContent ?? ''),
      args: placeholders.map((row) => row.querySelector('.tool-stream-args')?.textContent ?? ''),
      notes: placeholders.map((row) => row.querySelector('.tool-out-streaming')?.textContent ?? ''),
      dots: placeholder ? placeholder.querySelectorAll('.tool-stream-dot').length : 0,
      label: labelEl ? labelEl.textContent ?? '' : '',
      name: nameEl ? nameEl.textContent ?? '' : '',
      argText: card?.querySelector('.tool-stream-args')?.textContent ?? '',
      note: card?.querySelector('.tool-out-streaming')?.textContent ?? '',
      placeholderCount: placeholders.length,
      officialCount: official.length,
      streaming: card ? card.classList.contains('is-streaming') : false,
      nameDisplay: nameEl ? getComputedStyle(nameEl).display : '',
      labelDisplay: labelEl ? getComputedStyle(labelEl).display : '',
      height: card ? card.getBoundingClientRect().height : null,
      oldPanels: root ? root.querySelectorAll('.tool-stream').length : 0,
      trackCount: placeholder ? placeholder.querySelectorAll('.tool-stream-track').length : 0,
      tcharCount: placeholder ? placeholder.querySelectorAll('.tchar').length : 0,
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
    attributeFilter: ['class', 'data-stream-state', 'data-state'],
  })
  window.__toolRecObserver?.disconnect()
  window.__toolRecObserver = observer
  return true
})()`

function sampleFramesScript(): string {
  return `new Promise((resolve) => {
    const frames = []
    const step = (stamp) => {
      const card = document.querySelector('.row-tool-stream .tool')
      const dots = Array.from(document.querySelectorAll('.row-tool-stream .tool-stream-dot'))
      frames.push({
        t: Math.round(stamp),
        height: card ? card.getBoundingClientRect().height : null,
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
    const nameEl = card ? card.querySelector('.tool-name') : null
    const labelEl = card ? card.querySelector('.tool-stream-label') : null
    const argsEl = card ? card.querySelector('.tool-stream-args') : null
    return {
      labels: rows.map((row) => row.querySelector('.tool-stream-label')?.textContent ?? ''),
      args: rows.map((row) => row.querySelector('.tool-stream-args')?.textContent ?? ''),
      notes: rows.map((row) => row.querySelector('.tool-out-streaming')?.textContent ?? ''),
      dots: rows.map((row) => row.querySelectorAll('.tool-stream-dot').length),
      names: rows.map((row) => row.querySelector('.tool-name')?.textContent ?? ''),
      placeholderCount: rows.length,
      officialCount: root.querySelectorAll('.row-tool:not(.row-tool-stream) .tool').length,
      streaming: card ? card.classList.contains('is-streaming') : false,
      height: card ? card.getBoundingClientRect().height : null,
      heights: rows.map((row) => { const node = row.querySelector('.tool'); return node ? node.getBoundingClientRect().height : null }),
      nameDisplay: nameEl ? getComputedStyle(nameEl).display : '',
      labelDisplay: labelEl ? getComputedStyle(labelEl).display : '',
      labelHeight: labelEl ? labelEl.getBoundingClientRect().height : 0,
      streamArgsDisplay: argsEl ? getComputedStyle(argsEl).display : '',
      trackCounts: rows.map((row) => row.querySelectorAll('.tool-stream-track').length),
      tcharCounts: rows.map((row) => row.querySelectorAll('.tchar').length),
      oldPanels: root.querySelectorAll('.tool-stream').length,
      forbidden: root.querySelectorAll('.row-tool-stream .has-media, .row-tool-stream .tool-preview, .row-tool-stream .tool-image').length,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`
}

async function waitForSlowPlaceholder(entries: PageEntry[]): Promise<void> {
  for (const { page } of entries) {
    await page.waitFor(
      `Array.from(document.querySelectorAll('.row-tool-stream .tool.is-streaming')).some((card) => card.querySelector('.tool-stream-label')?.textContent === '正在调用 search_context…')`,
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
    assert.equal(Math.abs(Number(facts.height) - 120) < 0.05, true, `${label}: placeholder card is 120px`)
    assert.equal(facts.nameDisplay, "none", `${label}: tool name hidden while streaming`)
    assert.notEqual(facts.labelDisplay, "none", `${label}: stream label visible`)
    assert.ok(Number(facts.labelHeight) > 0, `${label}: stream label occupies header`)
    assert.equal(facts.streamArgsDisplay, "block", `${label}: streaming args visible`)
    assert.deepEqual(facts.trackCounts, [1], `${label}: streaming args have a track`)
    assert.ok(facts.tcharCounts[0] > 0, `${label}: streaming args have rolling chars`)
    assert.deepEqual(facts.notes, ["正在生成参数…"], `${label}: parameter note`)
    assert.equal(facts.oldPanels, 0, `${label}: no legacy stream panel`)
    assert.equal(facts.forbidden, 0, `${label}: no media escape hatch`)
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
  const frames = await page.evaluate<Array<{ t: number; height: number | null; dots: Array<Record<string, unknown>> }>>(sampleFramesScript())
  assert.ok(frames.length >= 6, `expected at least 6 sampled frames, got ${frames.length}`)
  for (const frame of frames) {
    assert.equal(frame.dots.length, 3, "three dots in every frame")
    assert.equal(Math.abs(Number(frame.height) - 120) < 0.05, true, "placeholder stays 120px in every frame")
  }
  const styles = new Set(frames.map((frame) => JSON.stringify(frame.dots)))
  assert.ok(styles.size >= 4, `expected dot animation to move across frames, got ${styles.size} states`)
  const tops = new Set(frames.flatMap((frame) => frame.dots.map((dot) => String(dot.transform))))
  assert.ok(tops.size >= 2, `expected dot transform to change, got ${JSON.stringify([...tops])}`)
}

const OFFICIAL_FACTS = `(() => {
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
    heights: cards.map((card) => card.getBoundingClientRect().height),
    nameDisplays: cards.map((card) => { const node = card.querySelector('.tool-name'); return node ? getComputedStyle(node).display : '' }),
    nameTexts: cards.map((card) => card.querySelector('.tool-name')?.textContent || ''),
    labelDisplays: cards.map((card) => { const node = card.querySelector('.tool-stream-label'); return node ? getComputedStyle(node).display : '' }),
    streamArgsDisplays: cards.map((card) => { const node = card.querySelector('.tool-stream-args'); return node ? getComputedStyle(node).display : '' }),
    argsHeights: cards.map((card) => card.querySelector('.tool-args-line')?.getBoundingClientRect().height ?? 0),
    argsWhiteSpace: cards.map((card) => { const node = card.querySelector('.tool-args-value'); return node ? getComputedStyle(node).whiteSpace : '' }),
    argsTexts: cards.map((card) => card.querySelector('.tool-args-value')?.textContent || ''),
    outDoneTexts: cards.map((card) => card.querySelector('.tool-out-done')?.textContent || ''),
    outDoneDisplays: cards.map((card) => { const node = card.querySelector('.tool-out-done'); return node ? getComputedStyle(node).display : '' }),
    outStreamDisplays: cards.map((card) => { const node = card.querySelector('.tool-out-streaming'); return node ? getComputedStyle(node).display : '' }),
    outFailDisplays: cards.map((card) => { const node = card.querySelector('.tool-out-fail'); return node ? getComputedStyle(node).display : '' }),
    stateTexts: cards.map((card) => card.querySelector('.tool-state')?.textContent || ''),
    durTexts: cards.map((card) => card.querySelector('.tool-dur')?.textContent || ''),
    durAttrs: cards.map((card) => card.querySelector('.tool-dur')?.getAttribute('data-text') || ''),
    forbidden: cards.filter((card) => card.classList.contains('has-media') || card.classList.contains('tool-preview') || card.classList.contains('tool-image') || card.querySelector('.has-media, .tool-preview, .tool-image, .tool-args-wrap, .tool-pre')).length,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }
})()`

async function waitForDurations(page: PageContext, count: number): Promise<void> {
  await page.waitFor(`(() => {
    const cards = Array.from(document.querySelectorAll('.row-tool:not(.row-tool-stream) .tool'))
    if (cards.length !== ${count}) return false
    return cards.every((card) => {
      const dur = card.querySelector('.tool-dur')
      if (!dur) return false
      const attr = dur.getAttribute('data-text') || ''
      return attr !== '' && attr !== '—' && dur.textContent === attr
    })
  })()`, 8_000)
}

async function stampAndWaitOfficial(entries: PageEntry[], marker: string, expectedOfficial: number): Promise<void> {
  for (const { page } of entries) {
    await page.waitFor(
      `document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes(${JSON.stringify(marker)}))`,
      25_000,
    )
  }
  for (const { page } of entries) {
    await page.devtools.send("Page.bringToFront", {}, page.sessionId)
    await waitForDurations(page, expectedOfficial)
  }
  for (const { page, label } of entries) {
    const facts = await page.evaluate<Record<string, any>>(OFFICIAL_FACTS)
    assert.equal(facts.placeholderCount, 0, `${label}: no placeholder after official card`)
    assert.equal(facts.streamPanels, 0, `${label}: no legacy stream panel after upgrade`)
    assert.equal(facts.toolRowCount, expectedOfficial, `${label}: one row per tool call`)
    assert.equal(facts.toolCardCount, expectedOfficial, `${label}: one card per tool call`)
    assert.equal(facts.keptRows, expectedOfficial, `${label}: placeholder row reused`)
    assert.equal(facts.keptCards, expectedOfficial, `${label}: placeholder card reused`)
    assert.equal(facts.streamingCards, 0, `${label}: streaming class cleared`)
    assert.equal(facts.heights.every((height: number) => Math.abs(height - 120) < 0.05), true, `${label}: official cards are 120px`)
    assert.equal(facts.nameDisplays.every((display: string) => display !== "none"), true, `${label}: tool names visible after upgrade`)
    assert.equal(facts.nameTexts.every((text: string) => text !== ""), true, `${label}: tool names keep their text`)
    assert.equal(facts.labelDisplays.every((display: string) => display === "none"), true, `${label}: stream labels hidden after upgrade`)
    assert.equal(facts.streamArgsDisplays.every((display: string) => display === "none"), true, `${label}: streaming args hidden after upgrade`)
    assert.equal(facts.argsHeights.every((height: number) => Math.abs(height - 20) < 0.05), true, `${label}: args stay one 20px line`)
    assert.equal(facts.argsWhiteSpace.every((value: string) => value === "nowrap"), true, `${label}: args stay single line`)
    assert.equal(facts.argsTexts.every((text: string) => text !== ""), true, `${label}: args text lands`)
    assert.equal(facts.outDoneDisplays.every((display: string) => display !== "none"), true, `${label}: output row shown`)
    assert.equal(facts.outDoneTexts.every((text: string) => text.trim() !== ""), true, `${label}: output text shown`)
    assert.equal(facts.outStreamDisplays.every((display: string) => display === "none"), true, `${label}: running note hidden after result`)
    assert.equal(facts.outFailDisplays.every((display: string) => display === "none"), true, `${label}: failure row hidden for ok cards`)
    assert.equal(facts.stateTexts.every((text: string) => text === "已完成"), true, `${label}: state word shown`)
    assert.equal(facts.durTexts.every((text: string, index: number) => text !== "—" && text === facts.durAttrs[index]), true, `${label}: duration shown and settled`)
    assert.equal(facts.forbidden, 0, `${label}: no legacy media classes`)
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
  assert.ok(events.some((event) => event.note === "参数已生成，等待执行…" || event.note === "正在执行…"), "done or eager execution note painted before official event")
  assert.ok(events.some((event) => event.placeholderCount === 0 && event.officialCount === 1), "official card replaced placeholder")
  assert.equal(events.every((event) => event.oldPanels === 0), true, "no legacy stream panel appeared in the recorder")
  assert.equal(events.some((event) => event.streaming && event.nameDisplay === "none" && event.labelDisplay === "inline-block" && Math.abs(Number(event.height) - 120) < 0.05 && event.trackCount === 1 && event.tcharCount > 0), true, "new streaming DOM sampled while live")
  assert.equal(events.some((event) => event.streaming === false && event.nameDisplay !== "none" && event.labelDisplay === "none" && (event.note === "" || event.note === "等待执行…" || event.note === "正在执行…")), true, "official card kept the same node and switched to official content")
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

const PARALLEL_AFTER = `(() => {
  const root = document.getElementById('rows')
  const toolRows = Array.from(root.querySelectorAll('.row-tool'))
  const keptRows = toolRows.filter((row) => row.__rowKept === 'parallel')
  const keptCards = keptRows.map((row) => row.querySelector('.tool')).filter((card) => card && card.__cardKept === 'parallel')
  const cards = toolRows.map((row) => row.querySelector('.tool')).filter(Boolean)
  return {
    placeholderCount: root.querySelectorAll('.row-tool-stream').length,
    streamPanels: root.querySelectorAll('.tool-stream').length,
    toolRowCount: toolRows.length,
    keptRowCount: keptRows.length,
    keptCardCount: keptCards.length,
    streamingCards: cards.filter((card) => card.classList.contains('is-streaming')).length,
    hasSearchName: cards.some((card) => card.querySelector('.tool-name')?.textContent === 'search_context'),
    hasRecallName: cards.some((card) => card.querySelector('.tool-name')?.textContent === 'recall'),
    hasOutput: cards.every((card) => {
      const done = card.querySelector('.tool-out-done')
      return Boolean(done && (done.textContent || '').trim().length > 0 && getComputedStyle(done).display !== 'none')
    }),
    outputTexts: cards.map((card) => card.querySelector('.tool-out-done')?.textContent || ''),
    heights: cards.map((card) => card.getBoundingClientRect().height),
    nameDisplays: cards.map((card) => { const node = card.querySelector('.tool-name'); return node ? getComputedStyle(node).display : '' }),
    labelDisplays: cards.map((card) => { const node = card.querySelector('.tool-stream-label'); return node ? getComputedStyle(node).display : '' }),
    stateTexts: cards.map((card) => card.querySelector('.tool-state')?.textContent || ''),
    durTexts: cards.map((card) => card.querySelector('.tool-dur')?.textContent || ''),
    durAttrs: cards.map((card) => card.querySelector('.tool-dur')?.getAttribute('data-text') || ''),
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }
})()`

async function runParallelCase(page: PageContext, running: RunningServer, llm: ScriptLlm): Promise<void> {
  await page.evaluate(RECORDER)
  llm.push(parallelToolsHandler())
  const marker = "两个正式工具卡片都已到位。"
  llm.push(finalReplyHandler(marker, "parallel:reply"))
  await sendTurn(running, "并行两个工具调用")
  await page.waitFor(`document.querySelectorAll('.row-tool-stream .tool.is-streaming').length === 2`, 8_000)
  const during = await page.evaluate<Record<string, any>>(placeholderScript())
  assert.equal(during.placeholderCount, 2, "two independent placeholders")
  assert.deepEqual(during.names, ["search_context", "recall"], "both tool names arrive in index order")
  assert.deepEqual(during.labels, ["正在调用 search_context…", "正在调用 recall…"], "both stream labels name their tools")
  assert.deepEqual(during.dots, [3, 3], "each placeholder has its own dots")
  assert.deepEqual(during.notes, ["正在生成参数…", "正在生成参数…"], "both placeholders show generating note")
  assert.equal(during.officialCount, 1, "only the previous turn's official card exists while streaming")
  assert.deepEqual(during.heights.map((height: number) => Math.abs(height - 120) < 0.05), [true, true], "both placeholders stay 120px")
  assert.equal(during.nameDisplay, "none", "tool names hidden while streaming")
  assert.notEqual(during.labelDisplay, "none", "stream label visible while streaming")
  assert.deepEqual(during.trackCounts, [1, 1], "both args have stream tracks")
  assert.equal(during.tcharCounts.every((count: number) => count > 0), true, "both args show rolling chars")
  assert.equal(during.oldPanels, 0, "no legacy stream panel while streaming")
  assert.equal(during.forbidden, 0, "no media escape hatch while streaming")
  assert.equal(during.overflow, 0, "no overflow while streaming")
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
  await waitForDurations(page, 3)
  const after = await page.evaluate<Record<string, any>>(PARALLEL_AFTER)
  assert.equal(after.placeholderCount, 0, "parallel placeholders cleared")
  assert.equal(after.streamPanels, 0, "no legacy stream panel after parallel upgrade")
  assert.equal(after.toolRowCount, 3, "previous plus two official tool rows")
  assert.equal(after.keptRowCount, 2, "both placeholder rows reused")
  assert.equal(after.keptCardCount, 2, "both placeholder cards reused")
  assert.equal(after.streamingCards, 0, "no streaming class remains")
  assert.equal(after.hasSearchName, true, "search_context card rendered")
  assert.equal(after.hasRecallName, true, "recall card rendered")
  assert.equal(after.hasOutput, true, "tool outputs rendered")
  assert.equal(after.outputTexts.every((text: string) => text.trim() !== ""), true, "every output row has text")
  assert.equal(after.heights.every((height: number) => Math.abs(height - 120) < 0.05), true, "parallel cards are 120px")
  assert.equal(after.nameDisplays.every((display: string) => display !== "none"), true, "parallel tool names visible")
  assert.equal(after.labelDisplays.every((display: string) => display === "none"), true, "parallel stream labels hidden")
  assert.equal(after.stateTexts.every((text: string) => text === "已完成"), true, "parallel states are done")
  assert.equal(after.durTexts.every((text: string, index: number) => text !== "—" && text === after.durAttrs[index]), true, "parallel durations shown")
  assert.equal(after.overflow, 0, "no overflow after parallel tools")
}

const RUNNING_PREVIEW_FACTS = `(() => {
  const cards = Array.from(document.querySelectorAll('.row-tool:not(.row-tool-stream) .tool'))
  const card = cards.find((node) => node.dataset.state === 'running' && node.querySelector('.tool-name')?.textContent === 'preview')
  const row = card ? card.closest('.row') : null
  const name = card ? card.querySelector('.tool-name') : null
  const label = card ? card.querySelector('.tool-stream-label') : null
  const args = card ? card.querySelector('.tool-args-line') : null
  const argsValue = card ? card.querySelector('.tool-args-value') : null
  const streamArgs = card ? card.querySelector('.tool-stream-args') : null
  const outStream = card ? card.querySelector('.tool-out-streaming') : null
  const outDone = card ? card.querySelector('.tool-out-done') : null
  const dur = card ? card.querySelector('.tool-dur') : null
  return {
    found: Boolean(card),
    rowReused: Boolean(row && row.__rowKept === 'preview'),
    cardReused: Boolean(card && card.__cardKept === 'preview'),
    isStreaming: card ? card.classList.contains('is-streaming') : false,
    nameDisplay: name ? getComputedStyle(name).display : '',
    nameText: name ? name.textContent || '' : '',
    labelDisplay: label ? getComputedStyle(label).display : '',
    labelText: label ? label.textContent || '' : '',
    argsHeight: args ? args.getBoundingClientRect().height : 0,
    argsValueHeight: argsValue ? argsValue.getBoundingClientRect().height : 0,
    argsWhiteSpace: argsValue ? getComputedStyle(argsValue).whiteSpace : '',
    argsDisplay: argsValue ? getComputedStyle(argsValue).display : '',
    argsText: argsValue ? argsValue.textContent || '' : '',
    streamArgsDisplay: streamArgs ? getComputedStyle(streamArgs).display : '',
    outStreamDisplay: outStream ? getComputedStyle(outStream).display : '',
    outStreamText: outStream ? outStream.textContent || '' : '',
    outDoneDisplay: outDone ? getComputedStyle(outDone).display : '',
    durText: dur ? dur.textContent || '' : '',
    durAttr: dur ? dur.getAttribute('data-text') || '' : '',
    stateText: card ? card.querySelector('.tool-state')?.textContent || '' : '',
    height: card ? card.getBoundingClientRect().height : 0,
    placeholderCount: document.querySelectorAll('.row-tool-stream').length,
    oldPanels: document.querySelectorAll('.tool-stream').length,
    forbidden: document.querySelectorAll('.row-tool .has-media, .row-tool .tool-preview, .row-tool .tool-image').length,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }
})()`

const DONE_PREVIEW_FACTS = `(() => {
  const cards = Array.from(document.querySelectorAll('.row-tool:not(.row-tool-stream) .tool'))
  const card = cards.find((node) => node.querySelector('.tool-name')?.textContent === 'preview')
  const outDone = card ? card.querySelector('.tool-out-done') : null
  const outStream = card ? card.querySelector('.tool-out-streaming') : null
  const dur = card ? card.querySelector('.tool-dur') : null
  const preview = card ? card.querySelector('[data-tool-act="preview"]') : null
  return {
    rowCount: cards.length,
    keptCards: cards.filter((node) => node.__cardKept === 'preview').length,
    artifact: card && card.querySelector('.tool-artifact-name') ? card.querySelector('.tool-artifact-name').textContent || '' : '',
    outDoneDisplay: outDone ? getComputedStyle(outDone).display : '',
    outDoneText: outDone ? outDone.textContent || '' : '',
    outStreamDisplay: outStream ? getComputedStyle(outStream).display : '',
    stateText: card ? card.querySelector('.tool-state')?.textContent || '' : '',
    durText: dur ? dur.textContent || '' : '',
    durAttr: dur ? dur.getAttribute('data-text') || '' : '',
    height: card ? card.getBoundingClientRect().height : 0,
    previewHidden: preview ? preview.hidden : true,
    previewDisabled: preview ? preview.disabled : true,
    oldPanels: document.querySelectorAll('.tool-stream').length,
    forbidden: document.querySelectorAll('.row-tool .has-media, .row-tool .tool-preview, .row-tool .tool-image').length,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }
})()`

async function closePreviewPanel(page: PageContext): Promise<void> {
  const open = await page.evaluate<boolean>(`(() => {
    const panel = document.getElementById('preview-panel')
    return Boolean(panel && !panel.hidden)
  })()`)
  if (!open) return
  await page.evaluate(`(() => {
    document.getElementById('preview-back')?.click()
    return true
  })()`)
  await page.waitFor(`document.getElementById('preview-panel').hidden === true`, 5_000)
}

async function waitForRunningPreview(page: PageContext): Promise<Record<string, any>> {
  const deadline = Date.now() + 6_000
  let facts: Record<string, any> = {}
  while (Date.now() < deadline) {
    facts = await page.evaluate<Record<string, any>>(RUNNING_PREVIEW_FACTS)
    if (facts.found === true) return facts
    await sleep(20)
  }
  throw new Error(`running preview card never sampled: ${JSON.stringify(facts)}`)
}

function assertRunningPreview(facts: Record<string, any>): void {
  assert.equal(facts.found, true, "running preview card appeared after official tool_call")
  assert.equal(facts.rowReused, true, "running preview row reused placeholder row")
  assert.equal(facts.cardReused, true, "running preview card reused placeholder card")
  assert.equal(facts.isStreaming, false, "is-streaming removed on official tool_call")
  assert.notEqual(facts.nameDisplay, "none", "tool name visible on official card")
  assert.equal(facts.nameText, "preview", "official tool name shown")
  assert.equal(facts.labelDisplay, "none", "stream label hidden on official card")
  assert.equal(facts.labelText, "", "stream label text is cleared on the official card")
  assert.equal(Math.abs(Number(facts.argsHeight) - 20) < 0.05, true, "official args line is 20px")
  assert.equal(Math.abs(Number(facts.argsValueHeight) - 20) < 0.05, true, "official args text is one 20px line")
  assert.equal(facts.argsWhiteSpace, "nowrap", "official args are single line")
  assert.equal(facts.argsDisplay, "block", "official args value visible")
  assert.ok(String(facts.argsText).includes("stream-preview.md"), "official args text filled")
  assert.equal(facts.streamArgsDisplay, "none", "streaming args hidden on official card")
  assert.notEqual(facts.outStreamDisplay, "none", "running output status visible")
  assert.equal(facts.outStreamText, "正在执行…", "running output status text")
  assert.equal(facts.outDoneDisplay, "none", "done output hidden while running")
  assert.notEqual(facts.durText, "—", "duration visible while running")
  assert.notEqual(facts.durAttr, "—", "duration attr visible while running")
  assert.equal(facts.stateText, "运行中", "running state word shown")
  assert.equal(Math.abs(Number(facts.height) - 120) < 0.05, true, "running card is 120px")
  assert.equal(facts.placeholderCount, 0, "no placeholder remains in running state")
  assert.equal(facts.oldPanels, 0, "no legacy panel in running state")
  assert.equal(facts.forbidden, 0, "no media class in running state")
  assert.equal(facts.overflow, 0, "no overflow in running state")
}

function assertDonePreview(facts: Record<string, any>): void {
  assert.equal(facts.rowCount, 4, "previous cards plus preview card")
  assert.equal(facts.keptCards, 1, "preview kept its placeholder card through completion")
  assert.equal(facts.artifact, "stream-preview.html", "preview artifact file name appears")
  assert.notEqual(facts.outDoneDisplay, "none", "done output status visible")
  assert.ok(String(facts.outDoneText).includes("stream-preview.html"), "done output names the file")
  assert.equal(facts.outStreamDisplay, "none", "running note hidden after result")
  assert.equal(facts.stateText, "已完成", "done state shown")
  assert.notEqual(facts.durText, "—", "final duration shown")
  assert.equal(facts.durText, facts.durAttr, "final duration settled")
  assert.equal(/^(\d+ms|\d+\.\ds|\d+s|\d+m\d{2}s|\d+h\d{2}m)$/.test(String(facts.durText)), true, `final duration format valid, got ${facts.durText}`)
  assert.equal(Math.abs(Number(facts.height) - 120) < 0.05, true, "done preview card is 120px")
  assert.equal(facts.previewHidden, false, "preview button revealed for artifact")
  assert.equal(facts.previewDisabled, false, "preview button enabled after ok result")
  assert.equal(facts.oldPanels, 0, "no legacy panel after preview result")
  assert.equal(facts.forbidden, 0, "no media class after preview result")
  assert.equal(facts.overflow, 0, "no overflow after preview result")
}

async function runSlowPreviewCase(page: PageContext, running: RunningServer, llm: ScriptLlm): Promise<void> {
  llm.push(slowPreviewHandler())
  const marker = "运行中状态验证完成。"
  llm.push(finalReplyHandler(marker, "slow-preview:reply"))
  await sendTurn(running, "官方运行态验证")
  await page.waitFor(`document.querySelector('.row-tool-stream .tool.is-streaming .tool-stream-label')?.textContent === '正在调用 preview…'`, 8_000)
  const held = await page.evaluate<Record<string, any>>(placeholderScript())
  assert.equal(held.placeholderCount, 1, "preview placeholder visible")
  assert.equal(Math.abs(Number(held.height) - 120) < 0.05, true, "preview placeholder is 120px")
  assert.equal(held.notes[0], "正在生成参数…", "preview placeholder generating note")
  assert.equal(held.nameDisplay, "none", "preview tool name hidden while streaming")
  assert.notEqual(held.labelDisplay, "none", "preview stream label visible")
  assert.equal(held.oldPanels, 0, "preview streaming has no legacy panel")
  await page.evaluate(`(() => {
    const row = document.querySelector('.row-tool-stream')
    if (row) {
      row.__rowKept = 'preview'
      const card = row.querySelector('.tool')
      if (card) card.__cardKept = 'preview'
    }
    return true
  })()`)
  assertRunningPreview(await waitForRunningPreview(page))
  await page.waitFor(
    `document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes(${JSON.stringify(marker)}))`,
    25_000,
  )
  await waitForDurations(page, 4)
  assertDonePreview(await page.evaluate<Record<string, any>>(DONE_PREVIEW_FACTS))
  await closePreviewPanel(page)
}

async function runAbortCase(page: PageContext, running: RunningServer, llm: ScriptLlm): Promise<void> {
  llm.push(abortHandler())
  await sendTurn(running, "中止中的工具占位")
  await page.waitFor(`document.querySelector('.row-tool-stream .tool-stream-label')?.textContent === '正在调用 search_context…'`, 8_000)
  const before = await page.evaluate<Record<string, any>>(placeholderScript())
  assert.equal(before.placeholderCount, 1, "placeholder visible before abort")
  assert.equal(before.streaming, true, "placeholder streaming before abort")
  assert.equal(Math.abs(Number(before.height) - 120) < 0.05, true, "placeholder 120px before abort")
  assert.equal(before.oldPanels, 0, "no legacy panel before abort")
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
  assert.equal(after.streamPanels, 0, "aborted legacy panel absent")
  assert.equal(after.streamingCards, 0, "no streaming card remains")
  assert.match(after.errors.join(" "), /turn aborted by the user/)
  assert.equal(after.overflow, 0, "no overflow after abort")
  const deadline = Date.now() + 5_000
  while (llm.active() > 0 && Date.now() < deadline) await sleep(50)
  assert.equal(llm.active(), 0, "aborted upstream stream closed")
  assert.equal(llm.requests(), 7, "abort did not fetch another model response")
}

function streamPreviewMarkdown(): string {
  return `# 流式运行态预览\n\n${"stream preview paragraph with **bold** text and a [link](https://example.com) for timing.\n\n".repeat(6500)}`
}

test("tool call streaming placeholder animates in place, survives viewports, parallel calls, official running and abort", { timeout: 120_000 }, async () => {
  const llm = await startScriptLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-tool-stream-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-tool-stream-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-tool-stream-chrome-"))
  await writeFile(path.join(workspace, "stream-preview.md"), streamPreviewMarkdown())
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
  const chrome = spawnChrome(profile, port, ["--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"])
  const devtools = await connect(await waitForSocket(port))
  try {
    const from = devtools.events.length
    const entries = await runSlowBroadcast(devtools, running, llm)
    for (const entry of entries.slice(1)) await entry.page.close()
    await waitForStreamCount(running, 1)
    const page = entries[0]!.page
    await page.devtools.send("Page.bringToFront", {}, page.sessionId)
    await runParallelCase(page, running, llm)
    await runSlowPreviewCase(page, running, llm)
    await runAbortCase(page, running, llm)
    const errors = await page.evaluate<string[]>("window.__pageErrors")
    assert.deepEqual(errors, [], "no page errors")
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
    if (window.__timelineFetchHeld && /\\/agent\\/events\\?since=/.test(url)) {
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
  const textOf = (row) => {
    const copy = row.cloneNode(true)
    copy.querySelectorAll('.tool-dur, .tool-stream-label').forEach((node) => node.remove())
    return (copy.textContent || '').replace(/\\s+/g, ' ').trim()
  }
  return rows.map((row) => {
    const card = row.querySelector('.tool')
    const dur = row.querySelector('.tool-dur')
    const attr = dur ? dur.getAttribute('data-text') || '' : ''
    return {
      type: row.dataset.type,
      cls: row.className,
      seq: row.dataset.seq ? Number(row.dataset.seq) : null,
      text: textOf(row),
      toolName: row.querySelector('.tool-name')?.textContent || '',
      placeholder: row.classList.contains('row-tool-stream'),
      cardHeight: card ? card.getBoundingClientRect().height : null,
      durationOk: dur ? attr !== '' && attr !== '—' && /^(\\d+ms|\\d+\\.\\ds|\\d+s|\\d+m\\d{2}s|\\d+h\\d{2}m)$/.test(attr) : null,
      hasOldStreamPanel: Boolean(row.querySelector('.tool-stream')),
    }
  })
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
  const toolRows = snapshot.filter((row) => row.type === "tool_call")
  assert.equal(toolRows.length, 2, `${label}: two tool rows`)
  assert.equal(toolRows.every((row) => Math.abs(Number(row.cardHeight) - 120) < 0.05), true, `${label}: both cards are 120px`)
  assert.equal(toolRows.every((row) => row.durationOk === true), true, `${label}: durations shown`)
  assert.equal(snapshot.every((row) => row.hasOldStreamPanel === false), true, `${label}: no legacy stream panel`)
}

async function assertHeldParallelPlaceholders(entries: PageEntry[]): Promise<void> {
  for (const { page } of entries) {
    await page.waitFor(`(() => {
      const notes = Array.from(document.querySelectorAll('.row-tool-stream .tool-out-streaming'))
      return notes.length === 2 && notes.every((node) => node.textContent === '参数已生成，等待执行…' || node.textContent === '正在执行…')
    })()`, 8_000)
  }
  for (const { page, label } of entries) {
    const facts = await page.evaluate<Record<string, any>>(placeholderScript())
    assert.equal(facts.placeholderCount, 2, `${label}: two held placeholders`)
    assert.equal(facts.officialCount, 0, `${label}: official events still held`)
    assert.deepEqual(facts.names, ["search_context", "recall"], `${label}: held names`)
    assert.deepEqual(facts.labels, ["正在调用 search_context…", "正在调用 recall…"], `${label}: held labels`)
    assert.equal(facts.notes.every((note: string) => note === "参数已生成，等待执行…" || note === "正在执行…"), true, `${label}: held placeholders finished generating parameters`)
    assert.equal(facts.streaming, true, `${label}: held placeholder still streaming class`)
    assert.equal(Math.abs(Number(facts.height) - 120) < 0.05, true, `${label}: held placeholder is 120px`)
    assert.equal(facts.nameDisplay, "none", `${label}: held name hidden`)
    assert.notEqual(facts.labelDisplay, "none", `${label}: held label visible`)
    assert.deepEqual(facts.trackCounts, [1, 1], `${label}: held args tracks present`)
    assert.equal(facts.tcharCounts.every((count: number) => count > 0), true, `${label}: held rolling chars present`)
    assert.equal(facts.oldPanels, 0, `${label}: no legacy panel while held`)
    assert.equal(facts.forbidden, 0, `${label}: no media class while held`)
    assert.equal(facts.overflow, 0, `${label}: no overflow while held`)
    assert.equal(await noOverflow(page), true, `${label}: held page fits`)
  }
}

test("user message stays above streaming and official tool cards live and after reload on both viewports and themes", { timeout: 120_000 }, async () => {
  const llm = await startScriptLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-timeline-order-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-timeline-order-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-timeline-order-chrome-"))
  const running = await startServer({
    root, agent: "order", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model", CTRL_LLM_FIRST_TOKEN_TIMEOUT_MS: "600000", CTRL_LLM_STREAM_IDLE_TIMEOUT_MS: "600000" },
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
      await page.waitFor(`document.querySelectorAll('.row-tool-stream .tool.is-streaming').length === 2`, 12_000)
      await page.waitFor(`Array.from(document.querySelectorAll('.row-tool-stream')).every((row) => row.querySelector('.tool-stream-label')?.textContent !== '')`, 8_000)
    }
    await waitForMark(llm, "parallel:done")
    await waitForToolCallEvents(running, 2)
    await assertHeldParallelPlaceholders(pages)
    for (const { page } of pages) await page.evaluate(RELEASE_EVENT_POLLS)
    const liveSnapshots = new Map<string, Array<Record<string, any>>>()
    for (const { page, label } of pages) {
      await page.waitFor(
        `document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes(${JSON.stringify(marker)}))`,
        25_000,
      )
      const live = await page.evaluate<Array<Record<string, any>>>(ORDER_SNAPSHOT)
      assert.equal(live.length, 4, `${label}: one user, two tools and one reply live`)
      assertOrder(live, marker, `${label} live`)
      assert.equal(await page.evaluate<number>("document.querySelectorAll('.tool-stream').length"), 0, `${label}: no old stream panel live`)
      assert.equal(await noOverflow(page), true, `${label}: live page fits`)
      liveSnapshots.set(label, live)
    }
    for (const { page, label } of pages) {
      await page.evaluate(`location.reload()`)
      await page.waitFor(`Boolean(document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting'))`, 20_000)
      await page.waitFor(`Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes(${JSON.stringify(marker)}))`, 15_000)
      const history = await page.evaluate<Array<Record<string, any>>>(ORDER_SNAPSHOT)
      assert.equal(history.length, 4, `${label}: one user, two tools and one reply after reload`)
      assertOrder(history, marker, `${label} reload`)
      assert.deepEqual(history, liveSnapshots.get(label), `${label}: live and reload snapshot match`)
      assert.equal(await page.evaluate<number>("document.querySelectorAll('.tool-stream').length"), 0, `${label}: no old stream panel reload`)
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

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
  bringToFront: () => Promise<void>
  screenshot: () => Promise<string>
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
interface MainPage {
  page: StablePage
  config: StableConfig
}
const CONFIGS: StableConfig[] = [
  { label: "desktop-light", width: 1280, height: 900, mobile: false, scheme: "light", reduced: false },
  { label: "desktop-dark", width: 1280, height: 900, mobile: false, scheme: "dark", reduced: false },
  { label: "mobile-light", width: 390, height: 844, mobile: true, scheme: "light", reduced: false },
  { label: "mobile-dark", width: 390, height: 844, mobile: true, scheme: "dark", reduced: true },
]
const MARKER = "稳定高度验证完成。"
const HANDOFF_MARKER = "同卡衔接完成。"
const LONG_END = "stable-long-output-end-marker END"
const PREVIEW_NAME = "stable-card.html"
const IMAGE_NAME = "stable-shot.png"
const EXPECTED_NAMES = ["search_context", "search_context", "remember", "preview", "view_image", "delegate"]
const EXPECTED_CALLS = ["call_stable_long", "call_stable_fail", "call_stable_longout", "call_stable_preview", "call_stable_image", "call_stable_delegate"]
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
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
function turnPrompt(): string {
  return `固定高度工具卡验证 stable long output marker：${"用于验证长输出与滚动摘要的段落。".repeat(85)} ${LONG_END}`
}
function previewMarkdown(): string {
  return `# 稳定高度预览\n\n${"stable preview paragraph with **bold** text and a [link](https://example.com) for timing.\n\n".repeat(6500)}`
}
function longArgsHandler(): Handler {
  return (writer) => {
    const full = JSON.stringify({ query: `稳定高度 long argument stream ${"alpha beta gamma delta ".repeat(28)}\nsecond line\nthird line`, limit: 5, offset: 0 })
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
      writer.later(520, next)
    }
    writer.later(220, next)
  }
}
function layoutToolsHandler(): Handler {
  return (writer) => {
    const failArgs = JSON.stringify({ query: "", limit: 0 })
    const longText = `${"稳定高度 long argument stream alpha beta gamma delta ".repeat(20)}${LONG_END}`
    const longArgs = JSON.stringify({ kind: "fact", text: longText, tags: ["stable"] })
    writer.write({
      role: "assistant",
      tool_calls: [
        { index: 0, id: "call_stable_fail", type: "function", function: { name: "search_context", arguments: failArgs.slice(0, 14) } },
        { index: 1, id: "call_stable_longout", type: "function", function: { name: "remember", arguments: longArgs.slice(0, 14) } },
      ],
    })
    writer.mark("stable:layout-first")
    writer.later(280, () => {
      writer.write({ tool_calls: [
        { index: 0, function: { arguments: failArgs.slice(14) } },
        { index: 1, function: { arguments: longArgs.slice(14) } },
      ] })
      writer.write({}, "tool_calls")
      writer.end("stable:layout-done")
    })
  }
}
function mediaToolsHandler(gate: { open: boolean }, imagePath: string): Handler {
  return (writer) => {
    const calls = [
      { index: 0, id: "call_stable_preview", name: "preview", args: JSON.stringify({ file: "stable-preview.md", name: "stable-card" }) },
      { index: 1, id: "call_stable_image", name: "view_image", args: JSON.stringify({ path: imagePath }) },
      { index: 2, id: "call_stable_delegate", name: "delegate", args: JSON.stringify({ task: "固定高度 job 卡" }) },
    ]
    const send = (): void => {
      if (!gate.open) {
        writer.later(25, send)
        return
      }
      writer.write({
        role: "assistant",
        tool_calls: calls.map((call) => ({ index: call.index, id: call.id, type: "function", function: { name: call.name, arguments: call.args.slice(0, 14) } })),
      })
      writer.mark("stable:media-first")
      writer.later(260, () => {
        writer.write({ tool_calls: calls.map((call) => ({ index: call.index, function: { arguments: call.args.slice(14) } })) })
        writer.write({}, "tool_calls")
        writer.end("stable:media-done")
      })
    }
    send()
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
      bringToFront: async () => { await send("Page.bringToFront") },
      screenshot: async () => {
        const reply = await send("Page.captureScreenshot", { format: "png" })
        return String(reply.data ?? "")
      },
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
  let nextNodeId = 0
  const nodeIds = new WeakMap()
  const nodeId = (node) => {
    if (!node) return 0
    let id = nodeIds.get(node)
    if (!id) { id = (nextNodeId += 1); nodeIds.set(node, id) }
    return id
  }
  const round = (value) => Math.round(value * 100) / 100
  window.__stableFrames = []
  window.__pageErrors = []
  window.addEventListener('error', (event) => window.__pageErrors.push(String(event.message || event.error)))
  window.addEventListener('unhandledrejection', (event) => window.__pageErrors.push(String(event.reason)))
  const rowsRoot = document.getElementById('rows')
  const layoutTop = (node) => {
    let total = 0
    let current = node
    while (current && current !== document.body) {
      total += current.offsetTop || 0
      current = current.offsetParent
    }
    return round(total)
  }
  const sample = () => {
    const tools = Array.from(rowsRoot.querySelectorAll('.row-tool .tool'))
    const cards = tools.map((card) => {
      const rect = card.getBoundingClientRect()
      const row = card.closest('.row')
      const rowRect = row ? row.getBoundingClientRect() : null
      const next = row ? row.nextElementSibling : null
      const top = layoutTop(card)
      const state = card.dataset.state || ''
      const durEl = card.querySelector('.tool-dur')
      const outEl = state === 'ok' ? card.querySelector('.tool-out-done') : state === 'fail' ? card.querySelector('.tool-out-fail') : card.querySelector('.tool-out-streaming')
      return {
        id: nodeId(card),
        rowId: nodeId(row),
        name: card.querySelector('.tool-name') ? card.querySelector('.tool-name').textContent : '',
        height: round(rect.height),
        width: round(rect.width),
        left: round(rect.left),
        top,
        bottom: round(top + rect.height),
        rowHeight: rowRect ? round(rowRect.height) : null,
        inRowTop: rowRect ? round(rect.top - rowRect.top) : null,
        nextTop: next ? layoutTop(next) : null,
        state,
        phase: card.dataset.phase || '',
        stream: card.dataset.streamState || '',
        durText: durEl ? durEl.textContent || '' : '',
        durAttr: durEl ? durEl.getAttribute('data-text') || '' : '',
        output: outEl ? outEl.textContent || '' : '',
        artifact: card.querySelector('.tool-artifact-name') ? card.querySelector('.tool-artifact-name').textContent : '',
        dots: card.querySelectorAll('.tool-stream-dot').length,
        wheels: durEl ? durEl.querySelectorAll('.tool-dur-wheel').length : 0,
        rolling: durEl ? durEl.querySelectorAll('.tool-dur-rolling').length : 0,
        rollLayers: durEl ? durEl.querySelectorAll('.tool-dur-roll-layer').length : 0,
        glyphTransforms: durEl ? Array.from(durEl.querySelectorAll('.tool-dur-cell, .tool-dur-glyph')).slice(0, 8).map((node) => getComputedStyle(node).transform) : [],
        forbidden: card.classList.contains('has-media') || card.classList.contains('tool-preview') || card.classList.contains('tool-image') || Boolean(card.querySelector('.has-media, .tool-preview, .tool-image, .tool-out, .tool-args-wrap, .tool-pre, .tool-args-toggle')),
      }
    })
    const markerRow = Array.from(rowsRoot.querySelectorAll('.row-agent:not(.row-partial)')).find((row) => String(row.textContent || '').includes('${MARKER}') || String(row.textContent || '').includes('${HANDOFF_MARKER}'))
    const previewPanel = document.getElementById('preview-panel')
    window.__stableFrames.push({
      t: Math.round(performance.now()),
      wall: Date.now(),
      cards,
      markerTop: markerRow ? layoutTop(markerRow) : null,
      previewOpen: Boolean(previewPanel && !previewPanel.hidden),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      rowTimes: rowsRoot.querySelectorAll('.row-tool .row-time').length,
      reserveTimes: rowsRoot.querySelectorAll('.row-tool .row-time-reserve').length,
    })
    if (window.__stableFrames.length >= 8000) window.__stableFrames.shift()
  }
  let rafHandle = 0
  const loop = () => {
    sample()
    rafHandle = requestAnimationFrame(loop)
  }
  rafHandle = requestAnimationFrame(loop)
  const poll = setInterval(sample, 50)
  const observer = new MutationObserver(() => sample())
  observer.observe(rowsRoot, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'data-state', 'data-stream-state', 'data-text'] })
  sample()
  window.__stableStop = () => {
    cancelAnimationFrame(rafHandle)
    clearInterval(poll)
    observer.disconnect()
    window.__stableStopped = true
    sample()
    return window.__stableFrames
  }
  window.__stableMeta = { installed: true }
  return true
})()`
const STREAM_SAMPLE = `(() => {
  const card = document.querySelector('.row-tool-stream .tool.is-streaming')
  if (!card) return null
  const dur = card.querySelector('.tool-dur')
  const name = card.querySelector('.tool-name')
  const label = card.querySelector('.tool-stream-label')
  const args = card.querySelector('.tool-stream-args')
  const wheels = dur ? Array.from(dur.querySelectorAll('.tool-dur-wheel')) : []
  const cells = dur ? Array.from(dur.querySelectorAll('.tool-dur-wheel, .tool-dur-glyph')).slice(0, 12) : []
  return {
    cardHeight: card.getBoundingClientRect().height,
    nameDisplay: name ? getComputedStyle(name).display : '',
    nameText: name ? name.textContent || '' : '',
    labelDisplay: label ? getComputedStyle(label).display : '',
    labelText: label ? label.textContent || '' : '',
    labelHeight: label ? label.getBoundingClientRect().height : 0,
    streamArgsDisplay: args ? getComputedStyle(args).display : '',
    streamArgsText: args ? args.textContent || '' : '',
    trackCount: args ? args.querySelectorAll('.tool-stream-track').length : 0,
    tcharCount: args ? args.querySelectorAll('.tchar').length : 0,
    note: card.querySelector('.tool-out-streaming') ? card.querySelector('.tool-out-streaming').textContent || '' : '',
    oldPanel: document.querySelectorAll('.tool-stream').length,
    durText: dur ? dur.textContent || '' : '',
    durAttr: dur ? dur.getAttribute('data-text') || '' : '',
    wheelCount: wheels.length,
    rollingCount: dur ? dur.querySelectorAll('.tool-dur-rolling').length : 0,
    rollLayerCount: dur ? dur.querySelectorAll('.tool-dur-roll-layer').length : 0,
    wheelTransforms: wheels.slice(0, 4).map((node) => node.style.transform || getComputedStyle(node).transform),
    glyphTransforms: cells.map((node) => getComputedStyle(node).transform),
    forbidden: card.classList.contains('has-media') || card.classList.contains('tool-preview') || card.classList.contains('tool-image'),
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }
})()`
const FINAL_FACTS = `(() => {
  const cards = Array.from(document.querySelectorAll('.row-tool .tool'))
  const outTextOf = (card) => {
    const state = card.dataset.state || ''
    if (state === 'ok') return card.querySelector('.tool-out-done')?.textContent || ''
    if (state === 'fail') return (card.querySelector('.tool-out-fail')?.textContent || '') || (card.querySelector('.tool-out-text')?.textContent || '')
    return card.querySelector('.tool-out-streaming')?.textContent || ''
  }
  return {
    names: cards.map((card) => card.querySelector('.tool-name')?.textContent || ''),
    heights: cards.map((card) => card.getBoundingClientRect().height),
    widths: cards.map((card) => card.getBoundingClientRect().width),
    states: cards.map((card) => card.dataset.state || ''),
    artifacts: cards.map((card) => card.querySelector('.tool-artifact-name')?.textContent || ''),
    outputs: cards.map(outTextOf),
    forbidden: cards.map((card) => card.classList.contains('has-media') || card.classList.contains('tool-preview') || card.classList.contains('tool-image') || Boolean(card.querySelector('.has-media, .tool-preview, .tool-image, .tool-out, .tool-args-wrap, .tool-pre, .tool-args-toggle'))),
    previewButtons: cards.map((card) => {
      const button = card.querySelector('[data-tool-act="preview"]')
      return { hidden: button ? button.hidden : true, disabled: button ? button.disabled : true, label: button ? button.getAttribute('aria-label') || '' : '' }
    }),
    detailButtons: cards.map((card) => Boolean(card.querySelector('[data-tool-act="detail"]'))),
    copyButtons: cards.map((card) => Boolean(card.querySelector('[data-tool-act="copy"]'))),
    durations: cards.map((card) => {
      const node = card.querySelector('.tool-dur')
      return {
        text: node ? node.textContent || '' : '',
        attr: node ? node.getAttribute('data-text') || '' : '',
        wheels: node ? node.querySelectorAll('.tool-dur-wheel').length : 0,
        rolling: node ? node.querySelectorAll('.tool-dur-rolling').length : 0,
        layers: node ? node.querySelectorAll('.tool-dur-roll-layer').length : 0,
        transforms: node ? Array.from(node.querySelectorAll('.tool-dur-cell, .tool-dur-glyph')).slice(0, 8).map((child) => getComputedStyle(child).transform) : [],
      }
    }),
    jobCards: cards.filter((card) => card.classList.contains('job')).map((card) => card.querySelector('.tool-args-value')?.textContent || ''),
    jobCount: cards.filter((card) => card.classList.contains('job')).length,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    bg: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),
    oldStreamPanels: document.querySelectorAll('.tool-stream').length,
    reserveTimes: document.querySelectorAll('.row-tool .row-time-reserve').length,
    rowTimes: document.querySelectorAll('.row-tool .row-time').length,
  }
})()`
const DETAIL_CHECK = `(() => {
  const card = document.querySelectorAll('.row-tool .tool')[2]
  const button = card.querySelector('[data-tool-act="detail"]')
  const rectOf = () => {
    const rect = card.getBoundingClientRect()
    return { height: rect.height, width: rect.width, top: rect.top, left: rect.left }
  }
  const before = rectOf()
  button.click()
  const dialog = document.querySelector('.tool-detail-dialog')
  const text = dialog ? dialog.textContent || '' : ''
  const openedRect = rectOf()
  const openState = {
    dialog: Boolean(dialog),
    overlayCount: document.querySelectorAll('.tool-detail-overlay').length,
    role: dialog ? dialog.getAttribute('role') || '' : '',
    modal: dialog ? dialog.getAttribute('aria-modal') || '' : '',
    preCount: dialog ? dialog.querySelectorAll('.tool-detail-pre').length : 0,
    title: document.querySelector('.tool-detail-title')?.textContent || '',
    focusedClose: document.activeElement?.getAttribute('aria-label') || '',
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }
  document.querySelector('.tool-detail-close')?.click()
  const closedByButton = !document.querySelector('.tool-detail-overlay') && document.activeElement === button
  button.click()
  const reopened = Boolean(document.querySelector('.tool-detail-overlay'))
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  const closedByEscape = !document.querySelector('.tool-detail-overlay') && document.activeElement === button
  return { before, openedRect, text, openState, closedByButton, reopened, closedByEscape, finalRect: rectOf() }
})()`
const PREVIEW_OPEN_CHECK = `(() => {
  const panel = document.getElementById('preview-panel')
  const name = document.getElementById('preview-panel-name')
  return {
    hidden: panel ? panel.hidden : true,
    open: panel ? panel.classList.contains('is-open') : false,
    name: name ? name.textContent || '' : '',
    frame: Boolean(document.querySelector('#preview-panel-body .preview-doc iframe.html-frame')),
    cardHeight: document.querySelectorAll('.row-tool .tool')[3]?.getBoundingClientRect().height ?? 0,
  }
})()`
const IMAGE_OPEN_CHECK = `(() => {
  const panel = document.getElementById('preview-panel')
  const name = document.getElementById('preview-panel-name')
  const img = document.querySelector('#preview-panel-body .preview-image img')
  return {
    hidden: panel ? panel.hidden : true,
    open: panel ? panel.classList.contains('is-open') : false,
    name: name ? name.textContent || '' : '',
    img: Boolean(img),
    src: img ? img.getAttribute('src') || '' : '',
    loaded: Boolean(img && img.complete && img.naturalWidth > 0),
    cardHeight: document.querySelectorAll('.row-tool .tool')[4]?.getBoundingClientRect().height ?? 0,
  }
})()`
function maxDelta(values: number[]): number {
  let best = 0
  for (let index = 1; index < values.length; index += 1) {
    const delta = Math.abs(values[index]! - values[index - 1]!)
    if (delta > best) best = delta
  }
  return best
}
function durationMsOf(text: string): number | null {
  const raw = String(text ?? "").trim()
  let match = /^(\d+)ms$/.exec(raw)
  if (match) return Number(match[1])
  match = /^(\d+(?:\.\d+)?)s$/.exec(raw)
  if (match) return Math.round(Number(match[1]) * 1000)
  match = /^(\d+)m(\d{2})s$/.exec(raw)
  if (match) return (Number(match[1]) * 60 + Number(match[2])) * 1000
  match = /^(\d+)h(\d{2})m$/.exec(raw)
  if (match) return (Number(match[1]) * 60 + Number(match[2])) * 60 * 1000
  return null
}
function formatDurationMs(ms: number): string {
  const value = Math.round(ms)
  if (value < 1000) return `${value}ms`
  if (value < 10_000) return `${(value / 1000).toFixed(1)}s`
  if (value < 60_000) return `${Math.round(value / 1000)}s`
  const total = Math.round(value / 1000)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours > 0) return `${hours}h${String(minutes).padStart(2, "0")}m`
  return `${minutes}m${String(seconds).padStart(2, "0")}s`
}
function assertCardFrames(present: Array<Record<string, any>>, index: number, label: string, layout: boolean): void {
  assert.ok(present.length >= 2, `${label}: card ${index} was sampled`)
  const cards = present.map((entry) => entry.cards[index])
  assert.equal(new Set(cards.map((card) => card.id)).size, 1, `${label}: card ${index} keeps one DOM card`)
  assert.equal(new Set(cards.map((card) => card.rowId)).size, 1, `${label}: card ${index} keeps one DOM row`)
  const heights = cards.map((card) => card.height as number)
  assert.equal(heights.every((height) => Math.abs(height - 120) < 0.05), true, `${label}: card ${index} stays 120px, got ${[...new Set(heights)].join(",")}`)
  assert.ok(maxDelta(heights) < 0.05, `${label}: card ${index} height delta stays 0`)
  if (layout) {
    for (const [name, values] of [["width", cards.map((card) => card.width)], ["left", cards.map((card) => card.left)]] as const) {
      assert.equal(values.every((value) => Number.isFinite(value)), true, `${label}: card ${index} ${name} is finite`)
      assert.ok(maxDelta(values) < 0.05, `${label}: card ${index} ${name} delta stays 0, got ${maxDelta(values)}`)
    }
    const insets = cards.map((card) => card.inRowTop as number)
    assert.equal(insets.every((value) => Math.abs(value - 8) < 0.05), true, `${label}: card ${index} keeps its row inset`)
    assert.ok(maxDelta(cards.map((card) => card.rowHeight as number)) < 0.05, `${label}: card ${index} row height never moves`)
  }
  assert.equal(cards.every((card) => card.forbidden === false), true, `${label}: card ${index} has no legacy media classes or DOM`)
  if (index === 0) assert.ok(new Set(cards.map((card) => card.stream as string)).has("streaming"), `${label}: card ${index} streamed before its result`)
  if (index === 0 || cards.some((card) => card.stream === "streaming")) {
    assert.equal(cards[0]!.stream, "streaming", `${label}: card ${index} starts in preparation`)
    assert.notEqual(durationMsOf(cards[0]!.durAttr), null, `${label}: card ${index} duration starts as a live preparation clock`)
  }
  const parsed = cards.map((card) => durationMsOf(card.durAttr as string)).filter((value): value is number => value !== null)
  assert.ok(parsed.length >= 2 && parsed.some((value) => value > 0), `${label}: card ${index} duration advances`)
  const streamingParsed = present.filter((entry) => entry.cards[index].stream === "streaming" && entry.cards[index].phase !== "execute").map((entry) => durationMsOf(entry.cards[index].durAttr as string)).filter((value): value is number => value !== null)
  assert.ok(streamingParsed.every((value, position) => position === 0 || value >= streamingParsed[position - 1]!), `${label}: card ${index} streaming duration never runs backwards`)
}
function analyzePhaseOne(frames: Array<Record<string, any>>, label: string): void {
  const phase = frames.filter((entry) => entry.cards.length <= 3)
  assert.ok(phase.length >= 8, `${label}: phase one frames sampled`)
  assert.ok(phase.some((entry) => entry.cards.length === 3 && entry.cards.every((card: Record<string, any>) => card.state === "ok" || card.state === "fail")), `${label}: layout cards finish before media turn`)
  const states: string[] = []
  for (let index = 0; index < 3; index += 1) {
    const present = phase.filter((entry) => entry.cards.length > index)
    assertCardFrames(present, index, label, true)
    states.push(present[present.length - 1]!.cards[index].state as string)
  }
  assert.deepEqual(states, ["ok", "fail", "ok"], `${label}: ok, fail and long output states land on fixed cards`)
  assert.equal(phase.every((entry) => entry.overflow === 0), true, `${label}: no horizontal overflow during layout phase`)
}
function analyzeFullFrames(frames: Array<Record<string, any>>, config: StableConfig, label: string): void {
  const full = frames.filter((entry) => entry.cards.length === 6)
  assert.ok(full.length >= 8, `${label}: full frames sampled`)
  const last = frames[frames.length - 1]!
  for (let index = 0; index < 6; index += 1) {
    const present = frames.filter((entry) => entry.cards.length > index)
    assertCardFrames(present, index, label, false)
  }
  assert.deepEqual(last.cards.map((card: Record<string, any>) => card.name), EXPECTED_NAMES, `${label}: fixed card order`)
  assert.deepEqual(last.cards.map((card: Record<string, any>) => card.state), ["ok", "fail", "ok", "ok", "ok", "fail"], `${label}: final states`)
  assert.deepEqual(last.cards.map((card: Record<string, any>) => card.artifact), ["", "", "", PREVIEW_NAME, IMAGE_NAME, ""], `${label}: artifact names painted`)
  assert.ok(String(last.cards[2]!.output).includes(LONG_END), `${label}: long output keeps its END marker, got ${JSON.stringify(String(last.cards[2]!.output).slice(0, 180))}`)
  for (const card of last.cards) {
    const ms = durationMsOf(card.durText)
    assert.ok(ms !== null && ms > 0, `${label}: final duration visible, got ${card.durText}`)
    assert.equal(card.durText, card.durAttr, `${label}: duration text settled`)
  }
  if (config.reduced) {
    for (const entry of frames) {
      for (const card of entry.cards) {
        assert.equal(card.wheels, 0, `${label}: reduced motion has no duration wheel`)
        assert.equal(card.rolling, 0, `${label}: reduced motion has no rolling digits`)
        assert.equal(card.rollLayers, 0, `${label}: reduced motion has no roll layers`)
        assert.equal(card.glyphTransforms.every((value: string) => value === "none"), true, `${label}: reduced motion keeps digits still`)
      }
    }
  } else {
    assert.equal(frames.some((entry) => entry.cards[0] && (entry.cards[0].wheels > 0 || entry.cards[0].rollLayers > 0)), true, `${label}: rolling digits painted while live`)
  }
  const closed = frames.filter((entry) => entry.cards.length === 6 && entry.markerTop !== null && entry.previewOpen === false)
  assert.ok(closed.length >= 2, `${label}: final reply sampled with preview closed`)
  const gaps = closed.map((entry) => (entry.markerTop as number) - (entry.cards[5].bottom as number))
  assert.ok(maxDelta(gaps) <= 1.5, `${label}: reply row keeps its distance below the last card`)
  assert.equal(last.reserveTimes, 0, `${label}: no reserved placeholder clock remains`)
  assert.ok(last.rowTimes >= 6, `${label}: each tool row carries a real clock`)
}
function analyzeFrames(frames: Array<Record<string, any>>, config: StableConfig, label: string): void {
  assert.ok(frames.length >= 8, `${label}: expected live frames, got ${frames.length}`)
  assert.equal(Math.max(...frames.map((entry) => entry.cards.length)), 6, `${label}: six tool cards landed`)
  assert.equal(frames.every((entry) => entry.overflow === 0), true, `${label}: no horizontal overflow in any frame`)
  analyzePhaseOne(frames, label)
  analyzeFullFrames(frames, config, label)
}
function assertStreamSample(sample: Record<string, any> | null, config: StableConfig, phase: string): void {
  assert.ok(sample, `${config.label} ${phase}: streaming card sampled`)
  assert.ok(Math.abs(Number(sample.cardHeight) - 120) < 0.05, `${config.label} ${phase}: streaming card is 120px`)
  assert.equal(sample.nameDisplay, "none", `${config.label} ${phase}: tool name is hidden while streaming`)
  assert.equal(sample.nameText, "search_context", `${config.label} ${phase}: tool name stays in the DOM`)
  assert.notEqual(sample.labelDisplay, "none", `${config.label} ${phase}: stream label is visible`)
  assert.ok(String(sample.labelText).includes("search_context"), `${config.label} ${phase}: stream label names the tool`)
  assert.ok(Number(sample.labelHeight) > 0, `${config.label} ${phase}: stream label occupies the header`)
  assert.equal(sample.streamArgsDisplay, "block", `${config.label} ${phase}: streaming args are visible`)
  assert.equal(sample.trackCount, 1, `${config.label} ${phase}: stream track exists`)
  if (config.reduced) assert.equal(sample.tcharCount, 0, `${config.label} ${phase}: reduced motion uses static args`)
  else assert.ok(Number(sample.tcharCount) > 0, `${config.label} ${phase}: args render as rolling chars`)
  assert.ok(String(sample.streamArgsText).length > 0, `${config.label} ${phase}: stream args text is present`)
  assert.equal(sample.note, "正在生成参数…", `${config.label} ${phase}: parameter note while streaming`)
  assert.equal(sample.oldPanel, 0, `${config.label} ${phase}: no legacy stream panel`)
  assert.equal(sample.forbidden, false, `${config.label} ${phase}: no legacy media card classes`)
  assert.notEqual(sample.durAttr, "—", `${config.label} ${phase}: duration has a value`)
  assert.equal(sample.overflow, 0, `${config.label} ${phase}: streaming page fits`)
}
async function sampleStreamingPages(pages: MainPage[]): Promise<void> {
  for (const { page, config } of pages) {
    await page.bringToFront()
    await page.waitFor(`document.querySelector('.row-tool-stream .tool.is-streaming .tool-stream-label')?.textContent === '正在调用 search_context…'`, 10_000)
    await sleep(340)
    const early = await page.evaluate<Record<string, any> | null>(STREAM_SAMPLE)
    assertStreamSample(early, config, "early")
    const earlyMs = durationMsOf(early!.durAttr)
    assert.ok(earlyMs !== null && earlyMs > 0, `${config.label}: duration has advanced after 200-500ms, got ${early!.durAttr}`)
    if (config.reduced) {
      assert.equal(early!.wheelCount, 0, `${config.label}: reduced motion has no early wheel`)
      assert.equal(early!.rollingCount, 0, `${config.label}: reduced motion has no early rolling cell`)
      assert.equal(early!.rollLayerCount, 0, `${config.label}: reduced motion has no early roll layer`)
      assert.equal(early!.glyphTransforms.every((value: string) => value === "none"), true, `${config.label}: reduced motion keeps early digits static`)
    } else {
      assert.ok(early!.wheelCount > 0 || early!.rollLayerCount > 0, `${config.label}: rolling duration digits are painted`)
    }
    await sleep(140)
    const later = await page.evaluate<Record<string, any> | null>(STREAM_SAMPLE)
    assertStreamSample(later, config, "later")
    const laterMs = durationMsOf(later!.durAttr)
    assert.ok(laterMs !== null && laterMs > earlyMs, `${config.label}: duration keeps increasing, got ${earlyMs} -> ${laterMs}`)
    if (config.reduced) {
      assert.equal(later!.wheelCount, 0, `${config.label}: reduced motion has no later wheel`)
      assert.equal(later!.rollingCount, 0, `${config.label}: reduced motion has no later rolling cell`)
      assert.equal(later!.rollLayerCount, 0, `${config.label}: reduced motion has no later roll layer`)
      assert.equal(later!.glyphTransforms.every((value: string) => value === "none"), true, `${config.label}: reduced motion keeps later digits static`)
    } else {
      assert.notEqual(JSON.stringify([early!.wheelTransforms, early!.glyphTransforms]), JSON.stringify([later!.wheelTransforms, later!.glyphTransforms]), `${config.label}: duration transform rolls between samples`)
    }
  }
}
async function waitPhaseOne(pages: MainPage[]): Promise<void> {
  for (const { page, config } of pages) {
    await page.bringToFront()
    try {
      await page.waitFor(`(() => {
        const cards = Array.from(document.querySelectorAll('.row-tool .tool'))
        return document.querySelectorAll('.row-tool-stream').length === 0 && cards.length === 3 && cards.every((card) => card.dataset.state === 'ok' || card.dataset.state === 'fail')
      })()`, 15_000)
    } catch (error) {
      const diag = await page.evaluate(`(() => ({ placeholders: document.querySelectorAll('.row-tool-stream').length, cards: Array.from(document.querySelectorAll('.row-tool .tool')).map((card) => ({ name: card.querySelector('.tool-name')?.textContent, state: card.dataset.state, stream: card.dataset.streamState })), agents: Array.from(document.querySelectorAll('.row-agent')).map((row) => (row.textContent || '').slice(0, 80)) }))()`)
      throw new Error(`${config.label}: ${error instanceof Error ? error.message : String(error)} DIAG ${JSON.stringify(diag)}`)
    }
  }
}
async function closePreviewIfOpen(page: StablePage): Promise<void> {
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
async function waitToolDurations(page: StablePage, count: number, timeoutMs = 10_000): Promise<void> {
  await page.waitFor(`(() => {
    const cards = Array.from(document.querySelectorAll('.row-tool .tool'))
    if (cards.length !== ${count}) return false
    return cards.every((card) => {
      const dur = card.querySelector('.tool-dur')
      if (!dur) return false
      const attr = dur.getAttribute('data-text') || ''
      return attr !== '' && attr !== '—' && dur.textContent === attr
    })
  })()`, timeoutMs)
}
async function assertDurationsStable(page: StablePage, label: string): Promise<void> {
  const read = `Array.from(document.querySelectorAll('.row-tool .tool')).map((card) => {
    const dur = card.querySelector('.tool-dur')
    return { text: dur ? dur.textContent || '' : '', attr: dur ? dur.getAttribute('data-text') || '' : '' }
  })`
  const first = await page.evaluate<Array<Record<string, string>>>(read)
  await sleep(550)
  const second = await page.evaluate<Array<Record<string, string>>>(read)
  assert.deepEqual(second, first, `${label}: final duration text stops growing`)
}
function assertCardFacts(facts: Record<string, any>, config: StableConfig, label: string, mode: "live" | "reload", expectJob: boolean): void {
  assert.deepEqual(facts.names, EXPECTED_NAMES, `${label}: tool order`)
  assert.equal(facts.heights.length, 6, `${label}: six cards`)
  assert.equal(facts.heights.every((height: number) => Math.abs(height - 120) < 0.05), true, `${label}: all cards are 120px, got ${facts.heights.join(",")}`)
  assert.equal(facts.widths.every((width: number) => width > 0), true, `${label}: cards keep layout width`)
  assert.deepEqual(facts.states, ["ok", "fail", "ok", "ok", "ok", "fail"], `${label}: ok and error states`)
  assert.deepEqual(facts.artifacts, ["", "", "", PREVIEW_NAME, IMAGE_NAME, ""], `${label}: preview and image artifacts show file names`)
  assert.ok(String(facts.outputs[0]).length > 0, `${label}: first tool output rendered`)
  assert.ok(String(facts.outputs[1]).length > 0, `${label}: failed tool error rendered`)
  assert.ok(String(facts.outputs[2]).includes(LONG_END), `${label}: long output includes END marker`)
  assert.ok(String(facts.outputs[3]).includes(PREVIEW_NAME), `${label}: preview output names its file`)
  assert.ok(String(facts.outputs[4]).includes(IMAGE_NAME), `${label}: image output names its file`)
  assert.ok(String(facts.outputs[5]).includes("delegate"), `${label}: failed job names its tool`)
  assert.equal(facts.forbidden.every((value: boolean) => value === false), true, `${label}: no has-media, tool-preview, tool-image or legacy DOM`)
  assert.equal(facts.previewButtons[3].hidden, false, `${label}: preview button visible on preview card`)
  assert.equal(facts.previewButtons[4].hidden, false, `${label}: preview button visible on image card`)
  assert.equal(facts.previewButtons[3].disabled, false, `${label}: preview button enabled on preview card`)
  assert.equal(facts.previewButtons[4].disabled, false, `${label}: preview button enabled on image card`)
  assert.equal(facts.previewButtons.every((button: Record<string, any>, index: number) => (index === 3 || index === 4 ? button.hidden === false : button.hidden === true)), true, `${label}: only artifact cards show preview`)
  assert.equal(facts.detailButtons.every((value: boolean) => value === true), true, `${label}: every card has a detail action`)
  assert.equal(facts.copyButtons.every((value: boolean) => value === true), true, `${label}: every card has a copy action`)
  assert.equal(facts.overflow, 0, `${label}: page fits`)
  assert.equal(String(facts.bg).toUpperCase(), config.scheme === "dark" ? "#0D0A0A" : "#FFFCF7", `${label}: light/dark colors applied`)
  assert.equal(facts.oldStreamPanels, 0, `${label}: no legacy .tool-stream panel`)
  assert.equal(facts.reserveTimes, 0, `${label}: no reserved clock`)
  for (const duration of facts.durations) {
    assert.notEqual(duration.text, "—", `${label}: duration is shown`)
    assert.equal(duration.text, duration.attr, `${label}: duration text matches data-text`)
    const ms = durationMsOf(duration.text)
    assert.ok(ms !== null && (mode === "live" ? ms > 0 : ms >= 0), `${label}: final duration ${duration.text} is valid`)
    assert.equal(duration.wheels, 0, `${label}: settled duration has no wheel`)
    assert.equal(duration.rolling, 0, `${label}: settled duration has no rolling cell`)
    assert.equal(duration.layers, 0, `${label}: settled duration has no roll layer`)
    assert.equal(duration.transforms.every((value: string) => value === "none"), true, `${label}: settled digits have no transform`)
  }
  if (expectJob) {
    assert.equal(facts.jobCount, 1, `${label}: delegate renders as a job card after reload`)
    assert.ok(String(facts.jobCards[0]).includes("固定高度 job 卡"), `${label}: job card keeps its task`)
  }
}
async function assertLivePage(page: StablePage, config: StableConfig, expectedMs: Record<string, number>): Promise<void> {
  await page.bringToFront()
  const frames = await page.evaluate<Array<Record<string, any>>>("window.__stableStop()")
  analyzeFrames(frames, config, config.label)
  const shot = await page.screenshot()
  assert.ok(shot.length > 1000, `${config.label}: rendered screenshot is non-empty`)
  const facts = await page.evaluate<Record<string, any>>(FINAL_FACTS)
  assertCardFacts(facts, config, config.label, "live", false)
  const expected = EXPECTED_CALLS.map((callId) => formatDurationMs(expectedMs[callId]!))
  assert.deepEqual(facts.durations.map((duration: Record<string, any>) => duration.text), expected, `${config.label}: live durations match recorded timestamps`)
  assert.equal(await noOverflow(page as never), true, `${config.label}: live page fits`)
}
async function checkDetailModal(page: StablePage, label: string): Promise<void> {
  const detail = await page.evaluate<Record<string, any>>(DETAIL_CHECK)
  assert.equal(detail.openState.dialog, true, `${label}: detail modal opens`)
  assert.equal(detail.openState.overlayCount, 1, `${label}: one detail overlay`)
  assert.equal(detail.openState.role, "dialog", `${label}: detail modal has dialog role`)
  assert.equal(detail.openState.modal, "true", `${label}: detail modal is aria-modal`)
  assert.ok(detail.openState.preCount >= 2, `${label}: detail shows args and output`)
  assert.ok(String(detail.openState.title).includes("remember"), `${label}: detail names the tool`)
  assert.equal(detail.openState.focusedClose, "关闭详情", `${label}: detail focuses its close button`)
  assert.ok(String(detail.text).includes("稳定高度 long argument stream"), `${label}: detail holds the complete long arguments`)
  assert.ok(String(detail.text).includes(LONG_END), `${label}: detail holds the complete long output`)
  assert.equal(detail.openState.overflow, 0, `${label}: detail modal fits`)
  for (const key of ["height", "width", "top", "left"]) {
    assert.ok(Math.abs(detail.openedRect[key] - detail.before[key]) < 0.05, `${label}: detail keeps card ${key}`)
    assert.ok(Math.abs(detail.finalRect[key] - detail.before[key]) < 0.05, `${label}: closing detail keeps card ${key}`)
  }
  assert.equal(Math.abs(detail.before.height - 120) < 0.05, true, `${label}: detail card stays 120px`)
  assert.equal(detail.closedByButton, true, `${label}: close button closes detail and restores focus`)
  assert.equal(detail.reopened, true, `${label}: detail reopens`)
  assert.equal(detail.closedByEscape, true, `${label}: Escape closes detail and restores focus`)
}
async function checkPreviewPanels(page: StablePage, label: string): Promise<void> {
  await page.evaluate(`(() => {
    document.querySelectorAll('.row-tool .tool')[3].querySelector('[data-tool-act="preview"]').click()
    return true
  })()`)
  await page.waitFor(`(() => {
    const panel = document.getElementById('preview-panel')
    return Boolean(panel && !panel.hidden && panel.classList.contains('is-open') && document.getElementById('preview-panel-name')?.textContent === ${JSON.stringify(PREVIEW_NAME)} && document.querySelector('#preview-panel-body .preview-doc iframe.html-frame'))
  })()`, 10_000)
  const html = await page.evaluate<Record<string, any>>(PREVIEW_OPEN_CHECK)
  assert.equal(html.hidden, false, `${label}: preview panel opens`)
  assert.equal(html.open, true, `${label}: preview panel is open`)
  assert.equal(html.name, PREVIEW_NAME, `${label}: preview panel names the file`)
  assert.equal(html.frame, true, `${label}: preview panel mounts HTML frame`)
  assert.ok(Math.abs(Number(html.cardHeight) - 120) < 0.05, `${label}: preview card stays 120px with panel open`)
  await closePreviewIfOpen(page)
  await page.evaluate(`(() => {
    document.querySelectorAll('.row-tool .tool')[4].querySelector('[data-tool-act="preview"]').click()
    return true
  })()`)
  await page.waitFor(`(() => {
    const panel = document.getElementById('preview-panel')
    const img = document.querySelector('#preview-panel-body .preview-image img')
    return Boolean(panel && !panel.hidden && panel.classList.contains('is-open') && document.getElementById('preview-panel-name')?.textContent === ${JSON.stringify(IMAGE_NAME)} && img && img.complete && img.naturalWidth > 0)
  })()`, 10_000)
  const image = await page.evaluate<Record<string, any>>(IMAGE_OPEN_CHECK)
  assert.equal(image.hidden, false, `${label}: image panel opens`)
  assert.equal(image.open, true, `${label}: image panel is open`)
  assert.equal(image.name, IMAGE_NAME, `${label}: image panel names the file`)
  assert.equal(image.img, true, `${label}: image panel mounts img`)
  assert.equal(image.loaded, true, `${label}: image panel image loaded`)
  assert.ok(String(image.src).startsWith("/api/v1/image?path="), `${label}: image panel uses image API`)
  assert.ok(Math.abs(Number(image.cardHeight) - 120) < 0.05, `${label}: image card stays 120px with panel open`)
  await closePreviewIfOpen(page)
}
async function eventDurations(running: RunningServer): Promise<Record<string, number>> {
  const file = path.join(running.ctx.agentHome, "sessions", "main", "events.jsonl")
  const raw = await readFile(file, "utf8")
  const calls = new Map<string, string>()
  const results = new Map<string, { ts: string; durationMs?: number; startedAt?: string; endedAt?: string }>()
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue
    const event = JSON.parse(line) as { type?: string; ts?: string; data?: Record<string, unknown> }
    const callId = String(event.data?.callId ?? "")
    if (event.type === "tool_call" && event.ts !== undefined) calls.set(callId, event.ts)
    if (event.type === "tool_result" && event.ts !== undefined) {
      const data = event.data ?? {}
      results.set(callId, {
        ts: event.ts,
        ...(typeof data.durationMs === "number" ? { durationMs: data.durationMs } : {}),
        ...(typeof data.startedAt === "string" ? { startedAt: data.startedAt } : {}),
        ...(typeof data.endedAt === "string" ? { endedAt: data.endedAt } : {}),
      })
    }
  }
  const found: Record<string, number> = {}
  for (const callId of EXPECTED_CALLS) {
    const call = calls.get(callId)
    const result = results.get(callId)
    assert.ok(call !== undefined && result !== undefined, `event log carries ${callId}`)
    const ms = result.durationMs ?? Date.parse(result.ts) - Date.parse(call)
    assert.ok(Number.isFinite(ms) && ms >= 0, `event duration for ${callId} is valid`)
    if (result.durationMs !== undefined) {
      assert.ok(result.startedAt !== undefined && result.endedAt !== undefined, `${callId} carries execution start and end`)
      const span = Date.parse(result.endedAt!) - Date.parse(result.startedAt!)
      assert.ok(Math.abs(span - result.durationMs) <= 5, `${callId} execution span matches durationMs`)
    }
    found[callId] = ms
  }
  return found
}
async function reloadCheck(page: StablePage, config: StableConfig, expectedMs: Record<string, number>): Promise<void> {
  const label = `${config.label} reload`
  await page.bringToFront()
  await page.reload()
  await page.waitFor(`Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes(${JSON.stringify(MARKER)}))`, 20_000)
  await page.waitFor(`document.querySelectorAll('.row-tool .tool').length === 6`, 10_000)
  await waitToolDurations(page, 6, 12_000)
  const facts = await page.evaluate<Record<string, any>>(FINAL_FACTS)
  assertCardFacts(facts, config, label, "reload", true)
  const expected = EXPECTED_CALLS.map((callId) => formatDurationMs(expectedMs[callId]!))
  assert.deepEqual(facts.durations.map((duration: Record<string, any>) => duration.text), expected, `${label}: durations match recorded timestamps`)
  assert.ok(expectedMs.call_stable_preview! > 0, `${label}: preview tool has a real positive duration`)
  assert.equal(await noOverflow(page as never), true, `${label}: page fits`)
}
async function runMainFlow(devtools: Devtools, running: RunningServer, llm: ScriptLlm, imagePath: string): Promise<void> {
  const from = devtools.events.length
  const pages: MainPage[] = []
  for (const config of CONFIGS) pages.push({ page: await openStablePage(devtools, running.url, config), config })
  await waitForStream(running, pages.length)
  for (const { page } of pages) {
    await page.evaluate(`(() => {
      document.getElementById('timeline').style.overflowY = 'scroll'
      return true
    })()`)
    await page.evaluate(RECORDER)
  }
  const gate = { open: false }
  llm.push(longArgsHandler())
  llm.push(layoutToolsHandler())
  llm.push(mediaToolsHandler(gate, imagePath))
  llm.push(finalReplyHandler())
  await sendTurn(running, turnPrompt())
  await sampleStreamingPages(pages)
  await waitPhaseOne(pages)
  await sleep(140)
  gate.open = true
  await waitForToolCallEvents(running, 6)
  await waitForMark(llm, "stable:reply")
  for (const { page, config } of pages) {
    await page.bringToFront()
    await closePreviewIfOpen(page)
    await waitToolDurations(page, 6, 12_000)
    await assertDurationsStable(page, config.label)
  }
  const expectedMs = await eventDurations(running)
  for (const { page, config } of pages) await assertLivePage(page, config, expectedMs)
  await pages[0]!.page.bringToFront()
  await checkDetailModal(pages[0]!.page, CONFIGS[0]!.label)
  await checkPreviewPanels(pages[0]!.page, CONFIGS[0]!.label)
  for (const { page, config } of pages) await reloadCheck(page, config, expectedMs)
  for (const { page } of pages) {
    const errors = await page.evaluate<string[]>("window.__pageErrors || []")
    assert.deepEqual(errors, [], "no page errors")
  }
  assert.deepEqual(consoleErrors(devtools.events, from), [])
  for (const { page } of pages) await page.close()
}
test("tool cards hold one fixed 120px height through every state, detail, preview, image, job and reload on four viewports", { timeout: 180_000 }, async () => {
  const llm = await startScriptLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-stable-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-stable-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-stable-chrome-"))
  await writeFile(path.join(workspace, "stable-preview.md"), previewMarkdown())
  const imagePath = path.join(workspace, "stable-shot.png")
  await writeFile(imagePath, Buffer.from(PNG_BASE64, "base64"))
  const running = await startServer({
    root, agent: "stable", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model", CTRL_LLM_FIRST_TOKEN_TIMEOUT_MS: "600000", CTRL_LLM_STREAM_IDLE_TIMEOUT_MS: "600000" },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  const port = await freePort()
  const chrome = spawnChrome(profile, port, ["--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"])
  const devtools = await connect(await waitForSocket(port))
  try {
    await runMainFlow(devtools, running, llm, imagePath)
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
const HANDOFF_CONFIGS: StableConfig[] = CONFIGS.map((config) => ({ ...config, reduced: false }))
function handoffToolHandler(gate: { open: boolean }): Handler {
  return (writer) => {
    const full = JSON.stringify({ query: "handoff continuity", limit: 3 })
    const write = (): void => {
      writer.write({ role: "assistant", content: "先查一下。" })
      writer.mark("handoff:text")
      writer.later(80, () => {
        writer.write({
          role: "assistant",
          tool_calls: [{ index: 0, id: "call_handoff", type: "function", function: { name: "search_context", arguments: full.slice(0, 12) } }],
        })
        writer.mark("handoff:tool-first")
        writer.later(140, () => {
          writer.write({ tool_calls: [{ index: 0, function: { arguments: full.slice(12) } }] })
          writer.write({}, "tool_calls")
          writer.end("handoff:tool-done")
        })
      })
    }
    const wait = (): void => {
      if (gate.open) write()
      else writer.later(25, wait)
    }
    wait()
  }
}
function handoffReplyHandler(): Handler {
  return (writer) => {
    writer.write({ role: "assistant", content: HANDOFF_MARKER.slice(0, 5) })
    writer.later(140, () => {
      writer.write({ content: HANDOFF_MARKER.slice(5) }, "stop")
      writer.end("handoff:reply-done")
    })
  }
}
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
function analyzeHandoffFrames(frames: Array<Record<string, any>>, label: string): Record<string, number | string[]> {
  const first = frames.findIndex((entry) => entry.cards.length > 0)
  assert.ok(first >= 0, `${label}: the handoff card appeared`)
  const after = frames.slice(first)
  assert.equal(after.every((entry) => entry.cards.length === 1), true, `${label}: one card exists in every frame`)
  const ids = new Set(after.map((entry) => entry.cards[0].id))
  const rows = new Set(after.map((entry) => entry.cards[0].rowId))
  assert.equal(ids.size, 1, `${label}: the same card node survives the whole handoff`)
  assert.equal(rows.size, 1, `${label}: the same row node survives the whole handoff`)
  const heights = after.map((entry) => entry.cards[0].height as number)
  const widths = after.map((entry) => entry.cards[0].width as number)
  const tops = after.map((entry) => entry.cards[0].top as number)
  assert.equal(heights.every((height) => Math.abs(height - 120) < 0.05), true, `${label}: height stays 120, got ${[...new Set(heights)].join(",")}`)
  assert.ok(maxDelta(heights) < 0.05, `${label}: height change stays 0`)
  assert.ok(maxDelta(widths) < 0.05, `${label}: width change stays 0`)
  assert.ok(maxDelta(tops) < 0.05, `${label}: card top offset stays 0, got ${maxDelta(tops)}`)
  assert.equal(after.every((entry) => Math.abs(entry.cards[0].inRowTop - 8) < 0.05), true, `${label}: inset stays 8`)
  assert.equal(after.every((entry) => entry.overflow === 0), true, `${label}: no overflow in any frame`)
  const streams = new Set(after.map((entry) => entry.cards[0].stream as string))
  assert.equal(streams.has("streaming"), true, `${label}: the placeholder streamed`)
  assert.equal(after[after.length - 1]!.cards[0].state, "ok", `${label}: the result landed ok`)
  assert.equal(after.some((entry) => entry.cards[0].dots === 3), true, `${label}: placeholder dots were painted`)
  const nextTops = after.map((entry) => entry.cards[0].nextTop as number | null).filter((value): value is number => value !== null)
  assert.ok(nextTops.length > 0, `${label}: a row below the card was sampled`)
  assert.ok(maxDelta(nextTops) < 0.05, `${label}: the row below keeps its y, got ${maxDelta(nextTops)}`)
  const markerTops = after.map((entry) => entry.markerTop as number | null).filter((value): value is number => value !== null)
  assert.ok(markerTops.length > 0, `${label}: the reply row landed`)
  assert.ok(maxDelta(markerTops) < 0.05, `${label}: the reply row keeps its y, got ${maxDelta(markerTops)}`)
  const complete = frames[frames.length - 1]!
  assert.equal(complete.reserveTimes, 0, `${label}: no reserved clock after upgrade`)
  assert.equal(complete.rowTimes, 1, `${label}: one real clock on the tool row`)
  return {
    zeroFrames: 0,
    cardNodes: ids.size,
    rowNodes: rows.size,
    heightMaxDelta: maxDelta(heights),
    topMaxDelta: maxDelta(tops),
    belowMaxDelta: maxDelta(nextTops),
    markerMaxDelta: maxDelta(markerTops),
    frameCount: after.length,
  }
}
const HANDOFF_FINAL = `(() => {
  const rows = Array.from(document.querySelectorAll('#rows .row')).filter((row) => row.classList.contains('row-user') || row.classList.contains('row-tool') || (row.classList.contains('row-agent') && !row.classList.contains('row-partial-frozen')))
  const card = document.querySelector('.row-tool .tool')
  const rect = card ? card.getBoundingClientRect() : null
  const label = card ? card.querySelector('.tool-stream-label') : null
  const name = card ? card.querySelector('.tool-name') : null
  return {
    order: rows.map((row) => row.dataset.type || (row.classList.contains('row-agent') ? 'assistant_message' : 'other')),
    seqs: rows.map((row) => row.dataset.seq || ''),
    placeholders: document.querySelectorAll('.row-tool-stream').length,
    streamPanels: document.querySelectorAll('.tool-stream').length,
    frozen: document.querySelectorAll('.row-partial-frozen').length,
    partials: document.querySelectorAll('.row-partial:not(.row-partial-frozen)').length,
    cardHeight: rect ? Math.round(rect.height * 100) / 100 : null,
    state: card ? (card.dataset.state || '') : '',
    name: name ? name.textContent : '',
    nameDisplay: name ? getComputedStyle(name).display : '',
    labelDisplay: label ? getComputedStyle(label).display : '',
    argsHeight: card && card.querySelector('.tool-args-line') ? card.querySelector('.tool-args-line').getBoundingClientRect().height : null,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }
})()`
async function assertHandoffFinal(page: StablePage, label: string): Promise<void> {
  await page.waitFor(`document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes(${JSON.stringify(HANDOFF_MARKER)}))`, 25_000)
  const facts = await page.evaluate<Record<string, any>>(HANDOFF_FINAL)
  assert.deepEqual(facts.order, ["user_message", "assistant_message", "tool_call", "assistant_message"], `${label}: timeline order`)
  assert.equal(facts.placeholders, 0, `${label}: no placeholder remains`)
  assert.equal(facts.streamPanels, 0, `${label}: no legacy stream panel remains`)
  assert.equal(facts.frozen, 0, `${label}: no frozen partial remains`)
  assert.equal(facts.partials, 0, `${label}: no live partial remains`)
  assert.equal(Math.abs(Number(facts.cardHeight) - 120) < 0.05, true, `${label}: final card is 120px`)
  assert.equal(facts.state, "ok", `${label}: final state is ok`)
  assert.equal(facts.name, "search_context", `${label}: tool name stays`)
  assert.notEqual(facts.nameDisplay, "none", `${label}: tool name is visible`)
  assert.equal(facts.labelDisplay, "none", `${label}: stream label is hidden`)
  assert.equal(Math.abs(Number(facts.argsHeight) - 20) < 0.05, true, `${label}: arguments stay one 20px line`)
  assert.equal(facts.overflow, 0, `${label}: final page fits`)
}
async function reloadHandoff(page: StablePage, label: string): Promise<void> {
  await page.reload()
  await assertHandoffFinal(page, label)
}
async function handoffPages(devtools: Devtools, url: string): Promise<StablePage[]> {
  const pages: StablePage[] = []
  for (const config of HANDOFF_CONFIGS) pages.push(await openStablePage(devtools, url, config))
  for (const page of pages) await page.evaluate(RECORDER)
  return pages
}
test("one tool card hands off through assistant settlement and next reply with zero gap on four viewports", { timeout: 180_000 }, async () => {
  const llm = await startScriptLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-handoff-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-handoff-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-handoff-chrome-"))
  const running = await startServer({
    root, agent: "handoff", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model", CTRL_LLM_FIRST_TOKEN_TIMEOUT_MS: "600000", CTRL_LLM_STREAM_IDLE_TIMEOUT_MS: "600000" },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  const port = await freePort()
  const chrome = spawnChrome(profile, port, ["--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"])
  const devtools = await connect(await waitForSocket(port))
  try {
    const from = devtools.events.length
    const pages = await handoffPages(devtools, running.url)
    await waitForStream(running, pages.length)
    const gate = { open: false }
    llm.push(handoffToolHandler(gate))
    llm.push(handoffReplyHandler())
    await sendTurn(running, "工具卡片同卡衔接验证")
    for (const page of pages) await page.waitFor(`document.querySelectorAll('#rows .row-user').length === 1`, 12_000)
    gate.open = true
    for (const page of pages) await page.waitFor(`document.querySelectorAll('.row-tool-stream .tool').length === 1`, 12_000)
    await waitForMark(llm, "handoff:tool-done")
    await waitForMark(llm, "handoff:reply-done")
    await waitForToolCallEvents(running, 1)
    await sleep(120)
    const metrics: Array<Record<string, any>> = []
    for (const [index, page] of pages.entries()) {
      await assertHandoffFinal(page, HANDOFF_CONFIGS[index]!.label)
      const frames = await page.evaluate<Array<Record<string, any>>>("window.__stableStop()")
      metrics.push(analyzeHandoffFrames(frames, HANDOFF_CONFIGS[index]!.label))
    }
    for (const [index, page] of pages.entries()) await reloadHandoff(page, HANDOFF_CONFIGS[index]!.label)
    assert.deepEqual(consoleErrors(devtools.events, from), [])
    for (const page of pages) await page.close()
    assert.equal(metrics.length, 4, "all four viewports kept the handoff card")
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

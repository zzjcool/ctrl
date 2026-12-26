import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdir, mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer } from "../../src/server/server.ts"
import { seedFakePiAuth } from "../support/fake-pi-auth.ts"
import { rmTree } from "../support/scratch.ts"
import {
  closeChrome,
  connect,
  consoleErrors,
  freePort,
  openPage,
  sleep,
  spawnChrome,
  waitForSocket,
  type PageContext,
  type Viewport,
} from "../support/cdp-page.ts"

const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const SHOTS = "/tmp/eager-tool-shots"
const ALPHA_MS = 3000
const BETA_MS = 150
const CONFIGS: Array<{ viewport: Viewport; dpr: number; scheme: "light" | "dark"; label: string }> = [
  { viewport: DESKTOP, dpr: 1, scheme: "light", label: "desktop-light" },
  { viewport: DESKTOP, dpr: 1, scheme: "dark", label: "desktop-dark" },
  { viewport: MOBILE, dpr: 3, scheme: "light", label: "mobile-light" },
  { viewport: MOBILE, dpr: 3, scheme: "dark", label: "mobile-dark" },
]

interface Mark {
  phase: string
  at: number
}

interface Writer {
  write(delta: Record<string, unknown>, finish?: string | null): void
  end(phase?: string): void
  mark(phase: string): void
}

type Handler = (writer: Writer) => void | Promise<void>

interface ScriptLlm {
  url: string
  marks: Mark[]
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

function writerFor(response: ServerResponse, id: number, marks: Mark[]): Writer {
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
  return { write, end, mark }
}

function startScriptLlm(): Promise<ScriptLlm> {
  const queue: Handler[] = []
  const marks: Mark[] = []
  let requestCount = 0
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end()
      return
    }
    request.resume()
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
      void Promise.resolve(handler(writerFor(response, requestCount, marks))).catch(() => {})
    })
  })
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo
      resolve({
        url: `http://127.0.0.1:${address.port}/v1`,
        marks,
        push: (handler) => queue.push(handler),
        close: async () => {
          server.closeAllConnections()
          await new Promise<void>((done) => server.close(() => done()))
        },
      })
    })
  })
}

function markAt(llm: ScriptLlm, phase: string): number | undefined {
  return llm.marks.find((mark) => mark.phase === phase)?.at
}

function finalReplyHandler(text: string, phase: string): Handler {
  return (writer) => {
    writer.write({ role: "assistant", content: text }, "stop")
    writer.end(phase)
  }
}

async function waitForMark(llm: ScriptLlm, phase: string, timeoutMs = 12_000): Promise<number> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const found = markAt(llm, phase)
    if (found !== undefined) return found
    await sleep(25)
  }
  throw new Error(`llm mark ${phase} never arrived`)
}

async function waitForStream(running: Awaited<ReturnType<typeof startServer>>, expected: number): Promise<void> {
  const deadline = Date.now() + 15_000
  while ((running.ctx.streams?.stats()?.active ?? 0) < expected) {
    if (Date.now() > deadline) throw new Error("page never opened SSE")
    await sleep(50)
  }
}

async function sendTurn(running: Awaited<ReturnType<typeof startServer>>, text: string): Promise<void> {
  const response = await fetch(`${running.url}/api/agent/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  })
  assert.equal(response.status, 202, await response.text())
}

function parseDuration(text: string): number {
  const raw = String(text ?? "").trim()
  let match = /^(\d+)ms$/.exec(raw)
  if (match) return Number(match[1])
  match = /^(\d+(?:\.\d+)?)s$/.exec(raw)
  if (match) return Math.round(Number(match[1]) * 1000)
  match = /^(\d+)m(\d{2})s$/.exec(raw)
  if (match) return (Number(match[1]) * 60 + Number(match[2])) * 1000
  return NaN
}

const VIEW_SCRIPT = `(() => {
  const rows = Array.from(document.querySelectorAll('.row-tool'))
  const cards = rows.map((row) => {
    const card = row.querySelector('.tool')
    const rect = card.getBoundingClientRect()
    return {
      streamRow: row.classList.contains('row-tool-stream'),
      name: card.querySelector('.tool-name')?.textContent || '',
      state: card.dataset.state || '',
      phase: card.dataset.phase || '',
      stateText: card.querySelector('.tool-state')?.textContent || '',
      note: card.querySelector('.tool-out-streaming')?.textContent || '',
      durAttr: card.querySelector('.tool-dur')?.getAttribute('data-text') || '',
      durText: card.querySelector('.tool-dur')?.textContent || '',
      label: card.querySelector('.tool-stream-label')?.textContent || '',
      output: card.querySelector('.tool-out-text')?.textContent || '',
      height: Math.round(rect.height * 100) / 100,
      wheels: card.querySelectorAll('.tool-dur-rolling').length,
      rolling: card.querySelectorAll('.tool-dur-wheel').length,
    }
  })
  const panel = document.getElementById('run-panel')
  return {
    cards,
    panelHidden: panel ? panel.hidden : true,
    panelTool: panel?.dataset.tool || '',
    panelPhase: panel?.dataset.phase || '',
    panelTitle: document.getElementById('status-title')?.textContent || '',
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    finalSeen: Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes('eager 完成。')),
  }
})()`

async function viewOf(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(VIEW_SCRIPT)
}

async function waitView(page: PageContext, expected: (view: Record<string, any>) => boolean, timeoutMs = 12_000): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs
  let view: Record<string, any> = { cards: [] }
  while (Date.now() < deadline) {
    view = await viewOf(page)
    if (expected(view)) return view
    await sleep(25)
  }
  throw new Error(`page never reached eager view: ${JSON.stringify(view)}`)
}

function findCard(view: Record<string, any>, name: string): Record<string, any> | undefined {
  return (view.cards as Array<Record<string, any>>).find((card) => card.name === name)
}

async function preparePage(
  devtools: Awaited<ReturnType<typeof connect>>,
  running: Awaited<ReturnType<typeof startServer>>,
  config: (typeof CONFIGS)[number],
): Promise<PageContext> {
  const page = await openPage(devtools, running.url, config.viewport, config.scheme)
  if (config.dpr !== 1) {
    await devtools.send(
      "Emulation.setDeviceMetricsOverride",
      { width: config.viewport.width, height: config.viewport.height, deviceScaleFactor: config.dpr, mobile: config.viewport.mobile },
      page.sessionId,
    )
    await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, page.sessionId)
  }
  return page
}

interface ProbeContext {
  toolEvents: Array<{ name: string; phase: string; at: number }>
  onAlphaStart: () => void
  onBetaStart: () => void
}

function eagerProbeTool(name: string, ms: number, context: ProbeContext) {
  return {
    name,
    description: `Deterministic ${name} probe for eager dispatch tests.`,
    parameters: {
      type: "object",
      properties: { ms: { type: "number" } },
      required: ["ms"],
      additionalProperties: false,
    },
    async execute(args: Record<string, unknown>) {
      const waitMs = Math.max(0, Math.min(5000, Number(args.ms) || 0))
      context.toolEvents.push({ name, phase: "start", at: Date.now() })
      if (name === "eager_alpha") context.onAlphaStart()
      if (name === "eager_beta") context.onBetaStart()
      await sleep(waitMs)
      context.toolEvents.push({ name, phase: "end", at: Date.now() })
      return { ok: true, output: `${name}:${waitMs}` }
    },
  }
}

async function startEagerE2eServer(
  llm: ScriptLlm,
  context: ProbeContext,
): Promise<{
  running: Awaited<ReturnType<typeof startServer>>
  root: string
  workspace: string
  profile: string
}> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-eager-e2e-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-eager-e2e-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-eager-e2e-chrome-"))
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
  const originalToolsForTurn = running.ctx.toolsForTurn
  running.ctx.toolsForTurn = () => [
    ...(originalToolsForTurn ? originalToolsForTurn() : running.ctx.tools),
    eagerProbeTool("eager_alpha", ALPHA_MS, context),
    eagerProbeTool("eager_beta", BETA_MS, context),
  ]
  return { running, root, workspace, profile }
}

function eagerStreamHandler(
  argsA: string,
  argsB: string,
  gateB: Promise<void>,
  alphaStarted: Promise<void>,
  betaStarted: Promise<void>,
): Handler {
  return async (writer) => {
    writer.write({
      role: "assistant",
      tool_calls: [{ index: 0, id: "call_eager_a", type: "function", function: { name: "eager_alpha", arguments: argsA.slice(0, 5) } }],
    })
    writer.mark("a:first")
    await sleep(150)
    writer.write({ tool_calls: [{ index: 0, function: { arguments: argsA.slice(5) } }] })
    writer.mark("a:ready")
    const alphaEarly = await Promise.race([alphaStarted.then(() => true), sleep(1500).then(() => false)])
    if (!alphaEarly) writer.mark("a:not-eager")
    writer.write({
      tool_calls: [{ index: 1, id: "call_eager_b", type: "function", function: { name: "eager_beta", arguments: argsB.slice(0, 6) } }],
    })
    writer.mark("b:first")
    await gateB
    writer.mark("b:release")
    await sleep(120)
    writer.write({ tool_calls: [{ index: 1, function: { arguments: argsB.slice(6) } }] })
    writer.mark("b:ready")
    const betaEarly = await Promise.race([betaStarted.then(() => true), sleep(1500).then(() => false)])
    if (!betaEarly) writer.mark("b:not-eager")
    writer.write({}, "tool_calls")
    writer.end("message:end")
  }
}

async function assertEagerSplitViews(
  pages: Array<{ page: PageContext; config: (typeof CONFIGS)[number] }>,
  llm: ScriptLlm,
): Promise<void> {
  const views = await Promise.all(
    pages.map(async ({ page, config }) => ({
      page,
      config,
      split: await waitView(
        page,
        (view) => {
          const alpha = findCard(view, "eager_alpha")
          const beta = findCard(view, "eager_beta")
          return alpha?.state === "running" && alpha.phase === "execute" && beta?.state === "streaming" && beta.phase === "streaming"
        },
      ),
    })),
  )
  for (const { config, split } of views) {
    assert.equal(findCard(split, "eager_alpha")?.note, "正在执行…", `${config.label}: alpha card is executing`)
    assert.equal(findCard(split, "eager_beta")?.note, "正在生成参数…", `${config.label}: beta card is still generating arguments`)
    assert.equal(findCard(split, "eager_beta")?.stateText, "生成中", `${config.label}: beta label is streaming`)
    assert.equal(split.panelHidden, false, `${config.label}: run panel is visible`)
    assert.equal(split.panelTool, "eager_alpha", `${config.label}: run panel names the executing tool`)
    assert.equal(split.panelPhase, "tool", `${config.label}: run panel phase is tool`)
    assert.equal(split.overflow, 0, `${config.label}: no horizontal overflow during split state`)
    assert.equal(markAt(llm, "b:ready"), undefined, `${config.label}: beta arguments are still incomplete`)
  }
  await Promise.all(views.map(({ page, config }) => page.screenshot(path.join(SHOTS, `after-split-${config.label}.png`))))
}

async function waitFrozenAlpha(page: PageContext): Promise<Record<string, any>> {
  const deadline = Date.now() + 10_000
  let previous = ""
  let view: Record<string, any> = { cards: [] }
  while (Date.now() < deadline) {
    view = await viewOf(page)
    const text = findCard(view, "eager_alpha")?.durAttr ?? ""
    if (parseDuration(text) >= 1_400 && text === previous) return view
    previous = text
    await sleep(250)
  }
  return view
}

async function waitProbeEnd(toolEvents: Array<{ name: string; phase: string; at: number }>, name: string): Promise<number> {
  const deadline = Date.now() + 12_000
  while (Date.now() < deadline) {
    const ended = toolEvents.find((event) => event.name === name && event.phase === "end")
    if (ended) return ended.at
    await sleep(20)
  }
  throw new Error(`${name} never finished`)
}

async function assertEagerDoneViews(pages: Array<{ page: PageContext; config: (typeof CONFIGS)[number] }>): Promise<void> {
  for (const { page, config } of pages) {
    await page.waitFor(
      `document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes('eager 完成。'))`,
      20_000,
    )
    const done = await waitView(
      page,
      (view) => {
        const alpha = findCard(view, "eager_alpha")
        const beta = findCard(view, "eager_beta")
        return alpha?.state === "ok" && beta?.state === "ok" && alpha.durText === alpha.durAttr && beta.durText === beta.durAttr && alpha.wheels === 0 && beta.wheels === 0
      },
      10_000,
    )
    const alpha = findCard(done, "eager_alpha")!
    const beta = findCard(done, "eager_beta")!
    const alphaMs = parseDuration(alpha.durAttr)
    const betaMs = parseDuration(beta.durAttr)
    assert.ok(alphaMs >= 1_400 && alphaMs <= 12_000, `${config.label}: alpha final duration near ${ALPHA_MS}ms, got ${alpha.durAttr}`)
    assert.ok(betaMs >= 80 && betaMs <= 3_000, `${config.label}: beta final duration near ${BETA_MS}ms, got ${beta.durAttr}`)
    assert.equal(alpha.stateText, "已完成", `${config.label}: alpha completed`)
    assert.equal(beta.stateText, "已完成", `${config.label}: beta completed`)
    assert.equal(alpha.output, `eager_alpha:${ALPHA_MS}`, `${config.label}: alpha output`)
    assert.equal(beta.output, `eager_beta:${BETA_MS}`, `${config.label}: beta output`)
    assert.equal(done.overflow, 0, `${config.label}: no horizontal overflow after completion`)
    await page.screenshot(path.join(SHOTS, `after-done-${config.label}.png`))
  }
}

async function assertEagerServerLog(
  running: Awaited<ReturnType<typeof startServer>>,
  llm: ScriptLlm,
  toolEvents: Array<{ name: string; phase: string; at: number }>,
  alphaStart: number,
  alphaEndAt: number,
): Promise<void> {
  const log = await readFile(path.join(running.ctx.agentHome, "sessions", "main", "events.jsonl"), "utf8")
  const events = log.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>)
  const results = events.filter((event) => event.type === "tool_result")
  assert.deepEqual(results.map((event) => event.data.callId), ["call_eager_a", "call_eager_b"])
  const resultA = results[0]!.data
  const resultB = results[1]!.data
  assert.equal(resultA.output, `eager_alpha:${ALPHA_MS}`)
  assert.equal(resultB.output, `eager_beta:${BETA_MS}`)
  assert.ok(Number(resultA.durationMs) >= 1_400 && Number(resultA.durationMs) <= 12_000, `server alpha duration near ${ALPHA_MS}ms, got ${resultA.durationMs}`)
  assert.ok(Number(resultB.durationMs) >= 80 && Number(resultB.durationMs) <= 3_000, `server beta duration near 150ms, got ${resultB.durationMs}`)
  assert.ok(Math.abs(Date.parse(resultA.startedAt) - alphaStart) < 500, "server alpha startedAt matches eager execution start")
  assert.ok(Date.parse(resultA.startedAt) <= markAt(llm, "b:first")! + 120, "server alpha startedAt is near the eager start before beta first chunk")
  assert.ok(Date.parse(resultB.startedAt) >= Date.parse(resultA.endedAt) - 5, "sequential beta startedAt is after alpha endedAt")
  assert.equal(events.filter((event) => event.type === "assistant_message").length, 2, "two model messages in the turn")
  const allStarts = toolEvents.filter((event) => event.phase === "start")
  assert.deepEqual(allStarts.map((event) => event.name), ["eager_alpha", "eager_beta"], "each eager tool executed exactly once")
}

test("streamed sibling tools start as soon as their own arguments finish in the live browser", { timeout: 120_000 }, async () => {
  const llm = await startScriptLlm()
  const toolEvents: Array<{ name: string; phase: string; at: number }> = []
  let resolveAlphaStarted: () => void = () => undefined
  const alphaStarted = new Promise<void>((resolve) => {
    resolveAlphaStarted = resolve
  })
  let resolveBetaStarted: () => void = () => undefined
  const betaStarted = new Promise<void>((resolve) => {
    resolveBetaStarted = resolve
  })
  const { running, root, workspace, profile } = await startEagerE2eServer(llm, {
    toolEvents,
    onAlphaStart: resolveAlphaStarted,
    onBetaStart: resolveBetaStarted,
  })
  const port = await freePort()
  const chrome = spawnChrome(profile, port, ["--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"])
  const devtools = await connect(await waitForSocket(port))
  try {
    const from = devtools.events.length
    const pages: Array<{ page: PageContext; config: (typeof CONFIGS)[number] }> = []
    for (const config of CONFIGS) pages.push({ page: await preparePage(devtools, running, config), config })
    await waitForStream(running, pages.length)
    await mkdir(SHOTS, { recursive: true })
    let releaseB: () => void = () => undefined
    const gateB = new Promise<void>((resolve) => {
      releaseB = resolve
    })
    llm.push(eagerStreamHandler(JSON.stringify({ ms: ALPHA_MS }), JSON.stringify({ ms: BETA_MS }), gateB, alphaStarted, betaStarted))
    llm.push(finalReplyHandler("eager 完成。", "reply"))
    await sendTurn(running, "eager 流式工具调用验证")
    await waitForMark(llm, "a:ready")
    await assertEagerSplitViews(pages, llm)
    assert.equal(toolEvents.filter((event) => event.name === "eager_alpha" && event.phase === "start").length, 1, "alpha started once")
    assert.equal(toolEvents.some((event) => event.name === "eager_beta"), false, "beta has not started while its arguments are unsent")
    const alphaStart = toolEvents.find((event) => event.name === "eager_alpha" && event.phase === "start")!.at
    assert.equal(markAt(llm, "a:not-eager"), undefined, "alpha started before the LLM streamed beta's name and arguments")
    assert.ok(alphaStart <= markAt(llm, "b:first")!, "alpha started before beta's first stream chunk")
    const alphaEndAt = await waitProbeEnd(toolEvents, "eager_alpha")
    assert.ok(alphaEndAt < Date.now(), "alpha finished while beta arguments were still held")
    assert.equal(markAt(llm, "b:release"), undefined, "beta stream was still paused when alpha finished")
    const primary = pages[0]!
    const frozen = await waitFrozenAlpha(primary.page)
    const frozenText = findCard(frozen, "eager_alpha")?.durAttr
    const frozenMs = parseDuration(frozenText)
    assert.ok(frozenMs >= 1_400 && frozenMs <= 12_000, `desktop-light: alpha timer froze near its real ${ALPHA_MS}ms duration, got ${frozenText}`)
    await sleep(300)
    const stillFrozen = await viewOf(primary.page)
    assert.equal(findCard(stillFrozen, "eager_alpha")?.durAttr, frozenText, "desktop-light: alpha timer does not keep counting after execution ended")
    assert.equal(findCard(stillFrozen, "eager_beta")?.state, "streaming", "desktop-light: beta card remains streaming until its arguments arrive")
    releaseB()
    await assertEagerDoneViews(pages)
    const betaStart = toolEvents.find((event) => event.name === "eager_beta" && event.phase === "start")!.at
    assert.equal(markAt(llm, "b:not-eager"), undefined, "beta started before the LLM finished the assistant message")
    assert.ok(betaStart >= alphaEndAt, "sequential beta started after alpha ended")
    assert.ok(betaStart <= markAt(llm, "message:end")!, "beta started eagerly from its own arguments rather than waiting for message end")
    await assertEagerServerLog(running, llm, toolEvents, alphaStart, alphaEndAt)
    for (const { page } of pages) {
      const errors = await page.evaluate<string[]>("window.__pageErrors || []")
      assert.deepEqual(errors, [], "no page errors")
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

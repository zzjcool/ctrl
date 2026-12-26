import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdir, mkdtemp, readFile } from "node:fs/promises"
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
  openPage,
  sleep,
  spawnChrome,
  waitForSocket,
  type PageContext,
  type Viewport,
} from "../support/cdp-page.ts"

const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const SHOTS = "/tmp/tool-timer-shots"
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
  later(ms: number, run: () => void): void
  mark(phase: string): void
}

type Handler = (writer: Writer) => void

interface ScriptLlm {
  url: string
  marks: Mark[]
  push(handler: Handler): void
  close(): Promise<void>
}

function chunkFrame(id: number, delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({
    id: `chatcmpl-${id}`,
    object: "chat.completion.chunk",
    created: 1_700_000_000,
    model: "fake-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`
}

function writerFor(response: ServerResponse, id: number, marks: Mark[], timers: Set<ReturnType<typeof setTimeout>>): Writer {
  const mark = (phase: string): void => {
    marks.push({ phase, at: Date.now() })
  }
  const write = (delta: Record<string, unknown>, finish: string | null = null): void => {
    if (!response.destroyed || !response.writableEnded) response.write(chunkFrame(id, delta, finish))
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
  return { write, end, later, mark }
}

function startScriptLlm(): Promise<ScriptLlm> {
  const queue: Handler[] = []
  const marks: Mark[] = []
  const timers = new Set<ReturnType<typeof setTimeout>>()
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
      handler(writerFor(response, requestCount, marks, timers))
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
          for (const timer of timers) clearTimeout(timer)
          timers.clear()
          server.closeAllConnections()
          await new Promise<void>((done) => server.close(() => done()))
        },
      })
    })
  })
}

function delayedArgsHandler(ms: number, totalMs: number, phase: string): Handler {
  return (writer) => {
    const full = JSON.stringify({ ms })
    const cuts = [0, 5, 9, full.length]
    writer.write({
      role: "assistant",
      tool_calls: [{ index: 0, id: "call_timing", type: "function", function: { name: "timed_probe", arguments: full.slice(0, 5) } }],
    })
    writer.mark(`${phase}:first`)
    const step = Math.floor(totalMs / 3)
    const argsStep = Math.max(0, totalMs - step - 500)
    writer.later(step, () => {
      writer.write({ tool_calls: [{ index: 0, function: { arguments: full.slice(cuts[1], cuts[2]) } }] })
      writer.later(argsStep, () => {
        writer.write({ tool_calls: [{ index: 0, function: { arguments: full.slice(cuts[2], cuts[3]) } }] })
        writer.later(500, () => {
          writer.write({}, "tool_calls")
          writer.end(`${phase}:done`)
        })
      })
    })
  }
}

function quickArgsHandler(ms: number, phase: string): Handler {
  return (writer) => {
    const full = JSON.stringify({ ms })
    writer.write({
      role: "assistant",
      tool_calls: [{ index: 0, id: "call_resume", type: "function", function: { name: "timed_probe", arguments: full } }],
    })
    writer.write({}, "tool_calls")
    writer.end(`${phase}:done`)
  }
}

function finalReplyHandler(text: string, phase: string): Handler {
  return (writer) => {
    writer.write({ role: "assistant", content: text }, "stop")
    writer.end(phase)
  }
}

async function waitForMark(llm: ScriptLlm, phase: string, timeoutMs = 12_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (llm.marks.some((mark) => mark.phase === phase)) return
    await sleep(30)
  }
  throw new Error(`llm mark ${phase} never arrived`)
}

async function waitForStream(running: RunningServer, expected: number): Promise<void> {
  const deadline = Date.now() + 15_000
  while ((running.ctx.streams?.stats()?.active ?? 0) < expected) {
    if (Date.now() > deadline) throw new Error("page never opened SSE")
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

const CARD_FACTS = `(() => {
  const rows = Array.from(document.querySelectorAll('.row-tool'))
  const row = rows[rows.length - 1] || null
  const card = row ? row.querySelector('.tool') : null
  if (!card) return { found: false, rows: rows.length }
  const dur = card.querySelector('.tool-dur')
  const rect = card.getBoundingClientRect()
  return {
    found: true,
    rows: rows.length,
    streamingRow: row.classList.contains('row-tool-stream'),
    state: card.dataset.state || '',
    phase: card.dataset.phase || '',
    stateText: card.querySelector('.tool-state')?.textContent || '',
    note: card.querySelector('.tool-out-streaming')?.textContent || '',
    label: card.querySelector('.tool-stream-label')?.textContent || '',
    durText: dur?.textContent || '',
    durAttr: dur?.getAttribute('data-text') || '',
    height: Math.round(rect.height * 100) / 100,
    width: Math.round(rect.width * 100) / 100,
    wheels: card.querySelectorAll('.tool-dur-rolling').length,
    rolling: card.querySelectorAll('.tool-dur-wheel').length,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    output: card.querySelector('.tool-out-text')?.textContent || '',
  }
})()`

async function factsOf(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(CARD_FACTS)
}

async function waitCardState(page: PageContext, test: (facts: Record<string, any>) => boolean, timeoutMs = 12_000): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs
  let facts: Record<string, any> = { found: false }
  while (Date.now() < deadline) {
    facts = await factsOf(page)
    if (facts.found === true && test(facts)) return facts
    await sleep(25)
  }
  throw new Error(`card never reached state: ${JSON.stringify(facts)}`)
}

async function reloadPage(page: PageContext): Promise<void> {
  await page.devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor("Boolean(document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting'))", 20_000)
  await sleep(250)
}

async function preparePage(devtools: ReturnType<typeof connect> extends Promise<infer D> ? D : never, running: RunningServer, config: (typeof CONFIGS)[number]): Promise<PageContext> {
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

async function verifyTurnOne(pages: Array<{ page: PageContext; config: (typeof CONFIGS)[number] }>, running: RunningServer, llm: ScriptLlm): Promise<Record<string, number>> {
  const markers: Record<string, number> = {}
  const reloadTarget = pages.find((entry) => entry.config.label === "mobile-dark")!
  await mkdir(SHOTS, { recursive: true })
  llm.push(delayedArgsHandler(500, 3000, "slow"))
  llm.push(finalReplyHandler("两阶段计时完成。", "slow:reply"))
  await sendTurn(running, "两阶段计时验证")
  await waitForMark(llm, "slow:first")
  const firstAt = Date.now()
  for (const { page, config } of pages) {
    const prep = await waitCardState(page, (facts) => facts.state === "streaming" && facts.stateText === "生成中" && facts.phase === "streaming")
    assert.equal(prep.streamingRow, true, `${config.label}: streaming placeholder row`)
    assert.equal(prep.height, 120, `${config.label}: preparation card is 120px`)
    assert.equal(prep.overflow, 0, `${config.label}: preparation has no overflow`)
    assert.match(String(prep.durAttr), /^(\d+ms|\d+\.\ds|\d+s)$/, `${config.label}: preparation timer counts immediately`)
  }
  await Promise.all(pages.map(({ page, config }) => page.screenshot(path.join(SHOTS, `prepare-${config.label}.png`))))
  await sleep(Math.max(0, 900 - (Date.now() - firstAt)))
  const beforeReload = await factsOf(reloadTarget.page)
  assert.ok(parseDuration(beforeReload.durAttr) >= 600, `mobile-dark streaming timer reached ${beforeReload.durAttr}`)
  await reloadTarget.page.devtools.send("Page.bringToFront", {}, reloadTarget.page.sessionId)
  await reloadPage(reloadTarget.page)
  const resumedStream = await waitCardState(reloadTarget.page, (facts) => facts.state === "streaming" && parseDuration(facts.durAttr) >= 300, 6000)
  assert.equal(resumedStream.stateText, "生成中", "reloaded streaming card stays in preparation")
  assert.equal(resumedStream.height, 120, "reloaded streaming card stays 120px")
  assert.ok(parseDuration(resumedStream.durAttr) >= 300, `stream reload resumes from server start, got ${resumedStream.durAttr}`)
  const resumeStreamShot = reloadTarget.page.screenshot(path.join(SHOTS, "resume-stream-mobile-dark.png"))
  await sleep(Math.max(0, 2200 - (Date.now() - firstAt)))
  const lateStream = await factsOf(pages[0]!.page)
  assert.equal(lateStream.state, "streaming", "desktop-light remains in preparation before execution starts")
  const preExecutionPrepared = parseDuration(lateStream.durAttr)
  assert.ok(preExecutionPrepared >= 1800, `preparation timer reached ${lateStream.durAttr}`)
  markers["prepare"] = preExecutionPrepared
  await resumeStreamShot
  const primary = pages[0]!
  await primary.page.devtools.send("Page.bringToFront", {}, primary.page.sessionId)
  const execution = await waitCardState(primary.page, (facts) => facts.state === "running" && facts.stateText === "运行中" && facts.note === "正在执行…", 6000)
  const resetMs = parseDuration(execution.durAttr)
  markers[`reset:${primary.config.label}`] = resetMs
  assert.ok(resetMs >= 0 && resetMs <= 480, `${primary.config.label}: execution timer restarts near zero, got ${execution.durAttr}`)
  assert.equal(execution.height, 120, `${primary.config.label}: execution card stays 120px`)
  assert.equal(execution.overflow, 0, `${primary.config.label}: execution has no overflow`)
  for (const { page, config } of pages) {
    await page.devtools.send("Page.bringToFront", {}, page.sessionId)
    await page.waitFor("document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes('两阶段计时完成。'))", 20_000)
    const done = await waitCardState(page, (facts) => facts.state === "ok" && facts.stateText === "已完成" && facts.durText === facts.durAttr && facts.wheels === 0 && facts.rolling === 0, 10_000)
    const finalMs = parseDuration(done.durAttr)
    markers[`final:${config.label}`] = finalMs
    assert.ok(finalMs >= 380 && finalMs <= 950, `${config.label}: final execution duration is near 500ms, got ${done.durText}`)
    assert.ok(finalMs < preExecutionPrepared, `${config.label}: preparation time is excluded from final duration`)
    assert.equal(done.height, 120, `${config.label}: done card stays 120px`)
    assert.equal(done.wheels, 0, `${config.label}: done digits settle without rolling`)
    assert.equal(done.rolling, 0, `${config.label}: done digits have no wheels`)
    assert.equal(done.overflow, 0, `${config.label}: done card has no overflow`)
    await page.screenshot(path.join(SHOTS, `done-${config.label}.png`))
  }
  const log = await readFile(path.join(running.ctx.agentHome, "sessions", "main", "events.jsonl"), "utf8")
  const result = log.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>).find((event) => event.type === "tool_result" && event.data?.callId === "call_timing")
  assert.ok(result, "event log carries the delayed tool result")
  const eventMs = Number(result.data.durationMs)
  assert.ok(eventMs >= 380 && eventMs <= 950, `server execution durationMs is near 500ms, got ${eventMs}`)
  assert.ok(Date.parse(result.data.endedAt) - Date.parse(result.data.startedAt) >= 380, "server result carries execution start and end")
  markers["server"] = eventMs
  for (const { page, config } of pages) {
    const before = await factsOf(page)
    await reloadPage(page)
    const after = await waitCardState(page, (facts) => facts.state === "ok" && facts.durText === facts.durAttr)
    assert.equal(after.durText, before.durText, `${config.label}: reload keeps the same frozen duration`)
    assert.equal(after.height, 120, `${config.label}: reloaded card stays 120px`)
    assert.equal(after.wheels, 0, `${config.label}: reloaded card is static`)
    if (config.label === "desktop-dark" || config.label === "mobile-dark") {
      await page.screenshot(path.join(SHOTS, `reload-done-${config.label}.png`))
    }
  }
  return markers
}

async function verifyTurnTwo(pages: Array<{ page: PageContext; config: (typeof CONFIGS)[number] }>, running: RunningServer, llm: ScriptLlm): Promise<void> {
  const turnStart = Date.now()
  llm.push(quickArgsHandler(5000, "slow-resume"))
  llm.push(finalReplyHandler("执行中刷新续算完成。", "resume:reply"))
  await sendTurn(running, "执行中刷新验证")
  for (const { page, config } of pages) {
    await page.devtools.send("Page.bringToFront", {}, page.sessionId)
    const runningCard = await waitCardState(page, (facts) => facts.state === "running" && facts.stateText === "运行中" && facts.rows === 2 && facts.note === "正在执行…", 10_000)
    assert.equal(runningCard.height, 120, `${config.label}: slow execution card 120px`)
    assert.equal(runningCard.overflow, 0, `${config.label}: slow execution has no overflow`)
    await page.screenshot(path.join(SHOTS, `executing-${config.label}.png`))
  }
  const reloadTarget = pages.find((entry) => entry.config.label === "desktop-dark")!
  await sleep(300)
  await reloadTarget.page.devtools.send("Page.bringToFront", {}, reloadTarget.page.sessionId)
  await reloadPage(reloadTarget.page)
  const resumed = await waitCardState(reloadTarget.page, (facts) => facts.state === "running" && facts.stateText === "运行中" && facts.rows === 2 && facts.note === "正在执行…", 10_000)
  const resumedMs = parseDuration(resumed.durAttr)
  assert.ok(resumedMs >= 500, `reloaded execution resumes from server elapsed, got ${resumed.durAttr}`)
  assert.equal(resumed.height, 120, "resumed card stays 120px")
  await reloadTarget.page.screenshot(path.join(SHOTS, "resume-execution-dark.png"))
  await reloadTarget.page.waitFor("document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes('执行中刷新续算完成。'))", 20_000)
  const done = await waitCardState(reloadTarget.page, (facts) => facts.state === "ok" && facts.rows === 2 && facts.durText === facts.durAttr && facts.wheels === 0 && facts.rolling === 0, 10_000)
  const finalMs = parseDuration(done.durAttr)
  const wall = Date.now() - turnStart
  assert.ok(finalMs >= 4700 && finalMs <= 5800, `slow execution duration stays real, got ${done.durText}`)
  assert.ok(wall >= 4700 && wall <= 10_000, `wall clock included reload, got ${wall}ms`)
}

test("two phase tool timer resets at execution start, freezes server duration and resumes across reloads", { timeout: 150_000 }, async () => {
  const llm = await startScriptLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-tool-timing-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-tool-timing-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-tool-timing-chrome-"))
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
  const timedTool = {
    name: "timed_probe",
    description: "Run a deterministic delayed probe for tool timing tests.",
    parameters: {
      type: "object",
      properties: { ms: { type: "number" } },
      required: ["ms"],
      additionalProperties: false,
    },
    async execute(args: Record<string, unknown>) {
      const ms = Math.max(0, Math.min(5000, Number(args.ms) || 0))
      await sleep(ms)
      return { ok: true, output: `timed probe finished after ${ms}ms` }
    },
  }
  running.ctx.toolsForTurn = () => [...(originalToolsForTurn ? originalToolsForTurn() : running.ctx.tools), timedTool]
  const port = await freePort()
  const chrome = spawnChrome(profile, port, ["--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"])
  const devtools = await connect(await waitForSocket(port))
  try {
    const from = devtools.events.length
    const pages: Array<{ page: PageContext; config: (typeof CONFIGS)[number] }> = []
    for (const config of CONFIGS) pages.push({ page: await preparePage(devtools, running, config), config })
    await waitForStream(running, pages.length)
    const markers = await verifyTurnOne(pages, running, llm)
    await verifyTurnTwo(pages, running, llm)
    for (const { page } of pages) {
      const errors = await page.evaluate<string[]>("window.__pageErrors || []")
      assert.deepEqual(errors, [], "no page errors")
    }
    assert.deepEqual(consoleErrors(devtools.events, from), [])
    assert.ok(markers.prepare >= 1700, `preparation lasted ${markers.prepare}ms`)
    assert.ok(markers["reset:desktop-light"]! <= 450, "desktop reset started from zero")
    assert.ok(markers["final:desktop-light"]! < 1000, "desktop final execution duration frozen")
    assert.ok(markers.server! >= 380, "server duration recorded")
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

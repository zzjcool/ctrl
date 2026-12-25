import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer } from "../../src/server/server.ts"
import { seedFakePiAuth } from "../support/fake-pi-auth.ts"
import { rmTree } from "../support/scratch.ts"
import {
  closeChrome,
  connect,
  freePort,
  openPage,
  sleep,
  spawnChrome,
  waitForSocket,
  type Devtools,
  type PageContext,
  type Viewport,
} from "../support/cdp-page.ts"

interface SpacingConfig {
  label: string
  viewport: Viewport
  dpr: number
  scheme: "light" | "dark"
}

interface FrameWriter {
  write(delta: Record<string, unknown>, finish?: string | null): void
  end(phase?: string): void
  later(ms: number, run: () => void): void
}

type Handler = (writer: FrameWriter) => void

interface ScriptLlm {
  url: string
  push(handler: Handler): void
  close(): Promise<void>
}

interface SpacingFact {
  found: boolean
  state: string
  dark: boolean
  card: { height: number; width: number; padTop: string; padBottom: string; rowGap: string; gridRows: string }
  head: { height: number; top: number; bottom: number }
  body: { height: number; top: number; bottom: number; rows: string; rowGap: string }
  args: { top: number; bottom: number; height: number }
  out: { top: number; bottom: number; height: number }
  foot: { top: number; bottom: number; height: number }
  actions: { top: number; bottom: number; height: number }
  headToBody: number
  rowBoxGap: number
  argsToHairline: number | null
  hairlineToOutText: number | null
  argsToOutVisual: number | null
  titleToArgs: number | null
  outToAction: number | null
  actionGlyphBottomToCard: number | null
  bodyToFoot: number
  outRowToCardBottom: number
  actionsBottomGap: number
  overflow: number
}

interface SpacingPage {
  page: PageContext
  config: SpacingConfig
}

const CONFIGS: SpacingConfig[] = [
  { label: "1280-light", viewport: { width: 1280, height: 900, mobile: false }, dpr: 1, scheme: "light" },
  { label: "1280-dark", viewport: { width: 1280, height: 900, mobile: false }, dpr: 1, scheme: "dark" },
  { label: "390-light", viewport: { width: 390, height: 844, mobile: true }, dpr: 3, scheme: "light" },
  { label: "390-dark", viewport: { width: 390, height: 844, mobile: true }, dpr: 3, scheme: "dark" },
]

const LONG_TEXT = "long content output line for spacing measurement " + "alpha beta gamma delta ".repeat(8) + "END"

const MEASURE_FN = `window.__spacingCard = (card) => {
  if (!card) return { found: false }
  const round = (v) => Math.round(v * 100) / 100
  card.scrollIntoView({ block: "center" })
  const rr = card.getBoundingClientRect()
  const shown = (node) => Boolean(node && node.getClientRects().length > 0 && node.getBoundingClientRect().height > 0)
  const rectOf = (node) => { if (!node) return null; const q = node.getBoundingClientRect(); return { top: round(q.top - rr.top), bottom: round(q.bottom - rr.top), height: round(q.height) } }
  const textOf = (node) => { if (!node) return null; const range = document.createRange(); range.selectNodeContents(node); const q = range.getBoundingClientRect(); return { top: round(q.top - rr.top), bottom: round(q.bottom - rr.top), height: round(q.height) } }
  const find = (selector) => card.querySelector(selector)
  const cs = getComputedStyle(card)
  const head = rectOf(find(".tool-head"))
  const body = rectOf(find(".tool-body"))
  const args = rectOf(find(".tool-args-line"))
  const out = rectOf(find(".tool-out-row"))
  const foot = rectOf(find(".tool-foot"))
  const actions = rectOf(find(".tool-actions"))
  const visibleOut = [find(".tool-out-text"), find(".tool-out-fail"), find(".tool-out-streaming")].find(shown)
  const argsText = shown(find(".tool-args-value")) ? find(".tool-args-value") : find(".tool-stream-track .tchar") || find(".tool-stream-track")
  const argsVisual = textOf(argsText)
  const outVisual = textOf(visibleOut)
  const titleText = shown(find(".tool-name")) ? find(".tool-name") : find(".tool-stream-label")
  const titleVisual = textOf(titleText)
  const actionText = Array.from(card.querySelectorAll(".tool-act")).find(shown)
  const actionVisual = textOf(actionText)
  return {
    found: true,
    state: card.dataset.state || "",
    dark: matchMedia("(prefers-color-scheme: dark)").matches,
    card: { height: round(rr.height), width: round(rr.width), padTop: cs.paddingTop, padBottom: cs.paddingBottom, rowGap: cs.rowGap, gridRows: cs.gridTemplateRows },
    head, body: { ...body, rows: getComputedStyle(find(".tool-body")).gridTemplateRows, rowGap: getComputedStyle(find(".tool-body")).rowGap }, args, out, foot, actions,
    headToBody: round(body.top - head.bottom),
    rowBoxGap: round(out.top - args.bottom),
    argsToHairline: argsVisual ? round(out.top - argsVisual.bottom) : null,
    hairlineToOutText: outVisual ? round(outVisual.top - (out.top + 1)) : null,
    argsToOutVisual: argsVisual && outVisual ? round(outVisual.top - argsVisual.bottom) : null,
    titleToArgs: titleVisual && argsVisual ? round(argsVisual.top - titleVisual.bottom) : null,
    outToAction: outVisual && actionVisual ? round(actionVisual.top - outVisual.bottom) : null,
    actionGlyphBottomToCard: actionVisual ? round(rr.height - actionVisual.bottom) : null,
    bodyToFoot: round(foot.top - body.bottom),
    outRowToCardBottom: round(rr.height - out.bottom),
    actionsBottomGap: round(rr.height - actions.bottom),
    overflow: document.documentElement.scrollWidth - window.innerWidth,
  }
}`

function frame(id: number, delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({ id: `chatcmpl-${id}`, object: "chat.completion.chunk", created: 1_700_000_000, model: "fake-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
}

function startScriptLlm(): Promise<ScriptLlm> {
  const queue: Handler[] = []
  const timers = new Set<ReturnType<typeof setTimeout>>()
  let requestCount = 0
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return }
    request.resume()
    request.on("end", () => {
      requestCount += 1
      const handler = queue.shift()
      if (!handler) { response.writeHead(500).end("{}"); return }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      response.flushHeaders?.()
      const write = (delta: Record<string, unknown>, finish: string | null = null) => { if (!response.destroyed && !response.writableEnded) response.write(frame(requestCount, delta, finish)) }
      const end = (phase?: string) => { if (response.destroyed || response.writableEnded) return; response.write("data: [DONE]\n\n"); response.end(); void phase }
      const later = (ms: number, run: () => void) => { const timer = setTimeout(() => { timers.delete(timer); if (!response.destroyed && !response.writableEnded) run() }, ms); timers.add(timer) }
      handler({ write, end, later })
    })
  })
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo
      resolve({
        url: `http://127.0.0.1:${address.port}/v1`,
        push: (handler) => { queue.push(handler) },
        close: async () => { for (const timer of timers) clearTimeout(timer); timers.clear(); server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())) },
      })
    })
  })
}

function slowHandler(): Handler {
  return (writer) => {
    const full = JSON.stringify({ ms: 1400, text: "completed output line for spacing measurement with a fairly long snippet to check truncation" })
    writer.write({ role: "assistant", tool_calls: [{ index: 0, id: "call_space_ok", type: "function", function: { name: "timed_probe", arguments: full.slice(0, 12) } }] })
    writer.later(800, () => writer.write({ tool_calls: [{ index: 0, function: { arguments: full.slice(12) } }] }))
    writer.later(1600, () => { writer.write({}, "tool_calls"); writer.end() })
  }
}

function quickHandler(id: string, args: Record<string, unknown>): Handler {
  return (writer) => {
    writer.write({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name: "timed_probe", arguments: JSON.stringify(args) } }] })
    writer.write({}, "tool_calls")
    writer.end()
  }
}

function finalHandler(): Handler {
  return (writer) => { writer.write({ role: "assistant", content: "spacing measurement done." }, "stop"); writer.end() }
}

async function installMeasure(page: PageContext): Promise<void> {
  await page.evaluate(MEASURE_FN)
}

async function measure(page: PageContext, selector: string, index = -1): Promise<SpacingFact> {
  const target = index >= 0 ? `Array.from(document.querySelectorAll(${JSON.stringify(selector)}))[${index}]` : `document.querySelector(${JSON.stringify(selector)})`
  return page.evaluate<SpacingFact>(`window.__spacingCard(${target})`)
}

async function waitAll(pages: SpacingPage[], expression: string, timeout = 15000): Promise<void> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    let ready = true
    for (const { page } of pages) {
      try { if (!(await page.evaluate<boolean>(`Boolean(${expression})`))) ready = false } catch { ready = false }
    }
    if (ready) return
    await sleep(50)
  }
  throw new Error(`spacing pages never satisfied ${expression}`)
}

function assertSpacing(fact: SpacingFact, label: string, variant: string, scheme: "light" | "dark"): void {
  const where = `${label}/${variant}`
  assert.equal(fact.found, true, `${where} found`)
  assert.equal(Math.round(fact.card.height), 120, `${where} card height`)
  assert.equal(fact.card.padTop, "4px", `${where} pad top`)
  assert.equal(fact.card.padBottom, "4px", `${where} pad bottom`)
  assert.equal(fact.card.rowGap, "0px", `${where} card row gap`)
  assert.equal(fact.card.gridRows, "24px 4px 64px 0px 20px", `${where} card tracks`)
  assert.equal(fact.head.height, 24, `${where} head height`)
  assert.equal(fact.body.height, 64, `${where} body height`)
  assert.equal(fact.body.rows, "20px 36px", `${where} body rows`)
  assert.equal(fact.body.rowGap, "8px", `${where} body row gap`)
  assert.equal(fact.args.height, 20, `${where} args height`)
  assert.equal(fact.out.height, 36, `${where} out height`)
  assert.equal(fact.foot.height, 20, `${where} foot height`)
  assert.equal(fact.actions.height, 20, `${where} actions height`)
  assert.equal(fact.headToBody, 4, `${where} head-body gap`)
  assert.ok(fact.rowBoxGap >= 8, `${where} row box gap ${fact.rowBoxGap} < 8`)
  assert.ok((fact.argsToHairline ?? 0) >= 10, `${where} args-to-hairline ${fact.argsToHairline} < 10`)
  assert.ok((fact.hairlineToOutText ?? 0) >= 8, `${where} hairline-to-output ${fact.hairlineToOutText} < 8`)
  assert.ok(
    Math.abs((fact.argsToHairline ?? 0) - (fact.hairlineToOutText ?? 0)) <= 1.5,
    `${where} hairline gaps asymmetric ${fact.argsToHairline} / ${fact.hairlineToOutText}`,
  )
  assert.ok((fact.argsToOutVisual ?? 0) >= 20, `${where} args-to-output visual ${fact.argsToOutVisual} < 20`)
  assert.ok((fact.titleToArgs ?? 0) >= 6, `${where} header-to-args ${fact.titleToArgs} < 6`)
  assert.ok((fact.outToAction ?? 0) >= 10, `${where} output-to-action ${fact.outToAction} < 10`)
  assert.ok((fact.actionGlyphBottomToCard ?? 0) >= 6, `${where} action bottom inset ${fact.actionGlyphBottomToCard} < 6`)
  assert.equal(fact.bodyToFoot, 0, `${where} body-foot gap`)
  assert.equal(fact.outRowToCardBottom, 24, `${where} out-to-card-bottom`)
  assert.equal(fact.actionsBottomGap, 4, `${where} actions-bottom gap`)
  assert.equal(fact.overflow, 0, `${where} no horizontal overflow`)
  assert.equal(fact.dark, scheme === "dark", `${where} color scheme`)
  assert.ok(fact.card.width >= 340 && fact.card.width <= 680, `${where} width ${fact.card.width}`)
}

async function samplePhase(pages: SpacingPage[], selector: string, variant: string): Promise<SpacingFact[]> {
  await waitAll(pages, `document.querySelector(${JSON.stringify(selector)})`)
  await sleep(160)
  const facts: SpacingFact[] = []
  for (const { page, config } of pages) {
    const fact = await measure(page, selector)
    assertSpacing(fact, config.label, variant, config.scheme)
    facts.push(fact)
  }
  return facts
}

interface Harness {
  pages: SpacingPage[]
  press: () => Promise<void>
  waitFinal: () => Promise<void>
  close: () => Promise<void>
}

async function startHarness(): Promise<Harness> {
  const llm = await startScriptLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-space-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-space-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-space-chrome-"))
  const running = await startServer({ root, agent: "tools", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false }, env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model", CTRL_LLM_FIRST_TOKEN_TIMEOUT_MS: "600000", CTRL_LLM_STREAM_IDLE_TIMEOUT_MS: "600000" } })
  seedFakePiAuth(running.ctx.root, llm.url)
  const originalTools = running.ctx.toolsForTurn
  const probe = {
    name: "timed_probe",
    description: "Deterministic delayed probe for spacing measurements.",
    parameters: { type: "object", properties: { ms: { type: "number" }, fail: { type: "boolean" }, text: { type: "string" } }, required: ["ms"], additionalProperties: false },
    async execute(args: Record<string, unknown>) { await sleep(Math.max(0, Math.min(4000, Number(args.ms) || 0))); return { ok: args.fail !== true, output: String(args.text ?? "probe output") } },
  }
  running.ctx.toolsForTurn = () => [...(originalTools ? originalTools() : running.ctx.tools), probe]
  llm.push(slowHandler())
  llm.push(quickHandler("call_space_fail", { ms: 100, fail: true, text: "simulated failure output line with error detail for spacing check" }))
  llm.push(quickHandler("call_space_long", { ms: 100, text: LONG_TEXT }))
  llm.push(finalHandler())
  const port = await freePort()
  const chrome = spawnChrome(profile, port, ["--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"])
  const devtools: Devtools = await connect(await waitForSocket(port))
  const pages: SpacingPage[] = []
  for (const config of CONFIGS) {
    const page = await openPage(devtools, running.url, config.viewport, config.scheme)
    if (config.dpr !== 1) {
      await devtools.send("Emulation.setDeviceMetricsOverride", { width: config.viewport.width, height: config.viewport.height, deviceScaleFactor: config.dpr, mobile: config.viewport.mobile }, page.sessionId)
      await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, page.sessionId)
    }
    await installMeasure(page)
    pages.push({ page, config })
  }
  const deadline = Date.now() + 15000
  while (((running.ctx as any).streams?.stats()?.active ?? 0) < pages.length) { if (Date.now() > deadline) throw new Error("no SSE connections"); await sleep(50) }
  return {
    pages,
    press: async () => { await fetch(`${running.url}/api/agent/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "card spacing measurement" }) }) },
    waitFinal: async () => { await waitAll(pages, "document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes('spacing measurement done.'))", 25000); await sleep(600) },
    close: async () => {
      devtools.close()
      await closeChrome(chrome)
      await llm.close()
      await running.close()
      await rmTree(root)
      await rmTree(workspace)
      await rmTree(profile)
    },
  }
}

test("tool card spacing keeps the 120px frame and 8px row rhythm across states and viewports", async () => {
  const harness = await startHarness()
  try {
    await harness.press()
    await waitAll(harness.pages, "document.querySelector('.row-tool-stream .tool')")
    for (const { page } of harness.pages) await page.evaluate("window.__spacingNode = document.querySelector('.row-tool-stream .tool')")
    await samplePhase(harness.pages, ".row-tool-stream .tool", "streaming")
    await samplePhase(harness.pages, ".row-tool .tool[data-state='running']", "running")
    await harness.waitFinal()
    for (const [variant, index] of [["done", 0], ["fail", 1], ["long", 2]] as const) {
      for (const { page, config } of harness.pages) {
        const fact = await measure(page, ".row-tool .tool", index)
        assertSpacing(fact, config.label, variant, config.scheme)
      }
    }
    for (const { page } of harness.pages) {
      const same = await page.evaluate<{ connected: boolean; height: number }>(`(() => { const node = window.__spacingNode; return { connected: Boolean(node && node.isConnected), height: node ? Math.round(node.getBoundingClientRect().height) : 0 } })()`)
      assert.equal(same.connected, true, "the streaming card upgrades in place")
      assert.equal(same.height, 120, "the streaming to done transition keeps 0px height shift")
    }
  } finally {
    await harness.close()
  }
})

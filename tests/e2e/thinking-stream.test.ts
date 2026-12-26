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
  reasoning: string[]
  content: string[]
  delayMs: number
  pauseAfterThinkingMs?: number
  toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>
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

function writePlan(response: ServerResponse, plan: Plan, id: number, timers: Set<ReturnType<typeof setTimeout>>): void {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  response.flushHeaders?.()
  const steps: Array<{ kind: "thinking" | "text" | "tool"; text: string; calls?: Array<Record<string, unknown>> }> = [
    ...plan.reasoning.map((text) => ({ kind: "thinking" as const, text })),
    ...plan.content.map((text) => ({ kind: "text" as const, text })),
  ]
  if (plan.toolCalls && plan.toolCalls.length > 0) {
    steps.push({
      kind: "tool",
      text: "",
      calls: plan.toolCalls.map((call, toolIndex) => ({
        index: toolIndex,
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      })),
    })
  }
  let index = 0
  const next = (): void => {
    if (response.destroyed || response.writableEnded) return
    if (index >= steps.length) {
      const last = steps[steps.length - 1]
      response.write(frame(id, {}, last?.kind === "tool" ? "tool_calls" : "stop"))
      response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`)
      response.write("data: [DONE]\n\n")
      response.end()
      return
    }
    const step = steps[index]
    if (!step) return
    const delta = index === 0 ? { role: "assistant" } : {}
    if (step.kind === "thinking") Object.assign(delta, { reasoning_content: step.text })
    else if (step.kind === "text") Object.assign(delta, { content: step.text })
    else Object.assign(delta, { tool_calls: step.calls })
    response.write(frame(id, delta))
    index += 1
    const pause = step.kind === "thinking" && index === plan.reasoning.length && (plan.content.length > 0 || (plan.toolCalls?.length ?? 0) > 0) ? plan.pauseAfterThinkingMs : undefined
    const timer = setTimeout(() => {
      timers.delete(timer)
      next()
    }, pause === undefined ? plan.delayMs : pause)
    timers.add(timer)
  }
  next()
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
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
    request.on("end", () => {
      requests += 1
      const plan = queue.shift()
      if (!plan) {
        response.writeHead(500, { "content-type": "application/json" })
        response.end(JSON.stringify({ error: { message: "plan llm queue drained" } }))
        return
      }
      writePlan(response, plan, requests, timers)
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

interface Sample {
  t: number
  body: number
  think: number
  phase: string | null
}

const SAMPLER = `(() => {
  window.__thinkingSamples = []
  window.__thinkingSampling = true
  const lengthOf = (node) => (node && typeof node.textContent === "string" ? node.textContent.length : 0)
  const tick = (stamp) => {
    if (!window.__thinkingSampling) return
    const partial = document.querySelector('.row-partial')
    const rows = Array.from(document.querySelectorAll('.row-thinking'))
    const live = rows.length > 0 ? rows[rows.length - 1] : null
    window.__thinkingSamples.push({
      t: stamp,
      body: partial ? lengthOf(partial.querySelector('.row-body')) : 0,
      think: live ? lengthOf(live.querySelector('.thinking-track')) : 0,
      phase: live ? live.querySelector('.thinking')?.getAttribute('data-thinking-phase') ?? null : null,
    })
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  return true
})()`

const STOP_SAMPLER = `(() => { window.__thinkingSampling = false; return true })()`

const FACTS = (marker: string): string => `(() => {
  const rows = Array.from(document.querySelectorAll('.row-agent:not(.row-partial)'))
  const row = rows.reverse().find((item) => item.textContent.includes(${JSON.stringify(marker)}))
  const thinkRow = document.querySelector('.row-thinking')
  const canonical = row?.querySelector('.thinking-text')?.textContent ?? ''
  return {
    thinkTrack: thinkRow?.querySelector('.thinking-track')?.textContent ?? canonical,
    thinkFull: thinkRow?.querySelector('.thinking-text')?.textContent ?? canonical,
    prose: row?.querySelector('.row-body')?.textContent ?? '',
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }
})()`

function positiveSteps(samples: Sample[], key: "body" | "think", accept: (sample: Sample) => boolean = () => true): number[] {
  const steps: number[] = []
  let seen = 0
  for (const sample of samples) {
    if (!accept(sample)) continue
    const value = sample[key]
    if (value > seen) steps.push(value - seen)
    seen = Math.max(seen, value)
  }
  return steps
}

function median(steps: number[]): number {
  if (steps.length === 0) return 0
  const sorted = [...steps].sort((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)] ?? 0
}

function assertSmoothThinking(samples: Sample[]): void {
  const thinkingSteps = positiveSteps(samples, "think", (sample) => sample.phase === "thinking")
  assert.ok(thinkingSteps.length >= 8, `expected many thinking frame steps, got ${thinkingSteps.length}`)
  assert.ok(median(thinkingSteps) <= 4, `thinking median step too large: ${JSON.stringify(thinkingSteps)}`)
  assert.ok(Math.max(...thinkingSteps) <= 8, `thinking jumped a whole chunk: ${JSON.stringify(thinkingSteps)}`)
  const bodySteps = positiveSteps(samples, "body")
  assert.ok(bodySteps.length >= 6, `expected incremental body steps, got ${bodySteps.length}`)
  assert.ok(median(bodySteps) <= 2, `body median step regressed: ${JSON.stringify(bodySteps)}`)
}

async function waitForStream(running: RunningServer, expected: number): Promise<void> {
  const deadline = Date.now() + 12_000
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

async function collectCase(page: PageContext, running: RunningServer, llm: PlanLlm, plan: Plan, text: string, marker: string): Promise<Sample[]> {
  await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input'))`, 15_000)
  await waitForStream(running, 1)
  await page.evaluate(SAMPLER)
  llm.push(plan)
  await sendTurn(running, text)
  await page.waitFor(`document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes(${JSON.stringify(marker)}))`, 25_000)
  await page.waitFor(`Boolean(document.querySelector('.row-thinking [data-thinking-phase="settled"]')) || document.querySelector('.row-thinking') === null`, 6_000)
  await sleep(150)
  await page.evaluate(STOP_SAMPLER)
  return await page.evaluate<Sample[]>(`window.__thinkingSamples`)
}

async function assertHistoryBlock(page: PageContext, marker: string, expectedThink: string): Promise<void> {
  await page.evaluate(`location.reload()`)
  await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input')) && !document.getElementById('timeline').classList.contains('is-booting')`, 20_000)
  await page.waitFor(`Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes(${JSON.stringify(marker)}))`, 15_000)
  const facts = await page.evaluate<Record<string, any>>(`(() => {
    const rows = Array.from(document.querySelectorAll('#rows .row'))
    const row = rows.reverse().find((item) => item.textContent.includes(${JSON.stringify(marker)}))
    const text = row?.querySelector('.thinking-text')?.textContent ?? ''
    const live = row?.querySelector('.thinking-live') ?? null
    return { text, live: live !== null, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }
  })()`)
  assert.equal(facts.text, expectedThink)
  assert.equal(facts.live, false, "history thinking never rebuilds the live line")
  assert.equal(facts.overflow, 0)
}

async function runDesktopCase(devtools: Devtools, running: RunningServer, llm: PlanLlm, errorsFrom: number): Promise<void> {
  const think = "好的，我先看清题目要求。逐步分析每一个条件与约束，确认正文和思考采用相同的平滑揭示节奏。然后再给出最终结论与建议。"
  const plan: Plan = {
    reasoning: ["好的，我先看清题目要求。", "逐步分析每一个条件与约束，", "确认正文和思考采用相同的平滑揭示节奏。", "然后再给出最终结论与建议。"],
    content: ["结论：", "这是正文测试内容，", "用于与思考块进行对比。"],
    delayMs: 110,
  }
  const page = await openPage(devtools, running.url, DESKTOP, "light")
  const samples = await collectCase(page, running, llm, plan, "请详细思考后回答", "这是正文测试内容")
  assertSmoothThinking(samples)
  const facts = await page.evaluate<Record<string, any>>(FACTS("这是正文测试内容"))
  assert.equal(facts.thinkTrack, think)
  assert.equal(facts.thinkFull, think)
  assert.match(facts.prose, /这是正文测试内容/)
  assert.equal(facts.docOverflow, 0)
  assert.equal(await noOverflow(page), true)
  assert.deepEqual(consoleErrors(devtools.events, errorsFrom), [])
  await assertHistoryBlock(page, "这是正文测试内容", think)
  await page.close()
  await waitForStream(running, 0)
}

async function runMobileCase(devtools: Devtools, running: RunningServer, llm: PlanLlm, errorsFrom: number): Promise<void> {
  const think = "移动端的思考内容同样需要逐字显示而不是整块蹦出，确认在窄屏暗色下依然平滑且不溢出。"
  const plan: Plan = {
    reasoning: ["移动端的思考内容", "同样需要逐字显示", "而不是整块蹦出，", "确认在窄屏暗色下依然平滑且不溢出。"],
    content: ["移动端正文", "同样平滑显示，", "逐字揭示", "不回退，", "也不整块蹦出。"],
    delayMs: 110,
  }
  const page = await openPage(devtools, running.url, MOBILE, "dark")
  const samples = await collectCase(page, running, llm, plan, "移动端再答一次", "也不整块蹦出")
  assert.equal(samples.some((sample) => sample.think > 0), true)
  assertSmoothThinking(samples)
  const facts = await page.evaluate<Record<string, any>>(FACTS("也不整块蹦出"))
  assert.equal(facts.thinkTrack, think)
  assert.equal(facts.thinkFull, think)
  assert.equal(facts.docOverflow, 0)
  assert.equal(await noOverflow(page), true)
  assert.deepEqual(consoleErrors(devtools.events, errorsFrom), [])
  await page.close()
}

test("thinking text streams incrementally like prose on desktop light and mobile dark", async () => {
  const llm = await startPlanLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-think-stream-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-think-stream-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-think-stream-chrome-"))
  const running = await startServer({
    root,
    agent: "thin",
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
  const devtools: Devtools = await connect(await waitForSocket(port))
  try {
    const from = devtools.events.length
    await runDesktopCase(devtools, running, llm, from)
    await runMobileCase(devtools, running, llm, devtools.events.length)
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

async function runDuplicateReasoningCase(devtools: Devtools, running: RunningServer, llm: PlanLlm): Promise<void> {
  const think = "同一段合法思考，两个步骤各出现一次。"
  const page = await openPage(devtools, running.url, DESKTOP, "dark")
  await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input'))`, 15_000)
  await waitForStream(running, 1)
  llm.push({
    reasoning: [think],
    content: [],
    delayMs: 90,
    toolCalls: [{ id: "call_same_think", name: "search_context", args: { query: "x" } }],
  })
  llm.push({ reasoning: [think], content: ["最终回复"], delayMs: 90 })
  await sendTurn(running, "两步思考内容相同也要各留一块")
  await page.waitFor(
    `document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes("最终回复"))`,
    25_000,
  )
  await sleep(500)
  const read = `(() => ({
    count: document.querySelectorAll('.row-thinking .thinking-text, .row-agent .thinking-text').length,
    texts: Array.from(document.querySelectorAll('.thinking-text')).map((node) => node.textContent),
    toolCards: document.querySelectorAll('.row-tool .tool').length,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }))()`
  const live = await page.evaluate<Record<string, any>>(read)
  assert.equal(live.count, 2, "each step keeps exactly one thinking block while live")
  assert.deepEqual(live.texts, [think, think], "the two legitimate identical blocks are preserved")
  assert.equal(live.toolCards, 1)
  assert.equal(live.overflow, 0)
  await page.evaluate(`location.reload()`)
  await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input')) && !document.getElementById('timeline').classList.contains('is-booting')`, 20_000)
  await page.waitFor(`Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes("最终回复"))`, 15_000)
  const reloaded = await page.evaluate<Record<string, any>>(read)
  assert.equal(reloaded.count, 2, "reload renders the same two blocks")
  assert.deepEqual(reloaded.texts, [think, think])
  assert.equal(reloaded.toolCards, 1)
  assert.equal(reloaded.overflow, 0)
  assert.equal(await noOverflow(page), true)
  await page.close()
  await waitForStream(running, 0)
}

async function runLeftEdgeCase(devtools: Devtools, running: RunningServer, llm: PlanLlm, viewport: Viewport, scheme: "light" | "dark", errorsFrom: number): Promise<void> {
  const think = "build also update memory? Need to verify the latest thinking block fade and make the left edge blend naturally into the background."
  const reasoning = [think.slice(0, 28), think.slice(28, 58), think.slice(58, 90), think.slice(90)]
  const marker = "平滑淡出已经恢复"
  const plan: Plan = { reasoning, content: [marker], delayMs: 40, pauseAfterThinkingMs: 1_600 }
  const page = await openPage(devtools, running.url, viewport, scheme)
  await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input'))`, 15_000)
  await waitForStream(running, 1)
  llm.push(plan)
  await sendTurn(running, `请验证左缘淡出 ${viewport.mobile ? "移动" : "桌面"}`)
  const expected = think.replace(/\s+/g, " ").length
  await page.waitFor(`(() => {
    const block = document.querySelector('.row-thinking .thinking')
    if (!block || block.getAttribute('data-thinking-phase') !== 'thinking') return false
    const viewport = block.querySelector('.thinking-viewport')
    const track = block.querySelector('.thinking-track')
    if (!viewport || !track) return false
    const vr = viewport.getBoundingClientRect()
    const tr = track.getBoundingClientRect()
    return track.querySelectorAll('.tchar').length >= ${expected} && tr.width > vr.width + 32 && tr.left < vr.left - 32
  })()`, 20_000)
  await sleep(350)
  const probe = await page.evaluate<Record<string, any>>(`(() => {
    const block = document.querySelector('.row-thinking .thinking')
    const viewport = block.querySelector('.thinking-viewport')
    const track = block.querySelector('.thinking-track')
    const staticLine = block.querySelector('.thinking-static')
    const vr = viewport.getBoundingClientRect()
    const tr = track.getBoundingClientRect()
    const style = (node) => {
      const s = getComputedStyle(node)
      return { borderLeftWidth: s.borderLeftWidth, borderLeftStyle: s.borderLeftStyle, backgroundImage: s.backgroundImage, maskImage: s.maskImage, webkitMaskImage: s.webkitMaskImage }
    }
    const chars = Array.from(track.querySelectorAll('.tchar')).map((node) => {
      const rect = node.getBoundingClientRect()
      const s = getComputedStyle(node)
      return { left: rect.left - vr.left, right: rect.right - vr.left, opacity: Number(s.opacity), filter: s.filter }
    })
    const leading = chars.find((item) => item.right > 0.5)
    const mid = chars.find((item) => item.left >= 24)
    const later = chars.find((item) => item.left >= 64)
    return {
      phase: block.getAttribute('data-thinking-phase'),
      styles: { block: style(block), live: style(block.querySelector('.thinking-live')), viewport: style(viewport), track: style(track), staticLine: style(staticLine), fold: style(block.querySelector('.thinking-fold')) },
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      viewportWidth: vr.width,
      trackLeft: tr.left - vr.left,
      trackRight: tr.right - vr.right,
      leading,
      mid,
      later,
      chars: chars.length,
    }
  })()`)
  assert.equal(probe.phase, "thinking")
  assert.ok(probe.chars >= expected)
  assert.ok(probe.trackLeft < -32, `the live thought should scroll left, got ${probe.trackLeft}`)
  assert.ok(Math.abs(probe.trackRight + 20) <= 3, `the newest characters should keep the 20px tail, got ${probe.trackRight}`)
  for (const [name, style] of Object.entries(probe.styles as Record<string, Record<string, string>>)) {
    assert.equal(style.borderLeftWidth, "0px", `${name} has no left border`)
    assert.equal(style.borderLeftStyle, "none", `${name} has no left border style`)
    assert.equal(style.backgroundImage, "none", `${name} paints no background gradient`)
    assert.equal(style.maskImage, "none", `${name} paints no mask gradient`)
    assert.equal(style.webkitMaskImage, "none", `${name} paints no webkit mask gradient`)
  }
  assert.ok(probe.leading, "a leading character sits at the viewport edge")
  assert.ok(probe.leading.opacity < 0.08, `the left edge must fade to transparent, got opacity ${probe.leading.opacity}`)
  assert.match(probe.leading.filter, /^blur\(/)
  assert.ok(Number.parseFloat(probe.leading.filter.slice(5)) > 1, "the leading character keeps the blurred layer")
  assert.ok(probe.mid && probe.mid.opacity > probe.leading.opacity, "opacity rises away from the left edge")
  assert.ok(probe.later && probe.later.opacity > probe.leading.opacity + 0.15, "the line reaches a readable weight away from the edge")
  assert.equal(probe.overflow, 0)
  await page.waitFor(`document.getElementById('run-panel').hidden === true && document.body.textContent.includes(${JSON.stringify(marker)})`, 20_000)
  await page.waitFor(`Boolean(document.querySelector('.thinking[data-thinking-phase="settled"]')) || document.querySelector('.row-thinking') === null`, 10_000)
  assert.equal(await noOverflow(page), true)
  assert.deepEqual(consoleErrors(devtools.events, errorsFrom), [])
  await page.close()
  await waitForStream(running, 0)
}

async function runReducedMotionCase(devtools: Devtools, running: RunningServer, llm: PlanLlm, errorsFrom: number): Promise<void> {
  const think = "静态思考内容不使用逐字滚动动画。"
  const marker = "静态思考也完成"
  const plan: Plan = { reasoning: [think], content: [marker], delayMs: 80, pauseAfterThinkingMs: 800 }
  const page = await openPage(devtools, running.url, MOBILE, "dark")
  await devtools.send("Emulation.setEmulatedMedia", { media: "", features: [{ name: "prefers-reduced-motion", value: "reduce" }, { name: "prefers-color-scheme", value: "dark" }, { name: "hover", value: "none" }, { name: "pointer", value: "coarse" }] }, page.sessionId)
  await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input'))`, 15_000)
  await waitForStream(running, 1)
  llm.push(plan)
  await sendTurn(running, "请验证静态思考")
  await page.waitFor(`(() => {
    const block = document.querySelector('.row-thinking .thinking')
    const staticLine = block?.querySelector('.thinking-static')
    return block && block.getAttribute('data-thinking-phase') === 'thinking' && staticLine && staticLine.hidden === false && staticLine.textContent === ${JSON.stringify(think)}
  })()`, 15_000)
  const probe = await page.evaluate<Record<string, any>>(`(() => {
    const block = document.querySelector('.row-thinking .thinking')
    const staticLine = block.querySelector('.thinking-static')
    const track = block.querySelector('.thinking-track')
    const s = getComputedStyle(staticLine)
    return {
      phase: block.getAttribute('data-thinking-phase'),
      staticHidden: staticLine.hidden,
      staticText: staticLine.textContent,
      trackHidden: track.hidden,
      trackChars: track.querySelectorAll('.tchar').length,
      borderLeftWidth: s.borderLeftWidth,
      borderLeftStyle: s.borderLeftStyle,
      backgroundImage: s.backgroundImage,
      maskImage: s.maskImage,
      webkitMaskImage: s.webkitMaskImage,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`)
  assert.equal(probe.phase, "thinking")
  assert.equal(probe.staticHidden, false)
  assert.equal(probe.staticText, think)
  assert.equal(probe.trackHidden, true)
  assert.equal(probe.trackChars, 0)
  assert.equal(probe.borderLeftWidth, "0px")
  assert.equal(probe.borderLeftStyle, "none")
  assert.equal(probe.backgroundImage, "none")
  assert.equal(probe.maskImage, "none")
  assert.equal(probe.webkitMaskImage, "none")
  assert.equal(probe.overflow, 0)
  await page.waitFor(`document.getElementById('run-panel').hidden === true && document.body.textContent.includes(${JSON.stringify(marker)})`, 20_000)
  await page.waitFor(`Boolean(document.querySelector('.thinking[data-thinking-phase="settled"]')) || document.querySelector('.row-thinking') === null`, 10_000)
  assert.equal(await noOverflow(page), true)
  assert.deepEqual(consoleErrors(devtools.events, errorsFrom), [])
  await page.close()
  await waitForStream(running, 0)
}

test("the live thinking line fades from the left edge on desktop light and mobile dark with a static reduced-motion line", { timeout: 90_000 }, async () => {
  const llm = await startPlanLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-think-edge-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-think-edge-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-think-edge-chrome-"))
  const running = await startServer({
    root,
    agent: "fade",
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
  const devtools: Devtools = await connect(await waitForSocket(port))
  try {
    const from = devtools.events.length
    await runLeftEdgeCase(devtools, running, llm, DESKTOP, "light", from)
    await runLeftEdgeCase(devtools, running, llm, MOBILE, "dark", devtools.events.length)
    await runReducedMotionCase(devtools, running, llm, devtools.events.length)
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

test("two steps with identical reasoning keep one block per step live and after reload", { timeout: 60_000 }, async () => {
  const llm = await startPlanLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-think-dedupe-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-think-dedupe-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-think-dedupe-chrome-"))
  const running = await startServer({
    root,
    agent: "tools",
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
  const devtools: Devtools = await connect(await waitForSocket(port))
  try {
    const from = devtools.events.length
    await runDuplicateReasoningCase(devtools, running, llm)
    assert.deepEqual(consoleErrors(devtools.events, from), [])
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

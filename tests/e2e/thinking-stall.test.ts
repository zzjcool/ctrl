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

interface PlanStep {
  kind: "thinking" | "text"
  text: string
}

interface Plan {
  steps: PlanStep[]
  delayMs?: number
  stallAfter?: number
}

interface PlanLlm {
  url: string
  push(plan: Plan): void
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

function startPlanLlm(): Promise<PlanLlm> {
  const queue: Plan[] = []
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const live = new Set<ServerResponse>()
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
      live.add(response)
      response.on("close", () => live.delete(response))
      let index = 0
      const next = (): void => {
        if (response.destroyed || response.writableEnded) return
        if (plan.stallAfter !== undefined && index >= plan.stallAfter) return
        if (index >= plan.steps.length) {
          response.write(frame(id, {}, "stop"))
          response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 3, total_tokens: 4 } })}\n\n`)
          response.write("data: [DONE]\n\n")
          response.end()
          return
        }
        const step = plan.steps[index]
        index += 1
        if (step === undefined) return
        const delta: Record<string, unknown> = {}
        if (step.kind === "thinking") delta.reasoning_content = step.text
        else delta.content = step.text
        response.write(frame(id, delta))
        const timer = setTimeout(() => {
          timers.delete(timer)
          next()
        }, plan.delayMs ?? 5)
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
        requests: () => requests,
        active: () => live.size,
        close: async () => {
          for (const timer of timers) clearTimeout(timer)
          timers.clear()
          for (const response of live) response.destroy()
          live.clear()
          server.closeAllConnections()
          await new Promise<void>((done) => server.close(() => done()))
        },
      })
    })
  })
}

async function waitForStream(running: RunningServer, expected: number): Promise<void> {
  const deadline = Date.now() + 12_000
  while ((running.ctx.streams?.stats()?.active ?? 0) < expected) {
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

async function abortTurn(running: RunningServer): Promise<void> {
  const response = await fetch(`${running.url}/api/agent/abort`, { method: "POST" })
  assert.equal(response.status, 200, await response.text())
}

interface CaseOptions {
  timeouts: { first: number; idle: number }
  tag: string
}

async function withServer(
  options: CaseOptions,
  run: (running: RunningServer, llm: PlanLlm, devtools: Devtools, profile: string) => Promise<void>,
): Promise<void> {
  const llm = await startPlanLlm()
  const root = await mkdtemp(path.join(tmpdir(), `ctrl-${options.tag}-root-`))
  const workspace = await mkdtemp(path.join(tmpdir(), `ctrl-${options.tag}-work-`))
  const profile = await mkdtemp(path.join(tmpdir(), `ctrl-${options.tag}-chrome-`))
  const running = await startServer({
    root,
    agent: "stall",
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
      CTRL_LLM_FIRST_TOKEN_TIMEOUT_MS: String(options.timeouts.first),
      CTRL_LLM_STREAM_IDLE_TIMEOUT_MS: String(options.timeouts.idle),
    },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools = await connect(await waitForSocket(port))
  try {
    await run(running, llm, devtools, profile)
  } finally {
    devtools.close()
    await closeChrome(chrome)
    await llm.close()
    await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
}

function readPanelExpression(): string {
  return `(() => {
    const title = document.getElementById('status-title')
    const detail = document.getElementById('status-detail')
    const panel = document.getElementById('run-panel')
    const speed = document.getElementById('status-speed')
    const timer = document.getElementById('timer')
    const turnTimer = document.getElementById('turn-timer')
    const clock = document.getElementById('status-clock')
    const turnClock = document.getElementById('turn-clock')
    return {
      hidden: document.getElementById('run-panel').hidden,
      title: title ? title.textContent : '',
      detail: detail ? detail.textContent : '',
      detailHidden: detail ? detail.hidden : true,
      panelText: panel ? panel.textContent : '',
      statusSpeed: speed ? speed.textContent : '',
      timer: timer ? timer.textContent : '',
      turnTimer: turnTimer ? turnTimer.textContent : '',
      clockHidden: clock ? clock.hidden : true,
      turnClockHidden: turnClock ? turnClock.hidden : true,
      phases: Array.from(document.querySelectorAll('.row [data-thinking-phase]')).map((node) => node.getAttribute('data-thinking-phase')),
      errors: Array.from(document.querySelectorAll('.row-error')).map((node) => node.textContent || ''),
      body: document.body.textContent || '',
    }
  })()`
}

interface PanelFacts {
  hidden: boolean
  title: string
  detail: string
  detailHidden: boolean
  panelText: string
  statusSpeed: string
  timer: string
  turnTimer: string
  clockHidden: boolean
  turnClockHidden: boolean
  phases: string[]
  errors: string[]
  body: string
}

async function readPanel(page: PageContext): Promise<PanelFacts> {
  return await page.evaluate<PanelFacts>(readPanelExpression())
}

test("a stalled thinking stream is aborted and retried into a complete answer", { timeout: 60_000 }, async () => {
  await withServer({ timeouts: { first: 3_000, idle: 350 }, tag: "stall-retry" }, async (running, llm, devtools) => {
    const errorsFrom = devtools.events.length
    const page = await openPage(devtools, running.url, DESKTOP, "light")
    try {
      await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input'))`, 15_000)
      await waitForStream(running, 1)
      llm.push({ steps: [{ kind: "thinking", text: "第一次卡住的思考" }], stallAfter: 1 })
      llm.push({ steps: [{ kind: "thinking", text: "重试后继续思考" }, { kind: "text", text: "恢复标记完成" }], delayMs: 10 })
      await sendTurn(running, "验证流卡住后重试恢复")
      await page.waitFor(
        `document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes('恢复标记完成'))`,
        20_000,
      )
      await page.waitFor(`document.querySelector('.row [data-thinking-phase="settled"]') !== null`, 6_000)
      assert.equal(llm.requests(), 2, "the first stalled request is aborted and the retry reaches the model")
      const facts = await readPanel(page)
      assert.equal(facts.hidden, true)
      assert.equal(facts.clockHidden, true)
      assert.equal(facts.turnClockHidden, true)
      assert.equal(facts.timer, "")
      assert.equal(facts.panelText.trim(), "")
      assert.match(facts.statusSpeed, /tok\/s$/)
      assert.equal(facts.errors.length, 0, "a recovered retry does not leave an error row")
      assert.equal(facts.phases.includes("thinking"), false, "no live thinking block survives the settled turn")
      assert.match(facts.body, /重试后继续思考/)
      assert.equal(await noOverflow(page), true)
      assert.deepEqual(consoleErrors(devtools.events, errorsFrom), [])
    } finally {
      await page.close()
    }
  })
})

test("a stream that never recovers fails the turn within the bounded attempts and clears thinking", { timeout: 60_000 }, async () => {
  await withServer({ timeouts: { first: 2_000, idle: 220 }, tag: "stall-fail" }, async (running, llm, devtools) => {
    const errorsFrom = devtools.events.length
    const page = await openPage(devtools, running.url, DESKTOP, "light")
    try {
      await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input'))`, 15_000)
      await waitForStream(running, 1)
      for (let index = 0; index < 3; index += 1) {
        llm.push({ steps: [{ kind: "thinking", text: "每次都卡住的思考" }], stallAfter: 1 })
      }
      await sendTurn(running, "验证持续卡住会报错结束")
      await page.waitFor(`document.getElementById('run-panel').hidden === true`, 20_000)
      await page.waitFor(`document.querySelector('.row-error') !== null`, 8_000)
      await page.waitFor(
        `document.querySelector('.row [data-thinking-phase="settled"]') !== null || document.querySelector('.row-thinking') === null`,
        6_000,
      )
      assert.equal(llm.requests(), 3, "the retry ladder is bounded at three attempts")
      const facts = await readPanel(page)
      assert.equal(facts.hidden, true)
      assert.equal(facts.clockHidden, true)
      assert.equal(facts.timer, "")
      assert.equal(facts.panelText.trim(), "")
      assert.match(facts.statusSpeed, /tok\/s$/)
      assert.equal(facts.phases.includes("thinking"), false)
      assert.ok(facts.errors.some((text) => /LLM request failed|stalled|failed/i.test(text)), `error row should explain the failed turn: ${facts.errors.join(" | ")}`)
      const response = await fetch(`${running.url}/api/v1/agent/events?since=0&view=conversation`)
      const data = (await response.json()) as { turn?: { running?: boolean }; events?: Array<{ type?: string; data?: { message?: string } }> }
      assert.equal(data.turn?.running, false)
      assert.ok(
        (data.events ?? []).some((event) => event.type === "error" && typeof event.data?.message === "string" && /LLM request failed|stalled/.test(event.data.message)),
        "the failure is persisted in the event log",
      )
      assert.equal(await noOverflow(page), true)
      assert.deepEqual(consoleErrors(devtools.events, errorsFrom), [])
    } finally {
      await page.close()
    }
  })
})

test("the stop button aborts a hanging model stream and clears the live panel", { timeout: 60_000 }, async () => {
  await withServer({ timeouts: { first: 600_000, idle: 600_000 }, tag: "stall-stop" }, async (running, llm, devtools) => {
    const page = await openPage(devtools, running.url, DESKTOP, "light")
    try {
      await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input'))`, 15_000)
      await waitForStream(running, 1)
      llm.push({ steps: [{ kind: "thinking", text: "停止前一直在思考" }], stallAfter: 1 })
      await sendTurn(running, "验证停止能中止挂起流")
      await page.waitFor(`document.getElementById('status-title').textContent === '思考中'`, 10_000)
      await page.waitFor(`document.querySelector('.row-thinking') !== null`, 8_000)
      await page.evaluate(`document.getElementById('stop-button').click()`)
      await page.waitFor(`document.getElementById('run-panel').hidden === true`, 8_000)
      await page.waitFor(
        `document.querySelector('.row [data-thinking-phase="settled"]') !== null || document.querySelector('.row-thinking') === null`,
        6_000,
      )
      const facts = await readPanel(page)
      assert.equal(facts.hidden, true)
      assert.equal(facts.clockHidden, true)
      assert.equal(facts.timer, "")
      assert.equal(facts.panelText.trim(), "")
      assert.match(facts.statusSpeed, /tok\/s$/)
      assert.equal(facts.detailHidden, true)
      assert.equal(facts.phases.includes("thinking"), false)
      assert.match(facts.errors.join(" "), /turn aborted by the user/)
      assert.equal(llm.requests(), 1, "stop does not trigger another model attempt")
      const deadline = Date.now() + 5_000
      while (llm.active() > 0 && Date.now() < deadline) await sleep(50)
      assert.equal(llm.active(), 0, "the hanging upstream response is closed")
      const events = (await (await fetch(`${running.url}/api/v1/agent/events?since=0&view=conversation`)).json()) as {
        turn?: { running?: boolean }
      }
      assert.equal(events.turn?.running, false)
    } finally {
      await page.close()
    }
  })
})

test("a silent stream shows stale output on 390/1280 light and dark and connection loss clears clocks", { timeout: 90_000 }, async () => {
  await withServer({ timeouts: { first: 600_000, idle: 600_000 }, tag: "stall-stale" }, async (running, llm, devtools) => {
    const opened: Array<{ page: PageContext; viewport: Viewport; scheme: "light" | "dark" }> = []
    const cases: Array<{ viewport: Viewport; scheme: "light" | "dark" }> = [
      { viewport: DESKTOP, scheme: "light" },
      { viewport: DESKTOP, scheme: "dark" },
      { viewport: MOBILE, scheme: "light" },
      { viewport: MOBILE, scheme: "dark" },
    ]
    try {
      const first = await openPage(devtools, running.url, DESKTOP, "light")
      opened.push({ page: first, viewport: DESKTOP, scheme: "light" })
      await first.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input'))`, 15_000)
      await waitForStream(running, 1)
      llm.push({ steps: [{ kind: "thinking", text: "一直停在这里没有新输出" }], stallAfter: 1 })
      await sendTurn(running, "验证无输出停滞在四个视口下的显示")
      await first.waitFor(`document.getElementById('status-title').textContent === '思考中'`, 10_000)

      const gate = await installNetworkGate(devtools, first)
      gate.block(true)
      dropEventStreams(running)
      await first.waitFor(`document.getElementById('status-title').textContent === '连接中断'`, 10_000)
      const lost = await readPanel(first)
      assert.equal(lost.title, "连接中断")
      assert.equal(lost.detail, "重连中")
      assert.equal(lost.clockHidden, true)
      assert.equal(lost.turnClockHidden, true)
      assert.equal(lost.timer, "")
      assert.equal(lost.turnTimer, "")
      assert.equal(/tok\/s|≈/.test(lost.panelText), false, "the lost run panel carries no tok/s reading")
      assert.match(lost.statusSpeed, /tok\/s$/)
      assert.equal(lost.phases.includes("thinking"), false)
      await gate.unblock()
      await first.waitFor(`document.getElementById('status-title').textContent !== '连接中断'`, 5_000)
      const recovered = await readPanel(first)
      assert.equal(recovered.clockHidden, false)
      assert.notEqual(recovered.timer, "")
      await first.waitFor(`document.querySelector('.row-thinking') !== null`, 6_000)
      const cleanFrom = devtools.events.length

      for (const entry of cases.slice(1)) {
        const page = await openPage(devtools, running.url, entry.viewport, entry.scheme)
        opened.push({ page, viewport: entry.viewport, scheme: entry.scheme })
      }
      await Promise.all(
        opened.map(async (entry) => {
          await entry.page.waitFor(
            `document.getElementById('status-title').textContent === '响应慢' && /^第1步 · \\d+秒无输出$/.test(document.getElementById('status-detail').textContent || '')`,
            24_000,
          )
          await entry.page.waitFor(
            `document.querySelector('.row-thinking [data-thinking-phase="settled"]') !== null`,
            6_000,
          )
          const facts = await readPanel(entry.page)
          assert.equal(facts.title, "响应慢")
          assert.match(facts.detail, /^第1步 · \d+秒无输出$/)
          assert.equal(/tok\/s|≈/.test(facts.panelText), false, "the stale run panel carries no tok/s reading")
          assert.match(facts.panelText, /响应慢/)
          assert.match(facts.statusSpeed, /tok\/s$/, "the status bar keeps the unified tok/s reading")
          assert.equal(facts.clockHidden, false, "the elapsed clock is still true wall time")
          assert.equal(facts.phases.includes("thinking"), false, "the live thinking animation stops while output is stale")
          assert.equal(await noOverflow(entry.page), true)
          const shot = await entry.page.screenshot()
          assert.ok(shot.length > 1000, "screenshot renders for viewport case")
        }),
      )
      assert.equal(opened.length, 4)
      assert.deepEqual(consoleErrors(devtools.events, cleanFrom), [])
    } finally {
      await abortTurn(running).catch(() => {})
      await Promise.all(opened.map(async (entry) => await entry.page.close().catch(() => {})))
    }
  })
})

function dropEventStreams(running: RunningServer): void {
  const hub = running.ctx.streams as unknown as { connections?: Set<{ response?: { ended?: boolean; end?: () => void } }> }
  for (const connection of hub.connections ?? []) {
    if (connection.response?.ended === true) continue
    connection.response?.end?.()
  }
}

async function installNetworkGate(devtools: Devtools, page: PageContext): Promise<{ block: (value: boolean) => void; unblock: () => Promise<void> }> {
  let blocked = false
  const session = page.sessionId
  devtools.on("Fetch.requestPaused", (params) => {
    const requestId = String(params.requestId ?? "")
    if (requestId === "") return
    if (blocked) {
      void devtools.send("Fetch.failRequest", { requestId, errorReason: "ConnectionFailed" }, session).catch(() => {})
      return
    }
    void devtools.send("Fetch.continueRequest", { requestId }, session).catch(() => {})
  })
  await devtools.send("Fetch.enable", { patterns: [{ urlPattern: "*/api/v1/agent/events*" }, { urlPattern: "*/api/v1/stream*" }] }, session)
  return {
    block: (value: boolean) => { blocked = value },
    unblock: async () => {
      blocked = false
      await devtools.send("Fetch.disable", {}, session)
    },
  }
}

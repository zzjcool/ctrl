import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { openSession } from "../../src/engine/durable.ts"
import { makeAssistantMessage, makeUserMessage } from "../../src/engine/log.ts"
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
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const END = "VANISH-END-MARKER"
const FINAL_TEXT = [
  "## 复现消息块消失\n\n",
  "已读取这张 TAPD 单（只读，未改 TAPD）。单内写的内容如下：\n\n",
  "**基本信息**\n",
  "- 单号：`1020421762167874916`\n",
  "- 标题：【MQTT】【AI发现】【TD迁移网关/会话恢复】HiveMQ 客户端会话恢复重连后消息转发断裂\n",
  "- 状态 `new`、严重程度 `serious`、优先级 `high`\n\n",
  "**Bug 是什么**\n",
  "TD 迁移网关在 MQTT v5 同 ClientId、Clean Start=false 的重连场景下，CONNACK 返回 session_present=true 后不再转发离线补投消息；",
  "离线 QoS1 消息被网关消费并 PUBACK，但静默丢弃且永久丢失 0/N。实时消息在重连后 0/1，只有显式重新 SUBSCRIBE 才恢复实时转发，离线消息仍然丢失。\n\n",
  "**排查建议**\n",
 "- 检查网关路由绑定的旧 downstream channel 是否在会话恢复后未刷新\n",
 "- 核对 PUBACK 后的转发表与订阅关系\n\n",
  "- 附带发现：v5 会话约 50% 缺少代理日志\n\n",
  "**结论**\n",
  "以上现象与单内记录一致，评论/附件无，流转记录 2 条。\n\n",
  END,
]

interface PlanLlm {
  url: string
  push(content: string[], delayMs: number): void
  close(): Promise<void>
}

function frame(id: number, delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({ id: `chatcmpl-vanish-${id}`, object: "chat.completion.chunk", created: 1_700_000_000, model: "fake-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
}

function startPlanLlm(): Promise<PlanLlm> {
  const queue: Array<{ content: string[]; delayMs: number }> = []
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
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      response.flushHeaders?.()
      let index = 0
      const next = (): void => {
        if (response.destroyed || response.writableEnded) return
        if (index >= plan.content.length) {
          response.write(frame(requests, {}, "stop"))
          response.write("data: [DONE]\n\n")
          response.end()
          return
        }
        const text = plan.content[index]!
        const delta = index === 0 ? { role: "assistant", content: text } : { content: text }
        response.write(frame(requests, delta))
        index += 1
        const timer = setTimeout(() => {
          timers.delete(timer)
          next()
        }, plan.delayMs)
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
        push: (content, delayMs) => queue.push({ content, delayMs }),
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

interface Fixture {
  running: RunningServer
  llm: PlanLlm
  scratch: string[]
  close: () => Promise<void>
}

async function tempDir(scratch: string[], prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

async function startFixture(): Promise<Fixture> {
  const scratch: string[] = []
  const root = await tempDir(scratch, "ctrl-vanish-root-")
  const workspace = await tempDir(scratch, "ctrl-vanish-work-")
  const llm = await startPlanLlm()
  const running = await startServer({
    root,
    workspace,
    port: 0,
    host: "127.0.0.1",
    agent: "vanish",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model" },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  const session = openSession("main", { home: running.ctx.agentHome })
  for (let index = 1; index <= 24; index += 1) {
    session.append(makeUserMessage(`历史问题 ${index}`, undefined, "history"))
    session.append(makeAssistantMessage({ text: `历史回答 ${index}：${"时间线锚点内容 ".repeat(5)}` }))
  }
  return {
    running,
    llm,
    scratch,
    close: async () => {
      await llm.close()
      await running.close()
      for (const dir of scratch.splice(0)) await rmTree(dir)
    },
  }
}

async function bootBrowser(scratch: string[]): Promise<{ devtools: Devtools; close: () => Promise<void> }> {
  const profile = await tempDir(scratch, "ctrl-vanish-profile-")
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools = await connect(await waitForSocket(port))
  return {
    devtools,
    close: async () => {
      devtools.close()
      await closeChrome(chrome)
    },
  }
}

const ARM_HOLD = `(() => {
  const orig = window.fetch.bind(window)
  if (!window.__vanishFetchInstalled) {
    window.__vanishFetchInstalled = true
    window.__holdNextEvents = false
    window.__releaseHeld = null
    window.__heldText = ""
    window.fetch = async (...args) => {
      const input = args[0]
      const url = typeof input === "string" ? input : input && typeof input.url === "string" ? input.url : String(input)
      if (window.__holdNextEvents && url.includes('/events?')) {
        window.__holdNextEvents = false
        const res = await orig(...args)
        const text = await res.clone().text()
        window.__heldText = text
        return await new Promise((resolve) => {
          window.__releaseHeld = () => {
            window.__releaseHeld = null
            resolve(new Response(text, { status: res.status, headers: res.headers }))
          }
        })
      }
      return orig(...args)
    }
  }
  window.__holdNextEvents = true
  window.__heldText = ""
  return true
})()`

const LOAD_POLL = `(async () => {
  const url = performance.getEntriesByType('resource').map((entry) => entry.name).find((name) => /\\/polling\\.js/.test(name))
  if (!url) throw new Error('polling module missing')
  const mod = await import(url)
  window.__vanishPollOnce = mod.pollOnce
  return typeof mod.pollOnce
})()`

const PROBE = `(() => {
  const marker = ${JSON.stringify(END)}
  const rowState = () => {
    const rows = Array.from(document.querySelectorAll('#rows .row'))
    const hits = rows.filter((row) => (row.textContent || '').includes(marker))
    let visible = false
    let partial = false
    let durable = false
    let state = 'none'
    for (const row of hits) {
      const isPartial = row.classList.contains('row-partial')
      if (isPartial) partial = true
      else durable = true
      const rect = row.getBoundingClientRect()
      const style = getComputedStyle(row)
      const shown = row.isConnected && rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0.05
      if (shown) {
        visible = true
        state = isPartial ? 'partial' : 'durable'
      }
    }
    return { present: hits.length > 0, visible, partial, durable, state, hits: hits.length }
  }
  const timeline = () => document.getElementById('timeline')
  const probe = { active: false, frames: [], markAt: null, markIndex: 0 }
  const tick = (now) => {
    if (!probe.active) return
    const box = timeline()
    const state = rowState()
    probe.frames.push({
      t: now,
      present: state.present,
      visible: state.visible,
      partial: state.partial,
      durable: state.durable,
      state: state.state,
      hits: state.hits,
      scrollTop: box ? box.scrollTop : 0,
      scrollHeight: box ? box.scrollHeight : 0,
      clientHeight: box ? box.clientHeight : 0,
      gap: box ? box.scrollHeight - box.clientHeight - box.scrollTop : 0,
    })
    requestAnimationFrame(tick)
  }
  window.__vanishProbe = {
    start() {
      probe.active = true
      probe.frames = []
      probe.markAt = null
      probe.markIndex = 0
      requestAnimationFrame(tick)
      return true
    },
    mark() {
      probe.markAt = performance.now()
      probe.markIndex = probe.frames.length
      return probe.markIndex
    },
    peek() {
      return { frames: probe.frames.slice(probe.markIndex), markAt: probe.markAt, markIndex: probe.markIndex }
    },
    stop() {
      probe.active = false
      return { frames: probe.frames, markAt: probe.markAt, markIndex: probe.markIndex }
    },
  }
  return true
})()`

async function waitForStream(page: PageContext, fixture: Fixture): Promise<void> {
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= 40 && document.body.dataset.conn === 'live'`, 25_000)
  const streamDeadline = Date.now() + 12_000
  while ((fixture.running.ctx.streams?.stats()?.active ?? 0) < 1) {
    if (Date.now() > streamDeadline) throw new Error("page never opened the SSE stream")
    await sleep(50)
  }
  await sleep(250)
}

function textChunks(): string[] {
  const chunks: string[] = []
  for (const part of FINAL_TEXT) {
    for (let offset = 0; offset < part.length; offset += 26) chunks.push(part.slice(offset, offset + 26))
  }
  return chunks
}

async function captureStalePoll(page: PageContext, fixture: Fixture): Promise<void> {
  await page.evaluate(LOAD_POLL)
  await page.evaluate(PROBE)
  fixture.llm.push(textChunks(), 70)
  const response = await fetch(`${fixture.running.url}/api/agent/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "复现流式消息块中途消失" }) })
  assert.equal(response.status, 202)
  await page.waitFor(`(() => { const partial = document.querySelector('.row-partial'); return Boolean(partial && (partial.textContent || '').length > 40 && !document.getElementById('run-panel').hidden) })()`, 15_000)
  await page.evaluate(ARM_HOLD)
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (await page.evaluate<boolean>(`Boolean(window.__releaseHeld)`)) break
    await page.evaluate(`void window.__vanishPollOnce()`)
    await sleep(30)
  }
  await page.waitFor(`Boolean(window.__releaseHeld)`, 8_000)
  const stale = await page.evaluate<string>(`window.__heldText`)
  const staleJson = JSON.parse(stale) as { events?: Array<{ type?: string; data?: { text?: string } }>; turn?: { running?: boolean; rev?: number } }
  assert.equal(Boolean(staleJson.events && staleJson.events.some((event) => event.type === "assistant_message" && String(event.data?.text || "").includes(END))), false, "captured stale poll is served before the final durable message exists")
  assert.equal(staleJson.turn?.running, true, "captured stale poll still sees the running turn")
  await page.waitFor(`(() => {
    const partial = document.querySelector('.row-partial')
    const durable = Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => (row.textContent || '').includes(${JSON.stringify(END)}))
    return document.getElementById('run-panel').hidden === true && Boolean(partial) && (partial.textContent || '').includes(${JSON.stringify(END)}) && !durable
  })()`, 20_000)
}

async function measureRecovery(page: PageContext, label: string): Promise<{ probe: { frames: Array<Record<string, unknown>>; markIndex: number }; final: Record<string, unknown> }> {
  const shots = process.env.STREAM_VANISH_SHOTS_DIR || ""
  await page.evaluate(`window.__vanishProbe.start()`)
  await sleep(120)
  if (shots !== "") await page.screenshot(path.join(shots, `${label}-01-held-partial.png`))
  await page.evaluate(`window.__vanishProbe.mark()`)
  await page.evaluate(`window.__releaseHeld()`)
  await sleep(420)
  if (shots !== "") await page.screenshot(path.join(shots, `${label}-02-after-stale-poll.png`))
  const vanished = await page.evaluate<{ frames: Array<Record<string, unknown>> }>(`window.__vanishProbe.peek()`)
  const missingBefore = vanished.frames.filter((entry) => entry.present !== true)
  if (missingBefore.length > 0) await page.evaluate(`void window.__vanishPollOnce()`)
  await page.waitFor(`(() => {
    const partial = document.querySelector('.row-partial')
    const durable = Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).find((row) => (row.textContent || '').includes(${JSON.stringify(END)}))
    return !partial && Boolean(durable)
  })()`, missingBefore.length > 0 ? 20_000 : 3_000)
  await sleep(250)
  if (shots !== "") await page.screenshot(path.join(shots, `${label}-03-durable-restored.png`))
  const probe = await page.evaluate<{ frames: Array<Record<string, unknown>>; markIndex: number }>(`window.__vanishProbe.stop()`)
  const final = await page.evaluate<Record<string, unknown>>(`(() => {
    const rows = Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).filter((row) => (row.textContent || '').includes(${JSON.stringify(END)}))
    const row = rows[0] || null
    return {
      durableRows: rows.length,
      hasTime: Boolean(row && row.querySelector('.row-time')),
      partial: document.querySelectorAll('.row-partial').length,
      textLen: row ? (row.textContent || '').length : 0,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`)
  return { probe, final }
}

function assertRecovery(probe: { frames: Array<Record<string, unknown>>; markIndex: number }, final: Record<string, unknown>): void {
  const before = probe.frames.slice(0, probe.markIndex)
  const frames = probe.frames.slice(probe.markIndex)
  const missing = frames.filter((entry) => entry.present !== true)
  const hidden = frames.filter((entry) => entry.visible !== true)
  const partialFrames = before.filter((entry) => entry.state === "partial").length + frames.filter((entry) => entry.state === "partial").length
  const durableFrames = frames.filter((entry) => entry.state === "durable").length
  const baselineHeight = before.reduce((max, entry) => Math.max(max, Number(entry.scrollHeight)), 0)
  const lowestAfter = frames.reduce((min, entry) => Math.min(min, Number(entry.scrollHeight)), Number.POSITIVE_INFINITY)
  const maxDrop = baselineHeight > 0 && Number.isFinite(lowestAfter) ? Math.max(0, baselineHeight - lowestAfter) : 0
  assert.equal(before.filter((entry) => entry.present !== true || entry.visible !== true).length, 0, "held partial stayed visible before the stale poll resolved")
  assert.ok(frames.length >= 8, `sampled ${frames.length} frames around stale poll release`)
  assert.equal(missing.length, 0, `message vanished in ${missing.length}/${frames.length} sampled frames (scrollHeight drop ${maxDrop}px, states ${JSON.stringify(missing.slice(0, 3))})`)
  assert.equal(hidden.length, 0, `message was present but hidden in ${hidden.length}/${frames.length} frames`)
  assert.ok(partialFrames >= 1, `held partial was observed before the durable row (${partialFrames} frames)`)
  assert.ok(durableFrames >= 1, `durable row was observed after replacement (${durableFrames} frames)`)
  assert.ok(maxDrop <= 80, `timeline scrollHeight collapsed by ${maxDrop}px while waiting for the durable message`)
  assert.equal(final.durableRows, 1, "exactly one durable final row exists")
  assert.equal(final.hasTime, true, "durable final row carries its time footer")
  assert.equal(final.partial, 0, "partial row is cleaned up after the durable row lands")
  assert.ok(Number(final.textLen) > 400, `durable final row keeps full text (${final.textLen})`)
  assert.equal(final.overflow, 0)
}

async function runCase(devtools: Devtools, fixture: Fixture, viewport: Viewport, scheme: "light" | "dark", label: string): Promise<void> {
  const page: PageContext = await openPage(devtools, fixture.running.url, viewport, scheme)
  try {
    await waitForStream(page, fixture)
    await captureStalePoll(page, fixture)
    const measured = await measureRecovery(page, label)
    assertRecovery(measured.probe, measured.final)
    assert.equal(await noOverflow(page), true)
  } finally {
    await page.close()
  }
}

const CASES: Array<{ name: string; viewport: Viewport; scheme: "light" | "dark"; label: string }> = [
  { name: "mobile light", viewport: MOBILE, scheme: "light", label: "mobile-light" },
  { name: "mobile dark", viewport: MOBILE, scheme: "dark", label: "mobile-dark" },
  { name: "desktop light", viewport: DESKTOP, scheme: "light", label: "desktop-light" },
  { name: "desktop dark", viewport: DESKTOP, scheme: "dark", label: "desktop-dark" },
]

for (const entry of CASES) {
  test(`${entry.name} stale poll keeps the held partial until the durable message lands`, { timeout: 120_000 }, async () => {
    const fixture = await startFixture()
    const browser = await bootBrowser(fixture.scratch)
    try {
      const from = browser.devtools.events.length
      await runCase(browser.devtools, fixture, entry.viewport, entry.scheme, entry.label)
      assert.deepEqual(consoleErrors(browser.devtools.events, from), [], "no console errors during stale poll recovery")
    } finally {
      await browser.close()
      await fixture.close()
    }
  })
}

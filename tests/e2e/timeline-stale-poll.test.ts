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
import { closeChrome, connect, freePort, openPage, sleep, spawnChrome, waitForSocket, type Devtools } from "../support/cdp-page.ts"

interface Plan { reasoning: string[]; content: string[]; delayMs: number; toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }> }
function frame(id: number, delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({ id: `chatcmpl-${id}`, object: "chat.completion.chunk", created: 1, model: "fake-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
}
function writePlan(response: ServerResponse, plan: Plan, id: number, timers: Set<ReturnType<typeof setTimeout>>): void {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  const steps: Array<{ kind: "thinking" | "text" | "tool"; text: string; calls?: Array<Record<string, unknown>> }> = [
    ...plan.reasoning.map((text) => ({ kind: "thinking" as const, text })),
    ...plan.content.map((text) => ({ kind: "text" as const, text })),
  ]
  if (plan.toolCalls?.length) steps.push({ kind: "tool", text: "", calls: plan.toolCalls.map((call, i) => ({ index: i, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } })) })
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
    const step = steps[index]!
    const delta = index === 0 ? { role: "assistant" } : {}
    if (step.kind === "thinking") Object.assign(delta, { reasoning_content: step.text })
    else if (step.kind === "text") Object.assign(delta, { content: step.text })
    else Object.assign(delta, { tool_calls: step.calls })
    response.write(frame(id, delta))
    index += 1
    const timer = setTimeout(() => { timers.delete(timer); next() }, plan.delayMs)
    timers.add(timer)
  }
  next()
}
function startPlanLlm(): Promise<{ url: string; push(p: Plan): void; close(): Promise<void> }> {
  const queue: Plan[] = []
  const timers = new Set<ReturnType<typeof setTimeout>>()
  let requests = 0
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return }
    request.resume()
    request.on("end", () => {
      requests += 1
      const plan = queue.shift()
      if (!plan) { response.writeHead(500); response.end("{}"); return }
      writePlan(response, plan, requests, timers)
    })
  })
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    resolve({
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      push: (p) => queue.push(p),
      close: async () => { for (const t of timers) clearTimeout(t); timers.clear(); server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())) },
    })
  }))
}

const SNAPSHOT = `(() => {
      const rows = Array.from(document.querySelectorAll('#rows > .row'))
      return {
        rows: rows.map((row) => ({ cls: row.className, type: row.dataset.type || '', seq: row.dataset.seq || '', text: (row.textContent || '').replace(/\\s+/g, ' ').trim() })),
        thinkingRows: document.querySelectorAll('.row-thinking').length,
        thinkingTexts: Array.from(document.querySelectorAll('.thinking-text')).map((n) => n.textContent),
        partial: document.querySelectorAll('.row-partial').length,
      }
    })()`
test("a stale poll snapshot cannot rewind live thinking or reorder the final answer", { timeout: 90_000 }, async () => {
  const llm = await startPlanLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-stale-poll-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-stale-poll-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-stale-poll-chrome-"))
  const running = await startServer({ root, agent: "tools", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false }, env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model" } })
  seedFakePiAuth(running.ctx.root, llm.url)
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools: Devtools = await connect(await waitForSocket(port))
  try {
    const page = await openPage(devtools, running.url, { width: 390, height: 844, mobile: true }, "light")
    await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input'))`, 15_000)
    const deadline = Date.now() + 12_000
    while ((running.ctx.streams?.stats()?.active ?? 0) < 1) { if (Date.now() > deadline) throw new Error("no SSE"); await sleep(50) }
    await page.evaluate(`(() => {
      const orig = window.fetch.bind(window)
      window.__holdEvents = false
      window.__releaseHeld = null
      window.fetch = async (...args) => {
        const url = String(args[0])
        const res = await orig(...args)
        if (url.includes('/events?') && window.__holdEvents) {
          window.__holdEvents = false
          const text = await res.clone().text()
          window.__heldText = text
          return await new Promise((resolve) => {
            window.__releaseHeld = () => { window.__releaseHeld = null; resolve(new Response(text, { status: res.status, headers: res.headers })) }
          })
        }
        return res
      }
      return true
    })()`)
    llm.push({ reasoning: ["第一段", "思考", "内容"], content: [], delayMs: 200, toolCalls: [{ id: "call_1", name: "search_context", args: { query: "hello" } }] })
    llm.push({ reasoning: ["第二段", "思考", "内容", "继续", "更多"], content: [], delayMs: 260, toolCalls: [{ id: "call_2", name: "recall", args: { mode: "ls" } }] })
    const finalText = "已 preview Redis 加固报告：`.previews/mqtt-redis-hardening.html`（37,111 B）。\n\n**结果**：Redis 同源饿死已修。"
    const chunks: string[] = []
    for (let i = 0; i < finalText.length; i += 12) chunks.push(finalText.slice(i, i + 12))
    llm.push({ reasoning: [], content: chunks, delayMs: 30 })
    const response = await fetch(`${running.url}/api/agent/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "stale poll snapshot" }) })
    assert.equal(response.status, 202)
    await page.waitFor(`Array.from(document.querySelectorAll('.thinking-text')).some((n) => n.textContent.includes('第一段思考'))`, 15_000)
    await page.evaluate(`(() => {
      window.__holdEvents = true
      const url = performance.getEntriesByType('resource').map((e) => e.name).find((name) => /\\/polling\\.js/.test(name))
      void import(url).then((m) => m.pollOnce())
      return true
    })()`)
    await page.waitFor(`Boolean(window.__releaseHeld)`, 10_000)
    await page.waitFor(`Array.from(document.querySelectorAll('.thinking-text')).some((n) => n.textContent.includes('第二段思考'))`, 15_000)
    await sleep(100)
    await page.evaluate(`(() => { window.__releaseHeld(); return true })()`)
    await page.waitFor(`document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes('Redis 同源饿死已修'))`, 30_000)
    await sleep(600)
    const live = await page.evaluate<any>(SNAPSHOT)
    assert.equal(live.thinkingRows, 0, "stale snapshot leaves no abandoned live thinking row")
    assert.equal(live.partial, 0)
    assert.deepEqual(live.thinkingTexts, ["第一段思考内容", "第二段思考内容继续更多"])
    assert.equal(live.rows[live.rows.length - 1].seq, "9")
    assert.ok(live.rows[live.rows.length - 1].text.includes("Redis 同源饿死已修"))
    await page.evaluate(`location.reload()`)
    await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input')) && !document.getElementById('timeline').classList.contains('is-booting')`, 20_000)
    await page.waitFor(`Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes('Redis 同源饿死已修'))`, 15_000)
    await sleep(400)
    const reload = await page.evaluate<any>(SNAPSHOT)
    assert.deepEqual(live, reload, "live after stale poll matches the persisted reload")
    await page.close()
  } finally {
    devtools.close(); await closeChrome(chrome); await llm.close(); await running.close(); await rmTree(root); await rmTree(workspace); await rmTree(profile)
  }
})

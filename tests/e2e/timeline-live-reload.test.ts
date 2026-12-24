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
import { closeChrome, connect, consoleErrors, freePort, noOverflow, openPage, sleep, spawnChrome, waitForSocket, type Devtools, type Viewport } from "../support/cdp-page.ts"

const MOBILE: Viewport = { width: 390, height: 844, mobile: true }

interface Plan {
  reasoning: string[]
  content: string[]
  delayMs: number
  toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>
}

interface PlanLlm {
  url: string
  push(plan: Plan): void
  close(): Promise<void>
}

function frame(id: number, delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({ id: `chatcmpl-${id}`, object: "chat.completion.chunk", created: 1_700_000_000, model: "fake-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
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

function startPlanLlm(): Promise<PlanLlm> {
  const queue: Plan[] = []
  const timers = new Set<ReturnType<typeof setTimeout>>()
  let requests = 0
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return }
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
    request.on("end", () => {
      requests += 1
      const plan = queue.shift()
      if (!plan) { response.writeHead(500, { "content-type": "application/json" }); response.end(JSON.stringify({ error: { message: "queue drained" } })); return }
      writePlan(response, plan, requests, timers)
    })
  })
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo
      resolve({
        url: `http://127.0.0.1:${address.port}/v1`,
        push: (plan) => queue.push(plan),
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

async function runCase(devtools: Devtools, running: any, llm: PlanLlm, viewport: Viewport, label: string): Promise<void> {
  const page = await openPage(devtools, running.url, viewport, "light")
  await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input'))`, 15_000)
  const deadline = Date.now() + 12_000
  while ((running.ctx.streams?.stats()?.active ?? 0) < 1) {
    if (Date.now() > deadline) throw new Error("page never opened SSE stream")
    await sleep(50)
  }
  llm.push({ reasoning: ["第一步", "思考", "内容"], content: [], delayMs: 150, toolCalls: [{ id: "call_1", name: "search_context", args: { query: "hello" } }] })
  llm.push({ reasoning: [], content: [], delayMs: 150, toolCalls: [{ id: "call_2", name: "recall", args: { mode: "ls" } }] })
  llm.push({ reasoning: ["第三步", "思考", "内容", "稍长一些", "用于验证", "无reset步骤"], content: [], delayMs: 150, toolCalls: [{ id: "call_3a", name: "search_context", args: { query: "world" } }, { id: "call_3b", name: "recall", args: { mode: "ls" } }] })
  llm.push({ reasoning: [], content: [], delayMs: 150, toolCalls: [{ id: "call_4", name: "search_context", args: { query: "x" } }] })
  llm.push({ reasoning: [], content: [], delayMs: 150, toolCalls: [{ id: "call_5", name: "recall", args: { mode: "ls" } }] })
  const longText = "已 preview Redis 加固报告：`.previews/mqtt-redis-hardening.html`（37,111 B）。\n\n**`foc-cbcbca31`（Redis 同源缺陷 + Hazelcast 遗留项）结果**\n- **Redis 同源饿死已修**（`tdmq-rate-limiter` release/0.5.8 commits `2bd57dc` + `d442c83`，含整批正常预取、双后端统一）：本地复现 0.5.7 在低 TPS 多单位 Round1-6 全 `0/50 limited` → 0.5.8 Round2-6 恢复 `1/0 ok`（Round1 仍为异步 tick 前窗口）；\n- **Hazelcast 遗留项**：H2/H5/H6 已修（`2f66d88cf`/`1aae16f3a`：5s 周期规则自愈、SKU proxyCount estimatedInstances + 500ms config settle reconcile）；H3 部分修复（恢复期 Hazelcast ops 824→262 −68%、稳定预取 90–95→17–21/s；limited 1.15%→1.37%，属取舍）；H4 冷启动多 Pod 抢桶、H7 EventManagerImpl 200ms 同步 wait、H9 固定 RULE_ID、监控指标/告警口径、隔离环境网络分区验证写入报告待决定；\n- **测试**：SDK 163 tests/36 classes 通过（1 既有跳过）+ 临时真实 Redis 容器 `Bucket4jRedisIT` 12/12 通过（容器已删）；rocketmq-mqtt `HazelcastRateLimitIntegrationTest` 8/8；**未发布未部署**，测试集群零写操作；\n- 全部 commit 仍在特性分支（`feature/hazelcast-ratelimit`、`release/0.5.8`）。\n\n**另外**：`foc-99e1afaf` 那类小任务也写 HTML 报告的问题已按你要求处理——确认原来没有「CTRL 专家」角色，我已创建（`role-d93ab9c6-…`）并开 Focus **`foc-93022850-5a30-4899-a8ff-4376e60fe1a1`**：查是哪段提示词/规范诱导 Focus 一律写 `.previews/*.html`，改成「默认纯文本交付（deliverable/evidence）、只有需要图表截图/长分析/用户明确要求才写 HTML」，同步更新角色 systemPrompt/AGENTS 并补测试上线 7333。完成后简短汇报。"
  const chunks = Array.from({ length: Math.ceil(longText.length / 20) }, (_, i) => longText.slice(i * 20, i * 20 + 20))
  llm.push({ reasoning: [], content: chunks, delayMs: 35 })
  const response = await fetch(`${running.url}/api/agent/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `unified timeline ${label}` }) })
  assert.equal(response.status, 202)
  await page.waitFor(`document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes("Redis 同源饿死已修"))`, 30_000)
  await sleep(600)
  const live = await page.evaluate<any>(`(() => {
    const rows = Array.from(document.querySelectorAll('#rows > .row'))
    const textOf = (row) => {
      const copy = row.cloneNode(true)
      copy.querySelectorAll('.tool-dur, .tool-stream-label').forEach((node) => node.remove())
      return (copy.textContent || '').replace(/\\s+/g, ' ').trim()
    }
    return {
      rows: rows.map((row) => ({ type: row.dataset.type || '', cls: row.className, seq: row.dataset.seq || '', text: textOf(row) })),
      thinkingRows: document.querySelectorAll('.row-thinking').length,
      thinkingTexts: Array.from(document.querySelectorAll('.thinking-text')).map((n) => n.textContent),
      partial: document.querySelectorAll('.row-partial').length,
      frozen: document.querySelectorAll('.row-partial-frozen').length,
      toolCopies: document.querySelectorAll('.row-tool [data-tool-act="copy"]').length,
      toolSeqs: Array.from(document.querySelectorAll('.row-tool')).map((row) => row.dataset.seq || ''),
      toolDurOk: Array.from(document.querySelectorAll('.row-tool .tool-dur')).every((node) => {
        const attr = node.getAttribute('data-text') || ''
        return attr !== '' && attr !== '—'
      }),
    }
  })()`)
  assert.equal(live.thinkingRows, 0, "no standalone live thinking rows survive settlement")
  assert.deepEqual(live.thinkingTexts, ["第一步思考内容", "第三步思考内容稍长一些用于验证无reset步骤"], "each step keeps one inline reasoning block")
  assert.equal(live.partial, 0)
  assert.equal(live.frozen, 0)
  assert.equal(live.toolCopies, 6)
  assert.equal(live.toolDurOk, true)
  assert.deepEqual(live.toolSeqs, ["4", "7", "10", "11", "15", "18"])
  assert.equal(live.rows[live.rows.length - 1].type, "assistant_message")
  assert.equal(live.rows[live.rows.length - 1].seq, "20")
  assert.ok(live.rows[live.rows.length - 1].text.includes("Redis 同源饿死已修"))
  await page.evaluate(`location.reload()`)
  await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input')) && !document.getElementById('timeline').classList.contains('is-booting')`, 20_000)
  await page.waitFor(`Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes("Redis 同源饿死已修"))`, 15_000)
  await sleep(500)
  const reload = await page.evaluate<any>(`(() => {
    const rows = Array.from(document.querySelectorAll('#rows > .row'))
    const textOf = (row) => {
      const copy = row.cloneNode(true)
      copy.querySelectorAll('.tool-dur, .tool-stream-label').forEach((node) => node.remove())
      return (copy.textContent || '').replace(/\\s+/g, ' ').trim()
    }
    return {
      rows: rows.map((row) => ({ type: row.dataset.type || '', cls: row.className, seq: row.dataset.seq || '', text: textOf(row) })),
      thinkingRows: document.querySelectorAll('.row-thinking').length,
      thinkingTexts: Array.from(document.querySelectorAll('.thinking-text')).map((n) => n.textContent),
      partial: document.querySelectorAll('.row-partial').length,
      frozen: document.querySelectorAll('.row-partial-frozen').length,
      toolCopies: document.querySelectorAll('.row-tool [data-tool-act="copy"]').length,
      toolSeqs: Array.from(document.querySelectorAll('.row-tool')).map((row) => row.dataset.seq || ''),
      toolDurOk: Array.from(document.querySelectorAll('.row-tool .tool-dur')).every((node) => {
        const attr = node.getAttribute('data-text') || ''
        return attr !== '' && attr !== '—'
      }),
    }
  })()`)
  assert.deepEqual(live, reload, `live vs reload mismatch for ${label}`)
  assert.equal(await noOverflow(page), true)
  await page.close()
}

test("live append and persisted reload render the same timeline", { timeout: 90_000 }, async () => {
  const llm = await startPlanLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-live-reload-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-live-reload-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-live-reload-chrome-"))
  const running = await startServer({ root, agent: "tools", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false }, env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model" } })
  seedFakePiAuth(running.ctx.root, llm.url)
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools: Devtools = await connect(await waitForSocket(port))
  try {
    const from = devtools.events.length
    await runCase(devtools, running, llm, MOBILE, "mobile-light")
    assert.deepEqual(consoleErrors(devtools.events, from), [])
  } finally {
    devtools.close(); await closeChrome(chrome); await llm.close(); await running.close(); await rmTree(root); await rmTree(workspace); await rmTree(profile)
  }
})

import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { apiRequest } from "../support/http-gateway.ts"
import { rmTree } from "../support/scratch.ts"

const TOKEN = "contract-metrics-token"

function idleLlm(): LlmClient {
  return {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      return {
        text: "(nothing to do)",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "stop",
      }
    },
  }
}

let running: RunningServer

let root = ""

let workspace = ""

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-metrics-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-metrics-work-"))
  running = await startServer({
    root,
    agent: "metrics",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    createLlm: () => idleLlm(),
    authToken: TOKEN,
  })
})

after(async () => {
  await running.close()
  await rmTree(root)
  await rmTree(workspace)
})

test("GET /metrics answers Prometheus text without a token, carrying the OTel instruments", async () => {
  const deadline = Date.now() + 8_000
  let reply = await apiRequest(running.port, "GET", "/metrics")
  while (!/^system_cpu_utilization /m.test(reply.text) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    reply = await apiRequest(running.port, "GET", "/metrics")
  }
  assert.equal(reply.status, 200)
  assert.match(String(reply.headers["content-type"]), /^text\/plain/)
  const body = reply.text
  assert.match(body, /^# TYPE system_cpu_utilization gauge$/m)
  assert.match(body, /^system_cpu_utilization \d+(\.\d+)?$/m)
  assert.match(body, /^# TYPE system_memory_usage gauge$/m)
  assert.match(body, /^# TYPE process_memory_usage gauge$/m)
  assert.match(body, /^process_memory_usage [1-9]\d*$/m, "ctrl's own resident set size is a positive byte count")
  assert.match(body, /^# TYPE system_network_io_total counter$/m)
  assert.match(body, /^# TYPE ctrl_focus_state_transitions_total counter$/m)
  assert.match(body, /^# TYPE ctrl_jobs_dispatched_total counter$/m)
  assert.match(body, /^# TYPE ctrl_jobs_settled_total counter$/m)
  const target = body.split("\n").find((line) => line.startsWith("target_info{"))
  assert.ok(target !== undefined, "target_info carries the resource")
  assert.match(target, /service_name="ctrl"/)
  assert.match(target, /service_instance_id="metrics"/)
})

test("the host and observe readout routes keep their own auth while /metrics stays public", async () => {
  const anonymous = await apiRequest(running.port, "GET", "/api/host")
  assert.equal(anonymous.status, 401, "/metrics being public must not open /api/host")
  const authorized = await fetch(`${running.url}/api/host/history`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  })
  assert.equal(authorized.status, 200)
  const payload = (await authorized.json()) as Record<string, unknown>
  assert.equal(payload.intervalMs, 1_000, "the history ring samples once per second")
  assert.equal(payload.capacity, 3_600)
  assert.ok(Array.isArray(payload.points), "the local ring buffer still answers the observe page")
})

test("the metrics series route answers the 15m host-only first screen without the cost and token series", async () => {
  const full = await fetch(`${running.url}/api/v1/metrics/series?range=15m&breakdown=none`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  })
  assert.equal(full.status, 200)
  const hostOnly = await fetch(`${running.url}/api/v1/metrics/series?range=15m&breakdown=none&series=host`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  })
  assert.equal(hostOnly.status, 200)
  const hostText = await hostOnly.text()
  const host = JSON.parse(hostText) as Record<string, any>
  const all = (await full.json()) as Record<string, any>
  assert.equal(host.range, "15m")
  assert.equal(host.bucketMs, 15_000)
  assert.equal(host.buckets.length, 60)
  assert.deepEqual(host.series.map((item: any) => item.key), [
    "host.cpu.percent",
    "host.memory.used_bytes",
    "host.memory.total_bytes",
    "host.network.rx_bytes_per_sec",
    "host.network.tx_bytes_per_sec",
  ])
  assert.equal(host.usage, undefined)
  assert.equal(host.llmUsage, undefined)
  assert.equal(typeof host.counts.focus.done, "number")
  assert.equal(all.series.some((item: any) => item.key === "usage.tokens"), true, "the full series still carries the usage series")
  assert.equal(host.series.some((item: any) => item.key === "usage.tokens"), false, "the first screen omits the usage series")
  assert.ok(hostText.length < JSON.stringify(all).length, "the first screen payload is smaller than the full series")
  const bad = await fetch(`${running.url}/api/v1/metrics/series?range=15m&series=focus`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  })
  assert.equal(bad.status, 400)
})

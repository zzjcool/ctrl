import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp, reply, requests, resetRequests, respondWith, tick } from "./app-module.ts"
import type { FakeElement } from "./app-module.ts"

process.env.TZ = "Asia/Shanghai"

const app = await loadApp()

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found !== undefined, `index.html has no #${id}`)
  return found
}

function isElement(value: unknown): value is FakeElement {
  return Boolean(value) && typeof value === "object" && typeof (value as FakeElement).className === "string"
}

function flat(value: unknown): string {
  if (!isElement(value)) return ""
  const parts = [typeof value.textContent === "string" ? value.textContent : ""]
  for (const child of Array.isArray(value.children) ? value.children : []) parts.push(flat(child))
  return parts
    .filter((part) => part !== "")
    .join(" ")
    .trim()
}

function textOf(id: string): string {
  return flat(node(id))
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
}

function hostPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    generatedAt: "2026-05-01T06:30:00.000Z",
    sample: {
      at: "2026-05-01T06:30:00.000Z",
      cpu: { percent: 12.5, cores: 8 },
      memory: { usedBytes: 2_147_483_648, totalBytes: 8_589_934_592, percent: 25 },
      network: { rxBytesPerSec: 2_048, txBytesPerSec: 1_024 },
    },
    today: { focus: { done: 7, dropped: 2, active: 3 }, workers: { total: 12, running: 2, succeeded: 9, failed: 1, timeout: 0, killed: 0 } },
    ...overrides,
  }
}

async function paintHost(payload: Record<string, unknown>): Promise<void> {
  respondWith((call) => (call.path === "/api/v1/host" ? reply(payload) : reply({}, 500)))
  resetRequests()
  app.startHostLive()
  await settle()
}

test("the host card refreshes every second and turns missing readings into dashes", async () => {
  await paintHost(hostPayload())
  assert.match(textOf("observe-host-machine"), /CPU 12\.5% 8 核/, "cpu is a percent with the core count")
  assert.match(textOf("observe-host-machine"), /2\.0KB\/s/, "the network is a rate, not a total")
  assert.match(textOf("observe-host-today"), /今日 Focus 解决 7/, "today's done count is on the card")
  assert.match(textOf("observe-host-today"), /dropped 2 · 进行中 3/, "dropped and active are stated apart")
  assert.match(textOf("observe-host-today"), /今日 Worker 派单 12/, "today's dispatch count is on the card")
  assert.match(textOf("observe-host-today"), /成功 9 · 失败 1 · 超时 0 · 在跑 2/, "the dispatch outcomes are stated apart")
  const first = textOf("observe-host-machine")

  respondWith((call) => (call.path === "/api/v1/host" ? reply(hostPayload({
    sample: {
      at: "2026-05-01T06:30:01.000Z",
      cpu: { percent: 33.3, cores: 8 },
      memory: { usedBytes: 2_147_483_648, totalBytes: 8_589_934_592, percent: 25 },
      network: { rxBytesPerSec: 4_096, txBytesPerSec: 1_024 },
    },
  })) : reply({}, 500)))
  tick(app.HOST_POLL_MS)
  await settle()
  assert.equal(requests.filter((call) => call.path === "/api/v1/host").length, 2, "the timer asked again")
  assert.match(textOf("observe-host-machine"), /CPU 33\.3%/, "one tick later the number moved")
  assert.notEqual(textOf("observe-host-machine"), first, "the card is live, not a snapshot")

  respondWith((call) => (call.path === "/api/v1/host" ? reply({ generatedAt: "x", sample: null, today: null }) : reply({}, 500)))
  tick(app.HOST_POLL_MS)
  await settle()
  assert.match(textOf("observe-host-machine"), /CPU —/, "an unread cpu is a dash")
  assert.match(textOf("observe-host-today"), /今日 Focus 解决 —/, "an unread count is a dash, never a zero")
  app.stopHostLive()
  tick(300_000)
  await settle()
  assert.equal(requests.filter((call) => call.path === "/api/v1/host").length, 3, "closing the page stops the host poll")
})

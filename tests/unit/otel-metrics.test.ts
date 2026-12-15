import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { insertFocusStateEventRow } from "../../src/memory/store-focus.ts"
import type { HostSample } from "../../src/server/host-metrics.ts"
import { createOtelMetrics } from "../../src/server/otel-metrics.ts"
import type { OtelMetrics, OtelMetricsOptions } from "../../src/server/otel-metrics.ts"
import { syncJobRecord } from "../../src/jobs/records.ts"
import { rmTreeSync } from "../support/scratch.ts"

function hostSample(over: Partial<HostSample> = {}): HostSample {
  return {
    at: "2026-12-15T04:00:00.000Z",
    cpu: { percent: 25, cores: 4 },
    memory: { usedBytes: 600, totalBytes: 1_000, percent: 60 },
    network: { rxBytesPerSec: 0, txBytesPerSec: 0 },
    process: { rssBytes: 293_601_280, heapUsedBytes: 104_857_600, externalBytes: 8_388_608 },
    ...over,
  }
}

async function withMetrics(
  options: OtelMetricsOptions,
  run: (scrape: () => Promise<Response>, base: string) => Promise<void>,
  cleanup: () => void = () => {},
): Promise<void> {
  const metrics: OtelMetrics = createOtelMetrics(options)
  const server = createServer((request, response) => metrics.handleMetrics(request, response))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address() as AddressInfo
  const base = `http://127.0.0.1:${address.port}/metrics`
  const scrape = () => fetch(base)
  try {
    await run(scrape, base)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await metrics.shutdown()
    cleanup()
  }
}

function metricLines(body: string, prefix: string): string[] {
  return body
    .split("\n")
    .filter((line) => line.startsWith(prefix) && !line.startsWith("#"))
}

function seedLedger(): { db: ReturnType<typeof openMemoryDb>; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "ctrl-otel-unit-"))
  const db = openMemoryDb(memoryDbPath(dir))
  insertFocusStateEventRow(db, {
    id: "fse-1",
    at: "2026-12-15T01:00:00.000Z",
    focusId: "focus-1",
    from: "open",
    to: "done",
  })
  insertFocusStateEventRow(db, {
    id: "fse-2",
    at: "2026-12-15T02:00:00.000Z",
    focusId: "focus-2",
    from: "open",
    to: "done",
  })
  insertFocusStateEventRow(db, {
    id: "fse-3",
    at: "2026-12-15T03:00:00.000Z",
    focusId: "focus-3",
    from: "open",
    to: "dropped",
  })
  const base = {
    task: "unit test job",
    cwd: "/tmp",
    model: "fake-model",
    elapsedMs: 1_000,
    updatedAt: "2026-12-15T03:00:00.000Z",
  }
  const started = "2026-12-15T03:00:00.000Z"
  syncJobRecord(db, { id: "job-ok", state: "exited", code: 0, startedAt: started, ...base })
  syncJobRecord(db, { id: "job-fail", state: "exited", code: 2, startedAt: started, ...base })
  syncJobRecord(db, { id: "job-timeout", state: "killed", signal: "SIGKILL", startedAt: started, ...base })
  syncJobRecord(db, { id: "job-killed", state: "killed", signal: "SIGTERM", startedAt: started, ...base })
  syncJobRecord(db, { id: "job-running", state: "running", startedAt: started, ...base })
  syncJobRecord(db, { id: "job-queued", state: "queued", startedAt: "", ...base })
  return { db, dir }
}

test("host metrics answer as semconv names with resource attributes", async () => {
  await withMetrics(
    {
      sample: () => hostSample(),
      network: () => ({ rx: 1_234, tx: 5_678 }),
      instanceId: "unit",
      hostName: "test-host",
      serviceVersion: "9.9.9",
    },
    async (scrape) => {
      const response = await scrape()
      assert.equal(response.status, 200)
      const body = await response.text()
      assert.match(body, /^# TYPE system_cpu_utilization gauge$/m)
      assert.match(body, /^system_cpu_utilization 0\.25$/m)
      assert.match(body, /^system_memory_usage\{system_memory_state="used"\} 600$/m)
      assert.match(body, /^system_memory_usage\{system_memory_state="available"\} 400$/m)
      assert.match(body, /^system_memory_limit 1000$/m)
      assert.match(body, /^system_network_io_total\{network_io_direction="receive"\} 1234$/m)
      assert.match(body, /^system_network_io_total\{network_io_direction="transmit"\} 5678$/m)
      assert.match(body, /^# TYPE system_network_io_total counter$/m)
      assert.match(body, /^# TYPE process_memory_usage gauge$/m)
      assert.match(body, /^process_memory_usage 293601280$/m, "process.memory.usage is ctrl's own resident set size in bytes")
      assert.match(body, /^# HELP process_memory_usage /m, "the semconv instrument carries its description")
      const target = body.split("\n").find((line) => line.startsWith("target_info{"))
      assert.ok(target !== undefined, "target_info carries the resource")
      assert.match(target, /service_name="ctrl"/)
      assert.match(target, /service_version="9\.9\.9"/)
      assert.match(target, /service_instance_id="unit"/)
      assert.match(target, /host_name="test-host"/)
    },
  )
})

test("business counters are all-time ledger aggregates by label", async () => {
  const { db, dir } = seedLedger()
  await withMetrics(
    { db: () => db, sample: () => hostSample(), network: () => ({ rx: 0, tx: 0 }) },
    async (scrape) => {
      const body = await (await scrape()).text()
      assert.match(body, /^# TYPE ctrl_focus_state_transitions_total counter$/m)
      assert.match(body, /^ctrl_focus_state_transitions_total\{state="done"\} 2$/m)
      assert.match(body, /^ctrl_focus_state_transitions_total\{state="dropped"\} 1$/m)
      assert.match(body, /^ctrl_jobs_dispatched_total 5$/m, "the queued job without a start time is not a dispatch")
      assert.match(body, /^ctrl_jobs_settled_total\{outcome="succeeded"\} 1$/m)
      assert.match(body, /^ctrl_jobs_settled_total\{outcome="failed"\} 1$/m)
      assert.match(body, /^ctrl_jobs_settled_total\{outcome="timeout"\} 1$/m)
      assert.match(body, /^ctrl_jobs_settled_total\{outcome="killed"\} 1$/m)
      assert.equal(metricLines(body, "ctrl_jobs_settled_total").length, 4, "running and queued jobs are not settled outcomes")
    },
    () => {
      db.close()
      rmTreeSync(dir)
    },
  )
})

test("an observable counter reports the absolute total on each scrape, never a sum of scrapes", async () => {
  let rx = 1_000
  await withMetrics(
    { sample: () => hostSample(), network: () => ({ rx, tx: 10 }) },
    async (scrape) => {
      const first = await (await scrape()).text()
      assert.match(first, /^system_network_io_total\{network_io_direction="receive"\} 1000$/m)
      rx = 2_500
      const second = await (await scrape()).text()
      assert.match(second, /^system_network_io_total\{network_io_direction="receive"\} 2500$/m)
    },
  )
})

test("a configured token gates /metrics and non-GET methods are refused", async () => {
  await withMetrics(
    { sample: () => hostSample(), network: () => null, token: "scrape-secret" },
    async (scrape, base) => {
      const anonymous = await scrape()
      assert.equal(anonymous.status, 401)
      const wrong = await fetch(base, { headers: { authorization: "Bearer nope" } })
      assert.equal(wrong.status, 401)
      const allowed = await fetch(base, { headers: { authorization: "Bearer scrape-secret" } })
      assert.equal(allowed.status, 200)
      assert.match(await allowed.text(), /^system_cpu_utilization 0\.25$/m)
      const post = await fetch(base, { method: "POST", headers: { authorization: "Bearer scrape-secret" } })
      assert.equal(post.status, 405)
    },
  )
})

test("process memory usage falls back to the live process when the sample carries none", async () => {
  await withMetrics({ sample: () => hostSample({ process: null }), network: () => null }, async (scrape) => {
    const body = await (await scrape()).text()
    const line = body.split("\n").find((entry) => entry.startsWith("process_memory_usage "))
    assert.ok(line !== undefined, "the gauge answers even without a host sample")
    const value = Number.parseFloat(line.slice("process_memory_usage ".length))
    assert.ok(Number.isFinite(value) && value > 0, `ctrl's own rss is a positive byte count (saw ${line})`)
  })
})

test("host metrics still answer when the memory ledger is unavailable", async () => {
  await withMetrics({ sample: () => hostSample(), network: () => null }, async (scrape) => {
    const body = await (await scrape()).text()
    assert.match(body, /^system_cpu_utilization 0\.25$/m)
    assert.equal(metricLines(body, "ctrl_focus_state_transitions_total").length, 0)
    assert.equal(metricLines(body, "ctrl_jobs_dispatched_total").length, 0)
  })
})

import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { listHostSamples } from "../../src/memory/store-metrics.ts"
import { startHostSampling, stopHostSampler } from "../../src/server/host-metrics.ts"
import { hostSeriesSnapshot, hostTodaySnapshot } from "../../src/server/host-snapshot.ts"
import { hostWorkerActive } from "../../src/server/host-worker.ts"
import { rmTreeSync } from "../support/scratch.ts"

function readers() {
  return {
    now: () => Date.now(),
    clock: () => Date.now(),
    stat: () => ({ busy: 1, total: 2 }),
    cpus: () => [{ times: { user: 1, nice: 0, sys: 0, idle: 1, irq: 0 } }],
    memory: () => ({ total: 2, available: 1 }),
    network: () => ({ rx: 10, tx: 5 }),
    processMemory: () => ({ rss: 100, heapUsed: 50, external: 10 }),
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error("condition was never satisfied")
}

test("file-backed host sampling persists off the main thread and shares one snapshot per second", async () => {
  stopHostSampler()
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-observe-worker-"))
  const db = openMemoryDb(memoryDbPath(dir))
  try {
    startHostSampling(() => db, readers())
    assert.equal(hostWorkerActive(), true, "a file-backed sampler starts the worker")
    await waitFor(() => listHostSamples(db).length >= 1)
    const now = new Date()
    const firstSeries = hostSeriesSnapshot(db, { range: "15m", now })
    const secondSeries = hostSeriesSnapshot(db, { range: "15m", now })
    assert.equal(firstSeries, secondSeries, "clients in the same second share one host series promise")
    const series = await firstSeries
    assert.equal(series.buckets.length, 60)
    assert.equal(series.series.length, 5)
    assert.equal(typeof series.counts.focus.active, "number")
    const firstToday = hostTodaySnapshot(db, now)
    const secondToday = hostTodaySnapshot(db, now)
    assert.equal(firstToday, secondToday, "today counts are shared for the same second too")
    const today = await firstToday
    assert.equal(typeof today.focus.done, "number")
    assert.equal(typeof today.workers.total, "number")
    const otherNow = new Date(now.getTime() + 1_000)
    assert.notEqual(hostTodaySnapshot(db, otherNow), firstToday, "the next second refreshes the snapshot")
  } finally {
    stopHostSampler()
    await new Promise((resolve) => setTimeout(resolve, 50))
    db.close()
    rmTreeSync(dir)
  }
})

import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { parseArgs, runCommand, UsageError } from "../../src/cli/index.ts"
import { OBSERVE_DEFAULT_DAYS, OBSERVE_MAX_DAYS, OBSERVE_PATH } from "../../src/server/observe-types.ts"
import { startStub } from "../support/cli-stub.ts"
import type { StubServer } from "../support/cli-stub.ts"

let stub: StubServer

const REPORT = {
  generatedAt: "2026-01-01T00:00:00.000Z",
  days: 14,
  verdict: {
    level: "warn",
    items: [
      { metric: "loopLagP95", label: "loop lag p95", value: 12, threshold: 200, breached: false, detail: "loop lag p95 12ms" },
      { metric: "flakySlots", label: "flaky slots", value: 1, threshold: 3, breached: false, detail: "flaky slots 1" },
      { metric: "promptCache", label: "prompt cache", value: 0.42, threshold: 0.4, breached: false, detail: "prompt cache 0.42" },
    ],
  },
  cost: { today: { calls: 2, promptTokens: 1_000, completionTokens: 200, cachedTokens: 0 }, avg7d: null, notes: [] },
  scheduler: { ticks: 12, processed: 3, created: 2, skipped: 1, failed: 0, missed: 0, lastTickAt: 1_775_000_000_000, lastDispatchAt: null, lastSkipReason: "no-due", lastError: null },
  loops: {
    inbox: { pending: 2, limit: 8, consumedSeq: 41, rejected429: 1, coalescedBatches: 3 },
    steer: { steered: 4, fallback: 2, failed: 0 },
    focusEngine: { ready: 1, oldestReadyWaitMs: 12_000, relays: 5, leaseReclaimed: 1, guardrailTrips: 0 },
  },
  latency: {
    loopLag: { enabled: true, p95Ms: 12, blockedCount: 0 },
    slowOps: { enabled: true, total: 0 },
  },
  memory: { memories: 3, summaries: 1, edges: 0 },
  queue: {
    workers: { total: 2, succeeded: 1, running: 0, queued: 0, failed: 0 },
    jobsDirs: { orphan: 0, total: 4 },
    disk: { memoryDbBytes: 2_048, eventsJsonlBytes: 1_024 },
  },
  anomalies: { counts: [{ label: "turn.error", count: 2 }, { label: "wake.skip", count: 1 }] },
}

before(async () => {
  stub = await startStub((request) =>
    request.path === OBSERVE_PATH ? { status: 200, body: REPORT } : { status: 404, body: { error: "no stub reply" } },
  )
})

after(async () => {
  await stub.close()
})

async function observe(argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = []
  const err: string[] = []
  const flags = { ...parseArgs(argv), host: stub.host, port: stub.port }
  const code = await runCommand(flags, {
    out: (line: string) => out.push(line),
    err: (line: string) => err.push(line),
    env: {},
    token: null,
  })
  return { code, out, err }
}

test("ctrl observe prints the readout as one summary and reads /api/observe", async () => {
  const before = stub.requests.length
  const result = await observe(["observe"])
  assert.equal(result.code, 0, result.err.join("\n"))
  assert.equal(result.err.length, 0)
  assert.equal(
    result.out.join("\n"),
    [
      "ctrl observe — verdict warn, last 14 days, generated 2026-01-01T00:00:00.000Z",
      "  checks: 3 in range",
      "  cost: today 1.0k in / 200 out, 2 calls; 7d avg - in, 0 calls",
      "  workers: 0 running, 0 queued, 1 ok, 0 failed (2 total)",
      "  scheduler: ticks 12, processed 3, created 2, skipped 1, failed 0, missed 0, last tick 2026-03-31T23:33:20.000Z, last dispatch —",
      "  loops: inbox 2/8 pending, 1 refused, 3 merged; steer 4 live / 2 fallback / 0 failed; focus ready 1, oldest 12.0s, relays 5, leased 1, guard 0",
      "  memory: 3 memories, 1 summaries, 0 edges",
      "  latency: loop lag p95 12ms, 0 blocked, 0 slow ops",
      "  disk: 3.0KB across the store, jobs and worktrees (0 orphan job dirs)",
      "  anomalies: 3 — turn.error 2, wake.skip 1",
    ].join("\n"),
  )
  assert.equal(stub.requests.length, before + 1, "one request per command")
  assert.equal(stub.requests.at(-1)?.url, OBSERVE_PATH)
})

test("ctrl observe --json prints the response unchanged", async () => {
  const result = await observe(["observe", "--json"])
  assert.equal(result.code, 0, result.err.join("\n"))
  assert.deepEqual(JSON.parse(result.out.join("\n")), REPORT)
})

test("ctrl observe without --days leaves the request to the server's default window", async () => {
  assert.equal(parseArgs(["observe"]).days, undefined)
  const before = stub.requests.length
  const result = await observe(["observe"])
  assert.equal(result.code, 0, result.err.join("\n"))
  assert.equal(stub.requests.length, before + 1)
  assert.equal(stub.requests.at(-1)?.url, OBSERVE_PATH, "no days means no query string, so the default stays the server's")
  assert.equal(OBSERVE_DEFAULT_DAYS, 14)
})

test("ctrl observe --days asks the observe route for that window", async () => {
  assert.equal(parseArgs(["observe", "--days", "7"]).days, 7)
  const before = stub.requests.length
  const result = await observe(["observe", "--days", "7"])
  assert.equal(result.code, 0, result.err.join("\n"))
  assert.equal(result.err.length, 0)
  assert.equal(stub.requests.length, before + 1, "one request per command")
  assert.equal(stub.requests.at(-1)?.url, `${OBSERVE_PATH}?days=7`)
  assert.match(result.out.join("\n"), /^ctrl observe — verdict warn, last 14 days/u)
})

test("ctrl observe --days also reaches the route when --json is asked for", async () => {
  const before = stub.requests.length
  const result = await observe(["observe", "--days=30", "--json"])
  assert.equal(result.code, 0, result.err.join("\n"))
  assert.deepEqual(JSON.parse(result.out.join("\n")), REPORT)
  assert.equal(stub.requests.length, before + 1)
  assert.equal(stub.requests.at(-1)?.url, `${OBSERVE_PATH}?days=30`)
})

test("a --days the server would reject is refused before the request goes out", () => {
  assert.equal(parseArgs(["observe", "--days", String(OBSERVE_MAX_DAYS)]).days, OBSERVE_MAX_DAYS)
  for (const bad of ["0", String(OBSERVE_MAX_DAYS + 1)]) {
    assert.throws(
      () => parseArgs(["observe", "--days", bad]),
      (error: unknown) =>
        error instanceof UsageError && new RegExp(`--days must be between 1 and ${OBSERVE_MAX_DAYS}`, "u").test(error.message),
      `--days ${bad} must not reach the server`,
    )
  }
  assert.throws(
    () => parseArgs(["observe", "--days=-1"]),
    (error: unknown) => error instanceof UsageError && /--days must be a number, got "-1"/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["observe", "--days", "seven"]),
    (error: unknown) => error instanceof UsageError && /--days must be a number, got "seven"/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["observe", "--days"]),
    (error: unknown) => error instanceof UsageError && /--days requires a value/u.test(error.message),
  )
})

test("--days belongs to observe alone", () => {
  assert.throws(
    () => parseArgs(["status", "--days", "7"]),
    (error: unknown) => error instanceof UsageError && /--days is only for ctrl observe/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["log", "--days", "7"]),
    (error: unknown) => error instanceof UsageError && /--days is only for ctrl observe/u.test(error.message),
  )
})

test("a fail verdict is the command's exit code, so observe can gate", async () => {
  const failing = await startStub((request) =>
    request.path === OBSERVE_PATH
      ? {
          status: 200,
          body: {
            ...REPORT,
            verdict: {
              level: "fail",
              items: [
                { metric: "loopLagP95", label: "loop lag p95", value: 900, threshold: 200, breached: true, detail: "loop lag p95 900ms" },
                { metric: "promptCache", label: "prompt cache", value: 0.1, threshold: 0.4, breached: true, detail: "prompt cache 0.1" },
              ],
            },
          },
        }
      : { status: 404, body: { error: "no stub reply" } },
  )
  try {
    const out: string[] = []
    const err: string[] = []
    const code = await runCommand(
      { ...parseArgs(["observe"]), host: failing.host, port: failing.port },
      { out: (line: string) => out.push(line), err: (line: string) => err.push(line), env: {}, token: null },
    )
    assert.equal(code, 1)
    assert.equal(err.length, 0, "a fail verdict is a reading, not an error")
    const lines = out.join("\n").split("\n")
    assert.match(lines[0] ?? "", /^ctrl observe — verdict fail/u)
    assert.equal(lines[1], "  checks: 2/2 out of range — loop lag p95 900ms; prompt cache 0.1")
  } finally {
    await failing.close()
  }
})

test("an observe route that answers with an error still exits 1 on stderr", async () => {
  const broken = await startStub((request) =>
    request.path === OBSERVE_PATH ? { status: 503, body: { error: "memory database unavailable" } } : { status: 404, body: {} },
  )
  try {
    const out: string[] = []
    const err: string[] = []
    const code = await runCommand(
      { ...parseArgs(["observe"]), host: broken.host, port: broken.port },
      { out: (line: string) => out.push(line), err: (line: string) => err.push(line), env: {}, token: null },
    )
    assert.equal(code, 1)
    assert.equal(out.length, 0)
    assert.match(err[0] ?? "", /GET \/api\/observe failed with 503: memory database unavailable/u)
  } finally {
    await broken.close()
  }
})

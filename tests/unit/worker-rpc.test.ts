import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { after, test } from "node:test"
import type { EventFrame, Frame, SettledFrame, WorkerHandle, WorkerSpawnSpec } from "../../src/ports/worker.ts"
import { startWorker } from "../../src/workers/supervisor.ts"
import type { WorkerSupervisorOptions } from "../../src/workers/supervisor.ts"
import { rmTree } from "../support/scratch.ts"

const here = path.dirname(fileURLToPath(import.meta.url))
const fakeWorker = path.resolve(here, "..", "..", "src", "ports", "fake-worker.ts")
const scratchDir = await mkdtemp(path.join(tmpdir(), "ctrl-worker-rpc-"))
const live = new Set<WorkerHandle>()

after(async () => {
  for (const handle of live) {
    await Promise.race([handle.close().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 2000))])
  }
  await rmTree(scratchDir)
})

function fakeSpec(): WorkerSpawnSpec {
  return { file: process.execPath, args: ["--experimental-strip-types", fakeWorker] }
}

interface Harness {
  handle: WorkerHandle
  frames: Frame[]
  events(): EventFrame[]
  kinds(): string[]
  settled(): SettledFrame[]
}

function harness(env: Record<string, string>, options: Partial<WorkerSupervisorOptions> = {}): Harness {
  const frames: Frame[] = []
  const handle = startWorker(fakeSpec(), {
    jobId: "job-rpc",
    rpc: true,
    initialPrompt: "count the files",
    commandTimeoutMs: 3_000,
    killGraceMs: 300,
    env: { FAKE_WORKER_RPC: "1", ...env },
    ...options,
  })
  live.add(handle)
  handle.onFrame((frame) => frames.push(frame))
  return {
    handle,
    frames,
    events: () => frames.filter((frame): frame is EventFrame => frame.type === "event"),
    kinds: () => frames.filter((frame): frame is EventFrame => frame.type === "event").map((frame) => frame.kind),
    settled: () => frames.filter((frame): frame is SettledFrame => frame.type === "settled"),
  }
}

function markerPath(name: string): string {
  return path.join(scratchDir, name)
}

function markerText(file: string): string {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return ""
  }
}

async function waitFor(predicate: () => boolean, label = "the supervisor", timeoutMs = 10_000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function logTexts(h: Harness): string[] {
  return h
    .events()
    .filter((frame) => frame.kind === "log")
    .map((frame) => frame.data.text ?? "")
}

test("rpc mode sends the first prompt on stdin and records its disposition", async () => {
  const marker = markerPath("prompt-marker.txt")
  const h = harness({ FAKE_WORKER_MARKER: marker })

  assert.equal(h.handle.steerable, true)
  await waitFor(() => logTexts(h).includes("pi prompt: started"), "the prompt response")
  await waitFor(() => h.kinds().includes("text"), "the prompt answer")
  assert.equal(markerText(marker), "prompt\n")
  assert.equal(h.settled().length, 0, "the worker is still running after a prompt")

  await h.handle.close()
  assert.equal(h.settled().length, 1)
})

test("a steer is written as one rpc command and shows up as an audit event", async () => {
  const marker = markerPath("steer-marker.txt")
  const h = harness({ FAKE_WORKER_MARKER: marker, FAKE_WORKER_ECHO_STEER: "1" })
  await waitFor(() => logTexts(h).includes("pi prompt: started"), "the prompt response")

  const ack = await h.handle.steer({ id: "local-7", text: "also count the tests" })
  assert.deepEqual(ack, { ok: true, disposition: "queued" })
  await waitFor(() => h.kinds().includes("steer"), "the steer event")

  const steer = h.events().find((frame) => frame.kind === "steer") as EventFrame
  assert.deepEqual(steer.data, {
    text: "also count the tests",
    mode: "steer",
    disposition: "queued",
    steerId: "local-7",
  })
  await waitFor(
    () => h.events().some((frame) => frame.kind === "text" && frame.data.text === "steer:also count the tests"),
    "the injected turn",
  )
  assert.match(markerText(marker), /^prompt\nprompt:steer\n/u)

  await h.handle.close()
})

test("a follow up names its own mode and is steered through follow_up", async () => {
  const marker = markerPath("follow-up-marker.txt")
  const h = harness({ FAKE_WORKER_MARKER: marker })
  await waitFor(() => logTexts(h).includes("pi prompt: started"), "the prompt response")

  const ack = await h.handle.steer({ text: "then summarize", mode: "follow_up" })
  assert.equal(ack.ok, true)
  const steer = h.events().find((frame) => frame.kind === "steer") as EventFrame
  assert.equal(steer.data.mode, "follow_up")
  assert.match(markerText(marker), /^prompt\nprompt:followUp\n/u)

  await h.handle.close()
})

test("a steer that arrives once the worker settled is refused at once, never swallowed", async () => {
  const h = harness({ FAKE_WORKER_SETTLE: "1" })
  await waitFor(() => h.kinds().includes("turn_end"), "agent_settled")
  await waitFor(() => h.handle.steerable === false, "the settling phase")

  assert.deepEqual(await h.handle.steer({ text: "too late" }), { ok: false, reason: "settling" })
  assert.deepEqual(await h.handle.abort(), { ok: false, reason: "settling" })
  assert.equal(
    h.events().some((frame) => frame.kind === "steer"),
    false,
    "a refused steer must not be logged as delivered",
  )

  await waitFor(() => h.settled().length === 1, "the orderly exit")
  assert.equal((h.settled()[0] as SettledFrame).outcome, "exited")
  assert.deepEqual(await h.handle.steer({ text: "later" }), { ok: false, reason: "exited" })
  await h.handle.close()
})

test("a command the worker never answers times out instead of hanging the caller", async () => {
  const h = harness({ FAKE_WORKER_NO_RESPONSE: "1" }, { commandTimeoutMs: 120 })
  await new Promise((resolve) => setTimeout(resolve, 30))

  const started = Date.now()
  assert.deepEqual(await h.handle.steer({ text: "no answer" }), { ok: false, reason: "timeout" })
  assert.ok(Date.now() - started < 3_000, "the timeout is the configured one")
  assert.equal(h.handle.steerable, true)

  await h.handle.abort()
  await h.handle.close()
})

test("a crash while a steer is pending settles that steer as exited and leaks nothing", async () => {
  const h = harness({ FAKE_WORKER_NO_RESPONSE: "1", FAKE_WORKER_CRASH_AFTER: "80" }, { commandTimeoutMs: 5_000 })
  await new Promise((resolve) => setTimeout(resolve, 20))

  const pending = h.handle.steer({ text: "will never land" })
  const ack = await pending
  assert.deepEqual(ack, { ok: false, reason: "exited" })
  await waitFor(() => h.settled().length === 1, "the crash")
  assert.equal((h.settled()[0] as SettledFrame).outcome, "failed")
  assert.equal(h.handle.steerable, false)
  await h.handle.close()
})

test("abort clears the queue before it aborts when asked to", async () => {
  const marker = markerPath("abort-marker.txt")
  const h = harness({ FAKE_WORKER_MARKER: marker })
  await waitFor(() => logTexts(h).includes("pi prompt: started"), "the prompt response")

  const ack = await h.handle.abort({ clearQueue: true })
  assert.deepEqual(ack, { ok: true, disposition: "handled" })
  assert.match(markerText(marker), /^prompt\nclear_queue\nabort\n/u)
  await waitFor(() => h.settled().length === 1, "agent_settled after abort")
  await h.handle.close()
})

test("a steer that lands after agent_settled starts a new run instead of closing the worker", async () => {
  const h = harness({
    FAKE_WORKER_FIRST_SETTLE_MS: "300",
    FAKE_WORKER_STEER_DELAY_MS: "600",
    FAKE_WORKER_RUN_SETTLE_MS: "1500",
    FAKE_WORKER_ECHO_STEER: "1",
  })
  await waitFor(() => h.kinds().includes("text"), "the first run")

  const first = h.handle.steer({ text: "cut into the run" })
  await waitFor(() => h.kinds().includes("turn_end"), "the first agent_settled")
  assert.equal(h.handle.steerable, true, "an in-flight steer keeps the worker out of settling")

  const firstAck = await first
  assert.deepEqual(firstAck, { ok: true, disposition: "started" })
  assert.equal(h.handle.steerable, true, "a started steer opens a new run instead of closing stdin")
  assert.equal(h.settled().length, 0, "the new run must not be terminated by the settle path")

  const secondAck = await h.handle.steer({ text: "and one more" })
  assert.equal(secondAck.ok, true, `the second steer must reach the new run: ${JSON.stringify(secondAck)}`)
  assert.equal(h.settled().length, 0, "the worker is still serving the second run")

  await waitFor(() => h.settled().length === 1, "the worker to leave after the last agent_settled")
  assert.equal((h.settled()[0] as SettledFrame).outcome, "exited")
  assert.equal(h.events().filter((frame) => frame.kind === "steer").length, 2)
  await h.handle.close()
})

test("a worker that exits before the prompt lands never writes a fake prompt failure", async () => {
  const frames: Frame[] = []
  const handle = startWorker(
    { file: process.execPath, args: ["-e", "process.exit(0)"] },
    { jobId: "job-gone", rpc: true, initialPrompt: "too late", commandTimeoutMs: 200, killGraceMs: 200 },
  )
  live.add(handle)
  handle.onFrame((frame) => frames.push(frame))
  await waitFor(() => frames.some((frame) => frame.type === "settled"), "the fast exit")
  await new Promise((resolve) => setTimeout(resolve, 20))

  const logs = frames
    .filter((frame): frame is EventFrame => frame.type === "event" && frame.kind === "log")
    .map((frame) => frame.data.text ?? "")
  assert.equal(logs.some((line) => line.includes("pi prompt failed")), false, logs.join("\n"))
  await handle.close()
})

test("a worker that is not in rpc mode has nothing to steer", async () => {
  const frames: Frame[] = []
  const handle = startWorker(
    { file: process.execPath, args: ["-e", "setInterval(() => undefined, 50)"] },
    { jobId: "job-plain", killGraceMs: 200 },
  )
  live.add(handle)
  handle.onFrame((frame) => frames.push(frame))

  assert.equal(handle.steerable, false)
  assert.deepEqual(await handle.steer({ text: "nope" }), { ok: false, reason: "not-steerable" })
  assert.deepEqual(await handle.steer({ text: "" }), { ok: false, reason: "rejected", error: "steer requires a non-empty text" })
  const aborted = await handle.abort()
  assert.deepEqual(aborted, { ok: true, disposition: "handled" })
  await handle.close()
})

test("a control frame can steer and abort without the caller holding a promise", async () => {
  const marker = markerPath("control-marker.txt")
  const h = harness({ FAKE_WORKER_MARKER: marker })
  await waitFor(() => logTexts(h).includes("pi prompt: started"), "the prompt response")

  h.handle.control({
    v: 2,
    type: "control",
    jobId: "job-rpc",
    seq: 2,
    action: "steer",
    text: "through control",
  })
  await waitFor(() => h.kinds().includes("steer"), "the control steer")

  h.handle.control({
    v: 2,
    type: "control",
    jobId: "job-rpc",
    seq: 3,
    action: "abort",
    clearQueue: true,
  })
  await waitFor(() => h.settled().length === 1, "the control abort")
  assert.match(markerText(marker), /^prompt\nprompt:steer\nclear_queue\nabort\n/u)
  await h.handle.close()
})

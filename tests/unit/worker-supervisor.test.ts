import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { after, test } from "node:test"
import { WORKER_PROTOCOL_VERSION } from "../../src/ports/worker.ts"
import type {
  ControlFrame,
  EventFrame,
  Frame,
  SettledFrame,
  SubmitFrame,
  WorkerHandle,
  WorkerSpawnSpec,
} from "../../src/ports/worker.ts"
import { startWorker } from "../../src/workers/supervisor.ts"
import type { WorkerSupervisorOptions } from "../../src/workers/supervisor.ts"
import { rmTree } from "../support/scratch.ts"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "../..")
const piFixture = path.join(here, "fixtures", "pi-json-stream.jsonl")
const workerFixture = path.join(here, "fixtures", "worker-v1-session.jsonl")
const fakeWorker = path.join(repoRoot, "src", "ports", "fake-worker.ts")

const FAKE_PI_SOURCE = [
  'import { appendFileSync, readFileSync } from "node:fs"',
  'const mode = process.argv[2] ?? ""',
  'const arg = process.argv[3] ?? ""',
  'const arg2 = process.argv[4] ?? ""',
  'const line = (text) => process.stdout.write(text + "\\n")',
  'const update = (type, delta) =>',
  '  JSON.stringify({ type: "message_update", assistantMessageEvent: { type, delta } })',
  'if (mode === "replay") {',
  '  process.stdout.write(readFileSync(arg, "utf8"))',
  "  process.exitCode = 0",
  '} else if (mode === "noise") {',
  '  process.stderr.write("diag one\\ndiag two\\n")',
  '  line(update("text_delta", "hi"))',
  '  process.stdout.write("tail without newline")',
  "  process.exitCode = 0",
  '} else if (mode === "flood") {',
  "  const count = Number.parseInt(arg, 10)",
  "  for (let index = 0; index < count; index += 1) line(update(\"text_delta\", \"t\" + index + \";\"))",
  "  process.exitCode = 0",
  '} else if (mode === "stdin") {',
  '  let seen = ""',
  '  process.stdin.setEncoding("utf8")',
  '  process.stdin.on("data", (chunk) => { seen += chunk })',
  '  process.stdin.on("end", () => { line(update("text_delta", "eof:" + seen)); process.exitCode = 0 })',
  '} else if (mode === "tree") {',
  '  const { spawn } = await import("node:child_process")',
  '  spawn(process.execPath, ["-e", "process.on(\'SIGTERM\',()=>{require(\'node:fs\').appendFileSync(process.env.GRAND_MARK,\'grand\\\\n\');process.exit(0)});setInterval(()=>{},50)"], { stdio: "ignore", env: { ...process.env, GRAND_MARK: arg2 } })',
  '  process.on("SIGTERM", () => appendFileSync(arg, "parent\\\\n"))',
  '  setTimeout(() => line(JSON.stringify({ type: "session", version: 3, id: "pi-tree", cwd: "/tmp" })), 400)',
  '  setInterval(() => undefined, 50)',
  '} else if (mode === "quiet") {',
  '  process.on("SIGTERM", () => appendFileSync(arg, "SIGTERM\\n"))',
  '  process.on("SIGINT", () => {',
  '    appendFileSync(arg, "SIGINT\\n")',
  "    process.exit(0)",
  "  })",
  '  line(JSON.stringify({ type: "session", version: 3, id: "pi-session", cwd: "/tmp" }))',
  "  setInterval(() => undefined, 50)",
  "} else {",
  '  process.stderr.write("fake-pi: unknown mode " + mode + "\\n")',
  "  process.exitCode = 2",
  "}",
].join("\n")

const scratchDir = await mkdtemp(path.join(tmpdir(), "ctrl-worker-supervisor-"))
const fakePi = path.join(scratchDir, "fake-pi.mjs")
await writeFile(fakePi, `${FAKE_PI_SOURCE}\n`)

after(async () => {
  for (const handle of live) {
    await Promise.race([handle.close().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 2000))])
  }
  await rmTree(scratchDir)
})

function submitFrame(overrides: Partial<SubmitFrame> = {}): SubmitFrame {
  return {
    v: WORKER_PROTOCOL_VERSION,
    type: "submit",
    jobId: "job-sub",
    seq: 1,
    task: "run echo",
    cwd: "/tmp/work",
    session: { dir: "/tmp/work/pi", resume: false },
    at: "2026-12-06T07:00:00.000Z",
    ...overrides,
  }
}

function controlFrame(action: ControlFrame["action"], reason?: string): ControlFrame {
  return {
    v: WORKER_PROTOCOL_VERSION,
    type: "control",
    jobId: "job-sub",
    seq: 2,
    action,
    ...(reason === undefined ? {} : { reason }),
  }
}

function piSpec(...args: string[]): WorkerSpawnSpec {
  return { file: process.execPath, args: [fakePi, ...args] }
}

function fakeWorkerSpec(script: string | undefined): WorkerSpawnSpec {
  const args = ["--experimental-strip-types", fakeWorker]
  if (script !== undefined) args.push("--script", script)
  return { file: process.execPath, args }
}

interface Harness {
  handle: WorkerHandle
  frames: Frame[]
  events(): EventFrame[]
  kinds(): string[]
  settled(): SettledFrame[]
}

const live = new Set<WorkerHandle>()

function harness(spec: WorkerSpawnSpec, options: WorkerSupervisorOptions): Harness {
  const frames: Frame[] = []
  const handle = startWorker(spec, options)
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

function isWorkerNote(frame: EventFrame): boolean {
  return frame.kind === "log" && (frame.data.text ?? "").startsWith("fake-worker:")
}

function markerText(file: string): string {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return ""
  }
}

async function settleAndClose(h: Harness): Promise<void> {
  await waitFor(() => h.settled().length > 0)
  await h.handle.close()
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for the supervisor")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test("protocol frames from the fake worker keep their order under supervisor seq numbers", async () => {
  const h = harness(fakeWorkerSpec(workerFixture), { jobId: "job-sup", stdinFrames: true })
  h.handle.submit(submitFrame())
  await settleAndClose(h)

  const seqs = h.events().map((frame) => frame.seq)
  assert.deepEqual(
    seqs,
    seqs.map((_, index) => index + 1),
  )
  const own = h.events().filter((frame) => !isWorkerNote(frame))
  assert.deepEqual(
    own.map((frame) => frame.kind),
    ["session", "thinking", "tool_call", "tool_result", "text", "usage", "log"],
  )
  for (const frame of h.events()) assert.equal(frame.jobId, "job-sup")
  for (const frame of h.events()) assert.match(frame.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)

  const settled = h.settled()
  assert.equal(settled.length, 1)
  assert.equal((settled[0] as SettledFrame).jobId, "job-sup")
  assert.equal((settled[0] as SettledFrame).outcome, "exited")
  assert.equal((settled[0] as SettledFrame).code, 0)
  assert.equal((settled[0] as SettledFrame).session?.resume, true)
  assert.equal((settled[0] as SettledFrame).usage?.totalTokens, 154)
})

test("a recorded pi stream becomes text, tool and usage frames on one seq line", async () => {
  const h = harness(piSpec("replay", piFixture), { jobId: "job-pi" })
  await settleAndClose(h)

  assert.deepEqual(h.kinds(), [
    "session",
    "turn_start",
    "usage",
    "tool_call",
    "tool_result",
    "turn_end",
    "turn_start",
    "text",
    "text",
    "text",
    "text",
    "text",
    "text",
    "text",
    "text",
    "usage",
    "turn_end",
    "turn_end",
    "turn_end",
  ])
  const seqs = h.events().map((frame) => frame.seq)
  assert.equal(seqs.length, 19)
  for (let index = 0; index < seqs.length; index += 1) assert.equal(seqs[index], index + 1)

  const settled = h.settled()
  assert.equal(settled.length, 1)
  assert.equal((settled[0] as SettledFrame).outcome, "exited")
  assert.equal((settled[0] as SettledFrame).code, 0)
  assert.equal((settled[0] as SettledFrame).reason, undefined)
})

test("stderr becomes log frames and never leaks into stdout frames", async () => {
  const h = harness(piSpec("noise"), { jobId: "job-noise" })
  await settleAndClose(h)

  const logs = h
    .events()
    .filter((frame) => frame.kind === "log")
    .map((frame) => frame.data.text)
  const texts = h
    .events()
    .filter((frame) => frame.kind === "text")
    .map((frame) => frame.data.text)

  assert.deepEqual(logs, ["diag one", "diag two", "tail without newline"])
  assert.deepEqual(texts, ["hi"])
  assert.equal(
    logs.some((text) => text?.includes("message_update")),
    false,
  )
  assert.equal((h.settled()[0] as SettledFrame).outcome, "exited")
})

test("a silent worker gets heartbeat frames instead of a stalled reader", async () => {
  const marker = path.join(scratchDir, "quiet-heartbeat.txt")
  const h = harness(piSpec("quiet", marker), { jobId: "job-quiet", heartbeatMs: 40, killGraceMs: 120 })
  await waitFor(() => h.events().filter((frame) => frame.kind === "heartbeat").length >= 2)
  await waitFor(() => h.events().some((frame) => frame.kind === "session"))

  const beats = h.events().filter((frame) => frame.kind === "heartbeat")
  assert.equal(beats[0]?.data.text, undefined)
  for (let index = 1; index < beats.length; index += 1) {
    assert.ok((beats[index] as EventFrame).seq > (beats[index - 1] as EventFrame).seq)
  }
  assert.ok(h.events().some((frame) => frame.kind === "session"))

  await h.handle.close()
  assert.equal((h.settled()[0] as SettledFrame).code, null)
  assert.equal((h.settled()[0] as SettledFrame).reason, "SIGKILL")
  const pid = h.handle.pid as number
  assert.throws(() => process.kill(pid, 0), /ESRCH/)
})

test("an exit without a settled frame is settled from the exit status", async () => {
  const ok = harness(piSpec("replay", piFixture), {
    jobId: "job-exit",
    session: { dir: "/tmp/work/pi", path: "/tmp/work/pi/s-1.jsonl", resume: true },
  })
  await settleAndClose(ok)
  const settled = ok.settled()[0] as SettledFrame
  assert.equal(settled.outcome, "exited")
  assert.equal(settled.code, 0)
  assert.deepEqual(settled.session, { dir: "/tmp/work/pi", path: "/tmp/work/pi/s-1.jsonl", resume: true })
  assert.equal(settled.jobId, "job-exit")

  const failed = harness(fakeWorkerSpec(undefined), {
    jobId: "job-failed",
    stdinFrames: true,
    env: { FAKE_WORKER_NO_SETTLED: "1", FAKE_WORKER_EXIT: "3" },
  })
  failed.handle.submit(submitFrame())
  await settleAndClose(failed)
  assert.equal(failed.settled().length, 1)
  assert.equal((failed.settled()[0] as SettledFrame).outcome, "failed")
  assert.equal((failed.settled()[0] as SettledFrame).code, 3)
})

test("a worker that settles itself is never settled twice", async () => {
  const h = harness(fakeWorkerSpec(undefined), {
    jobId: "job-once",
    stdinFrames: true,
    env: { FAKE_WORKER_EXIT: "3" },
  })
  h.handle.submit(submitFrame())
  await settleAndClose(h)

  const settled = h.settled()
  assert.equal(settled.length, 1)
  assert.equal((settled[0] as SettledFrame).outcome, "failed")
  assert.equal((settled[0] as SettledFrame).code, 3)
})

test("cancel sends SIGTERM and escalates to SIGKILL after the grace window", async () => {
  const marker = path.join(scratchDir, "cancel.txt")
  const h = harness(piSpec("quiet", marker), { jobId: "job-cancel", killGraceMs: 120 })
  await waitFor(() => h.events().some((frame) => frame.kind === "session"))
  h.handle.control(controlFrame("cancel", "user pressed stop"))
  await waitFor(() => h.settled().length === 1)
  await h.handle.close()

  assert.match(markerText(marker), /SIGTERM/)
  const settled = h.settled()[0] as SettledFrame
  assert.equal(settled.outcome, "cancelled")
  assert.equal(settled.code, null)
  assert.equal(settled.reason, "SIGKILL")
})

test("cancel signals the whole process group, not just the leader", async () => {
  const parent = path.join(scratchDir, `tree-parent-${Date.now()}.txt`)
  const grand = path.join(scratchDir, `tree-grand-${Date.now()}.txt`)
  const h = harness(piSpec("tree", parent, grand), { jobId: "job-tree", killGraceMs: 500 })
  await waitFor(() => h.events().some((frame) => frame.kind === "session"))
  h.handle.control(controlFrame("cancel"))
  await waitFor(() => h.settled().length === 1)
  await h.handle.close()
  await waitFor(() => markerText(grand) !== "")
  assert.match(markerText(parent), /parent/)
  assert.match(markerText(grand), /grand/)
  assert.equal((h.settled()[0] as SettledFrame).outcome, "cancelled")
})

test("interrupt sends SIGINT and lets a cooperative worker exit cleanly", async () => {
  const marker = path.join(scratchDir, "interrupt.txt")
  const h = harness(piSpec("quiet", marker), { jobId: "job-interrupt", killGraceMs: 120 })
  await waitFor(() => h.events().some((frame) => frame.kind === "session"))
  h.handle.control(controlFrame("interrupt"))
  await waitFor(() => h.settled().length === 1)
  await h.handle.close()

  assert.match(markerText(marker), /SIGINT/)
  assert.equal((h.settled()[0] as SettledFrame).outcome, "exited")
  assert.equal((h.settled()[0] as SettledFrame).code, 0)
})

test("ping answers with a heartbeat frame and leaves the process alone", async () => {
  const marker = path.join(scratchDir, "ping.txt")
  const h = harness(piSpec("quiet", marker), { jobId: "job-ping", killGraceMs: 120 })
  await waitFor(() => h.events().some((frame) => frame.kind === "session"))
  h.handle.control(controlFrame("ping"))

  const beats = h.events().filter((frame) => frame.kind === "heartbeat")
  assert.equal(beats.length, 1)
  assert.equal(markerText(marker), "")

  await h.handle.close()
})

test("stdin is closed for a worker that never receives frames on it", async () => {
  const h = harness(piSpec("stdin"), { jobId: "job-stdin" })
  await settleAndClose(h)

  const texts = h
    .events()
    .filter((frame) => frame.kind === "text")
    .map((frame) => frame.data.text)
  assert.deepEqual(texts, ["eof:"])
  assert.equal((h.settled()[0] as SettledFrame).code, 0)
})

test("ten thousand stdout lines all arrive with unbroken sequence numbers", async () => {
  const count = 10_000
  const h = harness(piSpec("flood", String(count)), { jobId: "job-flood" })
  await settleAndClose(h)

  const texts = h.events().filter((frame) => frame.kind === "text")
  assert.equal(texts.length, count)
  for (let index = 0; index < texts.length; index += 1) {
    assert.equal((texts[index] as EventFrame).seq, index + 1)
    assert.equal((texts[index] as EventFrame).data.text, `t${index};`)
  }
  assert.equal(h.settled().length, 1)
  assert.equal((h.settled()[0] as SettledFrame).outcome, "exited")
  assert.equal((h.settled()[0] as SettledFrame).code, 0)
})

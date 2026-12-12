import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { after, test } from "node:test"
import {
  WORKER_COMMAND_REJECT_REASONS,
  WORKER_PROTOCOL_VERSION,
  WORKER_STEER_MODES,
  encodeFrame,
  frameVersionError,
  isControlAction,
  isWorkerCommandRejectReason,
  isWorkerSteerMode,
  parseFrame,
  splitFrames,
} from "../../src/ports/worker.ts"
import { WORKER_PROTOCOL } from "../../src/shared/protocol.ts"
import type {
  ControlFrame,
  EventFrame,
  Frame,
  SettledFrame,
  SubmitFrame,
  WorkerAdapter,
  WorkerHandle,
} from "../../src/ports/worker.ts"
import { rmTree } from "../support/scratch.ts"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "../..")
const fixtureFile = path.join(here, "fixtures", "worker-v1-session.jsonl")
const fakeWorker = path.join(repoRoot, "src", "ports", "fake-worker.ts")

const scratch: string[] = []

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

after(async () => {
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

function submitFrame(overrides: Partial<SubmitFrame> = {}): SubmitFrame {
  return {
    v: WORKER_PROTOCOL_VERSION,
    type: "submit",
    jobId: "job-1",
    seq: 1,
    task: "count the files",
    cwd: "/tmp/work",
    session: { dir: "/tmp/work/session", resume: false },
    at: "2026-12-06T07:00:00.000Z",
    ...overrides,
  }
}

function textFrame(text: string, seq = 2): EventFrame {
  return {
    v: WORKER_PROTOCOL_VERSION,
    type: "event",
    jobId: "job-1",
    seq,
    kind: "text",
    at: "2026-12-06T07:00:01.000Z",
    data: { text },
  }
}

function settledFrame(overrides: Partial<SettledFrame> = {}): SettledFrame {
  return {
    v: WORKER_PROTOCOL_VERSION,
    type: "settled",
    jobId: "job-1",
    outcome: "exited",
    code: 0,
    at: "2026-12-06T07:00:02.000Z",
    ...overrides,
  }
}

function controlFrame(overrides: Partial<ControlFrame> = {}): ControlFrame {
  return { v: WORKER_PROTOCOL_VERSION, type: "control", jobId: "job-1", seq: 9, action: "cancel", ...overrides }
}

function framesOf(stdout: string): Frame[] {
  const frames: Frame[] = []
  for (const line of splitFrames(stdout).frames) {
    const frame = parseFrame(line)
    if (frame !== undefined) frames.push(frame)
  }
  return frames
}

interface FakeWorkerOptions {
  script?: string
  env?: Record<string, string>
  writes: string[]
  delayed?: { line: string; delayMs: number }
}

interface FakeWorkerRun {
  frames: Frame[]
  stdout: string
  stderr: string
  code: number | null
}

function runFakeWorker(options: FakeWorkerOptions): Promise<FakeWorkerRun> {
  const args = ["--experimental-strip-types", fakeWorker]
  if (options.script !== undefined) args.push("--script", options.script)
  const child = spawn(process.execPath, args, {
    env: { ...process.env, ...options.env },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk
  })
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk
  })
  child.stdin.on("error", () => undefined)
  for (const line of options.writes) child.stdin.write(line)
  const delayed = options.delayed
  if (delayed !== undefined) {
    setTimeout(() => child.stdin.write(delayed.line), delayed.delayMs)
  }
  return new Promise<FakeWorkerRun>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      reject(new Error(`fake worker never exited; stderr was ${stderr}`))
    }, 15_000)
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ frames: framesOf(stdout), stdout, stderr, code })
    })
  })
}

test("the wire protocol is version two", () => {
  assert.equal(WORKER_PROTOCOL_VERSION, 2)
  assert.equal(WORKER_PROTOCOL, "ctrl-worker-v2")
})

test("the protocol names every steer action, mode and reject reason", () => {
  assert.deepEqual(WORKER_STEER_MODES, ["steer", "follow_up"])
  assert.deepEqual(WORKER_COMMAND_REJECT_REASONS, ["settling", "exited", "not-steerable", "timeout", "rejected"])
  for (const action of ["steer", "follow_up", "abort", "interrupt", "cancel", "ping"] as const) {
    assert.equal(isControlAction(action), true, `${action} must be a control action`)
  }
  assert.equal(isWorkerSteerMode("follow_up"), true)
  assert.equal(isWorkerSteerMode("followUp"), false)
  assert.equal(isWorkerCommandRejectReason("settling"), true)
  assert.equal(isWorkerCommandRejectReason("busy"), false)
})

test("a frame from another protocol version is refused with an explicit version error", () => {
  const line = JSON.stringify({ ...textFrame("hi"), v: 1 })
  assert.equal(parseFrame(line), undefined)
  assert.match(String(frameVersionError(line)), /version 1 is not 2/u)
  assert.equal(frameVersionError(JSON.stringify(textFrame("hi"))), undefined)
  assert.equal(frameVersionError("not json"), undefined)
  assert.equal(frameVersionError(JSON.stringify({ v: 1, type: "hello" })), undefined)
})

test("a steer control frame carries its text, mode, images and queue flag", () => {
  const steer = controlFrame({
    action: "steer",
    text: "stop counting and report",
    mode: "follow_up",
    images: [{ data: "AAAA", mimeType: "image/png" }],
  })
  const abort = controlFrame({ action: "abort", clearQueue: true })
  assert.deepEqual(parseFrame(encodeFrame(steer)), steer)
  assert.deepEqual(parseFrame(encodeFrame(abort)), abort)
  const broken = { ...steer, images: [{ data: 7, mimeType: "image/png" }] }
  assert.equal(parseFrame(JSON.stringify(broken)), undefined)
  const wrongMode = { ...steer, mode: "followUp" }
  assert.equal(parseFrame(JSON.stringify(wrongMode)), undefined)
})

test("a steer event records who steered, how and where it landed", () => {
  const frame: EventFrame = {
    v: WORKER_PROTOCOL_VERSION,
    type: "event",
    jobId: "job-1",
    seq: 4,
    kind: "steer",
    at: "2026-12-06T07:00:03.000Z",
    data: { text: "also count tests", mode: "steer", disposition: "queued", steerId: "local-1" },
  }
  assert.deepEqual(parseFrame(encodeFrame(frame)), frame)
})

test("splitFrames holds an unfinished line as rest and hands it back once LF arrives", () => {
  const first = splitFrames('{"a":1}\n{"b":')
  assert.deepEqual(first.frames, ['{"a":1}'])
  assert.equal(first.rest, '{"b":')

  const second = splitFrames(`${first.rest}2}\n`)
  assert.deepEqual(second.frames, ['{"b":2}'])
  assert.equal(second.rest, "")
})

test("splitFrames strips a carriage return and skips empty or blank lines", () => {
  const split = splitFrames('\r\n{"a":1}\r\n\n   \n{"b":2}\n')
  assert.deepEqual(split.frames, ['{"a":1}', '{"b":2}'])
  assert.equal(split.rest, "")
})

test("splitFrames only breaks on LF, so U+2028 and U+2029 stay inside a JSON string", () => {
  const text = "line\u2028paragraph\u2029end"
  const stream = `${encodeFrame(textFrame(text))}${encodeFrame(textFrame("second", 3))}`
  assert.ok(stream.includes("\u2028"))
  assert.ok(stream.includes("\u2029"))

  const split = splitFrames(stream)
  assert.equal(split.frames.length, 2)
  const first = parseFrame(split.frames[0] as string)
  assert.equal(first?.type, "event")
  assert.equal((first as EventFrame).data.text, text)
})

test("splitFrames returns a line larger than a megabyte whole", () => {
  const text = "x".repeat(1_048_576)
  const split = splitFrames(encodeFrame(textFrame(text)))
  assert.equal(split.frames.length, 1)
  const frame = parseFrame(split.frames[0] as string)
  assert.equal((frame as EventFrame).data.text?.length, text.length)
})

test("parseFrame refuses broken JSON, unknown types and frames missing required fields", () => {
  const lines = [
    "",
    "   ",
    "{",
    "not json",
    "[]",
    "null",
    '"submit"',
    '{"type":"hello"}',
    '{"type":"submit"}',
    '{"type":"submit","jobId":"job-1","seq":1,"task":"t","cwd":"/tmp","at":"2026-12-06T07:00:00.000Z"}',
    '{"type":"submit","jobId":"job-1","seq":-1,"task":"t","cwd":"/tmp","session":{"dir":"/tmp/s","resume":false},"at":"2026-12-06T07:00:00.000Z"}',
    '{"type":"control","jobId":"job-1","seq":2,"action":"restart"}',
    '{"type":"event","jobId":"job-1","seq":2,"kind":"text","at":"2026-12-06T07:00:01.000Z"}',
    '{"type":"event","jobId":"job-1","seq":2,"kind":"shout","at":"2026-12-06T07:00:01.000Z","data":{}}',
    '{"type":"event","jobId":"job-1","seq":2,"kind":"text","data":{"text":"hi"}}',
    '{"type":"settled","jobId":"job-1","outcome":"exited","at":"2026-12-06T07:00:02.000Z"}',
    '{"type":"settled","jobId":"job-1","outcome":"vanished","code":0,"at":"2026-12-06T07:00:02.000Z"}',
  ]
  for (const line of lines) {
    assert.equal(parseFrame(line), undefined, `expected no frame from ${JSON.stringify(line)}`)
  }
})

test("parseFrame tolerates a trailing carriage return and surrounding spaces", () => {
  const frame = textFrame("hi")
  const line = `  ${JSON.stringify(frame)}\r`
  assert.deepEqual(parseFrame(line), frame)
})

test("encodeFrame adds exactly one LF and parseFrame undoes it for every frame type", () => {
  const frames: Frame[] = [
    submitFrame({
      role: "builder",
      model: "workbuddy/deepseek-v4.1-flash",
      provider: "any-endpoint",
      thinking: "max",
      tools: "read,grep",
      systemPromptAppend: "answer in one line",
      limits: { timeoutMs: 900000, maxTurns: 10 },
      meta: { branch: "worker/x" },
    }),
    controlFrame({ reason: "user pressed stop" }),
    textFrame("hi"),
    settledFrame({ usage: { calls: 1, promptTokens: 3 }, session: { dir: "/tmp/work/session", resume: true } }),
  ]
  for (const frame of frames) {
    const encoded = encodeFrame(frame)
    assert.equal(encoded.endsWith("\n"), true)
    assert.equal(encoded.indexOf("\n"), encoded.length - 1)
    assert.deepEqual(parseFrame(encoded), frame)
  }
})

test("the recorded fixture is a legal session that round-trips line by line", async () => {
  const raw = await readFile(fixtureFile, "utf8")
  const split = splitFrames(raw)
  assert.equal(split.rest, "")
  assert.ok(split.frames.length >= 3)

  const frames: Frame[] = []
  for (const line of split.frames) {
    const frame = parseFrame(line)
    assert.notEqual(frame, undefined, `fixture line is not a frame: ${line}`)
    frames.push(frame as Frame)
    assert.equal(encodeFrame(frame as Frame), `${line}\n`)
  }

  assert.equal(frames[0]?.type, "submit")
  assert.equal(frames[frames.length - 1]?.type, "settled")
  const kinds = frames.filter((frame): frame is EventFrame => frame.type === "event").map((frame) => frame.kind)
  assert.deepEqual(kinds, ["session", "thinking", "tool_call", "tool_result", "text", "usage", "log"])

  const submit = frames[0] as SubmitFrame
  assert.equal(submit.session.resume, false)
  assert.equal(submit.role, "builder")
  assert.equal(submit.limits?.timeoutMs, 900000)
  assert.equal(submit.meta?.branch, "worker/fixture")

  const settled = frames[frames.length - 1] as SettledFrame
  assert.equal(settled.outcome, "exited")
  assert.equal(settled.code, 0)
  assert.equal(settled.session?.resume, true)
  assert.equal(settled.usage?.totalTokens, 154)
})

test("an adapter spells out its spawn call and its optional line filters", async () => {
  const adapter: WorkerAdapter = {
    id: "fake",
    spawn: (frame) => ({
      file: "node",
      args: ["fake-worker.ts", "--script", String(frame.meta?.script)],
      env: { FAKE_WORKER_STALL: "1" },
    }),
    parse: (line) => {
      const frame = parseFrame(line)
      return frame === undefined ? undefined : [frame]
    },
    drop: (line) => line.startsWith("#"),
    render: (frame) => (frame.type === "control" ? encodeFrame(frame) : undefined),
  }
  const submit = submitFrame({ meta: { script: "session.jsonl" } })

  assert.deepEqual(adapter.spawn(submit), {
    file: "node",
    args: ["fake-worker.ts", "--script", "session.jsonl"],
    env: { FAKE_WORKER_STALL: "1" },
  })
  assert.deepEqual(adapter.parse?.(encodeFrame(textFrame("hi")).trim()), [textFrame("hi")])
  assert.equal(adapter.parse?.("noise"), undefined)
  assert.equal(adapter.drop?.("# filtered"), true)
  assert.equal(adapter.render?.(controlFrame()), encodeFrame(controlFrame()))
  assert.equal(adapter.render?.(submit), undefined)

  const seen: Frame[] = []
  const handle: WorkerHandle = {
    jobId: "job-1",
    steerable: true,
    submit: (frame) => seen.push(frame),
    control: (frame) => seen.push(frame),
    steer: async () => ({ ok: true, disposition: "queued" }),
    abort: async () => ({ ok: true, disposition: "handled" }),
    onFrame: () => () => undefined,
    close: async () => undefined,
  }
  handle.submit(submit)
  handle.control(controlFrame())
  assert.deepEqual(seen, [submit, controlFrame()])
  assert.deepEqual(await handle.steer({ text: "more" }), { ok: true, disposition: "queued" })
  assert.deepEqual(await handle.abort({ clearQueue: true }), { ok: true, disposition: "handled" })
})

test("the fake worker replays its script under the submitted job id and then exits", async () => {
  const submit = submitFrame({ jobId: "job-replay" })
  const run = await runFakeWorker({ script: fixtureFile, writes: [encodeFrame(submit)] })

  assert.equal(run.code, 0)
  assert.equal(splitFrames(run.stdout).rest, "")
  assert.equal(run.frames.length, 8)
  assert.deepEqual(run.frames.map((frame) => frame.type), [
    "event",
    "event",
    "event",
    "event",
    "event",
    "event",
    "event",
    "settled",
  ])
  for (const frame of run.frames) assert.equal(frame.jobId, "job-replay")

  const settled = run.frames[run.frames.length - 1] as SettledFrame
  assert.equal(settled.outcome, "exited")
  assert.equal(settled.code, 0)
  assert.match(run.stderr, /submit job-replay/)
  assert.equal(run.stderr.includes('{"type"'), false)
})

test("the fake worker replays a submit that arrives in two stdin writes", async () => {
  const encoded = encodeFrame(submitFrame({ jobId: "job-halves" }))
  const run = await runFakeWorker({ script: fixtureFile, writes: [encoded.slice(0, 12), encoded.slice(12)] })

  assert.equal(run.code, 0)
  assert.equal(run.frames.length, 8)
  assert.equal(run.frames[0]?.type, "event")
})

test("the fake worker drops noise on stdin to stderr and still replays", async () => {
  const run = await runFakeWorker({
    script: fixtureFile,
    writes: ["not a frame\n", encodeFrame(submitFrame())],
  })

  assert.equal(run.code, 0)
  assert.equal(run.frames.length, 8)
  assert.match(run.stderr, /dropped unparseable line/)
})

test("without a script the fake worker settles the job on its own", async () => {
  const run = await runFakeWorker({ writes: [encodeFrame(submitFrame({ jobId: "job-empty" }))] })

  assert.equal(run.code, 0)
  assert.deepEqual(run.frames.map((frame) => frame.type), ["settled"])
  const settled = run.frames[0] as SettledFrame
  assert.equal(settled.jobId, "job-empty")
  assert.equal(settled.outcome, "exited")
  assert.equal(settled.code, 0)
})

test("FAKE_WORKER_NO_SETTLED replays the events and exits without a settled frame", async () => {
  const run = await runFakeWorker({
    script: fixtureFile,
    env: { FAKE_WORKER_NO_SETTLED: "1" },
    writes: [encodeFrame(submitFrame({ jobId: "job-nosettled" }))],
  })

  assert.equal(run.code, 0)
  assert.equal(run.frames.length, 7)
  assert.equal(run.frames.some((frame) => frame.type === "settled"), false)
})

test("FAKE_WORKER_EXIT becomes both the process status and a failed outcome", async () => {
  const run = await runFakeWorker({
    env: { FAKE_WORKER_EXIT: "3" },
    writes: [encodeFrame(submitFrame({ jobId: "job-exit" }))],
  })

  assert.equal(run.code, 3)
  const settled = run.frames[0] as SettledFrame
  assert.equal(settled.jobId, "job-exit")
  assert.equal(settled.outcome, "failed")
  assert.equal(settled.code, 3)
})

test("FAKE_WORKER_STALL emits nothing until a cancel arrives, then settles as cancelled", async () => {
  const control = controlFrame({ jobId: "job-stall", action: "cancel", reason: "too slow" })
  const run = await runFakeWorker({
    script: fixtureFile,
    env: { FAKE_WORKER_STALL: "1" },
    writes: [encodeFrame(submitFrame({ jobId: "job-stall" }))],
    delayed: { line: encodeFrame(control), delayMs: 150 },
  })

  assert.equal(run.code, 0)
  assert.deepEqual(run.frames.map((frame) => frame.type), ["settled"])
  const settled = run.frames[0] as SettledFrame
  assert.equal(settled.jobId, "job-stall")
  assert.equal(settled.outcome, "cancelled")
  assert.equal(settled.code, null)
  assert.equal(settled.reason, "too slow")
  assert.match(run.stderr, /stalling on purpose/)
})

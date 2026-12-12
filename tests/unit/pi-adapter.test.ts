import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import {
  encodePiAbort,
  encodePiClearQueue,
  encodePiFollowUp,
  encodePiPrompt,
  encodePiSteer,
  parsePiRpcResponse,
  piAdapter,
  piDrop,
  piParse,
  piRecordType,
  piSpawn,
} from "../../src/workers/pi-adapter.ts"
import { WORKER_PROTOCOL_VERSION, splitFrames } from "../../src/ports/worker.ts"
import type { EventFrame, Frame, SubmitFrame } from "../../src/ports/worker.ts"

const here = path.dirname(fileURLToPath(import.meta.url))
const streamFixture = path.join(here, "fixtures", "pi-json-stream.jsonl")

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

function submitFrame(overrides: Partial<SubmitFrame> = {}): SubmitFrame {
  return {
    v: WORKER_PROTOCOL_VERSION,
    type: "submit",
    jobId: "job-pi",
    seq: 1,
    task: "run echo",
    cwd: "/tmp/work",
    session: { dir: "/tmp/work/pi", resume: false },
    at: "2026-12-06T07:00:00.000Z",
    ...overrides,
  }
}

function fixtureLines(): string[] {
  return splitFrames(readFileSync(streamFixture, "utf8")).frames
}

function parseAll(lines: string[], jobId = "job-pi"): Frame[] {
  const frames: Frame[] = []
  for (const line of lines) frames.push(...piParse(line, jobId))
  return frames
}

function nonDeltaMessageUpdateTypes(lines: string[]): string[] {
  const types: string[] = []
  for (const line of lines) {
    const record = JSON.parse(line) as { type?: string; assistantMessageEvent?: { type?: string } }
    if (record.type !== "message_update") continue
    const nested = record.assistantMessageEvent?.type ?? ""
    if (nested !== "text_delta" && nested !== "thinking_delta") types.push(nested)
  }
  return types
}

test("piSpawn spells out the whole argv and keeps the frozen flag order", () => {
  const spec = piSpawn(
    submitFrame({
      task: "write the failing test",
      provider: "any-endpoint",
      model: "workbuddy/deepseek-v4.1-flash",
      thinking: "high",
      tools: "read,grep",
      systemPromptAppend: "answer in one line",
      session: { dir: "/tmp/work/pi", path: "/tmp/work/pi/s-1.jsonl", resume: true },
    }),
  )

  assert.equal(spec.file, "pi")
  assert.deepEqual(spec.args, [
    "--provider",
    "any-endpoint",
    "--model",
    "workbuddy/deepseek-v4.1-flash",
    "--thinking",
    "high",
    "--mode",
    "rpc",
    "--session-dir",
    "/tmp/work/pi",
    "--session",
    "/tmp/work/pi/s-1.jsonl",
    "--tools",
    "read,grep",
    "--append-system-prompt",
    "answer in one line",
  ])
  assert.equal(spec.args.includes("-p"), false, "the task travels on stdin, not in argv")
})

test("piSpawn omits unset options but always passes --mode rpc and --session-dir", () => {
  const spec = piSpawn(submitFrame({ provider: "", model: "   ", thinking: undefined }))

  assert.deepEqual(spec.args, ["--mode", "rpc", "--session-dir", "/tmp/work/pi"])
})

test("the RPC command encoders write one JSON line per command and keep images", () => {
  const images = [{ data: "AAAA", mimeType: "image/png" }]
  assert.deepEqual(JSON.parse(encodePiPrompt("r1", "count them")), {
    id: "r1",
    type: "prompt",
    message: "count them",
  })
  assert.deepEqual(JSON.parse(encodePiSteer("r2", "stop", images)), {
    id: "r2",
    type: "prompt",
    message: "stop",
    streamingBehavior: "steer",
    images: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
  })
  assert.deepEqual(JSON.parse(encodePiFollowUp("r3", "then this")), {
    id: "r3",
    type: "prompt",
    message: "then this",
    streamingBehavior: "followUp",
  })
  assert.deepEqual(JSON.parse(encodePiAbort("r4")), { id: "r4", type: "abort" })
  assert.deepEqual(JSON.parse(encodePiClearQueue("r5")), { id: "r5", type: "clear_queue" })
  for (const line of [encodePiPrompt("r1", "x"), encodePiAbort("r2")]) {
    assert.equal(line.endsWith("\n"), true)
    assert.equal(line.indexOf("\n"), line.length - 1)
  }
})

test("parsePiRpcResponse keeps the request id, the command, the data and the error", () => {
  const ok = parsePiRpcResponse(
    '{"id":"r1","type":"response","command":"steer","success":true,"data":{"disposition":"queued"}}',
  )
  const failed = parsePiRpcResponse('{"type":"response","command":"abort","success":false,"error":"no run"}')
  const parseError = parsePiRpcResponse('{"type":"response","command":"parse","success":false,"error":"bad"}')

  assert.deepEqual(ok, { id: "r1", command: "steer", success: true, data: { disposition: "queued" } })
  assert.deepEqual(failed, { command: "abort", success: false, error: "no run" })
  assert.equal(parseError?.command, "parse")
  assert.equal(parsePiRpcResponse('{"type":"turn_start"}'), undefined)
  assert.equal(parsePiRpcResponse('{"type":"response"}'), undefined)
  assert.equal(parsePiRpcResponse("not json"), undefined)
  assert.equal(piRecordType('{"type":"agent_settled"}'), "agent_settled")
  assert.equal(piRecordType("not json"), undefined)
})

test("piParse surfaces a failed rpc response as an error event and swallows a success", () => {
  const refused = piParse('{"id":"r1","type":"response","command":"steer","success":false,"error":"streaming"}', "job-pi")
  const accepted = piParse('{"id":"r2","type":"response","command":"steer","success":true}', "job-pi")

  assert.equal((refused[0] as EventFrame).kind, "error")
  assert.match(String((refused[0] as EventFrame).data.text), /pi steer: streaming/u)
  assert.deepEqual(accepted, [])
})

test("piSpawn only resumes with a session path and honours an explicit pi binary", () => {
  const spec = piSpawn(
    submitFrame({ session: { dir: "/tmp/work/pi", resume: true } }),
    "/usr/local/bin/pi",
  )

  assert.equal(spec.file, "/usr/local/bin/pi")
  assert.equal(spec.args.includes("--session"), false)
  assert.deepEqual(spec.args.slice(-2), ["--session-dir", "/tmp/work/pi"])
})

test("piParse turns the recorded stream into one frame per meaningful line", () => {
  const lines = fixtureLines()
  const frames = parseAll(lines)

  assert.deepEqual(
    frames.map((frame) => (frame.type === "event" ? frame.kind : frame.type)),
    [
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
    ],
  )

  for (const frame of frames) {
    assert.equal(frame.type, "event")
    const event = frame as EventFrame
    assert.equal(event.v, WORKER_PROTOCOL_VERSION)
    assert.equal(event.jobId, "job-pi")
    assert.equal(event.seq, 0)
    assert.match(event.at, ISO_UTC)
  }

  const text = frames
    .filter((frame): frame is EventFrame => frame.type === "event" && frame.kind === "text")
    .map((frame) => frame.data.text ?? "")
    .join("")
  assert.equal(text, "The command printed `hello-ctrl`.")

  const usages = frames
    .filter((frame): frame is EventFrame => frame.type === "event" && frame.kind === "usage")
    .map((frame) => frame.data.usage)
  assert.deepEqual(usages[0], {
    promptTokens: 12939,
    completionTokens: 40,
    cachedTokens: 5504,
    totalTokens: 18483,
    costUsd: 0,
    model: "workbuddy/deepseek-v4.1-flash",
  })
  assert.equal(usages[1]?.promptTokens, 196)
  assert.equal(usages[1]?.totalTokens, 18509)

  const session = frames[0] as EventFrame
  const header = session.data.message as { id: string; cwd: string }
  assert.equal(header.id, "01a1f8d8-0edc-7252-ad28-829ad5bfd19d")
  assert.equal(header.cwd, "/private/tmp")

  const toolCall = frames.find((frame): frame is EventFrame => frame.type === "event" && frame.kind === "tool_call")
  assert.equal(toolCall?.data.toolName, "bash")
  assert.equal(toolCall?.data.toolCallId, "call_00_ET_E9EAZ4ikWI46tavB6CQG9180")
  assert.deepEqual(toolCall?.data.args, { command: "echo hello-ctrl" })

  const toolResult = frames.find(
    (frame): frame is EventFrame => frame.type === "event" && frame.kind === "tool_result",
  )
  assert.equal(toolResult?.data.isError, false)
  assert.equal(toolResult?.data.durationMs, 6)
  assert.deepEqual(toolResult?.data.result, {
    content: [{ type: "text", text: "hello-ctrl\n" }],
    structuredContent: { output: "hello-ctrl\n", truncated: false, exit_code: 0, wall_time_seconds: 0 },
  })
})

test("piParse never turns agent_settled into a settled frame", () => {
  const frames = parseAll(fixtureLines())
  assert.equal(
    frames.some((frame) => frame.type === "settled"),
    false,
  )
  const last = frames[frames.length - 1] as EventFrame
  assert.equal(last.kind, "turn_end")
})

test("piParse records agent_end as a turn only when no retry follows", () => {
  const noRetry = piParse('{"type":"agent_end","messages":[],"willRetry":false}', "job-pi")
  const absentRetry = piParse('{"type":"agent_end","messages":[]}', "job-pi")
  const retrying = piParse('{"type":"agent_end","messages":[],"willRetry":true}', "job-pi")
  const settled = piParse('{"type":"agent_settled","aborted":false}', "job-pi")
  const aborted = piParse('{"type":"agent_settled","aborted":true}', "job-pi")

  assert.deepEqual(noRetry.map((frame) => (frame as EventFrame).kind), ["turn_end"])
  assert.deepEqual(absentRetry.map((frame) => (frame as EventFrame).kind), ["turn_end"])
  assert.deepEqual(retrying, [])
  assert.deepEqual(settled.map((frame) => (frame as EventFrame).kind), ["turn_end"])
  assert.deepEqual(aborted.map((frame) => (frame as EventFrame).kind), ["turn_end"])
})

test("piParse maps thinking deltas and turn_end messages", () => {
  const thinking = piParse(
    '{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"weigh it"}}',
    "job-pi",
  )
  const turnEnd = piParse('{"type":"turn_end","message":{"role":"assistant"},"toolResults":[]}', "job-pi")

  assert.deepEqual((thinking[0] as EventFrame).data, { text: "weigh it" })
  assert.equal((thinking[0] as EventFrame).kind, "thinking")
  assert.equal((turnEnd[0] as EventFrame).kind, "turn_end")
  assert.deepEqual((turnEnd[0] as EventFrame).data, { message: { role: "assistant" } })
})

test("piParse sends every non-JSON stdout line to a log frame", () => {
  const frames = piParse("ctrl: something went sideways", "job-pi")
  const empty = piParse("   ", "job-pi")
  const broken = piParse('{"type":', "job-pi")
  const scalar = piParse("42", "job-pi")

  assert.deepEqual((frames[0] as EventFrame).kind, "log")
  assert.deepEqual((frames[0] as EventFrame).data, { text: "ctrl: something went sideways" })
  assert.equal((empty[0] as EventFrame).kind, "log")
  assert.equal((broken[0] as EventFrame).kind, "log")
  assert.equal((scalar[0] as EventFrame).kind, "log")
})

test("piParse ignores message_end without usage and every unknown event type", () => {
  const user = piParse('{"type":"message_end","message":{"role":"user","content":"hi"}}', "job-pi")
  const toolResult = piParse('{"type":"message_end","message":{"role":"toolResult","content":[]}}', "job-pi")
  const partialTool = piParse('{"type":"tool_execution_update","toolCallId":"c1"}', "job-pi")
  const queue = piParse('{"type":"queue_update","steering":[],"followUp":[]}', "job-pi")

  assert.deepEqual(user, [])
  assert.deepEqual(toolResult, [])
  assert.deepEqual(partialTool, [])
  assert.deepEqual(queue, [])
})

test("piDrop only drops message_update lines that carry no delta at all", () => {
  const lines = fixtureLines()
  const expected = nonDeltaMessageUpdateTypes(lines)
  assert.ok(expected.length > 0)

  for (const line of lines) {
    const record = JSON.parse(line) as { type?: string; assistantMessageEvent?: { type?: string } }
    const dropped = piDrop(line)
    if (record.type !== "message_update") {
      assert.equal(dropped, false, `expected to keep ${line.slice(0, 60)}`)
      continue
    }
    const nested = record.assistantMessageEvent?.type ?? ""
    const delta = nested === "text_delta" || nested === "thinking_delta"
    assert.equal(dropped, !delta, `unexpected drop verdict for ${line.slice(0, 60)}`)
  }

  assert.equal(piDrop('{"type":"message_update"}'), true)
  assert.equal(piDrop('{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"x"}}'), false)
  assert.equal(
    piDrop('{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"x"}}'),
    false,
  )
  assert.equal(piDrop("plain text"), false)
  assert.equal(piDrop('{"type":"turn_start"}'), false)
})

test("every line the fixture drop rule keeps still parses to a frame", () => {
  const lines = fixtureLines()
  for (const line of lines) {
    if (piDrop(line)) continue
    const frames = piParse(line, "job-pi")
    const record = JSON.parse(line) as { type?: string; assistantMessageEvent?: { type?: string } }
    if (record.type === "message_update") assert.equal(frames.length, 1, line.slice(0, 60))
  }
})

test("piAdapter binds the job id so an adapter can be handed to a supervisor", () => {
  const adapter = piAdapter("job-bound")
  const frame = adapter.parse?.('{"type":"turn_start"}')
  const dropped = adapter.drop?.('{"type":"message_update","assistantMessageEvent":{"type":"text_start"}}')

  assert.equal(adapter.id, "pi")
  assert.equal((frame?.[0] as EventFrame).jobId, "job-bound")
  assert.equal((frame?.[0] as EventFrame).kind, "turn_start")
  assert.equal(dropped, true)
  assert.deepEqual(adapter.spawn?.(submitFrame()), {
    file: "pi",
    args: ["--mode", "rpc", "--session-dir", "/tmp/work/pi"],
  })
})

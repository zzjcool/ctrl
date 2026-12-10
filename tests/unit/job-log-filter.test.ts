import assert from "node:assert/strict"
import { closeSync, openSync, statSync, utimesSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { after, test } from "node:test"
import {
  LOG_FILTER_MODULE,
  LOG_HEARTBEAT_MS,
  LogFilter,
  filterLogText,
  isDroppedLogLine,
  logEventType,
  logFilterArgv,
  touchLogFile,
} from "../../src/jobs/log-filter.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { MAX_OUTPUT_CHARS, jobPaths, readJob, readJobLog, readJobLogRaw } from "../../src/jobs/store.ts"

process.env.CTRL_WORKER_PROTOCOL = "pi-json"

const scratch: string[] = []

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

after(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true })
})

function jsonLine(event: Record<string, unknown>): string {
  return JSON.stringify(event)
}

function jsonl(events: Record<string, unknown>[]): string {
  return `${events.map(jsonLine).join("\n")}\n`
}

const KEPT_EVENT_TYPES = [
  "session",
  "agent_start",
  "agent_end",
  "agent_settled",
  "turn_start",
  "turn_end",
  "message_start",
  "message_end",
  "assistant_message",
  "tool_call",
  "tool_result",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "error",
  "fatal",
  "thinking",
  "thinking_delta",
  "queue_update",
  "compaction_start",
  "compaction_end",
  "entry_appended",
  "session_info_changed",
  "thinking_level_changed",
  "auto_retry_start",
  "auto_retry_end",
  "summarization_retry_scheduled",
  "summarization_retry_attempt_start",
  "summarization_retry_finished",
  "bash_execution_update",
  "extension_error",
]

test("a mixed worker stream loses its message_update deltas and keeps the answer and the error", () => {
  const events: Record<string, unknown>[] = [
    { type: "session", id: "s" },
    { type: "turn_start" },
    { type: "message_start", message: { role: "assistant", content: [] } },
    { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "let me think" } },
    { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "he" } },
    { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "llo" } },
    { type: "assistant_message", message: { role: "assistant", content: [{ type: "text", text: "hello" }] } },
    { type: "error", message: "the provider went away" },
    { type: "turn_end" },
  ]
  const streamed = jsonl(events)

  const filtered = filterLogText(streamed)

  assert.ok(!filtered.includes("message_update"), `the deltas are gone: ${filtered}`)
  const lines = filtered.trimEnd().split("\n")
  assert.equal(lines.length, 6, `six events survive, got ${lines.length}`)
  assert.deepEqual(
    lines.map((line) => logEventType(line)),
    ["session", "turn_start", "message_start", "assistant_message", "error", "turn_end"],
  )
  assert.match(filtered, /"text":"hello"/)
  assert.match(filtered, /the provider went away/)
  assert.equal(filtered, `${streamed.split("\n").slice(0, 3).join("\n")}\n${jsonl(events.slice(6))}`)
})

test("only message_update is dropped: every other event type comes through byte for byte", () => {
  const events = KEPT_EVENT_TYPES.map((type) => ({ type, payload: `${type}-payload` }))
  const streamed = jsonl(events)

  const filtered = filterLogText(streamed)

  assert.equal(filtered, streamed, "nothing but message_update may be touched")
  const lines = filtered.trimEnd().split("\n")
  assert.equal(lines.length, KEPT_EVENT_TYPES.length)
  assert.deepEqual(
    lines.map((line) => logEventType(line)),
    KEPT_EVENT_TYPES,
    "every kept type is still there, in order",
  )
  for (const type of KEPT_EVENT_TYPES) {
    assert.equal(isDroppedLogLine(jsonLine({ type })), false, `${type} must never be dropped`)
  }
  assert.equal(isDroppedLogLine(jsonLine({ type: "message_update" })), true)
})

test("the drop test reads the event type field, so payload text cannot smuggle an event out or in", () => {
  const answer = {
    type: "assistant_message",
    message: {
      role: "assistant",
      content: [{ type: "text", text: 'we write a {"type":"message_update"} event for every delta' }],
    },
  }
  const delta = {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: '"type":"assistant_message" and "type":"error"' },
  }
  const plain = "ctrl: the worker printed the word message_update on a plain line"

  const filtered = filterLogText(`${jsonLine(answer)}\n${jsonLine(delta)}\n${plain}\n`)

  assert.equal(
    filtered,
    `${jsonLine(answer)}\n${plain}\n`,
    "an event is classified by its own type field, never by a substring of the line",
  )
  assert.match(filtered, /message_update/)
  assert.ok(!filtered.includes('"type":"message_update"'))
})

test("lines streamed in pieces are only judged once they are complete", () => {
  const filter = new LogFilter()
  const delta = `${jsonLine({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x" } })}\n`
  const answer = `${jsonLine({ type: "assistant_message", message: { role: "assistant", content: [] } })}\n`

  assert.equal(filter.push(delta.slice(0, 12)), "", "an unfinished line is not written yet")
  assert.equal(filter.push(delta.slice(12)), "", "the finished delta is dropped whole")
  assert.equal(filter.dropped, 1)

  const half = answer.slice(0, 20)
  assert.equal(filter.push(half), "")
  assert.equal(filter.push(answer.slice(20)), answer, "a split kept line is written intact, once")
  assert.equal(filter.dropped, 1)

  assert.equal(filter.push('{"type":"turn_end"'), "")
  assert.equal(filter.flush(), '{"type":"turn_end"', "a trailing unfinished line is never invented or lost")
})

test("a dropped delta still keeps the log file fresh, so a streaming worker is not mistaken for a stalled one", async () => {
  const home = await scratchDir("ctrl-logbeat-")
  const file = path.join(home, "out.log")
  const fd = openSync(file, "a")
  try {
    const past = new Date(Date.now() - 3_600_000)
    utimesSync(file, past, past)
    const before = statSync(file).mtimeMs

    touchLogFile(fd, Date.now())

    const after = statSync(file)
    assert.ok(after.mtimeMs > before + 60_000, "the heartbeat moves the mtime forward")
    assert.equal(after.size, 0, "it does not spend a single byte of the log")
  } finally {
    closeSync(fd)
  }
  assert.ok(LOG_HEARTBEAT_MS > 0)
})

test("a job that only streams deltas keeps its log warm without growing it", async () => {
  const home = await scratchDir("ctrl-loglive-")
  const fakePi = path.join(home, "pi")
  await writeFile(
    fakePi,
    [
      "#!/bin/sh",
      "i=0",
      'while [ "$i" -lt 60 ]; do',
      `  printf '%s\\n' '${jsonLine({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "deep thought" } })}'`,
      "  i=$((i+1))",
      "  sleep 0.05",
      "done",
      "",
    ].join("\n"),
    { mode: 0o755 },
  )
  const logPath = path.join(home, "stream.log")
  const past = new Date(Date.now() - 3_600_000)
  await writeFile(logPath, "")
  utimesSync(logPath, past, past)

  const fd = openSync(logPath, "a")
  const child = spawn(process.execPath, logFilterArgv(fakePi, []), {
    detached: true,
    stdio: ["ignore", fd, fd],
  })
  closeSync(fd)
  child.unref()

  try {
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    const live = statSync(logPath)
    assert.equal(live.size, 0, "the delta stream wrote no bytes at all")
    assert.ok(
      Date.now() - live.mtimeMs < 5 * LOG_HEARTBEAT_MS,
      `the mtime stays fresh (${Math.round(Date.now() - live.mtimeMs)}ms old)`,
    )
  } finally {
    process.kill(-(child.pid as number), "SIGKILL")
  }
})

test("the filter is the job's own writer, so pi never writes out.log directly", () => {
  const argv = logFilterArgv("/usr/bin/pi", ["-p", "count the .ts files", "--mode", "json"])

  assert.deepEqual(argv, [
    LOG_FILTER_MODULE,
    "/usr/bin/pi",
    "-p",
    "count the .ts files",
    "--mode",
    "json",
  ])
  assert.ok(LOG_FILTER_MODULE.endsWith(path.join("src", "jobs", "log-filter.ts")))
  assert.equal(statSync(LOG_FILTER_MODULE).isFile(), true)
})

test("a real job writes a filtered out.log: deltas gone, the answer and the failure kept", async () => {
  const home = await scratchDir("ctrl-logjob-")
  const work = await scratchDir("ctrl-logjob-work-")
  const fakePi = path.join(home, "pi")
  await writeFile(
    fakePi,
    [
      "#!/bin/sh",
      `printf '%s\\n' '${jsonLine({ type: "session", id: "s" })}'`,
      `printf '%s\\n' '${jsonLine({ type: "turn_start" })}'`,
      `printf '%s\\n' '${jsonLine({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "he" } })}'`,
      `printf '%s\\n' '${jsonLine({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "llo" } })}'`,
      `printf '%s\\n' '${jsonLine({ type: "tool_call", toolName: "bash", args: { command: "ls" } })}'`,
      `printf '%s\\n' '${jsonLine({ type: "tool_result", toolName: "bash", result: "a.ts" })}'`,
      `printf '%s\\n' '${jsonLine({ type: "assistant_message", message: { role: "assistant", content: [{ type: "text", text: "two files" }] } })}'`,
      `printf '%s\\n' '${jsonLine({ type: "error", message: "the provider went away" })}'`,
      `printf '%s\\n' '${jsonLine({ type: "turn_end" })}'`,
      "exit 9",
      "",
    ].join("\n"),
    { mode: 0o755 },
  )
  const runner = new JobRunner({ agentHome: home, piBin: fakePi, model: "test-model", thinking: "max" })
  const reply = runner.delegate({ task: "list the files" }, work)
  const id = reply.id as string
  assert.equal(reply.ok, true, reply.output)

  const deadline = Date.now() + 15_000
  for (;;) {
    const job = readJob(home, id)
    if (job !== undefined && job.state !== "running") break
    if (Date.now() > deadline) throw new Error(`the job never finished: ${JSON.stringify(readJob(home, id))} (${reply.output})`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }

  const job = readJob(home, id)
  assert.equal(job?.state, "failed")
  assert.equal(job?.code, 9, "the worker's exit code survives the filter")

  const raw = readJobLogRaw(home, id)
  assert.ok(!raw.includes('"type":"message_update"'), `no deltas on disk: ${raw}`)
  assert.ok(!raw.includes('"type": "message_update"'), `no deltas on disk: ${raw}`)
  assert.deepEqual(
    raw
      .trimEnd()
      .split("\n")
      .map((line) => logEventType(line)),
    ["session", "turn_start", "tool_call", "tool_result", "assistant_message", "error", "turn_end"],
  )
  assert.match(raw, /two files/)
  assert.match(raw, /the provider went away/)
  assert.equal(statSync(jobPaths(home, id).logPath).isFile(), true)
})

test("the tail reader is unaffected by the filtering: a shorter log still reads back exactly", async () => {
  const home = await scratchDir("ctrl-logread-")
  const id = "20260101T000000Z-read01"
  const dir = jobPaths(home, id).dir
  await mkdir(dir, { recursive: true })

  const deltas = Array.from({ length: 40 }, (_, index) => ({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: `chunk ${index}` },
  }))
  const kept = [
    { type: "turn_start" },
    { type: "assistant_message", message: { role: "assistant", content: [{ type: "text", text: "the answer" }] } },
    { type: "error", message: "the provider went away" },
    { type: "turn_end" },
  ]
  const filtered = filterLogText(jsonl([...kept.slice(0, 1), ...deltas, ...kept.slice(1)]))
  await writeFile(jobPaths(home, id).logPath, filtered)

  const full = readJobLog(home, id, { full: true })
  assert.equal(full.text, filtered, "the whole filtered log reads back unchanged")
  assert.equal(full.truncated, false)

  const tail = readJobLog(home, id, { lines: 2 })
  assert.equal(tail.text, kept.slice(2).map(jsonLine).join("\n"), "the tail is the last two kept events")
  assert.ok(!tail.text.includes("message_update"))
  assert.equal(readJobLogRaw(home, id).trimEnd(), filtered.trimEnd())
})

test("a filtered log that is still too big is read from its tail without trouble", async () => {
  const home = await scratchDir("ctrl-logbig-")
  const id = "20260101T000000Z-big001"
  await mkdir(jobPaths(home, id).dir, { recursive: true })

  const deltas = Array.from({ length: 4_000 }, (_, index) => ({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: `${index} ${"x".repeat(200)}` },
  }))
  const filler = Array.from({ length: 400 }, (_, index) => ({ type: "tool_execution_update", delta: `${index} ${"y".repeat(400)}` }))
  const kept = { type: "assistant_message", message: { role: "assistant", content: [{ type: "text", text: "the answer" }] } }
  const filtered = filterLogText(jsonl([...filler, ...deltas, kept]))
  await writeFile(jobPaths(home, id).logPath, filtered)

  const started = Date.now()
  const log = readJobLog(home, id, { full: true })
  const elapsed = Date.now() - started

  assert.ok(elapsed < 500, `reading the filtered log took ${elapsed}ms`)
  assert.equal(log.text.length, MAX_OUTPUT_CHARS)
  assert.equal(log.truncated, true)
  assert.match(log.text, /the answer/)
  assert.ok(!log.text.includes('"type":"message_update"'))
})

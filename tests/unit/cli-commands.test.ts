import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { runAbortCommand } from "../../src/cli/commands/abort.ts"
import { runCountsCommand } from "../../src/cli/commands/counts.ts"
import { runJobsListCommand, runJobsShowCommand, runJobsStopCommand } from "../../src/cli/commands/jobs.ts"
import { runLogCommand } from "../../src/cli/commands/log.ts"
import { runSayCommand } from "../../src/cli/commands/say.ts"
import { runStatusCommand } from "../../src/cli/commands/status.ts"
import type { ClientOptions } from "../../src/cli/http.ts"
import { startStub } from "../support/cli-stub.ts"
import type { StubReply, StubServer } from "../support/cli-stub.ts"

const JOB_ID = "20260101T000000Z-aaaa"

const DETAIL = {
  agent: "cli",
  session: { model: "fake/model", cwd: "/work", eventCount: 12, uptimeSeconds: 125 },
  turn: { running: true, phase: "tool", tool: "bash", startedAt: "2026-01-01T00:00:00.000Z" },
  memory: { memories: 7, focusOpen: 3 },
  proposals: { open: 2 },
  jobs: { running: 1, max: 3 },
}

const EVENTS = {
  events: [
    { seq: 1, type: "session_created", data: { cwd: "/work", model: "fake/model" } },
    { seq: 2, type: "user_message", data: { text: "hello" } },
    { seq: 3, type: "assistant_message", data: { text: "hi", toolCalls: [{ callId: "c1", name: "bash", args: {} }] } },
    { seq: 4, type: "tool_call", data: { callId: "c1", name: "bash", args: { cmd: "ls" } } },
    { seq: 5, type: "tool_result", data: { callId: "c1", name: "bash", ok: true, output: "a.txt" } },
    { seq: 6, type: "assistant_pending", data: { model: "fake/model", step: 2 } },
  ],
  total: 6,
  since: 1,
  turn: { running: false },
  read: "full",
}

const JOBS = {
  jobs: [
    {
      id: JOB_ID,
      state: "running",
      task: "do the thing",
      startedAt: "2026-01-01T00:00:00.000Z",
      elapsedMs: 65_000,
      queuedMs: 40,
      code: null,
      focusId: "f1",
      output: "working",
    },
    {
      id: "20260101T000001Z-bbbb",
      state: "exited",
      task: "already done",
      startedAt: "2026-01-01T00:01:00.000Z",
      elapsedMs: 3_000,
      queuedMs: null,
      code: 0,
      focusId: null,
      output: "done",
    },
  ],
}

const JOB_DETAIL = {
  job: {
    id: JOB_ID,
    state: "running",
    task: "do the thing",
    startedAt: "2026-01-01T00:00:00.000Z",
    elapsedMs: 65_000,
    queuedMs: null,
    code: null,
    focusId: null,
    output: "line3",
  },
  log: "line1\nline2\nline3",
  lines: 3,
  truncated: false,
  tail: "line1\nline2\nline3",
  offset: 0,
  hasMore: false,
}

const COUNTS = {
  focus: { count: 3, known: true },
  workers: { count: 1, known: true },
  changes: { count: 0, known: true },
  memories: { count: 12, known: true },
}

const routes: Record<string, StubReply> = {
  "/api/v1/agent": { status: 200, body: DETAIL },
  "/api/v1/agent/events": { status: 200, body: EVENTS },
  "/api/v1/agent/messages": { status: 202, body: { accepted: true, seq: 7, pending: 1, running: true, deduped: false } },
  "/api/v1/agent/abort": { status: 200, body: { aborted: true } },
  "/api/v1/counts": { status: 200, body: COUNTS },
  "/api/v1/jobs": { status: 200, body: JOBS },
  [`/api/v1/jobs/${JOB_ID}`]: { status: 200, body: JOB_DETAIL },
  [`/api/v1/jobs/${JOB_ID}/stop`]: { status: 200, body: { stopped: true, id: JOB_ID } },
}

let server: StubServer

before(async () => {
  server = await startStub((request) => routes[request.path])
})

after(async () => {
  await server.close()
})

interface Collected {
  options: ClientOptions
  lines: string[]
  errors: string[]
}

function client(json = false): Collected {
  const lines: string[] = []
  const errors: string[] = []
  return {
    lines,
    errors,
    options: {
      host: server.host,
      port: server.port,
      json,
      out: (line: string) => lines.push(line),
      err: (line: string) => errors.push(line),
      env: {},
      token: null,
    },
  }
}

function parseJsonLines(lines: readonly string[]): unknown {
  return JSON.parse(lines.join("\n"))
}

test("ctrl status reads the agent and prints model, turn, focus and jobs", async () => {
  const run = client()
  assert.equal(await runStatusCommand(run.options), 0)
  assert.deepEqual(run.errors, [])
  assert.deepEqual(
    run.lines.join("\n"),
    [
      "cli — fake/model",
      "  turn: running (phase tool, tool bash since 2026-01-01T00:00:00.000Z)",
      "  focus: 3 open   jobs: 1/3 running   changes: 2 open",
      "  memories: 7",
      "  workspace: /work",
      "  uptime: 2m5s",
    ].join("\n"),
  )
})

test("ctrl status --json prints the response unchanged", async () => {
  const run = client(true)
  assert.equal(await runStatusCommand(run.options), 0)
  assert.deepEqual(parseJsonLines(run.lines), DETAIL)
})

test("ctrl log asks for the conversation view with a tail and renders one line per event", async () => {
  const run = client()
  assert.equal(await runLogCommand({ ...run.options, tail: 20 }), 0)
  assert.deepEqual(
    run.lines.join("\n"),
    [
      "1 session opened in /work with fake/model",
      "2 user: hello",
      "3 assistant: hi (+1 tool call)",
      '4 tool bash {"cmd":"ls"}',
      "5 tool bash ok: a.txt",
      "6 pending fake/model step 2",
    ].join("\n"),
  )
  assert.equal(server.requests.at(-1)?.url, "/api/v1/agent/events?view=conversation&tail=20")
})

test("ctrl log --json prints the response unchanged and asks the same tail of the cards view", async () => {
  const run = client(true)
  assert.equal(await runLogCommand({ ...run.options, tail: 2 }), 0)
  assert.deepEqual(parseJsonLines(run.lines), EVENTS)
  assert.equal(server.requests.at(-1)?.url, "/api/v1/agent/events?view=cards&tail=2")
})

test("ctrl say posts the text and reports the seq it landed on", async () => {
  const run = client()
  assert.equal(await runSayCommand({ ...run.options, text: "hello world" }), 0)
  assert.deepEqual(run.lines, ["said 11 chars — seq 7 queued behind the running turn, 1 pending"])
  const recorded = server.requests.at(-1)
  assert.equal(recorded?.method, "POST")
  assert.equal(recorded?.path, "/api/v1/agent/messages")
  assert.deepEqual(JSON.parse(recorded?.body ?? ""), { text: "hello world" })
})

test("ctrl say --json prints the accepted reply", async () => {
  const run = client(true)
  assert.equal(await runSayCommand({ ...run.options, text: "hi" }), 0)
  assert.deepEqual(parseJsonLines(run.lines), { accepted: true, seq: 7, pending: 1, running: true, deduped: false })
})

test("ctrl abort says whether a turn was running", async () => {
  const run = client()
  assert.equal(await runAbortCommand(run.options), 0)
  assert.deepEqual(run.lines, ["turn aborted"])
  assert.equal(server.requests.at(-1)?.method, "POST")
  assert.equal(server.requests.at(-1)?.path, "/api/v1/agent/abort")
  routes["/api/v1/agent/abort"] = { status: 200, body: { aborted: false } }
  try {
    const idle = client()
    assert.equal(await runAbortCommand(idle.options), 0)
    assert.deepEqual(idle.lines, ["nothing to abort"])
  } finally {
    routes["/api/v1/agent/abort"] = { status: 200, body: { aborted: true } }
  }
})

test("ctrl abort --json prints the reply", async () => {
  const run = client(true)
  assert.equal(await runAbortCommand(run.options), 0)
  assert.deepEqual(parseJsonLines(run.lines), { aborted: true })
})

test("ctrl jobs ls lists every job and filters one state", async () => {
  const all = client()
  assert.equal(await runJobsListCommand(all.options), 0)
  assert.deepEqual(
    all.lines.join("\n"),
    [
      "20260101T000000Z-aaaa  running     1m5s  do the thing  focus f1",
      "20260101T000001Z-bbbb  exited        3s  already done",
    ].join("\n"),
  )
  const exited = client()
  assert.equal(await runJobsListCommand({ ...exited.options, state: "exited" }), 0)
  assert.deepEqual(exited.lines, ["20260101T000001Z-bbbb  exited       3s  already done"])
  const none = client()
  assert.equal(await runJobsListCommand({ ...none.options, state: "killed" }), 0)
  assert.deepEqual(none.lines, ["no jobs in state killed"])
})

test("ctrl jobs ls --json prints the response unchanged", async () => {
  const run = client(true)
  assert.equal(await runJobsListCommand(run.options), 0)
  assert.deepEqual(parseJsonLines(run.lines), JOBS)
})

test("ctrl jobs show prints the job and the tail of its output", async () => {
  const run = client()
  assert.equal(await runJobsShowCommand({ ...run.options, id: JOB_ID, lines: 2 }), 0)
  assert.deepEqual(
    run.lines.join("\n"),
    [
      `${JOB_ID} — running`,
      "  task: do the thing",
      "  started: 2026-01-01T00:00:00.000Z   elapsed: 1m5s   code: -",
      "  log: last 2 of 3 lines",
      "    line2",
      "    line3",
    ].join("\n"),
  )
  assert.equal(server.requests.at(-1)?.path, `/api/v1/jobs/${JOB_ID}`)
})

test("ctrl jobs show --json prints the response unchanged", async () => {
  const run = client(true)
  assert.equal(await runJobsShowCommand({ ...run.options, id: JOB_ID }), 0)
  assert.deepEqual(parseJsonLines(run.lines), JOB_DETAIL)
})

test("ctrl jobs stop posts to the stop endpoint", async () => {
  const run = client()
  assert.equal(await runJobsStopCommand({ ...run.options, id: JOB_ID }), 0)
  assert.deepEqual(run.lines, [`stopped ${JOB_ID}`])
  const recorded = server.requests.at(-1)
  assert.equal(recorded?.method, "POST")
  assert.equal(recorded?.path, `/api/v1/jobs/${JOB_ID}/stop`)
})

test("ctrl jobs stop reports a job that was already finished", async () => {
  routes[`/api/v1/jobs/${JOB_ID}/stop`] = { status: 200, body: { stopped: false, id: JOB_ID, state: "exited" } }
  try {
    const run = client()
    assert.equal(await runJobsStopCommand({ ...run.options, id: JOB_ID }), 0)
    assert.deepEqual(run.lines, [`${JOB_ID} is not running (state exited)`])
  } finally {
    routes[`/api/v1/jobs/${JOB_ID}/stop`] = { status: 200, body: { stopped: true, id: JOB_ID } }
  }
})

test("ctrl counts prints the four readings and a ? where one is unknown", async () => {
  const run = client()
  assert.equal(await runCountsCommand(run.options), 0)
  assert.deepEqual(run.lines, ["focus 3   workers 1   changes 0   memories 12"])
  routes["/api/v1/counts"] = {
    status: 200,
    body: { ...COUNTS, workers: { count: null, known: false } },
  }
  try {
    const unknown = client()
    assert.equal(await runCountsCommand(unknown.options), 0)
    assert.deepEqual(unknown.lines, ["focus 3   workers ?   changes 0   memories 12"])
  } finally {
    routes["/api/v1/counts"] = { status: 200, body: COUNTS }
  }
})

test("ctrl counts --json prints the response unchanged", async () => {
  const run = client(true)
  assert.equal(await runCountsCommand(run.options), 0)
  assert.deepEqual(parseJsonLines(run.lines), COUNTS)
})

test("a server error becomes one line on stderr and exit code 1", async () => {
  routes["/api/v1/agent"] = { status: 500, body: { error: "memory database unavailable" } }
  try {
    const run = client()
    assert.equal(await runStatusCommand(run.options), 1)
    assert.deepEqual(run.lines, [])
    assert.deepEqual(run.errors, ["ctrl: GET /api/v1/agent failed with 500: memory database unavailable"])
  } finally {
    routes["/api/v1/agent"] = { status: 200, body: DETAIL }
  }
})

test("an unreachable server is reported, not thrown", async () => {
  const gone = await startStub(() => ({ status: 200, body: {} }))
  await gone.close()
  const run = client()
  assert.equal(await runStatusCommand({ ...run.options, port: gone.port }), 1)
  assert.equal(run.errors.length, 1)
  assert.match(run.errors[0] ?? "", /^ctrl: GET http:\/\/127\.0\.0\.1:\d+\/api\/v1\/agent failed: /u)
})

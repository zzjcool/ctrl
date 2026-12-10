import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { USAGE, UsageError, parseArgs, runCommand } from "../../src/cli/index.ts"
import type { Mode } from "../../src/cli/flags.ts"
import { API_ROOT } from "../../src/shared/protocol.ts"
import { startStub } from "../support/cli-stub.ts"
import type { StubServer } from "../support/cli-stub.ts"

interface ParityRow {
  capability: string
  mode: Mode
  argv: string[]
  usage: string
  method: string
  path: string
}

const JOB_ID = "20260101T000000Z-aaaa"

const TABLE: ParityRow[] = [
  {
    capability: "agent detail",
    mode: "status",
    argv: ["status"],
    usage: "ctrl status",
    method: "GET",
    path: `${API_ROOT}/agent`,
  },
  {
    capability: "conversation tail",
    mode: "log",
    argv: ["log", "--tail", "5"],
    usage: "ctrl log [--tail <n>]",
    method: "GET",
    path: `${API_ROOT}/agent/events?view=conversation&tail=5`,
  },
  {
    capability: "say",
    mode: "say",
    argv: ["say", "hello there"],
    usage: "ctrl say <text>",
    method: "POST",
    path: `${API_ROOT}/agent/messages`,
  },
  {
    capability: "abort",
    mode: "abort",
    argv: ["abort"],
    usage: "ctrl abort",
    method: "POST",
    path: `${API_ROOT}/agent/abort`,
  },
  {
    capability: "counts rail",
    mode: "counts",
    argv: ["counts"],
    usage: "ctrl counts",
    method: "GET",
    path: `${API_ROOT}/counts`,
  },
  {
    capability: "job list",
    mode: "jobs-ls",
    argv: ["jobs", "ls"],
    usage: "ctrl jobs ls",
    method: "GET",
    path: `${API_ROOT}/jobs`,
  },
  {
    capability: "job list filtered",
    mode: "jobs-ls",
    argv: ["jobs", "ls", "--state", "running"],
    usage: "ctrl jobs ls [--state <state>]",
    method: "GET",
    path: `${API_ROOT}/jobs`,
  },
  {
    capability: "job detail",
    mode: "jobs-show",
    argv: ["jobs", "show", JOB_ID],
    usage: "ctrl jobs show <id>",
    method: "GET",
    path: `${API_ROOT}/jobs/${JOB_ID}`,
  },
  {
    capability: "job detail tail",
    mode: "jobs-show",
    argv: ["jobs", "show", JOB_ID, "--lines", "3"],
    usage: "ctrl jobs show <id> [--lines <n>]",
    method: "GET",
    path: `${API_ROOT}/jobs/${JOB_ID}`,
  },
  {
    capability: "job stop",
    mode: "jobs-stop",
    argv: ["jobs", "stop", JOB_ID],
    usage: "ctrl jobs stop <id>",
    method: "POST",
    path: `${API_ROOT}/jobs/${JOB_ID}/stop`,
  },
]

const NEW_MODES: readonly Mode[] = [
  "status",
  "log",
  "say",
  "abort",
  "counts",
  "jobs-ls",
  "jobs-show",
  "jobs-stop",
]

const REPLIES: Record<string, unknown> = {
  [`${API_ROOT}/agent`]: {
    agent: "cli",
    session: { model: "fake/model" },
    turn: { running: false },
    memory: { memories: 0, focusOpen: 0 },
    proposals: { open: 0 },
    jobs: { running: 0, max: 3 },
  },
  [`${API_ROOT}/agent/events`]: { events: [], total: 0, since: 0, read: "full" },
  [`${API_ROOT}/agent/messages`]: { accepted: true, turn: { running: true } },
  [`${API_ROOT}/agent/abort`]: { aborted: true },
  [`${API_ROOT}/counts`]: {
    focus: { count: 0, known: true },
    workers: { count: 0, known: true },
    changes: { count: 0, known: true },
    memories: { count: 0, known: true },
  },
  [`${API_ROOT}/jobs`]: { jobs: [] },
  [`${API_ROOT}/jobs/${JOB_ID}`]: { job: { id: JOB_ID, state: "exited" }, log: "", lines: 0, truncated: false, tail: "" },
  [`${API_ROOT}/jobs/${JOB_ID}/stop`]: { stopped: true, id: JOB_ID },
}

let stub: StubServer

before(async () => {
  stub = await startStub((request) => {
    const body = REPLIES[request.path]
    return body === undefined ? { status: 404, body: { error: `no stub reply for ${request.path}` } } : { status: 200, body }
  })
})

after(async () => {
  await stub.close()
})

test("the table covers every command this slice adds", () => {
  const covered = [...new Set(TABLE.map((row) => row.mode))].sort()
  assert.deepEqual(covered, [...NEW_MODES].sort())
  assert.equal(API_ROOT, "/api/v1")
})

for (const row of TABLE) {
  test(`${row.capability}: parseArgs reads "${row.argv.join(" ")}"`, () => {
    const flags = parseArgs(row.argv)
    assert.equal(flags.mode, row.mode)
    assert.equal(parseArgs([...row.argv, "--json"]).json, true, "--json must be accepted by every new command")
    assert.ok(USAGE.includes(row.usage), `USAGE must list "${row.usage}"`)
    assert.ok(USAGE.includes("ctrl jobs show") && USAGE.includes("ctrl status"), "USAGE is grouped by domain")
  })

  test(`${row.capability}: ${row.method} ${row.path}`, async () => {
    const flags = parseArgs(row.argv)
    const out: string[] = []
    const err: string[] = []
    const before = stub.requests.length
    const code = await runCommand(
      { ...flags, host: stub.host, port: stub.port },
      { out: (line: string) => out.push(line), err: (line: string) => err.push(line), env: {}, token: null },
    )
    assert.equal(code, 0, err.join("\n"))
    assert.equal(stub.requests.length, before + 1, "one request per command")
    const recorded = stub.requests.at(-1)
    assert.equal(recorded?.method, row.method)
    assert.equal(recorded?.url, row.path)
  })
}

test("every new command also prints the response when --json is asked for", async () => {
  const flags = parseArgs(["counts", "--json"])
  const out: string[] = []
  const code = await runCommand(
    { ...flags, host: stub.host, port: stub.port },
    { out: (line: string) => out.push(line), err: () => {}, env: {}, token: null },
  )
  assert.equal(code, 0)
  assert.deepEqual(JSON.parse(out.join("\n")), REPLIES[`${API_ROOT}/counts`])
})

test("a flag belongs to the command it was written for", () => {
  assert.throws(
    () => parseArgs(["status", "--tail", "5"]),
    (error: unknown) => error instanceof UsageError && /--tail is only for ctrl log/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["log", "--lines", "5"]),
    (error: unknown) => error instanceof UsageError && /--lines is only for ctrl jobs show/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["counts", "--state", "running"]),
    (error: unknown) => error instanceof UsageError && /--state is only for ctrl jobs ls/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["jobs"]),
    (error: unknown) => error instanceof UsageError && /jobs needs a subcommand/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["jobs", "restart", JOB_ID]),
    (error: unknown) => error instanceof UsageError && /unknown jobs subcommand/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["jobs", "show"]),
    (error: unknown) => error instanceof UsageError && /ctrl jobs show needs a job id/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["say"]),
    (error: unknown) => error instanceof UsageError && /ctrl say needs a message/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["status", "extra"]),
    (error: unknown) => error instanceof UsageError && /unexpected argument: extra/u.test(error.message),
  )
})

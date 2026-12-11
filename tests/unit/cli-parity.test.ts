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

const FOCUS_ID = "focus-1"

const PROPOSAL_ID = "20260101-120000"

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
  {
    capability: "focus list",
    mode: "focus-ls",
    argv: ["focus", "ls"],
    usage: "ctrl focus ls [--state <state>] [--json]",
    method: "GET",
    path: `${API_ROOT}/focus`,
  },
  {
    capability: "focus list filtered",
    mode: "focus-ls",
    argv: ["focus", "ls", "--state", "open"],
    usage: "ctrl focus ls [--state <state>] [--json]",
    method: "GET",
    path: `${API_ROOT}/focus?state=open`,
  },
  {
    capability: "focus detail",
    mode: "focus-show",
    argv: ["focus", "show", FOCUS_ID],
    usage: "ctrl focus show <id> [--json]",
    method: "GET",
    path: `${API_ROOT}/focus?all=1&limit=all`,
  },
  {
    capability: "focus done",
    mode: "focus-done",
    argv: ["focus", "done", FOCUS_ID],
    usage: "ctrl focus done <id> [--json]",
    method: "DELETE",
    path: `${API_ROOT}/focus/${FOCUS_ID}`,
  },
  {
    capability: "memory search",
    mode: "mem-search",
    argv: ["mem", "search", "flag"],
    usage: "ctrl mem search <query> [--json]",
    method: "GET",
    path: `${API_ROOT}/search?q=flag`,
  },
  {
    capability: "memory list",
    mode: "mem-ls",
    argv: ["mem", "ls"],
    usage: "ctrl mem ls [--json]",
    method: "GET",
    path: `${API_ROOT}/memories`,
  },
  {
    capability: "proposal list",
    mode: "proposals-ls",
    argv: ["proposals", "ls"],
    usage: "ctrl proposals ls [--json]",
    method: "GET",
    path: `${API_ROOT}/proposals`,
  },
  {
    capability: "proposal detail",
    mode: "proposals-show",
    argv: ["proposals", "show", PROPOSAL_ID],
    usage: "ctrl proposals show <id> [--json]",
    method: "GET",
    path: `${API_ROOT}/proposals/${PROPOSAL_ID}`,
  },
  {
    capability: "proposal apply",
    mode: "proposals-apply",
    argv: ["proposals", "apply", PROPOSAL_ID],
    usage: "ctrl proposals apply <id> [--json]",
    method: "POST",
    path: `${API_ROOT}/proposals/${PROPOSAL_ID}/apply`,
  },
  {
    capability: "proposal discard",
    mode: "proposals-discard",
    argv: ["proposals", "discard", PROPOSAL_ID],
    usage: "ctrl proposals discard <id> [--json]",
    method: "POST",
    path: `${API_ROOT}/proposals/${PROPOSAL_ID}/discard`,
  },
  {
    capability: "settings list",
    mode: "settings-ls",
    argv: ["settings", "ls"],
    usage: "ctrl settings ls [--json]",
    method: "GET",
    path: `${API_ROOT}/settings`,
  },
  {
    capability: "setting detail",
    mode: "settings-get",
    argv: ["settings", "get", "maxWorkers"],
    usage: "ctrl settings get <key> [--json]",
    method: "GET",
    path: `${API_ROOT}/settings`,
  },
  {
    capability: "setting write",
    mode: "settings-set",
    argv: ["settings", "set", "maxWorkers", "8"],
    usage: "ctrl settings set <key> <value> [--json]",
    method: "POST",
    path: `${API_ROOT}/settings`,
  },
  {
    capability: "doctor",
    mode: "doctor",
    argv: ["doctor"],
    usage: "ctrl doctor [--json]",
    method: "GET",
    path: `${API_ROOT}/diagnostics`,
  },
  {
    capability: "auth status",
    mode: "auth-status",
    argv: ["auth", "status"],
    usage: "ctrl auth status [--json]",
    method: "GET",
    path: `${API_ROOT}/auth/status`,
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
  "focus-ls",
  "focus-show",
  "focus-done",
  "mem-search",
  "mem-ls",
  "proposals-ls",
  "proposals-show",
  "proposals-apply",
  "proposals-discard",
  "settings-ls",
  "settings-get",
  "settings-set",
  "doctor",
  "auth-status",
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
  [`${API_ROOT}/focus`]: {
    items: [
      {
        id: FOCUS_ID,
        text: "cover the rest of the parity table",
        state: "open",
        updatedAt: "2026-01-01T00:00:00.000Z",
        ready: true,
        blockedBy: [],
        jobs: [{ id: JOB_ID, state: "running", task: "do the thing" }],
      },
    ],
  },
  [`${API_ROOT}/focus/${FOCUS_ID}`]: { item: { id: FOCUS_ID, state: "done" } },
  [`${API_ROOT}/search`]: {
    query: "flag",
    hits: [{ seq: 7, ts: "2026-01-01T00:00:00.000Z", type: "user_message", body: "the flag belongs to its command", score: 1 }],
    count: 1,
  },
  [`${API_ROOT}/memories`]: {
    memories: [{ id: "m-1", kind: "fact", text: "ctrl talks http", state: "active", pinned: false }],
    count: 1,
  },
  [`${API_ROOT}/proposals`]: {
    proposals: [
      { id: PROPOSAL_ID, status: "proposed", task: "add the focus command", diffstat: "3 files changed, 40 insertions(+)" },
    ],
    etag: "abc",
  },
  [`${API_ROOT}/proposals/${PROPOSAL_ID}`]: {
    proposal: { id: PROPOSAL_ID, status: "proposed", task: "add the focus command", branch: "self/focus", base: "main" },
    diff: "diff --git a/src/cli/commands/focus.ts b/src/cli/commands/focus.ts",
  },
  [`${API_ROOT}/proposals/${PROPOSAL_ID}/apply`]: { applied: true, restarting: true },
  [`${API_ROOT}/proposals/${PROPOSAL_ID}/discard`]: {
    discarded: true,
    proposal: { id: PROPOSAL_ID, status: "discarded" },
  },
  [`${API_ROOT}/settings`]: {
    settings: [
      { key: "maxWorkers", kind: "int", value: 8, fallback: 3, min: 1, max: 12, overridden: true },
      { key: "theme", kind: "enum", value: "auto", fallback: "auto", options: ["auto", "light", "dark"], overridden: false },
    ],
  },
  [`${API_ROOT}/diagnostics`]: {
    generatedAt: "2026-01-01T00:00:00.000Z",
    days: 7,
    workers: { total: 4, succeeded: 3, failed: 0, running: 1, queued: 0, successRate: 0.75 },
    flakes: { totalProposals: 10, flakyProposals: 1, flakySlots: 2 },
    git: { pendingEdits: 1, worktrees: 2, selfBranches: 1, workerBranches: 1 },
    loopLag: { enabled: true, samples: 40, p50Ms: 2, p95Ms: 9, maxMs: 30, over200: 0 },
    slowOps: { enabled: true, thresholdMs: 500, total: 1 },
    eventReads: { hit: { reads: 5 }, full: { reads: 1 } },
    argChecks: { calls: 9, warned: 1 },
    promptCache: { promptTokens: 1_500, cachedTokens: 1_000, hitRate: 0.6667, totalCalls: 4, errorCalls: 0 },
    streams: { active: 2 },
  },
  [`${API_ROOT}/auth/status`]: { required: true, authenticated: true },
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

test("a grouped command names the argument it is missing", () => {
  assert.throws(
    () => parseArgs(["focus"]),
    (error: unknown) => error instanceof UsageError && /focus needs a subcommand: ls, show, done/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["mem", "show", "m-1"]),
    (error: unknown) => error instanceof UsageError && /unknown mem subcommand: show/u.test(error.message),
    "only a capability the server actually has may become a command",
  )
  assert.throws(
    () => parseArgs(["focus", "show"]),
    (error: unknown) => error instanceof UsageError && /ctrl focus show needs a focus id/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["proposals", "apply"]),
    (error: unknown) => error instanceof UsageError && /ctrl proposals apply needs a proposal id/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["settings", "get"]),
    (error: unknown) => error instanceof UsageError && /ctrl settings get needs a setting key/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["mem", "search"]),
    (error: unknown) => error instanceof UsageError && /ctrl mem search needs a query/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["settings", "set", "maxWorkers"]),
    (error: unknown) => error instanceof UsageError && /ctrl settings set needs a key and a value/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["focus", "ls", "extra"]),
    (error: unknown) => error instanceof UsageError && /unexpected argument: extra/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["doctor", "extra"]),
    (error: unknown) => error instanceof UsageError && /unexpected argument: extra/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["mem", "ls", "--lines", "5"]),
    (error: unknown) => error instanceof UsageError && /--lines is only for ctrl jobs show/u.test(error.message),
  )
})

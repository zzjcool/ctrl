import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { parseArgs, runCommand, USAGE, UsageError } from "../../src/cli/index.ts"
import {
  TRIGGERS_PATH,
  triggerActionPath,
  triggerCreateBody,
  triggerPath,
  triggerRunsPath,
  triggerUpdateBody,
} from "../../src/cli/commands/triggers.ts"
import { startStub } from "../support/cli-stub.ts"
import type { RecordedRequest, StubReply, StubServer } from "../support/cli-stub.ts"

const TRIGGER_ID = "trg-1"

const TRIGGER = {
  id: TRIGGER_ID,
  name: "daily",
  kind: "cron",
  expr: "0 9 * * *",
  timezone: "Asia/Shanghai",
  timezoneInherited: false,
  enabled: true,
  template: {
    title: "Daily check",
    goal: "Check open items and summarize",
    stages: ["check", "report"],
    role: "dev",
    repo: "/repo",
    cwd: "/repo/work",
    checks: [],
    deployRequired: false,
    tokenBudget: 5000,
    maxSteps: 8,
  },
  overlap: "skip",
  catchUp: "once_within",
  graceMs: 3_600_000,
  maxRunsPerDay: 3,
  notifyFailures: false,
  nextRunAt: "2026-02-01T01:00:00.000Z",
  lastRunAt: "2026-01-31T01:00:00.000Z",
  lastStatus: "created",
  lastError: null,
  failureStreak: 0,
  createdBy: "human",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  usage: { calls: 2, promptTokens: 100, completionTokens: 50, totalTokens: 150 },
}

const RUN = {
  id: "run-1",
  triggerId: TRIGGER_ID,
  scheduledFor: "2026-01-31T01:00:00.000Z",
  claimedAt: "2026-01-31T01:00:00.100Z",
  finishedAt: "2026-01-31T01:00:00.200Z",
  durationMs: 123,
  status: "created",
  focusId: "focus-9",
  skipReason: null,
  error: null,
  manual: false,
}

let stub: StubServer

let handle: (request: RecordedRequest) => StubReply | undefined = () => undefined

before(async () => {
  stub = await startStub((request) => {
    return handle(request) ?? { status: 404, body: { error: `no stub reply for ${request.method} ${request.url}` } }
  })
})

after(async () => {
  await stub.close()
})

function replyOn(method: string, path: string, reply: StubReply): void {
  handle = (request) => (request.method === method && request.path === path ? reply : undefined)
}

async function run(argv: string[], token: string | null = null): Promise<{ code: number; out: string[]; err: string[] }> {
  const flags = parseArgs(argv)
  const out: string[] = []
  const err: string[] = []
  const code = await runCommand(
    { ...flags, host: stub.host, port: stub.port },
    { out: (line) => out.push(line), err: (line) => err.push(line), env: {}, token },
  )
  return { code, out, err }
}

function lastRequest(): RecordedRequest | undefined {
  return stub.requests.at(-1)
}

function jsonBody(request: RecordedRequest | undefined): unknown {
  return JSON.parse(request?.body ?? "{}")
}

test("parseArgs reads every triggers subcommand and the add/update flags", () => {
  const addArgv = [
    "triggers", "add",
    "--name", "daily",
    "--kind", "cron",
    "--expr", "0 9 * * *",
    "--title", "Daily check",
    "--goal", "Check open items",
    "--stages", "check,report",
  ]
  const expected: Array<[string[], string]> = [
    [["triggers", "ls"], "triggers-ls"],
    [["triggers", "show", TRIGGER_ID], "triggers-show"],
    [addArgv, "triggers-add"],
    [["triggers", "update", TRIGGER_ID, "--enable"], "triggers-update"],
    [["triggers", "rm", TRIGGER_ID], "triggers-rm"],
    [["triggers", "pause", TRIGGER_ID], "triggers-pause"],
    [["triggers", "resume", TRIGGER_ID], "triggers-resume"],
    [["triggers", "run", TRIGGER_ID], "triggers-run"],
    [["triggers", "runs", TRIGGER_ID], "triggers-runs"],
  ]
  for (const [argv, mode] of expected) assert.equal(parseArgs(argv).mode, mode)
  const flags = parseArgs([
    "triggers", "add",
    "--name", "daily",
    "--kind", "cron",
    "--expr", "0 9 * * *",
    "--timezone", "Asia/Shanghai",
    "--title", "Daily check",
    "--goal", "Check open items",
    "--stages", "check, report",
    "--stage", "ship",
    "--role", "dev",
    "--repo", "/repo",
    "--cwd", "/repo/work",
    "--token-budget", "5000",
    "--max-steps", "8",
    "--overlap", "allow",
    "--catch-up", "once_within",
    "--grace-ms", "60000",
    "--max-runs-per-day", "3",
    "--notify",
    "--enable",
  ])
  assert.equal(flags.name, "daily")
  assert.equal(flags.kind, "cron")
  assert.equal(flags.expr, "0 9 * * *")
  assert.equal(flags.timezone, "Asia/Shanghai")
  assert.equal(flags.title, "Daily check")
  assert.equal(flags.goal, "Check open items")
  assert.deepEqual(flags.stages, ["check", "report", "ship"])
  assert.equal(flags.role, "dev")
  assert.equal(flags.repo, "/repo")
  assert.equal(flags.cwd, "/repo/work")
  assert.equal(flags.tokenBudget, 5000)
  assert.equal(flags.maxSteps, 8)
  assert.equal(flags.overlap, "allow")
  assert.equal(flags.catchUp, "once_within")
  assert.equal(flags.graceMs, 60_000)
  assert.equal(flags.maxRunsPerDay, 3)
  assert.equal(flags.notifyFailures, true)
  assert.equal(flags.enabled, true)
})

test("parseArgs validates trigger required fields, ids and update payloads", () => {
  assert.throws(() => parseArgs(["triggers"]), (error: unknown) => error instanceof UsageError && /triggers needs a subcommand/u.test(error.message))
  assert.throws(() => parseArgs(["triggers", "nope"]), (error: unknown) => error instanceof UsageError && /unknown triggers subcommand: nope/u.test(error.message))
  assert.throws(
    () => parseArgs(["triggers", "add"]),
    (error: unknown) => error instanceof UsageError && /ctrl triggers add needs --name, --kind, --expr, --title, --goal, --stages/u.test(error.message),
  )
  const base = ["triggers", "add", "--name", "n", "--kind", "cron", "--expr", "0 9 * * *", "--title", "t", "--goal", "g"]
  assert.throws(() => parseArgs(base), (error: unknown) => error instanceof UsageError && /needs --stages/u.test(error.message))
  assert.throws(
    () => parseArgs([...base, "--stages", "only"]),
    (error: unknown) => error instanceof UsageError && /--stages needs 2-6/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["triggers", "update"]),
    (error: unknown) => error instanceof UsageError && /ctrl triggers update needs a trigger id/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["triggers", "update", TRIGGER_ID]),
    (error: unknown) => error instanceof UsageError && /at least one field/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["triggers", "update", TRIGGER_ID, "extra", "--enable"]),
    (error: unknown) => error instanceof UsageError && /unexpected argument: extra/u.test(error.message),
  )
  for (const sub of ["show", "rm", "pause", "resume", "run", "runs"]) {
    assert.throws(
      () => parseArgs(["triggers", sub]),
      (error: unknown) => error instanceof UsageError && new RegExp(`ctrl triggers ${sub} needs a trigger id`, "u").test(error.message),
    )
  }
})

test("parseArgs rejects bad trigger flag values, conflicting toggles and misplaced flags", () => {
  const required = ["triggers", "add", "--name", "n", "--expr", "0 9 * * *", "--title", "t", "--goal", "g", "--stages", "a,b"]
  assert.throws(
    () => parseArgs([...required, "--kind", "hourly"]),
    (error: unknown) => error instanceof UsageError && /--kind must be one of cron, every, once/u.test(error.message),
  )
  assert.throws(
    () => parseArgs([...required, "--kind", "cron", "--overlap", "replace"]),
    (error: unknown) => error instanceof UsageError && /--overlap must be one of skip, allow/u.test(error.message),
  )
  assert.throws(
    () => parseArgs([...required, "--kind", "cron", "--catch-up", "always"]),
    (error: unknown) => error instanceof UsageError && /--catch-up must be one of skip, once_within/u.test(error.message),
  )
  for (const [flag, value] of [
    ["--grace-ms", "0"],
    ["--grace-ms", "604800001"],
    ["--token-budget", "0"],
    ["--max-steps", "nope"],
    ["--max-runs-per-day", "-1"],
  ]) {
    assert.throws(
      () => parseArgs([...required, "--kind", "cron", flag, value]),
      (error: unknown) => error instanceof UsageError && error.message.includes(flag),
    )
  }
  assert.throws(
    () => parseArgs([...required, "--kind", "cron", "--notify", "--no-notify"]),
    (error: unknown) => error instanceof UsageError && /cannot combine --notify and --no-notify/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["triggers", "update", TRIGGER_ID, "--enable", "--disable"]),
    (error: unknown) => error instanceof UsageError && /cannot combine --enable and --disable/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["status", "--kind", "cron"]),
    (error: unknown) => error instanceof UsageError && /--kind is only for ctrl triggers add and update/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["triggers", "ls", "--title", "x"]),
    (error: unknown) => error instanceof UsageError && /--title is only for ctrl triggers add and update/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["focus", "ls", "--enable"]),
    (error: unknown) => error instanceof UsageError && /--enable is only for ctrl triggers add and update/u.test(error.message),
  )
})

test("triggers ls prints the table columns and passes --json through indented", async () => {
  const payload = { items: [TRIGGER] }
  replyOn("GET", TRIGGERS_PATH, { status: 200, body: payload })
  const listed = await run(["triggers", "ls"])
  assert.equal(listed.code, 0, listed.err.join("\n"))
  assert.deepEqual(listed.err, [])
  assert.equal(lastRequest()?.method, "GET")
  assert.equal(lastRequest()?.path, "/api/v1/triggers")
  const row = listed.out.join("\n")
  assert.match(row, /daily/u)
  assert.match(row, /cron 0 9 \* \* \*/u)
  assert.match(row, /Asia\/Shanghai/u)
  assert.match(row, /2026-02-01T01:00:00\.000Z/u)
  assert.match(row, /created/u)
  assert.match(row, /enabled/u)
  assert.match(row, /trg-1/u)
  const raw = await run(["triggers", "ls", "--json"])
  assert.equal(raw.code, 0, raw.err.join("\n"))
  assert.equal(raw.out[0], JSON.stringify(payload, null, 2))
  replyOn("GET", TRIGGERS_PATH, { status: 200, body: { items: [] } })
  const empty = await run(["triggers", "ls"])
  assert.equal(empty.code, 0, empty.err.join("\n"))
  assert.deepEqual(empty.out, ["no triggers"])
})

test("triggers show prints schedule, template, policy, usage and recent runs", async () => {
  const payload = { item: TRIGGER, runs: [RUN] }
  replyOn("GET", triggerPath(TRIGGER_ID), { status: 200, body: payload })
  const shown = await run(["triggers", "show", TRIGGER_ID])
  assert.equal(shown.code, 0, shown.err.join("\n"))
  assert.equal(lastRequest()?.method, "GET")
  assert.equal(lastRequest()?.path, `/api/v1/triggers/${TRIGGER_ID}`)
  const text = shown.out.join("\n")
  assert.match(text, /daily — trg-1 \(enabled\)/u)
  assert.match(text, /schedule: cron 0 9 \* \* \*/u)
  assert.match(text, /timezone: Asia\/Shanghai/u)
  assert.match(text, /next: 2026-02-01T01:00:00\.000Z/u)
  assert.match(text, /status: created/u)
  assert.match(text, /template: Daily check/u)
  assert.match(text, /goal: Check open items and summarize/u)
  assert.match(text, /stages: check -> report/u)
  assert.match(text, /role dev.*repo \/repo.*cwd \/repo\/work.*token-budget 5000.*max-steps 8/u)
  assert.match(text, /overlap=skip.*catch-up=once_within.*grace-ms=3600000.*max\/day=3.*notify=false/u)
  assert.match(text, /usage: calls=2 prompt=100 completion=50 total=150/u)
  assert.match(text, /2026-01-31T01:00:00\.000Z.*created.*123ms.*focus focus-9.*run-1/u)
  const raw = await run(["triggers", "show", TRIGGER_ID, "--json"])
  assert.equal(raw.out[0], JSON.stringify(payload, null, 2))
})

test("triggers add posts the create body with camelCase fields and omits defaults", async () => {
  replyOn("POST", TRIGGERS_PATH, { status: 201, body: { item: { ...TRIGGER, enabled: false, notifyFailures: false } } })
  const added = await run([
    "triggers", "add",
    "--name", "daily",
    "--kind", "cron",
    "--expr", "0 9 * * *",
    "--timezone", "Asia/Shanghai",
    "--title", "Daily check",
    "--goal", "Check open items and summarize",
    "--stages", "check,report",
    "--role", "dev",
    "--repo", "/repo",
    "--cwd", "/repo/work",
    "--token-budget", "5000",
    "--max-steps", "8",
    "--overlap", "allow",
    "--catch-up", "once_within",
    "--grace-ms", "60000",
    "--max-runs-per-day", "3",
    "--no-notify",
    "--disable",
  ])
  assert.equal(added.code, 0, added.err.join("\n"))
  assert.equal(lastRequest()?.method, "POST")
  assert.equal(lastRequest()?.path, "/api/v1/triggers")
  assert.deepEqual(jsonBody(lastRequest()), {
    name: "daily",
    kind: "cron",
    expr: "0 9 * * *",
    timezone: "Asia/Shanghai",
    enabled: false,
    template: {
      title: "Daily check",
      goal: "Check open items and summarize",
      stages: ["check", "report"],
      role: "dev",
      repo: "/repo",
      cwd: "/repo/work",
      tokenBudget: 5000,
      maxSteps: 8,
    },
    overlap: "allow",
    catchUp: "once_within",
    graceMs: 60000,
    maxRunsPerDay: 3,
    notifyFailures: false,
  })
  assert.match(added.out.join("\n"), /created trigger trg-1 \(daily\)  disabled  next 2026-02-01T01:00:00\.000Z/u)
  const minimalFlags = parseArgs([
    "triggers", "add",
    "--name", "n",
    "--kind", "every",
    "--expr", "every 30m",
    "--title", "t",
    "--goal", "g",
    "--stages", "a,b",
  ])
  assert.deepEqual(triggerCreateBody(minimalFlags), {
    name: "n",
    kind: "every",
    expr: "every 30m",
    template: { title: "t", goal: "g", stages: ["a", "b"] },
  })
})

test("triggers update PATCHes only the fields whose flags appeared", async () => {
  replyOn("PATCH", triggerPath(TRIGGER_ID), { status: 200, body: { item: { ...TRIGGER, expr: "*/5 * * * *", enabled: false } } })
  const nameUpdate = await run(["triggers", "update", TRIGGER_ID, "--expr", "*/5 * * * *", "--disable"])
  assert.equal(nameUpdate.code, 0, nameUpdate.err.join("\n"))
  assert.equal(lastRequest()?.method, "PATCH")
  assert.equal(lastRequest()?.path, `/api/v1/triggers/${TRIGGER_ID}`)
  assert.deepEqual(jsonBody(lastRequest()), { expr: "*/5 * * * *", enabled: false })
  assert.match(nameUpdate.out.join("\n"), /updated trigger trg-1 \(daily\)  disabled/u)
  replyOn("PATCH", triggerPath(TRIGGER_ID), { status: 200, body: { item: { ...TRIGGER, name: "renamed" } } })
  const templateUpdate = await run(["triggers", "update", TRIGGER_ID, "--title", "New title", "--stages", "one,two"])
  assert.equal(templateUpdate.code, 0, templateUpdate.err.join("\n"))
  assert.deepEqual(jsonBody(lastRequest()), { template: { title: "New title", stages: ["one", "two"] } })
  const flags = parseArgs([
    "triggers", "update", TRIGGER_ID,
    "--name", "n",
    "--kind", "every",
    "--expr", "every 1m",
    "--timezone", "UTC",
    "--goal", "g",
    "--role", "dev",
    "--repo", "/r",
    "--cwd", "/w",
    "--token-budget", "10",
    "--max-steps", "2",
    "--overlap", "allow",
    "--catch-up", "skip",
    "--grace-ms", "5000",
    "--max-runs-per-day", "4",
    "--notify",
    "--enable",
  ])
  assert.deepEqual(triggerUpdateBody(flags), {
    name: "n",
    kind: "every",
    expr: "every 1m",
    timezone: "UTC",
    enabled: true,
    overlap: "allow",
    catchUp: "skip",
    graceMs: 5000,
    maxRunsPerDay: 4,
    notifyFailures: true,
    template: { goal: "g", role: "dev", repo: "/r", cwd: "/w", tokenBudget: 10, maxSteps: 2 },
  })
})

test("triggers rm, pause and resume call their endpoints and print readable results", async () => {
  const responses: Record<string, StubReply> = {
    [`DELETE /api/v1/triggers/${TRIGGER_ID}`]: { status: 200, body: { deleted: true, id: TRIGGER_ID } },
    [`POST /api/v1/triggers/${TRIGGER_ID}/pause`]: { status: 200, body: { item: { ...TRIGGER, enabled: false } } },
    [`POST /api/v1/triggers/${TRIGGER_ID}/resume`]: { status: 200, body: { item: TRIGGER } },
  }
  handle = (request) => responses[`${request.method} ${request.path}`]
  const removed = await run(["triggers", "rm", TRIGGER_ID])
  assert.equal(removed.code, 0, removed.err.join("\n"))
  assert.equal(lastRequest()?.method, "DELETE")
  assert.equal(lastRequest()?.path, triggerPath(TRIGGER_ID))
  assert.match(removed.out.join("\n"), /deleted trigger trg-1/u)
  const paused = await run(["triggers", "pause", TRIGGER_ID])
  assert.equal(paused.code, 0, paused.err.join("\n"))
  assert.equal(lastRequest()?.method, "POST")
  assert.equal(lastRequest()?.path, triggerActionPath(TRIGGER_ID, "pause"))
  assert.equal(lastRequest()?.body, "")
  assert.match(paused.out.join("\n"), /paused trigger trg-1 \(daily\)  disabled/u)
  const resumed = await run(["triggers", "resume", TRIGGER_ID, "--json"])
  assert.equal(resumed.code, 0, resumed.err.join("\n"))
  assert.equal(lastRequest()?.path, triggerActionPath(TRIGGER_ID, "resume"))
  assert.equal(resumed.out[0], JSON.stringify({ item: TRIGGER }, null, 2))
})

test("triggers run reports created and skipped outcomes", async () => {
  const createdBody = { outcome: "created", item: TRIGGER, run: RUN }
  replyOn("POST", triggerActionPath(TRIGGER_ID, "run"), { status: 200, body: createdBody })
  const created = await run(["triggers", "run", TRIGGER_ID])
  assert.equal(created.code, 0, created.err.join("\n"))
  assert.equal(lastRequest()?.method, "POST")
  assert.equal(lastRequest()?.path, `/api/v1/triggers/${TRIGGER_ID}/run`)
  assert.equal(lastRequest()?.body, "")
  const createdText = created.out.join("\n")
  assert.match(createdText, /ran trigger trg-1/u)
  assert.match(createdText, /outcome created/u)
  assert.match(createdText, /focus focus-9/u)
  assert.match(createdText, /status created/u)
  assert.match(createdText, /run run-1/u)
  const skippedRun = { ...RUN, id: "run-2", status: "skipped", focusId: null, skipReason: "overlap", durationMs: 0 }
  replyOn("POST", triggerActionPath(TRIGGER_ID, "run"), {
    status: 200,
    body: { outcome: "skipped", item: TRIGGER, run: skippedRun },
  })
  const skipped = await run(["triggers", "run", TRIGGER_ID, "--json"])
  assert.equal(skipped.code, 0, skipped.err.join("\n"))
  assert.equal(skipped.out[0], JSON.stringify({ outcome: "skipped", item: TRIGGER, run: skippedRun }, null, 2))
  replyOn("POST", triggerActionPath(TRIGGER_ID, "run"), {
    status: 200,
    body: { outcome: "skipped", item: TRIGGER, run: skippedRun },
  })
  const skippedText = await run(["triggers", "run", TRIGGER_ID])
  assert.match(skippedText.out.join("\n"), /outcome skipped.*reason overlap/u)
})

test("triggers runs prints run history and handles an empty list", async () => {
  const secondRun = {
    ...RUN,
    id: "run-2",
    status: "skipped",
    focusId: null,
    skipReason: "daily_limit",
    durationMs: 0,
    manual: true,
  }
  const payload = { items: [RUN, secondRun] }
  replyOn("GET", triggerRunsPath(TRIGGER_ID), { status: 200, body: payload })
  const listed = await run(["triggers", "runs", TRIGGER_ID])
  assert.equal(listed.code, 0, listed.err.join("\n"))
  assert.equal(lastRequest()?.method, "GET")
  assert.equal(lastRequest()?.path, `/api/v1/triggers/${TRIGGER_ID}/runs`)
  const lines = listed.out.join("\n").split("\n")
  assert.equal(lines.length, 2)
  assert.match(lines[0] ?? "", /2026-01-31T01:00:00\.000Z.*created.*123ms.*focus focus-9.*run-1/u)
  assert.match(lines[1] ?? "", /2026-01-31T01:00:00\.000Z.*skipped.*0ms.*manual.*skip daily_limit.*run-2/u)
  const raw = await run(["triggers", "runs", TRIGGER_ID, "--json"])
  assert.equal(raw.out[0], JSON.stringify(payload, null, 2))
  replyOn("GET", triggerRunsPath(TRIGGER_ID), { status: 200, body: { items: [] } })
  const empty = await run(["triggers", "runs", TRIGGER_ID])
  assert.equal(empty.code, 0, empty.err.join("\n"))
  assert.deepEqual(empty.out, [`no runs for ${TRIGGER_ID}`])
})

test("trigger API failures print ctrl lines, exit 1 and never print the token", async () => {
  const token = "secret-token-123"
  replyOn("GET", triggerPath("missing"), { status: 404, body: { error: "trigger not found" } })
  const missing = await run(["triggers", "show", "missing"], token)
  assert.equal(missing.code, 1)
  assert.deepEqual(missing.out, [])
  assert.deepEqual(missing.err, ["ctrl: GET /api/v1/triggers/missing failed with 404: trigger not found"])
  assert.equal(lastRequest()?.headers.authorization, `Bearer ${token}`)
  assert.equal(missing.err.join("\n").includes(token), false)
  replyOn("POST", triggerActionPath(TRIGGER_ID, "run"), { status: 409, body: { error: "triggers are paused" } })
  const paused = await run(["triggers", "run", TRIGGER_ID], token)
  assert.equal(paused.code, 1)
  assert.deepEqual(paused.out, [])
  assert.deepEqual(paused.err, [
    `ctrl: POST /api/v1/triggers/${TRIGGER_ID}/run failed with 409: triggers are paused`,
  ])
  assert.equal(paused.err.join("\n").includes(token), false)
})

test("trigger command help lists the group, flags and examples", () => {
  for (const line of [
    "ctrl triggers ls [--json]",
    "ctrl triggers show <id> [--json]",
    "ctrl triggers add --name <name>",
    "ctrl triggers update <id>",
    "ctrl triggers rm <id>",
    "ctrl triggers pause <id>",
    "ctrl triggers resume <id>",
    "ctrl triggers run <id>",
    "ctrl triggers runs <id>",
  ]) {
    assert.ok(USAGE.includes(line), `USAGE must include ${line}`)
  }
  for (const flag of [
    "--name",
    "--kind",
    "--expr",
    "--timezone",
    "--title",
    "--goal",
    "--stages",
    "--role",
    "--repo",
    "--cwd",
    "--token-budget",
    "--max-steps",
    "--overlap",
    "--catch-up",
    "--grace-ms",
    "--max-runs-per-day",
    "--notify",
    "--no-notify",
    "--enable",
    "--disable",
  ]) {
    assert.ok(USAGE.includes(flag), `USAGE must document ${flag}`)
  }
  assert.ok(USAGE.includes("Examples:"))
})

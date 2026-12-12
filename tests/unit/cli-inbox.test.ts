import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { formatInbox, formatInboxCancel, inboxLine, runInboxCancelCommand, runInboxListCommand } from "../../src/cli/commands/inbox.ts"
import { formatSay, runSayCommand } from "../../src/cli/commands/say.ts"
import type { ClientOptions } from "../../src/cli/http.ts"
import { USAGE, UsageError, parseArgs } from "../../src/cli/index.ts"
import { startStub } from "../support/cli-stub.ts"
import type { StubReply, StubServer } from "../support/cli-stub.ts"

const INBOX = {
  consumedSeq: 3,
  pending: 2,
  limit: 32,
  items: [
    { seq: 4, ts: "2026-01-01T00:00:04.000Z", text: "look at the failing test" },
    { seq: 5, ts: "2026-01-01T00:00:05.000Z", text: "and the lint run" },
  ],
}

const routes: Record<string, StubReply> = {
  "/api/v1/agent/inbox": { status: 200, body: INBOX },
  "/api/v1/agent/inbox/4": { status: 200, body: { cancelled: true, seq: 4, pending: 1 } },
  "/api/v1/agent/messages": { status: 202, body: { accepted: true, seq: 9, pending: 2, running: true, deduped: false } },
}

let server: StubServer

before(async () => {
  server = await startStub((request) => routes[request.path])
})

after(async () => {
  await server.close()
})

function client(json = false): { options: ClientOptions; lines: string[]; errors: string[] } {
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

function usageError(argv: readonly string[]): string {
  try {
    parseArgs([...argv])
  } catch (error) {
    assert.ok(error instanceof UsageError, `${argv.join(" ")} must be a usage error, got ${String(error)}`)
    return error.message
  }
  throw new Error(`${argv.join(" ")} parsed without an error`)
}

test("the inbox command and its cancel subcommand parse", () => {
  const list = parseArgs(["inbox"])
  assert.equal(list.mode, "inbox")
  assert.equal(list.inboxSeq, undefined)
  assert.equal(parseArgs(["inbox", "--json"]).json, true)

  const cancel = parseArgs(["inbox", "cancel", "12"])
  assert.equal(cancel.mode, "inbox")
  assert.equal(cancel.inboxSeq, 12)
  assert.equal(parseArgs(["inbox", "cancel", "12", "--json"]).json, true)
})

test("an inbox cancel names the argument it needs", () => {
  assert.match(usageError(["inbox", "cancel"]), /ctrl inbox cancel needs a seq/u)
  assert.match(usageError(["inbox", "cancel", "later"]), /needs a number, got "later"/u)
  assert.match(usageError(["inbox", "cancel", "12", "extra"]), /unexpected argument: extra/u)
  assert.match(usageError(["inbox", "drop"]), /unknown inbox subcommand: drop/u)
})

test("--idempotency-key belongs to ctrl say alone", () => {
  assert.equal(parseArgs(["say", "hi", "--idempotency-key", "turn-9"]).idempotencyKey, "turn-9")
  assert.equal(parseArgs(["say", "hi"]).idempotencyKey, undefined)
  assert.match(
    usageError(["status", "--idempotency-key", "turn-9"]),
    /--idempotency-key is only for ctrl say/u,
  )
})

test("USAGE documents the inbox beside the messages it queues", () => {
  assert.ok(USAGE.includes("ctrl inbox"), "USAGE must list the inbox command")
  assert.ok(USAGE.includes("ctrl inbox cancel <seq>"), "USAGE must list the cancel subcommand")
  assert.ok(USAGE.includes("ctrl say <text> [--idempotency-key <key>]"), "USAGE must list the idempotency flag")
})

test("ctrl inbox prints the depth and every row that waits", () => {
  assert.equal(
    formatInbox(INBOX),
    [
      "inbox: 2 pending (limit 32, consumed seq 3)",
      "  seq 4  2026-01-01T00:00:04.000Z  look at the failing test",
      "  seq 5  2026-01-01T00:00:05.000Z  and the lint run",
    ].join("\n"),
  )
  assert.equal(formatInbox({ consumedSeq: 0, pending: 0, limit: 32, items: [] }), "inbox: 0 pending (limit 32, consumed seq 0)\n  nothing waits for the agent")
  assert.equal(
    formatInbox({ consumedSeq: -1, pending: 1, limit: 32, items: [{ seq: 0, ts: "t", text: "  spaced\n\ttext  " }] }),
    "inbox: 1 pending (limit 32, consumed seq -1)\n  seq 0  t  spaced text",
  )
})

test("a long inbox line is flattened and cut once", () => {
  const long = `${"word ".repeat(40)}end`
  const line = inboxLine(long)
  assert.equal(line.length, 80)
  assert.ok(line.endsWith("…"))
  assert.equal(line.includes("\n"), false)
  assert.equal(inboxLine("short"), "short")
  assert.equal(inboxLine("a\nb\tc   "), "a b c")
})

test("ctrl inbox cancel says which row went away", () => {
  assert.equal(formatInboxCancel({ cancelled: true, seq: 4, pending: 1 }), "cancelled seq 4 — 1 pending")
  assert.equal(formatInboxCancel({}), "nothing to cancel")
})

test("ctrl inbox reads the endpoint and prints the reply", async () => {
  const run = client()
  assert.equal(await runInboxListCommand(run.options), 0)
  assert.deepEqual(run.lines, [formatInbox(INBOX)])
  assert.equal(server.requests.at(-1)?.method, "GET")
  assert.equal(server.requests.at(-1)?.url, "/api/v1/agent/inbox")

  const json = client(true)
  assert.equal(await runInboxListCommand(json.options), 0)
  assert.deepEqual(JSON.parse(json.lines.join("\n")), INBOX)
})

test("ctrl inbox cancel deletes one row by seq", async () => {
  const run = client()
  assert.equal(await runInboxCancelCommand({ ...run.options, seq: 4 }), 0)
  assert.deepEqual(run.lines, ["cancelled seq 4 — 1 pending"])
  assert.equal(server.requests.at(-1)?.method, "DELETE")
  assert.equal(server.requests.at(-1)?.url, "/api/v1/agent/inbox/4")
})

test("ctrl inbox reports a refused cancel instead of a stack trace", async () => {
  const run = client()
  assert.equal(await runInboxCancelCommand({ ...run.options, seq: 404 }), 1)
  assert.deepEqual(run.lines, [])
  assert.match(run.errors.join("\n"), /ctrl: .*404/u)
})

test("ctrl say sends the idempotency key it was given", async () => {
  const run = client()
  assert.equal(await runSayCommand({ ...run.options, text: "ship it", idempotencyKey: "turn-9" }), 0)
  assert.deepEqual(run.lines, ["said 7 chars — seq 9 queued behind the running turn, 2 pending"])
  const recorded = server.requests.at(-1)
  assert.equal(recorded?.method, "POST")
  assert.deepEqual(JSON.parse(recorded?.body ?? ""), { text: "ship it", idempotencyKey: "turn-9" })
})

test("ctrl say tells a resend apart from a new row", () => {
  assert.equal(
    formatSay({ accepted: true, seq: 9, pending: 2, running: false, deduped: true }, "ship it"),
    "said 7 chars — seq 9 was already queued, nothing sent twice",
  )
  assert.equal(
    formatSay({ accepted: true, seq: 9, pending: 0, running: false, deduped: false }, "ship it"),
    "said 7 chars — seq 9 is the next turn, 0 pending",
  )
  assert.equal(formatSay({ accepted: true }, "hi"), "said 2 chars — seq -1 is the next turn, 0 pending", "a reply without a seq still prints")
})

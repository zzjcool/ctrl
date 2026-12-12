import assert from "node:assert/strict"
import { after, test } from "node:test"
import { parseArgs, runCommand, UsageError } from "../../src/cli/index.ts"
import {
  FOCUS_PATH,
  focusAmendBody,
  focusAmendPath,
  formatFocusAmend,
  formatFocusItem,
} from "../../src/cli/commands/focus.ts"
import type { CliFocusAmendReply, CliFocusItem } from "../../src/cli/commands/focus.ts"
import { startStub } from "../support/cli-stub.ts"
import type { StubServer } from "../support/cli-stub.ts"

const FOCUS_ID = "foc-84"

const ITEM: CliFocusItem = {
  id: FOCUS_ID,
  text: "把面板的排队改成服务端收件箱",
  state: "doing",
  updatedAt: "2026-12-01T00:00:00.000Z",
  originSeqs: [301, 302],
  relayCount: 2,
  lease: { jobId: "20261201T000000Z-abc123", until: "2026-12-01T00:05:00.000Z", attempt: 1 },
  revisions: [
    {
      id: "rev-1",
      kind: "append",
      status: "consumed",
      text: "顺便把回车键的提示改掉",
      seq: 401,
      deliveredJobId: "20261201T000000Z-abc123",
      createdAt: "2026-12-01T00:01:00.000Z",
    },
    { id: "rev-2", kind: "redirect", status: "pending", text: "方向换成收件箱", seq: 402 },
  ],
  blockedBy: [],
  jobs: [],
}

const stubs: StubServer[] = []

after(async () => {
  for (const stub of stubs) await stub.close()
})

async function stubWith(reply: unknown): Promise<StubServer> {
  const stub = await startStub((request) =>
    request.path === focusAmendPath(FOCUS_ID) ? { status: 200, body: reply } : undefined,
  )
  stubs.push(stub)
  return stub
}

test("ctrl focus amend posts the text and the mode the flag asks for", () => {
  assert.equal(focusAmendPath(FOCUS_ID), `${FOCUS_PATH}/${FOCUS_ID}/amend`)
  assert.deepEqual(focusAmendBody("补一条要求", false), { text: "补一条要求", mode: "append" })
  assert.deepEqual(focusAmendBody("换个方向", true), { text: "换个方向", mode: "redirect" })
})

test("the reply names the revision and whether it reached a live worker", () => {
  const steered: CliFocusAmendReply = {
    ok: true,
    focusId: FOCUS_ID,
    state: "doing",
    steered: true,
    jobId: "20261201T000000Z-abc123",
    revision: { id: "rev-2", kind: "append", status: "steered", deliveredJobId: "20261201T000000Z-abc123" },
  }
  assert.equal(formatFocusAmend(steered, FOCUS_ID), `amended ${FOCUS_ID}  doing  rev-2 append steered steered 20261201T000000Z-abc123`)
  assert.equal(
    formatFocusAmend({ ...steered, steered: false }, FOCUS_ID),
    `amended ${FOCUS_ID}  doing  rev-2 append steered`,
    "a revision that only waits for the next dispatch names no live job",
  )
  assert.equal(formatFocusAmend({ ok: true, focusId: FOCUS_ID, state: "open" }, FOCUS_ID), `amended ${FOCUS_ID}  open`)
})

test("ctrl focus show prints the origins, the revisions and the live lease", () => {
  const text = formatFocusItem(ITEM)
  assert.match(text, /^foc-84 — doing$/m)
  assert.match(text, /^ {2}origins: 301, 302$/m, "the messages the item came from are named")
  assert.match(text, /^ {2}revisions: 2$/m)
  assert.match(text, /^ {4}rev-1 {2}append {2}consumed {2}seq 401 {2}job 20261201T000000Z-abc123 {2}2026-12-01T00:01:00\.000Z/m)
  assert.match(text, /^ {4}rev-2 {2}redirect {2}pending {2}seq 402 {2}方向换成收件箱$/m)
  assert.match(text, /^ {2}lease: 20261201T000000Z-abc123 until 2026-12-01T00:05:00\.000Z attempt 1$/m)
  assert.match(text, /^ {2}relays: 2$/m, "the relay count is always printed, even when it is zero")
})

test("an item with no ledger yet still prints a zero relay count", () => {
  const text = formatFocusItem({ id: "foc-old", text: "旧条目", state: "open", blockedBy: [] })
  assert.equal(text.includes("origins:"), false)
  assert.equal(text.includes("revisions:"), false)
  assert.equal(text.includes("lease:"), false)
  assert.match(text, /^ {2}relays: 0$/m)
})

test("parseArgs reads the amended text and the redirect flag", () => {
  const appended = parseArgs(["focus", "amend", FOCUS_ID, "补上", "回归", "测试"])
  assert.equal(appended.mode, "focus-amend")
  assert.equal(appended.id, FOCUS_ID)
  assert.equal(appended.text, "补上 回归 测试")
  assert.equal(appended.redirect, false)

  const redirected = parseArgs(["focus", "amend", FOCUS_ID, "换个方向", "--redirect"])
  assert.equal(redirected.redirect, true)
  assert.equal(redirected.text, "换个方向")
})

test("a missing id, a missing text or a stray flag is refused before the request", () => {
  assert.throws(
    () => parseArgs(["focus", "amend"]),
    (error: unknown) => error instanceof UsageError && /ctrl focus amend needs a focus id/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["focus", "amend", FOCUS_ID]),
    (error: unknown) => error instanceof UsageError && /ctrl focus amend needs a non-empty text/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["focus", "ls", "--redirect"]),
    (error: unknown) => error instanceof UsageError && /--redirect is only for ctrl focus amend/u.test(error.message),
  )
})

test("the command sends one POST and prints the amended line", async () => {
  const reply: CliFocusAmendReply = {
    ok: true,
    focusId: FOCUS_ID,
    state: "doing",
    steered: true,
    jobId: "20261201T000000Z-abc123",
    revision: { id: "rev-3", kind: "append", status: "steered", deliveredJobId: "20261201T000000Z-abc123" },
  }
  const stub = await stubWith(reply)
  const out: string[] = []
  const err: string[] = []
  const code = await runCommand(
    { ...parseArgs(["focus", "amend", FOCUS_ID, "再补一条"]), host: stub.host, port: stub.port },
    { out: (line: string) => out.push(line), err: (line: string) => err.push(line), env: {}, token: null },
  )
  assert.equal(code, 0, err.join("\n"))
  assert.equal(out.join("\n"), `amended ${FOCUS_ID}  doing  rev-3 append steered steered 20261201T000000Z-abc123`)
  const sent = stub.requests.at(-1)
  assert.equal(sent?.method, "POST")
  assert.equal(sent?.url, focusAmendPath(FOCUS_ID))
  assert.deepEqual(JSON.parse(sent?.body ?? "{}"), { text: "再补一条", mode: "append" })
})

test("--json hands the reply through unchanged", async () => {
  const reply: CliFocusAmendReply = { ok: true, focusId: FOCUS_ID, state: "open", revision: { id: "rev-4", kind: "redirect", status: "pending" } }
  const stub = await stubWith(reply)
  const out: string[] = []
  const code = await runCommand(
    { ...parseArgs(["focus", "amend", FOCUS_ID, "换个方向", "--redirect", "--json"]), host: stub.host, port: stub.port },
    { out: (line: string) => out.push(line), err: () => {}, env: {}, token: null },
  )
  assert.equal(code, 0)
  assert.deepEqual(JSON.parse(out.join("\n")), reply)
  assert.equal(JSON.parse(stub.requests.at(-1)?.body ?? "{}").mode, "redirect")
})

test("a refused amend leaves the message on stderr and exits 1", async () => {
  const stub = await startStub(() => ({ status: 409, body: { error: "focus foc-84 is already done" } }))
  stubs.push(stub)
  const out: string[] = []
  const err: string[] = []
  const code = await runCommand(
    { ...parseArgs(["focus", "amend", FOCUS_ID, "太晚了"]), host: stub.host, port: stub.port },
    { out: (line: string) => out.push(line), err: (line: string) => err.push(line), env: {}, token: null },
  )
  assert.equal(code, 1)
  assert.equal(out.length, 0)
  assert.match(err[0] ?? "", /409: focus foc-84 is already done/u)
})

import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { parseArgs, runCommand } from "../../src/cli/index.ts"
import { AUTH_STATUS_PATH, formatAuthStatus } from "../../src/cli/commands/auth.ts"
import { DIAGNOSTICS_CLI_PATH, formatDiagnostics } from "../../src/cli/commands/doctor.ts"
import {
  FOCUS_PATH,
  focusDetailPath,
  focusItemPath,
  focusListPath,
  formatFocusDone,
  formatFocusItem,
  formatFocusList,
} from "../../src/cli/commands/focus.ts"
import { MEMORIES_PATH, MEMORY_SEARCH_PATH, formatMemories, formatMemorySearch, memorySearchPath } from "../../src/cli/commands/memory.ts"
import {
  PROPOSALS_PATH,
  formatProposalApply,
  formatProposalDetail,
  formatProposalDiscard,
  formatProposals,
  proposalActionPath,
  proposalPath,
} from "../../src/cli/commands/proposals.ts"
import {
  SETTINGS_PATH,
  formatSetting,
  formatSettingWrite,
  formatSettings,
  settingPatch,
} from "../../src/cli/commands/settings.ts"
import { isMemoryPath } from "../../src/server/memory-routes.ts"
import { isProposalPath } from "../../src/server/proposal-routes.ts"
import { DIAGNOSTICS_PATH } from "../../src/server/routes.ts"
import { isPublicPath } from "../../src/server/auth.ts"
import { SETTINGS_PATH as SERVER_SETTINGS_PATH } from "../../src/settings/settings.ts"
import { unversion } from "../../src/shared/protocol.ts"
import type { CliSettingsPayload } from "../../src/cli/commands/settings.ts"
import { startStub } from "../support/cli-stub.ts"
import type { StubReply, StubServer } from "../support/cli-stub.ts"

const FOCUS_ID = "focus-1"

const PROPOSAL_ID = "20260101-120000"

const REPLIES: Record<string, unknown> = {
  [`${FOCUS_PATH}`]: {
    items: [
      { id: FOCUS_ID, text: "cover the parity table", state: "blocked", updatedAt: "2026-01-01T00:00:00.000Z" },
      { id: "focus-2", text: "then ship it", state: "open", updatedAt: "2026-01-01T00:01:00.000Z" },
    ],
  },
  [`${MEMORY_SEARCH_PATH}`]: { query: "flag", hits: [], count: 0 },
  [`${MEMORIES_PATH}`]: { memories: [], count: 0 },
  [`${PROPOSALS_PATH}`]: { proposals: [], etag: "abc" },
  [`${SETTINGS_PATH}`]: { settings: [{ key: "focusMaxConcurrent", kind: "int", value: 8, fallback: 6, overridden: true }] },
  [`${DIAGNOSTICS_CLI_PATH}`]: { generatedAt: "2026-01-01T00:00:00.000Z", days: 7 },
  [`${AUTH_STATUS_PATH}`]: { required: false, authenticated: false },
}

let stub: StubServer

before(async () => {
  stub = await startStub((request) => {
    const body = REPLIES[request.path] as StubReply["body"] | undefined
    return body === undefined ? { status: 404, body: { error: `no stub reply for ${request.path}` } } : { status: 200, body }
  })
})

after(async () => {
  await stub.close()
})

function run(argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const flags = parseArgs(argv)
  const out: string[] = []
  const err: string[] = []
  return runCommand(
    { ...flags, host: stub.host, port: stub.port },
    { out: (line) => out.push(line), err: (line) => err.push(line), env: {}, token: null },
  ).then((code) => ({ code, out, err }))
}

test("focus list prints one grep-able row per item and says when there is none", () => {
  const rows = formatFocusList(REPLIES[FOCUS_PATH] as { items: [] }).split("\n")
  assert.equal(rows.length, 2, rows.join("\n"))
  assert.match(rows[0] ?? "", /^focus-1 +blocked +cover the parity table$/u)
  assert.match(rows[1] ?? "", /^focus-2 +open +then ship it$/u)
  assert.equal(formatFocusList({ items: [] }), "no focus items")
  assert.equal(formatFocusList({ items: [] }, "open"), "no focus items in state open")
})

test("focus detail prints the blockers and the jobs under the item", () => {
  const text = formatFocusItem({
    id: FOCUS_ID,
    text: "cover the parity table",
    state: "blocked",
    updatedAt: "2026-01-01T00:00:00.000Z",
    parent: "focus-0",
    children: ["focus-3"],
    ready: false,
    asking: true,
    blockedBy: [{ kind: "user", id: "q-1", question: { text: "which branch?", status: "open" } }],
    whyNotDispatchable: "blocked-by-user",
    jobs: [{ id: "20260101T000000Z-aaaa", state: "running", task: "do the thing" }],
  })
  assert.match(text, /^focus-1 — blocked$/mu)
  assert.match(text, /parent: focus-0/u)
  assert.match(text, /children: focus-3/u)
  assert.match(text, /blocked by: user q-1 \(open: which branch\?\)/u)
  assert.match(text, /not dispatchable: blocked-by-user/u)
  assert.match(text, /job: 20260101T000000Z-aaaa running {2}do the thing/u)
})

test("focus done reports the id the server settled", () => {
  assert.equal(formatFocusDone({ item: { id: FOCUS_ID, state: "done" } }, "ignored"), `done ${FOCUS_ID}`)
  assert.equal(formatFocusDone({}, FOCUS_ID), `done ${FOCUS_ID}`)
  assert.equal(formatFocusDone({ item: { id: FOCUS_ID, state: "dropped" } }, FOCUS_ID), `done ${FOCUS_ID} (dropped)`)
})

test("memory search and list stay one line per row", () => {
  assert.equal(formatMemorySearch({ query: "flag", hits: [], count: 0 }), "no matches for flag")
  const hits = formatMemorySearch({
    query: "flag",
    hits: [
      { seq: 4, type: "user_message", body: "the flag belongs to its command" },
      { seq: 12, type: "tool_result", body: "ok" },
    ],
  }).split("\n")
  assert.deepEqual(hits, [" 4 user_message  the flag belongs to its command", "12 tool_result  ok"])
  assert.equal(formatMemories({ memories: [], count: 0 }), "no memories")
  const rows = formatMemories({
    memories: [
      { id: "m-1", kind: "fact", state: "active", text: "ctrl talks http", pinned: true },
      { id: "m-2", kind: "lesson", state: "archived", text: "grep before guessing" },
    ],
  }).split("\n")
  assert.deepEqual(rows, ["m-1  fact    active    ctrl talks http *", "m-2  lesson  archived  grep before guessing"])
})

test("proposal list, detail and the two writes each print one answer", () => {
  assert.equal(formatProposals({ proposals: [] }), "no proposals")
  assert.equal(
    formatProposals({ proposals: [{ id: PROPOSAL_ID, status: "proposed", task: "add focus", diffstat: "3 files changed" }] }),
    `${PROPOSAL_ID}  proposed  add focus  3 files changed`,
  )
  const detail = formatProposalDetail(
    {
      proposal: { id: PROPOSAL_ID, status: "proposed", task: "add focus", branch: "self/focus", base: "main", diffstat: "3 files" },
      diff: "+export const FOCUS_PATH = \"/api/focus\"",
    },
    PROPOSAL_ID,
  )
  assert.match(detail, new RegExp(`^${PROPOSAL_ID} — proposed$`, "mu"))
  assert.match(detail, /branch: self\/focus {2}base: main/u)
  assert.match(detail, /\+export const FOCUS_PATH/u)
  assert.equal(formatProposalApply({ applied: true, restarting: true }, PROPOSAL_ID), `applied ${PROPOSAL_ID} — ctrl is restarting`)
  assert.equal(formatProposalApply({ applied: true }, PROPOSAL_ID), `applied ${PROPOSAL_ID}`)
  assert.equal(
    formatProposalDiscard({ discarded: true, proposal: { id: PROPOSAL_ID, status: "discarded" } }, PROPOSAL_ID),
    `discarded ${PROPOSAL_ID} (discarded)`,
  )
})

test("settings print the value, its fallback and a clamp when the server made one", () => {
  const payload = REPLIES[SETTINGS_PATH] as CliSettingsPayload
  assert.equal(formatSettings(payload), "focusMaxConcurrent  8  (set)")
  assert.equal(
    formatSetting({ key: "focusMaxConcurrent", value: 8, fallback: 8, min: 0, max: 999, overridden: true }),
    "focusMaxConcurrent = 8  (set; fallback 8; range 0..999)",
  )
  assert.equal(formatSettingWrite(payload, "focusMaxConcurrent"), "focusMaxConcurrent = 8")
  assert.equal(
    formatSettingWrite({ settings: payload.settings, clamped: [{ key: "focusMaxConcurrent", requested: 1040, applied: 999 }] }, "focusMaxConcurrent"),
    "focusMaxConcurrent = 8 (clamped from 1040 to 999)",
  )
  assert.deepEqual(settingPatch("focusMaxConcurrent", "8"), { focusMaxConcurrent: 8 })
  assert.deepEqual(settingPatch("theme", "dark"), { theme: "dark" })
  assert.deepEqual(settingPatch("nosuchkey", "8"), { nosuchkey: "8" }, "an unknown key goes out untouched for the server to refuse")
})

test("doctor prints every line of the snapshot and survives a thin one", () => {
  const lines = formatDiagnostics(REPLIES[DIAGNOSTICS_CLI_PATH] as Record<string, never>).split("\n")
  assert.match(lines[0] ?? "", /^ctrl doctor — last 7 days, generated 2026-01-01T00:00:00\.000Z$/u)
  for (const name of ["workers:", "flakes:", "prompt cache:", "git:", "loop lag:", "slow ops:", "event reads:", "arg checks:", "streams:"]) {
    assert.ok(lines.some((line) => line.includes(name)), `doctor must print ${name}`)
  }
  assert.equal(lines.length, 10, lines.join("\n"))
  assert.deepEqual(formatDiagnostics({}).split("\n").length, 10, "a snapshot with no fields still prints every line")
})

test("auth status says whether the token this cli holds is accepted", () => {
  assert.equal(formatAuthStatus({ required: false, authenticated: false }), "auth: not required (this server only listens on loopback)")
  assert.equal(formatAuthStatus({ required: true, authenticated: true }), "auth: required, this token is accepted")
  assert.match(formatAuthStatus({ required: true, authenticated: false }), /no valid token/u)
})

test("a target the server does not have is a failure, not empty output", async () => {
  const missing = await run(["focus", "show", "focus-404"])
  assert.equal(missing.code, 1)
  assert.deepEqual(missing.out, [])
  assert.deepEqual(missing.err, ["ctrl: no focus item focus-404"])
  const setting = await run(["settings", "get", "baseBranch"])
  assert.equal(setting.code, 1)
  assert.deepEqual(setting.err, ["ctrl: no setting baseBranch"])
})

test("auth status exits 1 when the server wants a token and this cli has none", async () => {
  const stubWithAuth = await startStub(() => ({ status: 200, body: { required: true, authenticated: false } }))
  try {
    const flags = parseArgs(["auth", "status"])
    const out: string[] = []
    const code = await runCommand(
      { ...flags, host: stubWithAuth.host, port: stubWithAuth.port },
      { out: (line) => out.push(line), err: () => {}, env: {}, token: null },
    )
    assert.equal(code, 1)
    assert.match(out.join("\n"), /no valid token/u)
  } finally {
    await stubWithAuth.close()
  }
})

test("settings set types the value from the registry, so an int goes out as a number", async () => {
  const int = await run(["settings", "set", "focusMaxConcurrent", "8"])
  assert.equal(int.code, 0, int.err.join("\n"))
  assert.deepEqual(JSON.parse(stub.requests.at(-1)?.body ?? ""), { values: { focusMaxConcurrent: 8 } })
  const text = await run(["settings", "set", "theme", "dark"])
  assert.equal(text.code, 0, text.err.join("\n"))
  assert.deepEqual(JSON.parse(stub.requests.at(-1)?.body ?? ""), { values: { theme: "dark" } })
})

test("every path the new commands use is one the server already routes", () => {
  const unversioned = (path: string): string => unversion(new URL(path, "http://127.0.0.1").pathname).pathname
  const segmentsOf = (path: string): string[] => unversioned(path).split("/").filter((part) => part.length > 0)
  assert.equal(unversioned(focusListPath()), "/api/focus")
  assert.equal(unversioned(focusDetailPath()), "/api/focus")
  assert.equal(unversioned(focusItemPath(FOCUS_ID)), `/api/focus/${FOCUS_ID}`)
  assert.ok(isMemoryPath(unversioned(focusListPath()), segmentsOf(focusListPath())), "GET and DELETE /api/focus are memory routes")
  assert.equal(unversioned(memorySearchPath("flag")), "/api/search")
  assert.ok(isMemoryPath("/api/search", ["api", "search"]))
  assert.equal(unversioned(MEMORIES_PATH), "/api/memories")
  assert.ok(isMemoryPath("/api/memories", ["api", "memories"]))
  assert.equal(unversioned(PROPOSALS_PATH), "/api/proposals")
  assert.ok(isProposalPath(unversioned(PROPOSALS_PATH), segmentsOf(PROPOSALS_PATH)))
  assert.ok(isProposalPath(unversioned(proposalActionPath(PROPOSAL_ID, "apply")), segmentsOf(proposalActionPath(PROPOSAL_ID, "apply"))))
  assert.ok(isProposalPath(unversioned(proposalPath(PROPOSAL_ID)), segmentsOf(proposalPath(PROPOSAL_ID))))
  assert.equal(unversioned(SETTINGS_PATH), SERVER_SETTINGS_PATH)
  assert.equal(unversioned(DIAGNOSTICS_CLI_PATH), DIAGNOSTICS_PATH)
  assert.equal(unversioned(AUTH_STATUS_PATH), "/api/auth/status")
  assert.ok(isPublicPath(AUTH_STATUS_PATH), "the status route must stay reachable without a token, or the cli can never ask")
})

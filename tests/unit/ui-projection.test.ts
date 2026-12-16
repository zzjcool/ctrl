import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { jobPaths, listJobs, readJob, writeJobMeta } from "../../src/jobs/store.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { upsertFocus } from "../../src/memory/focus.ts"
import type { Proposal } from "../../src/memory/proposals.ts"
import { readCounts } from "../../src/server/counts-routes.ts"
import { jobSummary, lastLineOf } from "../../src/server/job-routes.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import { focusPanel, turnView } from "../../src/server/ui-projection.ts"
import { proposalList } from "../../src/server/ui-projection.ts"
import type { AppContext } from "../../src/server/route-shared.ts"
import { movedProjectionsStillInWeb } from "./app-source.ts"
import { rmTree } from "../support/scratch.ts"

const homes: string[] = []

const dbHandles: DatabaseSync[] = []

after(async () => {
  for (const db of dbHandles) db.close()
  for (const home of homes) await rmTree(home)
})

async function home(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-projection-"))
  homes.push(dir)
  return dir
}

const PREFIX = "assistant:"

function oldOneLine(text: unknown): string {
  return String(text ?? "").replace(/\s+/g, " ").trim()
}

function oldLastOutputLine(output: unknown): string {
  const lines = String(output ?? "").replace(/\r\n?/g, "\n").split("\n")
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = oldOneLine(lines[index])
    if (!line.startsWith(PREFIX)) continue
    const said = line.slice(PREFIX.length).trim()
    if (said !== "") return said
  }
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = oldOneLine(lines[index])
    if (line !== "" && line !== PREFIX) return line
  }
  return ""
}

function oldNormalizeJobState(value: unknown, code: number | null): string {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : ""
  if (raw === "exited" && code !== null && code !== 0) return "failed"
  if (raw === "running" || raw === "exited" || raw === "failed" || raw === "lost") return raw
  return raw || ""
}

const OLD_PROPOSAL_STATUSES = ["open", "failed", "applied", "discarded"]

const OLD_PROPOSAL_REASONS = ["green", "verification_failed", "no_changes", "timeout", "worker_failed", "settle_refused", "post_boot_failed", "experience_failed", "pre_merge_experience_failed", "post_boot_experience_failed", "timeout_green", "auto_applied", "manual", "manual_merged"]

const OLD_PROPOSAL_TEST_KEYS = ["typecheck", "unit", "e2e", "contract"]

function oldNormalizeProposalStatus(value: unknown): string {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : ""
  return OLD_PROPOSAL_STATUSES.includes(raw) ? raw : ""
}

function oldNormalizeProposalReason(value: unknown): string {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : ""
  return OLD_PROPOSAL_REASONS.includes(raw) ? raw : ""
}

function oldReadTestResult(value: unknown): { ok: boolean; output: string } | null {
  if (!value || typeof value !== "object") return null
  const entry = value as Record<string, unknown>
  return { ok: entry.ok === true, output: typeof entry.output === "string" ? entry.output : "" }
}

function oldReadProposalTests(value: unknown): Record<string, { ok: boolean; output: string } | null> {
  const source = value && typeof value === "object" ? (value as Record<string, unknown>) : null
  const tests: Record<string, { ok: boolean; output: string } | null> = {}
  for (const key of OLD_PROPOSAL_TEST_KEYS) tests[key] = oldReadTestResult(source === null ? null : source[key])
  return tests
}

function oldReadProposal(item: unknown): Record<string, unknown> | null {
  if (!item || typeof item !== "object") return null
  const entry = item as Record<string, unknown>
  const id = entry.id === undefined || entry.id === null ? "" : String(entry.id).trim()
  if (!id) return null
  const endedAt = entry.endedAt ?? entry.ended_at ?? null
  return {
    id,
    branch: typeof entry.branch === "string" ? entry.branch : "",
    base: typeof entry.base === "string" ? entry.base : "",
    task: typeof entry.task === "string" ? entry.task : "",
    summary: typeof entry.summary === "string" ? entry.summary : "",
    diffstat: typeof entry.diffstat === "string" ? entry.diffstat : "",
    status: oldNormalizeProposalStatus(entry.status),
    reason: oldNormalizeProposalReason(entry.reason),
    createdAt: typeof entry.createdAt === "string" ? entry.createdAt : String(entry.created_at ?? ""),
    endedAt: typeof endedAt === "string" ? endedAt : "",
    tests: oldReadProposalTests(entry.tests),
  }
}

function oldProposalTestState(result: { ok: boolean } | null): string {
  if (!result) return "unknown"
  return result.ok ? "ok" : "fail"
}

function oldCompareProposals(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const at = Date.parse(String(a.createdAt))
  const bt = Date.parse(String(b.createdAt))
  const av = Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY
  const bv = Number.isFinite(bt) ? bt : Number.NEGATIVE_INFINITY
  if (av !== bv) return bv - av
  return String(b.id).localeCompare(String(a.id))
}

function oldProposalsSignature(proposals: Array<Record<string, unknown>>): string {
  const parts: string[] = []
  for (const proposal of proposals) {
    const tests = proposal.tests as Record<string, { ok: boolean } | null>
    const marks = OLD_PROPOSAL_TEST_KEYS.map((key) => {
      const stateName = oldProposalTestState(tests[key] ?? null)
      return stateName === "unknown" ? "-" : stateName === "ok" ? "1" : "0"
    }).join("")
    parts.push(
      [
        proposal.id,
        proposal.status,
        proposal.reason,
        proposal.branch,
        proposal.createdAt,
        proposal.endedAt,
        proposal.diffstat,
        marks,
      ].join("\u0001"),
    )
  }
  return parts.join("\u0002")
}

const OLD_FOCUS_RANK: Record<string, number> = { doing: 0, open: 1, blocked: 2, done: 3, dropped: 4 }

function oldNormalizeFocusState(value: unknown): string {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : ""
  return Object.hasOwn(OLD_FOCUS_RANK, raw) ? raw : "open"
}

function oldCompareFocus(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const rank = OLD_FOCUS_RANK[oldNormalizeFocusState(a.state)] - OLD_FOCUS_RANK[oldNormalizeFocusState(b.state)]
  if (rank !== 0) return rank
  const at = Date.parse(String(a.updatedAt))
  const bt = Date.parse(String(b.updatedAt))
  const av = Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY
  const bv = Number.isFinite(bt) ? bt : Number.NEGATIVE_INFINITY
  if (av !== bv) return bv - av
  return (Number(b.seq ?? 0) || 0) - (Number(a.seq ?? 0) || 0)
}

function oldAsking(item: Record<string, unknown>): boolean {
  const refs = Array.isArray(item.blockedBy) ? (item.blockedBy as Array<Record<string, unknown>>) : []
  return item.state === "blocked" && item.ready !== true && refs.some((ref) => ref.met !== true && ref.kind === "user")
}

const TURN_PHASES = ["waiting", "thinking", "writing", "tool", "compacting", "retrying", "done"]

function oldNormalizeTurn(turn: unknown): Record<string, unknown> {
  if (!turn || typeof turn !== "object") return { running: false }
  const entry = turn as Record<string, unknown>
  const running = entry.running === true
  const phase = running && typeof entry.phase === "string" && TURN_PHASES.includes(entry.phase) ? entry.phase : ""
  const detail = running && typeof entry.detail === "string" && entry.detail !== "" ? entry.detail : undefined
  const step = running && typeof entry.step === "number" && Number.isInteger(entry.step) && entry.step >= 1 ? entry.step : undefined
  const contextTokens =
    running && typeof entry.contextTokens === "number" && Number.isInteger(entry.contextTokens) && entry.contextTokens >= 1
      ? entry.contextTokens
      : undefined
  const usage = entry.usage as Record<string, unknown> | undefined
  const live = usage !== undefined && usage !== null && usage.live === true
  const usable =
    usage !== undefined &&
    usage !== null &&
    typeof usage.outputTokens === "number" &&
    Number.isFinite(usage.outputTokens) &&
    usage.outputTokens >= 0 &&
    typeof usage.generatingMs === "number" &&
    Number.isFinite(usage.generatingMs) &&
    usage.generatingMs > 0 &&
    typeof usage.steps === "number" &&
    Number.isFinite(usage.steps) &&
    usage.steps >= (live ? 0 : 1)
  return {
    running,
    ...(typeof entry.startedAt === "string" ? { startedAt: entry.startedAt } : {}),
    ...(phase !== "" ? { phase } : {}),
    ...(phase === "tool" && typeof entry.tool === "string" && entry.tool !== "" ? { tool: entry.tool } : {}),
    ...(detail !== undefined ? { detail } : {}),
    ...(step !== undefined ? { step } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(running && typeof entry.partial === "string" && entry.partial !== "" ? { partial: entry.partial } : {}),
    ...(running && typeof entry.thinking === "string" && entry.thinking !== "" ? { thinking: entry.thinking } : {}),
    ...(running && usable ? { usage } : {}),
    ...(typeof entry.error === "string" && entry.error !== "" ? { error: entry.error } : {}),
    ...(entry.aborted === true ? { aborted: true } : {}),
  }
}

function withoutSettledPhase(view: Record<string, unknown>): Record<string, unknown> {
  const { phase: _phase, ...rest } = view
  return rest
}

test("the web modules no longer declare the projections the server now owns", () => {
  assert.deepEqual(movedProjectionsStillInWeb(), [])
})

test("the job state the api sends is the state the old client derived", async () => {
  const dir = await home()
  const metas = [
    { id: "20261210T010000Z-run001", extra: { pid: process.pid } },
    { id: "20261210T010001Z-exit01", extra: { pid: 1, exitedAt: "2026-12-10T01:00:05.000Z", code: 0 } },
    { id: "20261210T010002Z-fail01", extra: { pid: 1, exitedAt: "2026-12-10T01:00:05.000Z", code: 1 } },
    { id: "20261210T010003Z-kill01", extra: { pid: 1, exitedAt: "2026-12-10T01:00:05.000Z", code: null, signal: "SIGKILL" } },
    { id: "20261210T010004Z-lost01", extra: { pid: 1 } },
  ]
  for (const meta of metas) {
    writeJobMeta(dir, {
      id: meta.id,
      task: "看状态",
      cwd: "/w",
      model: "m",
      thinking: "high",
      startedAt: "2026-12-10T01:00:00.000Z",
      ...meta.extra,
    } as never)
  }
  const states = new Set<string>()
  for (const meta of metas) {
    const job = readJob(dir, meta.id)
    assert.ok(job !== undefined)
    const summary = jobSummary(job, dir)
    states.add(String(summary.state))
    assert.equal(
      summary.state,
      oldNormalizeJobState(summary.state, summary.code as number | null),
      `the payload state ${String(summary.state)} is one the old client would have rewritten`,
    )
  }
  assert.deepEqual([...states].sort(), ["exited", "failed", "killed", "running"], "every state the fixture can produce is covered")
  assert.equal(oldNormalizeJobState("exited", 1), "failed", "the rewrite the client used to make is now unreachable")
})

test("the last line the api sends is the line the old client picked out of the output", async () => {
  const dir = await home()
  const logs = [
    "",
    "\n\n\t\n",
    "→ bash: ls\n← ok",
    "→ bash: ls\n← ok\nassistant: 改好了",
    "assistant: 先看代码\n→ read: /tmp/a.js\nassistant: 改好了",
    "assistant:\n→ bash: ls",
    `step one\n${"y".repeat(400)}\n\n`,
    Array.from({ length: 20 }, (_, index) => `line ${index}`).join("\n"),
    `${"x".repeat(4000)}-tail`,
    "line one\r\nassistant: 收尾\r\n",
  ]
  for (const [index, log] of logs.entries()) {
    const id = `20261210T0000${String(index).padStart(2, "0")}Z-last${String(index).padStart(2, "0")}`
    writeJobMeta(dir, {
      id,
      task: "看最后一行",
      cwd: "/w",
      model: "m",
      thinking: "high",
      pid: 1,
      startedAt: "2026-12-10T00:00:00.000Z",
      exitedAt: "2026-12-10T00:00:05.000Z",
      code: 0,
    })
    await writeFile(jobPaths(dir, id).logPath, log, "utf8")
    const job = readJob(dir, id)
    assert.ok(job !== undefined)
    const summary = jobSummary(job, dir)
    const output = String(summary.output)
    assert.equal(summary.lastLine, oldLastOutputLine(output), `log ${index} picked a different last line`)
    assert.equal(summary.lastLine, lastLineOf(output), `log ${index} is not stable between reads`)
  }
})

test("the worker count the api sends is the count the old client made from the job list", async () => {
  const dir = await home()
  const running = "20261210T090000Z-run001"
  const running2 = "20261210T090002Z-run002"
  const exited = "20261210T090001Z-exit01"
  for (const [id, extra] of [
    [running, { pid: process.pid }],
    [running2, { pid: process.pid }],
    [exited, { pid: 1, exitedAt: "2026-12-10T09:10:00.000Z", code: 0 }],
  ] as const) {
    writeJobMeta(dir, {
      id,
      task: "数 worker",
      cwd: "/w",
      model: "m",
      thinking: "high",
      startedAt: "2026-12-10T09:00:00.000Z",
      ...extra,
    })
  }
  const listed = listJobs(dir, { limit: 50, offset: 0 })
  const summaries = listed.map((job) => jobSummary(job, dir))
  const oldCount = summaries.filter((summary) => summary.state === "running").length
  assert.equal(oldCount, 2, "the fixture holds two running jobs")

  const ctx = {
    agentHome: dir,
    jobs: { liveJobIds: () => summaries.filter((summary) => summary.state === "running").map((summary) => String(summary.id)) },
    memory: { handle: () => undefined },
  } as unknown as AppContext
  const counts = readCounts(ctx)
  assert.equal(counts.workers.known, true)
  assert.equal(counts.workers.count, oldCount, "the rail reads the same number the timeline used to count")
})

test("the proposal list the api sends is the normalized, sorted list the old client built", () => {
  const fixture = [
    { id: "older", branch: "self/older", base: "main", task: "旧", status: "OPEN", reason: " Green ", createdAt: "2026-01-01T00:00:00.000Z", tests: { typecheck: { ok: true } } },
    { id: "newer", branch: "self/newer", base: "main", task: "新", status: "applied", reason: "manual", createdAt: "2026-02-01T00:00:00.000Z", endedAt: "2026-02-02T00:00:00.000Z", diffstat: " 1 file ", tests: { typecheck: { ok: true }, unit: { ok: false, output: "boom" } } },
    { id: "same-a", branch: "self/a", base: "main", task: "同刻 a", status: "failed", reason: "nonsense", createdAt: "2026-03-01T00:00:00.000Z", tests: { e2e: { ok: true }, contract: { ok: true, output: "ok" } } },
    { id: "same-b", branch: "self/b", base: "main", task: "同刻 b", status: "bogus", reason: null, created_at: "2026-03-01T00:00:00.000Z" },
    { id: "", branch: "self/none", base: "main", task: "没有 id", status: "open", createdAt: "2026-03-02T00:00:00.000Z" },
  ] as unknown as Proposal[]

  const old = fixture
    .map((proposal) => oldReadProposal(proposal))
    .filter((proposal): proposal is Record<string, unknown> => proposal !== null)
    .sort(oldCompareProposals)

  const listed = proposalList(fixture)
  assert.deepEqual(
    listed.proposals.map((proposal) => proposal.id),
    old.map((proposal) => proposal.id),
    "the server order is the order the old client sorted into",
  )
  for (const [index, proposal] of listed.proposals.entries()) {
    const before = old[index] as Record<string, unknown>
    for (const key of ["id", "branch", "base", "task", "summary", "diffstat", "status", "reason", "createdAt", "endedAt"]) {
      assert.deepEqual(proposal[key], before[key], `proposal ${String(proposal.id)} changed its ${key}`)
    }
    assert.deepEqual(proposal.tests, before.tests, `proposal ${String(proposal.id)} changed its tests`)
  }
  assert.equal(listed.etag, oldProposalsSignature(old), "the etag is the signature the client used to recompute")
})

test("the etag moves only when the fields the old signature watched move", () => {
  const base = { id: "p1", branch: "self/p1", base: "main", task: "t", status: "open", createdAt: "2026-01-01T00:00:00.000Z", tests: { typecheck: { ok: true } } } as unknown as Proposal
  const first = proposalList([base]).etag
  assert.equal(proposalList([base]).etag, first, "an unchanged list keeps one signature")
  const retested = proposalList([{ ...base, tests: { typecheck: { ok: false } } } as unknown as Proposal]).etag
  assert.notEqual(retested, first, "a flipped test dot moves the signature")
  const renamed = proposalList([{ ...base, task: "别的任务" } as unknown as Proposal]).etag
  assert.equal(renamed, first, "the task text is not part of the signature the panel watches")
})

function focusDb(seedItems: Array<Record<string, unknown>>): DatabaseSync {
  const db = openMemoryDb(":memory:")
  dbHandles.push(db)
  for (const item of seedItems) upsertFocus(db, item as never)
  return db
}

function fakeRequest(): IncomingMessage {
  return {
    async *[Symbol.asyncIterator]() {
      yield Buffer.from("", "utf8")
    },
  } as unknown as IncomingMessage
}

async function focusCall(db: DatabaseSync, agentHome: string, query: string): Promise<Record<string, any>> {
  let payload = ""
  const raw = {
    writableEnded: false,
    writeHead() {
      return raw
    },
    end(chunk?: string) {
      payload = typeof chunk === "string" ? chunk : ""
      raw.writableEnded = true
      return raw
    },
  }
  const response = raw as unknown as ServerResponse
  const ctx = { agentHome, memory: { handle: () => db } } as unknown as AppContext
  const url = new URL(`http://127.0.0.1/api/focus${query}`)
  await handleMemoryRoutes(fakeRequest(), response, ctx, url, "GET", ["", "focus"])
  return JSON.parse(payload) as Record<string, any>
}

const FOCUS_FIXTURE = [
  { id: "foc-open-old", text: "旧的 open", state: "open", now: new Date("2026-12-01T00:00:00.000Z") },
  { id: "foc-doing", text: "在跑", state: "doing", now: new Date("2026-12-02T00:00:00.000Z"), evidence: ["跑了"] },
  { id: "foc-blocked", text: "阻塞", state: "blocked", now: new Date("2026-12-03T00:00:00.000Z"), why: "等 job" },
  { id: "foc-open-new", text: "新的 open", state: "open", now: new Date("2026-12-04T00:00:00.000Z") },
  { id: "foc-open-tie", text: "同刻的 open", state: "open", now: new Date("2026-12-04T00:00:00.000Z") },
  { id: "foc-review", text: "待复核", state: "review", now: new Date("2026-12-05T00:00:00.000Z") },
  { id: "foc-done", text: "做完", state: "done", now: new Date("2026-12-06T00:00:00.000Z") },
  { id: "foc-dropped", text: "放弃", state: "dropped", now: new Date("2026-12-07T00:00:00.000Z") },
]

test("the panel order the api sends is the order the old client sorted into", async () => {
  const db = focusDb(FOCUS_FIXTURE)
  const panel = await focusCall(db, "/nonexistent", "?view=panel")
  const items = panel.items as Array<Record<string, any>>
  const expected = [...items].sort(oldCompareFocus)
  assert.deepEqual(
    items.map((item) => item.id),
    expected.map((item) => item.id),
    "the panel came back in an order the old comparator would have rearranged",
  )
  const ranked = items.map((item) => oldNormalizeFocusState(item.state))
  const order = ["doing", "open", "blocked", "done", "dropped"]
  assert.deepEqual(
    ranked,
    [...ranked].sort((a, b) => order.indexOf(a) - order.indexOf(b)),
    "the rows still walk doing, open, blocked, done, dropped",
  )
})

test("one panel read carries the two lists the old client merged, in the same order", async () => {
  const db = focusDb(FOCUS_FIXTURE)
  const open = (await focusCall(db, "/nonexistent", "?state=open,doing,blocked,review&limit=all")).items as Array<Record<string, any>>
  const finished = (await focusCall(db, "/nonexistent", "?state=done,dropped&limit=50")).items as Array<Record<string, any>>
  const merged = new Map<string, Record<string, any>>()
  for (const item of open) merged.set(item.id, item)
  for (const item of finished) merged.set(item.id, item)
  const old = [...merged.values()].sort(oldCompareFocus)

  const panel = (await focusCall(db, "/nonexistent", "?view=panel")).items as Array<Record<string, any>>
  assert.deepEqual(
    panel.map((item) => item.id),
    old.map((item) => item.id),
    "the single panel read does not change which rows are on the panel or their order",
  )
  assert.equal(panel.length, FOCUS_FIXTURE.length, "every fixture row survives the merge")
})

test("the panel read keeps the finished page to fifty rows", async () => {
  const seeded = Array.from({ length: 60 }, (_, index) => ({
    id: `foc-done-${String(index).padStart(2, "0")}`,
    text: `做完 ${index}`,
    state: "done",
    now: new Date(Date.UTC(2026, 11, 1, 0, 0, index)),
  }))
  const db = focusDb(seeded)
  const panel = (await focusCall(db, "/nonexistent", "?view=panel")).items as Array<Record<string, any>>
  assert.equal(panel.length, 50, "the finished tail is still one fifty row page")
  const capped = panelFocus(db)
  assert.deepEqual(capped.map((item) => item.id), panel.map((item) => item.id), "the route and the projection agree on the page")
})

function panelFocus(db: DatabaseSync) {
  return focusPanel(db, {})
}

test("the asking flag the api sends is the badge the old client lit", async () => {
  const db = focusDb([
    { id: "foc-ask", text: "等你回答", state: "blocked", now: new Date("2026-12-01T00:00:00.000Z"), blockedBy: [{ kind: "user", note: "部署到哪台" }] },
    { id: "foc-signal", text: "等时间", state: "blocked", now: new Date("2026-12-02T00:00:00.000Z"), blockedBy: [{ kind: "signal", name: "wait", until: "2026-12-05T00:00:00.000Z" }] },
    { id: "foc-doing", text: "在跑", state: "doing", now: new Date("2026-12-03T00:00:00.000Z"), evidence: ["跑了"] },
    { id: "foc-open", text: "待做", state: "open", now: new Date("2026-12-04T00:00:00.000Z") },
  ])
  const items = (await focusCall(db, "/nonexistent", "?view=panel")).items as Array<Record<string, any>>
  let lit = 0
  for (const item of items) {
    assert.equal(item.asking, oldAsking(item), `${String(item.id)} changed whether it waits on the reader`)
    if (item.asking === true) lit += 1
  }
  assert.equal(lit, 1, "one question is waiting on the reader")
})

test("the turn the api sends carries only the fields the old client kept, with the same values", () => {
  const usage = { outputTokens: 380, generatingMs: 10_000, steps: 2 }
  const live = { outputTokens: 120, generatingMs: 3000, steps: 0, live: true }
  const turns: unknown[] = [
    null,
    undefined,
    {},
    { running: false },
    { running: false, phase: "done" },
    { running: true },
    { running: true, startedAt: "2026-12-10T00:00:00.000Z", phase: "waiting" },
    { running: true, phase: "tool", tool: "recall" },
    { running: true, phase: "writing", tool: "recall" },
    { running: true, phase: "spinning", tool: "recall" },
    { running: true, phase: "writing", partial: "一半" },
    { running: true, phase: "writing", partial: "" },
    { running: true, phase: "thinking", thinking: "想一下" },
    { running: true, phase: "waiting", detail: "准备上下文" },
    { running: true, phase: "waiting", detail: "" },
    { running: true, phase: "waiting", detail: 42 },
    { running: true, phase: "waiting", step: 1 },
    { running: true, phase: "waiting", step: 0 },
    { running: true, phase: "waiting", step: 1.5 },
    { running: true, phase: "waiting", step: "1" },
    { running: true, phase: "waiting", contextTokens: 32_000 },
    { running: true, phase: "waiting", contextTokens: 0 },
    { running: true, phase: "waiting", contextTokens: 1.5 },
    { running: true, phase: "waiting", contextTokens: "32000" },
    { running: false, phase: "done", detail: "准备上下文", step: 2, contextTokens: 32_000 },
    { running: true, phase: "writing", usage },
    { running: false, phase: "done", usage },
    { running: true, phase: "writing", usage: live },
    { running: true, phase: "writing", usage: { outputTokens: 120, generatingMs: 3000, steps: 0 } },
    { running: true, phase: "writing", usage: { outputTokens: "380", generatingMs: 10_000, steps: 1 } },
    { running: true, phase: "writing", usage: { outputTokens: 380, generatingMs: 0, steps: 1 } },
    { running: false, error: "boom" },
    { running: false, error: "" },
    { running: false, aborted: true },
    { running: true, private: "dropped" },
  ]
  for (const turn of turns) {
    const view = turnView(turn) as unknown as Record<string, unknown>
    const old = oldNormalizeTurn(turn)
    assert.deepEqual(
      view.running === false ? withoutSettledPhase(view) : view,
      old,
      `turn ${JSON.stringify(turn)} no longer matches what the client used to keep`,
    )
  }
  assert.equal(
    oldNormalizeTurn({ running: false, phase: "done" }).phase,
    undefined,
    "the client used to drop a settled phase",
  )
  assert.equal(
    turnView({ running: false, phase: "done" }).phase,
    "done",
    "the route keeps the terminal phase, which the running row never reads",
  )
  assert.equal(Object.hasOwn(turnView({ running: true, private: "kept" }), "private"), false, "an unknown field still leaves")
})

test("a turn the api sends carries the request clock beside the turn clock", () => {
  assert.deepEqual(
    turnView({ running: true, startedAt: "2026-12-10T00:00:00.000Z", requestStartedAt: "2026-12-10T00:00:05.000Z", phase: "waiting" }),
    { running: true, startedAt: "2026-12-10T00:00:00.000Z", requestStartedAt: "2026-12-10T00:00:05.000Z", phase: "waiting" },
    "both clocks reach the panel",
  )
  assert.equal(
    Object.hasOwn(turnView({ running: true, requestStartedAt: "" }), "requestStartedAt"),
    false,
    "an empty request stamp is not a clock",
  )
  assert.equal(
    Object.hasOwn(turnView({ running: false, requestStartedAt: "2026-12-10T00:00:05.000Z" }), "requestStartedAt"),
    false,
    "a settled turn carries no clock to draw",
  )
})

test("a turn the api sends carries waiting detail, request step and context tokens only while running", () => {
  assert.deepEqual(
    turnView({
      running: true,
      startedAt: "2026-12-10T00:00:00.000Z",
      requestStartedAt: "2026-12-10T00:00:05.000Z",
      phase: "waiting",
      detail: "准备上下文",
      step: 2,
      contextTokens: 320_000,
    }),
    {
      running: true,
      startedAt: "2026-12-10T00:00:00.000Z",
      requestStartedAt: "2026-12-10T00:00:05.000Z",
      phase: "waiting",
      detail: "准备上下文",
      step: 2,
      contextTokens: 320_000,
    },
  )
  for (const bad of [
    { detail: "" },
    { detail: 7 },
    { step: 0 },
    { step: -1 },
    { step: 1.5 },
    { step: Number.NaN },
    { step: "1" },
    { contextTokens: 0 },
    { contextTokens: -1 },
    { contextTokens: 1.5 },
    { contextTokens: Number.POSITIVE_INFINITY },
    { contextTokens: "32000" },
  ]) {
    const view = turnView({ running: true, phase: "waiting", ...bad }) as unknown as Record<string, unknown>
    const key = Object.keys(bad)[0] as string
    assert.equal(Object.hasOwn(view, key), false, `an invalid ${key} must not reach the client: ${JSON.stringify(bad)}`)
  }
  assert.deepEqual(
    turnView({ running: false, phase: "done", detail: "准备上下文", step: 2, contextTokens: 320_000 }),
    { running: false, phase: "done" },
    "a settled turn carries none of the running fields",
  )
})

test("the panel view is one read instead of the two the client used to fan out", async () => {
  const db = focusDb(FOCUS_FIXTURE)
  const panel = await focusCall(db, "/nonexistent", "?view=panel")
  assert.ok(Array.isArray(panel.items))
  const plain = await focusCall(db, "/nonexistent", "")
  assert.ok(Array.isArray(plain.items), "the unfiltered list still answers for every other reader")
})

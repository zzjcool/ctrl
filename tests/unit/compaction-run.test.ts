import assert from "node:assert/strict"
import { test } from "node:test"
import { COMPACTION_CONTRACT, COMPACTION_STALE_ERROR, recoverStaleCompactionRuns, runCompaction, type CompactionRunSummary } from "../../src/memory/compaction.ts"
import type { LlmCompleteRequest } from "../../src/engine/types.ts"
import { PROFILE_MAX_BYTES, writeProfile } from "../../src/memory/profile.ts"
import { ANCHOR_COMMAND_WORDS, ANCHOR_PATH_EXTENSIONS, anchorLosses } from "../../src/memory/compaction-guards.ts"
import {
  clearCompactionFailure,
  compactionFailureCount,
  compactionNeedsAttention,
  compactionRetryAfter,
  recordCompactionFailure,
} from "../../src/memory/compaction-backoff.ts"
import { rollbackCompactionOps } from "../../src/memory/compaction-rollback.ts"
import { addMemory, getMemory } from "../../src/memory/memories.ts"
import {
  activeCount,
  closeFixture,
  failingLlm,
  newFixture,
  opsRows,
  reply,
  scriptedLlm,
  stateOf,
  textOf,
} from "./compaction-fixture.ts"
import { call } from "./compaction-fixture.ts"

const BASE = Date.parse("2026-12-07T00:00:00.000Z")

const DEPLOY_A = "deploy runs npm run deploy from /srv/app on port 8080"
const DEPLOY_B = "deploy uses npm run deploy inside /srv/app, port 8080"
const DEPLOY_MERGED = "deploy runs npm run deploy from /srv/app, the service listens on port 8080"
const CACHE_OLD = "the cache TTL is 300 seconds in src/cache/ttl.ts"
const CACHE_NEW = "the cache TTL is 300 seconds in src/cache/ttl.ts and /srv/app/config/ttl.json overrides it"
const SWEEP = "the nightly sweep starts at 03:00 and writes /var/log/sweep.log"
const PINNED = "always run npm test before a commit"
const DECISION = "we chose WAL because readers must not block"
const IMPORTANT = "the migration must stay backwards compatible"
const PLAIN = [
  "the web client lives in src/web/public",
  "npm run typecheck runs tsc --noEmit",
  "the recall tool reads memories",
  "focus items are stored in the focus table",
  "search_context reads the event log",
  "the scheduler wakes on a timer",
  "config lives in src/settings",
  "the CLI entry is src/cli/index.ts",
  "contract tests live in tests/contract",
  "e2e tests drive a fake LLM",
  "the drawer shows memory state",
  "the board renders one column per state",
  "usage is recorded per model call",
]

interface Seeded {
  deployA: string
  deployB: string
  cache: string
  sweep: string
  pinned: string
  decision: string
  important: string
  plain: string[]
}

function seedTwenty(fixture: ReturnType<typeof newFixture>): Seeded {
  const texts = [DEPLOY_A, DEPLOY_B, CACHE_OLD, SWEEP, PINNED, DECISION, IMPORTANT, ...PLAIN]
  const ids = texts.map((text, index) => addMemory(fixture.db, { text, now: new Date(BASE + index * 1000) }).memory.id)
  const [deployA, deployB, cache, sweep, pinned, decision, important] = ids as [string, string, string, string, string, string, string]
  fixture.db.prepare("UPDATE memories SET pinned = 1 WHERE id = ?").run(pinned)
  fixture.db.prepare("UPDATE memories SET importance = 0.95 WHERE id = ?").run(important)
  fixture.db.prepare("UPDATE memories SET kind = 'decision' WHERE id = ?").run(decision)
  return { deployA, deployB, cache, sweep, pinned, decision, important, plain: ids.slice(7) }
}

const ORACLE_PATH = new RegExp(
  `(?:^|[^\\w.@+-])((?:(?:~|\\.{1,2})?\\/[\\w.@+-]+(?:\\/[\\w.@+-]+)*` +
    `|[\\w@+-][\\w.@+-]*(?:\\/[\\w.@+-]+)*\\.(?:${ANCHOR_PATH_EXTENSIONS.join("|")})))`,
  "g",
)

const ORACLE_COMMAND = new RegExp(`(?:^|[^\\w-])(${ANCHOR_COMMAND_WORDS.join("|")})(?![\\w-])`, "g")

function anchorsOf(text: string): { numbers: Set<string>; paths: Set<string>; commands: Set<string> } {
  const numbers = new Set<string>()
  for (const match of text.matchAll(/(?<!\w)\d+(?:\.\d+)?(?!\w)/g)) numbers.add(match[0])
  const paths = new Set<string>()
  for (const match of text.matchAll(ORACLE_PATH)) paths.add(String(match[1]).toLowerCase())
  const commands = new Set<string>()
  for (const match of text.matchAll(ORACLE_COMMAND)) commands.add(String(match[1]).toLowerCase())
  return { numbers, paths, commands }
}

function lostAnchors(sources: string[], target: string): string[] {
  const have = anchorsOf(target)
  const lost: string[] = []
  for (const source of sources) {
    const anchors = anchorsOf(source)
    for (const number of anchors.numbers) if (!have.numbers.has(number)) lost.push(`number ${number}`)
    for (const path of anchors.paths) if (!have.paths.has(path)) lost.push(`path ${path}`)
    for (const command of anchors.commands) if (!have.commands.has(command)) lost.push(`command ${command}`)
  }
  return lost
}

function runRow(fixture: ReturnType<typeof newFixture>, runId: string): Record<string, unknown> | undefined {
  return fixture.db.prepare("SELECT * FROM compaction_runs WHERE id = ?").get(runId) as Record<string, unknown> | undefined
}

function usageRows(fixture: ReturnType<typeof newFixture>): Array<Record<string, unknown>> {
  return fixture.db.prepare("SELECT * FROM usage WHERE kind = 'compaction' ORDER BY ts ASC, rowid ASC").all() as Array<
    Record<string, unknown>
  >
}

interface RunOne {
  seeded: Seeded
  summary: CompactionRunSummary
  first: string
}

async function runTheFoldedBatch(fixture: ReturnType<typeof newFixture>): Promise<RunOne> {
  const seeded = seedTwenty(fixture)
  const first = seeded.plain[0] as string
  const scripted = scriptedLlm([
    reply("working", [
      call("memory_merge", { ids: [seeded.deployA, seeded.deployB], text: DEPLOY_MERGED }, "c1"),
      call("memory_supersede", { olds: [seeded.cache], kind: "fact", text: CACHE_NEW, evidence: [seeded.cache] }, "c2"),
      call("memory_retire", { ids: [seeded.sweep], evidence: [first] }, "c3"),
      call("memory_retire", { ids: [seeded.pinned], evidence: [first] }, "c4"),
      call("memory_keep", { ids: [first] }, "c5"),
      call("memory_edge", { from: "mem-invented", to: first, kind: "related" }, "c6"),
    ]),
    reply("round one is done"),
    reply("still thinking", [call("memory_keep", { ids: ["mem-invented", "mem-also-invented"] }, "c7")]),
    reply("nothing left worth doing"),
  ])
  const summary = await runCompaction({
    db: fixture.db,
    llm: scripted.llm,
    home: fixture.home,
    cwd: fixture.home,
    now: () => new Date(BASE + 60_000),
  })
  return { seeded, summary, first }
}

function assertRunOutcome(fixture: ReturnType<typeof newFixture>, run: RunOne): void {
  const { seeded, summary, first } = run
  assert.equal(summary.batch.length, 20)
  assert.equal(activeCount(fixture), 17, "two rows folded into one and the pinned row became a tombstone")
  assert.equal(summary.stopped, "no-progress")
  assert.equal(summary.rounds, 2)
  assert.equal(summary.opsAccepted, 5)
  assert.equal(summary.opsRejected, 2)
  assert.equal(summary.hallucinated, 3)
  assert.equal(summary.digested, 6, "deployA, deployB, cache, sweep, the pinned row and the kept row")
  assert.equal(summary.error, undefined)
  assert.equal(stateOf(fixture, seeded.deployA), "merged")
  assert.equal(stateOf(fixture, seeded.deployB), "merged")
  assert.equal(stateOf(fixture, seeded.cache), "superseded")
  assert.equal(stateOf(fixture, seeded.sweep), "retired")
  assert.equal(stateOf(fixture, first), "live")
  assert.equal(summary.charsOut > 0 && summary.charsOut < summary.charsIn, true, `${summary.charsOut} < ${summary.charsIn}`)
  const untouched = [seeded.decision, seeded.important, ...seeded.plain.slice(1)]
  const originalText = new Map(untouched.map((id) => [id, textOf(fixture, id)]))
  for (const id of untouched) {
    assert.equal(stateOf(fixture, id), "raw", `${id} is untouched`)
    assert.equal(textOf(fixture, id), originalText.get(id), `${id} kept its exact text`)
  }
  assert.deepEqual([...summary.pending].sort(), [...untouched].sort(), "every undigested raw row is still pending")
}

function assertAnchorsSurvived(fixture: ReturnType<typeof newFixture>, seeded: Seeded): void {
  const mergedRow = fixture.db
    .prepare("SELECT text FROM memories WHERE state = 'live' AND into_id IS NULL AND text = ?")
    .get(DEPLOY_MERGED)
  assert.ok(mergedRow !== undefined, "the merged row is live")
  const supersedingId = getMemory(fixture.db, seeded.cache)?.intoId ?? ""
  const superseding = String(fixture.db.prepare("SELECT text FROM memories WHERE id = ?").get(supersedingId)?.text ?? "")
  const probe = anchorsOf(DEPLOY_A)
  assert.deepEqual([...probe.numbers], ["8080"], "the outside oracle reads numbers")
  assert.deepEqual([...probe.paths], ["/srv/app"], "the outside oracle reads paths")
  assert.deepEqual([...probe.commands], ["npm"], "the outside oracle reads commands")
  assert.ok(lostAnchors([DEPLOY_A], "the deploy just works").length > 0, "the outside oracle is not vacuous")
  const cases = [
    { sources: [DEPLOY_A, DEPLOY_B], text: DEPLOY_MERGED, what: "the merge" },
    { sources: [CACHE_OLD], text: superseding, what: "the supersede" },
  ]
  for (const entry of cases) {
    const sourceAnchors = entry.sources.map((text, index) => ({ id: `source-${index}`, text }))
    assert.deepEqual(anchorLosses(sourceAnchors, entry.text), [], `${entry.what} keeps every anchor the host checks`)
    assert.deepEqual(lostAnchors(entry.sources, entry.text), [], `${entry.what} keeps every anchor an outside reader sees`)
  }
  assert.equal(stateOf(fixture, seeded.pinned), "retired", "a protected row is a tombstone now, not a proposal")
  const protectedRow = fixture.db.prepare("SELECT reason FROM memories WHERE id = ?").get(seeded.pinned) as Record<string, unknown>
  assert.match(String(protectedRow.reason), /protected but retired anyway/u)
}

function assertRunRow(fixture: ReturnType<typeof newFixture>, summary: CompactionRunSummary): void {
  const row = runRow(fixture, summary.runId)
  assert.ok(row !== undefined)
  assert.equal(Number(row.rounds), 2)
  assert.equal(Number(row.ops_accepted), summary.opsAccepted)
  assert.equal(Number(row.ops_rejected), summary.opsRejected)
  assert.equal(Number(row.digested), summary.digested)
  assert.equal(Number(row.hallucinated), summary.hallucinated, "the run row keeps the invented id count, not just the summary")
  assert.equal(Number(row.hallucinated), 3)
  assert.equal(Number(row.tokens_in), summary.tokensIn)
  assert.equal(Number(row.tokens_out), summary.tokensOut)
  assert.equal(row.stopped, "no-progress")
  assert.equal(row.ended_at, new Date(BASE + 60_000).toISOString())
  assert.equal(Number(row.pending_at_start), 20)
  assert.deepEqual(JSON.parse(String(row.batch)).length, 20)
}

function assertCompactionUsage(fixture: ReturnType<typeof newFixture>, summary: CompactionRunSummary): void {
  const usage = usageRows(fixture)
  assert.equal(usage.length, 2, "one usage row per round, all under the compaction kind")
  for (const entry of usage) {
    assert.equal(Number(entry.prompt_tokens), 14, "both model calls of the round are summed")
    assert.equal(Number(entry.completion_tokens), 10)
    assert.equal(Number(entry.ok), 1)
    assert.equal(entry.model, "fake-model")
  }
  assert.equal(summary.tokensIn, 28)
  assert.equal(summary.tokensOut, 20)
}

test("a run folds duplicates, supersedes and retires, leaves the rest raw and counts hallucinated ids", async () => {
  const fixture = newFixture("ctrl-compaction-run-")
  try {
    const run = await runTheFoldedBatch(fixture)
    assertRunOutcome(fixture, run)
    assertAnchorsSurvived(fixture, run.seeded)
    assertRunRow(fixture, run.summary)
    assertCompactionUsage(fixture, run.summary)
  } finally {
    closeFixture(fixture)
  }
})

test("the rejected reasons of one round are fed back into the next round's prompt", async () => {
  const fixture = newFixture("ctrl-compaction-run-")
  try {
    const seeded = seedTwenty(fixture)
    const scripted = scriptedLlm([
      reply("working", [
        call("memory_keep", { ids: [seeded.plain[0] as string] }, "c0"),
        call("memory_retire", { ids: [seeded.decision], evidence: [seeded.plain[0]] }, "c1"),
      ]),
      reply("round one is done"),
      reply("nothing left"),
    ])
    await runCompaction({ db: fixture.db, llm: scripted.llm, home: fixture.home, cwd: fixture.home, now: () => new Date(BASE + 60_000) })
    const second = scripted.requests[2]
    assert.ok(second !== undefined)
    const lastUser = [...(second.messages ?? [])].reverse().find((message) => message.role === "user")
    const text = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content)
    assert.match(text, /rejected last round/)
    assert.match(text, /decisions are never retired/)
  } finally {
    closeFixture(fixture)
  }
})

test("the round prompt tells the model how big the profile is and what the budget is", async () => {
  const fixture = newFixture("ctrl-compaction-budget-")
  try {
    seedTwenty(fixture)
    const small = "## 系统现状\n- 记忆库是 SQLite"
    writeProfile(fixture.home, small)
    const scripted = scriptedLlm([reply("nothing to change")])
    await runCompaction({ db: fixture.db, llm: scripted.llm, home: fixture.home, cwd: fixture.home, now: () => new Date(BASE + 60_000) })
    const first = scripted.requests[0]
    assert.ok(first !== undefined, "the round must reach the model")
    const text = roundInputOf(first)
    const bytes = Buffer.byteLength(`${small}\n`, "utf8")
    assert.match(text, new RegExp(`profile\\.md is ${bytes} of 8192 bytes`, "u"), text)
    assert.match(text, /the prompt tail injects at most 8192 bytes of it/u, "both caps use the same unit")
    assert.doesNotMatch(text, /over budget/u, "a profile inside the budget is not nagged about")

    writeProfile(fixture.home, `${small}\n${"长".repeat(3_000)}`)
    const big = scriptedLlm([reply("nothing to change")])
    await runCompaction({ db: fixture.db, llm: big.llm, home: fixture.home, cwd: fixture.home, now: () => new Date(BASE + 60_000) })
    const oversized = roundInputOf(big.requests[0])
    assert.match(oversized, new RegExp(`of ${PROFILE_MAX_BYTES} bytes and the prompt tail injects at most ${PROFILE_MAX_BYTES}`, "u"))
    assert.match(oversized, /\d+ over budget: merge sections down/u)
    assert.match(oversized, /merge sections down/u)
    assert.match(oversized, /8192 bytes of it/u)
    assert.match(COMPACTION_CONTRACT, new RegExp(`${PROFILE_MAX_BYTES}`, "u"), "the contract names the budget too")
    assert.match(COMPACTION_CONTRACT, /shrinking replace may cut as deep as it likes/u)
  } finally {
    closeFixture(fixture)
  }
})

function roundInputOf(request: LlmCompleteRequest | undefined): string {
  assert.ok(request !== undefined, "the round must reach the model")
  const lastUser = [...(request.messages ?? [])].reverse().find((message) => message.role === "user")
  return typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content)
}

test("a round that accepts nothing and digests nothing ends the run as no-progress", async () => {
  const fixture = newFixture("ctrl-compaction-run-")
  try {
    seedTwenty(fixture)
    const scripted = scriptedLlm([reply("I would rather think about it")])
    const summary = await runCompaction({ db: fixture.db, llm: scripted.llm, home: fixture.home, cwd: fixture.home, now: () => new Date(BASE + 60_000) })
    assert.equal(summary.stopped, "no-progress")
    assert.equal(summary.rounds, 1)
    assert.equal(summary.opsAccepted, 0)
    assert.equal(summary.digested, 0)
    assert.equal(summary.pending.length, 20)
    assert.equal(opsRows(fixture).length, 0)
  } finally {
    closeFixture(fixture)
  }
})

test("the round cap stops a model that keeps talking without finishing the batch", async () => {
  const fixture = newFixture("ctrl-compaction-run-")
  try {
    const seeded = seedTwenty(fixture)
    const scripted = scriptedLlm([
      reply("kept one", [call("memory_keep", { ids: [seeded.plain[0] as string] }, "c1")]),
      reply("round one"),
      reply("kept another", [call("memory_keep", { ids: [seeded.plain[1] as string] }, "c2")]),
      reply("round two"),
      reply("kept a third", [call("memory_keep", { ids: [seeded.plain[2] as string] }, "c3")]),
      reply("round three"),
    ])
    const summary = await runCompaction({
      db: fixture.db,
      llm: scripted.llm,
      home: fixture.home,
      cwd: fixture.home,
      now: () => new Date(BASE + 60_000),
      roundCap: 3,
    })
    assert.equal(summary.stopped, "round-cap")
    assert.equal(summary.rounds, 3)
    assert.equal(summary.opsAccepted, 3)
    assert.equal(summary.pending.length, 17)
  } finally {
    closeFixture(fixture)
  }
})

test("the token budget stops a round before it overshoots", async () => {
  const fixture = newFixture("ctrl-compaction-run-")
  try {
    const seeded = seedTwenty(fixture)
    const scripted = scriptedLlm([
      reply("kept one", [call("memory_keep", { ids: [seeded.plain[0] as string] }, "c1")]),
      reply("round one"),
      reply("kept another", [call("memory_keep", { ids: [seeded.plain[1] as string] }, "c2")]),
      reply("round two"),
    ])
    const summary = await runCompaction({
      db: fixture.db,
      llm: scripted.llm,
      home: fixture.home,
      cwd: fixture.home,
      now: () => new Date(BASE + 60_000),
      tokenBudget: 12,
    })
    assert.equal(summary.stopped, "budget")
    assert.equal(summary.rounds, 1)
    assert.equal(scripted.calls(), 1, "the round stops before asking the model again")
    assert.equal(summary.tokensIn + summary.tokensOut, 12, "the cap buys one model call, not an unbounded round")
  } finally {
    closeFixture(fixture)
  }
})

test("a model that fails on its first call records the round, the failed usage row and can be retried", async () => {
  const fixture = newFixture("ctrl-compaction-run-")
  try {
    const seeded = seedTwenty(fixture)
    const before = new Map(seeded.plain.map((id) => [id, textOf(fixture, id)]))
    const failing = failingLlm("the model timed out")
    const failed = await runCompaction({ db: fixture.db, llm: failing.llm, home: fixture.home, cwd: fixture.home, now: () => new Date(BASE + 60_000) })
    assert.equal(failed.stopped, "failed")
    assert.match(String(failed.error), /the model timed out/)
    assert.equal(failed.opsAccepted, 0)
    assert.equal(failed.rounds, 1, "the round was attempted, so it is counted")
    assert.equal(opsRows(fixture).length, 0)
    for (const [id, text] of before) {
      assert.equal(stateOf(fixture, id), "raw")
      assert.equal(textOf(fixture, id), text)
    }
    const usage = usageRows(fixture)
    assert.equal(usage.length, 1, "a failed round still bills what it spent")
    assert.equal(Number(usage[0]?.ok), 0)
    assert.equal(Number(usage[0]?.prompt_tokens), 0)
    assert.equal(compactionFailureCount(fixture.db), 1)
    assert.ok(compactionRetryAfter(fixture.db) !== undefined)
    const row = runRow(fixture, failed.runId)
    assert.equal(row?.stopped, "failed")
    assert.equal(Number(row?.rounds), 1)
    assert.match(String(row?.error), /the model timed out/)

    const retry = scriptedLlm([
      reply("kept one", [call("memory_keep", { ids: [seeded.plain[0] as string] }, "c1")]),
      reply("done"),
    ])
    const summary = await runCompaction({ db: fixture.db, llm: retry.llm, home: fixture.home, cwd: fixture.home, now: () => new Date(BASE + 60_000) })
    assert.equal(summary.stopped, "no-progress")
    assert.equal(summary.opsAccepted, 1)
    assert.equal(stateOf(fixture, seeded.plain[0] as string), "live")
    assert.equal(compactionNeedsAttention(fixture.db), false)
    assert.equal(compactionFailureCount(fixture.db), 0, "a run that lands clears the failure ledger")
    assert.equal(compactionRetryAfter(fixture.db), undefined)
  } finally {
    closeFixture(fixture)
  }
})

test("a round that dies after a tool call keeps the accepted op, bills its tokens and stays consistent", async () => {
  const fixture = newFixture("ctrl-compaction-run-")
  try {
    const seeded = seedTwenty(fixture)
    const kept = seeded.plain[0] as string
    let calls = 0
    const llm = {
      model: "fake-model",
      async complete() {
        calls += 1
        if (calls === 1) return reply("keeping one", [call("memory_keep", { ids: [kept] }, "c1")])
        throw new Error("the model went away mid round")
      },
    }
    const summary = await runCompaction({ db: fixture.db, llm, home: fixture.home, cwd: fixture.home, now: () => new Date(BASE + 60_000) })
    assert.equal(summary.stopped, "failed")
    assert.match(String(summary.error), /mid round/)
    assert.equal(summary.rounds, 1)
    assert.equal(summary.opsAccepted, 1)
    assert.equal(stateOf(fixture, kept), "live", "an accepted op is atomic and stays")
    const indexed = Number(fixture.db.prepare("SELECT count(*) AS n FROM memories_fts").get()?.n)
    const active = Number(fixture.db.prepare("SELECT count(*) AS n FROM memories WHERE state IN ('raw', 'live')").get()?.n)
    assert.equal(indexed, active, "the full-text index and the memories table agree row for row")
    const usage = usageRows(fixture)
    assert.equal(usage.length, 1)
    assert.equal(Number(usage[0]?.ok), 0)
    assert.equal(Number(usage[0]?.prompt_tokens), 7, "the tokens of the call that did happen are billed")
    const accepted = opsRows(fixture).filter((row) => Number(row.accepted) === 1)
    assert.equal(accepted.length, 1, "no half-applied op")
    assert.deepEqual(JSON.parse(String(accepted[0]?.targets)), [kept])
    const raw = fixture.db.prepare("SELECT count(*) AS n FROM memories WHERE state = 'raw'").get()
    assert.equal(Number(raw?.n), 19, "no raw row is lost")
  } finally {
    closeFixture(fixture)
  }
})

test("a caller abort stops the run without counting as a failure", async () => {
  const fixture = newFixture("ctrl-compaction-run-")
  try {
    seedTwenty(fixture)
    const controller = new AbortController()
    const llm = {
      model: "fake-model",
      async complete() {
        controller.abort()
        throw new Error("the caller walked away")
      },
    }
    const summary = await runCompaction({
      db: fixture.db,
      llm,
      home: fixture.home,
      cwd: fixture.home,
      now: () => new Date(BASE + 60_000),
      signal: controller.signal,
    })
    assert.equal(summary.stopped, "aborted")
    assert.match(String(summary.error), /aborted by the caller/)
    assert.equal(compactionFailureCount(fixture.db), 0, "an abort is not a model failure")
    assert.equal(compactionNeedsAttention(fixture.db), false)
    assert.equal(runRow(fixture, summary.runId)?.stopped, "aborted")
  } finally {
    closeFixture(fixture)
  }
})

test("the run loop recovers a compaction_runs row a crashed process left in running", async () => {
  const fixture = newFixture("ctrl-compaction-run-")
  try {
    seedTwenty(fixture)
    fixture.db
      .prepare("INSERT INTO compaction_runs(id, started_at, ended_at, batch, stopped) VALUES ('run-stale', ?, NULL, '[]', 'running')")
      .run(new Date(BASE - 90 * 60_000).toISOString())
    assert.equal(recoverStaleCompactionRuns(fixture.db, new Date(BASE + 1_000)), 1)
    const stale = runRow(fixture, "run-stale")
    assert.equal(stale?.stopped, "failed")
    assert.equal(stale?.error, COMPACTION_STALE_ERROR)
    assert.equal(stale?.ended_at, new Date(BASE + 1_000).toISOString())
    fixture.db
      .prepare("INSERT INTO compaction_runs(id, started_at, ended_at, batch, stopped) VALUES ('run-stale-2', ?, NULL, '[]', 'running')")
      .run(new Date(BASE - 90 * 60_000).toISOString())
    const scripted = scriptedLlm([reply("nothing to do")])
    const summary = await runCompaction({ db: fixture.db, llm: scripted.llm, home: fixture.home, cwd: fixture.home, now: () => new Date(BASE + 60_000) })
    assert.equal(summary.stopped, "no-progress")
    assert.equal(runRow(fixture, "run-stale-2")?.stopped, "failed", "the new run sweeps the stale row before it starts")
  } finally {
    closeFixture(fixture)
  }
})

test("a new raw row written mid-round survives untouched and is not counted as digested", async () => {
  const fixture = newFixture("ctrl-compaction-run-")
  try {
    const seeded = seedTwenty(fixture)
    const kept = seeded.plain[0] as string
    let written: string | undefined
    let calls = 0
    const llm = {
      model: "fake-model",
      async complete() {
        calls += 1
        if (calls === 1) return reply("keeping one", [call("memory_keep", { ids: [kept] }, "c1")])
        if (calls === 2) {
          const added = addMemory(fixture.db, { text: "a memory remembered while the pass was running" })
          written = added.memory.id
          return reply("done for this round")
        }
        return reply("nothing left")
      },
    }
    const summary = await runCompaction({ db: fixture.db, llm, home: fixture.home, cwd: fixture.home, now: () => new Date(BASE + 60_000) })
    assert.ok(written !== undefined)
    assert.equal(stateOf(fixture, written), "raw", "the concurrent write is untouched")
    assert.equal(textOf(fixture, written), "a memory remembered while the pass was running")
    assert.equal(summary.batch.includes(written), false, "a row written after the batch was chosen is not in it")
    assert.equal(summary.pending.includes(written), false, "pending lists this batch's un-digested ids only")
    assert.equal(summary.digested, 1, "only the kept row of the batch was digested")
  } finally {
    closeFixture(fixture)
  }
})

test("more rejections than the feedback limit are summarised instead of silently dropped", async () => {
  const fixture = newFixture("ctrl-compaction-run-")
  try {
    const seeded = seedTwenty(fixture)
    const ghosts = Array.from({ length: 12 }, (_, index) => call("memory_keep", { ids: [`mem-ghost-${index}`] }, `g${index}`))
    const calls = [call("memory_keep", { ids: [seeded.plain[0] as string] }, "c0"), ...ghosts]
    const scripted = scriptedLlm([reply("bad round", calls), reply("round one"), reply("nothing left")])
    await runCompaction({ db: fixture.db, llm: scripted.llm, home: fixture.home, cwd: fixture.home, now: () => new Date(BASE + 60_000) })
    const second = scripted.requests[2]
    assert.ok(second !== undefined)
    const lastUser = [...(second.messages ?? [])].reverse().find((message) => message.role === "user")
    const text = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content)
    assert.match(text, /rejected last round/)
    assert.equal(text.split("- keep [").length - 1, 10, "ten rejections fit the prompt")
    assert.match(text, /and 2 more rejections withheld/)
  } finally {
    closeFixture(fixture)
  }
})

test("the failure ledger escalates to needs_attention after five failures without dropping a single raw row", () => {
  const fixture = newFixture("ctrl-compaction-run-")
  try {
    seedTwenty(fixture)
    const retries: string[] = []
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const record = recordCompactionFailure(fixture.db, new Date(BASE))
      retries.push(record.retryAfter)
      assert.equal(record.failures, attempt)
      assert.equal(record.needsAttention, attempt >= 5)
    }
    assert.deepEqual(retries, [
      new Date(BASE + 300_000).toISOString(),
      new Date(BASE + 1_800_000).toISOString(),
      new Date(BASE + 7_200_000).toISOString(),
      new Date(BASE + 7_200_000).toISOString(),
      new Date(BASE + 7_200_000).toISOString(),
    ])
    assert.equal(compactionFailureCount(fixture.db), 5)
    assert.equal(compactionNeedsAttention(fixture.db), true)
    const raw = fixture.db.prepare("SELECT count(*) AS n FROM memories WHERE state = 'raw'").get()
    assert.equal(Number(raw?.n), 20, "raw memories are never dropped, only retried")
    clearCompactionFailure(fixture.db)
    assert.equal(compactionNeedsAttention(fixture.db), false)
    assert.equal(compactionRetryAfter(fixture.db), undefined)
  } finally {
    closeFixture(fixture)
  }
})

test("an empty batch stops immediately as batch-empty and still writes its run row", async () => {
  const fixture = newFixture("ctrl-compaction-run-")
  try {
    addMemory(fixture.db, { text: "already live" })
    fixture.db.prepare("UPDATE memories SET state = 'live'").run()
    const scripted = scriptedLlm([])
    const summary = await runCompaction({ db: fixture.db, llm: scripted.llm, home: fixture.home, cwd: fixture.home, now: () => new Date(BASE + 60_000) })
    assert.equal(summary.stopped, "batch-empty")
    assert.equal(summary.rounds, 0)
    assert.equal(summary.batch.length, 0)
    assert.equal(scripted.requests.length, 0, "an empty batch never calls the model")
    const row = runRow(fixture, summary.runId)
    assert.equal(row?.stopped, "batch-empty")
    assert.equal(Number(row?.rounds), 0)
    assert.equal(usageRows(fixture).length, 0)
  } finally {
    closeFixture(fixture)
  }
})

test("a run whose ops are all withdrawn by rollback leaves the library exactly as it was", async () => {
  const fixture = newFixture("ctrl-compaction-run-")
  try {
    const seeded = seedTwenty(fixture)
    const scripted = scriptedLlm([
      reply("working", [
        call("memory_merge", { ids: [seeded.deployA, seeded.deployB], text: DEPLOY_MERGED }, "c1"),
        call("memory_retire", { ids: [seeded.sweep], evidence: [seeded.plain[0]] }, "c2"),
      ]),
      reply("done"),
    ])
    const summary = await runCompaction({ db: fixture.db, llm: scripted.llm, home: fixture.home, cwd: fixture.home, now: () => new Date(BASE + 60_000) })
    assert.equal(summary.opsAccepted, 2)
    const result = rollbackCompactionOps(fixture.db, { runId: summary.runId })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(stateOf(fixture, seeded.deployA), "raw")
    assert.equal(stateOf(fixture, seeded.deployB), "raw")
    assert.equal(stateOf(fixture, seeded.sweep), "raw")
    assert.equal(textOf(fixture, seeded.sweep), SWEEP)
    for (const id of seeded.plain) assert.equal(stateOf(fixture, id), "raw")
  } finally {
    closeFixture(fixture)
  }
})

test("the contract text names every memory tool, direct writes and the guard phrasings", () => {
  const contract = { COMPACTION_CONTRACT }
  for (const phrase of ["memory_keep", "memory_merge", "memory_supersede", "memory_retire", "memory_edge", "memory_promote"]) {
    assert.match(contract.COMPACTION_CONTRACT, new RegExp(phrase))
  }
  assert.match(contract.COMPACTION_CONTRACT, /Invented ids are rejected/)
  assert.match(contract.COMPACTION_CONTRACT, /keep every number, every path and every command line/)
  assert.match(contract.COMPACTION_CONTRACT, /target=agents_md writes directly into AGENTS\.md/)
  assert.match(contract.COMPACTION_CONTRACT, /Pinned, high-importance and keeper rows can be retired/)
  assert.match(contract.COMPACTION_CONTRACT, /Decisions are never retired/)
  assert.match(contract.COMPACTION_CONTRACT, /Use those ids directly with memory_keep/)
  assert.match(contract.COMPACTION_CONTRACT, /Do not call recall\(mode=ls\) to find or list the batch/)
  assert.doesNotMatch(contract.COMPACTION_CONTRACT, /only files a proposal/i)
  assert.doesNotMatch(contract.COMPACTION_CONTRACT, /human must approve/i)
})

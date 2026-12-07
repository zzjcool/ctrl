import assert from "node:assert/strict"
import { test } from "node:test"
import {
  COMPACTION_CONTRACT,
  COMPACTION_TOKEN_BUDGET,
  runCompaction,
  type CompactionRunSummary,
} from "../../src/memory/compaction.ts"
import {
  clearCompactionFailure,
  compactionFailureCount,
  compactionNeedsAttention,
  compactionRetryAfter,
  recordCompactionFailure,
} from "../../src/memory/compaction-backoff.ts"
import { rollbackCompactionOps } from "../../src/memory/compaction-rollback.ts"
import { addMemory, getMemory } from "../../src/memory/memories.ts"
import { activeCount, closeFixture, failingLlm, newFixture, opsRows, reply, scriptedLlm, stateOf, textOf } from "./compaction-fixture.ts"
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

function anchorsOf(text: string): { numbers: Set<string>; paths: Set<string>; commands: Set<string> } {
  const numbers = new Set<string>()
  for (const match of text.matchAll(/(?<!\w)\d+(?:\.\d+)?(?!\w)/g)) numbers.add(match[0])
  const paths = new Set<string>()
  for (const match of text.matchAll(/\/[\w.@+-]+(?:\/[\w.@+-]+)*|[\w@+-][\w.@+-]*\.(?:ts|json|log|md|js)/g)) {
    paths.add(match[0].toLowerCase())
  }
  const commands = new Set<string>()
  for (const match of text.matchAll(/\b(?:npm|npx|git|node|tsc)\b(?:[ \t]+[\w./:@=+-]+){0,2}/g)) commands.add(match[0].toLowerCase())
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
  assert.equal(activeCount(fixture), 18, "two rows are folded into one and nothing unrelated is merged")
  assert.equal(summary.stopped, "no-progress")
  assert.equal(summary.rounds, 2)
  assert.equal(summary.opsAccepted, 4)
  assert.equal(summary.opsRejected, 3)
  assert.equal(summary.hallucinated, 3)
  assert.equal(summary.digested, 5, "deployA, deployB, cache, sweep and the kept row left raw")
  assert.equal(summary.error, undefined)
  assert.equal(stateOf(fixture, seeded.deployA), "merged")
  assert.equal(stateOf(fixture, seeded.deployB), "merged")
  assert.equal(stateOf(fixture, seeded.cache), "superseded")
  assert.equal(stateOf(fixture, seeded.sweep), "retired")
  assert.equal(stateOf(fixture, first), "live")
  assert.equal(summary.charsOut > 0 && summary.charsOut < summary.charsIn, true, `${summary.charsOut} < ${summary.charsIn}`)
  const untouched = [seeded.pinned, seeded.decision, seeded.important, ...seeded.plain.slice(1)]
  for (const id of untouched) {
    assert.equal(stateOf(fixture, id), "raw", `${id} is untouched`)
    assert.equal(textOf(fixture, id).length > 0, true, `${id} kept its text`)
  }
  assert.deepEqual([...summary.pending].sort(), [...untouched].sort(), "every undigested raw row is still pending")
}

function assertAnchorsSurvived(fixture: ReturnType<typeof newFixture>, seeded: Seeded): void {
  const mergedRow = fixture.db
    .prepare("SELECT text FROM memories WHERE state = 'live' AND into_id IS NULL AND text = ?")
    .get(DEPLOY_MERGED)
  assert.ok(mergedRow !== undefined, "the merged row is live")
  assert.deepEqual(lostAnchors([DEPLOY_A, DEPLOY_B], DEPLOY_MERGED), [], "the merge keeps every anchor")
  const supersedingId = getMemory(fixture.db, seeded.cache)?.intoId ?? ""
  const superseding = fixture.db.prepare("SELECT text FROM memories WHERE id = ?").get(supersedingId)
  assert.deepEqual(lostAnchors([CACHE_OLD], String(superseding?.text)), [], "the supersede keeps every anchor")
  const proposals = fixture.db.prepare("SELECT * FROM memory_proposals").all() as Array<Record<string, unknown>>
  assert.equal(proposals.length, 1)
  assert.equal(proposals[0]?.op, "retire")
  assert.deepEqual(JSON.parse(String(proposals[0]?.targets)), [seeded.pinned])
}

function assertRunRow(fixture: ReturnType<typeof newFixture>, summary: CompactionRunSummary): void {
  const row = runRow(fixture, summary.runId)
  assert.ok(row !== undefined)
  assert.equal(Number(row.rounds), 2)
  assert.equal(Number(row.ops_accepted), summary.opsAccepted)
  assert.equal(Number(row.ops_rejected), summary.opsRejected)
  assert.equal(Number(row.digested), summary.digested)
  assert.equal(Number(row.tokens_in), summary.tokensIn)
  assert.equal(Number(row.tokens_out), summary.tokensOut)
  assert.equal(row.stopped, "no-progress")
  assert.equal(row.ended_at, new Date(BASE + 60_000).toISOString())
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
    await runCompaction({ db: fixture.db, llm: scripted.llm, home: fixture.home, cwd: fixture.home })
    const second = scripted.requests[2]
    assert.ok(second !== undefined)
    const lastUser = [...(second.messages ?? [])].reverse().find((message) => message.role === "user")
    const text = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content)
    assert.match(text, /rejected last round/)
    assert.match(text, /kind decision/)
    assert.match(text, /handed to memory_proposals/)
  } finally {
    closeFixture(fixture)
  }
})

test("a round that accepts nothing and digests nothing ends the run as no-progress", async () => {
  const fixture = newFixture("ctrl-compaction-run-")
  try {
    seedTwenty(fixture)
    const scripted = scriptedLlm([reply("I would rather think about it")])
    const summary = await runCompaction({ db: fixture.db, llm: scripted.llm, home: fixture.home, cwd: fixture.home })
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

test("the token budget stops the run before it spends past the cap", async () => {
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
      tokenBudget: 12,
    })
    assert.equal(summary.stopped, "budget")
    assert.equal(summary.rounds, 1)
    assert.equal(COMPACTION_TOKEN_BUDGET > 12, true)
  } finally {
    closeFixture(fixture)
  }
})

test("a model that fails leaves no state change, records the error and can be retried after the backoff", async () => {
  const fixture = newFixture("ctrl-compaction-run-")
  try {
    const seeded = seedTwenty(fixture)
    const before = new Map(seeded.plain.map((id) => [id, textOf(fixture, id)]))
    const failing = failingLlm("the model timed out")
    const failed = await runCompaction({ db: fixture.db, llm: failing.llm, home: fixture.home, cwd: fixture.home })
    assert.equal(failed.stopped, "failed")
    assert.match(String(failed.error), /the model timed out/)
    assert.equal(failed.opsAccepted, 0)
    assert.equal(failed.rounds, 0)
    assert.equal(opsRows(fixture).length, 0)
    for (const [id, text] of before) {
      assert.equal(stateOf(fixture, id), "raw")
      assert.equal(textOf(fixture, id), text)
    }
    assert.equal(compactionFailureCount(fixture.db), 1)
    assert.ok(compactionRetryAfter(fixture.db) !== undefined)
    const row = runRow(fixture, failed.runId)
    assert.equal(row?.stopped, "failed")
    assert.match(String(row?.error), /the model timed out/)

    const retry = scriptedLlm([
      reply("kept one", [call("memory_keep", { ids: [seeded.plain[0] as string] }, "c1")]),
      reply("done"),
    ])
    const summary = await runCompaction({ db: fixture.db, llm: retry.llm, home: fixture.home, cwd: fixture.home })
    assert.equal(summary.stopped, "no-progress")
    assert.equal(summary.opsAccepted, 1)
    assert.equal(stateOf(fixture, seeded.plain[0] as string), "live")
    assert.equal(compactionNeedsAttention(fixture.db), false)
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
    const summary = await runCompaction({ db: fixture.db, llm: scripted.llm, home: fixture.home, cwd: fixture.home })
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
    const summary = await runCompaction({ db: fixture.db, llm: scripted.llm, home: fixture.home, cwd: fixture.home })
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

test("the contract names the guards the host enforces", () => {
  const contract = { COMPACTION_CONTRACT }
  for (const phrase of ["memory_keep", "memory_merge", "memory_supersede", "memory_retire", "memory_edge", "memory_promote"]) {
    assert.match(contract.COMPACTION_CONTRACT, new RegExp(phrase))
  }
  assert.match(contract.COMPACTION_CONTRACT, /Invented ids are rejected/)
  assert.match(contract.COMPACTION_CONTRACT, /keep every number, every path and every command line/)
})

import assert from "node:assert/strict"
import { test } from "node:test"
import type { LlmClient, LlmResponse } from "../../src/engine/types.ts"
import { compactionFailureCount, compactionNeedsAttention, recordCompactionFailure } from "../../src/memory/compaction-backoff.ts"
import { readCompactionClaim } from "../../src/memory/compaction-claim.ts"
import { rawMemoryCount } from "../../src/memory/compaction-status.ts"
import { startBackgroundLoops } from "../../src/server/background-loops.ts"
import { createCompactionLoop } from "../../src/server/compaction-loop.ts"
import { __resetCompactionRunForTests, startCompactionRun } from "../../src/server/compaction-run.ts"
import { activeTaskNames } from "../../src/server/task-registry.ts"
import { closeFixture, failingLlm, newFixture, reply, scriptedLlm, seedTexts } from "./compaction-fixture.ts"

const TEXTS = [
  "deploy runs npm run deploy from /srv/app on port 8080",
  "the cache TTL is 300 seconds in src/cache/ttl.ts",
  "the nightly sweep starts at 03:00 and writes /var/log/sweep.log",
]

function runRows(fixture: ReturnType<typeof newFixture>): number {
  return Number(fixture.db.prepare("SELECT count(*) AS n FROM compaction_runs").get()?.n ?? 0)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function heldRun(hold: Promise<void>, answer: LlmResponse): LlmClient {
  return {
    model: "fake-model",
    async complete() {
      await hold
      return answer
    },
  }
}

test("a shut gate refuses before it claims anything", async () => {
  const fixture = newFixture("ctrl-compaction-runner-")
  try {
    seedTexts(fixture, TEXTS)
    const scripted = scriptedLlm([reply("nothing to do")])
    const refused = await startCompactionRun({
      db: fixture.db,
      llm: () => scripted.llm,
      home: fixture.home,
      lastEventAt: new Date(),
      now: () => new Date(),
    })
    assert.equal(refused.ok, false)
    if (refused.ok) return
    assert.equal(refused.kind, "not-due")
    assert.match(refused.reason, /agent is still active/u)
    assert.equal(runRows(fixture), 0, "a refused pass writes no run row")
    assert.equal(readCompactionClaim(fixture.db), undefined, "a refused pass leaves no claim behind")
    assert.equal(scripted.calls(), 0, "a refused pass never reaches the model")
  } finally {
    closeFixture(fixture)
  }
})

test("manual force skips the idle gate, runs the pass and releases its claim", async () => {
  const fixture = newFixture("ctrl-compaction-runner-")
  try {
    seedTexts(fixture, TEXTS)
    const scripted = scriptedLlm([reply("nothing worth changing")])
    const started = await startCompactionRun({
      db: fixture.db,
      llm: () => scripted.llm,
      home: fixture.home,
      force: true,
      lastEventAt: new Date(),
    })
    assert.equal(started.ok, true)
    if (!started.ok) return
    assert.equal(started.joined, false)
    assert.equal(started.summary.stopped, "no-progress")
    assert.equal(started.summary.batch.length, 3)
    assert.equal(started.status.raw, 3)
    assert.equal(started.status.last?.runId, started.summary.runId)
    assert.equal(runRows(fixture), 1)
    assert.equal(readCompactionClaim(fixture.db), undefined)
    assert.deepEqual(activeTaskNames(), [], "the task registration is released")
    assert.equal(scripted.calls(), 1, "one round is enough for a model that stops")
  } finally {
    closeFixture(fixture)
  }
})

test("two callers at once: the second is refused, and a joining caller shares the one run", async () => {
  const fixture = newFixture("ctrl-compaction-runner-")
  try {
    __resetCompactionRunForTests()
    seedTexts(fixture, TEXTS)
    let release: () => void = () => {}
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    const llm = heldRun(hold, reply("nothing worth changing"))
    const first = startCompactionRun({ db: fixture.db, llm: () => llm, home: fixture.home, force: true })
    await Promise.resolve()
    const second = await startCompactionRun({ db: fixture.db, llm: () => llm, home: fixture.home, force: true })
    assert.equal(second.ok, false)
    if (!second.ok) {
      assert.equal(second.kind, "busy")
      assert.match(second.reason, /already in flight/u)
    }
    const joined = startCompactionRun({ db: fixture.db, llm: () => llm, home: fixture.home, force: true, join: true })
    release()
    const done = await first
    const shared = await joined
    assert.equal(done.ok, true)
    assert.equal(shared.ok, true)
    if (!done.ok || !shared.ok) return
    assert.equal(shared.joined, true)
    assert.equal(shared.summary.runId, done.summary.runId, "the joining caller reads the run that was already going")
    assert.equal(runRows(fixture), 1)
  } finally {
    closeFixture(fixture)
  }
})

test("a claim another process holds refuses the run, and a stale one is taken over", async () => {
  const fixture = newFixture("ctrl-compaction-runner-")
  try {
    seedTexts(fixture, TEXTS)
    fixture.db
      .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('compaction_claim', ?)")
      .run(JSON.stringify({ token: "claim-other", pid: 4242, startedAt: new Date().toISOString() }))
    const scripted = scriptedLlm([reply("nothing worth changing")])
    const refused = await startCompactionRun({ db: fixture.db, llm: () => scripted.llm, home: fixture.home, force: true })
    assert.equal(refused.ok, false)
    if (!refused.ok) {
      assert.equal(refused.kind, "claimed")
      assert.match(refused.reason, /pid 4242/u)
    }
    assert.equal(runRows(fixture), 0)

    fixture.db
      .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('compaction_claim', ?)")
      .run(JSON.stringify({ token: "claim-crashed", pid: 4243, startedAt: new Date(Date.now() - 3_600_000).toISOString() }))
    const taken = await startCompactionRun({ db: fixture.db, llm: () => scripted.llm, home: fixture.home, force: true })
    assert.equal(taken.ok, true)
    assert.equal(runRows(fixture), 1, "a crashed process does not keep the library blocked")
    assert.equal(readCompactionClaim(fixture.db), undefined)
  } finally {
    closeFixture(fixture)
  }
})

test("a failing model backs off, five failures raise needs_attention, and a success clears it", async () => {
  const fixture = newFixture("ctrl-compaction-runner-")
  try {
    seedTexts(fixture, TEXTS)
    const failing = failingLlm("the model went away")
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const result = await startCompactionRun({ db: fixture.db, llm: () => failing.llm, home: fixture.home, force: true })
      assert.equal(result.ok, true)
      if (!result.ok) return
      assert.equal(result.summary.stopped, "failed")
      assert.equal(result.status.failures, attempt)
      assert.equal(result.status.needsAttention, attempt >= 5)
    }
    assert.equal(compactionFailureCount(fixture.db), 5)
    assert.equal(compactionNeedsAttention(fixture.db), true)
    assert.equal(rawMemoryCount(fixture.db), 3, "a failed pass drops no raw memory")

    const blocked = await startCompactionRun({ db: fixture.db, llm: () => failing.llm, home: fixture.home })
    assert.equal(blocked.ok, false)
    if (!blocked.ok) {
      assert.equal(blocked.kind, "not-due")
      assert.match(blocked.reason, /force runs it now/u)
      assert.ok(blocked.retryAt !== undefined)
    }

    const scripted = scriptedLlm([reply("nothing worth changing")])
    const cleared = await startCompactionRun({ db: fixture.db, llm: () => scripted.llm, home: fixture.home, force: true })
    assert.equal(cleared.ok, true)
    if (!cleared.ok) return
    assert.equal(cleared.status.failures, 0)
    assert.equal(cleared.status.needsAttention, false)
    assert.equal(cleared.status.retryAfter, null)
  } finally {
    closeFixture(fixture)
  }
})

test("startBackgroundLoops runs the compaction tick at boot and on its own interval, and stops it", async () => {
  let ticks = 0
  const loops = startBackgroundLoops(() => {}, 60_000, () => "http://127.0.0.1:9/models.json", {
    intervalMs: 5,
    tick: () => {
      ticks += 1
    },
  })
  try {
    assert.equal(ticks, 1, "the extra loop gets one tick the moment the server starts")
    await sleep(40)
    assert.ok(ticks > 1, `the interval keeps ticking (saw ${ticks})`)
    const seen = ticks
    loops.stop()
    await sleep(40)
    assert.equal(ticks, seen, "stopping the loops stops the compaction tick too")
  } finally {
    loops.stop()
  }
})

test("a model that cannot even be built fails the attempt without leaking its claim", async () => {
  const fixture = newFixture("ctrl-compaction-runner-")
  try {
    seedTexts(fixture, TEXTS)
    const broken = await startCompactionRun({
      db: fixture.db,
      llm: () => {
        throw new Error("Missing API key: set PI_DURABLE_API_KEY or configure auth.json")
      },
      home: fixture.home,
      force: true,
    })
    assert.equal(broken.ok, false)
    if (broken.ok) return
    assert.equal(broken.kind, "failed")
    assert.match(broken.reason, /could not be built: Missing API key/u)
    assert.equal(readCompactionClaim(fixture.db), undefined, "a claim is never left behind")
    assert.deepEqual(activeTaskNames(), [])
    assert.equal(compactionFailureCount(fixture.db), 1, "a config-level failure also backs off instead of retrying every tick")
    assert.equal(runRows(fixture), 0)
  } finally {
    closeFixture(fixture)
  }
})

test("automatic compaction stays off when the idle setting is zero", async () => {
  const fixture = newFixture("ctrl-compaction-runner-")
  try {
    seedTexts(fixture, TEXTS)
    const scripted = scriptedLlm([reply("nothing worth changing")])
    const refused = await startCompactionRun({
      db: fixture.db,
      llm: () => scripted.llm,
      home: fixture.home,
      idleMinutes: 0,
      lastEventAt: new Date(Date.now() - 3_600_000),
    })
    assert.equal(refused.ok, false)
    if (!refused.ok) {
      assert.equal(refused.kind, "not-due")
      assert.match(refused.reason, /dreamIdleMinutes = 0/u)
    }
    assert.equal(runRows(fixture), 0)
  } finally {
    closeFixture(fixture)
  }
})

test("the loop tick compacts a stale backlog, stays quiet while the agent is active, and names a failing pass", async () => {
  const fixture = newFixture("ctrl-compaction-loop-")
  try {
    const seeded = seedTexts(fixture, TEXTS)
    const stale = new Date(Date.now() - 4 * 3_600_000).toISOString()
    for (const id of seeded.ids) fixture.db.prepare("UPDATE memories SET created_at = ? WHERE id = ?").run(stale, id)
    const lines: string[] = []
    const scripted = scriptedLlm([reply("nothing worth changing")])
    const loop = createCompactionLoop({
      db: () => fixture.db,
      home: fixture.home,
      llm: () => scripted.llm,
      log: (line) => lines.push(line),
    })
    assert.equal(loop.intervalMs > 0, true)
    await loop.tick()
    assert.equal(runRows(fixture), 1, "a four hour old backlog is compacted without waiting for the idle window")
    assert.equal(lines.length, 0)

    const quiet = createCompactionLoop({
      db: () => fixture.db,
      home: fixture.home,
      llm: () => scripted.llm,
      enabled: false,
      log: (line) => lines.push(line),
    })
    await quiet.tick()
    assert.equal(runRows(fixture), 1, "a disabled loop starts nothing")

    for (let attempt = 0; attempt < 4; attempt += 1) recordCompactionFailure(fixture.db, new Date())
    fixture.db
      .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('compaction_retry_after', ?)")
      .run(new Date(Date.now() - 60_000).toISOString())
    fixture.db.prepare("UPDATE memories SET created_at = ? WHERE state = 'raw'").run(stale)
    fixture.db.prepare("UPDATE compaction_runs SET started_at = ?").run(stale)
    scripted.llm.complete = async () => {
      throw new Error("the model went away")
    }
    await loop.tick()
    assert.equal(runRows(fixture), 2)
    assert.match(lines.join("\n"), /compaction run run-.* failed: the model went away/u)
    assert.match(lines.join("\n"), /compaction failed 5 times in a row/u)
  } finally {
    closeFixture(fixture)
  }
})

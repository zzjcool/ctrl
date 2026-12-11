import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { LlmClient, LlmResponse } from "../../src/engine/types.ts"
import {
  COMPACTION_RUN_HISTORY,
  COMPACTION_STALE_ERROR,
  COMPACTION_TIMEOUT_ERROR,
  recoverStaleCompactionRuns,
  runCompaction,
} from "../../src/memory/compaction.ts"
import { compactionFailureCount, compactionNeedsAttention, recordCompactionFailure } from "../../src/memory/compaction-backoff.ts"
import { readCompactionClaim } from "../../src/memory/compaction-claim.ts"
import { insertMemoryProposal } from "../../src/memory/compaction-proposals.ts"
import { latestCompactionRun, rawMemoryCount } from "../../src/memory/compaction-status.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { getIntSetting } from "../../src/settings/settings.ts"
import { startBackgroundLoops } from "../../src/server/background-loops.ts"
import { createCompactionLoop } from "../../src/server/compaction-loop.ts"
import { startCompactionRun } from "../../src/server/compaction-runner.ts"
import { activeTaskNames } from "../../src/server/task-registry.ts"
import { call, closeFixture, failingLlm, newFixture, reply, scriptedLlm, seedTexts } from "./compaction-fixture.ts"
import { rmTreeSync } from "../support/scratch.ts"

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

function backdateClaim(fixture: ReturnType<typeof newFixture>, db: ReturnType<typeof openMemoryDb>, minutes: number): void {
  const claim = readCompactionClaim(fixture.db)
  assert.ok(claim !== undefined)
  db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('compaction_claim', ?)").run(
    JSON.stringify({ ...claim, startedAt: new Date(Date.now() - minutes * 60_000).toISOString() }),
  )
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
    assert.equal(refused.gateReason, "waiting")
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
    assert.equal(started.summary.stopped, "no-progress")
    assert.equal(started.summary.batch.length, 3)
    assert.equal(started.status.last?.runId, started.summary.runId)
    assert.equal(started.status.running, false, "the claim is released before the response is built")
    assert.equal(started.status.claim, null)
    assert.equal(runRows(fixture), 1)
    assert.equal(readCompactionClaim(fixture.db), undefined)
    assert.deepEqual(activeTaskNames(), [], "the task registration is released")
    assert.equal(scripted.calls(), 1, "one round is enough for a model that stops")
  } finally {
    closeFixture(fixture)
  }
})

test("two callers at once: the second is refused while the first is in flight", async () => {
  const fixture = newFixture("ctrl-compaction-runner-")
  try {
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
    release()
    const done = await first
    assert.equal(done.ok, true)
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
      .run(JSON.stringify({ token: "claim-crashed", pid: 4243, startedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() }))
    const taken = await startCompactionRun({ db: fixture.db, llm: () => scripted.llm, home: fixture.home, force: true })
    assert.equal(taken.ok, true)
    assert.equal(runRows(fixture), 1, "a crashed process does not keep the library blocked")
    assert.equal(readCompactionClaim(fixture.db), undefined)
  } finally {
    closeFixture(fixture)
  }
})

test("a failing model backs off, five failures raise needs_attention, and a pass that digests clears it", async () => {
  const fixture = newFixture("ctrl-compaction-runner-")
  try {
    const seeded = seedTexts(fixture, TEXTS)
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
      assert.equal(blocked.gateReason, "backoff")
      assert.match(blocked.reason, /force runs it now/u)
      assert.ok(blocked.retryAt !== undefined)
    }

    const idle = scriptedLlm([reply("nothing worth changing")])
    const stalled = await startCompactionRun({ db: fixture.db, llm: () => idle.llm, home: fixture.home, force: true })
    assert.equal(stalled.ok, true)
    if (!stalled.ok) return
    assert.equal(stalled.summary.stopped, "no-progress")
    assert.equal(stalled.status.failures, 5, "a pass that left every raw memory in place does not wipe the failure ledger")

    const keeping = scriptedLlm([reply("kept them", [call("memory_keep", { ids: seeded.ids })])])
    const cleared = await startCompactionRun({ db: fixture.db, llm: () => keeping.llm, home: fixture.home, force: true })
    assert.equal(cleared.ok, true)
    if (!cleared.ok) return
    assert.equal(cleared.summary.opsAccepted, 1)
    assert.equal(cleared.status.failures, 0)
    assert.equal(cleared.status.needsAttention, false)
    assert.equal(cleared.status.retryAfter, null)
  } finally {
    closeFixture(fixture)
  }
})

test("startBackgroundLoops runs the compaction tick at boot and on its own interval, and stops it", async () => {
  assert.equal(getIntSetting("dreamTickMs"), 60_000, "the loop's default period is the shipped setting")
  let ticks = 0
  let secondTick: () => void = () => {}
  const ran = new Promise<void>((resolve) => {
    secondTick = resolve
  })
  const loops = startBackgroundLoops(() => {}, 60_000, () => "http://127.0.0.1:9/models.json", {
    intervalMs: 5,
    tick: () => {
      ticks += 1
      if (ticks === 2) secondTick()
    },
  })
  try {
    assert.equal(ticks, 1, "the extra loop gets one tick the moment the server starts")
    const held = setInterval(() => {}, 5)
    try {
      await ran
    } finally {
      clearInterval(held)
    }
    assert.ok(ticks >= 2, `the interval keeps ticking (saw ${ticks})`)
    loops.stop()
    const seen = ticks
    await sleep(40)
    assert.equal(ticks, seen, "stopping the loops stops the compaction tick too")
  } finally {
    loops.stop()
  }
})

test("an async tick that rejects is caught instead of becoming an unhandled rejection", async () => {
  const written: string[] = []
  const original = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: unknown) => {
    written.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  const loops = startBackgroundLoops(() => {}, 60_000, () => "http://127.0.0.1:9/models.json", {
    intervalMs: 10,
    tick: async () => {
      throw new Error("the tick fell over")
    },
  })
  try {
    await sleep(40)
  } finally {
    loops.stop()
    process.stderr.write = original
  }
  assert.match(written.join(""), /background tick failed: the tick fell over/u)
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

test("automatic compaction stays off when the idle setting is zero, and a manual run still goes through", async () => {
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
      assert.equal(refused.gateReason, "auto-off")
      assert.match(refused.reason, /dreamIdleMinutes = 0/u)
    }
    assert.equal(runRows(fixture), 0)

    const manual = await startCompactionRun({
      db: fixture.db,
      llm: () => scripted.llm,
      home: fixture.home,
      idleMinutes: 0,
      trigger: "manual",
      lastEventAt: new Date(Date.now() - 3_600_000),
    })
    assert.equal(manual.ok, true, "an explicit request is not what dreamIdleMinutes = 0 switches off")
    assert.equal(runRows(fixture), 1)
  } finally {
    closeFixture(fixture)
  }
})

test("automatic runs wait out the cooldown after a pass, and force is not held back", async () => {
  const fixture = newFixture("ctrl-compaction-runner-")
  try {
    seedTexts(fixture, TEXTS)
    const stale = new Date(Date.now() - 4 * 3_600_000)
    fixture.db.prepare("UPDATE memories SET created_at = ? WHERE state = 'raw'").run(stale.toISOString())
    const scripted = scriptedLlm([reply("nothing worth changing")])
    const first = await startCompactionRun({
      db: fixture.db,
      llm: () => scripted.llm,
      home: fixture.home,
      lastEventAt: stale,
      now: () => new Date(),
    })
    assert.equal(first.ok, true)
    if (!first.ok) return
    assert.equal(first.summary.stopped, "no-progress")
    assert.equal(runRows(fixture), 1)

    const cooling = await startCompactionRun({
      db: fixture.db,
      llm: () => scripted.llm,
      home: fixture.home,
      lastEventAt: stale,
      now: () => new Date(),
    })
    assert.equal(cooling.ok, false)
    if (!cooling.ok) {
      assert.equal(cooling.kind, "not-due")
      assert.equal(cooling.gateReason, "cooldown")
      assert.match(cooling.reason, /a compaction run just finished/u)
      assert.ok(cooling.retryAt !== undefined)
      assert.ok(Date.parse(cooling.retryAt) - Date.now() > 14 * 60_000)
    }
    assert.equal(runRows(fixture), 1, "a cooling-down tick writes no run row")

    const cooled = await startCompactionRun({
      db: fixture.db,
      llm: () => scripted.llm,
      home: fixture.home,
      lastEventAt: stale,
      now: () => new Date(Date.now() + 15 * 60_000),
    })
    assert.equal(cooled.ok, true, "once the cooldown passes the automatic path opens again")

    const forced = await startCompactionRun({
      db: fixture.db,
      llm: () => scripted.llm,
      home: fixture.home,
      force: true,
      now: () => new Date(),
    })
    assert.equal(forced.ok, true, "force runs now even inside the cooldown")
  } finally {
    closeFixture(fixture)
  }
})

test("raw memories that all wait on pending proposals are not due, and add no run row", async () => {
  const fixture = newFixture("ctrl-compaction-runner-")
  try {
    const seeded = seedTexts(fixture, TEXTS)
    for (const id of seeded.ids) {
      insertMemoryProposal(fixture.db, {
        op: "retire",
        runId: "run-earlier",
        targets: [id],
        evidence: [id],
        payload: { op: "retire", ids: [id], evidence: [id] },
        now: new Date(Date.now() - 5 * 3_600_000),
      })
    }
    fixture.db.prepare("UPDATE memories SET created_at = ? WHERE state = 'raw'").run(new Date(Date.now() - 4 * 3_600_000).toISOString())
    const scripted = scriptedLlm([reply("nothing worth changing")])
    const refused = await startCompactionRun({
      db: fixture.db,
      llm: () => scripted.llm,
      home: fixture.home,
      lastEventAt: new Date(Date.now() - 4 * 3_600_000),
    })
    assert.equal(refused.ok, false)
    if (!refused.ok) {
      assert.equal(refused.kind, "not-due")
      assert.equal(refused.gateReason, "all-pending")
      assert.match(refused.reason, /human proposal decision/u)
    }
    assert.equal(runRows(fixture), 0, "a batch that a human has to decide writes no empty run row")
    assert.equal(scripted.calls(), 0)
    assert.equal(rawMemoryCount(fixture.db), 3, "the parked rows stay raw")
  } finally {
    closeFixture(fixture)
  }
})

test("a run that overruns its timeout stops as failed, records the failure and leaves the raw rows alone", async () => {
  const fixture = newFixture("ctrl-compaction-runner-")
  try {
    seedTexts(fixture, TEXTS)
    const hanging: LlmClient = {
      model: "fake-model",
      complete: (request) =>
        new Promise<LlmResponse>((_resolve, reject) => {
          const guard = setTimeout(() => reject(new Error("the request was never aborted")), 5_000)
          request.signal?.addEventListener("abort", () => {
            clearTimeout(guard)
            reject(new Error("the request was aborted"))
          })
        }),
    }
    const summary = await runCompaction({ db: fixture.db, llm: hanging, home: fixture.home, timeoutMs: 20 })
    assert.equal(summary.stopped, "failed")
    assert.match(String(summary.error), new RegExp(COMPACTION_TIMEOUT_ERROR, "u"))
    assert.equal(compactionFailureCount(fixture.db), 1, "a timed out run backs off instead of retrying every tick")
    assert.equal(rawMemoryCount(fixture.db), 3)
    assert.equal(latestCompactionRun(fixture.db)?.stopped, "failed")
  } finally {
    closeFixture(fixture)
  }
})

test("a takeover leaves the running pass it replaced with its own accounting, and the new claim survives it", async () => {
  const fixture = newFixture("ctrl-compaction-runner-")
  const second = mkdtempSync(path.join(tmpdir(), "ctrl-compaction-takeover-"))
  const other = openMemoryDb(memoryDbPath(fixture.home))
  try {
    seedTexts(fixture, TEXTS)
    let releaseFirst: () => void = () => {}
    const firstHold = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let releaseSecond: () => void = () => {}
    const secondHold = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })
    const first = startCompactionRun({
      db: fixture.db,
      llm: () => heldRun(firstHold, reply("nothing worth changing")),
      home: fixture.home,
      force: true,
    })
    await Promise.resolve()
    backdateClaim(fixture, other, 90)
    const taken = startCompactionRun({
      db: other,
      llm: () => heldRun(secondHold, reply("nothing worth changing")),
      home: second,
      force: true,
    })
    await Promise.resolve()
    const takenClaim = readCompactionClaim(other)
    assert.ok(takenClaim !== undefined, "the second handle claimed the library after the first went stale")

    releaseFirst()
    const replaced = await first
    assert.equal(replaced.ok, true)
    assert.equal(readCompactionClaim(other)?.token, takenClaim.token, "the replaced pass cannot release the new claim")

    releaseSecond()
    const winner = await taken
    assert.equal(winner.ok, true)
    if (!winner.ok || !replaced.ok) return
    assert.notEqual(winner.summary.runId, replaced.summary.runId)
    const rows = fixture.db.prepare("SELECT id, stopped FROM compaction_runs ORDER BY started_at ASC, rowid ASC").all()
    assert.equal(rows.length, 2, "each pass wrote exactly one row")
    const byId = new Map(rows.map((row) => [String(row.id), String(row.stopped)]))
    assert.equal(byId.get(replaced.summary.runId), "no-progress")
    assert.equal(byId.get(winner.summary.runId), "no-progress")
    assert.equal(readCompactionClaim(other), undefined)

    const scripted = scriptedLlm([reply("nothing worth changing")])
    const again = await startCompactionRun({ db: other, llm: () => scripted.llm, home: second, force: true })
    assert.equal(again.ok, true, "a third pass still starts after the takeover settled")
    assert.equal(runRows(fixture), 3)
  } finally {
    other.close()
    closeFixture(fixture)
    rmTreeSync(second)
  }
})

test("the run table keeps its most recent two hundred rows", async () => {
  const fixture = newFixture("ctrl-compaction-runner-")
  try {
    assert.equal(COMPACTION_RUN_HISTORY, 200)
    seedTexts(fixture, TEXTS)
    const insert = fixture.db.prepare(
      "INSERT INTO compaction_runs(id, started_at, ended_at, batch, rounds, ops_accepted, ops_rejected, digested, " +
        "chars_in, chars_out, tokens_in, tokens_out, pending_at_start, stopped, error) VALUES (?, ?, ?, '[]', 0, 0, 0, 0, 0, 0, 0, 0, 0, 'batch-empty', NULL)",
    )
    for (let index = 0; index < 205; index += 1) {
      const at = new Date(Date.now() - (300 - index) * 60_000).toISOString()
      insert.run(`run-old-${index}`, at, at)
    }
    const scripted = scriptedLlm([reply("nothing worth changing")])
    const started = await startCompactionRun({ db: fixture.db, llm: () => scripted.llm, home: fixture.home, force: true })
    assert.equal(started.ok, true)
    assert.equal(runRows(fixture), COMPACTION_RUN_HISTORY + 1, "the history is trimmed to two hundred before this run adds its own row")
    assert.equal(fixture.db.prepare("SELECT count(*) AS n FROM compaction_runs WHERE id = 'run-old-0'").get()?.n, 0)
    if (started.ok) {
      assert.equal(fixture.db.prepare("SELECT count(*) AS n FROM compaction_runs WHERE id = ?").get(started.summary.runId)?.n, 1)
    }
  } finally {
    closeFixture(fixture)
  }
})

test("a crash left running is recovered only once it is older than the claim window", () => {
  const fixture = newFixture("ctrl-compaction-runner-")
  try {
    const insert = fixture.db.prepare(
      "INSERT INTO compaction_runs(id, started_at, ended_at, batch, rounds, ops_accepted, ops_rejected, digested, " +
        "chars_in, chars_out, tokens_in, tokens_out, pending_at_start, stopped, error) VALUES (?, ?, NULL, '[]', 0, 0, 0, 0, 0, 0, 0, 0, 0, 'running', NULL)",
    )
    const now = new Date()
    insert.run("run-fresh", new Date(now.getTime() - 10 * 60_000).toISOString())
    insert.run("run-crashed", new Date(now.getTime() - 90 * 60_000).toISOString())
    assert.equal(recoverStaleCompactionRuns(fixture.db, now), 1)
    const fresh = fixture.db.prepare("SELECT stopped, ended_at FROM compaction_runs WHERE id = 'run-fresh'").get()
    assert.equal(fresh?.stopped, "running", "a pass that is still inside the run timeout is left alone")
    assert.equal(fresh?.ended_at, null)
    const crashed = fixture.db.prepare("SELECT stopped, error FROM compaction_runs WHERE id = 'run-crashed'").get()
    assert.equal(crashed?.stopped, "failed")
    assert.equal(crashed?.error, COMPACTION_STALE_ERROR)
    assert.equal(compactionFailureCount(fixture.db), 1, "a run the process never finished enters the failure ledger")
    assert.equal(recoverStaleCompactionRuns(fixture.db, now), 0, "recovery is not repeated once the row is marked")
  } finally {
    closeFixture(fixture)
  }
})

test("the loop tick compacts a stale backlog, stays quiet while the gate is shut, and names a failing pass", async () => {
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
    assert.equal(loop.intervalMs, 60_000, "the loop takes its period from the dreamTickMs setting")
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

    const shut = createCompactionLoop({
      db: () => fixture.db,
      home: fixture.home,
      llm: () => scripted.llm,
      log: (line) => lines.push(line),
    })
    await shut.tick()
    assert.equal(runRows(fixture), 1, "a tick inside the cooldown starts nothing")
    assert.equal(lines.length, 1, "the first shut tick names the reason it refused")
    assert.match(lines[0] ?? "", /compaction did not start \(cooldown\)/u)
    await shut.tick()
    assert.equal(lines.length, 1, "a gate that keeps the same reason stays silent on later ticks")

    for (let attempt = 0; attempt < 4; attempt += 1) recordCompactionFailure(fixture.db, new Date())
    fixture.db
      .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('compaction_retry_after', ?)")
      .run(new Date(Date.now() - 60_000).toISOString())
    fixture.db.prepare("UPDATE memories SET created_at = ? WHERE state = 'raw'").run(stale)
    fixture.db.prepare("UPDATE compaction_runs SET started_at = ?, ended_at = ?").run(stale, stale)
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

test("a tick while a pass is in flight does nothing and says nothing", async () => {
  const fixture = newFixture("ctrl-compaction-loop-")
  try {
    seedTexts(fixture, TEXTS)
    const lines: string[] = []
    let release: () => void = () => {}
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    const running = startCompactionRun({
      db: fixture.db,
      llm: () => heldRun(hold, reply("nothing worth changing")),
      home: fixture.home,
      force: true,
    })
    await Promise.resolve()
    const loop = createCompactionLoop({
      db: () => fixture.db,
      home: fixture.home,
      llm: () => heldRun(hold, reply("x")),
      log: (line) => lines.push(line),
    })
    await loop.tick()
    assert.deepEqual(lines, [], "an in-flight pass is not a reason to log on every tick")
    assert.equal(runRows(fixture), 1)
    release()
    const settled = await running
    assert.equal(settled.ok, true)
  } finally {
    closeFixture(fixture)
  }
})

test("a fresh backlog with no last run waits for the idle window and names why", async () => {
  const fixture = newFixture("ctrl-compaction-loop-")
  try {
    const id = addMemory(fixture.db, { text: TEXTS[0] as string }).memory.id
    const lines: string[] = []
    const scripted = scriptedLlm([reply("nothing worth changing")])
    const loop = createCompactionLoop({
      db: () => fixture.db,
      home: fixture.home,
      llm: () => scripted.llm,
      log: (line) => lines.push(line),
    })
    await loop.tick()
    assert.equal(runRows(fixture), 0)
    assert.equal(lines.length, 1, "the first not-due tick names the reason it refused")
    assert.match(lines[0] ?? "", /compaction did not start \(waiting\)/u)
    assert.equal(scripted.calls(), 0)
    assert.equal(fixture.db.prepare("SELECT state FROM memories WHERE id = ?").get(id)?.state, "raw")
  } finally {
    closeFixture(fixture)
  }
})

test("the loop names each new gate reason once while the gate keeps refusing", async () => {
  const fixture = newFixture("ctrl-compaction-loop-")
  try {
    addMemory(fixture.db, { text: TEXTS[0] as string })
    const lines: string[] = []
    const scripted = scriptedLlm([reply("nothing worth changing")])
    let idleMinutes = 10
    const loop = createCompactionLoop({
      db: () => fixture.db,
      home: fixture.home,
      llm: () => scripted.llm,
      idleMinutes: () => idleMinutes,
      log: (line) => lines.push(line),
    })
    await loop.tick()
    await loop.tick()
    assert.equal(lines.length, 1, "a reason that keeps holding is logged once, not once per tick")
    assert.match(lines[0] ?? "", /compaction did not start \(waiting\)/u)
    assert.match(lines[0] ?? "", /agent is still active/u)

    idleMinutes = 0
    await loop.tick()
    await loop.tick()
    assert.equal(lines.length, 2, "a changed refusal reason is logged on the tick that sees it")
    assert.match(lines[1] ?? "", /compaction did not start \(auto-off\)/u)
    assert.match(lines[1] ?? "", /dreamIdleMinutes = 0/u)
    assert.equal(runRows(fixture), 0)
    assert.equal(scripted.calls(), 0)
  } finally {
    closeFixture(fixture)
  }
})

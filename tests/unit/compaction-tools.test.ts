import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { mkdtemp as mkdtempAsync } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { ToolSpec } from "../../src/engine/types.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { COMPACTION_SEARCH_LIMIT, COMPACTION_TOOL_NAMES, COMPACTION_PROPOSAL_TOOL_NAMES, createCompactionTools } from "../../src/memory/compaction-tools.ts"
import { createCompactionRunState } from "../../src/memory/compaction-run-state.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { closeStore, createSession } from "../../src/engine/log.ts"
import { applyEventsArchive } from "../../src/memory/events-archive-store.ts"
import { MAX_SEARCH_LIMIT, createMemoryIndex } from "../../src/memory/index.ts"
import { setMemoryState } from "../../src/memory/memories.ts"
import { createTools } from "../../src/tools/index.ts"
import { TOOL_SUMMARY } from "../../src/tools/summary.ts"
import type { SelfEditGate } from "../../src/selfedit/gate.ts"
import {
  closeFixture,
  newFixture,
  opsRows,
  runTool,
  seedMemories,
  seedTexts,
  stateOf,
  textOf,
  toolHarness,
  toolNamed,
} from "./compaction-fixture.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

function fakeGate(): SelfEditGate {
  return { start: async () => ({ ok: true, output: "started" }), apply: async () => undefined, scheduleRestart: () => {} } as unknown as SelfEditGate
}

async function mainRegistry(): Promise<{ tools: ToolSpec[]; close: () => void }> {
  const home = await mkdtempAsync(path.join(tmpdir(), "ctrl-compaction-main-"))
  dirs.push(home)
  const index = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "events.jsonl") })
  const runner = new JobRunner({ agentHome: home, model: "fake-model", thinking: "max" })
  const tools = createTools({
    agentHome: home,
    runner,
    memory: index,
    sessionId: "main",
    attachments: new ImageAttachments(),
    selfEdit: fakeGate(),
    devMode: true,
  })
  return { tools, close: () => index.close() }
}

test("the compaction toolset is exactly recall, search_context and the six proposal tools", () => {
  const fixture = newFixture("ctrl-compaction-tools-")
  const harness = toolHarness(fixture, [])
  try {
    assert.deepEqual(harness.tools.map((tool) => tool.name), [...COMPACTION_TOOL_NAMES])
    assert.deepEqual(COMPACTION_PROPOSAL_TOOL_NAMES, [
      "memory_keep",
      "memory_merge",
      "memory_supersede",
      "memory_retire",
      "memory_edge",
      "memory_promote",
    ])
    for (const tool of harness.tools) {
      assert.equal(tool.hidden, undefined, `${tool.name} stays visible to the compaction agent`)
      assert.equal((tool.parameters as { type: string }).type, "object")
    }
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("the main agent never advertises the six proposal tools", async () => {
  const { tools, close } = await mainRegistry()
  try {
    const names = tools.map((tool) => tool.name)
    for (const name of COMPACTION_PROPOSAL_TOOL_NAMES) {
      assert.equal(names.includes(name), false, `${name} must not reach the main agent`)
      assert.equal(Object.keys(TOOL_SUMMARY).includes(name), false, `${name} must not be in TOOL_SUMMARY`)
    }
    const routes = await import("../../src/server/agent-routes.ts")
    const promptNames = routes.toolNamesForPrompt()
    for (const name of COMPACTION_PROPOSAL_TOOL_NAMES) {
      assert.equal(promptNames.includes(name), false, `${name} must not be in the prompt inventory`)
    }
  } finally {
    close()
  }
})

test("a keep outside the batch is rejected, audited and fed back instead of silently dropped", async () => {
  const fixture = newFixture("ctrl-compaction-tools-")
  try {
    const seeded = seedTexts(fixture, ["a batch row", "a row outside the batch"])
    const [inside, outside] = seeded.ids as [string, string]
    const harness = toolHarness(fixture, [inside])
    try {
      const rejected = await runTool(harness, "memory_keep", { ids: [outside] })
      assert.equal(rejected.ok, false)
      assert.equal(rejected.ledger.rejected.length, 1)
      assert.match(String(rejected.ledger.rejected[0]?.reason), new RegExp(`not unprocessed raw of this batch: ${outside}`))
      assert.equal(stateOf(fixture, outside), "raw")
      assert.equal(harness.state.opsRejected, 1)
      assert.equal(harness.state.rejected.length, 1)
      const accepted = await runTool(harness, "memory_keep", { ids: [inside] })
      assert.equal(accepted.ok, true)
      assert.equal(stateOf(fixture, inside), "live")
      assert.deepEqual(accepted.ledger.applied.map((entry) => entry.op), ["keep"])
      assert.equal(harness.state.opsAccepted, 1)
    } finally {
      harness.close()
    }
    const rows = opsRows(fixture)
    assert.deepEqual(rows.map((row) => [row.op, Number(row.accepted)]), [["keep", 0], ["keep", 1]])
    assert.equal(rows[0]?.actor, "compactor")
    assert.match(String(rows[0]?.reject_reason), /not unprocessed raw/)
  } finally {
    closeFixture(fixture)
  }
})

test("an invented id is rejected and counted, and the round's feedback names it", async () => {
  const fixture = newFixture("ctrl-compaction-tools-")
  try {
    const seeded = seedTexts(fixture, ["a real memory"])
    const harness = toolHarness(fixture, seeded.ids)
    try {
      const result = await runTool(harness, "memory_merge", {
        ids: [seeded.ids[0], "mem-hallucinated"],
        text: "a real memory",
      })
      assert.equal(result.ok, false)
      assert.match(JSON.stringify(result.ledger.rejected), /neither in this batch nor recalled/)
      assert.equal(harness.state.hallucinated, 1)
      assert.equal(harness.state.opsRejected, 1)
      assert.equal(stateOf(fixture, seeded.ids[0] as string), "raw")
    } finally {
      harness.close()
    }
  } finally {
    closeFixture(fixture)
  }
})

test("a merge that abstracts away anchors is refused and the reason names what went missing", async () => {
  const fixture = newFixture("ctrl-compaction-tools-")
  try {
    const seeded = seedTexts(fixture, [
      "npm run typecheck failed 3 times in src/memory/db.ts",
      "npm run typecheck passes again after the fix in src/memory/db.ts",
    ])
    const harness = toolHarness(fixture, seeded.ids)
    try {
      const vague = await runTool(harness, "memory_merge", { ids: seeded.ids, text: "typecheck is fine now" })
      assert.equal(vague.ok, false)
      const reason = String(vague.ledger.rejected[0]?.reason)
      assert.match(reason, /command npm /)
      assert.match(reason, /path src\/memory\/db\.ts/)
      assert.match(reason, /number 3/)
      const kept = await runTool(harness, "memory_merge", {
        ids: seeded.ids,
        text: "npm run typecheck failed 3 times in src/memory/db.ts and passes again after the fix there",
      })
      assert.equal(kept.ok, true, JSON.stringify(kept.ledger))
      assert.equal(harness.state.opsAccepted, 1)
      assert.equal(harness.state.createdIds.length, 1)
    } finally {
      harness.close()
    }
  } finally {
    closeFixture(fixture)
  }
})

test("a merge of a single member and a supersede with foreign evidence are both refused", async () => {
  const fixture = newFixture("ctrl-compaction-tools-")
  try {
    const seeded = seedTexts(fixture, ["one memory about port 8080", "another memory about /srv/app"])
    const [first, second] = seeded.ids as [string, string]
    const harness = toolHarness(fixture, seeded.ids)
    try {
      const single = await runTool(harness, "memory_merge", { ids: [first], text: "one memory about port 8080" })
      assert.match(String(single.ledger.rejected[0]?.reason), /at least two members/)
      const foreign = await runTool(harness, "memory_supersede", {
        olds: [first],
        kind: "fact",
        text: "one memory about port 8080",
        evidence: [second],
      })
      assert.match(String(foreign.ledger.rejected[0]?.reason), /evidence .* is not one of the targets/)
      const noEvidence = await runTool(harness, "memory_supersede", {
        olds: [first],
        kind: "fact",
        text: "one memory about port 8080 and /srv/app",
      })
      assert.match(String(noEvidence.ledger.rejected[0]?.reason), /evidence is required/)
      assert.equal(stateOf(fixture, first), "raw")
    } finally {
      harness.close()
    }
  } finally {
    closeFixture(fixture)
  }
})

test("retiring a keeper or a pinned memory files a proposal instead of touching the row", async () => {
  const fixture = newFixture("ctrl-compaction-tools-")
  try {
    const seeded = seedTexts(fixture, ["a keeper that absorbed a duplicate", "the row that was merged away", "a pinned fact"])
    const [keeper, absorbed, pinned] = seeded.ids as [string, string, string]
    setMemoryState(fixture.db, absorbed, "merged", { intoId: keeper })
    fixture.db.prepare("UPDATE memories SET pinned = 1 WHERE id = ?").run(pinned)
    const harness = toolHarness(fixture, [keeper, absorbed, pinned])
    try {
      const result = await runTool(harness, "memory_retire", { ids: [keeper], evidence: [pinned] })
      assert.equal(result.ok, false)
      assert.match(String(result.ledger.rejected[0]?.reason), /handed to memory_proposals/)
      assert.match(String(result.ledger.rejected[0]?.reason), /keeper of/)
      assert.equal(stateOf(fixture, keeper), "raw")
      const proposals = fixture.db.prepare("SELECT * FROM memory_proposals").all() as Array<Record<string, unknown>>
      assert.equal(proposals.length, 1)
      assert.equal(proposals[0]?.op, "retire")
      assert.equal(proposals[0]?.status, "pending")
      assert.deepEqual(JSON.parse(String(proposals[0]?.payload)), { ids: [keeper], evidence: [pinned] })
    } finally {
      harness.close()
    }
  } finally {
    closeFixture(fixture)
  }
})

test("a retire with no evidence touches nothing, and a mixed request retires the open rows and proposes the protected one", async () => {
  const fixture = newFixture("ctrl-compaction-tools-")
  try {
    const seeded = seedTexts(fixture, ["a stale fact", "a pinned fact", "evidence that stays"])
    const [stale, pinned, evidence] = seeded.ids as [string, string, string]
    fixture.db.prepare("UPDATE memories SET pinned = 1 WHERE id = ?").run(pinned)
    const harness = toolHarness(fixture, [stale, pinned, evidence])
    try {
      const noEvidence = await runTool(harness, "memory_retire", { ids: [stale] })
      assert.match(String(noEvidence.ledger.rejected[0]?.reason), /evidence is required/)
      assert.equal(stateOf(fixture, stale), "raw")
      const mixed = await runTool(harness, "memory_retire", { ids: [stale, pinned], evidence: [evidence] })
      assert.equal(mixed.ok, false, "the protected half is still a rejection the model has to see")
      assert.deepEqual(mixed.ledger.applied.map((entry) => entry.ids), [[stale]])
      assert.equal(stateOf(fixture, stale), "retired")
      assert.equal(stateOf(fixture, pinned), "raw")
      const proposals = fixture.db.prepare("SELECT * FROM memory_proposals").all() as Array<Record<string, unknown>>
      assert.equal(proposals.length, 1)
      assert.deepEqual(JSON.parse(String(proposals[0]?.targets)), [pinned])
      assert.deepEqual(JSON.parse(String(proposals[0]?.payload)), { ids: [pinned], evidence: [evidence] })
      assert.match(String(mixed.ledger.rejected[0]?.reason), /handed to memory_proposals/)
    } finally {
      harness.close()
    }
  } finally {
    closeFixture(fixture)
  }
})

test("an edge needs a known kind and two visible active ends", async () => {
  const fixture = newFixture("ctrl-compaction-tools-")
  try {
    const seeded = seedTexts(fixture, ["first memory", "second memory", "outside memory"])
    const [first, second, outside] = seeded.ids as [string, string, string]
    const harness = toolHarness(fixture, [first, second])
    try {
      const badKind = await runTool(harness, "memory_edge", { from: first, to: second, kind: "likes" })
      assert.match(String(badKind.ledger.rejected[0]?.reason), /kind must be/)
      const invisible = await runTool(harness, "memory_edge", { from: first, to: outside, kind: "related" })
      assert.match(String(invisible.ledger.rejected[0]?.reason), /neither in this batch nor recalled/)
      const accepted = await runTool(harness, "memory_edge", { from: first, to: second, kind: "refines" })
      assert.equal(accepted.ok, true)
      const edges = (fixture.db.prepare("SELECT from_id, to_id, kind FROM memory_edges").all() as Array<Record<string, unknown>>).map(
        (row) => ({ ...row }),
      )
      assert.deepEqual(edges, [{ from_id: first, to_id: second, kind: "refines" }])
    } finally {
      harness.close()
    }
  } finally {
    closeFixture(fixture)
  }
})

test("promote always writes a proposal and never the profile or AGENTS.md", async () => {
  const fixture = newFixture("ctrl-compaction-tools-")
  try {
    const seeded = seedMemories(fixture, [{ text: "always run npm test before a commit", kind: "lesson", importance: 0.8 }])
    const harness = toolHarness(fixture, seeded.ids)
    try {
      const result = await runTool(harness, "memory_promote", {
        target: "agents_md",
        section: "Testing",
        text: "always run npm test before a commit",
        evidence: seeded.ids,
      })
      assert.equal(result.ok, true, JSON.stringify(result.ledger))
      const row = fixture.db.prepare("SELECT * FROM memory_proposals").get() as Record<string, unknown>
      assert.equal(row.op, "promote")
      assert.equal(row.status, "pending")
      assert.deepEqual(JSON.parse(String(row.targets)), [])
      assert.deepEqual(JSON.parse(String(row.evidence)), seeded.ids)
      assert.deepEqual(JSON.parse(String(row.payload)), {
        target: "agents_md",
        section: "Testing",
        text: "always run npm test before a commit",
        evidence: seeded.ids,
      })
      assert.equal(stateOf(fixture, seeded.ids[0] as string), "raw", "promotion changes no memory state")
      const files = await import("node:fs")
      assert.equal(files.existsSync(path.join(fixture.home, "AGENTS.md")), false)
      assert.equal(files.existsSync(path.join(fixture.home, "profile.md")), false)
    } finally {
      harness.close()
    }
  } finally {
    closeFixture(fixture)
  }
})

test("recall inside the compaction run widens the visible set for the next call", async () => {
  const fixture = newFixture("ctrl-compaction-tools-")
  try {
    const seeded = seedTexts(fixture, ["the batch row", "an older memory about the scheduler"]).ids
    const [inBatch, older] = seeded as [string, string]
    const harness = toolHarness(fixture, [inBatch])
    try {
      const before = await runTool(harness, "memory_edge", { from: inBatch, to: older, kind: "related" })
      assert.equal(before.ok, false)
      const recalled = await runTool(harness, "recall", { mode: "grep", pattern: "scheduler" })
      assert.equal(recalled.ok, true)
      assert.equal(harness.state.recallIds.has(older), true)
      const after = await runTool(harness, "memory_edge", { from: inBatch, to: older, kind: "related" })
      assert.equal(after.ok, true, JSON.stringify(after.ledger))
    } finally {
      harness.close()
    }
  } finally {
    closeFixture(fixture)
  }
})

test("a row created by this run is visible to a later edge in the same round", async () => {
  const fixture = newFixture("ctrl-compaction-tools-")
  try {
    const seeded = seedTexts(fixture, [
      "duplicate one about port 8080",
      "duplicate two about port 8080",
      "the same service also serves /health",
    ]).ids
    const harness = toolHarness(fixture, seeded)
    try {
      const merged = await runTool(harness, "memory_merge", {
        ids: [seeded[0] as string, seeded[1] as string],
        text: "the service answers on port 8080",
      })
      assert.equal(merged.ok, true, JSON.stringify(merged.ledger))
      const createdId = String(merged.ledger.applied[0]?.createdId)
      assert.equal(harness.state.createdIds.includes(createdId), true)
      const edge = await runTool(harness, "memory_edge", { from: createdId, to: seeded[2], kind: "derives" })
      assert.equal(edge.ok, true, JSON.stringify(edge.ledger))
      const gone = await runTool(harness, "memory_edge", { from: createdId, to: seeded[0], kind: "related" })
      assert.match(String(gone.ledger.rejected[0]?.reason), /is merged, not raw or live/)
      assert.equal(gone.ok, false, "a merged member cannot be linked to")
      assert.equal(harness.state.opsRejected, 1)
    } finally {
      harness.close()
    }
  } finally {
    closeFixture(fixture)
  }
})

test("a supersede may replace a number: only merge is held to the anchor list", async () => {
  const fixture = newFixture("ctrl-compaction-tools-")
  try {
    const seeded = seedTexts(fixture, ["the service listens on port 8080 behind /srv/app"])
    const old = seeded.ids[0] as string
    const harness = toolHarness(fixture, seeded.ids)
    try {
      const result = await runTool(harness, "memory_supersede", {
        olds: [old],
        kind: "fact",
        text: "the service listens on port 9090 behind /srv/app",
        evidence: [old],
      })
      assert.equal(result.ok, true, JSON.stringify(result.ledger))
      assert.equal(stateOf(fixture, old), "superseded")
      const createdId = String(result.ledger.applied[0]?.createdId)
      assert.match(textOf(fixture, createdId), /9090/)
    } finally {
      harness.close()
    }
  } finally {
    closeFixture(fixture)
  }
})

test("search_context inside the run caps its hits and says that the archive was skipped", async () => {
  const fixture = newFixture("ctrl-compaction-tools-")
  try {
    const seeded = seedTexts(fixture, ["a memory that has nothing to do with the log"])
    const harness = toolHarness(fixture, seeded.ids)
    try {
      const search = toolNamed(harness.tools, "search_context")
      const limit = (search.parameters as { properties: { limit: { maximum: number } } }).properties.limit.maximum
      assert.equal(limit, MAX_SEARCH_LIMIT)
      assert.equal(MAX_SEARCH_LIMIT >= COMPACTION_SEARCH_LIMIT, true)
      const result = await runTool(harness, "search_context", { query: "anything at all" })
      assert.equal(result.ok, true)
      assert.match(result.output, /archives are not searched in this pass/)
    } finally {
      harness.close()
    }
  } finally {
    closeFixture(fixture)
  }
})

test("the compaction search_context never reaches an archived event and honours its own default limit", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-compaction-archive-"))
  dirs.push(home)
  const fixture = openMemoryDb(memoryDbPath(home))
  const storeClose = (): void => closeStore()
  try {
    const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
    for (let index = 0; index < 40; index += 1) session.appendUserMessage(`needle note ${index}`)
    storeClose()
    const applied = applyEventsArchive({ agentHome: home, policy: { keepRows: 25 } })
    assert.equal(applied.ok, true, applied.error)
    assert.ok(applied.events > 0, "some events really moved into the archive")
    const index = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "sessions", "main", "events.jsonl") })
    const state = createCompactionRunState("run-archive", [])
    try {
      const tools = createCompactionTools({ db: fixture, index, state })
      const search = tools.find((tool) => tool.name === "search_context")
      assert.ok(search !== undefined)
      const result = await search.execute(
        { query: "needle note" },
        { cwd: "/w", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 },
      )
      assert.equal(result.ok, true)
      const hits = result.output.split("\n").filter((line) => line.startsWith("[") && line.includes("needle note"))
      assert.ok(hits.length > 0, `the hot tier still answers: ${result.output}`)
      assert.equal(hits.length, COMPACTION_SEARCH_LIMIT, "the compaction default limit caps the page")
      for (const line of hits) {
        const seq = Number(/seq (\d+)/.exec(line)?.[1] ?? "-1")
        assert.ok(seq > applied.cut.seqTo, `seq ${seq} is archived (cut at ${applied.cut.seqTo}) and must not be returned`)
      }
    } finally {
      index.close()
    }
  } finally {
    storeClose()
    fixture.close()
  }
})

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { rollbackCompactionOps } from "../../src/memory/compaction-rollback.ts"
import { MAX_AGENTS_MD_HISTORY } from "../../src/memory/agents-md-promote.ts"
import { mergeAgentsMd } from "../../src/memory/agents-md-promote.ts"
import { PROMPT_TAIL_AGENTS_MD_MAX_CHARS } from "../../src/memory/prompt-tail.ts"
import { diffHunks, reverseApplyHunks, textDiff } from "../../src/memory/text-diff.ts"
import {
  closeFixture,
  newFixture,
  opsRows,
  runTool,
  seedMemories,
  toolHarness,
  type Fixture,
  type ToolHarness,
} from "./compaction-fixture.ts"

const NOW = new Date("2026-12-12T12:00:00.000Z")

const EVIDENCE = "always run npm test before a commit"

function agentsMdFile(fixture: Fixture): string {
  return path.join(fixture.home, "AGENTS.md")
}

function readAgentsMd(fixture: Fixture): string | undefined {
  try {
    return readFileSync(agentsMdFile(fixture), "utf8")
  } catch {
    return undefined
  }
}

function writeAgentsMd(fixture: Fixture, text: string): void {
  mkdirSync(fixture.home, { recursive: true })
  writeFileSync(agentsMdFile(fixture), text)
}

function historyNames(fixture: Fixture): string[] {
  try {
    return readdirSync(path.join(fixture.home, "agents-md.history")).sort()
  } catch {
    return []
  }
}

function fixtureWithEvidence(prefix: string): { fixture: Fixture; harness: ToolHarness; ids: string[] } {
  const fixture = newFixture(prefix)
  const seeded = seedMemories(fixture, [{ text: EVIDENCE, kind: "lesson", importance: 0.8 }])
  return { fixture, harness: toolHarness(fixture, seeded.ids), ids: seeded.ids }
}

async function promote(
  harness: ToolHarness,
  ids: readonly string[],
  input: { section?: string; text: string },
): Promise<{ ok: boolean; output: string }> {
  return runTool(harness, "memory_promote", {
    target: "agents_md",
    text: input.text,
    evidence: [...ids],
    ...(input.section === undefined ? {} : { section: input.section }),
  })
}

function promoteOpId(fixture: Fixture): string {
  const row = opsRows(fixture).find((entry) => entry.op === "promote" && Number(entry.accepted) === 1)
  assert.ok(row !== undefined, "the promote wrote an accepted op")
  return String(row?.id)
}

test("a promote with a section writes AGENTS.md, leaves the profile alone and reports the diff", async () => {
  const { fixture, harness, ids } = fixtureWithEvidence("ctrl-agents-md-write-")
  try {
    const result = await promote(harness, ids, { section: "Testing", text: EVIDENCE })
    assert.equal(result.ok, true, result.output)
    const written = readAgentsMd(fixture)
    assert.equal(written, "## Testing\n\n" + EVIDENCE + "\n")
    assert.equal(existsSync(path.join(fixture.home, "profile.md")), false)
    const receipt = JSON.parse(result.output) as Record<string, unknown>
    assert.deepEqual((receipt.diff as Record<string, unknown>).added, ["## Testing", EVIDENCE])
    assert.deepEqual((receipt.agentsMd as Record<string, unknown>).budget, PROMPT_TAIL_AGENTS_MD_MAX_CHARS)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a section that already exists is replaced in place and every other section keeps its lines and order", async () => {
  const { fixture, harness, ids } = fixtureWithEvidence("ctrl-agents-md-merge-")
  try {
    writeAgentsMd(fixture, "# 手写标题\n\n开头一段。\n\n## Build\n\nold build line\n\n## Testing\n\nold test line\n\n## Notes\n\nkeep this\n")
    const result = await promote(harness, ids, { section: "Testing", text: EVIDENCE })
    assert.equal(result.ok, true, result.output)
    assert.equal(
      readAgentsMd(fixture),
      "# 手写标题\n\n开头一段。\n\n## Build\n\nold build line\n\n## Testing\n\n" +
        EVIDENCE +
        "\n\n## Notes\n\nkeep this\n",
    )
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a promote without a section appends a block and never deletes what was there", async () => {
  const { fixture, harness, ids } = fixtureWithEvidence("ctrl-agents-md-append-")
  try {
    writeAgentsMd(fixture, "## Notes\n\nkeep this\n")
    const result = await promote(harness, ids, { text: EVIDENCE })
    assert.equal(result.ok, true, result.output)
    assert.equal(readAgentsMd(fixture), "## Notes\n\nkeep this\n\n" + EVIDENCE + "\n")
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("mergeAgentsMd refuses embedded headings and empty text instead of guessing", () => {
  const embedded = mergeAgentsMd("", "Testing", "## Not a section")
  assert.equal(embedded.applied, false)
  assert.match(String(embedded.rejected), /carries a `## ` heading/u)
  const empty = mergeAgentsMd("", undefined, "   ")
  assert.equal(empty.applied, false)
  assert.match(String(empty.rejected), /empty/u)
})

test("the write stashes the version it replaced under agents-md.history", async () => {
  const { fixture, harness, ids } = fixtureWithEvidence("ctrl-agents-md-history-")
  try {
    writeAgentsMd(fixture, "## Notes\n\nkeep this\n")
    const result = await promote(harness, ids, { section: "Testing", text: EVIDENCE })
    assert.equal(result.ok, true, result.output)
    const names = historyNames(fixture)
    assert.equal(names.length, 1)
    assert.equal(readFileSync(path.join(fixture.home, "agents-md.history", names[0] ?? ""), "utf8"), "## Notes\n\nkeep this\n")
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("the history is capped at MAX_AGENTS_MD_HISTORY versions", async () => {
  const { fixture, harness, ids } = fixtureWithEvidence("ctrl-agents-md-history-cap-")
  try {
    for (let index = 0; index < MAX_AGENTS_MD_HISTORY + 4; index += 1) {
      writeAgentsMd(fixture, `## Notes\n\nversion ${index}\n`)
      const result = await promote(harness, ids, { section: "Testing", text: `test line ${index}` })
      assert.equal(result.ok, true, result.output)
    }
    assert.equal(historyNames(fixture).length, MAX_AGENTS_MD_HISTORY)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("an over-budget promote is refused and writes nothing", async () => {
  const { fixture, harness, ids } = fixtureWithEvidence("ctrl-agents-md-budget-")
  try {
    const filler = "字".repeat(PROMPT_TAIL_AGENTS_MD_MAX_CHARS - 40)
    writeAgentsMd(fixture, `## 系统现状\n${filler}\n`)
    const before = readAgentsMd(fixture)
    const result = await promote(harness, ids, { section: "Testing", text: EVIDENCE })
    assert.equal(result.ok, false)
    assert.match(result.output, /at most 6000/u)
    assert.equal(readAgentsMd(fixture), before, "the refused promote left the file byte for byte")
    assert.equal(historyNames(fixture).length, 0, "a refused promote stashes nothing")
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a rollback puts AGENTS.md back byte for byte when nobody edited it since", async () => {
  const { fixture, harness, ids } = fixtureWithEvidence("ctrl-agents-md-undo-")
  try {
    const before = "## Notes\n\nkeep this\n"
    writeAgentsMd(fixture, before)
    const result = await promote(harness, ids, { section: "Testing", text: EVIDENCE })
    assert.equal(result.ok, true, result.output)
    const summary = rollbackCompactionOps(fixture.db, { opId: promoteOpId(fixture), agentHome: fixture.home, now: NOW })
    assert.equal(summary.ok, true, JSON.stringify(summary))
    assert.deepEqual(summary.agentsMd, [promoteOpId(fixture)])
    assert.equal(readAgentsMd(fixture), before)
    assert.equal(historyNames(fixture).length, 2, "the rollback stashed the version it replaced, so the undo can be undone")
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a rollback of a promote that created the file removes it, and the same op cannot be replayed", async () => {
  const { fixture, harness, ids } = fixtureWithEvidence("ctrl-agents-md-undo-create-")
  try {
    const result = await promote(harness, ids, { section: "Testing", text: EVIDENCE })
    assert.equal(result.ok, true, result.output)
    const opId = promoteOpId(fixture)
    const summary = rollbackCompactionOps(fixture.db, { opId, agentHome: fixture.home, now: NOW })
    assert.equal(summary.ok, true, JSON.stringify(summary))
    assert.deepEqual(summary.agentsMdRemoved, [opId])
    assert.equal(existsSync(agentsMdFile(fixture)), false)
    const again = rollbackCompactionOps(fixture.db, { opId, agentHome: fixture.home, now: NOW })
    assert.equal(again.replayed, 0)
    assert.match(String(again.reason), /no accepted op matches/u)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a rollback after a hand edit reverses only the lines the promote added", async () => {
  const { fixture, harness, ids } = fixtureWithEvidence("ctrl-agents-md-undo-hunk-")
  try {
    writeAgentsMd(fixture, "## Notes\n\nkeep this\n")
    const result = await promote(harness, ids, { section: "Testing", text: EVIDENCE })
    assert.equal(result.ok, true, result.output)
    writeAgentsMd(fixture, (readAgentsMd(fixture) ?? "") + "\n## Later\n\nwritten by hand\n")
    const summary = rollbackCompactionOps(fixture.db, { opId: promoteOpId(fixture), agentHome: fixture.home, now: NOW })
    assert.equal(summary.ok, true, JSON.stringify(summary))
    assert.equal(readAgentsMd(fixture), "## Notes\n\nkeep this\n\n## Later\n\nwritten by hand\n")
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a rollback refuses instead of guessing when the lines the promote added no longer match", async () => {
  const { fixture, harness, ids } = fixtureWithEvidence("ctrl-agents-md-undo-conflict-")
  try {
    writeAgentsMd(fixture, "## Notes\n\nkeep this\n")
    const result = await promote(harness, ids, { section: "Testing", text: EVIDENCE })
    assert.equal(result.ok, true, result.output)
    const edited = (readAgentsMd(fixture) ?? "").replace(EVIDENCE, "someone rewrote this line")
    writeAgentsMd(fixture, edited)
    const summary = rollbackCompactionOps(fixture.db, { opId: promoteOpId(fixture), agentHome: fixture.home, now: NOW })
    assert.equal(summary.replayed, 0)
    assert.match(JSON.stringify(summary.conflicts), /no longer in the file/u)
    assert.equal(readAgentsMd(fixture), edited, "the refused undo left the hand edit alone")
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("the promote op keeps both file versions in memory_ops so the panel can show a diff", async () => {
  const { fixture, harness, ids } = fixtureWithEvidence("ctrl-agents-md-op-")
  try {
    writeAgentsMd(fixture, "## Notes\n\nkeep this\n")
    const result = await promote(harness, ids, { section: "Testing", text: EVIDENCE })
    assert.equal(result.ok, true, result.output)
    const row = opsRows(fixture).find((entry) => entry.op === "promote")
    const before = JSON.parse(String(row?.before)) as Array<Record<string, unknown>>
    const after = JSON.parse(String(row?.after)) as Array<Record<string, unknown>>
    assert.equal(before[0]?.snapshot, "agents_md")
    assert.equal(before[0]?.text, "## Notes\n\nkeep this")
    assert.equal(after[0]?.snapshot, "agents_md")
    assert.match(String(after[0]?.text), /## Testing/u)
    assert.deepEqual((after[0]?.diff as Record<string, unknown>).added, ["## Testing", EVIDENCE])
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("diffHunks finds the block a write added and reverseApplyHunks puts the file back", () => {
  const before = "## Notes\n\nkeep this\n"
  const after = `${before}\n## Testing\n\n${EVIDENCE}\n`
  const hunks = diffHunks(before, after)
  assert.equal(hunks.length, 1)
  assert.deepEqual(hunks[0]?.after, ["## Testing", "", EVIDENCE, ""])
  const applied = reverseApplyHunks(after, hunks)
  assert.equal(applied.ok, true)
  assert.equal(applied.text.trim(), before.trim())
  const moved = reverseApplyHunks(after.replace(EVIDENCE, "different"), hunks)
  assert.equal(moved.ok, false)
  assert.match(String(moved.reason), /no longer in the file/u)
})

test("textDiff reports the lines a promote added and removed", () => {
  const diff = textDiff("## A\n\nold\n", "## A\n\nnew\n")
  assert.deepEqual(diff.added, ["new"])
  assert.deepEqual(diff.removed, ["old"])
})

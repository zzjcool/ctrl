import assert from "node:assert/strict"
import { test } from "node:test"
import { COMPACTION_BATCH_HINT, COMPACTION_CONTRACT, runCompaction } from "../../src/memory/compaction.ts"
import { renderCompactionRoundInput } from "../../src/memory/domain-dream.ts"
import { closeFixture, newFixture, reply, scriptedLlm, seedTexts } from "./compaction-fixture.ts"

test("the contract matches the current direct-write and retire semantics", () => {
  assert.doesNotMatch(COMPACTION_CONTRACT, /only files a proposal/i)
  assert.doesNotMatch(COMPACTION_CONTRACT, /human must approve/i)
  assert.doesNotMatch(COMPACTION_CONTRACT, /proposal/i)
  assert.match(COMPACTION_CONTRACT, /target=agents_md writes directly into AGENTS\.md/i)
  assert.match(COMPACTION_CONTRACT, /receipt carries the diff/i)
  assert.match(COMPACTION_CONTRACT, /rollback restores the file/i)
  assert.match(COMPACTION_CONTRACT, /Pinned, high-importance and keeper rows can be retired/i)
  assert.match(COMPACTION_CONTRACT, /protection reason is recorded in the retire reason/i)
  assert.match(COMPACTION_CONTRACT, /tombstone/i)
  assert.match(COMPACTION_CONTRACT, /Decisions are never retired/i)
})

test("the contract tells the model to use batch ids directly instead of recalling the batch", () => {
  assert.match(COMPACTION_CONTRACT, /each unprocessed raw line is an item to handle/i)
  assert.match(COMPACTION_CONTRACT, /Use those ids directly with memory_keep, memory_merge, memory_supersede, memory_retire, memory_edge or memory_promote/)
  assert.match(COMPACTION_CONTRACT, /Do not call recall\(mode=ls\) to find or list the batch/)
  assert.match(COMPACTION_CONTRACT, /recall and search_context are only for extra context/)
})

test("the round input header carries the direct-batch hint and keeps the original header and rows", () => {
  const lines = renderCompactionRoundInput({
    round: 2,
    pending: 3,
    budgetLine: "budget line",
    hint: COMPACTION_BATCH_HINT,
    previewLimit: 40,
    rows: ["[mem-1 fact imp 0.50] a"],
    createdIds: ["mem-9"],
    feedback: [{ op: "memory_merge", ids: ["mem-1", "mem-2"], reason: "a number went missing" }],
    omitted: 2,
  }).split("\n")
  assert.deepEqual(lines, [
    "round 2: 3 unprocessed raw memories are left in this batch.",
    "Use these ids directly with the memory_* tools; do not call recall just to list this batch.",
    "budget line",
    "unprocessed raw (40 at most):",
    "[mem-1 fact imp 0.50] a",
    "…(2 more, read them with recall)",
    "created this run: mem-9",
    "",
    "rejected last round — fix the reason and try again:",
    "- memory_merge [mem-1, mem-2]: a number went missing",
    "- …and 2 more rejections withheld to keep this prompt small",
  ])
})

test("a compaction round sends the batch hint alongside the original header and rows", async () => {
  const fixture = newFixture("ctrl-compaction-contract-")
  try {
    const seeded = seedTexts(fixture, ["alpha memory", "beta memory"])
    const scripted = scriptedLlm([reply("nothing to change")])
    await runCompaction({
      db: fixture.db,
      llm: scripted.llm,
      home: fixture.home,
      cwd: fixture.home,
      now: () => new Date("2026-12-07T00:00:00.000Z"),
    })
    const request = scripted.requests[0]
    assert.ok(request !== undefined, "the round must reach the model")
    const lastUser = [...(request.messages ?? [])].reverse().find((message) => message.role === "user")
    const text = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content)
    assert.match(text, /^round 1: 2 unprocessed raw memories are left in this batch\./m)
    assert.ok(text.includes(COMPACTION_BATCH_HINT), "the batch hint is in the round input")
    assert.match(text, /^unprocessed raw \(40 at most\):$/m)
    assert.ok(text.includes(`[${seeded.ids[0] as string} fact imp`), "the batch row id stays in the prompt")
    assert.match(text, /alpha memory/m)
    assert.match(text, /beta memory/m)
  } finally {
    closeFixture(fixture)
  }
})

import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import type { ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getFocus, upsertFocus } from "../../src/memory/focus.ts"
import type { FocusEvidence, FocusItem, FocusState } from "../../src/memory/focus.ts"
import { consumePostBootFailure } from "../../src/memory/post-boot-failed.ts"
import { createProposal, getProposal, updateProposal } from "../../src/memory/proposals.ts"
import { setProposalFocusListener, syncFocusOnApplied, syncFocusOnClosed } from "../../src/memory/proposal-focus.ts"
import { handleProposalRoutes } from "../../src/server/proposal-routes.ts"
import { postBootFocusSummary, syncFailedProposalFocus, syncPostBootFocus } from "../../src/server/server.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { withFocusSync } from "../../src/tools/index.ts"
import type { JsonSchema, ToolContext, ToolResult, ToolSpec } from "../../src/engine/types.ts"
import { rmTreeSync } from "../support/scratch.ts"

const PROPOSAL_ID = "20261121-101010"

const FULL_SHA = "0123456789abcdef0123456789abcdef01234567"

const SHA12 = "0123456789ab"

const JOB_REF: FocusEvidence = { kind: "job", id: "20261121T101010Z-abc123" }

function fresh(): DatabaseSync {
  return openMemoryDb(":memory:")
}

function seedFocus(db: DatabaseSync, id: string, state: FocusState, evidence: FocusEvidence[]): FocusItem {
  return upsertFocus(db, { id, text: `focus ${id} follows the proposal`, state, evidence })
}

function seedProposal(db: DatabaseSync, id: string, focusId?: string): void {
  createProposal(db, {
    id,
    branch: `self/${id}`,
    base: "main",
    task: `task for ${id}`,
    ...(focusId === undefined ? {} : { focusId }),
  })
}

function read(db: DatabaseSync, id: string): FocusItem {
  const item = getFocus(db, id)
  assert.ok(item !== undefined, `focus ${id} must still exist`)
  return item
}

function fakeResponse(): { response: ServerResponse; statuses: number[] } {
  const statuses: number[] = []
  const response = {
    writableEnded: false,
    writeHead(status: number) {
      statuses.push(status)
      return this
    },
    end() {
      this.writableEnded = true
    },
  }
  return { response: response as unknown as ServerResponse, statuses }
}

function stubContext(selfEdit: unknown, handle: () => DatabaseSync | undefined): AppContext {
  return { selfEdit, memory: { handle } } as unknown as AppContext
}

function toolContext(): ToolContext {
  return { cwd: "/tmp", allowBash: false, timeoutMs: 1000, maxOutputChars: 4000 }
}

function fakeApplyTool(result: ToolResult): ToolSpec {
  const parameters: JsonSchema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] }
  return {
    name: "apply_proposal",
    description: "fake apply_proposal for the focus link tests",
    parameters,
    async execute() {
      return result
    },
  }
}

test("the discard route leaves a done focus alone instead of parking it with the log tail", async () => {
  const db = fresh()
  try {
    seedFocus(db, "foc-done", "done", [`${PROPOSAL_ID} shipped`, "exit 0"])
    seedProposal(db, PROPOSAL_ID, "foc-done")
    updateProposal(db, PROPOSAL_ID, {
      summary: '6,"cacheRead":32000,"cacheWrite":0,"reasoning":128,"totalTokens":33460,"cost":{"total":0}',
    })
    const stored = getProposal(db, PROPOSAL_ID)
    assert.ok(stored !== undefined)
    const { response, statuses } = fakeResponse()
    const ctx = stubContext(
      { discard: async () => ({ ...stored, status: "discarded" }), scheduleRestart: () => {} },
      () => db,
    )
    await handleProposalRoutes(response, ctx, "POST", ["", "proposals", PROPOSAL_ID, "discard"])
    assert.deepEqual(statuses, [200])
    const item = read(db, "foc-done")
    assert.equal(item.state, "done", "discarding the proposal does not reopen the finished work")
    assert.equal(item.why, undefined, "proposal.summary is a log tail and never becomes the park text")
    assert.deepEqual(item.evidence, [`${PROPOSAL_ID} shipped`, "exit 0"], "the tail is not appended as evidence")
  } finally {
    db.close()
  }
})

test("a proposal linked only by focus_id reaches its focus and wakes the listener", () => {
  const db = fresh()
  const seen: string[] = []
  setProposalFocusListener((id) => seen.push(id))
  try {
    seedFocus(db, "foc-linked", "doing", [JOB_REF])
    seedProposal(db, PROPOSAL_ID, "foc-linked")
    syncFocusOnApplied(db, PROPOSAL_ID, FULL_SHA)
    const applied = read(db, "foc-linked")
    assert.equal(applied.state, "review")
    assert.equal(applied.evidence?.at(-1), `applied:${SHA12}`)
    assert.deepEqual(seen, [PROPOSAL_ID], "the focus_id link alone must wake the listener")

    syncFocusOnClosed(db, PROPOSAL_ID, "failed", "gate went red")
    const failed = read(db, "foc-linked")
    assert.equal(failed.state, "blocked")
    assert.equal(failed.why, "提案失败: gate went red")
    assert.deepEqual(seen, [PROPOSAL_ID, PROPOSAL_ID], "the closed sync hits the same focus_id link")
  } finally {
    setProposalFocusListener(undefined)
    db.close()
  }
})

test("the tool path and the http path write the same applied commit", async () => {
  const httpDb = fresh()
  const toolDb = fresh()
  try {
    for (const [db, focusId] of [
      [httpDb, "foc-http"],
      [toolDb, "foc-tool"],
    ] as const) {
      seedFocus(db, focusId, "review", [`${PROPOSAL_ID} drafted`])
      seedProposal(db, PROPOSAL_ID, focusId)
      updateProposal(db, PROPOSAL_ID, { status: "applied", mergedCommit: FULL_SHA })
    }

    const proposal = getProposal(httpDb, PROPOSAL_ID)
    assert.ok(proposal !== undefined)
    const { response, statuses } = fakeResponse()
    const ctx = stubContext({ apply: async () => proposal, scheduleRestart: () => {} }, () => httpDb)
    await handleProposalRoutes(response, ctx, "POST", ["", "proposals", PROPOSAL_ID, "apply"])
    assert.deepEqual(statuses, [200])

    const tool = withFocusSync(fakeApplyTool({ ok: true, output: "applied" }), toolDb)
    await tool.execute({ id: PROPOSAL_ID }, toolContext())

    const httpNote = read(httpDb, "foc-http").evidence?.at(-1)
    const toolNote = read(toolDb, "foc-tool").evidence?.at(-1)
    assert.equal(httpNote, `applied:${SHA12}`)
    assert.equal(toolNote, httpNote)
    assert.equal(String(toolNote).slice("applied:".length), FULL_SHA.slice(0, 12))
  } finally {
    httpDb.close()
    toolDb.close()
  }
})

test("a post-boot rollback pulls the focus out of review with the rollback reason", () => {
  const db = fresh()
  const home = mkdtempSync(join(tmpdir(), "ctrl-proposal-focus-"))
  try {
    seedFocus(db, "foc-boot", "review", [`${PROPOSAL_ID} merged`])
    seedProposal(db, PROPOSAL_ID, "foc-boot")
    updateProposal(db, PROPOSAL_ID, { status: "applied", mergedCommit: FULL_SHA })
    writeFileSync(join(home, "post-boot-failed"), `${FULL_SHA} quickcheck: verify-boot FAIL at step 3\n`)
    const failures = consumePostBootFailure({ db, agentHome: home, warn: () => {} })
    assert.equal(failures.length, 1)
    assert.equal(failures[0]?.proposalId, PROPOSAL_ID)
    assert.match(postBootFocusSummary(failures[0]!), /^post-boot 回滚: /)
    assert.ok(postBootFocusSummary(failures[0]!).includes("verify-boot FAIL"))
    assert.equal(syncPostBootFocus(db, failures, () => {}), 1)
    const item = read(db, "foc-boot")
    assert.notEqual(item.state, "review")
    assert.equal(item.state, "blocked")
    assert.deepEqual(item.blockedBy, [{ kind: "proposal", id: PROPOSAL_ID }], "the rollback parks on the failed proposal")
    assert.ok((item.why ?? "").includes("回滚"), item.why)
    assert.ok((item.why ?? "").includes("verify-boot FAIL"), item.why)
  } finally {
    rmTreeSync(home)
    db.close()
  }
})

test("the closed sync never reopens a settled focus the failed proposal falsifies", () => {
  const db = fresh()
  try {
    seedFocus(db, "foc-done", "done", [`${PROPOSAL_ID} merged`, "green"])
    seedProposal(db, PROPOSAL_ID, "foc-done")
    syncFocusOnClosed(db, PROPOSAL_ID, "failed", "post-boot 回滚: quickcheck")
    const item = read(db, "foc-done")
    assert.equal(item.state, "done", "a refused merge never drags a done row back to blocked")
    assert.equal(item.why, undefined, "the failure reason is not stamped on the done row")
    assert.equal(item.blockedBy, undefined, "the done row gains no park ref")
    assert.deepEqual(item.evidence, [`${PROPOSAL_ID} merged`, "green"], "the done row gains no failure note")
  } finally {
    db.close()
  }
})

test("the closed sync leaves a focus the user abandoned settled", () => {
  const db = fresh()
  try {
    seedFocus(db, "foc-dropped", "dropped", [`${PROPOSAL_ID} abandoned`, "dropped by hand"])
    seedProposal(db, PROPOSAL_ID, "foc-dropped")
    assert.doesNotThrow(
      () => syncFocusOnClosed(db, PROPOSAL_ID, "failed", "post-boot 回滚: quickcheck"),
      "a dropped row is settled, so the closed sync never asks the state machine for dropped to blocked",
    )
    const item = read(db, "foc-dropped")
    assert.equal(item.state, "dropped", "an abandoned focus is never resurrected by a failed proposal")
    assert.equal(item.why, undefined, "the failure reason is not stamped on the dropped row")
    assert.equal(item.blockedBy, undefined, "the dropped row gains no park ref")
    assert.deepEqual(item.evidence, [`${PROPOSAL_ID} abandoned`, "dropped by hand"], "the dropped row gains no failure note")
  } finally {
    db.close()
  }
})

test("a failed proposal handed back by the job exit settles its focus", () => {
  const db = fresh()
  try {
    seedFocus(db, "foc-job", "review", [JOB_REF])
    seedProposal(db, PROPOSAL_ID, "foc-job")
    const proposal = updateProposal(db, PROPOSAL_ID, { status: "failed", error: "the gate went red" })
    assert.ok(proposal !== undefined)
    syncFailedProposalFocus(db, proposal)
    const item = read(db, "foc-job")
    assert.equal(item.state, "blocked")
    assert.equal(item.why, "提案失败: the gate went red")

    updateProposal(db, PROPOSAL_ID, { status: "applied" })
    syncFailedProposalFocus(db, getProposal(db, PROPOSAL_ID))
    assert.equal(read(db, "foc-job").state, "blocked", "an applied proposal is not touched by the failed sync")
  } finally {
    db.close()
  }
})

test("a failed proposal with no error never pushes its log-tail summary into the focus", () => {
  const db = fresh()
  try {
    seedFocus(db, "foc-job-notail", "doing", [`${PROPOSAL_ID} proposed`])
    seedProposal(db, PROPOSAL_ID, "foc-job-notail")
    updateProposal(db, PROPOSAL_ID, {
      status: "failed",
      summary: '56,"cacheRead":39808,"cacheWrite":0,"reasoning":41,"totalTokens":41618,"cost":{"total":0}',
    })
    syncFailedProposalFocus(db, getProposal(db, PROPOSAL_ID))
    const item = read(db, "foc-job-notail")
    assert.equal(item.state, "blocked")
    assert.equal(item.why, `提案失败: ${PROPOSAL_ID}`, "proposal.summary is the worker log tail, not a reason")
    assert.deepEqual(item.evidence, [`${PROPOSAL_ID} proposed`, "failed"], "the tail is not appended as evidence")
    assert.equal(JSON.stringify(item).includes("cacheRead"), false, "no JSON fragment survives anywhere on the focus")
  } finally {
    db.close()
  }
})

test("discarding a proposal parks its focus as blocked instead of queueing it again", async () => {
  const db = fresh()
  const seen: string[] = []
  setProposalFocusListener((id) => seen.push(id))
  try {
    seedFocus(db, "foc-discard", "review", [`${PROPOSAL_ID} merged`])
    seedProposal(db, PROPOSAL_ID, "foc-discard")
    const stored = getProposal(db, PROPOSAL_ID)
    assert.ok(stored !== undefined)
    const { response, statuses } = fakeResponse()
    const ctx = stubContext(
      { discard: async () => ({ ...stored, status: "discarded" }), scheduleRestart: () => {} },
      () => db,
    )
    await handleProposalRoutes(response, ctx, "POST", ["", "proposals", PROPOSAL_ID, "discard"])
    assert.deepEqual(statuses, [200])
    const item = read(db, "foc-discard")
    assert.equal(item.state, "blocked")
    assert.ok((item.why ?? "").includes("丢弃"), item.why)
    assert.deepEqual(
      (item.blockedBy ?? []).map((ref) => ref.kind),
      ["user"],
      "a discard waits on the user, not on a proposal the reconciler calls met",
    )
    assert.deepEqual(seen, [], "a discard must not re-arm the scheduler for this focus")
  } finally {
    setProposalFocusListener(undefined)
    db.close()
  }
})

test("an evidence string that only shares a prefix never marks the proposal", () => {
  const db = fresh()
  try {
    seedFocus(db, "foc-prefix", "doing", [`${PROPOSAL_ID}-extra`])
    seedFocus(db, "foc-ref", "doing", [{ kind: "proposal", id: PROPOSAL_ID }])
    seedProposal(db, PROPOSAL_ID)
    syncFocusOnApplied(db, PROPOSAL_ID, FULL_SHA)
    assert.equal(read(db, "foc-prefix").state, "doing")
    assert.equal(read(db, "foc-ref").state, "review", "an exact proposal ref still counts as a link")
  } finally {
    db.close()
  }
})

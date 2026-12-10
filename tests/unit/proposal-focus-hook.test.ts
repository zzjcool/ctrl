import assert from "node:assert/strict"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { FocusError, getFocus, upsertFocus, upsertFocusStrict } from "../../src/memory/focus.ts"
import type { FocusItem } from "../../src/memory/focus.ts"
import type { Proposal } from "../../src/memory/proposals.ts"
import type { ServerResponse } from "node:http"
import type { JsonSchema, ToolContext, ToolResult, ToolSpec } from "../../src/engine/types.ts"
import { handleProposalRoutes } from "../../src/server/proposal-routes.ts"
import { setProposalFocusListener, syncFocusOnApplied, syncFocusOnClosed } from "../../src/memory/proposal-focus.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { withFocusSync } from "../../src/tools/index.ts"

const PROPOSAL_ID = "prop-20261121-abcdef"

function fresh(): DatabaseSync {
  return openMemoryDb(":memory:")
}

function seed(db: DatabaseSync, id: string, evidence: string[]): FocusItem {
  return upsertFocus(db, { id, text: `focus ${id} follows the proposal`, state: "doing", evidence })
}

function seedIn(db: DatabaseSync, id: string, state: FocusItem["state"], evidence: string[]): FocusItem {
  return upsertFocus(db, { id, text: `focus ${id} follows the proposal`, state, evidence })
}

function read(db: DatabaseSync, id: string): FocusItem {
  const item = getFocus(db, id)
  assert.ok(item !== undefined, `focus ${id} must still exist`)
  return item
}

function fakeResponse(): { response: ServerResponse; statuses: number[]; bodies: string[] } {
  const statuses: number[] = []
  const bodies: string[] = []
  const response = {
    writableEnded: false,
    writeHead(status: number) {
      statuses.push(status)
      return this
    },
    end(body?: string) {
      bodies.push(typeof body === "string" ? body : "")
      this.writableEnded = true
    },
  }
  return { response: response as unknown as ServerResponse, statuses, bodies }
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
    description: "fake apply_proposal for the focus hook tests",
    parameters,
    async execute() {
      return result
    },
  }
}

test("a synced proposal tells the listener once, and a quiet sync tells it nothing", () => {
  const db = fresh()
  const seen: string[] = []
  setProposalFocusListener((id) => seen.push(id))
  try {
    seed(db, "foc-listener", [`${PROPOSAL_ID} drafted`])

    syncFocusOnApplied(db, PROPOSAL_ID, "0123456789abcdef")
    assert.deepEqual(seen, [PROPOSAL_ID])
    assert.equal(read(db, "foc-listener").state, "review")

    syncFocusOnApplied(db, "prop-20261121-nothing")
    assert.deepEqual(seen, [PROPOSAL_ID], "a proposal no focus item mentions wakes nobody")

    syncFocusOnClosed(db, PROPOSAL_ID, "discarded", "not now")
    assert.deepEqual(seen, [PROPOSAL_ID], "a discarded proposal wakes nobody, so the scheduler cannot redispatch it")
    assert.equal(read(db, "foc-listener").state, "blocked")

    setProposalFocusListener(() => {
      throw new Error("listener exploded")
    })
    syncFocusOnClosed(db, PROPOSAL_ID, "failed", "still counts")
    assert.equal(read(db, "foc-listener").state, "blocked", "a throwing listener never breaks the sync")
  } finally {
    setProposalFocusListener(undefined)
    db.close()
  }
})

test("applying a proposal moves its focus to review and appends the merged sha", () => {
  const db = fresh()
  try {
    seed(db, "foc-applied", [`drafted ${PROPOSAL_ID}`, "gate green"])
    syncFocusOnApplied(db, PROPOSAL_ID, "0123456789abcdef0123456789abcdef01234567")
    const item = read(db, "foc-applied")
    assert.equal(item.state, "review")
    assert.deepEqual(item.evidence, [`drafted ${PROPOSAL_ID}`, "gate green", "applied:0123456789ab"])
  } finally {
    db.close()
  }
})

test("applying without a sha degrades to the proposal id instead of inventing one", () => {
  const db = fresh()
  try {
    seed(db, "foc-nosha", [`${PROPOSAL_ID} merged`])
    syncFocusOnApplied(db, PROPOSAL_ID)
    const item = read(db, "foc-nosha")
    assert.equal(item.state, "review")
    assert.deepEqual(item.evidence, [`${PROPOSAL_ID} merged`, `applied:${PROPOSAL_ID}`])
  } finally {
    db.close()
  }
})

test("a failed proposal parks its focus as blocked with the failure summary", () => {
  const db = fresh()
  try {
    seed(db, "foc-failed", [`${PROPOSAL_ID} under verification`])
    syncFocusOnClosed(db, PROPOSAL_ID, "failed", "boom: the unit suite went red on the focus ledger")
    const item = read(db, "foc-failed")
    assert.equal(item.state, "blocked")
    assert.deepEqual(item.evidence, [
      `${PROPOSAL_ID} under verification`,
      "failed:boom: the unit suite went red on the foc",
    ])
    assert.ok((item.evidence ?? []).some((entry) => entry.includes("boom")))
    assert.equal(item.why, "提案失败: boom: the unit suite went red on the focus ledger")
  } finally {
    db.close()
  }
})

test("a failed proposal keeps a worker log tail out of the focus why and evidence", () => {
  const db = fresh()
  try {
    seed(db, "foc-failed-tail", [`${PROPOSAL_ID} under verification`])
    const logTail = '6,"cacheRead":32000,"cacheWrite":0,"reasoning":128,"totalTokens":33460,"cost":{"total":0}'
    syncFocusOnClosed(db, PROPOSAL_ID, "failed", logTail)
    const item = read(db, "foc-failed-tail")
    assert.equal(item.state, "blocked")
    assert.equal(item.why, `提案失败: ${PROPOSAL_ID}`, "a log tail is never a failure reason")
    assert.deepEqual(item.evidence, [`${PROPOSAL_ID} under verification`, "failed"], "the tail never lands in evidence")
  } finally {
    db.close()
  }
})

test("discarding a proposal parks its focus as blocked so the scheduler leaves it alone", () => {
  const db = fresh()
  try {
    seed(db, "foc-discarded", [`${PROPOSAL_ID} proposed`])
    syncFocusOnClosed(db, PROPOSAL_ID, "discarded", "")
    const item = read(db, "foc-discarded")
    assert.equal(item.state, "blocked")
    assert.deepEqual(item.evidence, [`${PROPOSAL_ID} proposed`, "discarded"])
    assert.equal(item.why, `提案已丢弃: ${PROPOSAL_ID}`)
  } finally {
    db.close()
  }
})

test("discarding a proposal never walks a done focus back to blocked", () => {
  const db = fresh()
  try {
    seedIn(db, "foc-shipped", "done", [`${PROPOSAL_ID} shipped`, "exit 0"])
    const logTail = '6,"cacheRead":32000,"cacheWrite":0,"reasoning":128,"totalTokens":33460'
    syncFocusOnClosed(db, PROPOSAL_ID, "discarded", logTail)
    const item = read(db, "foc-shipped")
    assert.equal(item.state, "done", "a discard is not a retraction of work the focus already finished")
    assert.equal(item.why, undefined, "the caller's log tail never becomes the park text")
    assert.equal(item.blockedBy, undefined, "a done focus is not parked on the user either")
    assert.deepEqual(item.evidence, [`${PROPOSAL_ID} shipped`, "exit 0"], "no log tail is appended as evidence")
  } finally {
    db.close()
  }
})

test("a discard keeps the summary out of an unfinished focus's why and evidence", () => {
  const db = fresh()
  try {
    seed(db, "foc-proposed", [`${PROPOSAL_ID} proposed`])
    syncFocusOnClosed(db, PROPOSAL_ID, "discarded", 'cacheRead":149248,"cacheWrite":0,"totalTokens":152234')
    const item = read(db, "foc-proposed")
    assert.equal(item.state, "blocked")
    assert.equal(item.why, `提案已丢弃: ${PROPOSAL_ID}`, "a log tail is never a reason")
    assert.deepEqual(item.evidence, [`${PROPOSAL_ID} proposed`, "discarded"])
  } finally {
    db.close()
  }
})

test("applying a proposal moves a focus the job already settled green into review", () => {
  const db = fresh()
  try {
    seedIn(db, "foc-settled", "done", [`${PROPOSAL_ID} shipped`, "exit 0"])
    db.prepare("UPDATE focus SET why = ?, blocked_by = ? WHERE id = ?").run(
      "worker 20261121T101010Z-abc123 失败：exit=143",
      JSON.stringify([{ kind: "job", id: "20261121T101010Z-abc123" }]),
      "foc-settled",
    )
    syncFocusOnApplied(db, PROPOSAL_ID, "0123456789abcdef")
    const item = read(db, "foc-settled")
    assert.equal(item.state, "review", "done is the state a worker leaves behind before its merge is applied")
    assert.equal(item.why, undefined, "a done row's stale park text does not ride into review")
    assert.equal(item.blockedBy, undefined, "the review row waits on nothing")
    assert.deepEqual(item.evidence, [`${PROPOSAL_ID} shipped`, "exit 0", "applied:0123456789ab"])
  } finally {
    db.close()
  }
})

test("applying a proposal releases a parked focus into review", () => {
  const db = fresh()
  try {
    upsertFocus(db, {
      id: "foc-parked",
      text: "focus foc-parked follows the proposal",
      state: "blocked",
      evidence: [`${PROPOSAL_ID} waiting on the merge`],
      why: "worker 20261121T101010Z-abc123 失败：exit=143",
      blockedBy: [{ kind: "job", id: "20261121T101010Z-abc123" }],
    })
    syncFocusOnApplied(db, PROPOSAL_ID, "0123456789abcdef")
    const item = read(db, "foc-parked")
    assert.equal(item.state, "review", "a landed merge releases the park")
    assert.equal(item.why, undefined, "the failure reason does not follow the merge into review")
    assert.equal(item.blockedBy, undefined, "the review row is ready instead of still waiting on the failed job")
    assert.deepEqual(item.evidence, [`${PROPOSAL_ID} waiting on the merge`, "applied:0123456789ab"])
  } finally {
    db.close()
  }
})

test("a failed proposal never re-parks a settled focus the worker already reported done", () => {
  const db = fresh()
  try {
    seedIn(db, "foc-settled", "done", [`${PROPOSAL_ID} shipped`, "exit 0"])
    seedIn(db, "foc-open", "open", [`${PROPOSAL_ID} still open`])
    syncFocusOnClosed(db, PROPOSAL_ID, "failed", "post-boot 回滚: verify-boot FAIL")
    const item = read(db, "foc-settled")
    assert.equal(item.state, "done", "a done claim survives a refused merge instead of being parked again")
    assert.equal(item.why, undefined, "a done row is not stamped with the failure reason")
    assert.equal(item.blockedBy, undefined, "a done row waits on nothing")
    assert.deepEqual(item.evidence, [`${PROPOSAL_ID} shipped`, "exit 0"], "no failure note is glued onto the done row")
    const reopened = read(db, "foc-open")
    assert.equal(reopened.state, "blocked", "the rest of the proposal's focuses are still parked")
    assert.equal(reopened.why, "提案失败: post-boot 回滚: verify-boot FAIL")
    assert.deepEqual(reopened.blockedBy, [{ kind: "proposal", id: PROPOSAL_ID }], "the park waits on the failed proposal")
    assert.deepEqual(reopened.evidence, [`${PROPOSAL_ID} still open`, "failed:post-boot 回滚: verify-boot FAIL"])
  } finally {
    db.close()
  }
})

test("a failed proposal leaves a dropped focus settled instead of walking it to blocked", () => {
  const db = fresh()
  try {
    seedIn(db, "foc-dropped", "dropped", [`${PROPOSAL_ID} abandoned`, "dropped by hand"])
    assert.doesNotThrow(
      () => syncFocusOnClosed(db, PROPOSAL_ID, "failed", "post-boot 回滚: verify-boot FAIL"),
      "a dropped row is settled, so the closed sync must not demand dropped to blocked",
    )
    const item = read(db, "foc-dropped")
    assert.equal(item.state, "dropped", "a dropped row stays dropped")
    assert.equal(item.why, undefined, "a dropped row is not stamped with the failure reason")
    assert.equal(item.blockedBy, undefined, "a dropped row waits on nothing")
    assert.deepEqual(
      item.evidence,
      [`${PROPOSAL_ID} abandoned`, "dropped by hand"],
      "no failure note is glued onto the dropped row",
    )
  } finally {
    db.close()
  }
})

test("a failed proposal leaves a done focus settled", () => {
  const db = fresh()
  try {
    seedIn(db, "foc-done", "done", [`${PROPOSAL_ID} shipped`, "exit 0"])
    assert.doesNotThrow(() => syncFocusOnClosed(db, PROPOSAL_ID, "failed", "post-boot 回滚: verify-boot FAIL"))
    const item = read(db, "foc-done")
    assert.equal(item.state, "done", "a done claim survives a refused merge")
    assert.equal(item.why, undefined, "a done row is not stamped with the failure reason")
    assert.deepEqual(item.evidence, [`${PROPOSAL_ID} shipped`, "exit 0"], "no failure note is glued onto the done row")
  } finally {
    db.close()
  }
})

test("a failed proposal still walks a review focus back to blocked", () => {
  const db = fresh()
  try {
    seedIn(db, "foc-review", "review", [`${PROPOSAL_ID} awaiting review`])
    syncFocusOnClosed(db, PROPOSAL_ID, "failed", "gate went red")
    const item = read(db, "foc-review")
    assert.equal(item.state, "blocked", "review is terminal but not settled, so the failure still re-parks it")
    assert.equal(item.why, "提案失败: gate went red")
    assert.deepEqual(item.evidence, [`${PROPOSAL_ID} awaiting review`, "failed:gate went red"])
  } finally {
    db.close()
  }
})

test("a failed proposal parks open, doing and blocked focuses as blocked", () => {
  const db = fresh()
  try {
    seedIn(db, "foc-open", "open", [`${PROPOSAL_ID} still open`])
    seedIn(db, "foc-doing", "doing", [`${PROPOSAL_ID} in flight`])
    seedIn(db, "foc-blocked", "blocked", [`${PROPOSAL_ID} already parked`])
    syncFocusOnClosed(db, PROPOSAL_ID, "failed", "gate went red")
    for (const id of ["foc-open", "foc-doing", "foc-blocked"]) {
      const item = read(db, id)
      assert.equal(item.state, "blocked", `${id} is unsettled and must be parked on the failed proposal`)
      assert.equal(item.why, "提案失败: gate went red")
      assert.ok(
        (item.blockedBy ?? []).some((ref) => ref.kind === "proposal" && ref.id === PROPOSAL_ID),
        `${id} waits on the failed proposal`,
      )
    }
  } finally {
    db.close()
  }
})

test("applying a proposal refuses an abandoned focus and still syncs the rest", () => {
  const db = fresh()
  try {
    seedIn(db, "foc-abandoned", "dropped", [`${PROPOSAL_ID} abandoned`, "dropped by hand"])
    seedIn(db, "foc-inflight", "doing", [`${PROPOSAL_ID} in flight`])
    assert.throws(
      () => syncFocusOnApplied(db, PROPOSAL_ID, "0123456789abcdef"),
      (error: unknown) => error instanceof FocusError && error.code === "illegal-transition",
    )
    assert.equal(read(db, "foc-abandoned").state, "dropped", "an abandoned focus is never resurrected into review")
    assert.equal(read(db, "foc-inflight").state, "review", "one refused item does not keep the others out of review")
  } finally {
    db.close()
  }
})

test("the two sync edges stay shut to a hand move and open to the real sync", () => {
  const db = fresh()
  try {
    upsertFocus(db, {
      id: "foc-parked",
      text: "focus foc-parked follows the proposal",
      state: "blocked",
      evidence: [`${PROPOSAL_ID} waiting on the merge`],
      why: "worker 20261121T101010Z-abc123 失败：exit=143",
      blockedBy: [{ kind: "job", id: "20261121T101010Z-abc123" }],
    })
    assert.throws(
      () =>
        upsertFocusStrict(db, {
          id: "foc-parked",
          state: "review",
          evidence: ["hand moved"],
          clearWhy: true,
          clearBlockedBy: true,
        }),
      (error: unknown) => error instanceof FocusError && error.code === "illegal-transition",
      "a hand move cannot release a park into review",
    )
    assert.equal(read(db, "foc-parked").state, "blocked", "the refused move leaves the park where it was")
    syncFocusOnApplied(db, PROPOSAL_ID, "0123456789abcdef")
    assert.equal(read(db, "foc-parked").state, "review", "the applied sync still releases the park")

    const other = "prop-20261121-fedcba"
    seedIn(db, "foc-settled", "done", [`${other} shipped`, "exit 0"])
    assert.throws(
      () =>
        upsertFocusStrict(db, {
          id: "foc-settled",
          state: "blocked",
          why: "手写阻塞",
          blockedBy: [{ kind: "user", note: "等拍板" }],
        }),
      (error: unknown) => error instanceof FocusError && error.code === "illegal-transition",
      "a hand move cannot park a done focus",
    )
    assert.equal(read(db, "foc-settled").state, "done", "done stays put for a hand move")
    syncFocusOnClosed(db, other, "failed", "gate went red")
    assert.equal(read(db, "foc-settled").state, "done", "the closed sync never reopens the done claim either")
  } finally {
    db.close()
  }
})

test("only focus entries whose evidence really names the proposal are touched", () => {
  const db = fresh()
  try {
    seed(db, "foc-other", ["prop-20261121-abcde-other"])
    seed(db, "foc-case", [PROPOSAL_ID.toUpperCase()])
    seed(db, "foc-plain", ["unrelated work"])
    syncFocusOnApplied(db, PROPOSAL_ID, "fedcba9876543210fedcba9876543210fedcba98")
    assert.equal(read(db, "foc-other").state, "doing")
    assert.equal(read(db, "foc-case").state, "doing")
    assert.equal(read(db, "foc-plain").state, "doing")
  } finally {
    db.close()
  }
})

test("the apply route still answers 200 when the focus hook throws", async () => {
  const broken = {
    prepare() {
      throw new Error("db is broken")
    },
  } as unknown as DatabaseSync
  const proposal = { id: PROPOSAL_ID, status: "applied", mergedCommit: "abc123" } as unknown as Proposal
  let restarted = 0
  const { response, statuses, bodies } = fakeResponse()
  const ctx = stubContext(
    {
      apply: async () => proposal,
      scheduleRestart: () => {
        restarted += 1
      },
    },
    () => broken,
  )
  const messages: string[] = []
  const original = console.error
  console.error = (message?: unknown) => {
    messages.push(String(message))
  }
  try {
    await handleProposalRoutes(response, ctx, "POST", ["", "proposals", PROPOSAL_ID, "apply"])
  } finally {
    console.error = original
  }
  assert.deepEqual(statuses, [200])
  assert.deepEqual(JSON.parse(bodies[0] ?? "{}"), { applied: true, restarting: true })
  assert.equal(restarted, 1)
  assert.equal(messages.length, 1)
  assert.ok(messages[0]?.includes("could not sync focus"), messages[0])
})

test("the apply_proposal tool path moves its focus to review once the tool reports ok", async () => {
  const db = fresh()
  try {
    seed(db, "foc-tool", [`${PROPOSAL_ID} queued from the tool path`])
    const tool = withFocusSync(fakeApplyTool({ ok: true, output: `applied ${PROPOSAL_ID} — restarting` }), db)
    const result = await tool.execute({ id: PROPOSAL_ID }, toolContext())
    assert.deepEqual(result, { ok: true, output: `applied ${PROPOSAL_ID} — restarting` })
    assert.equal(tool.name, "apply_proposal")
    const item = read(db, "foc-tool")
    assert.equal(item.state, "review")
    assert.deepEqual(item.evidence, [`${PROPOSAL_ID} queued from the tool path`, `applied:${PROPOSAL_ID}`])
  } finally {
    db.close()
  }
})

test("the apply_proposal tool path leaves focus alone when the tool reports a failure", async () => {
  const db = fresh()
  try {
    seed(db, "foc-tool-failed", [`${PROPOSAL_ID} still open`])
    const tool = withFocusSync(fakeApplyTool({ ok: false, output: "gate is red" }), db)
    const result = await tool.execute({ id: PROPOSAL_ID }, toolContext())
    assert.deepEqual(result, { ok: false, output: "gate is red" })
    const item = read(db, "foc-tool-failed")
    assert.equal(item.state, "doing")
    assert.deepEqual(item.evidence, [`${PROPOSAL_ID} still open`])
  } finally {
    db.close()
  }
})

test("a throwing focus hook leaves the apply_proposal result untouched", async () => {
  const broken = {
    prepare() {
      throw new Error("db is broken")
    },
  } as unknown as DatabaseSync
  const output = `applied ${PROPOSAL_ID} — restarting`
  const tool = withFocusSync(fakeApplyTool({ ok: true, output }), broken)
  const messages: string[] = []
  const original = console.error
  console.error = (message?: unknown) => {
    messages.push(String(message))
  }
  let result: ToolResult | undefined
  try {
    result = await tool.execute({ id: PROPOSAL_ID }, toolContext())
  } finally {
    console.error = original
  }
  assert.deepEqual(result, { ok: true, output })
  assert.equal(messages.length, 1)
  assert.ok(messages[0]?.includes("could not sync focus"), messages[0])
})

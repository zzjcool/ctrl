import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  FocusError,
  completeFocus,
  getFocus,
  listFocus,
  transitionFocus,
  upsertFocus,
  upsertFocusStrict,
} from "../../src/memory/focus.ts"
import { createFocusSetTool } from "../../src/memory/tools.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const context = { cwd: "/w", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }

function db() {
  return openMemoryDb(":memory:")
}

function review(db: ReturnType<typeof openMemoryDb>, id = "foc-review"): void {
  upsertFocusStrict(db, { id, text: "活干完了等复核", accept: "复核通过", state: "open" })
  upsertFocusStrict(db, { id, state: "review" })
}

function parked(db: ReturnType<typeof openMemoryDb>, id = "foc-parked"): void {
  upsertFocusStrict(db, {
    id,
    text: "等前置",
    accept: "前置做完",
    state: "blocked",
    why: "等前置",
    blockedBy: [{ kind: "signal", name: "deploy", until: "2026-11-01T00:00:00.000Z" }],
  })
}

function codeOf(run: () => unknown): { code?: string; message?: string } {
  try {
    run()
  } catch (error) {
    if (error instanceof FocusError) return { code: error.code, message: error.message }
    return { code: "unexpected", message: error instanceof Error ? error.message : String(error) }
  }
  return {}
}

test("an agent caller still has to bring the field the landing state asks for", () => {
  const opened = db()
  try {
    review(opened)
    const bare = codeOf(() => transitionFocus(opened, { id: "foc-review", state: "done" }))
    assert.equal(bare.code, "missing-field", "done still needs evidence")
    assert.match(String(bare.message), /evidence/u)

    const withoutEvidence = codeOf(() => transitionFocus(opened, { id: "foc-review", state: "doing" }))
    assert.equal(withoutEvidence.code, "missing-field", withoutEvidence.message)
    assert.match(String(withoutEvidence.message), /to doing requires evidence/u)
    assert.equal(getFocus(opened, "foc-review")?.state, "review", "a refused move writes nothing")

    const working = transitionFocus(opened, { id: "foc-review", state: "doing", evidence: ["back to work"] })
    assert.equal(working.state, "doing", "review is not a dead end: it goes back to work")
  } finally {
    opened.close()
  }
})

test("a system caller passes only when it declares a kind and states why", () => {
  const opened = db()
  try {
    review(opened)
    const unnamed = codeOf(() => transitionFocus(opened, { id: "foc-review", state: "done", system: true }))
    assert.equal(unnamed.code, "missing-field", "system without a reason is not a bypass")
    assert.equal(getFocus(opened, "foc-review")?.state, "review")

    const unkinded = codeOf(() =>
      transitionFocus(opened, { id: "foc-review", state: "done", system: true, systemReason: "because I said so" }),
    )
    assert.equal(unkinded.code, "missing-field", "a free-form reason alone no longer opens the door")
    assert.equal(getFocus(opened, "foc-review")?.state, "review")

    const unknownKind = codeOf(() =>
      transitionFocus(opened, {
        id: "foc-review",
        state: "done",
        system: true,
        systemKind: "anything-goes",
        systemReason: "worker job-1 reported done",
      }),
    )
    assert.equal(unknownKind.code, "missing-field", "an unknown kind is not a bypass either")

    const settled = transitionFocus(opened, {
      id: "foc-review",
      state: "done",
      system: true,
      systemKind: "worker-settle",
      systemReason: "worker job-1 reported done",
    })
    assert.equal(settled.state, "done")
    assert.equal(settled.why, undefined, "landing done clears the park note")
    assert.deepEqual(settled.blockedBy, undefined, "landing done clears the refs")
  } finally {
    opened.close()
  }
})

test("clearing a blockage needs evidence, whatever shape the empty list takes", () => {
  const opened = db()
  try {
    parked(opened)
    const bare = codeOf(() => transitionFocus(opened, { id: "foc-parked", blockedBy: [] }))
    assert.equal(bare.code, "missing-field", "an explicit empty list is a clear")
    assert.match(String(bare.message), /evidence/u)
    assert.equal(getFocus(opened, "foc-parked")?.blockedBy?.length, 1, "the refused clear keeps the ref")

    const flagged = codeOf(() => transitionFocus(opened, { id: "foc-parked", clearBlockedBy: true }))
    assert.equal(flagged.code, "missing-field")

    const cleared = transitionFocus(opened, {
      id: "foc-parked",
      clearBlockedBy: true,
      evidence: ["deploy 已经上线"],
    })
    assert.deepEqual(cleared.blockedBy, undefined)
    assert.equal(cleared.state, "blocked", "clearing the refs is not a state move")

    upsertFocusStrict(opened, { id: "foc-open", text: "普通待办", accept: "完成", state: "open" })
    const emptyBlocked = codeOf(() =>
      transitionFocus(opened, { id: "foc-open", state: "blocked", blockedBy: [], why: "卡住", evidence: ["noted"] }),
    )
    assert.equal(emptyBlocked.code, "missing-field", "moving open -> blocked with blockedBy:[] must still require blocked_by")
    assert.match(String(emptyBlocked.message), /blocked_by/u)

    upsertFocusStrict(opened, { id: "foc-drop", text: "放弃项", accept: "a", state: "open" })
    upsertFocusStrict(opened, { id: "foc-drop", state: "dropped", reason: "不再需要" })
    assert.equal(codeOf(() => transitionFocus(opened, { id: "foc-drop", state: "done", evidence: ["e"] })).code, "illegal-transition")
    const completed = completeFocus(opened, "foc-drop")
    assert.equal(completed?.state, "done", "panel completeFocus still completes a dropped focus")
  } finally {
    opened.close()
  }
})

test("focus_set refuses to set doing and goes through the same machine as the rest of the tooling", async () => {
  const opened = db()
  try {
    review(opened)
    const tool = createFocusSetTool({ db: opened })
    const skipped = await tool.execute({ id: "foc-review", state: "doing" }, context)
    assert.match(String(skipped.output), /state "doing" is owned by the scheduler/u, String(skipped.output))
    assert.match(String(skipped.output), /use "open" so the scheduler dispatches a worker/u, String(skipped.output))
    assert.equal(getFocus(opened, "foc-review")?.state, "review", "the refused doing left the row where it was")

    const done = await tool.execute(
      { id: "foc-review", state: "done", evidence: ["npm test 全绿"] },
      context,
    )
    assert.match(String(done.output), /^\[done\] /u, done.output)
    assert.deepEqual(getFocus(opened, "foc-review")?.evidence, ["npm test 全绿"])
  } finally {
    opened.close()
  }
})

test("a twin reuse still has to bring the field the landing state asks for", () => {
  const opened = db()
  try {
    review(opened)
    const skipped = codeOf(() => upsertFocusStrict(opened, { text: "活干完了等复核", state: "doing" }))
    assert.equal(skipped.code, "missing-field", skipped.message)
    assert.match(String(skipped.message), /to doing requires evidence/u)
    assert.equal(getFocus(opened, "foc-review")?.state, "review", "the refused write leaves the twin where it was")
    assert.equal(listFocus(opened, { limit: "all" }).length, 1, "and opens no second row either")
  } finally {
    opened.close()
  }
})

test("focus_set revives a settled row through the same guarded writer", async () => {
  const opened = db()
  try {
    review(opened)
    const tool = createFocusSetTool({ db: opened })
    const done = await tool.execute({ id: "foc-review", state: "done", evidence: ["npm test 全绿"] }, context)
    assert.match(String(done.output), /^\[done\] /u, done.output)
    const revived = await tool.execute({ id: "foc-review", state: "open" }, context)
    assert.match(String(revived.output), /^\[open\] /u, String(revived.output))
    assert.equal(getFocus(opened, "foc-review")?.state, "open", "a settled focus is picked back up, not stuck")
    assert.equal(listFocus(opened, { limit: "all", includeDone: true }).length, 1, "no second row was opened either")
  } finally {
    opened.close()
  }
})

test("every state-changing path in focus.ts and focus_set goes through the one guarded writer", () => {
  const source = readFileSync(path.join(repoRoot, "src/memory/focus.ts"), "utf8")
  const tools = readFileSync(path.join(repoRoot, "src/memory/tools.ts"), "utf8")
  const body = (name: string): string => {
    const start = source.indexOf(`function ${name}(`)
    assert.ok(start >= 0, `${name} must exist`)
    const rest = source.slice(start + 1)
    const next = rest.indexOf("\nfunction ")
    return next < 0 ? rest : rest.slice(0, next)
  }
  for (const name of ["completeFocus", "settleDispatchTicket", "settleDeadDependencies", "writeReconciledTicket"]) {
    assert.match(body(name), /transitionFocus\(/u, `${name} must go through transitionFocus`)
  }
  assert.match(body("reconcileTicketRow"), /writeReconciledTicket\(/u, "the row reconciler writes through the same funnel")
  assert.match(body("reconcileTickets"), /reconcileTicketRow\(/u, "reconcileTickets hands every row to the reconciler")
  assert.match(tools, /writeFocus/u, "focus_set routes its writes through the funnel")
  assert.equal(tools.includes("upsertFocus"), false, "focus_set never reaches around the funnel")
  assert.equal(source.includes("UPDATE focus SET state"), false, "no raw state write is left in focus.ts")
  assert.equal(source.split("updateFocusRow(").length - 1, 1, "one guarded writer owns the state column")
  assert.equal(source.split("insertFocusRow(").length - 1, 1, "one guarded writer owns a new row")
  for (const name of ["transitionFocus", "upsertFocus"]) {
    assert.match(body(name), /writeFocus\(/u, `${name} hands the row to writeFocus`)
  }
  assert.match(body("updateExistingFocus"), /updateFocusRow\(/u, "the update leg writes the row")
})

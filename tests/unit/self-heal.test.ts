import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getFocus, listFocus, reconcileTickets, transitionFocus } from "../../src/memory/focus.ts"
import { syncFocusOnClosed } from "../../src/memory/proposal-focus.ts"
import { createProposal, getProposal, updateProposal } from "../../src/memory/proposals.ts"
import type { ProposalReason } from "../../src/memory/proposals.ts"
import {
  MAX_SELF_HEAL_RETRIES,
  handleSelfHealOnFailure,
  isSelfHealableReason,
  proposalRetryDepth,
  retryTicketFocus,
  selfHealTicketKey,
} from "../../src/memory/self-heal.ts"
import { findFocusByKey } from "../../src/memory/focus-lookup.ts"
import { syncFailedProposalFocus } from "../../src/server/server.ts"
import { rmTreeSync } from "../support/scratch.ts"

const NOW = new Date("2026-05-04T12:00:00.000Z")

const STAMP = NOW.toISOString()

function seedFocus(db: DatabaseSync, id: string): void {
  transitionFocus(db, { id, text: `focus ${id}`, state: "open", accept: "四道门禁全绿", system: true, systemKind: "internal-migration", systemReason: "seed" })
}

function seedProposal(
  db: DatabaseSync,
  id: string,
  focusId: string,
  reason: ProposalReason,
  parentProposalId?: string,
): void {
  createProposal(db, {
    id,
    branch: `self/${id}`,
    base: "main",
    task: `修复 ${id} 的验证失败`,
    status: "failed",
    reason,
    focusId,
    createdAt: STAMP,
    ...(parentProposalId === undefined ? {} : { parentProposalId }),
    tests: { unit: { ok: false, firstError: "assert.equal failed" } },
    diffstat: " 2 files changed, 4 insertions(+), 1 deletion(-)",
  })
}

function failed(db: DatabaseSync, id: string, focusId: string, reason: ProposalReason, parent?: string) {
  seedProposal(db, id, focusId, reason, parent)
  const proposal = getProposal(db, id)
  assert.ok(proposal !== undefined, `proposal ${id} must be stored`)
  syncFocusOnClosed(db, id, "failed", proposal.error ?? proposal.summary ?? "验证失败")
  return proposal
}

test("the self-heal reason filter admits only verification and post-boot failures", () => {
  assert.equal(isSelfHealableReason("verification_failed"), true)
  assert.equal(isSelfHealableReason("post_boot_failed"), true)
  assert.equal(isSelfHealableReason("experience_failed"), true)
  assert.equal(isSelfHealableReason("post_boot_experience_failed"), true)
  for (const reason of ["no_changes", "timeout", "worker_failed", "settle_refused", "pre_merge_experience_failed", "green", "timeout_green"] as const) {
    assert.equal(isSelfHealableReason(reason), false, `${reason} must not self-heal`)
  }
  assert.equal(isSelfHealableReason(null), false)
  assert.equal(isSelfHealableReason(undefined), false)
  assert.equal(MAX_SELF_HEAL_RETRIES, 3)
})

test("a non-flaky verification failure opens a retry: 1/3 self-edit ticket", () => {
  const db = openMemoryDb(":memory:")
  try {
    seedFocus(db, "foc-owner")
    const proposal = failed(db, "20260504-120000", "foc-owner", "verification_failed")
    const outcome = handleSelfHealOnFailure(db, proposal, "verification did not pass")
    assert.ok(outcome !== undefined)
    assert.equal(outcome.action, "retry")
    assert.equal(outcome.retry, 1)
    const ticket = getFocus(db, outcome.focusId)
    assert.ok(ticket !== undefined)
    assert.equal(ticket.state, "open")
    assert.equal(ticket.dispatchKind, "self-edit")
    assert.equal(ticket.source, "self-heal")
    assert.equal(ticket.parent, "foc-owner")
    assert.equal(ticket.parentProposalId, "20260504-120000")
    assert.match(ticket.text, /^retry: 1\/3 /u)
    assert.match(ticket.title ?? "", /^重试 1: 修复 20260504-120000/u, "a retry ticket names the work it retries")
    assert.equal(getFocus(db, ticket.id)?.title, ticket.title)
    assert.match(ticket.text, /失败槽: unit/u)
    assert.match(ticket.text, /assert\.equal failed/u)
    assert.match(ticket.text, /修复 20260504-120000/u)
    assert.match(ticket.text, /2 files changed/u)
    assert.equal(ticket.text.includes("20260504-120000"), true)
    assert.deepEqual(ticket.evidence ?? [], [], "the parent proposal id never leaks into evidence")
    assert.equal(getFocus(db, "foc-owner")?.state, "blocked", "the owning focus stays parked")
    assert.equal(proposalRetryDepth(db, "20260504-120000"), 0)
  } finally {
    db.close()
  }
})

test("a retry ticket is named by its proposal key, and the same failure never opens a second one", () => {
  const db = openMemoryDb(":memory:")
  try {
    seedFocus(db, "foc-keyed")
    const proposal = failed(db, "20260504-130000", "foc-keyed", "verification_failed")
    const outcome = handleSelfHealOnFailure(db, proposal, "verification did not pass")
    assert.ok(outcome !== undefined)
    assert.equal(findFocusByKey(db, selfHealTicketKey("20260504-130000"), "foc-keyed")?.id, outcome.focusId)
    const again = handleSelfHealOnFailure(db, proposal, "verification did not pass")
    assert.equal(again, undefined, "the same proposal waits on the retry it already opened")
    assert.equal(listFocus(db, { limit: "all" }).length, 2, "the owning focus plus one retry ticket")
  } finally {
    db.close()
  }
})

test("a post-boot rollback opens a retry ticket as well", () => {
  const db = openMemoryDb(":memory:")
  try {
    seedFocus(db, "foc-boot")
    createProposal(db, {
      id: "20260504-120001",
      branch: "self/20260504-120001",
      base: "main",
      task: "修 boot 回归",
      status: "failed",
      reason: "post_boot_failed",
      focusId: "foc-boot",
      createdAt: STAMP,
    })
    const stored = getProposal(db, "20260504-120001")
    assert.ok(stored !== undefined)
    syncFocusOnClosed(db, stored.id, "failed", "post-boot 回滚")
    const proposal = getProposal(db, stored.id)
    assert.ok(proposal !== undefined)
    const outcome = handleSelfHealOnFailure(db, proposal, "post-boot 回滚: verify-boot FAIL")
    assert.ok(outcome !== undefined)
    assert.equal(outcome.action, "retry")
    const ticket = getFocus(db, outcome.focusId)
    assert.match(ticket?.text ?? "", /^retry: 1\/3 /u)
    assert.match(ticket?.text ?? "", /verify-boot FAIL/u)
  } finally {
    db.close()
  }
})

test("three chained retries propagate the parent proposal id and the fourth failure parks needs-human", () => {
  const db = openMemoryDb(":memory:")
  const home = mkdtempSync(join(tmpdir(), "ctrl-self-heal-"))
  try {
    seedFocus(db, "foc-owner")
    let focusId = "foc-owner"
    let parent: string | undefined
    for (let depth = 0; depth < MAX_SELF_HEAL_RETRIES; depth += 1) {
      const id = `20260504-12100${depth}`
      const proposal = failed(db, id, focusId, "verification_failed", parent)
      const outcome = handleSelfHealOnFailure(db, proposal, "gate went red")
      assert.ok(outcome !== undefined)
      assert.equal(outcome.action, "retry")
      assert.equal(outcome.retry, depth + 1)
      const ticket = getFocus(db, outcome.focusId)
      assert.equal(ticket?.parentProposalId, id, "the retry ticket records the proposal it retries")
      assert.match(ticket?.text ?? "", new RegExp(`^retry: ${depth + 1}/3`, "u"))
      focusId = outcome.focusId
      parent = id
    }
    const fourth = failed(db, "20260504-121003", focusId, "verification_failed", parent)
    assert.equal(proposalRetryDepth(db, "20260504-121003"), 3)
    assert.equal(proposalRetryDepth(db, "20260504-121002"), 2)
    assert.equal(retryTicketFocus(db, fourth.id), undefined, "the fourth failure never opens a fourth ticket")
    const outcome = handleSelfHealOnFailure(db, fourth, "gate went red")
    assert.ok(outcome !== undefined)
    assert.equal(outcome.action, "parked")
    const parked = getFocus(db, focusId)
    assert.equal(parked?.state, "blocked")
    assert.match(parked?.why ?? "", /needs-human/u)
    assert.match(parked?.why ?? "", /retry: 3\/3/u)
    const userRef = (parked?.blockedBy ?? []).find((ref) => ref.kind === "user")
    assert.deepEqual(userRef, { kind: "user", note: "needs-human: self-heal exhausted (3/3)" })
    const reconciled = reconcileTickets({ db, agentHome: home, now: NOW })
    assert.equal(getFocus(db, focusId)?.state, "blocked", "reconcile never reopens an exhausted ticket")
    assert.equal(reconciled.changed.some((change) => change.id === focusId), false)
  } finally {
    rmTreeSync(home)
    db.close()
  }
})

test("a proposal that already has a retry ticket is never retried twice", () => {
  const db = openMemoryDb(":memory:")
  try {
    seedFocus(db, "foc-owner")
    const proposal = failed(db, "20260504-130000", "foc-owner", "verification_failed")
    const first = handleSelfHealOnFailure(db, proposal, "gate went red")
    assert.ok(first !== undefined)
    const again = handleSelfHealOnFailure(db, proposal, "gate went red")
    assert.equal(again, undefined)
    const rows = db.prepare("SELECT count(*) AS n FROM focus WHERE parent_proposal_id = ?").get("20260504-130000")
    assert.equal(Number((rows as Record<string, unknown>).n), 1)
  } finally {
    db.close()
  }
})

test("reasons that are not self-healable and dropped owners leave no ticket", () => {
  const db = openMemoryDb(":memory:")
  try {
    seedFocus(db, "foc-owner")
    for (const reason of ["no_changes", "timeout", "worker_failed", "settle_refused"] as const) {
      seedProposal(db, `20260504-14000${reason.length}`, "foc-owner", reason)
      const proposal = getProposal(db, `20260504-14000${reason.length}`)
      assert.ok(proposal !== undefined)
      assert.equal(handleSelfHealOnFailure(db, proposal, "x"), undefined, reason)
    }
    const discarded = failed(db, "20260504-140200", "foc-owner", "verification_failed")
    updateProposal(db, "20260504-140200", { status: "discarded", reason: null })
    const reread = getProposal(db, "20260504-140200")
    assert.ok(reread !== undefined)
    assert.equal(handleSelfHealOnFailure(db, reread, "x"), undefined, "a discarded proposal is never retried")
    const dropped = failed(db, "20260504-140100", "foc-owner", "verification_failed")
    transitionFocus(db, { id: "foc-owner", state: "dropped", reason: "abandoned", system: true, systemKind: "internal-migration", systemReason: "test" })
    assert.equal(handleSelfHealOnFailure(db, dropped, "x"), undefined, "a dropped owner is never retried")
    assert.equal(retryTicketFocus(db, dropped.id), undefined)
  } finally {
    db.close()
  }
})

test("discarding the parent proposal never blocks an active retry ticket", () => {
  const db = openMemoryDb(":memory:")
  try {
    seedFocus(db, "foc-owner")
    const proposal = failed(db, "20260504-150000", "foc-owner", "verification_failed")
    const outcome = handleSelfHealOnFailure(db, proposal, "gate went red")
    assert.ok(outcome !== undefined)
    updateProposal(db, "20260504-150000", { status: "discarded", reason: null })
    syncFocusOnClosed(db, "20260504-150000", "discarded", "duplicate of another proposal")
    const ticket = getFocus(db, outcome.focusId)
    assert.equal(ticket?.state, "open", "the retry ticket keeps running")
    assert.equal((ticket?.blockedBy ?? []).length, 0)
    assert.equal(getFocus(db, "foc-owner")?.state, "blocked")
  } finally {
    db.close()
  }
})

test("the retry chain walk survives a cyclic parent link", () => {
  const db = openMemoryDb(":memory:")
  try {
    seedFocus(db, "foc-cycle")
    seedProposal(db, "20260504-160000", "foc-cycle", "verification_failed", "20260504-160001")
    seedProposal(db, "20260504-160001", "foc-cycle", "verification_failed", "20260504-160000")
    assert.equal(proposalRetryDepth(db, "20260504-160000"), 2)
  } finally {
    db.close()
  }
})

test("the server hook opens a retry ticket after a failed proposal settles its focus", () => {
  const db = openMemoryDb(":memory:")
  try {
    seedFocus(db, "foc-job")
    seedProposal(db, "20260504-170000", "foc-job", "verification_failed")
    const failedProposal = updateProposal(db, "20260504-170000", { status: "failed", error: "the gate went red" })
    assert.ok(failedProposal !== undefined)
    syncFailedProposalFocus(db, failedProposal)
    const ticket = retryTicketFocus(db, "20260504-170000")
    assert.ok(ticket !== undefined)
    assert.equal(ticket.dispatchKind, "self-edit")
    assert.match(ticket.text, /^retry: 1\/3 /u)
    assert.equal(getFocus(db, "foc-job")?.state, "blocked")
    updateProposal(db, "20260504-170000", { status: "applied" })
    syncFailedProposalFocus(db, getProposal(db, "20260504-170000"))
    assert.equal(getFocus(db, ticket.id)?.state, "open", "an applied proposal opens no further retry")
  } finally {
    db.close()
  }
})

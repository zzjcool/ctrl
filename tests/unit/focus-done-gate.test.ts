import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { HUMAN_REVIEW_EVIDENCE, NO_EXECUTABLE_CHECKS, type FocusCheck } from "../../src/kernel/focus/checks.ts"
import { awaitsCheckVerification } from "../../src/kernel/schedule/readiness.ts"
import type { FocusItem } from "../../src/kernel/focus/types.ts"
import { getFocus, reconcileTickets } from "../../src/memory/focus.ts"
import { verifyFocusReview } from "../../src/server/focus-verify.ts"
import type { CommandResult } from "../../src/selfedit/git.ts"
import { createFocusBench, focusBenchJson, writeFocusBenchJob } from "../support/focus-bench.ts"
import { rmTreeSync } from "../support/scratch.ts"

const COMMAND: FocusCheck = { kind: "command", run: "npm test" }

function result(ok: boolean, code: number): CommandResult {
  return { ok, code, signal: null, stdout: ok ? "ok" : "boom", stderr: "", timedOut: false }
}

function deploying(dir: string): FocusCheck {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "build-stamp.json"), JSON.stringify({ sha: "abc1234def" }))
  return { kind: "deploy", sha: "abc1234", path: dir }
}

function fresh(home: { db: ReturnType<typeof createFocusBench>["db"] }, id: string): FocusItem {
  const item = getFocus(home.db, id)
  assert.ok(item !== undefined, `focus ${id} should exist`)
  return item
}

test("a done report whose checks all pass lands done only after the verifier runs them", async () => {
  const b = createFocusBench()
  const stamp = mkdtempSync(join(tmpdir(), "ctrl-focus-gate-stamp-"))
  try {
    b.seed({
      id: "foc-pass",
      text: "带检查的一条",
      title: "带检查的一条",
      accept: "命令和线上都过",
      state: "doing",
      evidence: ["开工"],
      checks: [COMMAND, deploying(stamp)],
    })
    const parked = b.settle("foc-pass", focusBenchJson({ outcome: "done", summary: "都跑过了" }))
    assert.equal(parked?.state, "review", "a done claim is verified, not trusted")
    assert.match(String(parked?.why), /由系统自动验收/u, "the review says the system will run the checks")
    assert.equal(b.notices[0]?.kind, "review")

    const verified = await verifyFocusReview(b.db, fresh(b, "foc-pass"), {
      cwd: b.home,
      run: async () => result(true, 0),
    })
    assert.equal(verified.state, "done", "every check green plus the deploy proof lands done")
    const item = fresh(b, "foc-pass")
    assert.equal(item.state, "done")
    assert.ok(item.evidence?.some((entry) => typeof entry === "string" && entry.startsWith("deploy:")))
    assert.ok(item.evidence?.some((entry) => typeof entry === "string" && entry.startsWith("check:command:ok")))
    assert.equal(item.blockedBy, undefined, "a done review waits on nothing")
  } finally {
    rmTreeSync(stamp)
    b.close()
  }
})

test("a done report whose checks fail parks the item and names the failing check", async () => {
  const b = createFocusBench()
  const stamp = mkdtempSync(join(tmpdir(), "ctrl-focus-gate-fail-"))
  try {
    b.seed({
      id: "foc-fail",
      text: "检查会红的一条",
      title: "检查会红的一条",
      accept: "命令和线上都过",
      state: "doing",
      evidence: ["开工"],
      checks: [COMMAND, deploying(stamp)],
    })
    const parked = b.settle("foc-fail", focusBenchJson({ outcome: "done", summary: "我自己觉得过了" }))
    assert.equal(parked?.state, "review", "the claim alone never lands done")
    const verified = await verifyFocusReview(b.db, fresh(b, "foc-fail"), {
      cwd: b.home,
      run: async () => result(false, 1),
    })
    assert.equal(verified.state, "blocked", "one red check is not a done")
    assert.deepEqual(verified.failed, ["command: npm test"])
    const item = fresh(b, "foc-fail")
    assert.equal(item.state, "blocked")
    assert.match(String(item.why), /^验收未通过：command: npm test/u)
    assert.equal(item.checks?.length, 2, "the checks stay on the row for the next pass")
  } finally {
    rmTreeSync(stamp)
    b.close()
  }
})

test("a done report with no executable checks lands review with a notice that names what is missing", () => {
  const b = createFocusBench()
  try {
    b.seed({
      id: "foc-prose",
      text: "验收只能人看的一条",
      title: "验收只能人看的一条",
      accept: "人看一眼觉得对",
      state: "doing",
      evidence: ["开工"],
    })
    const settled = b.settle("foc-prose", focusBenchJson({ outcome: "done", summary: "写完了" }))
    assert.equal(settled?.state, "review", "a prose accept can never land done on the worker's word")
    const why = String(settled?.why)
    assert.match(why, new RegExp(NO_EXECUTABLE_CHECKS, "u"))
    assert.match(why, /ctrl focus done/u, "the notice says how a human can accept it")
    assert.ok(
      (settled?.blockedBy ?? []).some((ref) => ref.kind === "user" && ref.note === why),
      "the review waits on the human, not on a job",
    )
    assert.equal(b.notices[0]?.kind, "review")
    assert.match(String(b.notices[0]?.summary), /没有可机器执行的检查/u)
    assert.equal(awaitsCheckVerification(fresh(b, "foc-prose")), false, "there is nothing for the verifier to run")
    assert.equal(b.tick(), false, "a review waiting on the human is not dispatched again")
    assert.deepEqual(b.dispatches, [])
  } finally {
    b.close()
  }
})

test("an explicit review declaration parks a checked item for a human instead of the verifier", () => {
  const b = createFocusBench()
  try {
    b.seed({
      id: "foc-human",
      text: "本质要人判断的一条",
      title: "本质要人判断的一条",
      accept: "人看动画中段",
      state: "doing",
      evidence: ["开工"],
      checks: [COMMAND],
    })
    const settled = b.settle("foc-human", focusBenchJson({ outcome: "review", summary: "动画中段要看真人眼睛" }))
    assert.equal(settled?.state, "review")
    assert.match(String(settled?.why), /动画中段要看真人眼睛/u)
    assert.ok((settled?.evidence ?? []).includes(HUMAN_REVIEW_EVIDENCE), "the explicit marker is on the row")
    assert.ok((settled?.blockedBy ?? []).some((ref) => ref.kind === "user"))
    assert.equal(
      awaitsCheckVerification(fresh(b, "foc-human")),
      false,
      "an explicit human review is never closed by the machine verifier",
    )
    assert.equal(b.notices[0]?.kind, "review")
    assert.match(String(b.notices[0]?.summary), /要人判断/u)
  } finally {
    b.close()
  }
})

test("the reconciler never promotes a checked review; the verifier owns it", () => {
  const b = createFocusBench()
  try {
    const jobId = "20261214T000000Z-gate01"
    writeFocusBenchJob(b.home, jobId, "foc-checked", "done", { state: "exited", code: 0 })
    b.seed({
      id: "foc-checked",
      text: "有检查但还没跑的一条",
      title: "有检查但还没跑的一条",
      state: "review",
      evidence: ["开工"],
      checks: [COMMAND],
      blockedBy: [{ kind: "job", id: jobId }],
    })
    const reconciled = reconcileTickets({ db: b.db, agentHome: b.home, isJobAlive: () => false })
    assert.deepEqual(reconciled.changed, [], "a satisfied job ref is not a machine check")
    assert.equal(fresh(b, "foc-checked").state, "review", "the checked review waits for the verifier")
  } finally {
    b.close()
  }
})

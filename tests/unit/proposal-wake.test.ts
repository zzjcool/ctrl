import assert from "node:assert/strict"
import { test } from "node:test"
import type { JobView } from "../../src/jobs/store.ts"
import { NO_CHANGES_ERROR, PROPOSAL_REASONS, VERIFICATION_FAILED_ERROR } from "../../src/memory/proposals.ts"
import type { Proposal, ProposalReason } from "../../src/memory/proposals.ts"
import { WAKE_REASON_TEXT, proposalWakeText } from "../../src/kernel/queue/wake.ts"
import { wakeText, wakeTextFor } from "../../src/server/wake.ts"

const NOW = new Date(2026, 10, 22, 1, 21, 28)

const JOB: JobView = {
  id: "20261122T012128Z-abc123",
  task: "add the answer file",
  cwd: "/tmp",
  model: "fake-model",
  thinking: "max",
  startedAt: NOW.toISOString(),
  pid: 1,
  state: "exited",
  elapsedMs: 1_500,
  code: 0,
}

const ID = "20261122-012128"

const LEAD = `[ctrl] ${JOB.id} finished → proposal ${ID}`

const SENTENCE: Record<ProposalReason, string> = {
  green: "全绿——直接 apply_proposal 合入，合完再跑一遍验证。",
  verification_failed: "验证没过，不会自动合；让它改到全绿，或写一句理由 discard。",
  no_changes: "worker 没改出任何东西，没什么可合的；要改就重新 self_edit。",
  timeout: "跑太久被停掉了，结果不完整，不会自动合；拆小一点重新 self_edit，或写一句理由 discard。",
  worker_failed: "worker 自己失败了，结果不可信，不会自动合；查一下再 self_edit，或写一句理由 discard。",
  settle_refused:
    "settle 被闸门拒绝了：找不到这个分支的 worktree，主仓库没被碰过；改动可能还在磁盘上，得人工看一下再处理。",
  post_boot_failed: "合进去之后启动自检没过，supervisor 已经回滚到 known-good；这个提案算失败，别当它生效，查一下再 self_edit。",
  experience_failed: "合进去之后 experience 脚本没过，supervisor 已经回滚到 known-good；这个提案算失败，别当它生效，查一下再 self_edit。",
  pre_merge_experience_failed:
    "四项全绿，但自动合入前的 experience 没过，所以根本还没合进去，提案仍然开着；experience 修好后再 apply_proposal，或写一句理由 discard。",
  post_boot_experience_failed:
    "启动自检的 experience 没过，supervisor 已经回滚到 known-good，提案标了 failed 并清空了合并记录；别当它生效，查一下再 self_edit。",
  timeout_green:
    "worker 被超时杀掉了，但四项验证全绿；可以直接 apply_proposal 合入（UI-only 会自动合），合完再跑一遍验证。",
  auto_applied: "四项全绿且只动了 UI，已经自动合入，不用再 apply_proposal；看一眼结果就行。",
  manual:
    "这个 diff 动了闸门依赖的受保护文件，apply_proposal 不会合入，必须由外层人工合并。",
  manual_merged:
    "这个提案动了闸门依赖的受保护文件，已经由外层手工合入，合并审计记下了这一笔；不用再 apply_proposal，跑一遍验证确认结果就行。",
}

const OLD_OPEN = `${LEAD} 验证全绿（老提案没记 reason），可以 apply_proposal 合入，合完再跑一遍验证。`

const OLD_FAILED = `${LEAD} 没有记录失败原因（老提案），不确定能不能合；看一眼 diff 和测试再决定 apply 还是 discard。`

function proposal(patch: Partial<Proposal> = {}): Proposal {
  return {
    id: ID,
    branch: `self/${ID}`,
    base: "main",
    task: "add the answer file",
    status: "failed",
    createdAt: NOW.toISOString(),
    ...patch,
  }
}

test("each reason code gets its own wake sentence", () => {
  const reasons: ProposalReason[] = [
    "green",
    "verification_failed",
    "no_changes",
    "timeout",
    "worker_failed",
    "settle_refused",
    "post_boot_failed",
    "experience_failed",
    "pre_merge_experience_failed",
    "post_boot_experience_failed",
    "timeout_green",
    "auto_applied",
    "manual",
    "manual_merged",
  ]
  const seen = new Set<string>()
  for (const reason of reasons) {
    assert.equal(proposalWakeText(JOB, proposal({ reason })), `${LEAD} ${SENTENCE[reason]}`)
    seen.add(SENTENCE[reason])
  }
  assert.equal(seen.size, reasons.length, "the fourteen reasons must not share one sentence")
})

test("a pre-merge experience failure says it never merged, and the proposal stays open", () => {
  const text = proposalWakeText(JOB, proposal({ status: "open", reason: "pre_merge_experience_failed" }))
  assert.equal(text, `${LEAD} ${SENTENCE.pre_merge_experience_failed}`)
  assert.ok(!text.includes("已经回滚"), `a pre-merge failure must not claim a rollback: ${text}`)
  assert.ok(text.includes("仍然开着"), `a pre-merge failure must say the proposal is still open: ${text}`)
  assert.ok(text.includes("autoApply") || text.includes("自动合入前"), `the cause must be the pre-merge gate: ${text}`)
})

test("a post-boot experience failure still reports the rollback", () => {
  const text = proposalWakeText(JOB, proposal({ reason: "post_boot_experience_failed" }))
  assert.equal(text, `${LEAD} ${SENTENCE.post_boot_experience_failed}`)
  assert.ok(text.includes("回滚"), `a post-boot failure must report the rollback: ${text}`)
})

test("a manual proposal names the touched files from the recorded diffstat", () => {
  const diffstat = " src/jobs/runner.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)"
  const text = proposalWakeText(JOB, proposal({ status: "open", reason: "manual", diffstat }))
  assert.equal(
    text,
    `${LEAD} ${SENTENCE.manual} 改动范围：src/jobs/runner.ts | 2 +- 1 file changed, 1 insertion(+), 1 deletion(-)`,
  )
  assert.ok(text.includes("src/jobs/runner.ts"))
  assert.equal(proposalWakeText(JOB, proposal({ status: "open", reason: "manual" })), `${LEAD} ${SENTENCE.manual}`)
})

test("the wake sentence follows the reason code, never the error text", () => {
  assert.equal(proposalWakeText(JOB, proposal({ reason: "no_changes", error: "" })), `${LEAD} ${SENTENCE.no_changes}`)
  assert.equal(
    proposalWakeText(JOB, proposal({ reason: "no_changes", error: "something else entirely" })),
    `${LEAD} ${SENTENCE.no_changes}`,
  )
  assert.equal(proposalWakeText(JOB, proposal({ reason: "timeout", error: "" })), `${LEAD} ${SENTENCE.timeout}`)
  assert.ok(!proposalWakeText(JOB, proposal({ reason: "timeout", error: "" })).includes("验证没过"))
  assert.equal(
    proposalWakeText(JOB, proposal({ reason: "verification_failed", error: NO_CHANGES_ERROR })),
    `${LEAD} ${SENTENCE.verification_failed}`,
  )
  assert.equal(
    proposalWakeText(JOB, proposal({ status: "open", reason: "green", error: VERIFICATION_FAILED_ERROR })),
    `${LEAD} ${SENTENCE.green}`,
  )
  assert.ok(!proposalWakeText(JOB, proposal({ reason: "worker_failed", error: "" })).includes("空"))
})

test("an old proposal without a reason gets a generic sentence that names no cause", () => {
  assert.equal(proposalWakeText(JOB, proposal({ status: "open" })), OLD_OPEN)
  assert.equal(proposalWakeText(JOB, proposal({ status: "failed" })), OLD_FAILED)
  assert.equal(proposalWakeText(JOB, proposal({ status: "failed", reason: null })), OLD_FAILED)
  assert.ok(!OLD_FAILED.includes("全绿"))
  assert.ok(!OLD_FAILED.includes("验证没过"))
  assert.ok(!OLD_FAILED.includes("超时"))
})

test("a job whose proposal is applied, discarded or missing keeps the plain job wake", () => {
  assert.equal(wakeTextFor(JOB, undefined), wakeText(JOB))
  assert.equal(wakeTextFor(JOB, proposal({ status: "applied" })), wakeText(JOB))
  assert.equal(wakeTextFor(JOB, proposal({ status: "discarded" })), wakeText(JOB))
  assert.equal(wakeTextFor(JOB, proposal({ status: "open" })), proposalWakeText(JOB, proposal({ status: "open" })))
})

test("the wake text map answers every proposal reason and nothing else", () => {
  for (const reason of PROPOSAL_REASONS) {
    assert.equal(WAKE_REASON_TEXT[reason], SENTENCE[reason], `${reason} keeps its sentence`)
  }
  assert.deepEqual(Object.keys(WAKE_REASON_TEXT).sort(), [...PROPOSAL_REASONS].sort())
})

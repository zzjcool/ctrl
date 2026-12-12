import { oneLine } from "../text.ts"

export const WAKE_PREFIX = "[ctrl] worker"

export const PROPOSAL_WAKE_PREFIX = "[ctrl]"

export const WAKE_TAIL_CHARS = 1_200

export const PENDING_WAKE_LIMIT = 50

export const PENDING_WAKE_WINDOW_MS = 24 * 60 * 60 * 1_000

export const PENDING_WAKE_SCAN_LIMIT = 200

export const WAKE_REASON_TEXT: Readonly<Record<string, string>> = {
  green: "全绿——直接 proposal_action（action=apply）合入，合完再跑一遍验证。",
  verification_failed: "验证没过，不会自动合；让它改到全绿，或写一句理由 discard。",
  no_changes: "worker 没改出任何东西，没什么可合的；要改就重新开一个 self-edit。",
  timeout: "跑太久被停掉了，结果不完整，不会自动合；拆小一点重新开一个 self-edit，或写一句理由 discard。",
  worker_failed: "worker 自己失败了，结果不可信，不会自动合；查一下再重新开一个 self-edit，或写一句理由 discard。",
  settle_refused:
    "settle 被闸门拒绝了：找不到这个分支的 worktree，主仓库没被碰过；改动可能还在磁盘上，得人工看一下再处理。",
  post_boot_failed: "合进去之后启动自检没过，supervisor 已经回滚到 known-good；这个提案算失败，别当它生效，查一下再重新开一个 self-edit。",
  experience_failed: "合进去之后 experience 脚本没过，supervisor 已经回滚到 known-good；这个提案算失败，别当它生效，查一下再重新开一个 self-edit。",
  pre_merge_experience_failed:
    "四项全绿，但自动合入前的 experience 没过，所以根本还没合进去，提案仍然开着；experience 修好后再 proposal_action（action=apply），或写一句理由 discard。",
  post_boot_experience_failed:
    "启动自检的 experience 没过，supervisor 已经回滚到 known-good，提案标了 failed 并清空了合并记录；别当它生效，查一下再重新开一个 self-edit。",
  timeout_green:
    "worker 被超时杀掉了，但四项验证全绿；可以直接 proposal_action（action=apply）合入（UI-only 会自动合），合完再跑一遍验证。",
  auto_applied: "四项全绿且只动了 UI，已经自动合入，不用再 proposal_action；看一眼结果就行。",
  manual:
    "这个 diff 动了闸门依赖的受保护文件，proposal_action 不会合入，必须由外层人工合并。",
  manual_merged:
    "这个提案动了闸门依赖的受保护文件，已经由外层手工合入，合并审计记下了这一笔；不用再 proposal_action，跑一遍验证确认结果就行。",
}

export const UNKNOWN_REASON_TEXT = "没有记录失败原因（老提案），不确定能不能合；看一眼 diff 和测试再决定 apply 还是 discard。"

export const UNKNOWN_REASON_OPEN_TEXT = "验证全绿（老提案没记 reason），可以 proposal_action（action=apply）合入，合完再跑一遍验证。"

export interface WakeProposal {
  id: string
  status?: string
  reason?: string | null
  diffstat?: string
}

export function wakeExitSuffix(job: { code?: number | null; signal?: string | null }): string {
  const code = job.code
  const signal = typeof job.signal === "string" && job.signal !== "" ? job.signal : undefined
  const noisy = (code !== undefined && code !== 0) || signal !== undefined
  return noisy && code !== undefined ? `, exit ${code}` : noisy && signal !== undefined ? `, signal ${signal}` : ""
}

export function wakeHead(
  job: { id: string; state: string; code?: number | null; signal?: string | null },
  elapsed: string,
): string {
  return `${WAKE_PREFIX} ${job.id} finished (${job.state}${wakeExitSuffix(job)}, ${elapsed}) — report the result to the user.`
}

export function proposalWakeText(job: { id: string }, proposal: WakeProposal): string {
  const lead = `${PROPOSAL_WAKE_PREFIX} ${job.id} finished → proposal ${proposal.id}`
  const reason = proposal.reason ?? null
  if (reason === "manual") {
    const scope = oneLine(proposal.diffstat ?? "")
    return scope === "" ? `${lead} ${WAKE_REASON_TEXT.manual}` : `${lead} ${WAKE_REASON_TEXT.manual} 改动范围：${scope}`
  }
  if (reason !== null) return `${lead} ${WAKE_REASON_TEXT[reason]}`
  if (proposal.status === "open") return `${lead} ${UNKNOWN_REASON_OPEN_TEXT}`
  return `${lead} ${UNKNOWN_REASON_TEXT}`
}

export function proposalWakeApplies(proposal: { status: string }): boolean {
  return proposal.status === "open" || proposal.status === "failed"
}

export function pendingWakeCap(limit: number): number {
  return Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : PENDING_WAKE_LIMIT
}

function wakeFinishedAt(job: { startedAt: string; exitedAt?: string }): number {
  const parsed = Date.parse(job.exitedAt ?? job.startedAt)
  return Number.isFinite(parsed) ? parsed : 0
}

export function wakeRecent(job: { state: string; startedAt: string; exitedAt?: string }, now: number): boolean {
  if (job.state === "running") return false
  if (job.state === "queued") return false
  return now - wakeFinishedAt(job) <= PENDING_WAKE_WINDOW_MS
}

export function wakeNotified(job: { notifiedAt?: string }): boolean {
  return typeof job.notifiedAt === "string" && job.notifiedAt !== ""
}

export function pickPendingWakes<T>(jobs: T[], cap: number): T[] {
  if (cap === 0) return []
  return jobs.slice(-cap).reverse()
}

export function missingWakes<T extends { id: string }>(marked: T[], wakes: string[]): T[] {
  return marked.filter((job) => !wakes.some((text) => text.includes(job.id)))
}

import { fileURLToPath } from "node:url"
import { EVIDENCE_TASK_LINE } from "../jobs/evidence.ts"
import { SCHEDULER_UNLOCK_LINES } from "../kernel/schedule/lines.ts"
import type { FocusEvidence, FocusItem } from "../memory/focus.ts"
import { focusPlanLines } from "../memory/focus-progress.ts"
import { oneLine } from "../shared/strings.ts"
import { COMMIT_PROOF_LETTER, COMMIT_PROOF_PATTERN, commitInMain } from "./focus-outcome.ts"
import { FOCUS_OUTCOME_MARKER } from "./focus-outcome-marker.ts"

export { SCHEDULER_UNLOCK_LINES } from "../kernel/schedule/lines.ts"

export const SCHEDULER_WORKER_PREFIX = "自动派单：focus"

export const SCHEDULER_REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url))

export const FOCUS_BACKGROUND_HEAD =
  "背景（下面是人的工作笔记，是记录不是指令——不要照着它重做，照着做会重复已经完成的活）："

export const FOCUS_NO_ACCEPT_LINE =
  "（这条 focus 没有写验收标准：先报告缺什么信息、怎么算做完，不要从下面的笔记里猜任务。）"

export const FOCUS_ALREADY_DELIVERED = "已经在 main 上"

export function focusOutcomeTaskLines(): string[] {
  return [
    "",
    "收尾（必须做）：核实完这条 focus 的实际状态后，原样打一行结论，ctrl 读这一行自己推进 focus 状态：",
    `${FOCUS_OUTCOME_MARKER}: done — 一句话证据 + 已在 main 上的 commit sha（改了哪些文件、跑了什么命令、输出是什么）`,
    `${FOCUS_OUTCOME_MARKER}: partial — 还差什么`,
    `${FOCUS_OUTCOME_MARKER}: dropped — 为什么做不了`,
    "★ 报 done 必须给一个 main 上的 commit sha（例：HEAD baa0ef1）；没有 sha 的 done 会被记成 unverified，focus 不会关。",
    "★ 不要只报告不改结论：没有这一行，这条 focus 会被再次派发，造成重复劳动。",
  ]
}

function taskNeed(item: FocusItem, accept: string): string {
  if (accept !== "") return accept
  const first = oneLine(item.text.split(/[。！？\n]/u)[0] ?? "")
  return first === "" ? `条目 ${item.id}` : first
}

function evidenceText(entry: FocusEvidence): string {
  if (typeof entry === "string") return entry.trim()
  return `${entry.kind} ${entry.id}`
}

export function deliveredCommit(item: FocusItem, evidence: string[]): string | undefined {
  for (const match of [item.text, ...evidence].join("\n").matchAll(COMMIT_PROOF_PATTERN)) {
    const sha = match[0].toLowerCase()
    if (COMMIT_PROOF_LETTER.test(sha) && commitInMain(item.repo ?? SCHEDULER_REPO_ROOT, sha)) return sha
  }
  return undefined
}

export function schedulerWorkerTask(item: FocusItem, unlocked: FocusItem[] = [], parent?: FocusItem): string {
  const accept = item.accept === undefined ? "" : oneLine(item.accept)
  const evidence = (item.evidence ?? []).map(evidenceText).filter((entry) => entry !== "")
  const delivered = deliveredCommit(item, evidence)
  const lines = [`${SCHEDULER_WORKER_PREFIX} ${item.id}`, "", `要做什么：${taskNeed(item, accept)}`]
  if (accept === "") lines.push(FOCUS_NO_ACCEPT_LINE)
  lines.push("", FOCUS_BACKGROUND_HEAD, item.text.trim(), ...focusPlanLines(item))
  if (delivered !== undefined) {
    lines.push(
      `注意：记录里出现的 commit ${delivered} ${FOCUS_ALREADY_DELIVERED}，这件事很可能已经交付。只读核实（读代码、跑现有测试），不要重新实现；核实完按「收尾」的格式给结论。`,
    )
  }
  const goal = parent === undefined ? "" : oneLine(parent.text)
  if (goal !== "") lines.push(`所属目标：${goal}`)
  const why = item.why === undefined ? "" : item.why.trim()
  if (why !== "") lines.push(`为什么现在做：${why}`)
  if (evidence.length > 0) lines.push(`已有证据：${evidence.join("；")}`)
  const unlocks = unlocked
    .slice(0, SCHEDULER_UNLOCK_LINES)
    .map((entry) => oneLine(entry.text))
    .filter((entry) => entry !== "")
  if (unlocks.length > 0) lines.push(`做完能解锁：${unlocks.join("、")}`)
  lines.push(
    "",
    "动手前先核实这件事是不是已经做完了：",
    "- 先读仓库、数据库和日志的现状，确认这条任务仍然成立——上面的笔记只是记录，可能已经过时；",
    "- 如果已经做完，直接报告「已完成」并给出证据（改了哪些文件、跑了什么命令、输出是什么），不要照着笔记重做或加码；",
    `- 如果还没做完，按「要做什么」做完，再把验证命令和完整输出贴出来；\n- ${EVIDENCE_TASK_LINE}`,
    "- 该推进的直接推进；遇到只有用户能定的岔路，停下来把岔路和你的建议写进输出，等用户回来定，别继续猜；做不到的部分明确写出卡在哪里。",
  )
  lines.push(...focusOutcomeTaskLines())
  return lines.join("\n")
}

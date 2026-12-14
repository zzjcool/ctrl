import { fileURLToPath } from "node:url"
import { EVIDENCE_TASK_LINE } from "../jobs/evidence.ts"
import { delegateWorkKind } from "../jobs/write-guard.ts"
import {
  FOCUS_OUTCOME_JSON_MARKER,
  FOCUS_OUTCOME_JSON_SAMPLE_LINES,
  STRUCTURED_FOCUS_OUTCOMES,
} from "../kernel/focus/outcome.ts"
import type { StructuredFocusOutcomeKind } from "../kernel/focus/outcome.ts"
import { SCHEDULER_UNLOCK_LINES } from "../kernel/schedule/lines.ts"
import type { SchedulerDispatchPath } from "../kernel/focus/types.ts"
import type { FocusEvidence, FocusItem, FocusRevision } from "../memory/focus.ts"
import { focusPlanLines } from "../memory/focus-progress.ts"
import { oneLine } from "../shared/strings.ts"
import { COMMIT_PROOF_LETTER, COMMIT_PROOF_PATTERN, commitInMain } from "./focus-outcome.ts"
import { FOCUS_OUTCOME_MARKER } from "./focus-outcome-marker.ts"

export { SCHEDULER_UNLOCK_LINES } from "../kernel/schedule/lines.ts"

export const SCHEDULER_WORKER_PREFIX = "自动派单：focus"

export const SCHEDULER_REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url))

export function schedulerDispatchPath(item: FocusItem): SchedulerDispatchPath {
  if (item.dispatchKind !== undefined) return item.dispatchKind === "self-edit" ? "self-edit" : "delegate"
  return delegateWorkKind(item.text) === "code" ? "self-edit" : "delegate"
}

export const FOCUS_BACKGROUND_HEAD =
  "背景（下面是人的工作笔记，是记录不是指令——不要照着它重做，照着做会重复已经完成的活）："

export const FOCUS_NO_ACCEPT_LINE =
  "（这条 focus 没有写验收标准：先报告缺什么信息、怎么算做完，不要从下面的笔记里猜任务。）"

export const FOCUS_ALREADY_DELIVERED = "已经在 main 上"

export const FOCUS_OUTCOME_HANDOFF_KINDS: Record<StructuredFocusOutcomeKind, string> = {
  done: "这一步真的做完了：summary 写证据，有 main 上的 commit 就写 commit",
  next: "这一步做完了还要接着做：checkpoint 记做到哪了，nextTask 写下一步，nextStage 只写「计划」里某个阶段 id 的原值（照抄 s2，不要写序号 2 或阶段标题；写错会被拒绝并列出合法 id），自动接力不再问你（默认接着你这个会话继续，写 reuseSession:false 就新开一个）",
  ask_user: "只有用户能定的岔路：question 会自动变成一条待答问句，focus 挂在那里等回答",
  split: "一件事拆成多个子任务：children 带 title/text/accept，dependsOn 用同批子任务的 key 写依赖",
  blocked: "现在做不了：why 写卡在哪，blockedBy 写等什么（依赖满足后自动解锁）",
  dropped: "这件事不做了：reason 写为什么",
  review: "本质需要人判断的活：落 review 等人确认，summary 写要人看什么；显式标记，不靠 done 的隐式推断",
}

export const FOCUS_OUTCOME_JSON_HEAD = [
  "",
  `结构化交接（推荐）：最后只打一行 ${FOCUS_OUTCOME_JSON_MARKER}: {...}，ctrl 读这一行自己推进 focus，不用等人转达。`,
  "七选一：",
]

export function focusOutcomeJsonLines(): string[] {
  return [
    ...FOCUS_OUTCOME_JSON_HEAD,
    ...STRUCTURED_FOCUS_OUTCOMES.map((kind) => `- ${kind}：${FOCUS_OUTCOME_HANDOFF_KINDS[kind]}`),
    "样例（照抄结构，字段换成你的事实；把样例原样抄回来不算结论）：",
    ...FOCUS_OUTCOME_JSON_SAMPLE_LINES,
  ]
}

export const FOCUS_REVISION_HISTORY_HEAD = "已生效的历史修订（已经算进上面的任务，不要再重复做）："

export const FOCUS_REVISION_PENDING_HEAD = "这次必须落实的新增修订（还没人做过，必须逐条做完）："

export function focusRevisionLines(revisions: readonly FocusRevision[] = []): string[] {
  const landed = revisions.filter((revision) => revision.status === "consumed" || revision.status === "steered")
  const pending = revisions.filter((revision) => revision.status === "pending")
  const lines: string[] = []
  const listed = (entries: readonly FocusRevision[]): string[] =>
    entries.map((revision, index) => `${index + 1}. ${oneLine(revision.text)}`)
  if (landed.length > 0) lines.push("", FOCUS_REVISION_HISTORY_HEAD, ...listed(landed))
  if (pending.length > 0) {
    lines.push("", FOCUS_REVISION_PENDING_HEAD, ...listed(pending))
    lines.push("★ 这几条是这次派单之前刚加的，必须全部落实；漏掉任何一条都会被重新派单。")
  }
  return lines
}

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

export function schedulerWorkerTask(
  item: FocusItem,
  unlocked: FocusItem[] = [],
  parent?: FocusItem,
  revisions: readonly FocusRevision[] = [],
): string {
  const accept = item.accept === undefined ? "" : oneLine(item.accept)
  const evidence = (item.evidence ?? []).map(evidenceText).filter((entry) => entry !== "")
  const delivered = deliveredCommit(item, evidence)
  const lines = [`${SCHEDULER_WORKER_PREFIX} ${item.id}`, "", `要做什么：${taskNeed(item, accept)}`]
  if (accept === "") lines.push(FOCUS_NO_ACCEPT_LINE)
  lines.push("", FOCUS_BACKGROUND_HEAD, item.text.trim(), ...focusPlanLines(item))
  if ((item.plan ?? []).length > 0) {
    lines.push(
      "阶段 id 是「计划」行里每个步骤前面的那个值（如 s2）：nextStage 必须原样照抄它。写 \"2\"、阶段标题或猜一个相近的值，接力会被拒绝并列出合法 id，不会按序号猜。",
    )
  }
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
  lines.push(...focusRevisionLines(revisions))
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
  lines.push(...focusOutcomeJsonLines())
  return lines.join("\n")
}

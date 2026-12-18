import type { ActorFocusState } from "../kernel/focus/actor-state.ts"
import { validateActorTransition } from "../kernel/focus/actor-state.ts"
import { focusCheckText } from "../kernel/focus/checks.ts"
import type { ChecksGateVerdict, FocusToolDeps } from "./tools.ts"
import { errorText } from "./service-helpers.ts"
import type { FocusNoticeKind, TransitionOptions } from "./service-helpers.ts"
import { getActorFocus, updateActorFocusState } from "../memory/focus-actor-ledger.ts"
import type { ActorFocusRecord } from "../memory/focus-actor-ledger.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"

interface TurnSettleDeps {
  db: MemoryDb
  nowIso: () => string
  verifyChecks: FocusToolDeps["verifyChecks"]
  hibernate: (focusId: string) => Promise<void>
  notice: (kind: FocusNoticeKind, focusId: string, text: string, questionId?: string) => void
  sendNudge: (focusId: string, text: string) => Promise<void>
  createQuestion: (focusId: string, input: { question: string; options?: string[] }) => Promise<{ questionId: string }>
  warn: (line: string) => void
  onStateChanged?: () => void
}

export interface TurnSettler {
  afterTurnEnd(input: { focusId: string; reply: string }): Promise<void>
  reset(focusId: string): void
}

interface SettleState {
  nudges: Map<string, number>
}

function firstLine(text: string): string | undefined {
  const line = text.split("\n").map((part) => part.trim()).find((part) => part !== "")
  if (line === undefined) return undefined
  return line.slice(0, 160)
}

function failedLines(verdict: ChecksGateVerdict): string[] {
  return verdict.outcomes
    .filter((outcome) => !outcome.met)
    .map((outcome) => `${focusCheckText(outcome.check)} → ${outcome.detail}`)
}

function transition(
  db: MemoryDb,
  focusId: string,
  to: ActorFocusState,
  options: TransitionOptions,
  nowIso: () => string,
  onStateChanged?: () => void,
): { ok: true; focus: ActorFocusRecord } | { ok: false; error: string } {
  const record = getActorFocus(db, focusId)
  if (record === undefined) return { ok: false, error: `focus ${focusId} not found` }
  const verdict = validateActorTransition({
    from: record.actorState,
    to,
    actor: options.actor,
    ...(options.checksPassed === undefined ? {} : { checksPassed: options.checksPassed }),
    ...(options.questionId === undefined ? {} : { questionId: options.questionId }),
    ...(options.reason === undefined || options.reason === null ? {} : { reason: options.reason }),
  })
  if (!verdict.ok) return { ok: false, error: verdict.message }
  const updated = updateActorFocusState(db, focusId, to, {
    now: nowIso(),
    ...(options.evidence === undefined ? {} : { evidence: options.evidence }),
    ...(options.reason === undefined ? {} : { reason: options.reason }),
    ...(options.why === undefined ? {} : { why: options.why }),
    ...(options.stageSummary === undefined ? {} : { stageSummary: options.stageSummary }),
    ...(options.deliverable === undefined ? {} : { deliverable: options.deliverable }),
    blockedBy: options.blockedBy ?? null,
  })
  if (updated === undefined) return { ok: false, error: `focus ${focusId} disappeared` }
  onStateChanged?.()
  return { ok: true, focus: updated }
}

async function settleDone(
  deps: TurnSettleDeps,
  state: SettleState,
  record: ActorFocusRecord,
  verdict: ChecksGateVerdict,
  reply: string,
): Promise<void> {
  const evidence = [...new Set([...record.evidence, ...verdict.evidence])]
  const summary = firstLine(reply) ?? `检查全部通过（${record.checks.length} 条）`
  const deliverable = reply.trim() === "" ? summary : reply.trim()
  await deps.hibernate(record.id)
  const done = transition(
    deps.db,
    record.id,
    "done",
    { actor: "system", checksPassed: true, evidence, stageSummary: summary, deliverable, blockedBy: null, reason: null, why: null },
    deps.nowIso,
    deps.onStateChanged,
  )
  if (!done.ok) {
    deps.warn(`focus ${record.id} auto settle done failed: ${done.error}`)
    return
  }
  state.nudges.delete(record.id)
  deps.notice("done", record.id, `focus ${record.id} done: ${summary}`)
}

async function settleFailedChecks(
  deps: TurnSettleDeps,
  state: SettleState,
  record: ActorFocusRecord,
  verdict: ChecksGateVerdict,
): Promise<void> {
  const attempts = state.nudges.get(record.id) ?? 0
  const failure = verdict.failureSummary ?? "验收未通过"
  const lines = failedLines(verdict)
  if (attempts < 2) {
    state.nudges.set(record.id, attempts + 1)
    const text = [
      `自动验收未通过（第 ${attempts + 1}/2 次催促）：${failure}`,
      ...lines,
      "请修复失败检查项后调用 focus_submit_completion；如果需要人类拍板或补充凭证，请调用 focus_ask_user。",
    ].join("\n")
    await deps.sendNudge(record.id, text)
    return
  }
  const question = `自动验收已连续失败 2 次，需要你确认下一步：${failure}`
  const created = await deps.createQuestion(record.id, {
    question,
    options: ["继续修复", "人工确认完成", "放弃任务"],
  })
  await deps.hibernate(record.id)
  const parked = transition(
    deps.db,
    record.id,
    "waiting_human",
    {
      actor: "system",
      questionId: created.questionId,
      reason: failure,
      why: question,
      stageSummary: `自动验收失败：${failure}`,
      blockedBy: [{ kind: "user", id: created.questionId, note: question }],
    },
    deps.nowIso,
    deps.onStateChanged,
  )
  if (!parked.ok) {
    deps.warn(`focus ${record.id} auto settle waiting failed: ${parked.error}`)
    return
  }
  state.nudges.delete(record.id)
  deps.notice("waiting_human", record.id, `focus ${record.id} waiting_human: ${question}`, created.questionId)
}

async function settleNeedsReview(
  deps: TurnSettleDeps,
  state: SettleState,
  record: ActorFocusRecord,
  reply: string,
): Promise<void> {
  const question = "已完成本轮处理，请确认是否收尾或告知下一步"
  const created = await deps.createQuestion(record.id, { question, options: ["确认完成", "继续补充"] })
  const summary = firstLine(reply) ?? question
  const deliverable = reply.trim() === "" ? summary : reply.trim()
  await deps.hibernate(record.id)
  const parked = transition(
    deps.db,
    record.id,
    "waiting_human",
    {
      actor: "system",
      questionId: created.questionId,
      reason: question,
      why: question,
      stageSummary: summary,
      deliverable,
      blockedBy: [{ kind: "user", id: created.questionId, note: question }],
    },
    deps.nowIso,
    deps.onStateChanged,
  )
  if (!parked.ok) {
    deps.warn(`focus ${record.id} review waiting failed: ${parked.error}`)
    return
  }
  state.nudges.delete(record.id)
  deps.notice("review", record.id, `focus ${record.id} ${question}：${summary}`, created.questionId)
}

async function settleChecks(
  deps: TurnSettleDeps,
  state: SettleState,
  record: ActorFocusRecord,
  reply: string,
): Promise<void> {
  let verdict: ChecksGateVerdict
  try {
    verdict = await deps.verifyChecks(record.checks, { cwd: record.cwd, deployRequired: record.deployRequired })
  } catch (error) {
    verdict = { passed: false, outcomes: [], evidence: [], failureSummary: `验收执行失败：${errorText(error)}` }
  }
  const fresh = getActorFocus(deps.db, record.id)
  if (fresh === undefined || fresh.actorState !== "active") return
  if (verdict.passed === true) {
    await settleDone(deps, state, fresh, verdict, reply)
    return
  }
  await settleFailedChecks(deps, state, fresh, verdict)
}

export function createTurnSettler(deps: TurnSettleDeps): TurnSettler {
  const state: SettleState = { nudges: new Map<string, number>() }
  return {
    async afterTurnEnd(input) {
      const record = getActorFocus(deps.db, input.focusId)
      if (record === undefined || record.actorState !== "active") return
      if (record.checks.length > 0) {
        await settleChecks(deps, state, record, input.reply)
        return
      }
      const reply = input.reply.trim()
      if (reply === "") return
      await settleNeedsReview(deps, state, record, reply)
    },
    reset(focusId) {
      state.nudges.delete(focusId)
    },
  }
}

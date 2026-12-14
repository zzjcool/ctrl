import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { isSettledActorFocusState, validateActorTransition } from "../kernel/focus/actor-state.ts"
import type { ActorFocusState, ActorTransitionActor } from "../kernel/focus/actor-state.ts"
import { focusChecksRefusal, normalizeFocusChecks } from "../kernel/focus/checks.ts"
import type { FocusCheck } from "../kernel/focus/checks.ts"
import {
  answerQuestion as answerQuestionRow,
  closeQuestionsForFocus,
  createQuestion as createQuestionRow,
  getQuestion,
} from "../memory/questions.ts"
import {
  appendFocusMessage,
  createActorFocus,
  getActorFocus,
  isActorFocus,
  listActorFocuses,
  listFocusMessages,
  updateActorFocusProgress,
  updateActorFocusState,
  updateActorFocusStatus,
} from "../memory/focus-actor-ledger.ts"
import type { ActorFocusRecord, FocusMessageRecord } from "../memory/focus-actor-ledger.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import { emptyFocusActorUsage, isFocusMessageMode } from "../ports/focus-actor.ts"
import type {
  FocusActorEvent,
  FocusActorHandle,
  FocusActorImage,
  FocusActorLimits,
  FocusActorMessage,
  FocusActorRuntime,
  FocusActorSpec,
  FocusActorStatus,
  FocusActorUsage,
  FocusMessageMode,
  FocusMessageSender,
  FocusSendAck,
} from "../ports/focus-actor.ts"
import type { FocusGuardrails } from "./guardrails.ts"
import { createFocusAgentTools } from "./tools.ts"
import type { ChecksGateVerdict, FocusToolDeps, SubagentDispatchReply, SubagentDispatchRequest, SubagentStatusView } from "./tools.ts"

export const FOCUS_ACTOR_SESSION_DIR = "focus"

export const MAIN_FOCUS_NOTICE_KINDS = [
  "opened",
  "human_message",
  "waiting_human",
  "done",
  "dropped",
  "reopened",
  "answered",
  "budget_exceeded",
] as const

export type FocusNoticeKind = (typeof MAIN_FOCUS_NOTICE_KINDS)[number]

export interface FocusNotice {
  focusId: string
  kind: FocusNoticeKind
  text: string
  at: string
}

export interface FocusActorServiceDeps {
  db: MemoryDb
  agentHome: string
  defaultWorkspace: string
  runtime: FocusActorRuntime
  guardrails: FocusGuardrails
  verifyChecks: FocusToolDeps["verifyChecks"]
  dispatchSubagent: (input: SubagentDispatchRequest) => Promise<SubagentDispatchReply>
  readSubagents: (jobId?: string) => SubagentStatusView[]
  stopSubagent: (jobId: string, reason?: string) => Promise<{ ok: boolean; detail: string }>
  createQuestion?: (input: { focusId: string; question: string; options?: string[] }) => Promise<{ questionId: string }> | { questionId: string }
  answerQuestion?: (questionId: string, answer: string) => Promise<boolean> | boolean
  voidQuestionsForFocus?: (focusId: string, reason: string) => void | Promise<void>
  onNotice?: (notice: FocusNotice) => void
  onEvent?: (event: FocusActorEvent) => void
  now?: () => Date
}

export interface FocusOpenInput {
  title: string
  goal: string
  repo?: string
  cwd?: string
  checks?: readonly FocusCheck[]
  deployRequired?: boolean
  tokenBudget?: number
  maxSteps?: number
}

export interface FocusSendInput {
  focusId: string
  sender: FocusMessageSender
  text: string
  mode?: FocusMessageMode
  images?: FocusActorImage[]
}

export interface FocusActorView extends ActorFocusRecord {
  activeSubagents: string[]
  usage: FocusActorUsage
  limits: FocusActorLimits
  messages: FocusMessageRecord[]
}

export type FocusActionResult =
  | { ok: true; focus: ActorFocusRecord; ack?: FocusSendAck; message?: FocusMessageRecord }
  | { ok: false; error: string }

export interface FocusActorService {
  openFocus(input: FocusOpenInput): Promise<ActorFocusRecord>
  sendMessage(input: FocusSendInput): Promise<FocusActionResult>
  inspectFocus(): FocusActorView[]
  inspectFocus(focusId: string): FocusActorView | undefined
  dropFocus(focusId: string, reason: string, actor?: ActorTransitionActor): Promise<FocusActionResult>
  completeFocusByHuman(focusId: string, summary?: string): Promise<FocusActionResult>
  reopenFocus(focusId: string, note?: string): Promise<FocusActionResult>
  answerQuestionAndWake(focusId: string, questionId: string, answer: string): Promise<FocusActionResult>
  reattachActive(): Promise<string[]>
  close(): Promise<void>
  createToolsForFocus(focusId: string): ReturnType<typeof createFocusAgentTools>
}

interface ActorBinding {
  handle: FocusActorHandle
  usage: FocusActorUsage
  unsubscribe: () => void
}

interface TransitionOptions {
  actor: ActorTransitionActor
  checksPassed?: boolean
  questionId?: string
  reason?: string | null
  why?: string | null
  stageSummary?: string | null
  evidence?: readonly string[]
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function optionalText(value: unknown): string | undefined {
  const text = trimmed(value)
  return text === "" ? undefined : text
}

function positiveInteger(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${field} must be a positive integer`)
  }
  return value
}

function isSender(value: unknown): value is FocusMessageSender {
  return value === "main" || value === "human" || value === "system" || value === "subagent"
}

function fail(error: string): { ok: false; error: string } {
  return { ok: false, error }
}

function buildSpec(record: ActorFocusRecord): FocusActorSpec {
  const limits: FocusActorLimits = {}
  if (record.tokenBudget !== undefined) limits.maxTokens = record.tokenBudget
  if (record.maxSteps !== undefined) limits.maxSteps = record.maxSteps
  return {
    focusId: record.id,
    title: record.title,
    goal: record.goal,
    ...(record.repo === undefined ? {} : { repo: record.repo }),
    cwd: record.cwd,
    sessionDir: record.sessionDir,
    ...(Object.keys(limits).length === 0 ? {} : { limits }),
    deployRequired: record.deployRequired,
  }
}

function validationError(input: FocusOpenInput): string | undefined {
  if (trimmed(input.title) === "") return "title must be a non-empty string"
  if (trimmed(input.goal) === "") return "goal must be a non-empty string"
  return focusChecksRefusal(input.checks)
}

class FocusActorServiceImpl implements FocusActorService {
  private readonly bindings = new Map<string, ActorBinding>()
  private readonly turnText = new Map<string, string>()
  private readonly deps: FocusActorServiceDeps

  constructor(deps: FocusActorServiceDeps) {
    this.deps = deps
  }

  private nowIso(): string {
    return (this.deps.now?.() ?? new Date()).toISOString()
  }

  private notice(kind: FocusNoticeKind, focusId: string, text: string): void {
    this.deps.onNotice?.({ focusId, kind, text, at: this.nowIso() })
  }

  private syncBindingStatus(focusId: string, handle: FocusActorHandle): void {
    const record = getActorFocus(this.deps.db, focusId)
    const status = handle.status()
    if (record !== undefined && record.actorStatus !== status) {
      updateActorFocusStatus(this.deps.db, focusId, status)
    }
  }

  private handleActorEvent(focusId: string, event: FocusActorEvent, binding: ActorBinding): void {
    if (this.bindings.get(focusId) !== binding) return
    binding.usage = binding.handle.usage()
    this.syncBindingStatus(focusId, binding.handle)
    this.captureEventProgress(focusId, event)
    this.deps.onEvent?.(event)
  }

  private captureEventProgress(focusId: string, event: FocusActorEvent): void {
    if (event.kind === "text") {
      const delta = typeof event.data.delta === "string" ? event.data.delta : typeof event.data.text === "string" ? event.data.text : ""
      if (delta !== "") this.turnText.set(focusId, `${this.turnText.get(focusId) ?? ""}${delta}`)
      return
    }
    if (event.kind === "turn_end") {
      const reply = (this.turnText.get(focusId) ?? "").trim()
      this.turnText.delete(focusId)
      if (reply === "") return
      appendFocusMessage(this.deps.db, { focusId, sender: "system", mode: "normal", text: reply, now: this.nowIso() })
      const line = reply.split("\n").map((part) => part.trim()).find((part) => part !== "") ?? ""
      if (line !== "") updateActorFocusProgress(this.deps.db, focusId, { stageSummary: line.slice(0, 160), now: this.nowIso() })
      return
    }
    if (event.kind === "error") {
      this.turnText.delete(focusId)
      const detail = typeof event.data.message === "string" ? event.data.message : "focus actor error"
      process.stderr.write(`ctrl: focus actor ${focusId} error: ${detail}\n`)
      appendFocusMessage(this.deps.db, { focusId, sender: "system", mode: "normal", text: `执行出错：${detail}`, now: this.nowIso() })
      updateActorFocusProgress(this.deps.db, focusId, { stageSummary: `出错：${detail.slice(0, 140)}`, now: this.nowIso() })
    }
  }

  private bindHandle(focusId: string, handle: FocusActorHandle): void {
    const previous = this.bindings.get(focusId)
    if (previous !== undefined) previous.unsubscribe()
    const binding: ActorBinding = { handle, usage: handle.usage(), unsubscribe: () => undefined }
    binding.unsubscribe = handle.onEvent((event) => this.handleActorEvent(focusId, event, binding))
    this.bindings.set(focusId, binding)
    this.syncBindingStatus(focusId, handle)
  }

  private focusUsage(focusId: string): FocusActorUsage {
    const binding = this.bindings.get(focusId)
    if (binding === undefined) return emptyFocusActorUsage()
    binding.usage = binding.handle.usage()
    return binding.usage
  }

  private limitsOf(record: ActorFocusRecord): FocusActorLimits {
    return {
      ...(record.tokenBudget === undefined ? {} : { maxTokens: record.tokenBudget }),
      ...(record.maxSteps === undefined ? {} : { maxSteps: record.maxSteps }),
    }
  }

  private buildView(record: ActorFocusRecord): FocusActorView {
    const binding = this.bindings.get(record.id)
    const actorStatus: FocusActorStatus = binding === undefined ? record.actorStatus : binding.handle.status()
    return {
      ...record,
      actorStatus,
      activeSubagents: this.deps.guardrails.scopes.activeJobIds(record.id),
      usage: this.focusUsage(record.id),
      limits: this.limitsOf(record),
      messages: listFocusMessages(this.deps.db, record.id, 20),
    }
  }

  private emitProgress(focusId: string, input: { stage?: string; summary: string }): void {
    const stageSummary = input.stage === undefined ? input.summary : `[${input.stage}] ${input.summary}`
    updateActorFocusProgress(this.deps.db, focusId, { stageSummary, now: this.nowIso() })
  }

  private async ensureHandle(record: ActorFocusRecord): Promise<FocusActorHandle> {
    const existing = this.bindings.get(record.id)
    if (existing !== undefined && existing.handle.status() !== "dead") return existing.handle
    let attached: FocusActorHandle | undefined
    try {
      attached = await this.deps.runtime.attach(record.id)
    } catch {
      attached = undefined
    }
    if (attached !== undefined && attached.status() !== "dead") {
      this.bindHandle(record.id, attached)
      return attached
    }
    const opened = await this.deps.runtime.open(buildSpec(record))
    this.bindHandle(record.id, opened)
    return opened
  }

  private async resolveHandleQuietly(record: ActorFocusRecord): Promise<FocusActorHandle | undefined> {
    const existing = this.bindings.get(record.id)
    if (existing !== undefined) return existing.handle
    try {
      const attached = await this.deps.runtime.attach(record.id)
      if (attached !== undefined) this.bindHandle(record.id, attached)
      return attached
    } catch {
      return undefined
    }
  }

  private async hibernating(record: ActorFocusRecord): Promise<void> {
    const handle = await this.resolveHandleQuietly(record)
    if (handle === undefined) {
      updateActorFocusStatus(this.deps.db, record.id, "hibernated")
      return
    }
    try {
      await handle.hibernate()
    } catch {

    }
    this.syncBindingStatus(record.id, handle)
  }

  private async hibernateBinding(focusId: string): Promise<void> {
    const record = getActorFocus(this.deps.db, focusId)
    if (record !== undefined) await this.hibernating(record)
  }

  private async stopOwnedSubagents(focusId: string, reason: string): Promise<void> {
    for (const jobId of this.deps.guardrails.scopes.activeJobIds(focusId)) {
      try {
        await this.deps.stopSubagent(jobId, reason)
      } catch {

      }
      this.deps.guardrails.scopes.release(focusId, jobId)
    }
  }

  private async voidQuestions(focusId: string, reason: string): Promise<void> {
    if (this.deps.voidQuestionsForFocus !== undefined) {
      await Promise.resolve(this.deps.voidQuestionsForFocus(focusId, reason))
      return
    }
    closeQuestionsForFocus(this.deps.db, focusId, reason)
  }

  private applyTransition(
    record: ActorFocusRecord,
    to: ActorFocusState,
    options: TransitionOptions,
  ): { ok: true; focus: ActorFocusRecord } | { ok: false; error: string } {
    const verdict = validateActorTransition({
      from: record.actorState,
      to,
      actor: options.actor,
      ...(options.checksPassed === undefined ? {} : { checksPassed: options.checksPassed }),
      ...(options.questionId === undefined ? {} : { questionId: options.questionId }),
      ...(options.reason === undefined || options.reason === null ? {} : { reason: options.reason }),
    })
    if (!verdict.ok) return { ok: false, error: verdict.message }
    const updated = updateActorFocusState(this.deps.db, record.id, to, {
      now: this.nowIso(),
      ...(options.evidence === undefined ? {} : { evidence: options.evidence }),
      ...(options.reason === undefined ? {} : { reason: options.reason }),
      ...(options.why === undefined ? {} : { why: options.why }),
      ...(options.stageSummary === undefined ? {} : { stageSummary: options.stageSummary }),
    })
    if (updated === undefined) return { ok: false, error: `focus ${record.id} disappeared` }
    return { ok: true, focus: updated }
  }

  private validateSend(input: FocusSendInput): { ok: true; focusId: string; text: string; mode: FocusMessageMode } | { ok: false; error: string } {
    const focusId = trimmed(input.focusId)
    if (focusId === "") return fail("focusId is required")
    const text = trimmed(input.text)
    if (text === "") return fail("text must be a non-empty string")
    if (!isSender(input.sender)) return fail("sender must be main, human, system or subagent")
    const mode: FocusMessageMode = input.mode ?? "normal"
    if (!isFocusMessageMode(mode)) return fail("mode must be one of normal, steer, follow_up, redirect")
    return { ok: true, focusId, text, mode }
  }

  private async deliverMessage(input: FocusSendInput, emitHumanNotice: boolean): Promise<FocusActionResult> {
    const parsed = this.validateSend(input)
    if (!parsed.ok) return parsed
    const { focusId, text, mode } = parsed
    const record = getActorFocus(this.deps.db, focusId)
    if (record === undefined) return fail(`focus ${focusId} not found`)
    if (isSettledActorFocusState(record.actorState)) {
      return fail(`focus ${focusId} is ${record.actorState}; reopen it before sending messages`)
    }
    if (mode === "redirect") {
      await this.stopOwnedSubagents(focusId, "redirected by newer instruction")
      await this.voidQuestions(focusId, "redirected by newer instruction")
    }
    let current = record
    if (current.actorState === "waiting_human") {
      const verdict = validateActorTransition({
        from: "waiting_human",
        to: "active",
        actor: input.sender === "human" ? "human" : "system",
      })
      if (!verdict.ok) return fail(verdict.message)
      const updated = updateActorFocusState(this.deps.db, focusId, "active", { now: this.nowIso() })
      if (updated === undefined) return fail(`focus ${focusId} disappeared`)
      current = updated
    }
    const stored = appendFocusMessage(this.deps.db, {
      focusId,
      sender: input.sender,
      mode,
      text,
      now: this.nowIso(),
      ...(input.images === undefined ? {} : { meta: { images: input.images } }),
    })
    let handle: FocusActorHandle
    try {
      handle = await this.ensureHandle(current)
    } catch (error) {
      return fail(`focus actor unavailable: ${errorText(error)}`)
    }
    const runtimeMessage: FocusActorMessage = {
      id: stored.id,
      sender: input.sender,
      text,
      mode,
      ...(input.images === undefined ? {} : { images: input.images }),
      at: stored.createdAt,
    }
    let ack: FocusSendAck
    try {
      ack = await handle.send(runtimeMessage)
    } catch (error) {
      return fail(`focus actor send failed: ${errorText(error)}`)
    }
    if (!ack.ok) {
      const detail = ack.error === undefined ? ack.reason : `${ack.reason}: ${ack.error}`
      return fail(`focus actor rejected message (${detail})`)
    }
    this.syncBindingStatus(focusId, handle)
    if (emitHumanNotice && input.sender === "human") {
      this.notice("human_message", focusId, `focus ${focusId} 收到人类插话：${text}`)
    }
    return { ok: true, focus: getActorFocus(this.deps.db, focusId) ?? current, ack, message: stored }
  }

  private async settleAnswer(questionId: string, answer: string): Promise<string | undefined> {
    const existing = getQuestion(this.deps.db, questionId)
    if (existing !== undefined) {
      if (existing.status !== "open") return `question ${questionId} is ${existing.status}`
      if (this.deps.answerQuestion !== undefined) {
        const answered = await Promise.resolve(this.deps.answerQuestion(questionId, answer))
        return answered === false ? `question ${questionId} could not be answered` : undefined
      }
      const answered = answerQuestionRow(this.deps.db, { id: questionId, answer })
      return answered === undefined ? `question ${questionId} could not be answered` : undefined
    }
    if (this.deps.answerQuestion !== undefined) {
      const answered = await Promise.resolve(this.deps.answerQuestion(questionId, answer))
      return answered === false ? `question ${questionId} could not be answered` : undefined
    }
    return undefined
  }

  async openFocus(input: FocusOpenInput): Promise<ActorFocusRecord> {
    const problem = validationError(input)
    if (problem !== undefined) throw new Error(problem)
    const checks = normalizeFocusChecks(input.checks ?? []) ?? []
    const title = trimmed(input.title)
    const goal = trimmed(input.goal)
    const repo = optionalText(input.repo)
    const cwd = optionalText(input.cwd) ?? this.deps.defaultWorkspace
    const tokenBudget = positiveInteger(input.tokenBudget, "tokenBudget")
    const maxSteps = positiveInteger(input.maxSteps, "maxSteps")
    const id = `foc-${randomUUID()}`
    const now = this.nowIso()
    const record = createActorFocus(this.deps.db, {
      id,
      title,
      goal,
      ...(repo === undefined ? {} : { repo }),
      cwd,
      sessionDir: join(this.deps.agentHome, FOCUS_ACTOR_SESSION_DIR, id, "pi"),
      checks,
      deployRequired: input.deployRequired === true,
      ...(tokenBudget === undefined ? {} : { tokenBudget }),
      ...(maxSteps === undefined ? {} : { maxSteps }),
      now,
    })
    const initial: FocusActorMessage = { id: randomUUID(), sender: "main", text: goal, mode: "normal", at: now }
    appendFocusMessage(this.deps.db, { id: initial.id, focusId: id, sender: "main", mode: "normal", text: goal, now })
    const handle = await this.deps.runtime.open(buildSpec(record))
    this.bindHandle(id, handle)
    const ack = await handle.send(initial)
    if (!ack.ok) {
      this.syncBindingStatus(id, handle)
      throw new Error(`focus actor rejected initial task: ${ack.reason}`)
    }
    this.syncBindingStatus(id, handle)
    this.notice("opened", id, `opened focus ${id}: ${title}`)
    return getActorFocus(this.deps.db, id) ?? record
  }

  inspectFocus(): FocusActorView[]
  inspectFocus(focusId: string): FocusActorView | undefined
  inspectFocus(focusId?: string): FocusActorView | FocusActorView[] | undefined {
    if (focusId === undefined) return listActorFocuses(this.deps.db).map((record) => this.buildView(record))
    const record = getActorFocus(this.deps.db, focusId)
    return record === undefined ? undefined : this.buildView(record)
  }

  async sendMessage(input: FocusSendInput): Promise<FocusActionResult> {
    return await this.deliverMessage(input, true)
  }

  async dropFocus(
    focusId: string,
    reason: string,
    actor: ActorTransitionActor = "human",
  ): Promise<FocusActionResult> {
    const id = trimmed(focusId)
    const why = trimmed(reason)
    if (id === "") return fail("focusId is required")
    if (why === "") return fail("reason must be a non-empty string")
    const record = getActorFocus(this.deps.db, id)
    if (record === undefined) return fail(`focus ${id} not found`)
    const transition = this.applyTransition(record, "dropped", { actor, reason: why, why })
    if (!transition.ok) return transition
    await this.stopOwnedSubagents(id, why)
    const handle = await this.resolveHandleQuietly(record)
    if (handle !== undefined) {
      try {
        await handle.abort(why)
      } catch {

      }
    }
    await this.hibernating(record)
    const updated = getActorFocus(this.deps.db, id) ?? transition.focus
    this.notice("dropped", id, `focus ${id} dropped: ${why}`)
    return { ok: true, focus: updated }
  }

  async completeFocusByHuman(focusId: string, summary?: string): Promise<FocusActionResult> {
    const id = trimmed(focusId)
    if (id === "") return fail("focusId is required")
    const record = getActorFocus(this.deps.db, id)
    if (record === undefined) return fail(`focus ${id} not found`)
    const note = optionalText(summary)
    const evidence = note === undefined ? record.evidence : [...record.evidence, note]
    const transition = this.applyTransition(record, "done", {
      actor: "human",
      evidence,
      ...(note === undefined ? {} : { stageSummary: note }),
    })
    if (!transition.ok) return transition
    await this.hibernating(record)
    const updated = getActorFocus(this.deps.db, id) ?? transition.focus
    this.notice("done", id, `focus ${id} confirmed done by human${note === undefined ? "" : `: ${note}`}`)
    return { ok: true, focus: updated }
  }

  async reopenFocus(focusId: string, note?: string): Promise<FocusActionResult> {
    const id = trimmed(focusId)
    if (id === "") return fail("focusId is required")
    const record = getActorFocus(this.deps.db, id)
    if (record === undefined) return fail(`focus ${id} not found`)
    const transition = this.applyTransition(record, "active", { actor: "human", reason: null, why: null })
    if (!transition.ok) return transition
    this.notice("reopened", id, `focus ${id} reopened`)
    const text = optionalText(note)
    if (text === undefined) return { ok: true, focus: transition.focus }
    const delivered = await this.deliverMessage({ focusId: id, sender: "human", text, mode: "normal" }, true)
    if (!delivered.ok) return fail(`focus ${id} reopened but note failed: ${delivered.error}`)
    return delivered
  }

  async answerQuestionAndWake(focusId: string, questionId: string, answer: string): Promise<FocusActionResult> {
    const id = trimmed(focusId)
    const qid = trimmed(questionId)
    const text = trimmed(answer)
    if (id === "") return fail("focusId is required")
    if (qid === "") return fail("questionId is required")
    if (text === "") return fail("answer must be a non-empty string")
    const record = getActorFocus(this.deps.db, id)
    if (record === undefined) return fail(`focus ${id} not found`)
    if (!isActorFocus(this.deps.db, id)) return fail(`focus ${id} is not a focus actor`)
    if (isSettledActorFocusState(record.actorState)) {
      return fail(`focus ${id} is ${record.actorState}; reopen it before answering`)
    }
    const settled = await this.settleAnswer(qid, text)
    if (settled !== undefined) return fail(settled)
    if (record.actorState === "waiting_human") {
      const transition = this.applyTransition(record, "active", { actor: "human", questionId: qid, reason: null })
      if (!transition.ok) return transition
    }
    const delivered = await this.deliverMessage(
      { focusId: id, sender: "human", text: `Question ${qid} answered: ${text}`, mode: "normal" },
      false,
    )
    if (!delivered.ok) return delivered
    this.notice("answered", id, `focus ${id} question ${qid} answered`)
    return delivered
  }

  async close(): Promise<void> {
    for (const binding of this.bindings.values()) binding.unsubscribe()
    this.bindings.clear()
    await this.deps.runtime.close()
  }

  async reattachActive(): Promise<string[]> {
    const reattached: string[] = []
    for (const record of listActorFocuses(this.deps.db)) {
      if (record.actorState !== "active") continue
      try {
        let handle: FocusActorHandle | undefined
        try {
          handle = await this.deps.runtime.attach(record.id)
        } catch {
          handle = undefined
        }
        if (handle === undefined || handle.status() === "dead") {
          handle = await this.deps.runtime.open(buildSpec(record))
        }
        this.bindHandle(record.id, handle)
        this.syncBindingStatus(record.id, handle)
        reattached.push(record.id)
      } catch {
        updateActorFocusStatus(this.deps.db, record.id, "dead")
      }
    }
    return reattached
  }

  private async resolveCreateQuestion(
    focusId: string,
    input: { question: string; options?: string[] },
  ): Promise<{ questionId: string }> {
    if (this.deps.createQuestion !== undefined) {
      return await Promise.resolve(
        this.deps.createQuestion({
          focusId,
          question: input.question,
          ...(input.options === undefined ? {} : { options: input.options }),
        }),
      )
    }
    const created = createQuestionRow(this.deps.db, {
      text: input.question,
      focusId,
      ...(input.options === undefined ? {} : { options: input.options }),
    })
    return { questionId: created.id }
  }

  private toolAskUser(focusId: string): FocusToolDeps["onAskUser"] {
    return async (input) => {
      const record = getActorFocus(this.deps.db, focusId)
      if (record === undefined) throw new Error(`focus ${focusId} not found`)
      const reply = await this.resolveCreateQuestion(focusId, input)
      const transition = this.applyTransition(record, "waiting_human", {
        actor: "focus_agent",
        questionId: reply.questionId,
        why: input.question,
        stageSummary: input.question,
      })
      if (!transition.ok) throw new Error(transition.error)
      await this.hibernateBinding(focusId)
      this.notice("waiting_human", focusId, `focus ${focusId} waiting_human: ${input.question}`)
      return reply
    }
  }

  private toolVerifiedDone(focusId: string): FocusToolDeps["onVerifiedDone"] {
    return async (input) => {
      const record = getActorFocus(this.deps.db, focusId)
      if (record === undefined) throw new Error(`focus ${focusId} not found`)
      const evidence = [...new Set([...record.evidence, ...input.evidence])]
      const transition = this.applyTransition(record, "done", {
        actor: "system",
        checksPassed: true,
        evidence,
        stageSummary: input.summary,
      })
      if (!transition.ok) throw new Error(transition.error)
      await this.hibernateBinding(focusId)
      this.notice("done", focusId, `focus ${focusId} done: ${input.summary}`)
    }
  }

  private toolNeedsHumanReview(focusId: string): FocusToolDeps["onNeedsHumanReview"] {
    return async (input) => {
      const record = getActorFocus(this.deps.db, focusId)
      if (record === undefined) throw new Error(`focus ${focusId} not found`)
      const transition = this.applyTransition(record, "waiting_human", {
        actor: "system",
        reason: input.reason,
        why: input.reason,
        stageSummary: input.summary,
      })
      if (!transition.ok) throw new Error(transition.error)
      await this.hibernateBinding(focusId)
      this.notice("waiting_human", focusId, `focus ${focusId} waiting_human: ${input.reason}`)
    }
  }

  private recordCompletionFailure(
    focusId: string,
    input: { summary: string; failure: string; lines: string[] },
  ): void {
    appendFocusMessage(this.deps.db, {
      focusId,
      sender: "system",
      mode: "normal",
      text: `验收失败（${input.summary}）：${input.lines.join("\n")}`,
      now: this.nowIso(),
    })
  }

  private toolBudgetExceeded(focusId: string): FocusToolDeps["onBudgetExceeded"] {
    return async (verdict) => {
      const record = getActorFocus(this.deps.db, focusId)
      if (record === undefined) throw new Error(`focus ${focusId} not found`)
      const reason = verdict.reason ?? `budget exceeded (${verdict.scope ?? "unknown"})`
      const transition = this.applyTransition(record, "waiting_human", {
        actor: "system",
        reason,
        why: reason,
        stageSummary: reason,
      })
      if (!transition.ok) throw new Error(transition.error)
      await this.hibernateBinding(focusId)
      this.notice("budget_exceeded", focusId, `focus ${focusId} budget exceeded: ${reason}`)
    }
  }

  private toolUsage(focusId: string): { tokens: number; steps: number; globalTokens: number } {
    const usage = this.focusUsage(focusId)
    let globalTokens = 0
    try {
      globalTokens = this.deps.guardrails.todayBillableTokens(this.deps.db)
    } catch {
      globalTokens = 0
    }
    return { tokens: usage.promptTokens + usage.completionTokens, steps: usage.steps, globalTokens }
  }

  private focusToolDeps(record: ActorFocusRecord): FocusToolDeps {
    return {
      focusId: record.id,
      cwd: record.cwd,
      ...(record.repo === undefined ? {} : { repo: record.repo }),
      checks: record.checks,
      deployRequired: record.deployRequired,
      guardrails: this.deps.guardrails,
      usage: () => this.toolUsage(record.id),
      limits: this.limitsOf(record),
      dispatchSubagent: async (input) => await this.deps.dispatchSubagent({ ...input, focusId: record.id }),
      readSubagent: (jobId) => this.deps.readSubagents(jobId),
      stopSubagent: async (jobId, reason) => await this.deps.stopSubagent(jobId, reason),
      verifyChecks: async (checks, opts): Promise<ChecksGateVerdict> => await this.deps.verifyChecks(checks, opts),
      onProgress: (input) => this.emitProgress(record.id, input),
      onAskUser: this.toolAskUser(record.id),
      onVerifiedDone: this.toolVerifiedDone(record.id),
      onNeedsHumanReview: this.toolNeedsHumanReview(record.id),
      onBudgetExceeded: this.toolBudgetExceeded(record.id),
      onCompletionFailed: (input) => this.recordCompletionFailure(record.id, input),
    }
  }

  createToolsForFocus(focusId: string): ReturnType<typeof createFocusAgentTools> {
    const record = getActorFocus(this.deps.db, focusId)
    if (record === undefined) throw new Error(`focus ${focusId} not found`)
    return createFocusAgentTools(this.focusToolDeps(record))
  }
}

export function createFocusActorService(deps: FocusActorServiceDeps): FocusActorService {
  return new FocusActorServiceImpl(deps)
}

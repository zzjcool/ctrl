import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { isSettledActorFocusState, validateActorTransition } from "../kernel/focus/actor-state.ts"
import type { ActorFocusState, ActorTransitionActor } from "../kernel/focus/actor-state.ts"
import { normalizeFocusChecks } from "../kernel/focus/checks.ts"
import {
  answerQuestion as answerQuestionRow,
  closeQuestionsForFocus,
  getQuestion,
} from "../memory/questions.ts"
import {
  appendFocusMessage,
  createActorFocus,
  getActorFocus,
  isActorFocus,
  listActorFocuses,
  listFocusMessages,
  listInspectableFocuses,
  updateActorFocusProgress,
  updateActorFocusState,
  updateActorFocusStatus,
} from "../memory/focus-actor-ledger.ts"
import type { ActorFocusRecord, FocusMessageRecord } from "../memory/focus-actor-ledger.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import { recordUsage } from "../memory/usage.ts"
import { emptyFocusActorUsage } from "../ports/focus-actor.ts"
import type {
  FocusActorEvent,
  FocusActorHandle,
  FocusActorMessage,
  FocusActorRuntime,
  FocusActorStatus,
  FocusActorUsage,
  FocusMessageSender,
  FocusSendAck,
} from "../ports/focus-actor.ts"
import type { FocusGuardrails } from "./guardrails.ts"
import {
  FOCUS_ACTOR_SESSION_DIR,
  FOCUS_PROTOCOL_VERSION,
  buildSpec,
  errorText,
  fail,
  focusLimitsOf,
  optionalText,
  positiveInteger,
  resolveFocusQuestion,
  resumeInterruptedFocus,
  trimmed,
  validateFocusSend,
  validationError,
} from "./service-helpers.ts"
import type {
  ActorBinding,
  FocusActionResult,
  FocusActorView,
  FocusNotice,
  FocusNoticeKind,
  FocusOpenInput,
  FocusSendInput,
  FocusUpdateInput,
  TransitionOptions,
} from "./service-helpers.ts"
import { createFocusAgentTools } from "./tools.ts"
import { createTurnSettler, type TurnSettler } from "./settle.ts"
import { reopenSettledFocus, updateFocusWith } from "./update.ts"
import { FocusStallTracker, stalledNoticeText, stallWatchFocusOf } from "./watchdog.ts"
import type { ChecksGateVerdict, FocusToolDeps, SubagentDispatchReply, SubagentDispatchRequest, SubagentStatusView } from "./tools.ts"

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
  autoSettleOnIdle?: boolean
  now?: () => Date
}

export type {
  FocusActionResult,
  FocusActorView,
  FocusNotice,
  FocusNoticeKind,
  FocusOpenInput,
  FocusSendInput,
  FocusUpdateInput,
} from "./service-helpers.ts"
export { FOCUS_ACTOR_SESSION_DIR, MAIN_FOCUS_NOTICE_KINDS } from "./service-helpers.ts"

export interface FocusActorService {
  openFocus(input: FocusOpenInput): Promise<ActorFocusRecord>
  sendMessage(input: FocusSendInput): Promise<FocusActionResult>
  updateFocus(input: FocusUpdateInput): Promise<FocusActionResult>
  inspectFocus(): FocusActorView[]
  inspectFocus(focusId: string): FocusActorView | undefined
  dropFocus(focusId: string, reason: string, actor?: ActorTransitionActor): Promise<FocusActionResult>
  completeFocusByHuman(focusId: string, summary?: string, actor?: ActorTransitionActor): Promise<FocusActionResult>
  reopenFocus(focusId: string, note?: string, sender?: FocusMessageSender): Promise<FocusActionResult>
  answerQuestionAndWake(focusId: string, questionId: string, answer: string, sender?: FocusMessageSender): Promise<FocusActionResult>
  abortFocus(focusId: string, reason?: string): Promise<FocusActionResult>
  reattachActive(): Promise<string[]>
  sweepStalled(stallMs: number): void
  close(): Promise<void>
  createToolsForFocus(focusId: string): ReturnType<typeof createFocusAgentTools>
}

class FocusActorServiceImpl implements FocusActorService {
  private readonly bindings = new Map<string, ActorBinding>()
  private readonly turnText = new Map<string, string>()
  private readonly stepStartMs = new Map<string, number>()
  private readonly stalls = new FocusStallTracker()
  private readonly settler: TurnSettler
  private readonly deps: FocusActorServiceDeps

  constructor(deps: FocusActorServiceDeps) {
    this.deps = deps
    this.settler = createTurnSettler({
      db: deps.db,
      nowIso: () => this.nowIso(),
      verifyChecks: deps.verifyChecks,
      hibernate: async (focusId) => await this.hibernateBinding(focusId),
      notice: (kind, focusId, text, questionId) => this.notice(kind, focusId, text, questionId),
      sendNudge: async (focusId, text) => {
        const delivered = await this.deliverMessage({ focusId, sender: "system", text, mode: "normal" }, false)
        if (!delivered.ok) process.stderr.write(`ctrl: focus ${focusId} nudge failed: ${delivered.error}\n`)
      },
      createQuestion: async (focusId, input) => await resolveFocusQuestion(this.deps.db, this.deps.createQuestion, focusId, input),
      warn: (line) => process.stderr.write(`ctrl: ${line}\n`),
    })
  }

  private nowIso(): string {
    return (this.deps.now?.() ?? new Date()).toISOString()
  }

  private nowMs(): number {
    return (this.deps.now?.() ?? new Date()).getTime()
  }

  private notice(kind: FocusNoticeKind, focusId: string, text: string, questionId?: string): void {
    this.deps.onNotice?.({
      focusId,
      kind,
      text,
      at: this.nowIso(),
      ...(questionId === undefined ? {} : { questionId }),
    })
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
    this.stalls.observeEvent(focusId, event.kind, this.nowMs())
    this.captureEventProgress(focusId, event)
    this.recordEventUsage(focusId, event)
    this.deps.onEvent?.(event)
  }

  private eventTimeMs(event: FocusActorEvent): number | undefined {
    const parsed = Date.parse(event.at)
    return Number.isFinite(parsed) ? parsed : undefined
  }

  private recordEventUsage(focusId: string, event: FocusActorEvent): void {
    if (event.kind === "turn_start") {
      const at = this.eventTimeMs(event)
      if (at === undefined) this.stepStartMs.delete(focusId)
      else this.stepStartMs.set(focusId, at)
      return
    }
    if (event.kind === "progress" && event.data.phase === "step_start") {
      const at = this.eventTimeMs(event)
      if (at === undefined) this.stepStartMs.delete(focusId)
      else this.stepStartMs.set(focusId, at)
      return
    }
    if (event.kind === "usage") {
      const startedAt = this.stepStartMs.get(focusId)
      this.stepStartMs.delete(focusId)
      const endedAt = this.eventTimeMs(event)
      const elapsed = startedAt === undefined || endedAt === undefined ? 0 : endedAt - startedAt
      const ms = Number.isFinite(elapsed) && elapsed > 0 ? Math.trunc(elapsed) : 0
      const nested = asRecord(event.data.usage)
      const model = textField(event.data.model) ?? textField(nested?.model)
      recordUsage(this.deps.db, {
        kind: "focus_actor",
        model: model ?? null,
        promptTokens: tokenField(event.data, nested, "promptTokens", "prompt_tokens"),
        completionTokens: tokenField(event.data, nested, "completionTokens", "completion_tokens"),
        cachedTokens: tokenField(event.data, nested, "cachedTokens", "cached_tokens"),
        ms,
        ok: true,
      })
      return
    }
    if (event.kind === "turn_end" || event.kind === "error" || event.kind === "hibernated") {
      this.stepStartMs.delete(focusId)
    }
  }

  private captureEventProgress(focusId: string, event: FocusActorEvent): void {
    if (event.kind === "progress" && event.data.phase === "step_start") {
      this.turnText.delete(focusId)
      return
    }
    if (event.kind === "text") {
      const delta = typeof event.data.delta === "string" ? event.data.delta : typeof event.data.text === "string" ? event.data.text : ""
      if (delta !== "") this.turnText.set(focusId, `${this.turnText.get(focusId) ?? ""}${delta}`)
      return
    }
    if (event.kind === "turn_end") {
      const reply = (this.turnText.get(focusId) ?? "").trim()
      this.turnText.delete(focusId)
      if (reply !== "") {
        appendFocusMessage(this.deps.db, { focusId, sender: "system", mode: "normal", text: reply, now: this.nowIso() })
        const line = reply.split("\n").map((part) => part.trim()).find((part) => part !== "") ?? ""
        if (line !== "") updateActorFocusProgress(this.deps.db, focusId, { stageSummary: line.slice(0, 160), now: this.nowIso() })
      }
      if (event.data.aborted !== true) void this.settleAfterTurn(focusId, reply)
      return
    }
    if (event.kind === "error") {
      this.turnText.delete(focusId)
      const detail = typeof event.data.message === "string" ? event.data.message : "focus actor error"
      process.stderr.write(`ctrl: focus actor ${focusId} error: ${detail}\n`)
      appendFocusMessage(this.deps.db, { focusId, sender: "system", mode: "normal", text: `执行出错：${detail}`, now: this.nowIso() })
      updateActorFocusProgress(this.deps.db, focusId, { stageSummary: `出错：${detail.slice(0, 140)}`, now: this.nowIso() })
      this.notice("error", focusId, `focus ${focusId} 执行异常：${detail}`)
    }
  }

  private async settleAfterTurn(focusId: string, reply: string): Promise<void> {
    if (this.deps.autoSettleOnIdle !== true) return
    const record = getActorFocus(this.deps.db, focusId)
    if (record === undefined || record.actorState !== "active") return
    if (this.deps.guardrails.scopes.activeJobIds(focusId).length > 0) return
    try {
      await this.settler.afterTurnEnd({ focusId, reply })
    } catch (error) {
      process.stderr.write(`ctrl: focus ${focusId} auto settle failed: ${errorText(error)}\n`)
    }
  }

  private bindHandle(focusId: string, handle: FocusActorHandle): void {
    const previous = this.bindings.get(focusId)
    if (previous !== undefined) previous.unsubscribe()
    this.stepStartMs.delete(focusId)
    const binding: ActorBinding = { handle, usage: handle.usage(), unsubscribe: () => undefined }
    binding.unsubscribe = handle.onEvent((event) => this.handleActorEvent(focusId, event, binding))
    this.bindings.set(focusId, binding)
    this.stalls.rebind(focusId, this.nowMs())
    this.syncBindingStatus(focusId, handle)
  }

  private focusUsage(focusId: string): FocusActorUsage {
    const binding = this.bindings.get(focusId)
    if (binding === undefined) return emptyFocusActorUsage()
    binding.usage = binding.handle.usage()
    return binding.usage
  }

  private buildView(record: ActorFocusRecord): FocusActorView {
    const binding = this.bindings.get(record.id)
    const actorStatus: FocusActorStatus = binding === undefined ? record.actorStatus : binding.handle.status()
    return {
      ...record,
      actorStatus,
      activeSubagents: this.deps.guardrails.scopes.activeJobIds(record.id),
      usage: this.focusUsage(record.id),
      limits: focusLimitsOf(record),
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
      ...(options.deliverable === undefined ? {} : { deliverable: options.deliverable }),
      ...(options.blockedBy === undefined ? {} : { blockedBy: options.blockedBy }),
    })
    if (updated === undefined) return { ok: false, error: `focus ${record.id} disappeared` }
    return { ok: true, focus: updated }
  }

  private async deliverMessage(input: FocusSendInput, emitHumanNotice: boolean): Promise<FocusActionResult> {
    const parsed = validateFocusSend(input)
    if (!parsed.ok) return parsed
    const { focusId, text, mode } = parsed
    const record = getActorFocus(this.deps.db, focusId)
    if (record === undefined) return fail(`focus ${focusId} not found`)
    if (isSettledActorFocusState(record.actorState) && input.reopen !== true) {
      return fail(`focus ${focusId} is ${record.actorState}; pass reopen: true to reuse the original focus before sending messages`)
    }
    if (mode === "redirect") {
      await this.stopOwnedSubagents(focusId, "redirected by newer instruction")
      await this.voidQuestions(focusId, "redirected by newer instruction")
    }
    let current = record
    if (isSettledActorFocusState(current.actorState)) {
      const reopened = reopenSettledFocus(current, input.sender === "human" ? "human" : "system", (item, to, options) =>
        this.applyTransition(item, to, options),
      )
      if (!reopened.ok) return reopened
      current = reopened.focus
      this.settler.reset(focusId)
      this.notice("reopened", focusId, `focus ${focusId} reopened for message`)
    }
    if (current.actorState === "waiting_human") {
      const verdict = validateActorTransition({
        from: "waiting_human",
        to: "active",
        actor: input.sender === "human" ? "human" : "system",
      })
      if (!verdict.ok) return fail(verdict.message)
      const updated = updateActorFocusState(this.deps.db, focusId, "active", { now: this.nowIso(), blockedBy: null })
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
    appendFocusMessage(this.deps.db, {
      id: initial.id,
      focusId: id,
      sender: "main",
      mode: "normal",
      text: goal,
      meta: { focusProtocolVersion: FOCUS_PROTOCOL_VERSION },
      now,
    })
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
    if (focusId === undefined) return listInspectableFocuses(this.deps.db).map((record) => this.buildView(record))
    const record = getActorFocus(this.deps.db, focusId)
    return record === undefined ? undefined : this.buildView(record)
  }

  async sendMessage(input: FocusSendInput): Promise<FocusActionResult> {
    return await this.deliverMessage(input, true)
  }

  async updateFocus(input: FocusUpdateInput): Promise<FocusActionResult> {
    return await updateFocusWith(
      {
        db: this.deps.db,
        applyTransition: (record, to, options) => this.applyTransition(record, to, options),
        deliverMessage: async (message, emitHumanNotice) => await this.deliverMessage(message, emitHumanNotice),
        resetNudge: (focusId) => this.settler.reset(focusId),
        notice: (kind, focusId, text) => this.notice(kind, focusId, text),
      },
      input,
    )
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
    const transition = this.applyTransition(record, "dropped", { actor, reason: why, why, blockedBy: null })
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

  async completeFocusByHuman(focusId: string, summary?: string, actor: ActorTransitionActor = "human"): Promise<FocusActionResult> {
    const id = trimmed(focusId)
    if (id === "") return fail("focusId is required")
    const record = getActorFocus(this.deps.db, id)
    if (record === undefined) return fail(`focus ${id} not found`)
    const note = optionalText(summary)
    const evidence = note === undefined ? record.evidence : [...record.evidence, note]
    const transition = this.applyTransition(record, "done", {
      actor,
      evidence,
      blockedBy: null,
      ...(note === undefined ? {} : { stageSummary: note }),
    })
    if (!transition.ok) return transition
    await this.hibernating(record)
    const updated = getActorFocus(this.deps.db, id) ?? transition.focus
    this.notice("done", id, `focus ${id} confirmed done by ${actor}${note === undefined ? "" : `: ${note}`}`)
    return { ok: true, focus: updated }
  }

  async reopenFocus(focusId: string, note?: string, sender: FocusMessageSender = "human"): Promise<FocusActionResult> {
    const id = trimmed(focusId)
    if (id === "") return fail("focusId is required")
    const record = getActorFocus(this.deps.db, id)
    if (record === undefined) return fail(`focus ${id} not found`)
    const transition = this.applyTransition(record, "active", { actor: sender === "human" ? "human" : "system", reason: null, why: null, blockedBy: null })
    if (!transition.ok) return transition
    this.notice("reopened", id, `focus ${id} reopened`)
    const text = optionalText(note)
    if (text === undefined) return { ok: true, focus: transition.focus }
    const delivered = await this.deliverMessage({ focusId: id, sender, text, mode: "normal" }, true)
    if (!delivered.ok) return fail(`focus ${id} reopened but note failed: ${delivered.error}`)
    return delivered
  }

  async answerQuestionAndWake(focusId: string, questionId: string, answer: string, sender: FocusMessageSender = "human"): Promise<FocusActionResult> {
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
      const transition = this.applyTransition(record, "active", { actor: sender === "human" ? "human" : "system", questionId: qid, reason: null, blockedBy: null })
      if (!transition.ok) return transition
    }
    const delivered = await this.deliverMessage(
      { focusId: id, sender, text: `Question ${qid} answered: ${text}`, mode: "normal" },
      false,
    )
    if (!delivered.ok) return delivered
    this.notice("answered", id, `focus ${id} question ${qid} answered`)
    return delivered
  }

  sweepStalled(stallMs: number): void {
    if (!(stallMs > 0)) return
    this.stalls.sweep({
      focuses: this.inspectFocus().map(stallWatchFocusOf),
      stallMs,
      now: this.nowMs(),
      onStalled: (focus, silentMs, steps) => {
        this.notice("stalled", focus.id, stalledNoticeText(focus.id, silentMs, stallMs, steps))
      },
    })
  }

  async close(): Promise<void> {
    for (const binding of this.bindings.values()) binding.unsubscribe()
    this.bindings.clear()
    this.stepStartMs.clear()
    await this.deps.runtime.close()
  }

  async abortFocus(focusId: string, reason?: string): Promise<FocusActionResult> {
    const id = trimmed(focusId)
    if (id === "") return fail("focusId is required")
    const record = getActorFocus(this.deps.db, id)
    if (record === undefined) return fail(`focus ${id} not found`)
    const handle = await this.resolveHandleQuietly(record)
    if (handle === undefined) return { ok: true, focus: record }
    try {
      await handle.abort(optionalText(reason))
    } catch (error) {
      return fail(`focus actor abort failed: ${errorText(error)}`)
    }
    this.syncBindingStatus(id, handle)
    return { ok: true, focus: getActorFocus(this.deps.db, id) ?? record }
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
        if (handle !== undefined && handle.status() !== "dead") {
          this.bindHandle(record.id, handle)
          this.syncBindingStatus(record.id, handle)
          reattached.push(record.id)
          continue
        }
        const opened = await this.deps.runtime.open(buildSpec(record))
        this.bindHandle(record.id, opened)
        await resumeInterruptedFocus(this.deps.db, record, opened, this.nowIso())
        this.syncBindingStatus(record.id, opened)
        reattached.push(record.id)
      } catch {
        updateActorFocusStatus(this.deps.db, record.id, "dead")
      }
    }
    return reattached
  }

  private toolAskUser(focusId: string): FocusToolDeps["onAskUser"] {
    return async (input) => {
      const record = getActorFocus(this.deps.db, focusId)
      if (record === undefined) throw new Error(`focus ${focusId} not found`)
      const reply = await resolveFocusQuestion(this.deps.db, this.deps.createQuestion, focusId, input)
      const transition = this.applyTransition(record, "waiting_human", {
        actor: "focus_agent",
        questionId: reply.questionId,
        why: input.question,
        stageSummary: input.question,
        blockedBy: [{ kind: "user", id: reply.questionId, note: input.question }],
      })
      if (!transition.ok) throw new Error(transition.error)
      await this.hibernateBinding(focusId)
      this.notice("waiting_human", focusId, `focus ${focusId} waiting_human: ${input.question}`, reply.questionId)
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
        deliverable: input.deliverable,
        blockedBy: null,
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
      const reply = await resolveFocusQuestion(this.deps.db, this.deps.createQuestion, focusId, {
        question: input.reason,
        options: ["确认完成", "继续补充"],
      })
      const transition = this.applyTransition(record, "waiting_human", {
        actor: "system",
        questionId: reply.questionId,
        reason: input.reason,
        why: input.reason,
        stageSummary: input.summary,
        deliverable: input.deliverable,
        blockedBy: [{ kind: "user", id: reply.questionId, note: input.reason }],
      })
      if (!transition.ok) throw new Error(transition.error)
      await this.hibernateBinding(focusId)
      this.notice("waiting_human", focusId, `focus ${focusId} waiting_human: ${input.reason}`, reply.questionId)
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
      memoryDb: this.deps.db,
      ...(record.repo === undefined ? {} : { repo: record.repo }),
      checks: record.checks,
      deployRequired: record.deployRequired,
      guardrails: this.deps.guardrails,
      usage: () => this.toolUsage(record.id),
      limits: focusLimitsOf(record),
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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function textField(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

function tokenCountOf(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.trunc(value))
  if (typeof value === "bigint") return Math.max(0, Number(value))
  if (typeof value === "string" && /^\d+$/u.test(value.trim())) return Number.parseInt(value.trim(), 10)
  return undefined
}

function tokenField(
  outer: Record<string, unknown>,
  nested: Record<string, unknown> | undefined,
  key: string,
  nestedKey: string,
): number {
  for (const source of [outer, nested]) {
    if (source === undefined) continue
    const value = tokenCountOf(source[key]) ?? tokenCountOf(source[nestedKey])
    if (value !== undefined) return value
  }
  return 0
}

export function createFocusActorService(deps: FocusActorServiceDeps): FocusActorService {
  return new FocusActorServiceImpl(deps)
}

import { randomUUID } from "node:crypto"
import { annotateAttachmentMentions } from "../media/names.ts"
import { join } from "node:path"
import { isSettledActorFocusState, resolveActorFocusState, validateActorTransition } from "../kernel/focus/actor-state.ts"
import type { ActorFocusState, ActorTransitionActor } from "../kernel/focus/actor-state.ts"
import { normalizeFocusChecks } from "../kernel/focus/checks.ts"
import { validateFocusStageList } from "./stage.ts"
import { dependencyDeliverableSection, planOpenDependencies, waitingDependencyIds } from "./dependencies.ts"
import { closeQuestionsForFocus } from "../memory/questions.ts"
import { actorHasHumanWait, appendFocusMessage, countActiveFocusActors, createActorFocus, findLiveActorFocusByKey, getActorFocus, isActorFocus, listActorFocuses, listFocusMessages, listInspectableFocuses, listQueuedFocusActors, updateActorFocusProgress, updateActorFocusState, updateActorFocusStatus } from "../memory/focus-actor-ledger.ts"
import type { ActorFocusRecord } from "../memory/focus-actor-ledger.ts"
import type { Role } from "../shared/role-types.ts"
import { resolveRoleRef } from "./roles.ts"
import { settleFocusAnswer } from "./answer-settle.ts"
import { dispatchWorkerLocation, focusCtrlRoot, remoteFocusWorkspace, resolveFocusMachine, validateRemoteWorkerCwd, verifyRemoteFocusChecks } from "./machine-runtime.ts"
import { snapshotRoleForFocus } from "./capability-snapshot.ts"
import type { CtrlPiLocation } from "../shared/ctrl-pi.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import { getIntSetting } from "../settings/settings.ts"
import { emptyFocusActorUsage } from "../ports/focus-actor.ts"
import { FocusAdmission, reattachFocusActors } from "./queue-admission.ts"
import { createFocusToolGuards, type FocusToolGuards } from "./tool-guards.ts"
import { FocusUsageRecorder, focusViewUsage } from "./usage-accounting.ts"
import type { FocusActorEvent, FocusActorHandle, FocusActorMessage, FocusActorRuntime, FocusActorStatus, FocusActorUsage, FocusMessageSender, FocusSendAck } from "../ports/focus-actor.ts"
import type { FocusGuardrails } from "./guardrails.ts"
import {
  applyFocusStageUpdate,
  prepareReopenStages,
  FOCUS_ACTOR_SESSION_DIR,
  FOCUS_PROTOCOL_VERSION,
  FOCUS_RESUME_PROMPT,
  buildFocusInitialMessage,
  buildSpec,
  errorText,
  fail,
  focusLimitsOf,
  focusOpenMessageMeta,
  focusTriggerFields,
  lastFocusErrorFromMessages,
  openWorkspace,
  optionalText,
  positiveInteger,
  recordAutoRetryProgress,
  resolveFocusQuestion, stepBinding,
  trimmed,
  validateFocusSend,
  validationError, withStepOffset,
} from "./service-helpers.ts"
import type {
  ActorBinding,
  FocusActionResult,
  FocusActorView,
  FocusErrorDiagnostic,
  FocusNotice,
  FocusNoticeKind,
  FocusOpenInput,
  FocusSendInput,
  FocusUpdateInput,
  TransitionOptions,
} from "./service-helpers.ts"
import { handleFocusActorErrorEvent } from "./actor-error.ts"
import { IdleRecovery } from "./idle-recovery.ts"
import { createFocusAgentTools } from "./tools.ts"
import { createTurnSettler, type TurnSettler } from "./settle.ts"
import { reopenSettledFocus, updateFocusWith } from "./update.ts"
import { FocusStallTracker, stalledNoticeText, stallWatchFocusOf } from "./watchdog.ts"
import type { FocusWorktreeAllocation } from "./worktree.ts"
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
  prepareFocusWorktree?: (input: { focusId: string; cwd: string }) => Promise<FocusWorktreeAllocation>
  capabilityConfig?: CtrlPiLocation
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
  FocusErrorDiagnostic,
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
  reopenFocus(focusId: string, note?: string, sender?: FocusMessageSender, stages?: readonly string[]): Promise<FocusActionResult>
  answerQuestionAndWake(focusId: string, questionId: string, answer: string, sender?: FocusMessageSender): Promise<FocusActionResult>
  abortFocus(focusId: string, reason?: string): Promise<FocusActionResult>
  reattachActive(): Promise<string[]>
  recoverIdleActive(options?: { immediate?: boolean }): Promise<string[]>
  reconcileDaemon?(reason?: string): Promise<void>
  sweepStalled(stallMs: number): void
  close(): Promise<void>
  createToolsForFocus(focusId: string): ReturnType<typeof createFocusAgentTools>
  listFocusRecords(): ActorFocusRecord[]
}

class FocusActorServiceImpl implements FocusActorService {
  private readonly bindings = new Map<string, ActorBinding>()
  private readonly settling = new Set<string>()
  private readonly turnText = new Map<string, string>()
  private readonly usageRecorder: FocusUsageRecorder
  private readonly stalls = new FocusStallTracker()
  private readonly settler: TurnSettler
  private readonly deps: FocusActorServiceDeps
  private readonly admission: FocusAdmission
  private readonly toolGuards: FocusToolGuards
  private readonly idleRecovery: IdleRecovery

  constructor(deps: FocusActorServiceDeps) {
    this.deps = deps
    this.usageRecorder = new FocusUsageRecorder(deps.db)
    this.admission = new FocusAdmission({
      db: deps.db,
      nowIso: () => this.nowIso(),
      notice: (kind, focusId, text) => this.notice(kind, focusId, text),
      ensureHandle: async (record) => await this.ensureHandle(record),
      syncBindingStatus: (focusId, handle) => this.syncBindingStatus(focusId, handle),
      ...(deps.prepareFocusWorktree === undefined ? {} : { prepareFocusWorktree: deps.prepareFocusWorktree }),
    })
    this.toolGuards = createFocusToolGuards({
      db: deps.db,
      createQuestion: deps.createQuestion,
      applyTransition: (record, to, options) => this.applyTransition(record, to, options),
      hibernate: async (focusId) => await this.hibernateBinding(focusId),
      notice: (kind, focusId, text, questionId) => this.notice(kind, focusId, text, questionId),
    })
    this.idleRecovery = new IdleRecovery({ db: deps.db, guardrails: deps.guardrails, readSubagents: () => deps.readSubagents(), nowMs: () => this.nowMs(),
      serialize: (task) => this.admission.serialize(task), isSettling: (focusId) => this.settling.has(focusId), bindingStatus: (focusId) => this.bindings.get(focusId)?.handle.status(),
      ensureHandle: async (record) => await this.ensureHandle(record), deliverResume: async (focusId) => await this.deliverMessage({ focusId, sender: "system", text: FOCUS_RESUME_PROMPT, mode: "normal" }, false) })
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
      onStateChanged: () => {
        void this.admission.pump()
      },
    })
  }

  private nowIso(): string { return (this.deps.now?.() ?? new Date()).toISOString() }

  private nowMs(): number { return (this.deps.now?.() ?? new Date()).getTime() }

  private notice(kind: FocusNoticeKind, focusId: string, text: string, questionId?: string, evidence?: string[]): void {
    this.deps.onNotice?.({
      focusId,
      kind,
      text,
      at: this.nowIso(),
      ...(questionId === undefined ? {} : { questionId }),
      ...(evidence === undefined ? {} : { evidence }),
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
    binding.usage = withStepOffset(binding.handle.usage(), binding.stepOffset ?? 0)
    this.syncBindingStatus(focusId, binding.handle)
    if (event.kind === "text" || event.kind === "tool_delta" || event.kind === "progress" || event.kind === "tool_call" || event.kind === "tool_result") this.idleRecovery.clearActivity(focusId)
    this.stalls.observeEvent(focusId, event.kind, this.nowMs(), event.data)
    this.captureEventProgress(focusId, event)
    this.usageRecorder.record(focusId, event)
    this.deps.onEvent?.(event)
  }

  private captureEventProgress(focusId: string, event: FocusActorEvent): void {
    if (event.kind === "progress" && event.data.phase === "step_start") {
      this.turnText.delete(focusId)
      return
    }
    if (event.kind === "progress" && (event.data.phase === "auto_retry_start" || event.data.phase === "auto_retry_end")) return recordAutoRetryProgress(this.deps.db, focusId, event.data, this.nowIso())
    if (event.kind === "text") {
      const delta = typeof event.data.delta === "string" ? event.data.delta : typeof event.data.text === "string" ? event.data.text : ""
      if (delta !== "") this.turnText.set(focusId, `${this.turnText.get(focusId) ?? ""}${delta}`)
      return
    }
    if (event.kind === "turn_end") {
      if (event.data.willRetry === true) {
        this.turnText.delete(focusId)
        return
      }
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
      handleFocusActorErrorEvent({
        db: this.deps.db,
        focusId,
        data: event.data,
        now: this.nowIso(),
        notice: (kind, id, text, questionId, evidence) => this.notice(kind, id, text, questionId, evidence),
      })
    }
  }

  private async settleAfterTurn(focusId: string, reply: string): Promise<void> {
    if (this.deps.autoSettleOnIdle !== true) return
    const record = getActorFocus(this.deps.db, focusId)
    if (record === undefined || record.actorState !== "active" || this.deps.guardrails.scopes.activeJobIds(focusId).length > 0) return
    this.settling.add(focusId)
    try {
      await this.settler.afterTurnEnd({ focusId, reply })
    } catch (error) {
      process.stderr.write(`ctrl: focus ${focusId} auto settle failed: ${errorText(error)}\n`)
    } finally {
      this.settling.delete(focusId)
    }
  }

  private bindHandle(focusId: string, handle: FocusActorHandle): void {
    const previous = this.bindings.get(focusId)
    if (previous !== undefined) previous.unsubscribe()
    this.usageRecorder.reset(focusId)
    this.stalls.rebind(focusId, this.nowMs())
    const binding: ActorBinding = stepBinding(handle, focusId, this.deps.db)
    this.bindings.set(focusId, binding)
    binding.unsubscribe = handle.onEvent((event) => this.handleActorEvent(focusId, event, binding))
    this.syncBindingStatus(focusId, handle)
  }

  private focusUsage(focusId: string): FocusActorUsage {
    const binding = this.bindings.get(focusId)
    if (binding === undefined) return emptyFocusActorUsage()
    binding.usage = withStepOffset(binding.handle.usage(), binding.stepOffset ?? 0)
    return binding.usage
  }

  private buildView(record: ActorFocusRecord): FocusActorView {
    const binding = this.bindings.get(record.id)
    const actorStatus: FocusActorStatus = binding === undefined ? record.actorStatus : binding.handle.status()
    const queuePosition = record.actorState === "queued"
      ? listQueuedFocusActors(this.deps.db).findIndex((item) => item.id === record.id) + 1
      : 0
    const waitingOn = waitingDependencyIds(this.deps.db, record)
    const viewRecord = { ...record, actorState: resolveActorFocusState(record.actorState, actorHasHumanWait(this.deps.db, record.id)) }
    delete viewRecord.roleSnapshot
    const messages = listFocusMessages(this.deps.db, record.id, 20)
    const lastError = lastFocusErrorFromMessages(messages)
    return {
      ...viewRecord, stages: viewRecord.stages ?? [], stageCurrent: viewRecord.stageCurrent ?? "",
      actorStatus,
      ...(queuePosition > 0 ? { queuePosition } : {}),
      ...(waitingOn.length === 0 ? {} : { waitingOn }),
      activeSubagents: this.deps.guardrails.scopes.activeJobIds(record.id),
      usage: focusViewUsage(this.deps.db, record.id, this.focusUsage(record.id)),
      limits: focusLimitsOf(record),
      messages,
      ...(lastError === undefined ? {} : { lastError }),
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
    try { await handle.hibernate() } catch {}
    this.syncBindingStatus(record.id, handle)
  }

  private async hibernateBinding(focusId: string): Promise<void> {
    const record = getActorFocus(this.deps.db, focusId)
    if (record !== undefined) await this.hibernating(record)
  }

  private async stopOwnedSubagents(focusId: string, reason: string): Promise<void> {
    for (const jobId of this.deps.guardrails.scopes.activeJobIds(focusId)) {
      try { await this.deps.stopSubagent(jobId, reason) } catch {}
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

  private applyTransition(record: ActorFocusRecord, to: ActorFocusState, options: TransitionOptions): { ok: true; focus: ActorFocusRecord } | { ok: false; error: string } {
    const effectiveTo: ActorFocusState = to === "active" && this.admission.shouldQueueActivation(record.id) ? "queued" : to
    const verdict = validateActorTransition({
      from: record.actorState,
      to: effectiveTo,
      actor: options.actor,
      ...(options.checksPassed === undefined ? {} : { checksPassed: options.checksPassed }),
      ...(options.questionId === undefined ? {} : { questionId: options.questionId }),
      ...(options.reason === undefined || options.reason === null ? {} : { reason: options.reason }),
    })
    if (!verdict.ok) return { ok: false, error: verdict.message }
    const updated = updateActorFocusState(this.deps.db, record.id, effectiveTo, {
      now: this.nowIso(),
      ...(options.evidence === undefined ? {} : { evidence: options.evidence }),
      ...(options.reason === undefined ? {} : { reason: options.reason }),
      ...(options.why === undefined ? {} : { why: options.why }),
      ...(options.stageSummary === undefined ? {} : { stageSummary: options.stageSummary }),
      ...(options.deliverable === undefined ? {} : { deliverable: options.deliverable }),
      ...(options.blockedBy === undefined ? {} : { blockedBy: options.blockedBy }),
      ...(effectiveTo === "queued" ? { queuedAt: this.nowIso() } : {}),
    })
    if (updated === undefined) return { ok: false, error: `focus ${record.id} disappeared` }
    if (updated.actorState !== "active") void this.admission.pump()
    return { ok: true, focus: updated }
  }

  private async deliverMessage(input: FocusSendInput, emitHumanNotice: boolean): Promise<FocusActionResult> {
    const parsed = validateFocusSend(input)
    if (!parsed.ok) return parsed
    const { focusId, text, mode, stages } = parsed
    const record = getActorFocus(this.deps.db, focusId)
    if (record === undefined) return fail(`focus ${focusId} not found`)
    if (isSettledActorFocusState(record.actorState) && input.reopen !== true) {
      return fail(`focus ${focusId} is ${record.actorState}; pass reopen: true to reuse the original focus before sending messages`)
    }
    if (mode === "redirect") {
      await this.stopOwnedSubagents(focusId, "redirected by newer instruction")
      await this.voidQuestions(focusId, "redirected by newer instruction")
    }
    const staged = prepareReopenStages(this.deps.db, focusId, record, stages, input.reopen === true, this.nowIso())
    if (!staged.ok) return staged
    let current = staged.focus
    if (isSettledActorFocusState(current.actorState)) {
      const reopened = reopenSettledFocus(current, input.sender === "human" ? "human" : "system", (item, to, options) =>
        this.applyTransition(item, to, options),
      )
      if (!reopened.ok) return reopened
      current = reopened.focus
      this.settler.reset(focusId)
      this.notice("reopened", focusId, `focus ${focusId} reopened for message`)
    }
    const wasInactive = record.actorState !== "active"
    if (current.actorState === "waiting_human") {
      const woken = this.applyTransition(current, "active", {
        actor: input.sender === "human" ? "human" : "system",
        blockedBy: null,
        reason: null,
      })
      if (!woken.ok) return woken
      current = woken.focus
    }
    const stored = appendFocusMessage(this.deps.db, {
      focusId,
      sender: input.sender,
      mode,
      text,
      now: this.nowIso(),
      ...(input.images === undefined ? {} : { meta: { images: input.images } }),
    })
    if (current.actorState === "queued") {
      return {
        ok: true,
        focus: getActorFocus(this.deps.db, focusId) ?? current,
        ack: { ok: true, disposition: "queued" },
        message: stored,
      }
    }
    let handle: FocusActorHandle
    try {
      handle = await this.ensureHandle(current)
    } catch (error) {
      return fail(`focus actor unavailable: ${errorText(error)}`)
    }
    const runtimeMessage: FocusActorMessage = {
      id: stored.id, sender: input.sender, text: annotateAttachmentMentions(text, this.deps.agentHome), mode,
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
    if (wasInactive && current.actorState === "active") this.admission.recordDispatch(focusId, "message")
    if (emitHumanNotice && input.sender === "human") {
      this.notice("human_message", focusId, `focus ${focusId} 收到人类插话：${text}`)
    }
    return { ok: true, focus: getActorFocus(this.deps.db, focusId) ?? current, ack, message: stored }
  }

  private async settleAnswer(questionId: string, answer: string): Promise<string | undefined> {
    return await settleFocusAnswer(this.deps.db, questionId, answer, this.deps.answerQuestion)
  }

  async openFocus(input: FocusOpenInput): Promise<ActorFocusRecord> {
    const problem = validationError(input)
    if (problem !== undefined) throw new Error(problem)
    const roleRef = optionalText(input.role)
    const foundRole = roleRef === undefined ? undefined : resolveRoleRef(this.deps.db, roleRef)
    if (roleRef !== undefined && foundRole === undefined) throw new Error(`role not found: ${roleRef}`)
    const roleSnapshot = foundRole === undefined ? undefined : await snapshotRoleForFocus(this.deps.db, foundRole, this.deps.capabilityConfig)
    const remote = await resolveFocusMachine(input, foundRole, focusCtrlRoot(this.deps), this.deps.db)
    const triggerFields = focusTriggerFields(input)
    const checks = normalizeFocusChecks(input.checks ?? []) ?? []
    const title = trimmed(input.title)
    const goal = trimmed(input.goal)
    const workspace = remote === undefined ? openWorkspace(input, roleSnapshot, this.deps.defaultWorkspace) : remoteFocusWorkspace(input, roleSnapshot, remote)
    const tokenBudget = positiveInteger(input.tokenBudget, "tokenBudget")
    const maxSteps = positiveInteger(input.maxSteps, "maxSteps")
    const checked = validateFocusStageList(input.stages)
    if (!checked.ok) throw new Error(checked.error)
    const stages = checked.values
    return await this.admission.serialize(async () => {
      if (input.key !== undefined) {
        const live = findLiveActorFocusByKey(this.deps.db, input.key)
        if (live !== undefined) return live
      }
      const plan = planOpenDependencies(this.deps.db, input.dependsOn)
      if (!plan.ok) throw new Error(plan.error)
      await this.admission.pumpLocked()
      const id = `foc-${randomUUID()}`
      const worktree = remote !== undefined || plan.waiting || workspace.fromRoleWorkdir || this.deps.prepareFocusWorktree === undefined
        ? undefined
        : await this.deps.prepareFocusWorktree({ focusId: id, cwd: workspace.requestedCwd })
      const limit = getIntSetting("focusMaxConcurrent")
      const queued = plan.waiting || (limit > 0 && countActiveFocusActors(this.deps.db) >= limit)
      const now = this.nowIso()
      const record = createActorFocus(this.deps.db, {
        id, title, goal,
        ...(workspace.repo === undefined ? {} : { repo: workspace.repo }),
        cwd: worktree?.cwd ?? workspace.requestedCwd,
        ...(remote === undefined ? {} : { machineId: remote.machine.id, machineName: remote.machine.name }),
        sessionDir: join(this.deps.agentHome, FOCUS_ACTOR_SESSION_DIR, id, "pi"),
        checks,
        deployRequired: input.deployRequired === true,
        ...(tokenBudget === undefined ? {} : { tokenBudget }),
        ...(maxSteps === undefined ? {} : { maxSteps }),
        stages, stageCurrent: stages[0] ?? "",
        ...(input.key === undefined ? {} : { key: input.key }),
        ...triggerFields,
        ...(plan.ids.length === 0 ? {} : { dependsOn: plan.ids }),
        ...(queued ? { actorState: "queued", queuedAt: now } : {}),
        ...(roleSnapshot === undefined ? {} : { roleId: roleSnapshot.id, roleName: roleSnapshot.name, roleSnapshot }),
        now,
      })
      if (plan.waiting) {
        updateActorFocusProgress(this.deps.db, id, { stageSummary: plan.waitingSummary, now })
      }
      const depSummary = queued ? "" : dependencyDeliverableSection(this.deps.db, plan.ids)
      const initial: FocusActorMessage = {
        id: randomUUID(), sender: "main", text: annotateAttachmentMentions(buildFocusInitialMessage(record, worktree, depSummary, remote?.locationBlock), this.deps.agentHome), mode: "normal", at: now,
      }
      appendFocusMessage(this.deps.db, {
        id: initial.id, focusId: id, sender: "main", mode: "normal", text: goal,
        meta: focusOpenMessageMeta(record), now,
      })
      if (queued) {
        const waiting = plan.pendingIds.length === 0 ? "" : `（等待前置：${plan.pendingIds.join(", ")}）`
        this.notice("queued", id, `queued focus ${id}: ${title}${waiting}`)
        return getActorFocus(this.deps.db, id) ?? record
      }
      const handle = await this.deps.runtime.open(buildSpec(record))
      this.bindHandle(id, handle)
      const ack = await handle.send(initial)
      if (!ack.ok) {
        this.syncBindingStatus(id, handle)
        throw new Error(`focus actor rejected initial task: ${ack.reason}`)
      }
      this.syncBindingStatus(id, handle)
      this.admission.recordDispatch(id, "open")
      this.notice("opened", id, `opened focus ${id}: ${title}`)
      return getActorFocus(this.deps.db, id) ?? record
    })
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
        db: this.deps.db, ctrlRoot: focusCtrlRoot(this.deps),
        applyTransition: (record, to, options) => this.applyTransition(record, to, options),
        deliverMessage: async (message, emitHumanNotice) => await this.deliverMessage(message, emitHumanNotice),
        resetNudge: (focusId) => this.settler.reset(focusId),
        notice: (kind, focusId, text) => this.notice(kind, focusId, text),
        pump: () => this.admission.pump(),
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
      } catch {}
    }
    await this.hibernating(record)
    const updated = getActorFocus(this.deps.db, id) ?? transition.focus
    this.notice("dropped", id, `focus ${id} dropped: ${why}`)
    await this.admission.pump()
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
    await this.admission.pump()
    return { ok: true, focus: updated }
  }

  async reopenFocus(focusId: string, note?: string, sender: FocusMessageSender = "human", stages?: readonly string[]): Promise<FocusActionResult> {
    const id = trimmed(focusId)
    if (id === "") return fail("focusId is required")
    const record = getActorFocus(this.deps.db, id)
    if (record === undefined) return fail(`focus ${id} not found`)
    const staged = prepareReopenStages(this.deps.db, id, record, stages, true, this.nowIso())
    if (!staged.ok) return staged
    const transition = this.applyTransition(staged.focus, "active", { actor: sender === "human" ? "human" : "system", reason: null, why: null, blockedBy: null })
    if (!transition.ok) return transition
    this.notice("reopened", id, `focus ${id} reopened`)
    const text = optionalText(note)
    if (text === undefined) return { ok: true, focus: transition.focus }
    const delivered = await this.deliverMessage({ focusId: id, sender, text, mode: "normal" }, true)
    if (!delivered.ok) return fail(`focus ${id} reopened but note failed: ${delivered.error}`)
    if (transition.focus.actorState === "active" && record.actorState !== "active") this.admission.recordDispatch(id, "reopen")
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
    let activated = false
    if (record.actorState === "waiting_human") {
      const transition = this.applyTransition(record, "active", { actor: sender === "human" ? "human" : "system", questionId: qid, reason: null, blockedBy: null })
      if (!transition.ok) return transition
      activated = transition.focus.actorState === "active"
    }
    const delivered = await this.deliverMessage(
      { focusId: id, sender, text: `Question ${qid} answered: ${text}`, mode: "normal" },
      false,
    )
    if (!delivered.ok) return delivered
    if (activated) this.admission.recordDispatch(id, "answer")
    this.notice("answered", id, `focus ${id} question ${qid} answered`)
    return delivered
  }

  sweepStalled(stallMs: number): void {
    if (!(stallMs > 0)) return
    const now = this.nowMs()
    this.stalls.sweep({
      focuses: this.inspectFocus().map(stallWatchFocusOf),
      stallMs,
      now,
      onStalled: (focus, silentMs, steps) => {
        this.notice("stalled", focus.id, stalledNoticeText(focus.id, silentMs, stallMs, steps, this.stalls.lastTool(focus.id, now)))
      },
    })
  }

  async close(): Promise<void> {
    for (const binding of this.bindings.values()) binding.unsubscribe()
    this.bindings.clear()
    this.usageRecorder.clear()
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
    return await this.admission.serialize(async () =>
      await reattachFocusActors({
        db: this.deps.db,
        runtime: this.deps.runtime,
        nowIso: () => this.nowIso(),
        nowMs: () => this.nowMs(),
        bindHandle: (focusId, handle) => this.bindHandle(focusId, handle),
        syncBindingStatus: (focusId, handle) => this.syncBindingStatus(focusId, handle),
        pumpLocked: () => this.admission.pumpLocked(),
      }),
    )
  }
  async recoverIdleActive(options?: { immediate?: boolean }): Promise<string[]> { return await this.idleRecovery.recover(options) }
  async reconcileDaemon(reason = "periodic"): Promise<void> { await this.deps.runtime.ensureCurrentBuild?.({ reason }) }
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
      agentHome: this.deps.agentHome,
      memoryDb: this.deps.db,
      ...(record.repo === undefined ? {} : { repo: record.repo }),
      checks: record.checks,
      deployRequired: record.deployRequired,
      guardrails: this.deps.guardrails,
      usage: () => this.toolUsage(record.id),
      limits: focusLimitsOf(record),
      dispatchSubagent: async (input) => {
        const cwdProblem = await validateRemoteWorkerCwd(this.deps.db, focusCtrlRoot(this.deps), record, input.cwd)
        if (cwdProblem !== undefined) return { ok: false, error: cwdProblem, output: cwdProblem }
        const task = annotateAttachmentMentions(input.task, this.deps.agentHome)
        const reply = await this.deps.dispatchSubagent({ ...input, task, focusId: record.id, ...dispatchWorkerLocation(record) })
        if (reply.ok) this.admission.recordWorkerDispatch(record.id, reply.jobId ?? reply.id ?? "", reply.state)
        return reply
      },
      readSubagent: (jobId) => this.deps.readSubagents(jobId),
      stopSubagent: async (jobId, reason) => await this.deps.stopSubagent(jobId, reason),
      verifyChecks: async (checks, opts): Promise<ChecksGateVerdict> =>
        await verifyRemoteFocusChecks(record, checks, opts, {
          db: this.deps.db,
          ctrlRoot: focusCtrlRoot(this.deps),
          ...(this.deps.capabilityConfig?.memoryDbPath === undefined ? {} : { memoryDbPath: this.deps.capabilityConfig.memoryDbPath }),
          verifyChecks: this.deps.verifyChecks,
        }),
      onProgress: (input) => this.emitProgress(record.id, input),
      onStage: (input) => applyFocusStageUpdate(this.deps.db, record.id, input, this.nowIso()),
      onAskUser: this.toolGuards.onAskUser(record.id),
      onVerifiedDone: this.toolGuards.onVerifiedDone(record.id),
      onBudgetExceeded: this.toolGuards.onBudgetExceeded(record.id),
      onCompletionFailed: (input) => this.recordCompletionFailure(record.id, input),
    }
  }

  createToolsForFocus(focusId: string): ReturnType<typeof createFocusAgentTools> {
    const record = getActorFocus(this.deps.db, focusId)
    if (record === undefined) throw new Error(`focus ${focusId} not found`)
    return createFocusAgentTools(this.focusToolDeps(record))
  }

  listFocusRecords(): ActorFocusRecord[] { return listActorFocuses(this.deps.db) }
}

export function createFocusActorService(deps: FocusActorServiceDeps): FocusActorService {
  return new FocusActorServiceImpl(deps)
}

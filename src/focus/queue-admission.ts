import { randomUUID } from "node:crypto"
import { waitingDependencySummary } from "../kernel/focus/dependencies.ts"
import {
  countActiveFocusActors,
  getActorFocus,
  listActiveFocusActors,
  listFocusMessages,
  listQueuedFocusActors,
  updateActorFocusCwd,
  updateActorFocusProgress,
  updateActorFocusState,
  updateActorFocusStatus,
} from "../memory/focus-actor-ledger.ts"
import type { ActorFocusRecord } from "../memory/focus-actor-ledger.ts"
import { recordDispatchEvent } from "../memory/store-dispatch.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import type { FocusActorHandle, FocusActorMessage, FocusActorRuntime } from "../ports/focus-actor.ts"
import { getIntSetting } from "../settings/settings.ts"
import { checkDaemonBuild, logFocusReattached } from "./daemon-recovery.ts"
import { dependencyDeliverableSection, dependencyVerdictOf, hasReadyQueuedFocus } from "./dependencies.ts"
import {
  buildFocusInitialMessage,
  buildSpec,
  errorText,
  resumeInterruptedFocus,
} from "./service-helpers.ts"
import type { FocusNoticeKind } from "./service-helpers.ts"

type PromotedWorktree = { cwd: string; branch?: string; repoRoot?: string }

interface FocusAdmissionDeps {
  db: MemoryDb
  nowIso: () => string
  notice: (kind: FocusNoticeKind, focusId: string, text: string) => void
  ensureHandle: (record: ActorFocusRecord) => Promise<FocusActorHandle>
  syncBindingStatus: (focusId: string, handle: FocusActorHandle) => void
  prepareFocusWorktree?: (input: { focusId: string; cwd: string }) => Promise<PromotedWorktree>
}

export class FocusAdmission {
  private tail: Promise<void> = Promise.resolve()
  private readonly deps: FocusAdmissionDeps

  constructor(deps: FocusAdmissionDeps) {
    this.deps = deps
  }

  serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task)
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  recordDispatch(focusId: string, trigger: string, jobId?: string): void {
    try {
      recordDispatchEvent(this.deps.db, {
        kind: "focus",
        focusId,
        ...(jobId === undefined ? {} : { jobId }),
        meta: { trigger },
      })
    } catch (error) {
      process.stderr.write(`ctrl: could not record focus dispatch ${focusId}: ${errorText(error)}\n`)
    }
  }

  recordWorkerDispatch(focusId: string, jobId: string, state?: string): void {
    try {
      recordDispatchEvent(this.deps.db, {
        kind: "worker",
        focusId,
        ...(jobId === "" ? {} : { jobId }),
        meta: { state: state ?? "running" },
      })
    } catch (error) {
      process.stderr.write(`ctrl: could not record worker dispatch ${focusId}: ${errorText(error)}\n`)
    }
  }

  shouldQueueActivation(recordId: string): boolean {
    const limit = getIntSetting("focusMaxConcurrent")
    if (limit <= 0) return false
    const record = getActorFocus(this.deps.db, recordId)
    if (record !== undefined && record.actorState === "queued") return false
    return countActiveFocusActors(this.deps.db) >= limit || hasReadyQueuedFocus(this.deps.db)
  }

  private async startPromotedFocus(
    record: ActorFocusRecord,
    queuedAt: string | undefined,
    worktree?: PromotedWorktree,
  ): Promise<void> {
    const handle = await this.deps.ensureHandle(record)
    const dependencySummary = dependencyDeliverableSection(this.deps.db, record.dependsOn)
    const initial: FocusActorMessage = {
      id: randomUUID(),
      sender: "main",
      text: buildFocusInitialMessage(record, worktree, dependencySummary),
      mode: "normal",
      at: this.deps.nowIso(),
    }
    const ack = await handle.send(initial)
    if (!ack.ok) throw new Error(`focus actor rejected queued task: ${ack.reason}`)
    this.deps.syncBindingStatus(record.id, handle)
    const cutoff = queuedAt ?? record.queuedAt ?? record.updatedAt
    const pending = listFocusMessages(this.deps.db, record.id, 200).filter((message) => {
      if (message.createdAt > cutoff) return true
      if (message.createdAt < cutoff) return false
      return message.meta?.focusProtocolVersion === undefined
    })
    for (const message of pending) {
      if (message.id === initial.id) continue
      const images = Array.isArray(message.meta?.images) ? message.meta.images : undefined
      const runtimeMessage: FocusActorMessage = {
        id: message.id,
        sender: message.sender,
        text: message.text,
        mode: message.mode,
        at: message.createdAt,
        ...(images === undefined ? {} : { images: images as FocusActorMessage["images"] }),
      }
      const reply = await handle.send(runtimeMessage)
      if (!reply.ok) {
        process.stderr.write(`ctrl: focus ${record.id} queued message ${message.id} rejected: ${reply.reason}\n`)
      }
    }
    this.deps.syncBindingStatus(record.id, handle)
    this.recordDispatch(record.id, "queue")
  }

  async pumpLocked(): Promise<string[]> {
    const promoted: string[] = []
    const limit = getIntSetting("focusMaxConcurrent")
    for (const candidate of listQueuedFocusActors(this.deps.db)) {
      const verdict = dependencyVerdictOf(this.deps.db, candidate)
      if (verdict.status === "failed") {
        this.markFailedDependency(candidate, [...verdict.droppedIds, ...verdict.missingIds])
        continue
      }
      if (verdict.status === "waiting") {
        this.updateWaitingSummary(candidate, waitingDependencySummary(verdict.doneCount, verdict.total))
        continue
      }
      if (limit > 0 && countActiveFocusActors(this.deps.db) >= limit) continue
      const started = await this.promoteQueuedFocus(candidate)
      if (started !== undefined) promoted.push(started)
    }
    return promoted
  }

  private markFailedDependency(candidate: ActorFocusRecord, ids: readonly string[]): void {
    const reason = `前置依赖已放弃或失效：${ids.join(", ")}`
    updateActorFocusState(this.deps.db, candidate.id, "waiting_human", {
      now: this.deps.nowIso(),
      reason,
      why: reason,
      stageSummary: reason,
      blockedBy: null,
    })
    this.deps.notice("waiting_human", candidate.id, `focus ${candidate.id} ${reason}`)
  }

  private updateWaitingSummary(candidate: ActorFocusRecord, summary: string): void {
    if (candidate.stageSummary === summary) return
    updateActorFocusProgress(this.deps.db, candidate.id, { stageSummary: summary, now: this.deps.nowIso() })
  }

  private async preparePromotedWorktree(candidate: ActorFocusRecord): Promise<PromotedWorktree | undefined> {
    const remote = candidate.machineId !== undefined && candidate.machineId !== "" && candidate.machineId !== "local"
    if (remote || (candidate.dependsOn?.length ?? 0) === 0 || this.deps.prepareFocusWorktree === undefined) return undefined
    return await this.deps.prepareFocusWorktree({ focusId: candidate.id, cwd: candidate.cwd })
  }

  private async promoteQueuedFocus(candidate: ActorFocusRecord): Promise<string | undefined> {
    const queuedAt = candidate.queuedAt ?? candidate.updatedAt
    try {
      const worktree = await this.preparePromotedWorktree(candidate)
      if (worktree !== undefined && worktree.cwd !== candidate.cwd) {
        updateActorFocusCwd(this.deps.db, candidate.id, worktree.cwd, this.deps.nowIso())
      }
      const updated = updateActorFocusState(this.deps.db, candidate.id, "active", {
        now: this.deps.nowIso(),
        blockedBy: null,
        reason: null,
      })
      if (updated === undefined) return undefined
      updateActorFocusStatus(this.deps.db, candidate.id, "idle")
      const fresh = getActorFocus(this.deps.db, candidate.id) ?? updated
      await this.startPromotedFocus(fresh, queuedAt, worktree)
      this.deps.notice("opened", candidate.id, `started queued focus ${candidate.id}: ${candidate.title}`)
      return candidate.id
    } catch (error) {
      const reason = `queued focus could not start: ${errorText(error)}`
      updateActorFocusStatus(this.deps.db, candidate.id, "dead")
      updateActorFocusState(this.deps.db, candidate.id, "waiting_human", {
        now: this.deps.nowIso(),
        reason,
        why: reason,
        blockedBy: null,
      })
      this.deps.notice("error", candidate.id, `focus ${candidate.id} ${reason}`)
      return undefined
    }
  }

  async pump(): Promise<string[]> {
    return await this.serialize(async () => await this.pumpLocked())
  }
}

interface FocusReattachDeps {
  db: MemoryDb
  runtime: FocusActorRuntime
  nowIso: () => string
  nowMs: () => number
  bindHandle: (focusId: string, handle: FocusActorHandle) => void
  syncBindingStatus: (focusId: string, handle: FocusActorHandle) => void
  pumpLocked: () => Promise<unknown>
}

export async function reattachFocusActors(deps: FocusReattachDeps): Promise<string[]> {
  await checkDaemonBuild(deps.runtime, "server-startup")
  const reattached: string[] = []
  const active = listActiveFocusActors(deps.db)
  const limit = getIntSetting("focusMaxConcurrent")
  const kept = limit > 0 ? active.slice(0, limit) : active
  const overflow = limit > 0 ? active.slice(limit) : []
  const base = deps.nowMs()
  for (const [index, record] of overflow.entries()) {
    updateActorFocusState(deps.db, record.id, "queued", {
      now: deps.nowIso(),
      queuedAt: new Date(base + index + 1).toISOString(),
    })
  }
  for (const record of kept) {
    try {
      let handle: FocusActorHandle | undefined
      try {
        handle = await deps.runtime.attach(record.id)
      } catch {
        handle = undefined
      }
      if (handle !== undefined && handle.status() !== "dead") {
        deps.bindHandle(record.id, handle)
        deps.syncBindingStatus(record.id, handle)
        reattached.push(record.id)
        continue
      }
      const opened = await deps.runtime.open(buildSpec(record), { allowStaleDaemon: true })
      deps.bindHandle(record.id, opened)
      await resumeInterruptedFocus(deps.db, record, opened, deps.nowIso())
      deps.syncBindingStatus(record.id, opened)
      reattached.push(record.id)
    } catch (error) {
      process.stderr.write(`ctrl: focus ${record.id} could not reattach after restart: ${errorText(error)}\n`)
      updateActorFocusStatus(deps.db, record.id, "dead")
    }
  }
  await deps.pumpLocked()
  logFocusReattached(reattached)
  return reattached
}

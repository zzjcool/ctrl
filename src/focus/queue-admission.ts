import { randomUUID } from "node:crypto"
import {
  countActiveFocusActors,
  countQueuedFocusActors,
  getActorFocus,
  listActiveFocusActors,
  listFocusMessages,
  listQueuedFocusActors,
  updateActorFocusState,
  updateActorFocusStatus,
} from "../memory/focus-actor-ledger.ts"
import type { ActorFocusRecord } from "../memory/focus-actor-ledger.ts"
import { recordDispatchEvent } from "../memory/store-dispatch.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import type { FocusActorHandle, FocusActorMessage, FocusActorRuntime } from "../ports/focus-actor.ts"
import { getIntSetting } from "../settings/settings.ts"
import {
  buildFocusInitialMessage,
  buildSpec,
  errorText,
  FOCUS_PROTOCOL_VERSION,
  resumeInterruptedFocus,
} from "./service-helpers.ts"
import type { FocusNoticeKind } from "./service-helpers.ts"

export interface FocusAdmissionDeps {
  db: MemoryDb
  nowIso: () => string
  notice: (kind: FocusNoticeKind, focusId: string, text: string) => void
  ensureHandle: (record: ActorFocusRecord) => Promise<FocusActorHandle>
  syncBindingStatus: (focusId: string, handle: FocusActorHandle) => void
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
    return countActiveFocusActors(this.deps.db) >= limit || countQueuedFocusActors(this.deps.db) > 0
  }

  private async startPromotedFocus(record: ActorFocusRecord, queuedAt: string | undefined): Promise<void> {
    const handle = await this.deps.ensureHandle(record)
    const initial: FocusActorMessage = {
      id: randomUUID(),
      sender: "main",
      text: buildFocusInitialMessage(record),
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
    for (;;) {
      const limit = getIntSetting("focusMaxConcurrent")
      if (limit > 0 && countActiveFocusActors(this.deps.db) >= limit) break
      const queued = listQueuedFocusActors(this.deps.db)
      const next = queued[0]
      if (next === undefined) break
      const queuedAt = next.queuedAt ?? next.updatedAt
      const updated = updateActorFocusState(this.deps.db, next.id, "active", {
        now: this.deps.nowIso(),
        blockedBy: null,
        reason: null,
      })
      if (updated === undefined) break
      updateActorFocusStatus(this.deps.db, next.id, "idle")
      const fresh = getActorFocus(this.deps.db, next.id) ?? updated
      try {
        await this.startPromotedFocus(fresh, queuedAt)
        promoted.push(next.id)
        this.deps.notice("opened", next.id, `started queued focus ${next.id}: ${next.title}`)
      } catch (error) {
        const reason = `queued focus could not start: ${errorText(error)}`
        updateActorFocusStatus(this.deps.db, next.id, "dead")
        updateActorFocusState(this.deps.db, next.id, "waiting_human", {
          now: this.deps.nowIso(),
          reason,
          why: reason,
          blockedBy: null,
        })
        this.deps.notice("error", next.id, `focus ${next.id} ${reason}`)
      }
    }
    return promoted
  }

  async pump(): Promise<string[]> {
    return await this.serialize(async () => await this.pumpLocked())
  }
}

export interface FocusReattachDeps {
  db: MemoryDb
  runtime: FocusActorRuntime
  nowIso: () => string
  nowMs: () => number
  bindHandle: (focusId: string, handle: FocusActorHandle) => void
  syncBindingStatus: (focusId: string, handle: FocusActorHandle) => void
  pumpLocked: () => Promise<unknown>
}

export async function reattachFocusActors(deps: FocusReattachDeps): Promise<string[]> {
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
      const opened = await deps.runtime.open(buildSpec(record))
      deps.bindHandle(record.id, opened)
      await resumeInterruptedFocus(deps.db, record, opened, deps.nowIso())
      deps.syncBindingStatus(record.id, opened)
      reattached.push(record.id)
    } catch {
      updateActorFocusStatus(deps.db, record.id, "dead")
    }
  }
  await deps.pumpLocked()
  return reattached
}

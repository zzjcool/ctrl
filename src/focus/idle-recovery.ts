import { isSettledActorFocusState } from "../kernel/focus/actor-state.ts"
import { getActorFocus, listActiveFocusActors } from "../memory/focus-actor-ledger.ts"
import type { ActorFocusRecord } from "../memory/focus-actor-ledger.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import type { FocusActorHandle, FocusActorStatus } from "../ports/focus-actor.ts"
import type { FocusGuardrails } from "./guardrails.ts"
import type { FocusActionResult } from "./service-helpers.ts"
import type { SubagentStatusView } from "./tools.ts"

const WAKE_COOLDOWN_MS = 5 * 60_000

export interface IdleRecoveryDeps {
  db: MemoryDb
  guardrails: FocusGuardrails
  readSubagents: () => SubagentStatusView[]
  nowMs: () => number
  serialize: <T>(task: () => Promise<T>) => Promise<T>
  isSettling: (focusId: string) => boolean
  bindingStatus: (focusId: string) => FocusActorStatus | undefined
  ensureHandle: (record: ActorFocusRecord) => Promise<FocusActorHandle>
  deliverResume: (focusId: string) => Promise<FocusActionResult>
}

export class IdleRecovery {
  private readonly attempts = new Map<string, number>()
  private readonly deps: IdleRecoveryDeps

  constructor(deps: IdleRecoveryDeps) {
    this.deps = deps
  }

  clearActivity(focusId: string): void {
    this.attempts.delete(focusId)
  }

  async recover(options: { immediate?: boolean } = {}): Promise<string[]> {
    return await this.deps.serialize(async () => await this.recoverLocked(options.immediate === true))
  }

  private async recoverLocked(immediate: boolean): Promise<string[]> {
    const woken: string[] = []
    const jobs = this.jobs()
    for (const record of listActiveFocusActors(this.deps.db)) {
      if (await this.recoverOne(record, immediate, jobs)) woken.push(record.id)
    }
    return woken
  }

  private jobs(): SubagentStatusView[] {
    try {
      return this.deps.readSubagents()
    } catch {
      return []
    }
  }

  private blocked(record: ActorFocusRecord, jobs: SubagentStatusView[]): boolean {
    if (record.actorState !== "active" || isSettledActorFocusState(record.actorState)) return true
    if (this.deps.isSettling(record.id)) return true
    if (this.deps.guardrails.scopes.activeJobIds(record.id).length > 0) return true
    if (jobs.some((job) => job.focusId === record.id && (job.state === "running" || job.state === "queued"))) return true
    const status = this.deps.bindingStatus(record.id)
    return status === undefined || status === "running"
  }

  private async recoverOne(record: ActorFocusRecord, immediate: boolean, jobs: SubagentStatusView[]): Promise<boolean> {
    if (this.blocked(record, jobs)) return false
    const now = this.deps.nowMs()
    const last = this.attempts.get(record.id)
    if (!immediate && last !== undefined && now - last < WAKE_COOLDOWN_MS) return false
    let handle: FocusActorHandle
    try {
      handle = await this.deps.ensureHandle(record)
    } catch {
      return false
    }
    if (handle.status() === "running") return false
    const fresh = getActorFocus(this.deps.db, record.id)
    if (fresh === undefined || this.blocked(fresh, jobs)) return false
    this.attempts.set(record.id, this.deps.nowMs())
    try {
      const delivered = await this.deps.deliverResume(record.id)
      return delivered.ok
    } catch {
      return false
    }
  }
}

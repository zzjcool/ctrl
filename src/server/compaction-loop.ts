import type { DatabaseSync } from "node:sqlite"
import type { LlmClient } from "../engine/types.ts"
import { errorMessage } from "../memory/events.ts"
import { getIntSetting } from "../settings/settings.ts"
import { compactionInFlight, startCompactionRun } from "./compaction-run.ts"
import { compactingLlm } from "./compaction-routes.ts"
import type { AppContext } from "./route-shared.ts"
import { lastActivityMs } from "./session-activity.ts"

export interface CompactionLoopOptions {
  db: () => DatabaseSync | undefined
  home: string
  cwd?: string
  llm: () => LlmClient
  enabled?: boolean
  idleMinutes?: () => number
  intervalMs?: number
  now?: () => Date
  log?: (line: string) => void
}

export interface CompactionLoop {
  intervalMs: number
  tick: () => Promise<void>
}

export function createCompactionLoop(options: CompactionLoopOptions): CompactionLoop {
  const log = options.log ?? ((line: string) => process.stderr.write(`ctrl: ${line}\n`))
  const tick = async (): Promise<void> => {
    if (options.enabled === false) return
    if (compactionInFlight()) return
    const db = handleOf(options.db)
    if (db === undefined) return
    const lastActivity = lastActivityMs(options.home)
    try {
      const started = await startCompactionRun({
        db,
        llm: options.llm,
        home: options.home,
        join: false,
        lastEventAt: lastActivity === undefined ? null : new Date(lastActivity),
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.idleMinutes === undefined ? {} : { idleMinutes: options.idleMinutes() }),
        ...(options.now === undefined ? {} : { now: options.now }),
      })
      if (!started.ok) {
        if (started.kind !== "not-due") log(`compaction did not start: ${started.reason}`)
        return
      }
      if (started.summary.stopped === "failed") {
        log(`compaction run ${started.summary.runId} failed: ${started.summary.error ?? "no reason recorded"}`)
      }
      if (started.status.needsAttention) {
        log(
          `compaction failed ${started.status.failures} times in a row; raw memories stay queued and the next automatic try is at ${started.status.retryAfter ?? "an unrecorded time"}`,
        )
      }
    } catch (error) {
      log(`compaction tick failed: ${errorMessage(error)}`)
    }
  }
  return { intervalMs: options.intervalMs ?? getIntSetting("dreamTickMs"), tick }
}

export interface CompactionLoopConfig {
  dream?: boolean
  dreamIdleMs?: number
  dreamIntervalMs?: number
}

export function startCompactionLoop(ctx: AppContext, config: CompactionLoopConfig): CompactionLoop {
  return createCompactionLoop({
    db: () => ctx.memory.handle(),
    home: ctx.agentHome,
    cwd: ctx.workspace,
    llm: () => compactingLlm(ctx),
    enabled: config.dream !== false,
    ...(config.dreamIdleMs === undefined ? {} : { idleMinutes: () => (config.dreamIdleMs as number) / 60_000 }),
    ...(config.dreamIntervalMs === undefined ? {} : { intervalMs: config.dreamIntervalMs }),
  })
}

function handleOf(read: () => DatabaseSync | undefined): DatabaseSync | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}
